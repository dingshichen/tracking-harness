import { describe, expect, it, vi } from "vitest";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import type { ModelConfig } from "@tracking-harness/protocol";
import {
  createAnthropicCacheBreakpointMiddleware,
  createChatModel,
  extractReasoningAndTextFromMessage,
  extractTokenUsageFromMessage,
  fetchProviderModels,
  HarnessEngine,
  supportsGeminiFunctionCalling
} from "../index.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

function makeModelConfig(overrides: Partial<ModelConfig>): ModelConfig {
  return {
    id: "prov::test-model",
    providerId: "prov",
    provider: "openai",
    model: "test-model",
    label: "Test Model",
    enabled: true,
    supportsVision: false,
    supportsImageGeneration: false,
    supportsReasoning: true,
    supportedReasoningEfforts: ["off", "low", "medium", "high"],
    reasoningEffort: "off",
    contextWindowTokens: 128_000,
    maxOutputTokens: 8_192,
    temperature: 0.65,
    fallbackModels: [],
    apiKey: "sk-test-key",
    ...overrides
  };
}

function buildCompletionsSseResponse(
  chunks: Array<{
    delta?: Record<string, unknown>;
    finish_reason?: string | null;
    usage?: Record<string, unknown>;
  }>,
  model = "vllm-model"
): Response {
  const lines = chunks.map((item, idx) => {
    const payload: Record<string, unknown> = {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1_700_000_000 + idx,
      model,
      choices: item.delta
        ? [
            {
              index: 0,
              delta: item.delta,
              finish_reason: item.finish_reason ?? null
            }
          ]
        : [],
      ...(item.usage ? { usage: item.usage } : {})
    };
    return `data: ${JSON.stringify(payload)}\n\n`;
  });
  lines.push("data: [DONE]\n\n");
  return new Response(lines.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

function buildResponsesSseResponse(text = "ok"): Response {
  const events = [
    {
      type: "response.created",
      response: { id: "resp_test", status: "in_progress", model: "gpt-5.4", output: [] }
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] }
    },
    {
      type: "response.output_text.delta",
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: text
    },
    {
      type: "response.completed",
      response: {
        id: "resp_test",
        status: "completed",
        model: "gpt-5.4",
        output: [
          {
            id: "msg_1",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text, annotations: [] }]
          }
        ],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
      }
    }
  ];
  const sse = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

function buildAnthropicSseResponse(text = "ack"): Response {
  const events = [
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: "msg_ant_test",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 20, output_tokens: 0 }
        }
      }
    },
    {
      event: "content_block_start",
      data: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" }
      }
    },
    {
      event: "content_block_delta",
      data: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text }
      }
    },
    {
      event: "content_block_stop",
      data: { type: "content_block_stop", index: 0 }
    },
    {
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 3 }
      }
    },
    {
      event: "message_stop",
      data: { type: "message_stop" }
    }
  ];
  const sse = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

