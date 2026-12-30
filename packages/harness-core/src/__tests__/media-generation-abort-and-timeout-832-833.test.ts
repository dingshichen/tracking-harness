import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelConfig } from "@tracking-harness/protocol";
import { createImageGenerationMiddleware } from "../middleware/image-generation.js";
import { generateOpenAIVideos } from "../models/openai-video-generator.js";
import { createInMemoryDriver } from "./helpers/harness-core-helpers.js";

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

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Issue #832: generate_image 回合取消信号传递与迟到响应拦截", () => {
  it("OpenAI 兼容生图：供应商忽略 signal 并在取消后迟到返回时，不落盘也不触发 onImageProduced", async () => {
    const driver = createInMemoryDriver();
    const writeBinary = vi.fn(async (filePath: string) => ({ path: filePath }));
    const writeText = vi.fn(async (filePath: string) => ({ path: filePath }));
    driver.fs.writeBinary = writeBinary;
    driver.fs.write = writeText;

    const openaiModel = makeModel({
      id: "mdl-openai-img",
      provider: "openai",
      model: "gpt-image-1",
      baseUrl: "http://mock-openai.local/v1",
      outputModalities: ["image"],
      apiKey: "test-key"
    });

    const requestReceived = createDeferred<AbortSignal | undefined>();
    const responseGate = createDeferred<Response>();

    const fetchImpl: typeof fetch = async (_input, init) => {
      requestReceived.resolve(init?.signal ?? undefined);
      // 故意忽略 init.signal，模拟迟到返回的供应商响应
      return await responseGate.promise;
    };

    const onImageProduced = vi.fn();
    const mw = createImageGenerationMiddleware({
      availableImageModels: [openaiModel],
      defaultModelId: openaiModel.id,
      resolveTarget: () => ({
        config: openaiModel,
        factoryOptions: { fetchImpl }
      }),
      fsDriver: driver.fs,
      onImageProduced
    });

    const tool = mw.tools?.[0]!;
    const ac = new AbortController();
    const invokePromise = tool.invoke(
      { prompt: "sunset over harbor", output_path: "/generated/check.png" },
      { signal: ac.signal }
    );

    const passedSignal = await requestReceived.promise;
    expect(passedSignal).toBeDefined();
    expect(passedSignal?.aborted).toBe(false);

    ac.abort();
    await expect(invokePromise).rejects.toThrow();
    expect(passedSignal?.aborted).toBe(true);

    // 取消后再释放成功图片响应，确认绝不落盘、不发产物回调
    responseGate.resolve(
      new Response(
        JSON.stringify({
          data: [{ b64_json: Buffer.from("LATE_PNG_BYTES").toString("base64") }]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(writeBinary).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(onImageProduced).not.toHaveBeenCalled();
  });

  it("OpenAI 兼容生图：供应商尊重 signal 立即中止时，不落盘且不触发产物回调", async () => {
    const driver = createInMemoryDriver();
    const writeBinary = vi.fn(async (filePath: string) => ({ path: filePath }));
    driver.fs.writeBinary = writeBinary;

    const openaiModel = makeModel({
      id: "mdl-openai-img-respect",
      provider: "openai",
      model: "gpt-image-1",
      baseUrl: "http://mock-openai.local/v1",
      outputModalities: ["image"],
      apiKey: "test-key"
    });

    const requestReceived = createDeferred<void>();
    let fetchAborted = false;
    const fetchImpl: typeof fetch = (_input, init) => {
      requestReceived.resolve();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            fetchAborted = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true }
        );
      });
    };

    const onImageProduced = vi.fn();
    const mw = createImageGenerationMiddleware({
      availableImageModels: [openaiModel],
      defaultModelId: openaiModel.id,
      resolveTarget: () => ({
        config: openaiModel,
        factoryOptions: { fetchImpl }
      }),
      fsDriver: driver.fs,
      onImageProduced
    });

    const tool = mw.tools?.[0]!;
    const ac = new AbortController();
    const invokePromise = tool.invoke(
      { prompt: "snowy peaks", output_path: "/generated/respect.png" },
      { signal: ac.signal }
    );

    await requestReceived.promise;
    ac.abort();
    await expect(invokePromise).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 10));

    expect(fetchAborted).toBe(true);
    expect(writeBinary).not.toHaveBeenCalled();
    expect(onImageProduced).not.toHaveBeenCalled();
  });

  it("Gemini 生图：同样接收取消信号，并在取消后拦截迟到响应的落盘与事件发布", async () => {
    const driver = createInMemoryDriver();
    const writeBinary = vi.fn(async (filePath: string) => ({ path: filePath }));
    driver.fs.writeBinary = writeBinary;

    const geminiModel = makeModel({
      id: "mdl-gemini-img",
      provider: "google-genai",
      model: "gemini-2.5-flash-image",
      baseUrl: "http://mock-gemini.local",
      outputModalities: ["image"],
      apiKey: "test-gemini-key"
    });

    const requestReceived = createDeferred<AbortSignal | undefined>();
    const responseGate = createDeferred<Response>();

    const fetchImpl: typeof fetch = async (_input, init) => {
      requestReceived.resolve(init?.signal ?? undefined);
      return await responseGate.promise;
    };

    const onImageProduced = vi.fn();
    const ac = new AbortController();
    const mw = createImageGenerationMiddleware({
      availableImageModels: [geminiModel],
      defaultModelId: geminiModel.id,
      resolveTarget: () => ({
        config: geminiModel,
        factoryOptions: { fetchImpl }
      }),
      fsDriver: driver.fs,
      getAbortSignal: () => ac.signal,
      onImageProduced
    });

    const tool = mw.tools?.[0]!;
    const invokePromise = tool.invoke({
      prompt: "minimalist chair",
      output_path: "/generated/gemini.png"
    });

    const passedSignal = await requestReceived.promise;
    expect(passedSignal).toBeDefined();
    expect(passedSignal?.aborted).toBe(false);

    ac.abort();
    expect(passedSignal?.aborted).toBe(true);

    responseGate.resolve(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: "image/png",
                      data: Buffer.from("LATE_GEMINI_PNG").toString("base64")
                    }
                  }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const raw = await invokePromise;
    const parsed = JSON.parse(String(raw)) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(writeBinary).not.toHaveBeenCalled();
    expect(onImageProduced).not.toHaveBeenCalled();
  });
});

