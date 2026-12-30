/**
 * 覆盖 #771 / #772 / #773 模型推理档位序列化、中控上报一致性、DeepSeek 思考控制与工具续轮 reasoning_content 回传。
 *
 * @author ding.shichen
 */
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import type { ModelConfig, ReasoningEffort } from "@tracking-harness/protocol";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createChatModel,
  resolveReportedReasoningEffort
} from "../models/provider-factory.js";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function buildCompletionsSse(
  deltas: Array<Record<string, unknown>>,
  finishReason: string = "stop"
): Response {
  const lines = deltas.map(
    (delta, idx) =>
      `data: ${JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion.chunk",
        created: 1,
        model: "test-model",
        choices: [
          {
            index: 0,
            delta,
            finish_reason: idx === deltas.length - 1 ? finishReason : null
          }
        ]
      })}\n\n`
  );
  lines.push("data: [DONE]\n\n");
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function buildResponsesSse(text: string): Response {
  const completedResponse = {
    id: "resp_test",
    object: "response",
    status: "completed",
    output: [
      {
        type: "message",
        id: "msg_test",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }]
      }
    ],
    usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 }
  };
  const payload =
    `event: response.output_text.delta\n` +
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n` +
    `event: response.completed\n` +
    `data: ${JSON.stringify({ type: "response.completed", response: completedResponse })}\n\n`;
  return new Response(payload, {
    headers: { "content-type": "text/event-stream" }
  });
}

function buildCompletionsJson(message: Record<string, unknown>, finishReason = "stop"): Response {
  return Response.json({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
  });
}

function makeModelConfig(overrides: Partial<ModelConfig> & Pick<ModelConfig, "provider" | "model">): ModelConfig {
  return {
    id: `test-${overrides.provider}-${overrides.model}`,
    label: overrides.model,
    enabled: true,
    supportsVision: false,
    supportsReasoning: true,
    supportedReasoningEfforts: ["off", "low", "medium", "high", "xhigh"],
    reasoningEffort: "xhigh",
    contextWindowTokens: 128_000,
    maxOutputTokens: 16_384,
    temperature: 0.2,
    fallbackModels: [],
    apiKey: "sk-test",
    ...overrides
  };
}

describe("#771 OpenAI Chat Completions 与 Responses 推理档位序列化与中控上报一致", () => {
  it("GPT-5.4 声明支持 xhigh 时，两种协议均发送 xhigh/high 并对上限 max 收敛且与中控上报完全一致", async () => {
    const completionsBodies: Array<Record<string, unknown>> = [];
    const responsesBodies: Array<Record<string, unknown>> = [];

    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (target.endsWith("/responses")) {
        responsesBodies.push(body);
        return buildResponsesSse("ok");
      }
      completionsBodies.push(body);
      return buildCompletionsSse([{ role: "assistant", content: "ok" }]);
    });

    const cases: Array<{
      requested: ReasoningEffort;
      supported: ReasoningEffort[];
      expectedOutbound: ReasoningEffort;
    }> = [
      {
        requested: "high",
        supported: ["off", "low", "medium", "high", "xhigh"],
        expectedOutbound: "high"
      },
      {
        requested: "xhigh",
        supported: ["off", "low", "medium", "high", "xhigh"],
        expectedOutbound: "xhigh"
      },
      {
        // 配置误含 max 时，OpenAI 官方模型上限收敛为 xhigh，上报值与出站值保持一致
        requested: "max",
        supported: ["off", "low", "medium", "high", "xhigh", "max"],
        expectedOutbound: "xhigh"
      }
    ];

    for (const item of cases) {
      const completionsConfig = makeModelConfig({
        provider: "openai",
        model: "gpt-5.4",
        baseUrl: "https://api.openai.com/v1",
        supportedReasoningEfforts: item.supported,
        reasoningEffort: item.requested
      });
      expect(resolveReportedReasoningEffort(completionsConfig)).toBe(item.expectedOutbound);
      const completionsModel = createChatModel(completionsConfig, { fetchImpl });
      for await (const _chunk of await completionsModel.stream([new HumanMessage("hi")])) {
        // consume
      }

      const responsesConfig = makeModelConfig({
        provider: "openai-responses",
        model: "gpt-5.4",
        baseUrl: "https://api.openai.com/v1",
        supportedReasoningEfforts: item.supported,
        reasoningEffort: item.requested
      });
      expect(resolveReportedReasoningEffort(responsesConfig)).toBe(item.expectedOutbound);
      const responsesModel = createChatModel(responsesConfig, { fetchImpl });
      for await (const _chunk of await responsesModel.stream([new HumanMessage("hi")])) {
        // consume
      }
    }

    expect(completionsBodies.map((b) => b.reasoning_effort)).toEqual(["high", "xhigh", "xhigh"]);
    expect(
      responsesBodies.map((b) => (b.reasoning as { effort?: string; summary?: string })?.effort)
    ).toEqual(["high", "xhigh", "xhigh"]);
    expect(
      responsesBodies.map((b) => (b.reasoning as { effort?: string; summary?: string })?.summary)
    ).toEqual(["auto", "auto", "auto"]);
  });

  it("仅支持到 high 的模型在两种协议下对 xhigh/max 均收敛为 high，且与中控上报一致", async () => {
    const completionsBodies: Array<Record<string, unknown>> = [];
    const responsesBodies: Array<Record<string, unknown>> = [];

    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (target.endsWith("/responses")) {
        responsesBodies.push(body);
        return buildResponsesSse("ok");
      }
      completionsBodies.push(body);
      return buildCompletionsSse([{ role: "assistant", content: "ok" }]);
    });

    const configs = [
      // 显式声明上限 high
      makeModelConfig({
        provider: "openai",
        model: "gpt-5.4",
        baseUrl: "https://api.openai.com/v1",
        supportedReasoningEfforts: ["low", "medium", "high"],
        reasoningEffort: "xhigh"
      }),
      // 未配置 supportedReasoningEfforts 的老一代仅支持 high 模型 o3
      makeModelConfig({
        provider: "openai",
        model: "o3",
        baseUrl: "https://api.openai.com/v1",
        supportedReasoningEfforts: [],
        reasoningEffort: "xhigh"
      }),
      makeModelConfig({
        provider: "openai-responses",
        model: "o3",
        baseUrl: "https://api.openai.com/v1",
        supportedReasoningEfforts: [],
        reasoningEffort: "max"
      })
    ];

    for (const cfg of configs) {
      expect(resolveReportedReasoningEffort(cfg)).toBe("high");
      const model = createChatModel(cfg, { fetchImpl });
      for await (const _chunk of await model.stream([new HumanMessage("hi")])) {
        // consume
      }
    }

    expect(completionsBodies.map((b) => b.reasoning_effort)).toEqual(["high", "high"]);
    expect(
      responsesBodies.map((b) => (b.reasoning as { effort?: string })?.effort)
    ).toEqual(["high"]);
  });

  it("第三方 OpenAI 兼容端点支持 max 的非 OpenAI 模型保留 reasoning_effort=max", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      captured.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return buildCompletionsSse([{ role: "assistant", content: "ok" }]);
    });

    const cfg = makeModelConfig({
      provider: "openai",
      model: "deepseek-v4-flash",
      baseUrl: "https://relay.example/v1",
      supportedReasoningEfforts: ["off", "low", "high", "max"],
      reasoningEffort: "max"
    });
    expect(resolveReportedReasoningEffort(cfg)).toBe("max");

    const model = createChatModel(cfg, { fetchImpl });
    for await (const _chunk of await model.stream([new HumanMessage("hi")])) {
      // consume
    }
    expect(captured[0]?.reasoning_effort).toBe("max");
  });
});

describe("#772 DeepSeek 供应商思考开关与受支持推理档位控制", () => {
  it("deepseek-v4-flash 选择 off / low / max / medium 时发送显式 thinking 与受支持 reasoning_effort", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      captured.push(body);
      return body.stream
        ? buildCompletionsSse([{ role: "assistant", content: "ok" }])
        : buildCompletionsJson({ role: "assistant", content: "ok" });
    });

    const scenarios: Array<{
      effort: ReasoningEffort;
      expectedThinking: { type: "enabled" | "disabled" };
      expectedReasoningEffort: string | undefined;
      expectedReported: ReasoningEffort;
      expectTemperature: boolean;
    }> = [
      {
        effort: "off",
        expectedThinking: { type: "disabled" },
        expectedReasoningEffort: undefined,
        expectedReported: "off",
        expectTemperature: true
      },
      {
        effort: "low",
        expectedThinking: { type: "enabled" },
        expectedReasoningEffort: "low",
        expectedReported: "low",
        expectTemperature: false
      },
      {
        effort: "max",
        expectedThinking: { type: "enabled" },
        expectedReasoningEffort: "max",
        expectedReported: "max",
        expectTemperature: false
      },
      {
        effort: "medium",
        expectedThinking: { type: "enabled" },
        expectedReasoningEffort: "high",
        expectedReported: "high",
        expectTemperature: false
      }
    ];

    for (const s of scenarios) {
      const cfg = makeModelConfig({
        provider: "deepseek",
        model: "deepseek-v4-flash",
        baseUrl: "https://api.deepseek.test/v1",
        supportedReasoningEfforts:
          s.effort === "medium" ? ["off", "low", "medium", "high", "max"] : ["off", "low", "high", "max"],
        reasoningEffort: s.effort,
        temperature: 0.35
      });
      expect(resolveReportedReasoningEffort(cfg)).toBe(s.expectedReported);
      const model = createChatModel(cfg, { fetchImpl });
      const res = await model.invoke([new HumanMessage("测试思考控制")]);
      expect(res.text).toBe("ok");
    }

    expect(captured).toHaveLength(4);
    scenarios.forEach((s, index) => {
      const body = captured[index]!;
      expect(body.thinking).toEqual(s.expectedThinking);
      expect(body.reasoning_effort).toBe(s.expectedReasoningEffort);
      if (s.expectTemperature) {
        expect(body.temperature).toBe(0.35);
      } else {
        expect(body.temperature).toBeUndefined();
      }
    });
  });

  it("旧模型配置（非思考 deepseek-chat 与经典固定思考 deepseek-reasoner）仍可正常调用且不注入多余控制字段", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      captured.push(body);
      return buildCompletionsJson({ role: "assistant", content: "legacy ok" });
    });

    const legacyChat = makeModelConfig({
      provider: "deepseek",
      model: "deepseek-chat",
      baseUrl: "https://api.deepseek.test/v1",
      supportsReasoning: false,
      supportedReasoningEfforts: [],
      reasoningEffort: "off",
      temperature: 0.4
    });
    expect(resolveReportedReasoningEffort(legacyChat)).toBeNull();
    const chatRes = await createChatModel(legacyChat, { fetchImpl }).invoke([new HumanMessage("hello")]);
    expect(chatRes.text).toBe("legacy ok");

    const legacyReasoner = makeModelConfig({
      provider: "deepseek",
      model: "deepseek-reasoner",
      baseUrl: "https://api.deepseek.test/v1",
      supportsReasoning: true,
      supportedReasoningEfforts: ["high"],
      reasoningEffort: "high",
      temperature: 0.4
    });
    expect(resolveReportedReasoningEffort(legacyReasoner)).toBe("high");
    const reasonerRes = await createChatModel(legacyReasoner, { fetchImpl }).invoke([
      new HumanMessage("think")
    ]);
    expect(reasonerRes.text).toBe("legacy ok");

    expect(captured).toHaveLength(2);
    expect(captured[0]!.thinking).toBeUndefined();
    expect(captured[0]!.reasoning_effort).toBeUndefined();
    expect(captured[0]!.temperature).toBe(0.4);
    expect(captured[1]!.thinking).toBeUndefined();
    expect(captured[1]!.reasoning_effort).toBeUndefined();
    expect(captured[1]!.temperature).toBeUndefined();
  });
});

describe("#773 思考模式工具调用续轮与多轮历史保留 reasoning_content", () => {
  const weatherTool = tool(async ({ city }) => `${city}: 晴 22°C`, {
    name: "get_weather",
    description: "查询城市天气",
    schema: z.object({ city: z.string() })
  });

  function createStrictDeepSeekToolFetch() {
    const requests: Array<{
      tools?: unknown[];
      messages: Array<{
        role: string;
        content?: unknown;
        reasoning_content?: unknown;
        tool_calls?: Array<{ id?: string; function?: { name?: string } }>;
        tool_call_id?: string;
      }>;
    }> = [];
    let callIndex = 0;

    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        stream?: boolean;
        tools?: unknown[];
        messages: Array<{
          role: string;
          content?: unknown;
          reasoning_content?: unknown;
          tool_calls?: Array<{ id?: string; function?: { name?: string } }>;
          tool_call_id?: string;
        }>;
      };

      // 按 DeepSeek 思考模式工具调用契约校验：带 tools 的续轮请求中，含 tool_calls 的助手消息必须携带 reasoning_content
      if (Array.isArray(body.tools) && body.tools.length > 0) {
        for (const msg of body.messages) {
          if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
            if (typeof msg.reasoning_content !== "string") {
              return Response.json(
                {
                  error: {
                    message:
                      "Missing `reasoning_content` field in the assistant message at tool call turn."
                  }
                },
                { status: 400 }
              );
            }
          }
        }
      }

      requests.push({ tools: body.tools, messages: body.messages });
      callIndex += 1;

      if (callIndex === 1) {
        if (body.stream) {
          return buildCompletionsSse(
            [
              { role: "assistant", reasoning_content: "先调用天气工具查询北京。" },
              {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_weather_1",
                    type: "function",
                    function: { name: "get_weather", arguments: '{"city":"Beijing"}' }
                  }
                ]
              }
            ],
            "tool_calls"
          );
        }
        return buildCompletionsJson(
          {
            role: "assistant",
            content: "",
            reasoning_content: "先调用天气工具查询北京。",
            tool_calls: [
              {
                id: "call_weather_1",
                type: "function",
                function: { name: "get_weather", arguments: '{"city":"Beijing"}' }
              }
            ]
          },
          "tool_calls"
        );
      }

      if (body.stream) {
        return buildCompletionsSse([
          { role: "assistant", reasoning_content: "已拿到天气结果，整理回复。" },
          { content: "北京今天晴，22°C。" }
        ]);
      }
      return buildCompletionsJson({
        role: "assistant",
        content: "北京今天晴，22°C。",
        reasoning_content: "已拿到天气结果，整理回复。"
      });
    });

    return { fetchImpl, requests };
  }

  it.each([
    {
      label: "DeepSeek 供应商 (流式)",
      provider: "deepseek" as const,
      mode: "stream" as const,
      baseUrl: "https://api.deepseek.test/v1"
    },
    {
      label: "DeepSeek 供应商 (非流式)",
      provider: "deepseek" as const,
      mode: "invoke" as const,
      baseUrl: "https://api.deepseek.test/v1"
    },
    {
      label: "OpenAI Chat Completions 兼容端点 (流式)",
      provider: "openai" as const,
      mode: "stream" as const,
      baseUrl: "https://api.deepseek.test/v1"
    },
    {
      label: "OpenAI Chat Completions 兼容端点 (非流式)",
      provider: "openai" as const,
      mode: "invoke" as const,
      baseUrl: "https://api.deepseek.test/v1"
    }
  ])("$label 在工具调用续轮与多轮带工具历史中均按原顺序保留 reasoning_content", async ({ provider, mode, baseUrl }) => {
    const { fetchImpl, requests } = createStrictDeepSeekToolFetch();
    const model = createChatModel(
      makeModelConfig({
        provider,
        model: "deepseek-v4-flash",
        baseUrl,
        supportedReasoningEfforts: ["off", "low", "high", "max"],
        reasoningEffort: "high"
      }),
      { fetchImpl }
    );
    if (mode === "invoke") {
      // 强制走非流式 _generate -> completionWithRetry({ stream: false }) 路径，确保覆盖非流式序列化分支
      (model as unknown as { streaming?: boolean }).streaming = false;
    }
    const bound = model.bindTools!([weatherTool]);

    // 第 1 轮：模型返回 reasoning_content + tool_calls
    const userTurn1 = new HumanMessage("北京天气怎么样？");
    let firstAssistant: AIMessage;
    if (mode === "stream") {
      const chunks = [];
      for await (const chunk of await bound.stream([userTurn1])) {
        chunks.push(chunk);
      }
      firstAssistant = chunks.reduce((acc, cur) => acc.concat(cur));
    } else {
      firstAssistant = await bound.invoke([userTurn1]);
    }
    expect(firstAssistant.additional_kwargs.reasoning_content).toBe("先调用天气工具查询北京。");
    expect(firstAssistant.tool_calls).toEqual([
      { id: "call_weather_1", name: "get_weather", args: { city: "Beijing" }, type: "tool_call" }
    ]);

    // 第 2 轮（工具结果续轮）：上游严格校验 assistant.reasoning_content 不缺失
    const toolResult1 = new ToolMessage({
      tool_call_id: "call_weather_1",
      name: "get_weather",
      content: "Beijing: 晴 22°C"
    });
    let secondAssistant: AIMessage;
    if (mode === "stream") {
      const chunks = [];
      for await (const chunk of await bound.stream([userTurn1, firstAssistant, toolResult1])) {
        chunks.push(chunk);
      }
      secondAssistant = chunks.reduce((acc, cur) => acc.concat(cur));
    } else {
      secondAssistant = await bound.invoke([userTurn1, firstAssistant, toolResult1]);
    }
    expect(secondAssistant.text).toContain("北京今天晴");

    expect(requests).toHaveLength(2);
    const turn2Messages = requests[1]!.messages;
    expect(turn2Messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(turn2Messages[1]!.reasoning_content).toBe("先调用天气工具查询北京。");
    expect(turn2Messages[1]!.tool_calls?.[0]?.id).toBe("call_weather_1");

    // 第 3 轮（包含工具声明的多轮历史）：保留所有历史思考消息的原有顺序和 reasoning_content 字段
    const userTurn2 = new HumanMessage("那上海呢？顺便看下附件图");
    const assistantTurn2Tool = new AIMessage({
      content: "",
      tool_calls: [{ id: "call_weather_2", name: "get_weather", args: { city: "Shanghai" }, type: "tool_call" }],
      additional_kwargs: { reasoning_content: "继续查询上海天气。" }
    });
    const toolResult2 = new ToolMessage({
      tool_call_id: "call_weather_2",
      name: "get_weather",
      content: [
        { type: "text", text: "Shanghai: 多云 20°C" },
        { type: "image", mimeType: "image/png", data: TINY_PNG_B64 }
      ]
    });
    const history = [
      userTurn1,
      firstAssistant,
      toolResult1,
      secondAssistant,
      userTurn2,
      assistantTurn2Tool,
      toolResult2
    ];
    if (mode === "stream") {
      for await (const _chunk of await bound.stream(history)) {
        // consume
      }
    } else {
      await bound.invoke(history);
    }

    expect(requests).toHaveLength(3);
    const turn3Messages = requests[2]!.messages;
    expect(turn3Messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
      "assistant",
      "tool",
      "user"
    ]);
    expect(turn3Messages[1]!.reasoning_content).toBe("先调用天气工具查询北京。");
    expect(turn3Messages[1]!.tool_calls?.[0]?.id).toBe("call_weather_1");
    expect(turn3Messages[3]!.reasoning_content).toBe("已拿到天气结果，整理回复。");
    expect(turn3Messages[5]!.reasoning_content).toBe("继续查询上海天气。");
    expect(turn3Messages[5]!.tool_calls?.[0]?.id).toBe("call_weather_2");
    // 同时确认多模态图片块规范化与 reasoning_content 协同生效（#814：role="tool" 仅保留文本，图片提升至后续合成 user 消息）
    expect(typeof turn3Messages[6]!.content).toBe("string");
    expect(String(turn3Messages[6]!.content)).toContain("Shanghai: 多云 20°C");
    expect(turn3Messages[7]!.content).toEqual([
      { type: "text", text: "Multimodal content returned by the preceding tool call(s):" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } }
    ]);
  });

  it("官方 OpenAI 端点（api.openai.com）保持严格字段兼容策略，不向历史助手消息注入 reasoning_content", async () => {
    const capturedMessages: Array<Array<Record<string, unknown>>> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<Record<string, unknown>>;
      };
      capturedMessages.push(body.messages);
      return buildCompletionsSse([{ role: "assistant", content: "official ok" }]);
    });

    const officialOpenAI = createChatModel(
      makeModelConfig({
        provider: "openai",
        model: "gpt-5.4",
        baseUrl: "https://api.openai.com/v1",
        reasoningEffort: "xhigh"
      }),
      { fetchImpl }
    );
    const bound = officialOpenAI.bindTools!([weatherTool]);

    const history = [
      new HumanMessage("之前用过 DeepSeek"),
      new AIMessage({
        content: "",
        tool_calls: [{ id: "call_prev", name: "get_weather", args: { city: "Beijing" }, type: "tool_call" }],
        additional_kwargs: { reasoning_content: "来自旧供应商的思考内容" }
      }),
      new ToolMessage({ tool_call_id: "call_prev", name: "get_weather", content: "ok" })
    ];

    for await (const _chunk of await bound.stream(history)) {
      // consume
    }

    expect(capturedMessages).toHaveLength(1);
    const assistantMsg = capturedMessages[0]!.find((m) => m.role === "assistant");
    expect(assistantMsg).toBeDefined();
    expect(assistantMsg?.reasoning_content).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(assistantMsg, "reasoning_content")).toBe(false);
  });

  it("带前缀的模型名（如 openai/gpt-5.4）在两种 OpenAI 协议下均不丢失 xhigh 推理档位，且并行流式续轮互不串台", async () => {
    const capturedByKey = new Map<string, Record<string, unknown>>();
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (target.endsWith("/responses")) {
        capturedByKey.set("responses", body);
        return buildResponsesSse("ok");
      }
      const messages = body.messages as Array<{ role?: string; content?: unknown }>;
      const userContent = String(messages[0]?.content ?? "");
      capturedByKey.set(userContent, body);
      return buildCompletionsSse([{ role: "assistant", content: `ack:${userContent}` }]);
    });

    // 1. openai/gpt-5.4 (Completions + Responses) 均发送 xhigh
    const prefixedCompletions = createChatModel(
      makeModelConfig({
        provider: "openai",
        model: "openai/gpt-5.4",
        baseUrl: "https://relay.example/v1",
        supportedReasoningEfforts: ["off", "low", "medium", "high", "xhigh"],
        reasoningEffort: "xhigh"
      }),
      { fetchImpl }
    );
    const prefixedResponses = createChatModel(
      makeModelConfig({
        provider: "openai-responses",
        model: "openai/gpt-5.4",
        baseUrl: "https://relay.example/v1",
        supportedReasoningEfforts: ["off", "low", "medium", "high", "xhigh"],
        reasoningEffort: "xhigh"
      }),
      { fetchImpl }
    );
    for await (const _c of await prefixedCompletions.stream([new HumanMessage("prefixed-comp")])) {
      // consume
    }
    for await (const _c of await prefixedResponses.stream([new HumanMessage("prefixed-resp")])) {
      // consume
    }
    expect(capturedByKey.get("prefixed-comp")?.reasoning_effort).toBe("xhigh");
    expect(
      (capturedByKey.get("responses")?.reasoning as { effort?: string; summary?: string })?.effort
    ).toBe("xhigh");

    // 2. 并行流式续轮调用的 reasoning_content 严格隔离，互不串台
    const deepSeekModel = createChatModel(
      makeModelConfig({
        provider: "deepseek",
        model: "deepseek-v4-flash",
        baseUrl: "https://api.deepseek.test/v1",
        supportedReasoningEfforts: ["off", "low", "high", "max"],
        reasoningEffort: "high"
      }),
      { fetchImpl }
    );
    const runTurn = async (tag: string, thought: string) => {
      const history = [
        new HumanMessage(tag),
        new AIMessage({
          content: "",
          tool_calls: [{ id: `call_${tag}`, name: "get_weather", args: { city: tag }, type: "tool_call" }],
          additional_kwargs: { reasoning_content: thought }
        }),
        new ToolMessage({ tool_call_id: `call_${tag}`, name: "get_weather", content: "ok" })
      ];
      let out = "";
      for await (const chunk of await deepSeekModel.stream(history)) {
        out += chunk.text;
      }
      return out;
    };

    const [outA, outB] = await Promise.all([
      runTurn("turn-A", "思考内容-A"),
      runTurn("turn-B", "思考内容-B")
    ]);
    expect(outA).toBe("ack:turn-A");
    expect(outB).toBe("ack:turn-B");

    const msgA = (capturedByKey.get("turn-A")?.messages as Array<Record<string, unknown>>)[1];
    const msgB = (capturedByKey.get("turn-B")?.messages as Array<Record<string, unknown>>)[1];
    expect(msgA?.reasoning_content).toBe("思考内容-A");
    expect(msgB?.reasoning_content).toBe("思考内容-B");
  });
});
