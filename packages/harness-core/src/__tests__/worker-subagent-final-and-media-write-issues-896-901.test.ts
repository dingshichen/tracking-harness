/**
 * Issues #896 & #901 回归测试：
 * - #896: 云端 Bot Worker 与前台 `task(general-purpose)` 子代理共用同一 `onFileWritten` 工单通知逻辑，
 *         验证写入与编辑终稿路径只加一次工单前缀、`delivery_role` 与 `deliverable_id` 一致、
 *         每份终稿仅上报一次、过程文件不被升级为终稿；
 * - #901: `generate_image` 与 `generate_video` 严格检查二进制写入与文本回退写入结果，
 *         仅对真实落盘的文件触发产出回调，验证路径重名冲突、容量不足与多文件部分失败时保留可诊断错误且不重试上游。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import {
  normalizeLibraryFilePath,
  type ArtifactDeliveryRole,
  type IFileSystemDriver,
  type ModelConfig
} from "@tracking-harness/protocol";
import { createMiddleware } from "langchain";
import { HarnessEngine, extractTextContent } from "../index.js";
import { createImageGenerationMiddleware } from "../middleware/image-generation.js";
import { createVideoGenerationMiddleware } from "../middleware/video-generation.js";
import type { BuildWorkerAgentInput, BuiltWorkerAgent } from "../superagent/agent-host.js";
import { createInMemoryDriver } from "./helpers/harness-core-helpers.js";
import { TestSandboxFsDriver } from "./helpers/real-sandbox-fs-helper.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/** 根据系统提示词区分 Worker 主代理与前台 general-purpose 子代理的脚本化模型。 */
class ScriptedWorkerAndSubagentModel extends BaseChatModel {
  private mainStep = 0;
  private subStep = 0;

  constructor() {
    super({});
  }

  _llmType(): string {
    return "scripted-worker-subagent-896";
  }

  override bindTools() {
    return this as never;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const firstMsgText = messages[0] ? extractTextContent(messages[0].content) : "";
    const isSubagent = firstMsgText.includes("You are a general-purpose subagent");

    if (isSubagent) {
      const step = this.subStep;
      this.subStep += 1;
      if (step === 0) {
        // 先写一个默认过程文件（intermediate），和一个带 deliverable_id 的终稿 /sub.txt
        return {
          generations: [
            {
              text: "",
              message: new AIMessage({
                content: "",
                tool_calls: [
                  {
                    id: "sub_tc_1",
                    name: "write_file",
                    args: {
                      file_path: "/scratch-note.txt",
                      content: "draft"
                    },
                    type: "tool_call"
                  },
                  {
                    id: "sub_tc_2",
                    name: "write_file",
                    args: {
                      file_path: "/sub.txt",
                      content: "v1-test",
                      delivery_role: "final",
                      deliverable_id: "deliv-sub"
                    },
                    type: "tool_call"
                  }
                ]
              })
            }
          ]
        };
      }
      if (step === 1) {
        // 再编辑 /sub.txt 并继续显式标记为 final；同时用带工单前缀路径写 /work/demo/prefixed.txt
        return {
          generations: [
            {
              text: "",
              message: new AIMessage({
                content: "",
                tool_calls: [
                  {
                    id: "sub_tc_3",
                    name: "edit_file",
                    args: {
                      file_path: "/sub.txt",
                      old_string: "v1-test",
                      new_string: "test",
                      delivery_role: "final",
                      deliverable_id: "deliv-sub"
                    },
                    type: "tool_call"
                  },
                  {
                    id: "sub_tc_4",
                    name: "write_file",
                    args: {
                      file_path: "/work/demo/prefixed.txt",
                      content: "pref",
                      delivery_role: "final",
                      deliverable_id: "deliv-prefixed"
                    },
                    type: "tool_call"
                  }
                ]
              })
            }
          ]
        };
      }
      return {
        generations: [{ text: "child done", message: new AIMessage({ content: "child done" }) }]
      };
    }

    const step = this.mainStep;
    this.mainStep += 1;
    if (step === 0) {
      return {
        generations: [
          {
            text: "",
            message: new AIMessage({
              content: "",
              tool_calls: [
                {
                  id: "main_tc_1",
                  name: "task",
                  args: {
                    subagent_type: "general-purpose",
                    description: "child"
                  },
                  type: "tool_call"
                }
              ]
            })
          }
        ]
      };
    }
    if (step === 1) {
      return {
        generations: [
          {
            text: "",
            message: new AIMessage({
              content: "",
              tool_calls: [
                {
                  id: "main_tc_2",
                  name: "write_file",
                  args: {
                    file_path: "/main.txt",
                    content: "test",
                    delivery_role: "final",
                    deliverable_id: "deliv-main"
                  },
                  type: "tool_call"
                }
              ]
            })
          }
        ]
      };
    }
    return {
      generations: [{ text: "worker done", message: new AIMessage({ content: "worker done" }) }]
    };
  }
}

