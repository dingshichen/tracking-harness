import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ToolMessage } from "@langchain/core/messages";
import {
  normalizeLibraryFilePath,
  type IFileSystemDriver,
  type IHarnessDriver,
  type IShellDriver,
  type ModelConfig
} from "@tracking-harness/protocol";
import { TestSandboxFsDriver as SandboxVolumeFsDriver } from "./helpers/real-sandbox-fs-helper.js";
import {
  createHarnessCompositeBackend,
  DriverSandboxBackend
} from "../backends/driver-backend-adapter.js";
import { resolveDeliverableFileForFs } from "../engine/event-history.js";
import { createArtifactEmitterMiddleware } from "../middleware/artifact-emitter.js";
import { createEnhancedFilesystemMiddleware } from "../middleware/enhanced-filesystem.js";
import { createImageGenerationMiddleware } from "../middleware/image-generation.js";
import { createVideoGenerationMiddleware } from "../middleware/video-generation.js";
import { resolveWorkerDeliverablePath } from "../superagent/tools.js";

/**
 * Issues #880 / #883 / #886 / #887 回归测试：
 * - #880: Worker `deliver_file` 传入物理绝对路径 / `/work/<short>` / `/report.md` / `./report.md` 与历史嵌套路径时，
 *         均解析为规范工单内路径且上报的 Bot 根路径真实存在；
 * - #883: Worker 隔离目录下访问容器 `/tmp` 或其他工单路径失败时给出清晰路径提示，同时保留合法虚拟 `/tmp` 语义且不扩大读取范围；
 * - #886: Worker `generate_image` / `generate_video` 识别当前工单前缀与物理绝对路径，不新建重复 `/work/<short>/work/<short>` 目录；
 * - #887: `ls` 遇到 ENOENT / ENOTDIR / EACCES 时生成 `status === "error"` 的 `ToolMessage` 并保留原始错误与 `tool_call_id`。
 *
 * @author ding.shichen
 */

const tempDirs: string[] = [];

async function createTempSandboxRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-worker-paths-"));
  tempDirs.push(dir);
  return dir;
}

