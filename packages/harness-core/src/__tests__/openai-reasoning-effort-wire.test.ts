import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import type { ModelConfig, ReasoningEffort } from "@tracking-harness/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_MODEL_CATALOG,
  createChatModel,
  matchCatalogModels
} from "../index.js";

/**
 * 构造流式 OpenAI Chat Completions 最小成功 SSE 响应，用于拦截出站请求体。
 * @author ding.shichen
 */
function makeCompletionsSseResponse(model: string): Response {
  const payload =
    `data: ${JSON.stringify({
      id: "chatcmpl-wire-test",
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }]
    })}\n\n` + "data: [DONE]\n\n";
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

/**
 * 构造流式 OpenAI Responses API 最小成功 SSE 响应，用于拦截出站请求体。
 * @author ding.shichen
 */
function makeResponsesSseResponse(model: string): Response {
  const writeEvt = (type: string, data: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const payload =
    writeEvt("response.created", {
      response: { id: "resp_wire_1", model, status: "in_progress", output: [] }
    }) +
    writeEvt("response.output_text.delta", {
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: "ok"
    }) +
    writeEvt("response.completed", {
      response: {
        id: "resp_wire_1",
        model,
        status: "completed",
        output: [
          {
            id: "msg_1",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "ok", annotations: [] }]
          }
        ],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
      }
    });
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

function baseModelConfig(overrides: Partial<ModelConfig>): ModelConfig {
  return {
    id: "test-model",
    provider: "openai",
    model: "grok-4.7",
    label: "Grok 4.7",
    enabled: true,
    baseUrl: "https://relay.example.com/v1",
    apiKey: "sk-wire-test",
    supportsReasoning: true,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
    reasoningEffort: "high",
    contextWindowTokens: 500_000,
    maxOutputTokens: 128_000,
    temperature: 0.2,
    fallbackModels: [],
    ...overrides
  };
}

describe("OpenAI Completions / Responses 出站请求体推理强度透传", () => {
  it("grok-4.7 走 openai（Chat Completions）协议时真实携带 reasoning_effort，并保留 system 角色", async () => {
    const cases: Array<{ effort: ReasoningEffort; expected: string }> = [
      { effort: "low", expected: "low" },
      { effort: "medium", expected: "medium" },
      { effort: "high", expected: "high" },
      { effort: "xhigh", expected: "xhigh" }
    ];

    for (const item of cases) {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
        expect(String(url)).toBe("https://relay.example.com/v1/chat/completions");
        capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return makeCompletionsSseResponse("grok-4.7");
      });

      const model = createChatModel(
        baseModelConfig({
          provider: "openai",
          model: "grok-4.7",
          reasoningEffort: item.effort
        }),
        { fetchImpl }
      );

      let text = "";
      for await (const chunk of await model.stream([
        new SystemMessage("You are helpful."),
        new HumanMessage("ping")
      ])) {
        text += chunk.text;
      }

      expect(text).toBe("ok");
      expect(capturedBodies).toHaveLength(1);
      const body = capturedBodies[0]!;
      expect(body.model).toBe("grok-4.7");
      expect(body.reasoning_effort).toBe(item.expected);
      expect(body.temperature).toBeUndefined();
      // 保持 system 角色，避免第三方兼容网关不支持 developer 角色
      const messages = body.messages as Array<{ role: string }>;
      expect(messages[0]?.role).toBe("system");
    }
  });

  it("grok-4.7 走 openai-responses（Responses API）协议时真实携带 reasoning.effort 与 summary", async () => {
    for (const effort of ["high", "xhigh"] as const) {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
        expect(String(url)).toBe("https://relay.example.com/v1/responses");
        capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return makeResponsesSseResponse("grok-4.7");
      });

      const model = createChatModel(
        baseModelConfig({
          provider: "openai-responses",
          model: "grok-4.7",
          reasoningEffort: effort
        }),
        { fetchImpl }
      );

      let text = "";
      for await (const chunk of await model.stream([new HumanMessage("ping")])) {
        text += chunk.text;
      }

      expect(text).toBe("ok");
      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]!.reasoning).toEqual({ effort, summary: "auto" });
      expect(capturedBodies[0]!.reasoning_effort).toBeUndefined();
      expect(capturedBodies[0]!.temperature).toBeUndefined();
    }
  });

  it("覆盖 glm-*、带供应商前缀的 openai/gpt-5 及 gpt-5.2 关闭思考时的真实出站参数", async () => {
    const captured: Array<{ label: string; body: Record<string, unknown> }> = [];
    const makeCaptureFetch = (label: string, isResponses = false) =>
      vi.fn<typeof fetch>(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        captured.push({ label, body });
        return isResponses
          ? makeResponsesSseResponse(String(body.model))
          : makeCompletionsSseResponse(String(body.model));
      });

    // 1. GLM（GlmChatCompletions 子类）
    const glm = createChatModel(
      baseModelConfig({
        provider: "openai",
        model: "glm-5.3-flash",
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "low", "medium", "high"],
        reasoningEffort: "high"
      }),
      { fetchImpl: makeCaptureFetch("glm") }
    );
    for await (const _ of await glm.stream([new HumanMessage("hi")])) {
      // consume
    }

    // 2. 带供应商前缀的 openai/gpt-5（原本会因不满足 startsWith("gpt-5") 被丢弃）
    const prefixedGpt5 = createChatModel(
      baseModelConfig({
        provider: "openai-responses",
        model: "openai/gpt-5",
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "low", "medium", "high", "xhigh"],
        reasoningEffort: "xhigh"
      }),
      { fetchImpl: makeCaptureFetch("prefixed-gpt5", true) }
    );
    for await (const _ of await prefixedGpt5.stream([new HumanMessage("hi")])) {
      // consume
    }

    // 3. 带前缀的 openai/gpt-5.2 关闭思考 -> effort: "none"
    const prefixedGpt52Off = createChatModel(
      baseModelConfig({
        provider: "openai",
        model: "openai/gpt-5.2",
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "low", "medium", "high"],
        reasoningEffort: "off"
      }),
      { fetchImpl: makeCaptureFetch("prefixed-gpt52-off") }
    );
    for await (const _ of await prefixedGpt52Off.stream([new HumanMessage("hi")])) {
      // consume
    }

    expect(captured.find((c) => c.label === "glm")?.body.reasoning_effort).toBe("high");
    expect(captured.find((c) => c.label === "prefixed-gpt5")?.body.reasoning).toEqual({
      effort: "xhigh",
      summary: "auto"
    });
    const gpt52OffBody = captured.find((c) => c.label === "prefixed-gpt52-off")?.body;
    expect(gpt52OffBody?.reasoning_effort).toBe("none");
  });

  it("supportsReasoning=false、grok-4.7 选 off、以及未声明支持列表时的边界行为", async () => {
    const capture = async (overrides: Partial<ModelConfig>) => {
      let sentBody: Record<string, unknown> | undefined;
      const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return overrides.provider === "openai-responses"
          ? makeResponsesSseResponse(String(sentBody.model))
          : makeCompletionsSseResponse(String(sentBody.model));
      });
      const model = createChatModel(baseModelConfig(overrides), { fetchImpl });
      for await (const _ of await model.stream([new HumanMessage("hi")])) {
        // consume
      }
      return sentBody!;
    };

    // 1. supportsReasoning=false：严格不发送 reasoning_effort / reasoning，保留 temperature
    const disabledCompletions = await capture({
      provider: "openai",
      model: "grok-4.7",
      supportsReasoning: false,
      reasoningEffort: "high",
      temperature: 0.4
    });
    expect(disabledCompletions.reasoning_effort).toBeUndefined();
    expect(disabledCompletions.reasoning).toBeUndefined();
    expect(disabledCompletions.temperature).toBe(0.4);

    const disabledResponses = await capture({
      provider: "openai-responses",
      model: "grok-4.7",
      supportsReasoning: false,
      reasoningEffort: "high",
      temperature: 0.4
    });
    expect(disabledResponses.reasoning).toBeUndefined();
    expect(disabledResponses.temperature).toBe(0.4);

    // 2. grok-4.7 显式 off：不发送非法的 reasoning_effort="none"（xAI 对 grok-4.7 传 none 会 400）
    const grokOff = await capture({
      provider: "openai",
      model: "grok-4.7",
      supportsReasoning: true,
      supportedReasoningEfforts: ["off", "low", "medium", "high"],
      reasoningEffort: "off",
      temperature: 0.3
    });
    expect(grokOff.reasoning_effort).toBeUndefined();
    expect(grokOff.temperature).toBe(0.3);

    // 3. 未声明 supportedReasoningEfforts（空数组）时：
    //    仅支持到 high 的老推理模型（如 o3）降级为 high，其余模型（如 grok-4.7）保持 xhigh
    const legacyHighOnly = await capture({
      provider: "openai",
      model: "o3",
      supportsReasoning: true,
      supportedReasoningEfforts: [],
      reasoningEffort: "xhigh"
    });
    expect(legacyHighOnly.reasoning_effort).toBe("high");

    const unconfiguredGrok = await capture({
      provider: "openai",
      model: "grok-4.7",
      supportsReasoning: true,
      supportedReasoningEfforts: [],
      reasoningEffort: "xhigh"
    });
    expect(unconfiguredGrok.reasoning_effort).toBe("xhigh");
  });

  it("内置模型目录包含 grok-4.7 并能自动补齐推理能力与支持档位", () => {
    const entry = BUILTIN_MODEL_CATALOG.find((m) => m.id === "xai/grok-4.7");
    expect(entry).toBeDefined();
    expect(entry?.supportsReasoning).toBe(true);
    expect(entry?.supportedReasoningEfforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(entry?.defaultReasoningEffort).toBe("high");
    expect(entry?.suggestedProviderTypes).toEqual(["openai", "openai-responses"]);

    const directMatch = matchCatalogModels(BUILTIN_MODEL_CATALOG, "grok-4.7", "openai", 1);
    expect(directMatch[0]?.entry.id).toBe("xai/grok-4.7");
    expect(directMatch[0]?.score).toBeGreaterThanOrEqual(95);

    const aliasMatch = matchCatalogModels(BUILTIN_MODEL_CATALOG, "x-ai/grok-4.7", "openai-responses", 1);
    expect(aliasMatch[0]?.entry.id).toBe("xai/grok-4.7");
    expect(aliasMatch[0]?.score).toBeGreaterThanOrEqual(95);
  });
});
