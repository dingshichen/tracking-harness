/**
 * 协议与运行时回归测试：覆盖 GitHub Issue #810、#811、#813、#814。
 *
 * - #810: OpenAI Chat Completions 兼容端点工具调用 `tool_calls[].extra_content`（如 Gemini 3 `thought_signature`）入站采集与出站回填；
 * - #811: Gemini 工具 Schema 清洗器（`gemini-schema.ts`）键序无关枚举类型、数组默认 `items`、`allOf` 合并与 `$ref` 保留；
 * - #813: OpenAI 兼容端点畸形工具参数（`invalid_tool_calls`）当轮自愈、历史防污染与流式事件闭环；
 * - #814: OpenAI Chat Completions `role: "tool"` 多模态块提升至合成 `role: "user"` 及模型 `profile` 对齐。
 *
 * @author ding.shichen
 */
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  ToolMessage
} from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { createDeepAgent, scrubUnsupportedMultimodalContent } from "deepagents";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ChatOpenAICompletions } from "@langchain/openai";
import { createInvalidToolCallsRecoveryMiddleware, repairInvalidAndDanglingToolCallsInHistory } from "../middleware/invalid-tool-calls.js";
import { sanitizeJsonSchemaForGemini } from "../models/gemini-schema.js";
import {
  normalizeOpenAICompletionsMessages,
  patchOpenAICompletionsMultimodalContent
} from "../models/openai-completions-multimodal.js";
import { createChatModel } from "../models/provider-factory.js";
import { ToolCallStreamAssembler } from "../utils/stream-extractors.js";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function buildSseResponse(chunks: Array<Record<string, unknown>>): Response {
  const payload =
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") +
    "data: [DONE]\n\n";
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

describe("Issue #810: OpenAI 兼容端点 tool_calls[].extra_content（thought_signature）严格往返", () => {
  it("非流式与流式均能采集单/多并行 tool_calls[].extra_content 并在续轮原样回填，普通模型零多余字段", async () => {
    const capturedRequests: Array<{ messages: Array<Record<string, unknown>> }> = [];
    let callStep = 0;

    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        stream?: boolean;
        messages: Array<Record<string, unknown>>;
      };
      capturedRequests.push({ messages: body.messages });
      callStep += 1;

      if (callStep === 1) {
        // 第 1 次：流式返回 2 个并行工具调用，且第 1 个工具在两个分片都带 extra_content 验证防拼接翻倍
        return buildSseResponse([
          {
            id: "chatcmpl-g3-1",
            model: "gemini-3-pro",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_g1",
                      type: "function",
                      function: { name: "read_file", arguments: "{\"file_path\":" },
                      extra_content: { google: { thought_signature: "SIG_PARALLEL_1" } }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          {
            id: "chatcmpl-g3-1",
            model: "gemini-3-pro",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { arguments: "\"/a.ts\"}" },
                      extra_content: { google: { thought_signature: "SIG_PARALLEL_1" } }
                    },
                    {
                      index: 1,
                      id: "call_g2",
                      type: "function",
                      function: { name: "read_file", arguments: "{\"file_path\":\"/b.ts\"}" },
                      extra_content: { google: { thought_signature: "SIG_PARALLEL_2" } }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          {
            id: "chatcmpl-g3-1",
            model: "gemini-3-pro",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
          }
        ]);
      }

      if (callStep === 2) {
        // 第 2 次：非流式返回单工具调用带 extra_content
        return Response.json({
          id: "chatcmpl-g3-2",
          object: "chat.completion",
          created: 1,
          model: "gemini-3-pro",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "call_g3",
                    type: "function",
                    function: { name: "read_file", arguments: "{\"file_path\":\"/c.ts\"}" },
                    extra_content: { google: { thought_signature: "SIG_NONSTREAM_3" } }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ]
        });
      }

      // 第 3 次：最终纯文本响应
      return buildSseResponse([
        {
          id: "chatcmpl-g3-3",
          model: "gemini-3-pro",
          choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }]
        },
        {
          id: "chatcmpl-g3-3",
          model: "gemini-3-pro",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
        }
      ]);
    });

    const model = createChatModel(
      {
        id: "gemini-3-oa",
        provider: "openai",
        model: "gemini-3-pro",
        label: "Gemini 3 Pro (OpenAI Compat)",
        enabled: true,
        supportsVision: true,
        supportsReasoning: true,
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiKey: "sk-test",
        reasoningEffort: "high",
        contextWindowTokens: 200_000,
        maxOutputTokens: 8192,
        temperature: 0.2,
        fallbackModels: []
      },
      { fetchImpl }
    );

    // 1) 流式聚合
    let mergedChunk: AIMessageChunk | undefined;
    for await (const chunk of await model.stream([new HumanMessage("读取两个文件")])) {
      const aiChunk = chunk as AIMessageChunk;
      mergedChunk = mergedChunk ? mergedChunk.concat(aiChunk) : aiChunk;
    }
    expect(mergedChunk).toBeDefined();
    expect(mergedChunk!.tool_calls).toHaveLength(2);

    // 将聚合后的流式 AIMessageChunk 转为历史消息，并追加两个 ToolMessage 发起第 2 轮非流式调用（使用 streaming: false 真正验证非流式 _convertCompletionsMessageToBaseMessage）
    const nonStreamModel = patchOpenAICompletionsMultimodalContent(
      new ChatOpenAICompletions({
        model: "gemini-3-pro",
        apiKey: "sk-test",
        streaming: false,
        configuration: {
          baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
          fetch: fetchImpl
        }
      }),
      { preserveReasoningContent: true }
    );
    const turn1Ai = new AIMessage({
      content: mergedChunk!.content,
      tool_calls: mergedChunk!.tool_calls,
      additional_kwargs: mergedChunk!.additional_kwargs
    });
    const turn2Res = await nonStreamModel.invoke([
      new HumanMessage("读取两个文件"),
      turn1Ai,
      new ToolMessage({ tool_call_id: "call_g1", name: "read_file", content: "a" }),
      new ToolMessage({ tool_call_id: "call_g2", name: "read_file", content: "b" })
    ]);

    // 验证第 2 轮出站请求精确回填了 2 个并行工具调用各自的 extra_content 且无字符串翻倍污染
    const req2Assistant = capturedRequests[1]!.messages[1]!;
    expect(req2Assistant.role).toBe("assistant");
    expect(req2Assistant.tool_calls).toEqual([
      {
        id: "call_g1",
        type: "function",
        function: { name: "read_file", arguments: "{\"file_path\":\"/a.ts\"}" },
        extra_content: { google: { thought_signature: "SIG_PARALLEL_1" } }
      },
      {
        id: "call_g2",
        type: "function",
        function: { name: "read_file", arguments: "{\"file_path\":\"/b.ts\"}" },
        extra_content: { google: { thought_signature: "SIG_PARALLEL_2" } }
      }
    ]);

    // 2) 第 3 轮流式调用：验证非流式返回采集到的 extra_content 以及手工构造的旧检查点 additional_kwargs.tool_calls[].extra_content 均能完整回填
    const legacyCheckpointAi = new AIMessage({
      content: "",
      tool_calls: [{ id: "call_legacy", name: "read_file", args: { file_path: "/old.ts" }, type: "tool_call" }],
      additional_kwargs: {
        tool_calls: [
          {
            id: "call_legacy",
            type: "function",
            function: { name: "read_file", arguments: "{\"file_path\":\"/old.ts\"}" },
            extra_content: { google: { thought_signature: "SIG_LEGACY" } }
          }
        ]
      } as Record<string, unknown>
    });
    for await (const _chunk of await model.stream([
      new HumanMessage("继续"),
      legacyCheckpointAi,
      new ToolMessage({ tool_call_id: "call_legacy", name: "read_file", content: "old" }),
      turn2Res,
      new ToolMessage({ tool_call_id: "call_g3", name: "read_file", content: "c" })
    ])) {
      // consume
    }

    const req3LegacyAi = capturedRequests[2]!.messages[1]!;
    expect((req3LegacyAi.tool_calls as Array<Record<string, unknown>>)[0]?.extra_content).toEqual({
      google: { thought_signature: "SIG_LEGACY" }
    });
    const req3Turn2Ai = capturedRequests[2]!.messages[3]!;
    expect((req3Turn2Ai.tool_calls as Array<Record<string, unknown>>)[0]?.extra_content).toEqual({
      google: { thought_signature: "SIG_NONSTREAM_3" }
    });
  });

  it("普通不带 extra_content 的 OpenAI 模型零回归且不附加多余字段", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedBodies.push(body);
      if (body.stream) {
        return buildSseResponse([
          {
            id: "chatcmpl-plain",
            model: "gpt-4o",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_plain",
                      type: "function",
                      function: { name: "read_file", arguments: "{\"file_path\":\"/a.ts\"}" }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          {
            id: "chatcmpl-plain",
            model: "gpt-4o",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
          }
        ]);
      }
      return Response.json({
        id: "chatcmpl-plain",
        object: "chat.completion",
        created: 1,
        model: "gpt-4o",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "call_plain",
                  type: "function",
                  function: { name: "read_file", arguments: "{\"file_path\":\"/a.ts\"}" }
                }
              ]
            },
            finish_reason: "tool_calls"
          }
        ]
      });
    });

    const model = createChatModel(
      {
        id: "oa-plain",
        provider: "openai",
        model: "gpt-4o",
        label: "GPT-4o",
        enabled: true,
        supportsVision: true,
        supportsReasoning: false,
        apiKey: "sk-test",
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: []
      },
      { fetchImpl }
    );

    const ai = await model.invoke([new HumanMessage("hi")]);
    expect(
      (ai.additional_kwargs as Record<string, unknown>).__openai_tool_call_extra_content
    ).toBeUndefined();

    await model.invoke([
      new HumanMessage("hi"),
      ai,
      new ToolMessage({ tool_call_id: "call_plain", name: "read_file", content: "ok" })
    ]);

    const outboundAi = (capturedBodies[1]!.messages as Array<Record<string, unknown>>)[1]!;
    const outboundCall = (outboundAi.tool_calls as Array<Record<string, unknown>>)[0]!;
    expect("extra_content" in outboundCall).toBe(false);
  }, 15_000);
});