const noopShell: IShellDriver = {
  id: "noop-shell",
  execute: async () => ({ output: "", exitCode: 0, truncated: false })
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("#880 Worker deliver_file 绝对路径与工单前缀规范化", () => {
  it("normalizes physical absolute path, work prefix, root-relative, dot-relative, and legacy nested paths consistently", async () => {
    const sandboxRoot = await createTempSandboxRoot();
    const workDirAbs = path.join(sandboxRoot, "work", "demo");
    await fs.mkdir(workDirAbs, { recursive: true });
    await fs.writeFile(path.join(workDirAbs, "report.md"), "hello!", "utf8");

    // 历史嵌套文件（仅存在于 /work/demo/work/demo/legacy.md）
    await fs.mkdir(path.join(workDirAbs, "work", "demo"), { recursive: true });
    await fs.writeFile(path.join(workDirAbs, "work", "demo", "legacy.md"), "legacy", "utf8");

    // 其他工单文件（绝不能越权交付）
    const otherWorkAbs = path.join(sandboxRoot, "work", "other");
    await fs.mkdir(otherWorkAbs, { recursive: true });
    await fs.writeFile(path.join(otherWorkAbs, "secret.md"), "secret", "utf8");

    const botRootFs = new SandboxVolumeFsDriver(sandboxRoot);
    const workerFs = botRootFs.withRootPath(workDirAbs);
    const workPrefix = "/work/demo";

    const emittedPaths: string[] = [];
    const mw = createArtifactEmitterMiddleware(() => {}, new Map(), {
      onDeliverFile: async ({ filePath, title }) => {
        const resolved = await resolveDeliverableFileForFs(workerFs, filePath, {
          stripWorkPrefix: workPrefix,
          title
        });
        if ("error" in resolved) return resolved;
        // 模拟 SuperagentAgentHost.onFileWritten 拼接 workPrefix 上报 Bot 根路径
        const botGlobalPath = normalizeLibraryFilePath(
          `${workPrefix}${resolved.path.startsWith("/") ? resolved.path : `/${resolved.path}`}`
        );
        emittedPaths.push(botGlobalPath);
        return resolved;
      }
    });
    const deliverTool = (
      (mw.tools ?? []) as unknown as Array<{
        name: string;
        invoke: (input: Record<string, unknown>) => Promise<unknown>;
      }>
    ).find((t) => t.name === "deliver_file")!;

    const workDirPosix = workDirAbs.replaceAll("\\", "/");
    const inputs = [
      `${workDirPosix}/report.md`,
      "/work/demo/report.md",
      "/report.md",
      "./report.md"
    ];

    for (const filePath of inputs) {
      const rawOut = await deliverTool.invoke({ file_path: filePath });
      const parsed = JSON.parse(String(rawOut)) as {
        path?: string;
        name?: string;
        sizeBytes?: number;
        error?: string;
      };
      expect(parsed.error).toBeUndefined();
      expect(parsed.path).toBe("/report.md");
      expect(parsed.name).toBe("report.md");
      expect(parsed.sizeBytes).toBe(6);
    }

    expect(emittedPaths).toEqual([
      "/work/demo/report.md",
      "/work/demo/report.md",
      "/work/demo/report.md",
      "/work/demo/report.md"
    ]);
    for (const p of emittedPaths) {
      expect(await botRootFs.exists(p)).toBe(true);
      expect(await botRootFs.read(p)).toBe("hello!");
    }

    // 与 sa_report 的 resolveWorkerDeliverablePath 对照一致
    const fakeDriver = { fs: botRootFs } as unknown as IHarnessDriver;
    const saResolved = await resolveWorkerDeliverablePath(
      fakeDriver,
      "work/demo",
      `${workDirPosix}/report.md`
    );
    expect(saResolved).toEqual({ path: "/work/demo/report.md" });

    // 历史嵌套文件兼容
    const legacyOut = JSON.parse(
      String(await deliverTool.invoke({ file_path: "/work/demo/legacy.md" }))
    ) as { path?: string; error?: string };
    expect(legacyOut.error).toBeUndefined();
    expect(legacyOut.path).toBe("/work/demo/legacy.md");
    expect(emittedPaths.at(-1)).toBe("/work/demo/work/demo/legacy.md");
    expect(await botRootFs.exists("/work/demo/work/demo/legacy.md")).toBe(true);

    // 其他工单绝对路径与 .. 越界被拒绝
    const otherRes = await resolveDeliverableFileForFs(
      workerFs,
      `${otherWorkAbs.replaceAll("\\", "/")}/secret.md`,
      { stripWorkPrefix: workPrefix }
    );
    expect("error" in otherRes).toBe(true);

    const escapeRes = await resolveDeliverableFileForFs(
      workerFs,
      `${workDirPosix}/../other/secret.md`,
      { stripWorkPrefix: workPrefix }
    );
    expect("error" in escapeRes).toBe(true);
  });
});

describe("#883 Worker 任务外物理路径诊断提示与隔离边界", () => {
  it("keeps valid virtual /tmp and current ticket readable while attaching clear hints on out-of-scope /tmp and other ticket failures", async () => {
    const sandboxRoot = await createTempSandboxRoot();
    const demoDir = path.join(sandboxRoot, "work", "demo");
    const prevDir = path.join(sandboxRoot, "work", "previous");
    await fs.mkdir(path.join(demoDir, "tmp"), { recursive: true });
    await fs.mkdir(prevDir, { recursive: true });
    await fs.writeFile(path.join(demoDir, "report.md"), "current-report", "utf8");
    await fs.writeFile(path.join(demoDir, "tmp", "in-task.txt"), "virtual-tmp-ok", "utf8");
    await fs.writeFile(path.join(prevDir, "example.txt"), "previous-secret", "utf8");

    const botRootFs = new SandboxVolumeFsDriver(sandboxRoot);
    const workerFs = botRootFs.withRootPath(demoDir);
    const backend = new DriverSandboxBackend(workerFs, noopShell, {
      stripVirtualPrefix: "/work/demo"
    });

    // 1. 当前工单报告与真实虚拟 /tmp 目录正常可读
    const okReport = await backend.read("/work/demo/report.md");
    expect(okReport.error).toBeUndefined();
    expect(okReport.content).toContain("current-report");

    const okVirtualTmp = await backend.read("/tmp/in-task.txt");
    expect(okVirtualTmp.error).toBeUndefined();
    expect(okVirtualTmp.content).toContain("virtual-tmp-ok");

    // 2. Shell 写入宿主 /tmp/demo.txt 不在当前工单中：不扩大读取范围，且附带清晰路径提示
    const missingTmp = await backend.read("/tmp/demo.txt");
    expect(missingTmp.error).toBeDefined();
    expect(missingTmp.error).toContain("[路径提示]");
    expect(missingTmp.error).toContain("当前任务目录");
    expect(missingTmp.error).toContain("./tmp/");

    // 3. 历史工单路径：不自动跨工单读取，且明确提示工单隔离与授权交接
    const prevByWorkspace = await backend.read("/workspace/work/previous/example.txt");
    expect(prevByWorkspace.error).toBeDefined();
    expect(prevByWorkspace.error).toContain("[路径提示]");
    expect(prevByWorkspace.error).toContain("/work/previous");
    expect(prevByWorkspace.error).not.toContain("previous-secret");

    const prevByAbs = await backend.read(`${prevDir.replaceAll("\\", "/")}/example.txt`);
    expect(prevByAbs.error).toBeDefined();
    expect(prevByAbs.error).toContain("[路径提示]");
    expect(prevByAbs.error).toContain("/work/previous");

    // 4. 通过增强文件系统工具 read_file / ls / grep 同样附带诊断且 status=error
    const composite = createHarnessCompositeBackend(workerFs, noopShell, undefined, undefined, undefined, {
      stripVirtualPrefix: "/work/demo"
    });
    const mw = createEnhancedFilesystemMiddleware({ backend: composite, permissions: [] });
    const lsTool = (mw.tools ?? []).find((t) => t.name === "ls")!;
    const readTool = (mw.tools ?? []).find((t) => t.name === "read_file")!;

    const readPrevMsg = (await readTool.invoke({
      name: "read_file",
      id: "call_prev_1",
      args: { file_path: "/workspace/work/previous/example.txt" },
      type: "tool_call"
    })) as ToolMessage;
    expect(readPrevMsg.status).toBe("error");
    expect(String(readPrevMsg.content)).toContain("[路径提示]");
    expect(String(readPrevMsg.content)).toContain("/work/previous");

    const lsTmpMissingMsg = (await lsTool.invoke({
      name: "ls",
      id: "call_tmp_ls",
      args: { path: "/tmp/nonexistent-subdir" },
      type: "tool_call"
    })) as ToolMessage;
    expect(lsTmpMissingMsg.status).toBe("error");
    expect(String(lsTmpMissingMsg.content)).toContain("[路径提示]");
  });
});

describe("#886 Worker 生图与生视频工具工单前缀统一解析", () => {
  const imageModel: ModelConfig = {
    id: "img-model",
    providerId: "p-openai",
    provider: "openai",
    model: "gpt-image-1",
    label: "GPT Image",
    enabled: true,
    apiKey: "test-key",
    baseUrl: "https://api.example.com/v1",
    supportsVision: true,
    supportsReasoning: false,
    reasoningEffort: "off",
    contextWindowTokens: 128_000,
    maxOutputTokens: 4_096,
    temperature: 0.2,
    fallbackModels: [],
    outputModalities: ["image"]
  };

  const videoModel: ModelConfig = {
    id: "vid-model",
    providerId: "p-openai",
    provider: "openai",
    model: "sora-2",
    label: "Sora",
    enabled: true,
    apiKey: "test-key",
    baseUrl: "https://api.example.com/v1",
    supportsVision: false,
    supportsReasoning: false,
    reasoningEffort: "off",
    contextWindowTokens: 128_000,
    maxOutputTokens: 4_096,
    temperature: 0.2,
    fallbackModels: [],
    outputModalities: ["video"]
  };

  it("reads reference images and writes outputs without duplicating /work/<short> for generate_image", async () => {
    const sandboxRoot = await createTempSandboxRoot();
    const demoDir = path.join(sandboxRoot, "work", "demo");
    await fs.mkdir(path.join(demoDir, "work", "demo"), { recursive: true });
    await fs.writeFile(path.join(demoDir, "src.png"), Buffer.from([137, 80, 78, 71]));
    await fs.writeFile(path.join(demoDir, "work", "demo", "legacy-ref.png"), Buffer.from([1, 2, 3, 4]));

    const botRootFs = new SandboxVolumeFsDriver(sandboxRoot);
    const workerFs = botRootFs.withRootPath(demoDir);
    const produced: string[] = [];

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [{ b64_json: "YQ==" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });

    const mw = createImageGenerationMiddleware({
      availableImageModels: [imageModel],
      defaultModelId: imageModel.id,
      resolveTarget: () => ({
        config: imageModel,
        factoryOptions: { fetchImpl: mockFetch }
      }),
      fsDriver: workerFs,
      stripVirtualPrefix: "/work/demo",
      onImageProduced: (info) => {
        produced.push(info.path);
      }
    });
    const genTool = (mw.tools ?? []).find((t) => t.name === "generate_image")!;

    // 1. 参考图使用 /work/demo/src.png，输出使用 /work/demo/img.png
    const res1 = JSON.parse(
      String(
        await genTool.invoke({
          prompt: "edit image",
          reference_image_paths: ["/work/demo/src.png"],
          output_path: "/work/demo/img.png"
        })
      )
    ) as { ok: boolean; images?: Array<{ path: string }>; error?: string };
    expect(res1.ok).toBe(true);
    expect(res1.images?.[0]?.path).toBe("/img.png");
    expect(produced[0]).toBe("/img.png");
    expect(await botRootFs.exists("/work/demo/img.png")).toBe(true);
    expect(await botRootFs.exists("/work/demo/work/demo/img.png")).toBe(false);

    // 2. 物理绝对路径输出与历史嵌套参考图读取
    const demoDirPosix = demoDir.replaceAll("\\", "/");
    const res2 = JSON.parse(
      String(
        await genTool.invoke({
          prompt: "edit legacy",
          reference_image_paths: ["/work/demo/legacy-ref.png"],
          output_path: `${demoDirPosix}/abs-img.png`
        })
      )
    ) as { ok: boolean; images?: Array<{ path: string }> };
    expect(res2.ok).toBe(true);
    expect(res2.images?.[0]?.path).toBe("/abs-img.png");
    expect(await botRootFs.exists("/work/demo/abs-img.png")).toBe(true);
  });

  it("applies identical work-prefix normalization for generate_video reference & output paths", async () => {
    const sandboxRoot = await createTempSandboxRoot();
    const demoDir = path.join(sandboxRoot, "work", "demo");
    await fs.mkdir(demoDir, { recursive: true });
    await fs.writeFile(path.join(demoDir, "frame.png"), Buffer.from([137, 80, 78, 71]));

    const botRootFs = new SandboxVolumeFsDriver(sandboxRoot);
    const workerFs = botRootFs.withRootPath(demoDir);
    const produced: string[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/videos")) {
        return new Response(JSON.stringify({ id: "vid_1", status: "completed" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.includes("/videos/vid_1/content")) {
        return new Response(Buffer.from("fake-mp4-bytes"), {
          status: 200,
          headers: { "Content-Type": "video/mp4" }
        });
      }
      return new Response(JSON.stringify({ id: "vid_1", status: "completed" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };

    const mw = createVideoGenerationMiddleware({
      availableVideoModels: [videoModel],
      defaultModelId: videoModel.id,
      resolveTarget: () => ({
        config: videoModel,
        factoryOptions: { fetchImpl: mockFetch }
      }),
      fsDriver: workerFs,
      stripVirtualPrefix: "/work/demo",
      pollIntervalMs: 0,
      onVideoProduced: (info) => {
        produced.push(info.path);
      }
    });
    const genVideoTool = (mw.tools ?? []).find((t) => t.name === "generate_video")!;

    const res = JSON.parse(
      String(
        await genVideoTool.invoke({
          prompt: "animate frame",
          reference_image_path: "/work/demo/frame.png",
          output_path: "/work/demo/clip.mp4"
        })
      )
    ) as { ok: boolean; videos?: Array<{ path: string }>; error?: string };
    expect(res.ok).toBe(true);
    expect(res.videos?.[0]?.path).toBe("/clip.mp4");
    expect(produced).toEqual(["/clip.mp4"]);
    expect(await botRootFs.exists("/work/demo/clip.mp4")).toBe(true);
    expect(await botRootFs.exists("/work/demo/work/demo/clip.mp4")).toBe(false);
  });
});

describe("#887 ls 遇到 ENOENT / 不可读目录返回 status=error 的 ToolMessage", () => {
  it("returns status=error preserving tool_call_id and raw error on missing/unreadable dirs, and succeeds on empty/normal dirs", async () => {
    const sandboxRoot = await createTempSandboxRoot();
    const demoDir = path.join(sandboxRoot, "work", "demo");
    await fs.mkdir(path.join(demoDir, "empty-dir"), { recursive: true });
    await fs.mkdir(path.join(demoDir, "normal-dir"), { recursive: true });
    await fs.writeFile(path.join(demoDir, "normal-dir", "hello.txt"), "hi", "utf8");

    const botRootFs = new SandboxVolumeFsDriver(sandboxRoot);
    const workerFs = botRootFs.withRootPath(demoDir);
    const composite = createHarnessCompositeBackend(workerFs, noopShell, undefined, undefined, undefined, {
      stripVirtualPrefix: "/work/demo"
    });
    const mw = createEnhancedFilesystemMiddleware({ backend: composite, permissions: [] });
    const lsTool = (mw.tools ?? []).find((t) => t.name === "ls")!;

    // 1. 缺失目录 -> status === "error"
    const missingMsg = (await lsTool.invoke({
      name: "ls",
      id: "call_ls_missing",
      args: { path: "/missing" },
      type: "tool_call"
    })) as ToolMessage;
    expect(missingMsg).toBeInstanceOf(ToolMessage);
    expect(missingMsg.status).toBe("error");
    expect(missingMsg.tool_call_id).toBe("call_ls_missing");
    expect(String(missingMsg.content)).toMatch(/ENOENT/i);

    // 2. 存在的空目录 -> 非错误
    const emptyMsg = (await lsTool.invoke({
      name: "ls",
      id: "call_ls_empty",
      args: { path: "/empty-dir" },
      type: "tool_call"
    })) as ToolMessage;
    expect(emptyMsg.status).not.toBe("error");
    expect(String(emptyMsg.content)).toContain("No files found in /empty-dir");

    // 3. 正常目录 -> 列出条目且非错误
    const normalMsg = (await lsTool.invoke({
      name: "ls",
      id: "call_ls_normal",
      args: { path: "/normal-dir" },
      type: "tool_call"
    })) as ToolMessage;
    expect(normalMsg.status).not.toBe("error");
    expect(String(normalMsg.content)).toContain("hello.txt");

    // 4. 不可读目录（模拟 EACCES）-> status === "error"
    const unreadableFs: IFileSystemDriver = Object.assign(
      Object.create(Object.getPrototypeOf(workerFs)),
      workerFs,
      {
        lsInfo: async (dirPath: string) => {
          if (dirPath === "/forbidden") {
            throw new Error("EACCES: permission denied, scandir '/workspace/work/demo/forbidden'");
          }
          return workerFs.lsInfo(dirPath);
        }
      }
    );
    const unreadableComposite = createHarnessCompositeBackend(unreadableFs, noopShell);
    const unreadableMw = createEnhancedFilesystemMiddleware({
      backend: unreadableComposite,
      permissions: []
    });
    const unreadableLsTool = (unreadableMw.tools ?? []).find((t) => t.name === "ls")!;
    const eaccesMsg = (await unreadableLsTool.invoke({
      name: "ls",
      id: "call_ls_eacces",
      args: { path: "/forbidden" },
      type: "tool_call"
    })) as ToolMessage;
    expect(eaccesMsg.status).toBe("error");
    expect(eaccesMsg.tool_call_id).toBe("call_ls_eacces");
    expect(String(eaccesMsg.content)).toContain("EACCES");
  });
});
