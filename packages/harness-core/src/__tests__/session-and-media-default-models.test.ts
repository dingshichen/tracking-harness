import { describe, expect, it, vi } from "vitest";
import type { ManagedRuntimeContext, ModelConfig } from "@tracking-harness/protocol";
import {
  classifyAutoToolCallStatic,
  createImageGenerationMiddleware,
  createVideoGenerationMiddleware,
  HarnessEngine
} from "../index.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

function makeModel(overrides: Partial<ModelConfig> & Pick<ModelConfig, "id" | "provider" | "model">): ModelConfig {
  return {
    label: overrides.model,
    enabled: true,
    reasoningEffort: "high",
    contextWindowTokens: 128_000,
    maxOutputTokens: 16_384,
    temperature: 0.2,
    fallbackModels: [],
    ...overrides
  };
}

function attachInMemoryBinaryFs(driver: ReturnType<typeof createInMemoryDriver>) {
  const binaries = new Map<string, Uint8Array>();
  driver.fs.writeBinary = async (filePath, bytes) => {
    binaries.set(filePath, new Uint8Array(bytes));
    return { path: filePath };
  };
  driver.fs.readBinary = async (filePath) => {
    const found = binaries.get(filePath);
    if (!found) {
      throw new Error(`File not found: ${filePath}`);
    }
    return found;
  };
  return binaries;
}

/**
 * Harness 端对中控“会话自动模式判定模型 / 默认生图模型 / 默认生视频模型”配置的遵循回归测试：
 * - Auto 模式优先使用中控指定的判定模型（含 systemModels 中不暴露给聊天选择器的模型），且强制关闭深度推理；
 * - generate_image 双协议（Gemini + OpenAI /images/generations & /images/edits）与默认模型优先级；
 * - generate_video 双协议（Gemini Veo :predictLongRunning + OpenAI /videos）异步轮询、网关安全下载、落盘与权限静态规则。
 *
 * @author ding.shichen
 */