const noopSteeringMiddleware = createMiddleware({ name: "noopSteering896" });

function getBuildWorkerFn(
  engine: HarnessEngine
): (input: BuildWorkerAgentInput) => Promise<BuiltWorkerAgent> {
  const internal = engine as unknown as {
    agentBuilder: {
      buildSuperagentWorkerAgent: (input: BuildWorkerAgentInput) => Promise<BuiltWorkerAgent>;
    };
  };
  return (input) => internal.agentBuilder.buildSuperagentWorkerAgent(input);
}

describe("Issue #896: Worker 前台 task 子代理写入与编辑 final 终稿统一上报", () => {
  it("notifies onFileWritten for both main worker and foreground general-purpose subagent with single work prefix and consistent metadata", async () => {
    const sandboxRoot = await makeTempDir("th-896-sb-");
    const workDirAbs = path.join(sandboxRoot, "work", "demo");
    await fs.mkdir(workDirAbs, { recursive: true });

    const baseDriver = createInMemoryDriver();
    const realFs = new TestSandboxFsDriver(sandboxRoot);
    const driver = {
      ...baseDriver,
      fs: realFs
    };

    const scriptedModel = new ScriptedWorkerAndSubagentModel();
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: () => scriptedModel
      },
      autoClassifierModel: null
    });

    const modelConfig: ModelConfig = {
      id: "prov-mock::worker-896",
      providerId: "prov-mock",
      provider: "mock",
      model: "worker-896",
      label: "Mock Worker",
      enabled: true,
      supportsReasoning: false,
      supportedReasoningEfforts: [],
      reasoningEffort: "off",
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: []
    };
    await engine.updateSettings({
      activeModelId: modelConfig.id,
      providers: [
        {
          id: "prov-mock",
          name: "Mock Provider",
          type: "mock",
          enabled: true
        }
      ],
      models: [modelConfig]
    });

    const recordedEvents: Array<{
      rawPath: string;
      globalPath: string;
      sizeBytes: number;
      deliveryRole: ArtifactDeliveryRole;
      deliverableId?: string;
    }> = [];
    const buildWorker = getBuildWorkerFn(engine);
    const built = await buildWorker({
      sessionId: "sess-worker-896",
      workDirPath: workDirAbs,
      modelId: modelConfig.id,
      systemPrompt: "You are a worker agent.",
      extraTools: [],
      steeringMiddleware: noopSteeringMiddleware,
      callSource: "interactive",
      runId: "run-worker-896",
      onArtifactEmitted: () => {},
      onFileWritten: (info) => {
        // 镜像 agent-host.ts 中对工单路径的唯一一次 /work/<shortName> 前缀拼接
        const workPrefix = "/work/demo";
        const globalPath = normalizeLibraryFilePath(
          `${workPrefix}${info.path.startsWith("/") ? info.path : `/${info.path}`}`
        );
        recordedEvents.push({
          rawPath: info.path,
          globalPath: globalPath ?? "",
          sizeBytes: info.sizeBytes,
          deliveryRole: info.deliveryRole,
          deliverableId: info.deliverableId
        });
      }
    });

    try {
      await built.invoke(
        { messages: [new HumanMessage("delegate report")] },
        { configurable: { thread_id: "thread-worker-896" } }
      );
    } finally {
      await built.cleanup?.();
    }

    // 验证磁盘真实落盘内容
    expect(await fs.readFile(path.join(workDirAbs, "sub.txt"), "utf8")).toBe("test");
    expect(await fs.readFile(path.join(workDirAbs, "main.txt"), "utf8")).toBe("test");
    expect(await fs.readFile(path.join(workDirAbs, "prefixed.txt"), "utf8")).toBe("pref");

    // 过程文件保持 intermediate，绝不被升级为 final
    const scratchEv = recordedEvents.find((e) => e.rawPath === "/scratch-note.txt");
    expect(scratchEv).toBeDefined();
    expect(scratchEv?.deliveryRole).toBe("intermediate");

    // 前台子代理写入与编辑的 /sub.txt 均收到回调且保持 deliveryRole/deliverableId 与单一前缀
    const subEvents = recordedEvents.filter((e) => e.rawPath === "/sub.txt");
    expect(subEvents).toHaveLength(2);
    expect(subEvents[0]).toMatchObject({
      globalPath: "/work/demo/sub.txt",
      sizeBytes: 7,
      deliveryRole: "final",
      deliverableId: "deliv-sub"
    });
    expect(subEvents[1]).toMatchObject({
      globalPath: "/work/demo/sub.txt",
      sizeBytes: 4,
      deliveryRole: "final",
      deliverableId: "deliv-sub"
    });

    // 带 /work/demo 前缀的写入不会造成 /work/demo/work/demo 双拼
    const prefixedEvents = recordedEvents.filter((e) => e.rawPath === "/prefixed.txt");
    expect(prefixedEvents).toHaveLength(1);
    expect(prefixedEvents[0]).toMatchObject({
      globalPath: "/work/demo/prefixed.txt",
      deliveryRole: "final",
      deliverableId: "deliv-prefixed"
    });

    // 主代理写入 /main.txt 仅上报一次
    const mainEvents = recordedEvents.filter((e) => e.rawPath === "/main.txt");
    expect(mainEvents).toHaveLength(1);
    expect(mainEvents[0]).toMatchObject({
      globalPath: "/work/demo/main.txt",
      sizeBytes: 4,
      deliveryRole: "final",
      deliverableId: "deliv-main"
    });
  });
});