describe("Issue #811: Gemini 工具 Schema 清洗器（gemini-schema.ts）4 类结构缺陷修复", () => {
  it("摆脱键序依赖：enum / const 排在 type 之前或之后均收敛为 type=string 且清理数值专用字段", () => {
    expect(sanitizeJsonSchemaForGemini({ enum: [1, 2, 3], type: "integer", minimum: 1, format: "int32" })).toEqual({
      enum: ["1", "2", "3"],
      type: "string"
    });
    expect(sanitizeJsonSchemaForGemini({ type: "integer", enum: [1, 2, 3] })).toEqual({
      type: "string",
      enum: ["1", "2", "3"]
    });
    expect(sanitizeJsonSchemaForGemini({ const: 2, type: "integer" })).toEqual({
      type: "string",
      enum: ["2"]
    });
    expect(sanitizeJsonSchemaForGemini({ type: "integer", const: 2 })).toEqual({
      type: "string",
      enum: ["2"]
    });
  });

  it("为缺失或非法 items 的 array 及嵌套 array 自动补齐合法默认 items", () => {
    expect(sanitizeJsonSchemaForGemini({ type: "array" })).toEqual({
      type: "array",
      items: { type: "string" }
    });
    expect(sanitizeJsonSchemaForGemini({ type: "array", items: true })).toEqual({
      type: "array",
      items: { type: "string" }
    });
    expect(
      sanitizeJsonSchemaForGemini({
        type: "object",
        properties: {
          matrix: {
            type: "array",
            items: { type: "array" }
          }
        }
      })
    ).toEqual({
      type: "object",
      properties: {
        matrix: {
          type: "array",
          items: {
            type: "array",
            items: { type: "string" }
          }
        }
      }
    });
  });

  it("allOf 与同级 properties / required 无论键序先后均做并集合并而不互相覆写", () => {
    const schemaAllOfAfter = {
      type: "object",
      properties: { a: { type: "string" } },
      allOf: [{ properties: { b: { type: "number" } }, required: ["b"] }],
      required: ["a"]
    };
    const schemaAllOfBefore = {
      type: "object",
      allOf: [{ properties: { b: { type: "number" } }, required: ["b"] }],
      properties: { a: { type: "string" } },
      required: ["a"]
    };

    for (const input of [schemaAllOfAfter, schemaAllOfBefore]) {
      const cleaned = sanitizeJsonSchemaForGemini(input);
      expect(cleaned.type).toBe("object");
      expect(cleaned.properties).toEqual({
        a: { type: "string" },
        b: { type: "number" }
      });
      expect(new Set(cleaned.required as string[])).toEqual(new Set(["a", "b"]));
    }
  });

  it("allOf 包裹非 object $ref（enum / array / number / anyOf）保留约束与外层元数据", () => {
    const cleaned = sanitizeJsonSchemaForGemini({
      $defs: {
        Mode: { type: "string", enum: ["fast", "deep"] },
        Tags: { type: "array", items: { type: "string" }, minItems: 1 },
        Port: { type: "integer", minimum: 1, maximum: 65535 },
        Target: { anyOf: [{ type: "string" }, { type: "integer" }] }
      },
      type: "object",
      properties: {
        mode: {
          description: "Run mode",
          title: "Execution Mode",
          nullable: true,
          allOf: [{ $ref: "#/$defs/Mode" }]
        },
        tags: {
          description: "Tag list",
          allOf: [{ $ref: "#/$defs/Tags" }]
        },
        port: {
          description: "Service port",
          allOf: [{ $ref: "#/$defs/Port" }]
        },
        target: {
          description: "Target ID or name",
          allOf: [{ $ref: "#/$defs/Target" }]
        }
      }
    });

    const props = cleaned.properties as Record<string, Record<string, unknown>>;
    expect(props.mode).toEqual({
      description: "Run mode",
      title: "Execution Mode",
      nullable: true,
      type: "string",
      enum: ["fast", "deep"]
    });
    expect(props.tags).toEqual({
      description: "Tag list",
      type: "array",
      items: { type: "string" },
      minItems: 1
    });
    expect(props.port).toEqual({
      description: "Service port",
      type: "integer",
      minimum: 1,
      maximum: 65535
    });
    expect(props.target).toEqual({
      description: "Target ID or name",
      anyOf: [{ type: "string" }, { type: "integer" }]
    });
  });
});