describe("packages/harness-core session & media default models", () => {
  it("routes Auto mode classifier to the managed classifier model (including systemModels) with reasoning disabled", async () => {
    const driver = createInMemoryDriver();
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let mainModelTurn = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const bodyText = typeof init?.body === "string" ? init.body : "";
      const parsedBody = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
      fetchCalls.push({ url, body: parsedBody });

      // 判定模型路由命中：中控网关转发到 mdl-classifier（不在普通聊天 models 中，位于 systemModels）
      if (url.includes("/llm/google-genai/mdl-classifier/")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: JSON.stringify({ decision: "allow", reason: "安全的本地构建命令" }) }]
                },
                finishReason: "STOP"
              }
            ],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 12, totalTokenCount: 32 }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      // 主对话模型路由命中：第一轮触发边界 execute 工具，第二轮回复最终文本
      if (url.includes("/llm/google-genai/mdl-main/")) {
        mainModelTurn += 1;
        if (mainModelTurn === 1) {
          return new Response(
            JSON.stringify([
              {
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [
                        {
                          functionCall: {
                            name: "execute",
                            args: { command: "node -e \"console.log('ok')\"" }
                          }
                        }
                      ]
                    },
                    finishReason: "STOP"
                  }
                ],
                usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 10, totalTokenCount: 40 }
              }
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify([
            {
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: "执行完成" }]
                  },
                  finishReason: "STOP"
                }
              ],
              usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8, totalTokenCount: 48 }
            }
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response("Not Found", { status: 404 });
    };

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl: fakeFetch }
    });

    const managedCtx: ManagedRuntimeContext = {
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://cp.internal/llm",
      llmToken: "tok-short-1",
      models: [
        {
          id: "mdl-main",
          providerId: "prov-g",
          providerName: "Org Gemini",
          providerType: "google-genai",
          scope: "org",
          modelKey: "gemini-2.5-pro",
          label: "Gemini 2.5 Pro",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "medium", "high"],
          reasoningEffort: "high",
          contextWindowTokens: 1_000_000,
          maxOutputTokens: 8_192,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      systemModels: [
        {
          id: "mdl-classifier",
          providerId: "prov-g",
          providerName: "Org Gemini",
          providerType: "google-genai",
          scope: "org",
          modelKey: "gemini-2.5-flash",
          label: "Gemini 2.5 Flash Classifier",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "low", "medium", "high"],
          reasoningEffort: "high",
          contextWindowTokens: 1_000_000,
          maxOutputTokens: 8_192,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "mdl-main",
      autoPermissionClassifierModelId: "mdl-classifier"
    };
    engine.setManagedContext(managedCtx);

    // 确认 systemModels 不会泄漏到普通设置模型列表
    const settings = await engine.getSettings();
    expect(settings.models.map((m) => m.id)).toEqual(["mdl-main"]);

    const session = await engine.createSession({
      title: "Auto classifier routing test",
      permissionMode: "auto",
      modelId: "mdl-main"
    });
    await engine.sendMessage({ sessionId: session.id, content: "运行一条脚本检查" });
    await waitForStatus(engine, session.id, "idle", 10_000);

    const classifierCall = fetchCalls.find((c) => c.url.includes("/llm/google-genai/mdl-classifier/"));
    expect(classifierCall).toBeDefined();
    const genCfg = classifierCall!.body.generationConfig as
      | { maxOutputTokens?: number; temperature?: number; thinkingConfig?: { thinkingBudget?: number } }
      | undefined;
    expect(genCfg?.temperature).toBe(0);
    expect(genCfg?.maxOutputTokens).toBeLessThanOrEqual(256);
    // gemini-2.5-flash 关闭推理时应下发 thinkingBudget: 0
    expect(genCfg?.thinkingConfig?.thinkingBudget).toBe(0);
  });

  it("supports OpenAI image generation/editing and respects defaultModelId priority", async () => {
    const driver = createInMemoryDriver();
    attachInMemoryBinaryFs(driver);
    await driver.fs.writeBinary?.("/ref.png", Buffer.from("REF_BYTES"));

    const geminiImg = makeModel({
      id: "mdl-gemini-img",
      provider: "google-genai",
      model: "imagen-4.0-generate-001",
      outputModalities: ["image"],
      supportsImageGeneration: true,
      apiKey: "key-g"
    });
    const openaiImg = makeModel({
      id: "mdl-openai-img",
      provider: "openai",
      model: "gpt-image-1",
      baseUrl: "http://cp.internal/llm/openai/mdl-openai-img",
      outputModalities: ["image"],
      supportsImageGeneration: true,
      imageGenerationConfig: { defaultAspectRatio: "16:9", defaultQuality: "high" },
      apiKey: "tok-openai"
    });

    const recordedCalls: Array<{ url: string; contentType: string | null; isFormData: boolean; body: unknown }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const isFormData = typeof FormData !== "undefined" && init?.body instanceof FormData;
      recordedCalls.push({
        url,
        contentType: headers.get("content-type"),
        isFormData,
        body: isFormData ? "FormData" : init?.body
      });
      return new Response(
        JSON.stringify({
          data: [{ b64_json: Buffer.from("GENERATED_OPENAI_PNG").toString("base64") }]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const produced: Array<{ path: string; mimeType: string; sizeBytes: number }> = [];
    const mw = createImageGenerationMiddleware({
      availableImageModels: [geminiImg, openaiImg],
      defaultModelId: openaiImg.id,
      preferredModelId: geminiImg.id,
      resolveTarget: (modelId) => ({
        config: modelId === openaiImg.id ? openaiImg : geminiImg,
        factoryOptions: { fetchImpl: fakeFetch }
      }),
      fsDriver: driver.fs,
      onImageProduced: (info) => produced.push(info)
    });

    const imgTool = mw.tools?.[0]!;
    expect(imgTool.name).toBe("generate_image");

    // 1. 不传 model_id 时应优先使用中控 defaultModelId（openaiImg，优先级高于 preferredModelId）
    const res1Raw = await imgTool.invoke({
      prompt: "cyberpunk skyline",
      output_path: "/out/sky.png"
    });
    const res1 = JSON.parse(String(res1Raw)) as { ok: boolean; model: string; images: Array<{ path: string }> };
    expect(res1.ok).toBe(true);
    expect(res1.model).toBe("gpt-image-1");
    expect(recordedCalls[0]?.url).toBe("http://cp.internal/llm/openai/mdl-openai-img/images/generations");
    const payload1 = JSON.parse(String(recordedCalls[0]?.body)) as Record<string, unknown>;
    expect(payload1.size).toBe("1536x1024");
    expect(payload1.quality).toBe("high");
    expect(produced[0]?.path).toBe("/out/sky.png");

    // 2. 携带参考图时走 OpenAI /images/edits multipart/form-data
    const res2Raw = await imgTool.invoke({
      prompt: "make it snow",
      reference_image_paths: ["/ref.png"],
      output_path: "/out/snow.png"
    });
    const res2 = JSON.parse(String(res2Raw)) as { ok: boolean; images: Array<{ path: string }> };
    expect(res2.ok).toBe(true);
    expect(recordedCalls[1]?.url).toBe("http://cp.internal/llm/openai/mdl-openai-img/images/edits");
    expect(recordedCalls[1]?.isFormData).toBe(true);
  });

  it("supports Gemini Veo and OpenAI /videos in generate_video middleware and enforces static path safety", async () => {
    // 静态安全规则校验
    expect(classifyAutoToolCallStatic("generate_video", { prompt: "hi", output_path: "/videos/demo.mp4" })).toEqual({
      decision: "allow",
      source: "static_rule"
    });
    expect(classifyAutoToolCallStatic("generate_video", { prompt: "hi", output_path: "../.env" })?.decision).toBe(
      "ask"
    );

    const driver = createInMemoryDriver();
    attachInMemoryBinaryFs(driver);
    const veoModel = makeModel({
      id: "mdl-veo",
      provider: "google-genai",
      model: "veo-3.0-generate-001",
      baseUrl: "http://cp.internal/llm/google-genai/mdl-veo",
      outputModalities: ["video"],
      supportsVideoGeneration: true,
      videoGenerationConfig: { defaultAspectRatio: "16:9", defaultDurationSeconds: 6 },
      apiKey: "tok-veo"
    });
    const soraModel = makeModel({
      id: "mdl-sora",
      provider: "openai",
      model: "sora-2",
      baseUrl: "http://cp.internal/llm/openai/mdl-sora",
      outputModalities: ["video"],
      supportsVideoGeneration: true,
      videoGenerationConfig: { defaultAspectRatio: "9:16", defaultDurationSeconds: 5 },
      apiKey: "tok-sora"
    });

    const requestedUrls: string[] = [];
    let veoPollCount = 0;
    let soraPollCount = 0;

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);

      // Gemini Veo 链路：提交 -> 轮询 2 次 -> 通过中控网关路径重写下载文件
      if (url.includes(":predictLongRunning")) {
        return new Response(JSON.stringify({ name: "operations/veo-op-99", done: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.endsWith("/v1beta/operations/veo-op-99")) {
        veoPollCount += 1;
        if (veoPollCount === 1) {
          return new Response(JSON.stringify({ name: "operations/veo-op-99", done: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        return new Response(
          JSON.stringify({
            name: "operations/veo-op-99",
            done: true,
            response: {
              generateVideoResponse: {
                generatedSamples: [
                  {
                    video: {
                      uri: "https://generativelanguage.googleapis.com/v1beta/files/veo-99:download?alt=media",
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
      if (url === "http://cp.internal/llm/google-genai/mdl-veo/v1beta/files/veo-99:download?alt=media") {
        return new Response(Buffer.from("VEO_MP4_DATA"), {
          status: 200,
          headers: { "Content-Type": "video/mp4" }
        });
      }

      // OpenAI /videos 链路：提交 -> 轮询 -> /content 下载
      if (url === "http://cp.internal/llm/openai/mdl-sora/videos") {
        return new Response(JSON.stringify({ id: "job_sora_1", status: "in_progress" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url === "http://cp.internal/llm/openai/mdl-sora/videos/job_sora_1") {
        soraPollCount += 1;
        return new Response(
          JSON.stringify({
            id: "job_sora_1",
            status: soraPollCount >= 1 ? "completed" : "in_progress"
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "http://cp.internal/llm/openai/mdl-sora/videos/job_sora_1/content") {
        return new Response(Buffer.from("SORA_MP4_DATA"), {
          status: 200,
          headers: { "Content-Type": "video/mp4" }
        });
      }

      return new Response(`Unexpected URL: ${url}`, { status: 404 });
    };

    const produced: Array<{ path: string; mimeType: string; sizeBytes: number }> = [];
    const mw = createVideoGenerationMiddleware({
      availableVideoModels: [soraModel, veoModel],
      defaultModelId: veoModel.id,
      resolveTarget: (modelId) => ({
        config: modelId === veoModel.id ? veoModel : soraModel,
        factoryOptions: {
          fetchImpl: fakeFetch,
          gatewayRetry: true,
          resolveGatewayToken: vi.fn(async () => "refreshed-tok")
        }
      }),
      fsDriver: driver.fs,
      pollIntervalMs: 0,
      sleepImpl: async () => {},
      onVideoProduced: (info) => produced.push(info)
    });

    const videoTool = mw.tools?.[0]!;
    expect(videoTool.name).toBe("generate_video");

    // 1. 不指定 model_id 时默认使用中控配置的 Veo 模型
    const veoResRaw = await videoTool.invoke({
      prompt: "sunrise over mountains",
      output_path: "/videos/veo.mp4"
    });
    const veoRes = JSON.parse(String(veoResRaw)) as { ok: boolean; model: string; videos: Array<{ path: string }> };
    expect(veoRes.ok).toBe(true);
    expect(veoRes.model).toBe("veo-3.0-generate-001");
    expect(requestedUrls).toContain(
      "http://cp.internal/llm/google-genai/mdl-veo/v1beta/files/veo-99:download?alt=media"
    );
    const savedVeo = await driver.fs.readBinary?.("/videos/veo.mp4");
    expect(Buffer.from(savedVeo ?? []).toString("utf8")).toBe("VEO_MP4_DATA");

    // 2. 显式切换为 OpenAI Sora 模型
    const soraResRaw = await videoTool.invoke({
      prompt: "rainy Tokyo street",
      model_id: soraModel.id,
      output_path: "/videos/sora.mp4"
    });
    const soraRes = JSON.parse(String(soraResRaw)) as { ok: boolean; model: string };
    expect(soraRes.ok).toBe(true);
    expect(soraRes.model).toBe("sora-2");
    const savedSora = await driver.fs.readBinary?.("/videos/sora.mp4");
    expect(Buffer.from(savedSora ?? []).toString("utf8")).toBe("SORA_MP4_DATA");
    expect(produced.map((p) => p.path)).toEqual(["/videos/veo.mp4", "/videos/sora.mp4"]);
  });
});