describe("Issue #901: 媒体工具检查二进制与文本回退写入结果，仅发布真实落盘文件", () => {
  const imageModel: ModelConfig = {
    id: "prov-img::gpt-image-1",
    providerId: "prov-img",
    provider: "openai",
    model: "gpt-image-1",
    label: "GPT Image 1",
    enabled: true,
    outputModalities: ["image"],
    supportsImageGeneration: true,
    reasoningEffort: "off",
    contextWindowTokens: 32_000,
    maxOutputTokens: 4_096,
    temperature: 0.2,
    fallbackModels: [],
    apiKey: "sk-img-test",
    baseUrl: "https://mock-media.invalid/v1"
  };

  const videoModel: ModelConfig = {
    id: "prov-vid::veo-3",
    providerId: "prov-vid",
    provider: "google-genai",
    model: "veo-3",
    label: "Veo 3",
    enabled: true,
    outputModalities: ["video"],
    supportsVideoGeneration: true,
    reasoningEffort: "off",
    contextWindowTokens: 32_000,
    maxOutputTokens: 4_096,
    temperature: 0.2,
    fallbackModels: [],
    apiKey: "gm-vid-test",
    baseUrl: "https://mock-media.invalid/v1beta"
  };

  it("fails generate_image without emitting deliverable when path collides with an existing file (occupied/out.png)", async () => {
    const ws = await makeTempDir("th-901-img-collide-");
    await fs.writeFile(path.join(ws, "occupied"), "file-blocks-dir", "utf8");
    const fsDriver = new TestSandboxFsDriver(ws);

    let upstreamCalls = 0;
    const mockFetch: typeof fetch = async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ data: [{ b64_json: "YQ==" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };

    const produced: unknown[] = [];
    const mw = createImageGenerationMiddleware({
      availableImageModels: [imageModel],
      resolveTarget: () => ({ config: imageModel, factoryOptions: { fetchImpl: mockFetch } }),
      fsDriver,
      onImageProduced: (info) => produced.push(info)
    });
    const genTool = (
      (mw.tools ?? []) as unknown as Array<{
        name: string;
        invoke: (input: Record<string, unknown>) => Promise<unknown>;
      }>
    ).find((t) => t.name === "generate_image")!;

    const raw = String(
      await genTool.invoke({ prompt: "probe", output_path: "/occupied/out.png" })
    );
    const parsed = JSON.parse(raw) as {
      ok: boolean;
      error?: string;
      images?: unknown[];
      failed?: Array<{ path: string; error: string }>;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.images).toEqual([]);
    expect(parsed.failed).toHaveLength(1);
    expect(parsed.failed?.[0]?.path).toBe("/occupied/out.png");
    expect(parsed.error).toContain("/occupied/out.png");
    expect(await fsDriver.exists("/occupied/out.png")).toBe(false);
    expect(produced).toHaveLength(0);
    expect(upstreamCalls).toBe(1);
  });

  it("checks text-fallback write errors and handles partial multi-file ENOSPC failures without retrying upstream", async () => {
    const baseDriver = createInMemoryDriver();
    // 1. 无 writeBinary 时走文本回退 fsDriver.write，返回 ENOSPC 错误
    const textFailFs: IFileSystemDriver = {
      ...baseDriver.fs,
      writeBinary: undefined,
      write: async () => ({ error: "ENOSPC: no space left on device" })
    };
    let textFailCalls = 0;
    const textFailProduced: unknown[] = [];
    const textMw = createImageGenerationMiddleware({
      availableImageModels: [imageModel],
      resolveTarget: () => ({
        config: imageModel,
        factoryOptions: {
          fetchImpl: async () => {
            textFailCalls += 1;
            return new Response(JSON.stringify({ data: [{ b64_json: "YQ==" }] }), {
              status: 200,
              headers: { "Content-Type": "application/json" }
            });
          }
        }
      }),
      fsDriver: textFailFs,
      onImageProduced: (info) => textFailProduced.push(info)
    });
    const textGenTool = (
      (textMw.tools ?? []) as unknown as Array<{
        name: string;
        invoke: (input: Record<string, unknown>) => Promise<unknown>;
      }>
    ).find((t) => t.name === "generate_image")!;
    const textRes = JSON.parse(
      String(await textGenTool.invoke({ prompt: "probe", output_path: "/out.png" }))
    ) as { ok: boolean; error?: string; failed?: Array<{ error: string }> };
    expect(textRes.ok).toBe(false);
    expect(textRes.failed?.[0]?.error).toContain("ENOSPC");
    expect(textFailProduced).toHaveLength(0);
    expect(textFailCalls).toBe(1);

    // 2. 多文件部分失败：第 1 张落盘成功，第 2 张 ENOSPC -> 仅发布第 1 张，保留 images 与 failed，绝不重发上游
    const writtenPaths = new Set<string>();
    let writeCount = 0;
    const partialFs: IFileSystemDriver = {
      ...baseDriver.fs,
      writeBinary: async (p) => {
        writeCount += 1;
        if (writeCount === 2) {
          return { error: "ENOSPC: disk full on second image" };
        }
        writtenPaths.add(p);
        return { path: p };
      }
    };
    let multiUpstreamCalls = 0;
    const partialProduced: Array<{ path: string }> = [];
    const partialMw = createImageGenerationMiddleware({
      availableImageModels: [imageModel],
      resolveTarget: () => ({
        config: imageModel,
        factoryOptions: {
          fetchImpl: async () => {
            multiUpstreamCalls += 1;
            return new Response(
              JSON.stringify({ data: [{ b64_json: "YQ==" }, { b64_json: "Yg==" }] }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        }
      }),
      fsDriver: partialFs,
      onImageProduced: (info) => partialProduced.push({ path: info.path })
    });
    const partialGenTool = (
      (partialMw.tools ?? []) as unknown as Array<{
        name: string;
        invoke: (input: Record<string, unknown>) => Promise<unknown>;
      }>
    ).find((t) => t.name === "generate_image")!;
    const partialRes = JSON.parse(
      String(await partialGenTool.invoke({ prompt: "two", count: 2, output_path: "/batch.png" }))
    ) as {
      ok: boolean;
      partial?: boolean;
      images?: Array<{ path: string }>;
      failed?: Array<{ path: string; error: string }>;
      error?: string;
    };
    expect(partialRes.ok).toBe(false);
    expect(partialRes.partial).toBe(true);
    expect(partialRes.images).toHaveLength(1);
    expect(partialRes.images?.[0]?.path).toBe("/batch_1.png");
    expect(partialRes.failed).toHaveLength(1);
    expect(partialRes.failed?.[0]?.path).toBe("/batch_2.png");
    expect(partialRes.failed?.[0]?.error).toContain("ENOSPC");
    expect(partialProduced).toEqual([{ path: "/batch_1.png" }]);
    expect(writtenPaths.has("/batch_1.png")).toBe(true);
    expect(writtenPaths.has("/batch_2.png")).toBe(false);
    expect(multiUpstreamCalls).toBe(1);
  });

  it("checks writeBinary and text-fallback errors in generate_video without publishing unwritten videos", async () => {
    const ws = await makeTempDir("th-901-vid-");
    await fs.writeFile(path.join(ws, "blocked"), "occupied", "utf8");
    const fsDriver = new TestSandboxFsDriver(ws);

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes(":predictLongRunning")) {
        return new Response(
          JSON.stringify({
            name: "operations/vid-op-1",
            done: true,
            response: {
              generateVideoResponse: {
                generatedSamples: [
                  {
                    video: {
                      bytesBase64Encoded: Buffer.from("fake-mp4").toString("base64"),
                      mimeType: "video/mp4"
                    }
                  }
                ]
              }
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    };

    const produced: unknown[] = [];
    const mw = createVideoGenerationMiddleware({
      availableVideoModels: [videoModel],
      resolveTarget: () => ({ config: videoModel, factoryOptions: { fetchImpl: mockFetch } }),
      fsDriver,
      pollIntervalMs: 0,
      onVideoProduced: (info) => produced.push(info)
    });
    const vidTool = (
      (mw.tools ?? []) as unknown as Array<{
        name: string;
        invoke: (input: Record<string, unknown>) => Promise<unknown>;
      }>
    ).find((t) => t.name === "generate_video")!;

    const res = JSON.parse(
      String(await vidTool.invoke({ prompt: "clip", output_path: "/blocked/clip.mp4" }))
    ) as { ok: boolean; videos?: unknown[]; failed?: Array<{ path: string; error: string }> };

    expect(res.ok).toBe(false);
    expect(res.videos).toEqual([]);
    expect(res.failed).toHaveLength(1);
    expect(res.failed?.[0]?.path).toBe("/blocked/clip.mp4");
    expect(await fsDriver.exists("/blocked/clip.mp4")).toBe(false);
    expect(produced).toHaveLength(0);
  });
});

// 保持类型导入完整
void ToolMessage;