describe("Issue #813: invalid_tool_calls 当轮自愈、检查点防污染与事件闭环", () => {
  it("当轮模型产出畸形 JSON 工具调用时自动注入 error ToolMessage 并引导模型自愈重试，同时流式事件严格闭环", async () => {
    const capturedRequests: Array<{ messages: Array<Record<string, unknown>> }> = [];
    let turnCall = 0;

    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<Record<string, unknown>>;
      };
      capturedRequests.push({ messages: body.messages });
      turnCall += 1;

      if (turnCall === 1) {
        // 第 1 次流式返回语法错误、无法 JSON.parse 的畸形工具参数（真实触发 invalid_tool_calls）
        return buildSseResponse([
          {
            id: "chatcmpl-bad-1",
            model: "custom-model",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_bad",
                      type: "function",
                      function: { name: "echo_tool", arguments: "{not_valid_json:::" }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          {
            id: "chatcmpl-bad-1",
            model: "custom-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
          }
        ]);
      }

      if (turnCall === 2) {
        // 第 2 次收到错误 ToolMessage 反馈后输出合法 JSON 工具调用
        return buildSseResponse([
          {
            id: "chatcmpl-good-2",
            model: "custom-model",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_good",
                      type: "function",
                      function: { name: "echo_tool", arguments: "{\"text\":\"hello\"}" }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          {
            id: "chatcmpl-good-2",
            model: "custom-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
          }
        ]);
      }

      // 第 3 次完成最终回答
      return buildSseResponse([
        {
          id: "chatcmpl-final-3",
          model: "custom-model",
          choices: [{ index: 0, delta: { role: "assistant", content: "已完成自愈：hello" }, finish_reason: null }]
        },
        {
          id: "chatcmpl-final-3",
          model: "custom-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
        }
      ]);
    });

    const model = createChatModel(
      {
        id: "oa-compat",
        provider: "openai",
        model: "custom-model",
        label: "Custom Model",
        enabled: true,
        supportsVision: false,
        supportsReasoning: false,
        baseUrl: "https://relay.example/v1",
        apiKey: "sk-test",
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: []
      },
      { fetchImpl }
    );

    const echoTool = tool(async ({ text }: { text: string }) => `echo:${text}`, {
      name: "echo_tool",
      description: "Echo text",
      schema: z.object({ text: z.string() })
    });

    const agent = createDeepAgent({
      model,
      tools: [echoTool],
      checkpointer: new MemorySaver(),
      middleware: [createInvalidToolCallsRecoveryMiddleware()] as never
    });

    const assembler = new ToolCallStreamAssembler();
    const startedIds: string[] = [];
    const completedEvents: Array<{ toolCallId: string; isError: boolean }> = [];

    const stream = await (agent as unknown as {
      stream: (input: { messages: HumanMessage[] }, config: Record<string, unknown>) => Promise<AsyncIterable<[string, unknown]>>;
    }).stream(
      { messages: [new HumanMessage("调用 echo_tool")] },
      { configurable: { thread_id: "thread-813" }, streamMode: ["messages", "updates"] }
    );

    for await (const rawChunk of stream as AsyncIterable<[string, unknown]>) {
      const [mode, payload] = rawChunk;
      if (mode === "messages" && Array.isArray(payload)) {
        const [msgChunk] = payload as [AIMessage | ToolMessage | undefined];
        if (!msgChunk) continue;
        const type = msgChunk.getType?.();
        if (type === "ai" || type === "AIMessageChunk") {
          for (const action of assembler.ingestStreamChunk(msgChunk, "step")) {
            if (action.kind === "started") startedIds.push(action.toolCallId);
          }
        } else if (type === "tool") {
          const tm = msgChunk as ToolMessage;
          completedEvents.push({ toolCallId: tm.tool_call_id, isError: tm.status === "error" });
        }
      } else if (mode === "updates" && payload && typeof payload === "object") {
        for (const nodeVal of Object.values(payload as Record<string, unknown>)) {
          if (nodeVal && typeof nodeVal === "object" && "messages" in nodeVal && Array.isArray((nodeVal as { messages?: unknown[] }).messages)) {
            for (const m of (nodeVal as { messages: Array<AIMessage | ToolMessage> }).messages) {
              if (m?.getType?.() === "tool") {
                const tm = m as ToolMessage;
                if (!completedEvents.some((e) => e.toolCallId === tm.tool_call_id)) {
                  completedEvents.push({ toolCallId: tm.tool_call_id, isError: tm.status === "error" });
                }
              }
            }
          }
        }
      }
    }

    expect(turnCall).toBe(3);
    // 验证 call_bad 先 started，并收到 isError: true 的 completed 闭环；随后 call_good 也正常执行成功
    expect(startedIds).toContain("call_bad");
    expect(completedEvents).toContainEqual({ toolCallId: "call_bad", isError: true });
    expect(completedEvents).toContainEqual({ toolCallId: "call_good", isError: false });

    // 验证第 2 轮发往上游的 messages 中，assistant.tool_calls 与紧邻 role="tool" 严格配对且 arguments 为合法 JSON
    const req2Msgs = capturedRequests[1]!.messages;
    const badAssistantIdx = req2Msgs.findIndex(
      (m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0
    );
    expect(badAssistantIdx).toBeGreaterThan(-1);
    const badAssistantCall = (req2Msgs[badAssistantIdx]!.tool_calls as Array<Record<string, unknown>>)[0]!;
    expect(badAssistantCall.id).toBe("call_bad");
    expect(() => JSON.parse(String((badAssistantCall.function as { arguments: string }).arguments))).not.toThrow();
    expect(req2Msgs[badAssistantIdx + 1]?.role).toBe("tool");
    expect(req2Msgs[badAssistantIdx + 1]?.tool_call_id).toBe("call_bad");
  });

  it("检查点残留畸形 AIMessage + 下一轮续聊时，中间件修补与出站兜底均绝不发送未配对 assistant.tool_calls", async () => {
    const legacyBadAi = new AIMessage({
      content: "",
      tool_calls: [],
      invalid_tool_calls: [
        { id: "call_bad", name: "write_file", args: "{\"file_path\":\"/a.ts", error: "Malformed args" }
      ],
      additional_kwargs: {
        tool_calls: [
          {
            id: "call_bad",
            type: "function",
            function: { name: "write_file", arguments: "{\"file_path\":\"/a.ts" }
          }
        ]
      }
    });

    // 1) 中间件历史修补函数验证
    const { messages: repaired, changed } = repairInvalidAndDanglingToolCallsInHistory([
      legacyBadAi,
      new HumanMessage("retry please")
    ]);
    expect(changed).toBe(true);
    expect(repaired).toHaveLength(3);
    expect((repaired[0] as AIMessage).tool_calls?.map((tc) => tc.id)).toEqual(["call_bad"]);
    expect((repaired[0] as AIMessage).invalid_tool_calls).toEqual([]);
    expect((repaired[0] as AIMessage).additional_kwargs.tool_calls).toBeUndefined();
    expect((repaired[1] as ToolMessage).tool_call_id).toBe("call_bad");
    expect((repaired[1] as ToolMessage).status).toBe("error");

    // 2) 直接调用 ChatOpenAICompletions（绕过 Agent 中间件）出站兜底验证
    const capturedBodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        stream?: boolean;
        messages: Array<Record<string, unknown>>;
      };
      capturedBodies.push({ messages: body.messages });
      if (body.stream) {
        return buildSseResponse([
          {
            id: "chatcmpl-ok",
            model: "gpt-4o",
            choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }]
          },
          {
            id: "chatcmpl-ok",
            model: "gpt-4o",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
          }
        ]);
      }
      return Response.json({
        id: "chatcmpl-ok",
        object: "chat.completion",
        created: 1,
        model: "gpt-4o",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }]
      });
    });

    const model = createChatModel(
      {
        id: "oa-direct",
        provider: "openai",
        model: "gpt-4o",
        label: "GPT-4o",
        enabled: true,
        supportsVision: true,
        supportsReasoning: false,
        baseUrl: "https://relay.example/v1",
        apiKey: "sk-test",
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: []
      },
      { fetchImpl }
    );

    await model.invoke([legacyBadAi, new HumanMessage("retry please")]);
    const outbound = capturedBodies[0]!.messages;
    expect(outbound[0]?.role).toBe("assistant");
    expect("tool_calls" in outbound[0]!).toBe(false);
    expect(outbound[1]).toEqual({ role: "user", content: "retry please" });
  });
});