describe("Issue #833: OpenAI 兼容视频轮询超时截止控制", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const videoModel = makeModel({
    id: "mdl-sora",
    provider: "openai",
    model: "sora-2",
    baseUrl: "http://mock-openai.local/v1",
    outputModalities: ["video"],
    apiKey: "test-video-key"
  });

  it("状态请求挂起并忽略 signal 时，timeoutMs 到期应立即超时且迟到 completed 不触发内容下载", async () => {
    vi.useFakeTimers();
    const pollGate = createDeferred<Response>();
    let pollSignal: AbortSignal | undefined;
    let contentCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/videos")) {
        return new Response(JSON.stringify({ id: "v1", status: "queued" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.endsWith("/videos/v1")) {
        pollSignal = init?.signal ?? undefined;
        return await pollGate.promise;
      }
      if (url.endsWith("/videos/v1/content")) {
        contentCalls += 1;
        return new Response(Buffer.from("LATE_VIDEO_BYTES"), {
          status: 200,
          headers: { "Content-Type": "video/mp4" }
        });
      }
      return new Response("not found", { status: 404 });
    };

    let settledError: unknown = null;
    const runPromise = generateOpenAIVideos(
      videoModel,
      {
        prompt: "waves on shore",
        timeoutMs: 1_000,
        pollIntervalMs: 0,
        sleepImpl: async () => {}
      },
      { fetchImpl }
    ).catch((err) => {
      settledError = err;
    });

    // 推进 1,500ms 超过 1,000ms 超时预算
    await vi.advanceTimersByTimeAsync(1_500);
    await runPromise;

    expect(settledError).toBeInstanceOf(Error);
    expect((settledError as Error).message).toContain("超时");
    expect(pollSignal?.aborted).toBe(true);

    // 超时后再释放状态响应为 completed，绝不能再触发 /content 下载
    pollGate.resolve(
      new Response(JSON.stringify({ id: "v1", status: "completed" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(contentCalls).toBe(0);
  });

  it("正常轮询在 timeoutMs 预算内完成时，成功下载并返回视频", async () => {
    vi.useFakeTimers();
    let pollCount = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/videos")) {
        return new Response(JSON.stringify({ id: "v2", status: "queued" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.endsWith("/videos/v2")) {
        pollCount += 1;
        return new Response(
          JSON.stringify({ id: "v2", status: pollCount >= 2 ? "completed" : "in_progress" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/videos/v2/content")) {
        return new Response(Buffer.from("OK_VIDEO_BYTES"), {
          status: 200,
          headers: { "Content-Type": "video/mp4" }
        });
      }
      return new Response("not found", { status: 404 });
    };

    const runPromise = generateOpenAIVideos(
      videoModel,
      {
        prompt: "city timelapse",
        timeoutMs: 5_000,
        pollIntervalMs: 200
      },
      { fetchImpl }
    );

    await vi.advanceTimersByTimeAsync(500);
    const result = await runPromise;

    expect(pollCount).toBe(2);
    expect(result.jobId).toBe("v2");
    expect(result.videos).toHaveLength(1);
    expect(Buffer.from(result.videos[0]!.bytes).toString("utf8")).toBe("OK_VIDEO_BYTES");
  });

  it("用户主动取消时立即中止轮询并抛出取消错误，而非误报超时", async () => {
    vi.useFakeTimers();
    const pollGate = createDeferred<Response>();
    const ac = new AbortController();
    let contentCalls = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/videos")) {
        return new Response(JSON.stringify({ id: "v3", status: "queued" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.endsWith("/videos/v3")) {
        return await pollGate.promise;
      }
      if (url.endsWith("/videos/v3/content")) {
        contentCalls += 1;
        return new Response(Buffer.from("CANCELLED_VIDEO"), {
          status: 200,
          headers: { "Content-Type": "video/mp4" }
        });
      }
      return new Response("not found", { status: 404 });
    };

    let caught: unknown = null;
    const runPromise = generateOpenAIVideos(
      videoModel,
      {
        prompt: "mountain clouds",
        timeoutMs: 10_000,
        pollIntervalMs: 0,
        sleepImpl: async () => {},
        signal: ac.signal
      },
      { fetchImpl }
    ).catch((err) => {
      caught = err;
    });

    await Promise.resolve();
    await Promise.resolve();
    ac.abort(new Error("user cancelled video"));
    await runPromise;

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("user cancelled video");
    expect((caught as Error).message).not.toContain("超时");
    expect(contentCalls).toBe(0);
  });
});
