import { HumanMessage } from "@langchain/core/messages";
import { describe, expect, it, beforeEach } from "vitest";
import {
  HarnessSettingsSchema,
  resolveEffectiveModelConfig,
  resolveModelDisplayedReasoningEffort,
  resolveModelSupportedReasoningEfforts,
  type ModelConfig
} from "@tracking-harness/protocol";
import {
  BUILTIN_MODEL_CATALOG,
  clearResolvedProviderBaseUrlCache,
  createChatModel,
  fetchProviderModels,
  GeminiApiError,
  GeminiChatModel,
  HarnessEngine,
  isRetryableTransientModelError,
  normalizeSupportedEfforts,
  resolveEffectiveReasoningEffort,
  resolveOpenAICompletionsMaxTokensField,
  resolveReportedReasoningEffort
} from "../index.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
          return String((part as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .join("");
  }
  return String(content ?? "");
}

function makeBaseModelConfig(overrides: Partial<ModelConfig>): ModelConfig {
  return {
    id: "m-test",
    provider: "openai",
    model: "test-model",
    label: "Test Model",
    enabled: true,
    supportsReasoning: true,
    reasoningEffort: "high",
    contextWindowTokens: 200_000,
    maxOutputTokens: 16_384,
    temperature: 0.2,
    fallbackModels: [],
    ...overrides
  };
}

function createAnthropicSuccessResponse(text = "ok"): Response {
  return new Response(
    JSON.stringify({
      id: "msg_test_01",
      type: "message",
      role: "assistant",
      model: "claude-opus-4-7",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 6 }
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" }
    }
  );
}

