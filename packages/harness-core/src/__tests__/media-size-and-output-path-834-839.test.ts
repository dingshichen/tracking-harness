import { describe, expect, it, vi } from "vitest";
import type { ModelConfig } from "@tracking-harness/protocol";
import { createImageGenerationMiddleware } from "../middleware/image-generation.js";
import { createVideoGenerationMiddleware } from "../middleware/video-generation.js";
import { createInMemoryDriver } from "./helpers/harness-core-helpers.js";

function makeModel(
  overrides: Partial<ModelConfig> & Pick<ModelConfig, "id" | "provider" | "model">
): ModelConfig {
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

describe("Issue #834: OpenAI 兼容生图与生视频默认像素分辨率不覆盖本次显式宽高比", () => {
  it("OpenAI 兼容生图：显式纵向宽高比优先于冲突的模型默认像素尺寸，并覆盖所有优先级组合", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      capturedBodies.push(body);
      return new Response(
        JSON.stringify({
          data: [{ b64_json: Buffer.from("PNG_OK").toString("base64") }]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const gptImageModel = makeModel({
      id: "mdl-gpt-img",
      provider: "openai",
      model: "gpt-image-1",
      baseUrl: "http://mock-openai.local/v1",
      outputModalities: ["image"],
      apiKey: "test-key",
      imageGenerationConfig: {
        defaultResolution: "1536x1024"
      }
    });
    const dallE3Model = makeModel({
      id: "mdl-dalle3",
      provider: "openai",
      model: "dall-e-3",
      baseUrl: "http://mock-openai.local/v1",
      outputModalities: ["image"],
      apiKey: "test-key",
      imageGenerationConfig: {
        defaultResolution: "1792x1024"
      }
    });

    const driver = createInMemoryDriver();
    const mw = createImageGenerationMiddleware({
      availableImageModels: [gptImageModel, dallE3Model],
      defaultModelId: gptImageModel.id,
      resolveTarget: (modelId) => ({
        config: modelId === dallE3Model.id ? dallE3Model : gptImageModel,
        factoryOptions: { fetchImpl }
      }),
      fsDriver: driver.fs,
      onImageProduced: vi.fn()
    });
    const tool = mw.tools?.[0]!;

    // 1. 只传显式纵向 aspect_ratio，省略 resolution -> 按模型映射发送纵向尺寸而非默认 1536x1024
    const res1 = JSON.parse(
      String(await tool.invoke({ prompt: "vertical poster", aspect_ratio: "9:16" }))
    ) as { ok: boolean };
    expect(res1.ok).toBe(true);
    expect(capturedBodies[0]?.size).toBe("1024x1536");

    // 2. dall-e-3 同样按自身映射发送 1024x1792 而非默认 1792x1024
    const res2 = JSON.parse(
      String(
        await tool.invoke({
          model_id: dallE3Model.id,
          prompt: "vertical portrait",
          aspect_ratio: "9:16"
        })
      )
    ) as { ok: boolean };
    expect(res2.ok).toBe(true);
    expect(capturedBodies[1]?.size).toBe("1024x1792");

    // 3. 未传任何尺寸 -> 使用模型 defaultResolution
    const res3 = JSON.parse(String(await tool.invoke({ prompt: "default landscape" }))) as {
      ok: boolean;
    };
    expect(res3.ok).toBe(true);
    expect(capturedBodies[2]?.size).toBe("1536x1024");

    // 4. 同时显式传 aspect_ratio 与精确像素 resolution -> 显式像素分辨率优先
    const res4 = JSON.parse(
      String(
        await tool.invoke({
          prompt: "explicit pixel size",
          aspect_ratio: "9:16",
          resolution: "1024x1024"
        })
      )
    ) as { ok: boolean };
    expect(res4.ok).toBe(true);
    expect(capturedBodies[3]?.size).toBe("1024x1024");

    // 5. 同时显式传 aspect_ratio 与非像素档位 resolution -> 按 aspect_ratio 映射
    const res5 = JSON.parse(
      String(
        await tool.invoke({
          prompt: "tier resolution with aspect ratio",
          aspect_ratio: "9:16",
          resolution: "2K"
        })
      )
    ) as { ok: boolean };
    expect(res5.ok).toBe(true);
    expect(capturedBodies[4]?.size).toBe("1024x1536");
  });

  it("OpenAI 兼容生视频：显式纵向宽高比优先于冲突的模型默认像素尺寸，并正确协同档位分辨率", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    let jobSeq = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/videos")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedBodies.push(body);
        jobSeq += 1;
        return new Response(JSON.stringify({ id: `vid-${jobSeq}`, status: "completed" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.endsWith("/content")) {
        return new Response(Buffer.from("MP4_OK"), {
          status: 200,
          headers: { "Content-Type": "video/mp4" }
        });
      }
      return new Response("not found", { status: 404 });
    };

    const pixelDefaultVideoModel = makeModel({
      id: "mdl-sora-pixel-default",
      provider: "openai",
      model: "sora-2",
      baseUrl: "http://mock-openai.local/v1",
      outputModalities: ["video"],
      apiKey: "test-key",
      videoGenerationConfig: {
        defaultResolution: "1280x720"
      }
    });
    const tierDefaultVideoModel = makeModel({
      id: "mdl-sora-tier-default",
      provider: "openai",
      model: "sora-2",
      baseUrl: "http://mock-openai.local/v1",
      outputModalities: ["video"],
      apiKey: "test-key",
      videoGenerationConfig: {
        defaultAspectRatio: "9:16",
        defaultResolution: "1080p"
      }
    });

    const driver = createInMemoryDriver();
    const mw = createVideoGenerationMiddleware({
      availableVideoModels: [pixelDefaultVideoModel, tierDefaultVideoModel],
      defaultModelId: pixelDefaultVideoModel.id,
      resolveTarget: (modelId) => ({
        config:
          modelId === tierDefaultVideoModel.id ? tierDefaultVideoModel : pixelDefaultVideoModel,
        factoryOptions: { fetchImpl }
      }),
      fsDriver: driver.fs,
      onVideoProduced: vi.fn(),
      pollIntervalMs: 0
    });
    const tool = mw.tools?.[0]!;

    // 1. 默认 1280x720，只传 aspect_ratio: "9:16" -> 发送纵向 720x1280
    const r1 = JSON.parse(
      String(await tool.invoke({ prompt: "vertical reel", aspect_ratio: "9:16" }))
    ) as { ok: boolean };
    expect(r1.ok).toBe(true);
    expect(capturedBodies[0]?.size).toBe("720x1280");

    // 2. 未传任何尺寸 -> 使用模型默认 1280x720
    const r2 = JSON.parse(String(await tool.invoke({ prompt: "default video" }))) as {
      ok: boolean;
    };
    expect(r2.ok).toBe(true);
    expect(capturedBodies[1]?.size).toBe("1280x720");

    // 3. 同时显式传 aspect_ratio: "9:16" 与 resolution: "1080p" -> 组合为高清晰度纵向 1024x1792
    const r3 = JSON.parse(
      String(
        await tool.invoke({
          prompt: "hd vertical video",
          aspect_ratio: "9:16",
          resolution: "1080p"
        })
      )
    ) as { ok: boolean };
    expect(r3.ok).toBe(true);
    expect(capturedBodies[2]?.size).toBe("1024x1792");

    // 4. 同时显式传 aspect_ratio: "9:16" 与精确像素 resolution: "1280x720" -> 显式像素优先
    const r4 = JSON.parse(
      String(
        await tool.invoke({
          prompt: "explicit pixel video",
          aspect_ratio: "9:16",
          resolution: "1280x720"
        })
      )
    ) as { ok: boolean };
    expect(r4.ok).toBe(true);
    expect(capturedBodies[3]?.size).toBe("1280x720");

    // 5. 模型默认分辨率为档位 1080p，显式传 aspect_ratio: "9:16" 时仍保留高清晰度档位映射 1024x1792
    const r5 = JSON.parse(
      String(
        await tool.invoke({
          model_id: tierDefaultVideoModel.id,
          prompt: "tier default vertical",
          aspect_ratio: "9:16"
        })
      )
    ) as { ok: boolean };
    expect(r5.ok).toBe(true);
    expect(capturedBodies[4]?.size).toBe("1024x1792");
  });
});

describe("Issue #839: generate_image / generate_video 在调用供应商前静态校验 output_path", () => {
  it("generate_image 收到受限或非法 output_path 时立即报错，供应商请求次数为 0 且不落盘不发事件", async () => {
    const driver = createInMemoryDriver();
    const writeBinary = vi.fn(async (filePath: string) => ({ path: filePath }));
    const writeText = vi.fn(async (filePath: string) => ({ path: filePath }));
    driver.fs.writeBinary = writeBinary;
    driver.fs.write = writeText;

    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          data: [{ b64_json: Buffer.from("SHOULD_NOT_BE_CALLED").toString("base64") }]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    const onImageProduced = vi.fn();

    const openaiModel = makeModel({
      id: "mdl-img-guard",
      provider: "openai",
      model: "gpt-image-1",
      baseUrl: "http://mock-openai.local/v1",
      outputModalities: ["image"],
      apiKey: "test-key"
    });

    const mw = createImageGenerationMiddleware({
      availableImageModels: [openaiModel],
      defaultModelId: openaiModel.id,
      resolveTarget: () => ({
        config: openaiModel,
        factoryOptions: { fetchImpl: fetchMock }
      }),
      fsDriver: driver.fs,
      onImageProduced
    });
    const tool = mw.tools?.[0]!;

    for (const invalidPath of ["/.git/preview.png", "/../outside.png", "C:\\temp\\bad.png", "/.env.local"]) {
      const raw = await tool.invoke({
        prompt: "test",
        output_path: invalidPath
      });
      const parsed = JSON.parse(String(raw)) as { ok: boolean; error?: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toMatch(/受限|越界|非法路径/);
    }

    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(writeBinary).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(onImageProduced).not.toHaveBeenCalled();
  });

  it("generate_image 传入合法 output_path 时正常请求供应商并按返回图片数添加序号后缀", async () => {
    const driver = createInMemoryDriver();
    const writtenPaths: string[] = [];
    driver.fs.writeBinary = async (filePath: string) => {
      writtenPaths.push(filePath);
      return { path: filePath };
    };

    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          data: [
            { b64_json: Buffer.from("IMG_1").toString("base64") },
            { b64_json: Buffer.from("IMG_2").toString("base64") }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    const onImageProduced = vi.fn();

    const openaiModel = makeModel({
      id: "mdl-img-multi",
      provider: "openai",
      model: "gpt-image-1",
      baseUrl: "http://mock-openai.local/v1",
      outputModalities: ["image"],
      apiKey: "test-key"
    });

    const mw = createImageGenerationMiddleware({
      availableImageModels: [openaiModel],
      defaultModelId: openaiModel.id,
      resolveTarget: () => ({
        config: openaiModel,
        factoryOptions: { fetchImpl: fetchMock }
      }),
      fsDriver: driver.fs,
      onImageProduced
    });
    const tool = mw.tools?.[0]!;

    const raw = await tool.invoke({
      prompt: "two icons",
      count: 2,
      output_path: "/generated/preview.png"
    });
    const parsed = JSON.parse(String(raw)) as {
      ok: boolean;
      images?: Array<{ path: string }>;
    };

    expect(parsed.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(writtenPaths).toEqual(["/generated/preview_1.png", "/generated/preview_2.png"]);
    expect(parsed.images?.map((item) => item.path)).toEqual([
      "/generated/preview_1.png",
      "/generated/preview_2.png"
    ]);
    expect(onImageProduced).toHaveBeenCalledTimes(2);
  });

  it("generate_video 收到受限 output_path 时同样在提交供应商请求前拦截", async () => {
    const driver = createInMemoryDriver();
    const fetchMock = vi.fn<typeof fetch>();
    const onVideoProduced = vi.fn();

    const videoModel = makeModel({
      id: "mdl-vid-guard",
      provider: "openai",
      model: "sora-2",
      baseUrl: "http://mock-openai.local/v1",
      outputModalities: ["video"],
      apiKey: "test-key"
    });

    const mw = createVideoGenerationMiddleware({
      availableVideoModels: [videoModel],
      defaultModelId: videoModel.id,
      resolveTarget: () => ({
        config: videoModel,
        factoryOptions: { fetchImpl: fetchMock }
      }),
      fsDriver: driver.fs,
      onVideoProduced
    });
    const tool = mw.tools?.[0]!;

    const raw = await tool.invoke({
      prompt: "test video",
      output_path: "/.git/clip.mp4"
    });
    const parsed = JSON.parse(String(raw)) as { ok: boolean; error?: string };

    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/受限|越界/);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(onVideoProduced).not.toHaveBeenCalled();
  });
});