describe("Issues #783 #784 #793 #797 #798 #799 provider protocol regressions", () => {
  describe("#783 vLLM reasoning 字段在流式与非流式下均能被思考提取器读取且不重复", () => {
    it("preserves delta.reasoning in streaming Chat Completions and avoids duplication when both fields exist", async () => {
      const fetchOnlyReasoning = vi.fn<typeof fetch>(async () =>
        buildCompletionsSseResponse([
          { delta: { role: "assistant", reasoning: "先拆解" } },
          { delta: { reasoning: "再求解" } },
          { delta: { content: "最终答案" }, finish_reason: "stop" }
        ])
      );

      const model = createChatModel(
        makeModelConfig({
          provider: "openai",
          baseUrl: "http://127.0.0.1:8000/v1",
          model: "Qwen/Qwen3-32B"
        }),
        { fetchImpl: fetchOnlyReasoning }
      );

      let reasoning = "";
      let answer = "";
      for await (const chunk of await model.stream([new HumanMessage("hi")])) {
        const extracted = extractReasoningAndTextFromMessage(chunk);
        reasoning += extracted.reasoningDelta;
        answer += extracted.textDelta;
      }
      expect(reasoning).toBe("先拆解再求解");
      expect(answer).toBe("最终答案");

      // 同时返回 reasoning 与 reasoning_content 时，同一段思考只展示一次
      const fetchBoth = vi.fn<typeof fetch>(async () =>
        buildCompletionsSseResponse([
          {
            delta: {
              role: "assistant",
              reasoning: "同一段思考",
              reasoning_content: "同一段思考"
            }
          },
          { delta: { content: "正文" }, finish_reason: "stop" }
        ])
      );

      const modelBoth = createChatModel(
        makeModelConfig({
          provider: "openai",
          baseUrl: "http://127.0.0.1:8000/v1",
          model: "Qwen/Qwen3-32B"
        }),
        { fetchImpl: fetchBoth }
      );

      let bothReasoning = "";
      let bothAnswer = "";
      for await (const chunk of await modelBoth.stream([new HumanMessage("hi")])) {
        const extracted = extractReasoningAndTextFromMessage(chunk);
        bothReasoning += extracted.reasoningDelta;
        bothAnswer += extracted.textDelta;
      }
      expect(bothReasoning).toBe("同一段思考");
      expect(bothAnswer).toBe("正文");
    });

    it("preserves message.reasoning in non-streaming Chat Completions and avoids duplication", async () => {
      const fetchNonStream = vi.fn<typeof fetch>(async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl-nonstream",
            object: "chat.completion",
            created: 1_700_000_000,
            model: "Qwen/Qwen3-32B",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  reasoning: "非流式思考内容",
                  content: "非流式正文"
                },
                finish_reason: "stop"
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );

      const model = createChatModel(
        makeModelConfig({
          provider: "openai",
          baseUrl: "http://127.0.0.1:8000/v1",
          model: "Qwen/Qwen3-32B"
        }),
        { fetchImpl: fetchNonStream }
      );
      (model as unknown as { streaming: boolean }).streaming = false;

      const response = await model.invoke([new HumanMessage("hi")]);
      const extracted = extractReasoningAndTextFromMessage(response);
      expect(extracted.reasoningDelta).toBe("非流式思考内容");
      expect(extracted.textDelta).toBe("非流式正文");

      // 同时返回两个字段时只输出一次
      const fetchNonStreamBoth = vi.fn<typeof fetch>(async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl-nonstream-both",
            object: "chat.completion",
            created: 1_700_000_001,
            model: "Qwen/Qwen3-32B",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  reasoning: "重复思考",
                  reasoning_content: "重复思考",
                  content: "正文"
                },
                finish_reason: "stop"
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );

      const modelBoth = createChatModel(
        makeModelConfig({
          provider: "openai",
          baseUrl: "http://127.0.0.1:8000/v1",
          model: "Qwen/Qwen3-32B"
        }),
        { fetchImpl: fetchNonStreamBoth }
      );
      (modelBoth as unknown as { streaming: boolean }).streaming = false;

      const responseBoth = await modelBoth.invoke([new HumanMessage("hi")]);
      const extractedBoth = extractReasoningAndTextFromMessage(responseBoth);
      expect(extractedBoth.reasoningDelta).toBe("重复思考");
      expect(extractedBoth.textDelta).toBe("正文");
    });
  });

  describe("#784 Gemini 模型发现遍历 nextPageToken 分页并沿用探测成功的地址与鉴权", () => {
    it("follows nextPageToken using matched URL and auth headers, deduplicating and preserving filters", async () => {
      const requests: Array<{ url: string; headers: Record<string, string> }> = [];
      const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
        const target = String(url);
        const headers = Object.fromEntries(
          Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
            k.toLowerCase(),
            String(v)
          ])
        );
        requests.push({ url: target, headers });

        // 模拟自定义代理拒绝 x-goog-api-key，仅接受 Bearer；且 /v1beta 有效
        if (!headers.authorization?.startsWith("Bearer ")) {
          return new Response("unauthorized", { status: 401 });
        }

        const parsed = new URL(target);
        const pageToken = parsed.searchParams.get("pageToken");
        if (!pageToken) {
          return new Response(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-2.5-flash",
                  displayName: "Gemini 2.5 Flash",
                  inputTokenLimit: 1_048_576,
                  outputTokenLimit: 65_536,
                  supportedGenerationMethods: ["generateContent"]
                },
                {
                  name: "models/text-embedding-004",
                  displayName: "Embedding",
                  supportedGenerationMethods: ["embedContent"]
                }
              ],
              nextPageToken: "tok_page_2"
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }

        if (pageToken === "tok_page_2") {
          return new Response(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-2.5-flash",
                  displayName: "Gemini 2.5 Flash Dup",
                  supportedGenerationMethods: ["generateContent"]
                },
                {
                  name: "models/gemini-2.5-pro",
                  displayName: "Gemini 2.5 Pro",
                  inputTokenLimit: 1_048_576,
                  outputTokenLimit: 65_536,
                  supportedGenerationMethods: ["generateContent"]
                }
              ]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }

        return new Response("unexpected pageToken", { status: 400 });
      });

      const models = await fetchProviderModels(
        {
          type: "google-genai",
          baseUrl: "https://proxy.example.com",
          apiKey: "gem-proxy-key"
        },
        { fetchImpl }
      );

      expect(models.map((m) => m.model)).toEqual(["gemini-2.5-flash", "gemini-2.5-pro"]);
      // 第一页尝试 x-goog-api-key(401) -> Bearer(200)；第二页直接复用了 matchedUrl 与 Bearer 鉴权
      expect(requests).toHaveLength(3);
      expect(requests[2]?.url).toContain("/v1beta/models");
      expect(requests[2]?.url).toContain("pageSize=1000");
      expect(requests[2]?.url).toContain("pageToken=tok_page_2");
      expect(requests[2]?.headers.authorization).toBe("Bearer gem-proxy-key");
      expect(requests[2]?.headers["x-goog-api-key"]).toBeUndefined();
    });

    it("handles single-page responses without issuing extra requests", async () => {
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        new Response(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-2.5-flash",
                displayName: "Gemini 2.5 Flash",
                supportedGenerationMethods: ["generateContent"]
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );

      const models = await fetchProviderModels(
        {
          type: "google-genai",
          apiKey: "gem-key"
        },
        { fetchImpl }
      );

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(models.map((m) => m.model)).toEqual(["gemini-2.5-flash"]);
    });
  });

  describe("#793 GPT-5.4 在关闭推理时保留 temperature，非支持模型与开启推理继续省略", () => {
    it("sends temperature on gpt-5.4 when reasoningEffort=off in both Completions and Responses, and omits it when reasoning is enabled or on unsupported models", async () => {
      const captured: Array<{ protocol: "completions" | "responses"; body: Record<string, unknown> }> = [];
      const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
        const target = String(url);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (target.endsWith("/responses")) {
          captured.push({ protocol: "responses", body });
          return buildResponsesSseResponse("ok");
        }
        captured.push({ protocol: "completions", body });
        return buildCompletionsSseResponse([{ delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }], String(body.model));
      });

      const runCase = async (overrides: Partial<ModelConfig>) => {
        const m = createChatModel(
          makeModelConfig({
            baseUrl: "https://api.openai.com/v1",
            temperature: 0.65,
            supportsReasoning: true,
            ...overrides
          }),
          { fetchImpl }
        );
        for await (const _chunk of await m.stream([new HumanMessage("hi")])) {
          // consume
        }
      };

      // 1. gpt-5.4 + off (Chat Completions & Responses) -> 保留 temperature: 0.65
      await runCase({ provider: "openai", model: "gpt-5.4", reasoningEffort: "off" });
      await runCase({ provider: "openai-responses", model: "gpt-5.4", reasoningEffort: "off" });
      // 2. gpt-5.4 + high (Chat Completions & Responses) -> 省略 temperature
      await runCase({ provider: "openai", model: "gpt-5.4", reasoningEffort: "high" });
      await runCase({ provider: "openai-responses", model: "gpt-5.4", reasoningEffort: "high" });
      // 3. gpt-5 / gpt-5.4-pro + off -> 省略 temperature
      await runCase({ provider: "openai", model: "gpt-5", reasoningEffort: "off" });
      await runCase({ provider: "openai-responses", model: "gpt-5.4-pro", reasoningEffort: "off" });

      expect(captured).toHaveLength(6);

      // gpt-5.4 Completions off
      expect(captured[0]?.protocol).toBe("completions");
      expect(captured[0]?.body.reasoning_effort).toBe("none");
      expect(captured[0]?.body.temperature).toBe(0.65);

      // gpt-5.4 Responses off
      expect(captured[1]?.protocol).toBe("responses");
      expect((captured[1]?.body.reasoning as { effort?: string })?.effort).toBe("none");
      expect(captured[1]?.body.temperature).toBe(0.65);

      // gpt-5.4 Completions high
      expect(captured[2]?.body.reasoning_effort).toBe("high");
      expect(captured[2]?.body.temperature).toBeUndefined();

      // gpt-5.4 Responses high
      expect((captured[3]?.body.reasoning as { effort?: string })?.effort).toBe("high");
      expect(captured[3]?.body.temperature).toBeUndefined();

      // gpt-5 off -> minimal & no temperature
      expect(captured[4]?.body.reasoning_effort).toBe("minimal");
      expect(captured[4]?.body.temperature).toBeUndefined();

      // gpt-5.4-pro off -> no temperature
      expect(captured[5]?.body.temperature).toBeUndefined();
    });
  });

  describe("#797 DeepSeek 本地直连缓存输入 Token 补齐且不覆盖已有标准明细", () => {
    it("fills cachedInputTokens from DeepSeek prompt_cache_hit_tokens when usage_metadata lacks cache_read", async () => {
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        buildCompletionsSseResponse(
          [
            { delta: { role: "assistant", content: "你好" }, finish_reason: "stop" },
            {
              usage: {
                prompt_tokens: 100,
                completion_tokens: 8,
                total_tokens: 108,
                prompt_cache_hit_tokens: 80,
                prompt_cache_miss_tokens: 20
              }
            }
          ],
          "deepseek-chat"
        )
      );

      const model = createChatModel(
        makeModelConfig({
          provider: "deepseek",
          model: "deepseek-chat",
          supportsReasoning: false,
          reasoningEffort: "off"
        }),
        { fetchImpl }
      );

      let extractedUsage = null;
      for await (const chunk of await model.stream([new HumanMessage("hi")])) {
        const counts = extractTokenUsageFromMessage(chunk);
        if (counts) extractedUsage = counts;
      }

      expect(extractedUsage).toEqual({
        inputTokens: 100,
        outputTokens: 8,
        cachedInputTokens: 80,
        reasoningTokens: 0,
        totalTokens: 108
      });
    });

    it("preserves explicit usage_metadata.input_token_details.cache_read priority without double-counting", () => {
      const explicitNonZero = new AIMessage({
        content: "ok",
        usage_metadata: {
          input_tokens: 100,
          output_tokens: 8,
          total_tokens: 108,
          input_token_details: { cache_read: 45 }
        },
        response_metadata: {
          usage: {
            prompt_tokens: 100,
            completion_tokens: 8,
            total_tokens: 108,
            prompt_cache_hit_tokens: 80
          }
        }
      });
      expect(extractTokenUsageFromMessage(explicitNonZero)).toEqual({
        inputTokens: 100,
        outputTokens: 8,
        cachedInputTokens: 45,
        reasoningTokens: 0,
        totalTokens: 108
      });

      const explicitZero = new AIMessage({
        content: "ok",
        usage_metadata: {
          input_tokens: 100,
          output_tokens: 8,
          total_tokens: 108,
          input_token_details: { cache_read: 0 }
        },
        response_metadata: {
          usage: {
            prompt_tokens: 100,
            completion_tokens: 8,
            total_tokens: 108,
            prompt_cache_hit_tokens: 80
          }
        }
      });
      expect(extractTokenUsageFromMessage(explicitZero)).toEqual({
        inputTokens: 100,
        outputTokens: 8,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 108
      });
    });
  });

  describe("#798 Anthropic 适配器与缓存断点改写保留 tool_result.is_error", () => {
    it("serializes ToolMessage status=error as tool_result.is_error=true for string and text blocks while keeping status=success clean", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return buildAnthropicSseResponse("handled");
      });

      const model = createChatModel(
        makeModelConfig({
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          supportsReasoning: false,
          reasoningEffort: "off"
        }),
        { fetchImpl }
      );

      const makeConversation = (toolMsg: ToolMessage) => [
        new HumanMessage("run command"),
        new AIMessage({
          content: "",
          tool_calls: [{ id: "toolu_1", name: "execute", args: { command: "exit 1" }, type: "tool_call" }]
        }),
        toolMsg
      ];

      // 1. 字符串错误 vs 字符串成功
      for await (const _c of await model.stream(
        makeConversation(
          new ToolMessage({
            tool_call_id: "toolu_1",
            name: "execute",
            content: "boom\n[Command exited with code 1]",
            status: "error"
          })
        )
      )) {
        // consume
      }
      for await (const _c of await model.stream(
        makeConversation(
          new ToolMessage({
            tool_call_id: "toolu_1",
            name: "execute",
            content: "boom\n[Command exited with code 1]",
            status: "success"
          })
        )
      )) {
        // consume
      }
      // 3. 纯文本块数组错误
      for await (const _c of await model.stream(
        makeConversation(
          new ToolMessage({
            tool_call_id: "toolu_1",
            name: "execute",
            content: [{ type: "text", text: "structured error detail" }],
            status: "error"
          })
        )
      )) {
        // consume
      }

      const extractToolResult = (body: Record<string, unknown>) => {
        const msgs = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
        const lastUser = msgs[msgs.length - 1];
        return lastUser?.content?.[0];
      };

      const errStringBlock = extractToolResult(capturedBodies[0]!);
      expect(errStringBlock).toMatchObject({
        type: "tool_result",
        tool_use_id: "toolu_1",
        content: "boom\n[Command exited with code 1]",
        is_error: true
      });

      const okStringBlock = extractToolResult(capturedBodies[1]!);
      expect(okStringBlock).toMatchObject({
        type: "tool_result",
        tool_use_id: "toolu_1",
        content: "boom\n[Command exited with code 1]"
      });
      expect(okStringBlock?.is_error).toBeUndefined();

      const errArrayBlock = extractToolResult(capturedBodies[2]!);
      expect(errArrayBlock).toMatchObject({
        type: "tool_result",
        tool_use_id: "toolu_1",
        content: [{ type: "text", text: "structured error detail" }],
        is_error: true
      });
    });

    it("preserves is_error when Anthropic cache breakpoint middleware rewrites trailing ToolMessage", async () => {
      const middleware = createAnthropicCacheBreakpointMiddleware();
      const wrapModelCall = middleware.wrapModelCall!;
      const fakeAnthropicModel = { _llmType: () => "anthropic" };

      const invokeWithTrailing = async (toolMsg: ToolMessage) => {
        let forwardedMessages: unknown[] = [];
        await wrapModelCall(
          {
            model: fakeAnthropicModel as never,
            messages: [new HumanMessage("run"), toolMsg]
          } as never,
          async (req: { messages: unknown[] }) => {
            forwardedMessages = req.messages;
            return new AIMessage("ok") as never;
          }
        );
        return forwardedMessages;
      };

      const errStrMsgs = await invokeWithTrailing(
        new ToolMessage({
          tool_call_id: "toolu_cache_err",
          name: "execute",
          content: "failed output",
          status: "error"
        })
      );
      const errStrHuman = errStrMsgs[errStrMsgs.length - 1] as HumanMessage;
      expect(errStrHuman.content).toEqual([
        {
          type: "tool_result",
          content: "failed output",
          tool_use_id: "toolu_cache_err",
          is_error: true,
          cache_control: { type: "ephemeral" }
        }
      ]);

      const errBlockMsgs = await invokeWithTrailing(
        new ToolMessage({
          tool_call_id: "toolu_cache_blocks",
          name: "execute",
          content: [{ type: "text", text: "block error" }],
          status: "error"
        })
      );
      const errBlockHuman = errBlockMsgs[errBlockMsgs.length - 1] as HumanMessage;
      expect(errBlockHuman.content).toEqual([
        {
          type: "tool_result",
          content: [{ type: "text", text: "block error" }],
          tool_use_id: "toolu_cache_blocks",
          is_error: true,
          cache_control: { type: "ephemeral" }
        }
      ]);

      const okStrMsgs = await invokeWithTrailing(
        new ToolMessage({
          tool_call_id: "toolu_cache_ok",
          name: "execute",
          content: "ok output",
          status: "success"
        })
      );
      const okStrHuman = okStrMsgs[okStrMsgs.length - 1] as HumanMessage;
      expect(okStrHuman.content).toEqual([
        {
          type: "tool_result",
          content: "ok output",
          tool_use_id: "toolu_cache_ok",
          cache_control: { type: "ephemeral" }
        }
      ]);
    });
  });

  describe("#799 Gemini 2.5 Flash Image 直接会话生图时不发送函数工具声明，常规对话模型保留工具", () => {
    it("identifies dedicated Gemini image models as non-function-calling while keeping chat models enabled", () => {
      expect(supportsGeminiFunctionCalling("gemini-2.5-flash-image")).toBe(false);
      expect(supportsGeminiFunctionCalling("gemini-2.5-flash-image-preview")).toBe(false);
      expect(supportsGeminiFunctionCalling("gemini-3-pro-image-preview")).toBe(false);
      expect(supportsGeminiFunctionCalling("imagen-4.0-generate-001")).toBe(false);
      expect(supportsGeminiFunctionCalling("gemini-2.5-flash")).toBe(true);
      expect(supportsGeminiFunctionCalling("gemini-2.5-pro")).toBe(true);
      expect(supportsGeminiFunctionCalling("gemini-3-flash-preview")).toBe(true);
    });

    it("omits tools/toolConfig for gemini-2.5-flash-image via HarnessEngine.sendMessage and succeeds while gemini-2.5-flash still receives builtin tools", async () => {
      const driver = createInMemoryDriver();
      const writtenBinaries = new Map<string, Uint8Array>();
      driver.fs.writeBinary = async (p: string, data: Uint8Array) => {
        writtenBinaries.set(p, new Uint8Array(data));
        return { path: p };
      };
      const imgBytes = Buffer.from("DIRECT_GEMINI_25_PNG");

      const capturedByModel: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
        const target = String(url);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        capturedByModel.push({ url: target, body });

        // 模拟真实 Google API：gemini-2.5-flash-image 收到 functionDeclarations 直接返回 HTTP 400
        if (target.includes("gemini-2.5-flash-image")) {
          if (body.tools !== undefined || body.toolConfig !== undefined) {
            return new Response(
              JSON.stringify({
                error: {
                  code: 400,
                  status: "INVALID_ARGUMENT",
                  message: "Function calling is not supported for gemini-2.5-flash-image"
                }
              }),
              { status: 400, headers: { "content-type": "application/json" } }
            );
          }
          const sse =
            `data: ${JSON.stringify({
              responseId: "resp_img_799",
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      { text: "已为您生成图片。" },
                      {
                        inlineData: {
                          mimeType: "image/png",
                          data: imgBytes.toString("base64")
                        }
                      }
                    ]
                  },
                  finishReason: "STOP"
                }
              ],
              usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 20, totalTokenCount: 32 }
            })}\n\n`;
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" }
          });
        }

        const chatSse =
          `data: ${JSON.stringify({
            responseId: "resp_chat_799",
            candidates: [
              {
                content: { role: "model", parts: [{ text: "chat ok" }] },
                finishReason: "STOP"
              }
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 }
          })}\n\n`;
        return new Response(chatSse, {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      });

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: { fetchImpl: mockFetch },
        autoClassifierModel: null
      });

      await engine.updateSettings({
        activeModelId: "gem::gemini-2.5-flash-image",
        providers: [
          {
            id: "gem",
            name: "Google Gemini",
            type: "google-genai",
            apiKey: "test-gem-key",
            enabled: true
          }
        ],
        models: [
          {
            id: "gem::gemini-2.5-flash-image",
            providerId: "gem",
            provider: "google-genai",
            model: "gemini-2.5-flash-image",
            label: "Gemini 2.5 Flash Image",
            enabled: true,
            supportsVision: true,
            supportsImageGeneration: true,
            inputModalities: ["text", "image"],
            outputModalities: ["text", "image"],
            supportsReasoning: false,
            reasoningEffort: "off",
            contextWindowTokens: 65_536,
            maxOutputTokens: 32_768,
            temperature: 0.2,
            fallbackModels: []
          },
          {
            id: "gem::gemini-2.5-flash",
            providerId: "gem",
            provider: "google-genai",
            model: "gemini-2.5-flash",
            label: "Gemini 2.5 Flash",
            enabled: true,
            supportsVision: true,
            supportsImageGeneration: false,
            inputModalities: ["text", "image"],
            outputModalities: ["text"],
            supportsReasoning: true,
            reasoningEffort: "off",
            contextWindowTokens: 1_048_576,
            maxOutputTokens: 65_536,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      });

      // 1. 直接使用 gemini-2.5-flash-image 生图：不发 tools/toolConfig，成功落盘图片
      const imgSession = await engine.createSession({
        title: "Image Direct",
        modelId: "gem::gemini-2.5-flash-image"
      });
      await engine.sendMessage({
        sessionId: imgSession.id,
        content: "画一只极简几何小猫"
      });
      await waitForStatus(engine, imgSession.id, ["idle"]);

      const imgCall = capturedByModel.find((c) => c.url.includes("gemini-2.5-flash-image"));
      expect(imgCall).toBeDefined();
      expect(imgCall?.body.tools).toBeUndefined();
      expect(imgCall?.body.toolConfig).toBeUndefined();
      expect(
        (imgCall?.body.generationConfig as { responseModalities?: string[] })?.responseModalities
      ).toEqual(["TEXT", "IMAGE"]);

      const imgEvents = await driver.persistence.events.readAfter(imgSession.id, 0);
      expect(imgEvents.some((e) => e.event.type === "error")).toBe(false);
      const produced = imgEvents.filter((e) => e.event.type === "file.produced");
      expect(produced).toHaveLength(1);
      expect(writtenBinaries.size).toBe(1);

      // 2. 常规对话模型 gemini-2.5-flash 继续收到内置函数工具声明（如 read_file）
      const chatSession = await engine.createSession({
        title: "Chat Regular",
        modelId: "gem::gemini-2.5-flash"
      });
      await engine.sendMessage({
        sessionId: chatSession.id,
        content: "你好"
      });
      await waitForStatus(engine, chatSession.id, ["idle"]);

      const chatCall = capturedByModel.find((c) => c.url.includes("gemini-2.5-flash:"));
      expect(chatCall).toBeDefined();
      const decls = (
        chatCall?.body.tools as Array<{ functionDeclarations?: Array<{ name: string }> }> | undefined
      )?.[0]?.functionDeclarations;
      expect(Array.isArray(decls)).toBe(true);
      expect(decls?.some((d) => d.name === "read_file")).toBe(true);
    });
  });
});