function createOpenAICompletionsSseResponse(text = "ok", model = "test-model"): Response {
  const sse = [
    `data: ${JSON.stringify({
      id: "chatcmpl_test_1",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
    })}`,
    "",
    `data: ${JSON.stringify({
      id: "chatcmpl_test_1",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
    })}`,
    "",
    "data: [DONE]",
    ""
  ].join("\n");
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

function createGeminiSseResponse(frames: unknown[]): Response {
  const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

/**
 * 覆盖 #774、#775、#776、#777、#778 五项模型协议与供应商适配回归测试。
 *
 * @author ding.shichen
 */
describe("Provider & model protocol regressions (#774-#778)", () => {
  beforeEach(() => {
    clearResolvedProviderBaseUrlCache();
  });

  // =========================================================================
  // #774: Claude Opus 4.7 自适应思考配置与新旧模型兼容
  // =========================================================================
  describe("#774 Anthropic adaptive thinking & legacy budget compatibility", () => {
    it("uses thinking.type=adaptive and output_config.effort for Claude Opus 4.7 when reasoning is enabled", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return createAnthropicSuccessResponse("opus-4-7-adaptive-ok");
      };

      for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
        const cfg = makeBaseModelConfig({
          provider: "anthropic",
          model: "claude-opus-4-7",
          baseUrl: "https://anthropic-fixture.test",
          apiKey: "sk-ant-test",
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "low", "medium", "high", "xhigh", "max"],
          reasoningEffort: effort,
          maxOutputTokens: 16_384,
          temperature: 0.2
        });
        expect(resolveReportedReasoningEffort(cfg)).toBe(effort);

        const model = createChatModel(cfg, {
          fetchImpl: mockFetch,
          transientRetry: { maxRetries: 0 }
        });
        const res = await model.invoke([new HumanMessage("hi")]);
        expect(String(res.content)).toContain("opus-4-7-adaptive-ok");
      }

      expect(capturedBodies).toHaveLength(5);
      for (const [idx, expectedEffort] of (["low", "medium", "high", "xhigh", "max"] as const).entries()) {
        const body = capturedBodies[idx]!;
        expect(body.thinking).toEqual({ type: "adaptive" });
        expect(body.output_config).toEqual({ effort: expectedEffort });
        expect(body.temperature).toBeUndefined();
      }
    });

    it("omits temperature and output_config for Claude Opus 4.7 when thinking is explicitly off or disabled", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return createAnthropicSuccessResponse("opus-4-7-off-ok");
      };

      const offCfg = makeBaseModelConfig({
        provider: "anthropic",
        model: "claude-opus-4-7",
        baseUrl: "https://anthropic-fixture.test",
        apiKey: "sk-ant-test",
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "low", "medium", "high", "xhigh"],
        reasoningEffort: "off",
        maxOutputTokens: 16_384,
        temperature: 0.2
      });
      expect(resolveReportedReasoningEffort(offCfg)).toBe("off");

      const modelOff = createChatModel(offCfg, {
        fetchImpl: mockFetch,
        transientRetry: { maxRetries: 0 }
      });
      await modelOff.invoke([new HumanMessage("hi")]);

      const nonReasoningCfg = makeBaseModelConfig({
        provider: "anthropic",
        model: "claude-opus-4-7",
        baseUrl: "https://anthropic-fixture.test",
        apiKey: "sk-ant-test",
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        reasoningEffort: "high",
        maxOutputTokens: 16_384,
        temperature: 0.3
      });
      const modelDisabled = createChatModel(nonReasoningCfg, {
        fetchImpl: mockFetch,
        transientRetry: { maxRetries: 0 }
      });
      await modelDisabled.invoke([new HumanMessage("hi")]);

      expect(capturedBodies).toHaveLength(2);
      expect(capturedBodies[0]!.thinking).toEqual({ type: "disabled" });
      expect(capturedBodies[0]!.output_config).toBeUndefined();
      expect(capturedBodies[0]!.temperature).toBeUndefined();

      expect(capturedBodies[1]!.thinking).toBeUndefined();
      expect(capturedBodies[1]!.output_config).toBeUndefined();
      expect(capturedBodies[1]!.temperature).toBeUndefined();
    });

    it("uses adaptive thinking on Claude 4.6 (clamping xhigh to high) and keeps fixed budget_tokens on legacy Claude 4.5", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return createAnthropicSuccessResponse("ok");
      };

      // Claude 4.6 开启推理（xhigh 收敛为 high）
      const sonnet46OnCfg = makeBaseModelConfig({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        baseUrl: "https://anthropic-fixture.test",
        apiKey: "sk-ant-test",
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "low", "medium", "high", "xhigh", "max"],
        reasoningEffort: "xhigh",
        maxOutputTokens: 16_384,
        temperature: 0.2
      });
      expect(resolveReportedReasoningEffort(sonnet46OnCfg)).toBe("high");
      await createChatModel(sonnet46OnCfg, {
        fetchImpl: mockFetch,
        transientRetry: { maxRetries: 0 }
      }).invoke([new HumanMessage("hi")]);

      // 旧版 Claude Sonnet 4.5 开启推理：继续使用 thinking.type=enabled + budget_tokens
      const legacyOnCfg = makeBaseModelConfig({
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        baseUrl: "https://anthropic-fixture.test",
        apiKey: "sk-ant-test",
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "low", "medium", "high", "xhigh"],
        reasoningEffort: "high",
        maxOutputTokens: 16_384,
        temperature: 0.2
      });
      await createChatModel(legacyOnCfg, {
        fetchImpl: mockFetch,
        transientRetry: { maxRetries: 0 }
      }).invoke([new HumanMessage("hi")]);

      // 旧版 Claude Sonnet 4.5 关闭推理：thinking.type=disabled 且保留 temperature
      const legacyOffCfg = makeBaseModelConfig({
        ...legacyOnCfg,
        reasoningEffort: "off",
        temperature: 0.4
      });
      await createChatModel(legacyOffCfg, {
        fetchImpl: mockFetch,
        transientRetry: { maxRetries: 0 }
      }).invoke([new HumanMessage("hi")]);

      expect(capturedBodies).toHaveLength(3);
      expect(capturedBodies[0]!.thinking).toEqual({ type: "adaptive" });
      expect(capturedBodies[0]!.output_config).toEqual({ effort: "high" });
      expect(capturedBodies[0]!.temperature).toBeUndefined();

      expect(capturedBodies[1]!.thinking).toEqual({ type: "enabled", budget_tokens: 10_000 });
      expect(capturedBodies[1]!.output_config).toBeUndefined();
      expect(capturedBodies[1]!.temperature).toBeUndefined();

      expect(capturedBodies[2]!.thinking).toEqual({ type: "disabled" });
      expect(capturedBodies[2]!.output_config).toBeUndefined();
      expect(capturedBodies[2]!.temperature).toBe(0.4);
    });
  });

  // =========================================================================
  // #775: Gemini 3 Pro Preview 不支持 MEDIUM，目录、回显与出站一致
  // =========================================================================
  describe("#775 Gemini 3 Pro Preview thinking level constraints", () => {
    it("excludes medium from builtin catalog and synced efforts for gemini-3-pro-preview while keeping it for gemini-3.1-pro", () => {
      const gemini3Pro = BUILTIN_MODEL_CATALOG.find(
        (entry) => entry.id === "google/gemini-3-pro-preview"
      );
      expect(gemini3Pro).toBeDefined();
      expect(gemini3Pro!.supportedReasoningEfforts).toEqual(["low", "high"]);

      const gemini31Pro = BUILTIN_MODEL_CATALOG.find(
        (entry) => entry.id === "google/gemini-3.1-pro-preview"
      );
      expect(gemini31Pro).toBeDefined();
      expect(gemini31Pro!.supportedReasoningEfforts).toEqual(["low", "medium", "high"]);

      // 外部目录同步即便声明了 medium/off，对 gemini-3-pro-preview 仍收敛为 [low, high]
      expect(
        normalizeSupportedEfforts(["off", "low", "medium", "high"], true, "gemini-3-pro-preview")
      ).toEqual(["low", "high"]);
      expect(
        normalizeSupportedEfforts(undefined, true, "gemini-3-pro-preview")
      ).toEqual(["low", "high"]);

      // gemini-3.1-pro 保留 medium
      expect(
        normalizeSupportedEfforts(["low", "medium", "high"], true, "gemini-3.1-pro-preview")
      ).toEqual(["low", "medium", "high"]);
      expect(
        normalizeSupportedEfforts(undefined, true, "gemini-3.1-pro-preview")
      ).toEqual(["low", "medium", "high"]);
    });

    it("deterministically falls back saved medium config on gemini-3-pro-preview to HIGH and still sends MEDIUM for gemini-3.1-pro", async () => {
      const legacySaved3ProCfg = makeBaseModelConfig({
        provider: "google-genai",
        model: "gemini-3-pro-preview",
        baseUrl: "https://gemini-fixture.test",
        apiKey: "gm-test-key",
        supportsReasoning: true,
        // 模拟历史保存的旧目录配置仍包含 medium
        supportedReasoningEfforts: ["off", "low", "medium", "high"],
        reasoningEffort: "medium"
      });

      expect(resolveModelSupportedReasoningEfforts(legacySaved3ProCfg)).toEqual(["low", "high"]);
      expect(resolveModelDisplayedReasoningEffort(legacySaved3ProCfg, null)).toBe("high");
      expect(resolveModelDisplayedReasoningEffort(legacySaved3ProCfg, "medium")).toBe("high");
      expect(resolveEffectiveReasoningEffort(legacySaved3ProCfg)).toBe("high");
      expect(resolveReportedReasoningEffort(legacySaved3ProCfg)).toBe("high");

      const capturedLevels: Array<{ url: string; thinkingLevel?: string }> = [];
      const strictGeminiFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
        };
        const level = body.generationConfig?.thinkingConfig?.thinkingLevel;
        capturedLevels.push({ url, thinkingLevel: level });

        // 模拟 Google 原生 API：gemini-3-pro-preview 仅接受 LOW / HIGH，收到 MEDIUM 返回 400
        if (url.includes("gemini-3-pro-preview") && level !== "LOW" && level !== "HIGH") {
          return new Response(
            JSON.stringify({
              error: { code: 400, status: "INVALID_ARGUMENT", message: `Unsupported thinkingLevel: ${level}` }
            }),
            { status: 400, headers: { "content-type": "application/json" } }
          );
        }
        return createGeminiSseResponse([
          {
            candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 }
          }
        ]);
      };

      const pro3Model = createChatModel(legacySaved3ProCfg, {
        fetchImpl: strictGeminiFetch,
        transientRetry: { maxRetries: 0 }
      });
      const pro3Result = await pro3Model.invoke([new HumanMessage("hello")]);
      expect(extractMessageText(pro3Result.content)).toBe("ok");

      // Gemini 3.1 Pro 仍可发送 MEDIUM
      const pro31Cfg = makeBaseModelConfig({
        provider: "google-genai",
        model: "gemini-3.1-pro-preview",
        baseUrl: "https://gemini-fixture.test",
        apiKey: "gm-test-key",
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "medium", "high"],
        reasoningEffort: "medium"
      });
      expect(resolveEffectiveReasoningEffort(pro31Cfg)).toBe("medium");
      expect(resolveReportedReasoningEffort(pro31Cfg)).toBe("medium");

      const pro31Model = createChatModel(pro31Cfg, {
        fetchImpl: strictGeminiFetch,
        transientRetry: { maxRetries: 0 }
      });
      const pro31Result = await pro31Model.invoke([new HumanMessage("hello")]);
      expect(extractMessageText(pro31Result.content)).toBe("ok");

      expect(capturedLevels).toEqual([
        {
          url: "https://gemini-fixture.test/v1beta/models/gemini-3-pro-preview:streamGenerateContent?alt=sse",
          thinkingLevel: "HIGH"
        },
        {
          url: "https://gemini-fixture.test/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse",
          thinkingLevel: "MEDIUM"
        }
      ]);
    });
  });

  // =========================================================================
  // #776: Gemini promptFeedback 拦截反馈转换为明确失败结果
  // =========================================================================
  describe("#776 Gemini promptFeedback blockReason handling", () => {
    it("throws non-retryable GeminiApiError on feedback-only SSE frame and non-streaming JSON response", async () => {
      let sseCalls = 0;
      const sseBlockedFetch: typeof fetch = async () => {
        sseCalls += 1;
        return createGeminiSseResponse([
          {
            promptFeedback: {
              blockReason: "SAFETY",
              blockReasonMessage: "Blocked by safety filter",
              safetyRatings: [{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "HIGH", blocked: true }]
            }
          }
        ]);
      };

      const streamingModel = createChatModel(
        makeBaseModelConfig({
          provider: "google-genai",
          model: "gemini-2.5-flash",
          baseUrl: "https://gemini-fixture.test",
          apiKey: "gm-test-key"
        }),
        {
          fetchImpl: sseBlockedFetch,
          transientRetry: { maxRetries: 3, initialDelayMs: 1, maxDelayMs: 5 }
        }
      );

      let sseError: unknown;
      try {
        await streamingModel.invoke([new HumanMessage("blocked prompt")]);
      } catch (err) {
        sseError = err;
      }
      expect(sseError).toBeInstanceOf(GeminiApiError);
      const typedSseErr = sseError as GeminiApiError;
      expect(typedSseErr.code).toBe("SAFETY");
      expect(typedSseErr.blockReason).toBe("SAFETY");
      expect(typedSseErr.promptFeedback?.blockReason).toBe("SAFETY");
      expect(typedSseErr.message).toContain("SAFETY");
      expect(isRetryableTransientModelError(typedSseErr)).toBe(false);
      // 严禁把内容安全拦截当作瞬时故障重试
      expect(sseCalls).toBe(1);

      // 非流式 JSON 响应
      const jsonBlockedFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });

      const nonStreamingModel = new GeminiChatModel({
        model: "gemini-2.5-flash",
        apiKey: "gm-test-key",
        baseUrl: "https://gemini-fixture.test",
        streaming: false,
        fetchImpl: jsonBlockedFetch
      });

      await expect(nonStreamingModel.invoke([new HumanMessage("blocked")])).rejects.toMatchObject({
        name: "GeminiApiError",
        code: "PROHIBITED_CONTENT",
        blockReason: "PROHIBITED_CONTENT",
        promptFeedback: { blockReason: "PROHIBITED_CONTENT" }
      });
    });

    it("keeps normal text responses, non-blocking promptFeedback, and usage-only SSE frames working cleanly", async () => {
      // 1. 正常文本 + 非阻塞 promptFeedback + 尾部无正文用量帧
      const normalSseFetch: typeof fetch = async () =>
        createGeminiSseResponse([
          {
            promptFeedback: {
              blockReason: "BLOCK_REASON_UNSPECIFIED",
              safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT", probability: "NEGLIGIBLE" }]
            },
            candidates: [{ content: { role: "model", parts: [{ text: "hello world" }] } }]
          },
          {
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3, totalTokenCount: 11 }
          }
        ]);

      const streamModel = new GeminiChatModel({
        model: "gemini-2.5-flash",
        apiKey: "gm-test-key",
        baseUrl: "https://gemini-fixture.test",
        streaming: true,
        fetchImpl: normalSseFetch
      });
      const normalRes = await streamModel.invoke([new HumanMessage("hi")]);
      expect(extractMessageText(normalRes.content)).toBe("hello world");
      expect(normalRes.usage_metadata?.input_tokens).toBe(8);
      expect(normalRes.usage_metadata?.output_tokens).toBe(3);
      expect((normalRes.response_metadata as Record<string, unknown>).promptFeedback).toEqual({
        blockReason: "BLOCK_REASON_UNSPECIFIED",
        safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT", probability: "NEGLIGIBLE" }]
      });

      // 2. 仅有无正文用量帧（无 blockReason）不误抛错
      const usageOnlyFetch: typeof fetch = async () =>
        createGeminiSseResponse([
          {
            usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 0, totalTokenCount: 4 }
          }
        ]);
      const usageOnlyModel = new GeminiChatModel({
        model: "gemini-2.5-flash",
        apiKey: "gm-test-key",
        baseUrl: "https://gemini-fixture.test",
        streaming: true,
        fetchImpl: usageOnlyFetch
      });
      const usageOnlyRes = await usageOnlyModel.invoke([new HumanMessage("hi")]);
      expect(usageOnlyRes.usage_metadata?.input_tokens).toBe(4);
    });

    it("surfaces Gemini promptFeedback block as an explicit run error in HarnessEngine instead of empty reply", async () => {
      const driver = createInMemoryDriver();
      const blockedFetch: typeof fetch = async () =>
        createGeminiSseResponse([{ promptFeedback: { blockReason: "SAFETY" } }]);

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          fetchImpl: blockedFetch,
          transientRetry: { maxRetries: 0 }
        },
        autoClassifierModel: null
      });

      const currentSettings = await engine.getSettings();
      await engine.updateSettings({
        ...currentSettings,
        providers: [
          {
            id: "prov-gemini-776",
            name: "Gemini Test",
            type: "google-genai",
            baseUrl: "https://gemini-fixture.test",
            apiKey: "gm-test-key",
            enabled: true
          }
        ],
        models: [
          makeBaseModelConfig({
            id: "prov-gemini-776::gemini-2.5-flash",
            providerId: "prov-gemini-776",
            provider: "google-genai",
            model: "gemini-2.5-flash",
            label: "Gemini 2.5 Flash",
            supportsReasoning: false
          })
        ],
        activeModelId: "prov-gemini-776::gemini-2.5-flash"
      });

      const session = await engine.createSession({ title: "Gemini block test" });
      await engine.sendMessage({ sessionId: session.id, content: "trigger safety block" });
      const finalSummary = await waitForStatus(engine, session.id, ["error", "idle"]);
      expect(finalSummary.status).toBe("error");

      const events = await driver.persistence.events.readAfter(session.id, 0);
      const errorEvents = events.filter((e) => e.event.type === "error");
      expect(errorEvents.length).toBeGreaterThan(0);
      expect(JSON.stringify(errorEvents)).toContain("SAFETY");
    });
  });

  // =========================================================================
  // #777: OpenAI 自定义供应商发现与对话共用已解析协议根路径
  // =========================================================================
  describe("#777 OpenAI compatible root URL discovery-to-chat consistency", () => {
    it("reuses the /v1 root resolved during discovery when immediately invoking chat with the same provider config", async () => {
      const recordedPaths: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        );
        recordedPaths.push(url.pathname);
        if (url.pathname === "/v1/models") {
          return new Response(
            JSON.stringify({ data: [{ id: "fixture-model", object: "model" }] }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url.pathname === "/v1/chat/completions") {
          return createOpenAICompletionsSseResponse("hello from v1", "fixture-model");
        }
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      };

      const providerBaseUrl = "https://fixture.test";
      const discovered = await fetchProviderModels(
        { type: "openai", baseUrl: providerBaseUrl, apiKey: "sk-test" },
        { fetchImpl: mockFetch }
      );
      expect(discovered.map((m) => m.model)).toEqual(["fixture-model"]);

      const chatModel = createChatModel(
        makeBaseModelConfig({
          provider: "openai",
          baseUrl: providerBaseUrl,
          apiKey: "sk-test",
          model: discovered[0]!.model,
          supportsReasoning: false
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      );
      const reply = await chatModel.invoke([new HumanMessage("ping")]);
      expect(String(reply.content)).toBe("hello from v1");

      // 发现路径为 /models -> /v1/models，随后对话直接命中 /v1/chat/completions（不再请求 404 的 /chat/completions）
      expect(recordedPaths).toEqual(["/models", "/v1/models", "/v1/chat/completions"]);
    }, 20_000);

    it("supports full HarnessEngine discover-then-chat flow with a root-URL OpenAI provider", async () => {
      const recordedPaths: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        );
        recordedPaths.push(url.pathname);
        if (url.pathname === "/v1/models") {
          return new Response(
            JSON.stringify({ data: [{ id: "engine-v1-model", object: "model" }] }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url.pathname === "/v1/chat/completions") {
          return createOpenAICompletionsSseResponse("engine reply via v1", "engine-v1-model");
        }
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      };

      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          fetchImpl: mockFetch,
          transientRetry: { maxRetries: 0 }
        },
        autoClassifierModel: null
      });

      const currentSettings = await engine.getSettings();
      await engine.updateSettings({
        ...currentSettings,
        providers: [
          {
            id: "prov-openai-777",
            name: "Fixture OpenAI",
            type: "openai",
            baseUrl: "https://engine-fixture.test",
            apiKey: "sk-engine",
            enabled: true
          }
        ]
      });

      const { models } = await engine.fetchProviderModels({ providerId: "prov-openai-777" });
      expect(models.map((m) => m.model)).toEqual(["engine-v1-model"]);

      const updatedSettings = await engine.getSettings();
      await engine.updateSettings({
        ...updatedSettings,
        models: [
          makeBaseModelConfig({
            id: "prov-openai-777::engine-v1-model",
            providerId: "prov-openai-777",
            provider: "openai",
            model: "engine-v1-model",
            label: "Engine V1 Model",
            supportsReasoning: false
          })
        ],
        activeModelId: "prov-openai-777::engine-v1-model"
      });

      const session = await engine.createSession({ title: "Discover then chat" });
      await engine.sendMessage({ sessionId: session.id, content: "hello" });
      const finalSummary = await waitForStatus(engine, session.id, ["idle", "error"]);
      expect(finalSummary.status).toBe("idle");
      expect(recordedPaths).toEqual(["/models", "/v1/models", "/v1/chat/completions"]);
    }, 20_000);

    it("keeps existing /v1 configs and root-path proxies working and falls back on 404 when invoked without prior discovery", async () => {
      // 1. 已有 /v1 配置
      const v1Paths: string[] = [];
      const v1Fetch: typeof fetch = async (input) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        );
        v1Paths.push(url.pathname);
        if (url.pathname === "/v1/models") {
          return new Response(JSON.stringify({ data: [{ id: "m-v1" }] }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        if (url.pathname === "/v1/chat/completions") {
          return createOpenAICompletionsSseResponse("v1-ok", "m-v1");
        }
        return new Response("not found", { status: 404 });
      };
      await fetchProviderModels(
        { type: "openai", baseUrl: "https://already-v1.test/v1", apiKey: "sk-test" },
        { fetchImpl: v1Fetch }
      );
      const v1Reply = await createChatModel(
        makeBaseModelConfig({
          provider: "openai",
          baseUrl: "https://already-v1.test/v1",
          apiKey: "sk-test",
          model: "m-v1",
          supportsReasoning: false
        }),
        { fetchImpl: v1Fetch, transientRetry: { maxRetries: 0 } }
      ).invoke([new HumanMessage("hi")]);
      expect(String(v1Reply.content)).toBe("v1-ok");
      expect(v1Paths).toEqual(["/v1/models", "/v1/chat/completions"]);

      // 2. 确实在根路径提供接口的代理
      const rootPaths: string[] = [];
      const rootFetch: typeof fetch = async (input) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        );
        rootPaths.push(url.pathname);
        if (url.pathname === "/models") {
          return new Response(JSON.stringify({ data: [{ id: "m-root" }] }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        if (url.pathname === "/chat/completions") {
          return createOpenAICompletionsSseResponse("root-ok", "m-root");
        }
        return new Response("not found", { status: 404 });
      };
      await fetchProviderModels(
        { type: "openai", baseUrl: "https://root-only.test", apiKey: "sk-test" },
        { fetchImpl: rootFetch }
      );
      const rootReply = await createChatModel(
        makeBaseModelConfig({
          provider: "openai",
          baseUrl: "https://root-only.test",
          apiKey: "sk-test",
          model: "m-root",
          supportsReasoning: false
        }),
        { fetchImpl: rootFetch, transientRetry: { maxRetries: 0 } }
      ).invoke([new HumanMessage("hi")]);
      expect(String(rootReply.content)).toBe("root-ok");
      expect(rootPaths).toEqual(["/models", "/chat/completions"]);

      // 3. 未先调用发现（冷启动/重启后）直接对话，遇 404 自动回退 /v1 并缓存
      const coldPaths: string[] = [];
      const coldFetch: typeof fetch = async (input) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        );
        coldPaths.push(url.pathname);
        if (url.pathname === "/v1/chat/completions") {
          return createOpenAICompletionsSseResponse("cold-v1-ok", "m-cold");
        }
        return new Response("not found", { status: 404 });
      };
      const coldModel = createChatModel(
        makeBaseModelConfig({
          provider: "openai",
          baseUrl: "https://cold-v1-only.test",
          apiKey: "sk-test",
          model: "m-cold",
          supportsReasoning: false
        }),
        { fetchImpl: coldFetch, transientRetry: { maxRetries: 0 } }
      );
      const firstCold = await coldModel.invoke([new HumanMessage("first")]);
      const secondCold = await coldModel.invoke([new HumanMessage("second")]);
      expect(String(firstCold.content)).toBe("cold-v1-ok");
      expect(String(secondCold.content)).toBe("cold-v1-ok");
      expect(coldPaths).toEqual(["/chat/completions", "/v1/chat/completions", "/v1/chat/completions"]);
    });
  });

  // =========================================================================
  // #778: OpenAI 兼容推理模型自定义别名输出上限字段选择
  // =========================================================================
  describe("#778 OpenAI compatible max_completion_tokens vs max_tokens selection", () => {
    it("sends max_completion_tokens (and omits max_tokens) for custom-aliased reasoning models", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const strictNewFieldFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedBodies.push(body);
        if ("max_tokens" in body || typeof body.max_completion_tokens !== "number") {
          return new Response(
            JSON.stringify({
              error: {
                message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.",
                type: "invalid_request_error"
              }
            }),
            { status: 400, headers: { "content-type": "application/json" } }
          );
        }
        return createOpenAICompletionsSseResponse("reasoning-alias-ok", "company-reasoning");
      };

      const aliasCfg = makeBaseModelConfig({
        provider: "openai",
        baseUrl: "https://corp-proxy.test/v1",
        apiKey: "sk-corp",
        model: "company-reasoning",
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "medium", "high"],
        reasoningEffort: "high",
        maxOutputTokens: 16_384
      });
      expect(resolveOpenAICompletionsMaxTokensField(aliasCfg)).toBe("max_completion_tokens");

      const model = createChatModel(aliasCfg, {
        fetchImpl: strictNewFieldFetch,
        transientRetry: { maxRetries: 0 }
      });
      const res = await model.invoke([new HumanMessage("solve this")]);
      expect(String(res.content)).toBe("reasoning-alias-ok");
      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]!.max_completion_tokens).toBe(16_384);
      expect(capturedBodies[0]!.max_tokens).toBeUndefined();
    });

    it("sends max_tokens for legacy-only upstreams (non-reasoning models and explicit provider/model maxTokensField='max_tokens')", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const strictLegacyFieldFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedBodies.push(body);
        if ("max_completion_tokens" in body || typeof body.max_tokens !== "number") {
          return new Response(
            JSON.stringify({
              error: {
                message: "Unknown field: max_completion_tokens",
                type: "invalid_request_error"
              }
            }),
            { status: 400, headers: { "content-type": "application/json" } }
          );
        }
        return createOpenAICompletionsSseResponse("legacy-ok", String(body.model));
      };

      // 1. 非推理自定义模型默认使用 max_tokens
      const nonReasoningCfg = makeBaseModelConfig({
        provider: "openai",
        baseUrl: "https://legacy-proxy.test/v1",
        apiKey: "sk-legacy",
        model: "company-chat-legacy",
        supportsReasoning: false,
        maxOutputTokens: 8_192
      });
      expect(resolveOpenAICompletionsMaxTokensField(nonReasoningCfg)).toBe("max_tokens");
      const res1 = await createChatModel(nonReasoningCfg, {
        fetchImpl: strictLegacyFieldFetch,
        transientRetry: { maxRetries: 0 }
      }).invoke([new HumanMessage("hello")]);
      expect(String(res1.content)).toBe("legacy-ok");

      // 2. 供应商级声明 maxTokensField='max_tokens' 可覆盖推理别名，适配仅支持旧字段的上游
      const settings = HarnessSettingsSchema.parse({
        providers: [
          {
            id: "prov-legacy",
            name: "Legacy Relay",
            type: "openai",
            baseUrl: "https://legacy-proxy.test/v1",
            apiKey: "sk-legacy",
            maxTokensField: "max_tokens",
            enabled: true
          }
        ],
        models: [
          makeBaseModelConfig({
            id: "prov-legacy::company-reasoning",
            providerId: "prov-legacy",
            provider: "openai",
            model: "company-reasoning",
            supportsReasoning: true,
            maxOutputTokens: 16_384
          })
        ],
        activeModelId: "prov-legacy::company-reasoning"
      });
      const resolvedCfg = resolveEffectiveModelConfig(settings)!;
      expect(resolvedCfg.maxTokensField).toBe("max_tokens");
      expect(resolveOpenAICompletionsMaxTokensField(resolvedCfg)).toBe("max_tokens");

      const res2 = await createChatModel(resolvedCfg, {
        fetchImpl: strictLegacyFieldFetch,
        transientRetry: { maxRetries: 0 }
      }).invoke([new HumanMessage("reason with legacy max_tokens")]);
      expect(String(res2.content)).toBe("legacy-ok");

      expect(capturedBodies).toHaveLength(2);
      expect(capturedBodies[0]!.max_tokens).toBe(8_192);
      expect(capturedBodies[0]!.max_completion_tokens).toBeUndefined();
      expect(capturedBodies[1]!.max_tokens).toBe(16_384);
      expect(capturedBodies[1]!.max_completion_tokens).toBeUndefined();
    });

    it("honors explicit maxTokensField='max_completion_tokens' on non-reasoning aliases", () => {
      const cfg = makeBaseModelConfig({
        provider: "openai",
        baseUrl: "https://strict-new.test/v1",
        apiKey: "sk-strict",
        model: "company-fast-alias",
        supportsReasoning: false,
        maxTokensField: "max_completion_tokens",
        maxOutputTokens: 4_096
      });
      expect(resolveOpenAICompletionsMaxTokensField(cfg)).toBe("max_completion_tokens");
      const model = createChatModel(cfg, {
        fetchImpl: globalThis.fetch
      }) as unknown as { invocationParams: (o?: unknown) => Record<string, unknown> };
      const params = model.invocationParams({});
      expect(params.max_completion_tokens).toBe(4_096);
      expect(params.max_tokens).toBeUndefined();
    });
  });
});
