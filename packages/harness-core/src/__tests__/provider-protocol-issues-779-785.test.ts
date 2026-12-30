import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, AIMessageChunk, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";
import { createDeepAgent } from "deepagents/browser";
import { beforeEach, describe, expect, it } from "vitest";
import type { ModelConfig } from "@tracking-harness/protocol";
import {
  buildGeminiThinkingConfig,
  clearResolvedProviderBaseUrlCache,
  createChatModel,
  GeminiChatModel,
  HarnessEngine,
  parseGeminiResponseStream,
  resolveGemini25ThinkingBudgetLimits
} from "../index.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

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

function createGeminiJsonSseResponse(text = "ok"): Response {
  const frame = {
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        finishReason: "STOP"
      }
    ],
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 4,
      totalTokenCount: 14
    }
  };
  return new Response(`data: ${JSON.stringify(frame)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

function extractText(content: unknown): string {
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

class ScriptedTestChatModel extends BaseChatModel {
  private readonly onInvoke: () => string;

  constructor(onInvoke: () => string) {
    super({});
    this.onInvoke = onInvoke;
  }

  _llmType(): string {
    return "scripted-test";
  }

  bindTools(): this {
    return this;
  }

  async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): Promise<ChatResult> {
    let aggregated: ChatGenerationChunk | undefined;
    for await (const chunk of this._streamResponseChunks(messages, options, runManager)) {
      aggregated = aggregated ? aggregated.concat(chunk) : chunk;
    }
    return { generations: aggregated ? [aggregated] : [] };
  }

  async *_streamResponseChunks(
    _messages: BaseMessage[],
    _options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const reply = this.onInvoke();
    const chunk = new AIMessageChunk({
      content: reply,
      usage_metadata: { input_tokens: 12, output_tokens: 6, total_tokens: 18 }
    });
    await runManager?.handleLLMNewToken(reply, undefined, undefined, undefined, undefined, {
      chunk
    });
    yield new ChatGenerationChunk({ text: reply, message: chunk });
  }
}

/**
 * 覆盖 #779、#780、#781、#782、#785 五项核心运行时与模型协议回归测试。
 *
 * @author ding.shichen
 */
describe("Core runtime & provider protocol regressions (#779, #780, #781, #782, #785)", () => {
  beforeEach(() => {
    clearResolvedProviderBaseUrlCache();
  });

  // =========================================================================
  // #779: 备用模型缺 API Key 不得在主模型调用前阻断整轮，主模型失败后可跳过不可用备用项继续回退
  // =========================================================================
  describe("#779 Lazy fallback model instantiation & resilient fallback chain", () => {
    it("succeeds on primary model even when a configured fallback model lacks its API key env", async () => {
      const driver = createInMemoryDriver();
      const missingEnvName = "TH_TEST_MISSING_FALLBACK_KEY_779_A";
      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          envLookup: (key) => (key === missingEnvName ? undefined : process.env[key])
        }
      });

      await engine.updateSettings({
        activeModelId: "prov-mock::mock-primary",
        providers: [
          { id: "prov-mock", name: "Mock", type: "mock", enabled: true },
          {
            id: "prov-openai-missing",
            name: "Unconfigured OpenAI",
            type: "openai",
            baseUrl: "https://api.openai.com/v1",
            apiKeyEnv: missingEnvName,
            enabled: true
          }
        ],
        models: [
          makeBaseModelConfig({
            id: "prov-mock::mock-primary",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-primary",
            label: "Mock Primary",
            supportsReasoning: false,
            fallbackModels: ["prov-openai-missing::gpt-fallback"]
          }),
          makeBaseModelConfig({
            id: "prov-openai-missing::gpt-fallback",
            providerId: "prov-openai-missing",
            provider: "openai",
            model: "gpt-fallback",
            label: "Missing Key Fallback",
            apiKeyEnv: missingEnvName,
            fallbackModels: []
          })
        ]
      });

      const session = await engine.createSession({ title: "Issue 779 Primary Healthy" });
      await engine.sendMessage({ sessionId: session.id, content: "hello primary" });
      await waitForStatus(engine, session.id, "idle");

      const detail = await engine.getSessionDetail(session.id);
      expect(detail.session.status).toBe("idle");
      expect(detail.events.some((e) => e.event.type === "token.delta")).toBe(true);
      expect(detail.events.some((e) => e.event.type === "error")).toBe(false);
    });

    it("skips unavailable fallback lacking API key and succeeds with the next valid fallback when primary fails", async () => {
      const driver = createInMemoryDriver();
      const missingEnvName = "TH_TEST_MISSING_FALLBACK_KEY_779_B";
      const calledModels: string[] = [];

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          envLookup: (key) => (key === missingEnvName ? undefined : process.env[key]),
          mockModelFactory: (cfg) =>
            new ScriptedTestChatModel(() => {
              calledModels.push(cfg.model);
              if (cfg.model === "mock-primary-fail") {
                throw new Error("primary upstream 503 failure");
              }
              return "recovered-by-second-fallback";
            })
        }
      });

      await engine.updateSettings({
        activeModelId: "prov-mock::mock-primary-fail",
        providers: [
          { id: "prov-mock", name: "Mock", type: "mock", enabled: true },
          {
            id: "prov-openai-missing",
            name: "Unconfigured OpenAI",
            type: "openai",
            baseUrl: "https://api.openai.com/v1",
            apiKeyEnv: missingEnvName,
            enabled: true
          }
        ],
        models: [
          makeBaseModelConfig({
            id: "prov-mock::mock-primary-fail",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-primary-fail",
            label: "Failing Primary",
            supportsReasoning: false,
            fallbackModels: [
              "prov-openai-missing::gpt-broken",
              "prov-mock::mock-fallback-ok"
            ]
          }),
          makeBaseModelConfig({
            id: "prov-openai-missing::gpt-broken",
            providerId: "prov-openai-missing",
            provider: "openai",
            model: "gpt-broken",
            label: "Broken Fallback",
            apiKeyEnv: missingEnvName,
            fallbackModels: []
          }),
          makeBaseModelConfig({
            id: "prov-mock::mock-fallback-ok",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-fallback-ok",
            label: "Healthy Second Fallback",
            supportsReasoning: false,
            fallbackModels: []
          })
        ]
      });

      const session = await engine.createSession({ title: "Issue 779 Skip Broken Fallback" });
      await engine.sendMessage({ sessionId: session.id, content: "trigger fallback" });
      await waitForStatus(engine, session.id, "idle");

      expect(calledModels).toEqual(["mock-primary-fail", "mock-fallback-ok"]);
      const detail = await engine.getSessionDetail(session.id);
      const deltas = detail.events
        .filter((e) => e.event.type === "token.delta")
        .map((e) => (e.event.type === "token.delta" ? e.event.delta : ""))
        .join("");
      expect(deltas).toContain("recovered-by-second-fallback");
      expect(detail.events.some((e) => e.event.type === "error")).toBe(false);
    });

    it("preserves primary error when primary fails and all configured fallbacks are unavailable", async () => {
      const driver = createInMemoryDriver();
      const missingEnvName = "TH_TEST_MISSING_FALLBACK_KEY_779_C";
      let primaryAttempts = 0;

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          envLookup: (key) => (key === missingEnvName ? undefined : process.env[key]),
          mockModelFactory: () =>
            new ScriptedTestChatModel(() => {
              primaryAttempts += 1;
              throw new Error("primary-hard-failure-400");
            })
        }
      });

      await engine.updateSettings({
        activeModelId: "prov-mock::mock-primary-fail",
        providers: [
          { id: "prov-mock", name: "Mock", type: "mock", enabled: true },
          {
            id: "prov-openai-missing",
            name: "Unconfigured OpenAI",
            type: "openai",
            baseUrl: "https://api.openai.com/v1",
            apiKeyEnv: missingEnvName,
            enabled: true
          }
        ],
        models: [
          makeBaseModelConfig({
            id: "prov-mock::mock-primary-fail",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-primary-fail",
            label: "Failing Primary",
            supportsReasoning: false,
            fallbackModels: ["prov-openai-missing::gpt-broken"]
          }),
          makeBaseModelConfig({
            id: "prov-openai-missing::gpt-broken",
            providerId: "prov-openai-missing",
            provider: "openai",
            model: "gpt-broken",
            label: "Broken Fallback",
            apiKeyEnv: missingEnvName,
            fallbackModels: []
          })
        ]
      });

      const session = await engine.createSession({ title: "Issue 779 Primary Error Preserved" });
      await engine.sendMessage({ sessionId: session.id, content: "fail primary" });
      await waitForStatus(engine, session.id, "error");

      expect(primaryAttempts).toBe(1);
      const detail = await engine.getSessionDetail(session.id);
      const runErr = detail.events.find((e) => e.event.type === "error");
      expect(runErr?.event.type === "error" ? runErr.event.message : "").toContain(
        "primary-hard-failure-400"
      );
    });
  });

  // =========================================================================
  // #780: Deep Agents 用配置明确声明的输入模态同步 model.profile，避免静态 profile 抹除音频
  // =========================================================================
  describe("#780 Explicit inputModalities synced to model.profile before Deep Agents content filtering", () => {
    const SAMPLE_WAV_B64 = Buffer.from("RIFFxxxxWAVEfmt ").toString("base64");

    it("sends input_audio through createDeepAgent when custom OpenAI-compatible gpt-4o-mini declares audio input", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return createOpenAICompletionsSseResponse("heard-audio-ok", "gpt-4o-mini");
      };

      const model = createChatModel(
        makeBaseModelConfig({
          id: "custom-audio-gpt4o-mini",
          provider: "openai",
          model: "gpt-4o-mini",
          baseUrl: "https://audio-relay.test/v1",
          apiKey: "sk-audio-test",
          supportsVision: false,
          supportsReasoning: false,
          inputModalities: ["text", "audio"]
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      );

      const profile = (model as unknown as { profile?: Record<string, unknown> }).profile;
      expect(profile?.audioInputs).toBe(true);
      expect(profile?.imageInputs).toBe(false);
      expect(profile?.videoInputs).toBe(false);

      const agent = createDeepAgent({
        name: "audio-enabled-test-agent",
        model,
        tools: [],
        systemPrompt: "You are a concise assistant."
      });

      const result = (await agent.invoke({
        messages: [
          new HumanMessage({
            content: [
              { type: "text", text: "Transcribe this clip." },
              { type: "audio", mimeType: "audio/wav", data: SAMPLE_WAV_B64 }
            ]
          })
        ]
      })) as { messages: AIMessage[] };

      expect(extractText(result.messages[result.messages.length - 1]?.content)).toContain(
        "heard-audio-ok"
      );
      expect(capturedBodies).toHaveLength(1);
      const serialized = JSON.stringify(capturedBodies[0]);
      expect(serialized).not.toContain("does not support audio content");
      const messages = capturedBodies[0]!.messages as Array<{ role: string; content: unknown }>;
      const userMsg = messages.find((m) => m.role === "user");
      expect(Array.isArray(userMsg?.content)).toBe(true);
      expect(userMsg?.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "input_audio",
            input_audio: {
              data: SAMPLE_WAV_B64,
              format: "wav"
            }
          })
        ])
      );
    });

    it("scrubs audio into placeholder when inputModalities does not enable audio (even on custom or audio-named models)", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return createOpenAICompletionsSseResponse("audio-scrubbed-ok", "gpt-4o-mini");
      };

      const model = createChatModel(
        makeBaseModelConfig({
          id: "text-only-gpt4o-mini",
          provider: "openai",
          model: "gpt-4o-mini",
          baseUrl: "https://audio-relay.test/v1",
          apiKey: "sk-audio-test",
          supportsVision: true,
          supportsReasoning: false,
          inputModalities: ["text", "image"]
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      );

      const profile = (model as unknown as { profile?: Record<string, unknown> }).profile;
      expect(profile?.audioInputs).toBe(false);
      expect(profile?.imageInputs).toBe(true);

      const agent = createDeepAgent({
        name: "audio-disabled-test-agent",
        model,
        tools: [],
        systemPrompt: "You are a concise assistant."
      });

      await agent.invoke({
        messages: [
          new HumanMessage({
            content: [
              { type: "text", text: "Check audio" },
              { type: "audio", mimeType: "audio/wav", data: SAMPLE_WAV_B64 }
            ]
          })
        ]
      });

      expect(capturedBodies).toHaveLength(1);
      const serialized = JSON.stringify(capturedBodies[0]);
      expect(serialized).not.toContain("input_audio");
      expect(serialized).toContain("does not support audio content");

      // 无静态 profile 的自定义模型显式不启用音频时，也应设置 audioInputs: false 并拦截
      const customDisabled = createChatModel(
        makeBaseModelConfig({
          id: "custom-no-audio",
          provider: "openai",
          model: "corp-custom-model-v1",
          baseUrl: "https://audio-relay.test/v1",
          apiKey: "sk-audio-test",
          supportsReasoning: false,
          inputModalities: ["text"]
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      );
      const customProfile = (customDisabled as unknown as { profile?: Record<string, unknown> })
        .profile;
      expect(customProfile?.audioInputs).toBe(false);
      expect(customProfile?.imageInputs).toBe(false);
      expect(customProfile?.videoInputs).toBe(false);
    });
  });

  // =========================================================================
  // #781: Gemini 2.5 Flash / Flash-Lite / Pro 思考预算模型上下限与输出上限收敛
  // =========================================================================
  describe("#781 Gemini 2.5 model-specific thinkingBudget limits & maxOutputTokens clamping", () => {
    it("resolves model-specific bounds for Flash, Flash-Lite, and Pro", () => {
      expect(resolveGemini25ThinkingBudgetLimits("gemini-2.5-flash")).toEqual({
        min: 1,
        max: 24_576,
        canDisable: true
      });
      expect(resolveGemini25ThinkingBudgetLimits("gemini-2.5-flash-lite")).toEqual({
        min: 512,
        max: 24_576,
        canDisable: true
      });
      expect(resolveGemini25ThinkingBudgetLimits("gemini-2.5-pro")).toEqual({
        min: 128,
        max: 32_768,
        canDisable: false
      });
    });

    it("caps Flash/Flash-Lite max budget at 24576 while keeping Pro max at 32768", () => {
      expect(
        buildGeminiThinkingConfig({
          model: "gemini-2.5-flash",
          supportsReasoning: true,
          reasoningEffort: "max",
          maxOutputTokens: 65_536
        })
      ).toEqual({ thinkingBudget: 24_576, includeThoughts: true });

      expect(
        buildGeminiThinkingConfig({
          model: "gemini-2.5-flash-lite",
          supportsReasoning: true,
          reasoningEffort: "max",
          maxOutputTokens: 65_536
        })
      ).toEqual({ thinkingBudget: 24_576, includeThoughts: true });

      expect(
        buildGeminiThinkingConfig({
          model: "gemini-2.5-pro",
          supportsReasoning: true,
          reasoningEffort: "max",
          maxOutputTokens: 65_536
        })
      ).toEqual({ thinkingBudget: 32_768, includeThoughts: true });
    });

    it("reserves output headroom when maxOutputTokens is <= 1024 across Flash, Flash-Lite, and Pro", () => {
      // maxOutputTokens === 1024：三款模型均收敛至 512（保留 512 给正文，满足各自最小预算）
      expect(
        buildGeminiThinkingConfig({
          model: "gemini-2.5-flash",
          supportsReasoning: true,
          reasoningEffort: "high",
          maxOutputTokens: 1024
        })
      ).toEqual({ thinkingBudget: 512, includeThoughts: true });

      expect(
        buildGeminiThinkingConfig({
          model: "gemini-2.5-flash-lite",
          supportsReasoning: true,
          reasoningEffort: "high",
          maxOutputTokens: 1024
        })
      ).toEqual({ thinkingBudget: 512, includeThoughts: true });

      expect(
        buildGeminiThinkingConfig({
          model: "gemini-2.5-pro",
          supportsReasoning: true,
          reasoningEffort: "high",
          maxOutputTokens: 1024
        })
      ).toEqual({ thinkingBudget: 512, includeThoughts: true });

      // maxOutputTokens < 1024：Flash 可低至 1；Flash-Lite 低于 512 时安全降为 0；Pro 保持不低于硬下限 128
      expect(
        buildGeminiThinkingConfig({
          model: "gemini-2.5-flash",
          supportsReasoning: true,
          reasoningEffort: "high",
          maxOutputTokens: 512
        })
      ).toEqual({ thinkingBudget: 256, includeThoughts: true });

      expect(
        buildGeminiThinkingConfig({
          model: "gemini-2.5-flash",
          supportsReasoning: true,
          reasoningEffort: "low",
          maxOutputTokens: 128
        })
      ).toEqual({ thinkingBudget: 64, includeThoughts: true });

      expect(
        buildGeminiThinkingConfig({
          model: "gemini-2.5-flash-lite",
          supportsReasoning: true,
          reasoningEffort: "low",
          maxOutputTokens: 512
        })
      ).toEqual({ thinkingBudget: 0 });

      expect(
        buildGeminiThinkingConfig({
          model: "gemini-2.5-pro",
          supportsReasoning: true,
          reasoningEffort: "low",
          maxOutputTokens: 256
        })
      ).toEqual({ thinkingBudget: 128, includeThoughts: true });

      expect(
        buildGeminiThinkingConfig({
          model: "gemini-2.5-pro",
          supportsReasoning: true,
          reasoningEffort: "low",
          maxOutputTokens: 128
        })
      ).toEqual({ thinkingBudget: 128, includeThoughts: true });
    });

    it("sends clamped thinkingBudget in outbound Gemini REST generationConfig", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return createGeminiJsonSseResponse("budget-clamped-ok");
      };

      const smallOutputModel = createChatModel(
        makeBaseModelConfig({
          provider: "google-genai",
          model: "gemini-2.5-flash",
          apiKey: "gem-test-key",
          supportsReasoning: true,
          reasoningEffort: "high",
          maxOutputTokens: 1024
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      );
      await smallOutputModel.invoke([new HumanMessage("short reply")]);

      const largeOutputMaxModel = createChatModel(
        makeBaseModelConfig({
          provider: "google-genai",
          model: "gemini-2.5-flash",
          apiKey: "gem-test-key",
          supportsReasoning: true,
          reasoningEffort: "max",
          maxOutputTokens: 65_536
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      );
      await largeOutputMaxModel.invoke([new HumanMessage("deep reply")]);

      expect(capturedBodies).toHaveLength(2);
      const gen1 = capturedBodies[0]!.generationConfig as {
        maxOutputTokens?: number;
        thinkingConfig?: { thinkingBudget?: number; includeThoughts?: boolean };
      };
      const gen2 = capturedBodies[1]!.generationConfig as {
        maxOutputTokens?: number;
        thinkingConfig?: { thinkingBudget?: number; includeThoughts?: boolean };
      };

      expect(gen1.maxOutputTokens).toBe(1024);
      expect(gen1.thinkingConfig?.thinkingBudget).toBe(512);
      expect(gen1.thinkingConfig?.thinkingBudget).toBeLessThan(1024);

      expect(gen2.maxOutputTokens).toBe(65_536);
      expect(gen2.thinkingConfig?.thinkingBudget).toBe(24_576);
    });
  });

  // =========================================================================
  // #782: Gemini 走 Google OpenAI 兼容端点序列化显式推理档位（off -> none, low -> low）
  // =========================================================================
  describe("#782 Gemini on OpenAI-compatible endpoint serializes explicit reasoning_effort", () => {
    it("emits reasoning_effort='none' for off and 'low' for low on Google OpenAI-compatible endpoint", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return createOpenAICompletionsSseResponse("gemini-openai-ok", "gemini-2.5-flash");
      };

      const offModel = createChatModel(
        makeBaseModelConfig({
          provider: "openai",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
          apiKey: "gem-openai-key",
          model: "gemini-2.5-flash",
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "low"],
          reasoningEffort: "off"
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      );
      await offModel.invoke([new HumanMessage("fast answer")]);

      const lowModel = createChatModel(
        makeBaseModelConfig({
          provider: "openai",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
          apiKey: "gem-openai-key",
          model: "gemini-2.5-flash",
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "low"],
          reasoningEffort: "low"
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      );
      await lowModel.invoke([new HumanMessage("low thinking answer")]);

      const maxModel = createChatModel(
        makeBaseModelConfig({
          provider: "openai",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
          apiKey: "gem-openai-key",
          model: "gemini-2.5-flash",
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "low", "medium", "high", "max"],
          reasoningEffort: "max"
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      );
      await maxModel.invoke([new HumanMessage("max clamped to high")]);

      expect(capturedBodies).toHaveLength(3);
      expect(capturedBodies[0]!.reasoning_effort).toBe("none");
      expect(capturedBodies[1]!.reasoning_effort).toBe("low");
      expect(capturedBodies[2]!.reasoning_effort).toBe("high");
    });

    it("preserves existing behavior for non-reasoning or unsupported compatible endpoints and non-disableable Gemini Pro", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return createOpenAICompletionsSseResponse("compat-ok", "compat-model");
      };

      // 1. 不支持推理的普通兼容服务：不发送 reasoning_effort
      await createChatModel(
        makeBaseModelConfig({
          provider: "openai",
          baseUrl: "https://local-vllm.test/v1",
          apiKey: "sk-local",
          model: "qwen2.5-72b-instruct",
          supportsReasoning: false,
          reasoningEffort: "off"
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      ).invoke([new HumanMessage("plain chat")]);

      // 2. 通用第三方模型选择 off 时：不注入 reasoning_effort: "none"，避免不支持该值的兼容服务报 400
      await createChatModel(
        makeBaseModelConfig({
          provider: "openai",
          baseUrl: "https://local-vllm.test/v1",
          apiKey: "sk-local",
          model: "custom-reasoner",
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "low", "high"],
          reasoningEffort: "off"
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      ).invoke([new HumanMessage("third-party off")]);

      // 3. Gemini 2.5 Pro 在 Google OpenAI 兼容端点上不支持 reasoning_effort: "none"，不得发送 "none"
      await createChatModel(
        makeBaseModelConfig({
          provider: "openai",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
          apiKey: "gem-openai-key",
          model: "gemini-2.5-pro",
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "low", "high"],
          reasoningEffort: "off"
        }),
        { fetchImpl: mockFetch, transientRetry: { maxRetries: 0 } }
      ).invoke([new HumanMessage("pro off")]);

      expect(capturedBodies).toHaveLength(3);
      expect(capturedBodies[0]!.reasoning_effort).toBeUndefined();
      expect(capturedBodies[1]!.reasoning_effort).toBeUndefined();
      expect(capturedBodies[2]!.reasoning_effort).toBeUndefined();
    });
  });

  // =========================================================================
  // #785: Gemini SSE 按空行边界合并同一事件的多行 data 后解析
  // =========================================================================
  describe("#785 Gemini SSE multiline data event reassembly (CRLF, chunk splits, equivalence)", () => {
    function createChunkedStreamResponse(
      chunks: string[],
      contentType = "text/event-stream; charset=utf-8"
    ): Response {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) {
              controller.enqueue(encoder.encode(c));
            }
            controller.close();
          }
        }),
        {
          status: 200,
          headers: contentType ? { "content-type": contentType } : {}
        }
      );
    }

    it("reassembles multi-line data events identically to equivalent single-line data events via GeminiChatModel.invoke()", async () => {
      const payloadObj = {
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ text: "Multi-line Gemini SSE reply!" }]
            },
            finishReason: "STOP"
          }
        ],
        usageMetadata: {
          promptTokenCount: 18,
          candidatesTokenCount: 7,
          totalTokenCount: 25
        }
      };

      const prettyLines = JSON.stringify(payloadObj, null, 2).split("\n");
      const multiLineSse = `${prettyLines.map((line) => `data: ${line}`).join("\n")}\n\n`;
      const singleLineSse = `data: ${JSON.stringify(payloadObj)}\n\n`;

      const multiLineModel = new GeminiChatModel({
        model: "gemini-2.5-flash",
        apiKey: "gem-key",
        fetchImpl: async () => createChunkedStreamResponse([multiLineSse])
      });
      const singleLineModel = new GeminiChatModel({
        model: "gemini-2.5-flash",
        apiKey: "gem-key",
        fetchImpl: async () => createChunkedStreamResponse([singleLineSse])
      });

      const [multiRes, singleRes] = await Promise.all([
        multiLineModel.invoke([new HumanMessage("hello")]),
        singleLineModel.invoke([new HumanMessage("hello")])
      ]);

      expect(extractText(multiRes.content)).toBe("Multi-line Gemini SSE reply!");
      expect(extractText(multiRes.content)).toBe(extractText(singleRes.content));
      expect(multiRes.usage_metadata).toEqual(singleRes.usage_metadata);
    });

    it("handles CRLF boundaries, split \\r/\\n across network chunks, comments, and multiple events", async () => {
      // 故意把 \r 与 \n 切在不同分片边界，以及把单条多行 JSON 跨多个分片传输
      const chunks = [
        ": keep-alive heartbeat\r\n",
        "event: message\r",
        "\ndata: {\r",
        '\ndata:   "candidates": [{"content": {"role": "model", "parts": [{"text": "Part 1 "}]}}]\r\n',
        "data: }\r",
        "\n\r",
        "\ndata: {\r\n",
        'data:   "candidates": [{"content": {"role": "model", "parts": [{"text": "Part 2"}]}, "finishReason": "STOP"}]\r\n',
        "data: }"
      ];

      const events = [];
      for await (const ev of parseGeminiResponseStream(createChunkedStreamResponse(chunks))) {
        events.push(ev);
      }

      expect(events).toHaveLength(2);
      expect(events[0]?.candidates?.[0]?.content?.parts?.[0]?.text).toBe("Part 1 ");
      expect(events[1]?.candidates?.[0]?.content?.parts?.[0]?.text).toBe("Part 2");

      // 无 Content-Type 自动探测模式 + CRLF 多行 data 同样正常拼接
      const detectedEvents = [];
      for await (const ev of parseGeminiResponseStream(createChunkedStreamResponse(chunks, ""))) {
        detectedEvents.push(ev);
      }
      expect(detectedEvents).toEqual(events);

      // 端到端 GeminiChatModel.invoke() 验证完整文本拼接
      const model = new GeminiChatModel({
        model: "gemini-2.5-flash",
        apiKey: "gem-key",
        fetchImpl: async () => createChunkedStreamResponse(chunks)
      });
      const reply = await model.invoke([new HumanMessage("stream me")]);
      expect(extractText(reply.content)).toBe("Part 1 Part 2");
    });
  });
});