describe("Issue #814: OpenAI Chat Completions role=\"tool\" 多模态提升与 profile 对齐", () => {
  it("并行多工具混合返回图片、PDF 与纯文本时，所有 role=\"tool\" 仅含文本且多模态块统一提升至同批 tool 之后的一条合成 user 消息", async () => {
    const capturedBodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        stream?: boolean;
        messages: Array<Record<string, unknown>>;
      };
      capturedBodies.push({ messages: body.messages });
      if (body.stream) {
        return buildSseResponse([
          {
            id: "chatcmpl-mm",
            model: "gpt-4o",
            choices: [{ index: 0, delta: { role: "assistant", content: "已查看" }, finish_reason: null }]
          },
          {
            id: "chatcmpl-mm",
            model: "gpt-4o",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
          }
        ]);
      }
      return Response.json({
        id: "chatcmpl-mm",
        object: "chat.completion",
        created: 1,
        model: "gpt-4o",
        choices: [{ index: 0, message: { role: "assistant", content: "已查看" }, finish_reason: "stop" }]
      });
    });

    const model = createChatModel(
      {
        id: "oa-gpt4o",
        provider: "openai",
        model: "gpt-4o",
        label: "GPT-4o",
        enabled: true,
        supportsVision: true,
        inputModalities: ["text", "image"],
        supportsReasoning: false,
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test",
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: []
      },
      { fetchImpl }
    );

    // ChatOpenAICompletions 的 profile 不得声明 imageToolMessage: true 或 pdfToolMessage: true
    const profile = (model as unknown as { profile?: Record<string, unknown> }).profile;
    expect(profile?.imageInputs).toBe(true);
    expect(profile?.imageToolMessage).toBeUndefined();
    expect(profile?.pdfToolMessage).toBeUndefined();

    await model.invoke([
      new HumanMessage("请检查这几个文件"),
      new AIMessage({
        content: "",
        tool_calls: [
          { id: "call_img", name: "read_file", args: { file_path: "/a.png" }, type: "tool_call" },
          { id: "call_txt", name: "read_file", args: { file_path: "/notes.txt" }, type: "tool_call" },
          { id: "call_pdf", name: "read_file", args: { file_path: "/report.pdf" }, type: "tool_call" }
        ]
      }),
      new ToolMessage({
        tool_call_id: "call_img",
        name: "read_file",
        content: [
          { type: "text", text: "Image read." },
          { type: "image", mimeType: "image/png", data: TINY_PNG_B64 }
        ]
      }),
      new ToolMessage({
        tool_call_id: "call_txt",
        name: "read_file",
        content: "Plain text notes"
      }),
      new ToolMessage({
        tool_call_id: "call_pdf",
        name: "read_file",
        content: [
          { type: "text", text: "PDF read." },
          {
            type: "file",
            mimeType: "application/pdf",
            data: "JVBERi0xLjQ=",
            metadata: { filename: "report.pdf" }
          }
        ]
      })
    ]);

    const outbound = capturedBodies[0]!.messages;
    expect(outbound.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "tool", "user"]);
    // 连续 3 条 tool 消息均只包含文本，且未被合成 user 消息打断顺序
    for (const toolMsg of outbound.slice(2, 5)) {
      expect(typeof toolMsg.content).toBe("string");
    }
    expect(String(outbound[2]!.content)).toContain("Image read.");
    expect(outbound[3]!.content).toBe("Plain text notes");
    expect(String(outbound[4]!.content)).toContain("PDF read.");

    // 紧随整批 tool 之后的合成 user 消息携带全部多模态块
    expect(outbound[5]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Multimodal content returned by the preceding tool call(s):" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
        {
          type: "file",
          file: {
            filename: "report.pdf",
            file_data: "data:application/pdf;base64,JVBERi0xLjQ="
          }
        }
      ]
    });

    // 二次调用（模拟中控网关再次调用 normalizeOpenAICompletionsMessages）保持幂等零拷贝
    expect(normalizeOpenAICompletionsMessages(outbound)).toBe(outbound);
  });

  it("非视觉模型调用 read_file 读图时经 UnsupportedContentMiddleware 降级为文本，不发送 image_url；Responses/Anthropic/Gemini 原生协议不受影响", () => {
    const nonVisionOpenAi = createChatModel({
      id: "oa-text-only",
      provider: "openai",
      model: "gpt-4o",
      label: "Text Only",
      enabled: true,
      supportsVision: false,
      inputModalities: ["text"],
      supportsReasoning: false,
      baseUrl: "https://relay.example/v1",
      apiKey: "sk-test",
      reasoningEffort: "off",
      contextWindowTokens: 128_000,
      maxOutputTokens: 4096,
      temperature: 0.2,
      fallbackModels: []
    });
    const nonVisionProfile = (nonVisionOpenAi as unknown as { profile?: Record<string, unknown> }).profile;
    expect(nonVisionProfile?.imageInputs).toBe(false);
    expect(nonVisionProfile?.imageToolMessage).toBe(false);

    const imgToolMsg = new ToolMessage({
      tool_call_id: "call_img",
      name: "read_file",
      content: [{ type: "image", mimeType: "image/png", data: TINY_PNG_B64 }]
    });
    const scrubbed = scrubUnsupportedMultimodalContent([imgToolMsg], nonVisionOpenAi);
    expect(scrubbed).not.toEqual([imgToolMsg]);
    expect(JSON.stringify(scrubbed)).not.toContain("image_url");
    expect(JSON.stringify(scrubbed)).toContain("does not support image content");

    // Responses / Anthropic 保留原生 imageToolMessage 支持
    const responsesModel = createChatModel({
      id: "resp-gpt4o",
      provider: "openai-responses",
      model: "gpt-4o",
      label: "GPT-4o Responses",
      enabled: true,
      supportsVision: true,
      inputModalities: ["text", "image"],
      supportsReasoning: false,
      apiKey: "sk-test",
      reasoningEffort: "off",
      contextWindowTokens: 128_000,
      maxOutputTokens: 4096,
      temperature: 0.2,
      fallbackModels: []
    });
    expect(
      (responsesModel as unknown as { profile?: Record<string, unknown> }).profile?.imageToolMessage
    ).toBe(true);
    expect(scrubUnsupportedMultimodalContent([imgToolMsg], responsesModel)).toEqual([imgToolMsg]);
  });
});
