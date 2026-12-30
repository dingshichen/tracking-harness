/**
 * 回归测试：覆盖 Issue #815 #816 #817 #818 #819
 * - #815 ToolCallStreamAssembler 流式分片工具名拼接/终态纠正 & 省略 tool_calls[].id 对账与补齐
 * - #816 OpenAI / OpenAI Responses / DeepSeek / GLM 通用工具名清洗与双向映射 & 流式前缀防误扣留 & 并发安全
 * - #817 estimateMessageTokens 计入 AIMessage.tool_calls 并去重跳过 __gemini_parts / thoughtSignature
 * - #818 上下文自动溢出恢复（6+/12+ 并行工具）与手动压缩 pin/exclude 工具调用配对完整性
 * - #819 createDeepAgent 溢出恢复与模型回退执行序、摘要模型绑定 request.model 与 CacheBreakpoint 顺序
 *
 * @author ding.shichen
 */
import { describe, expect, it, vi } from "vitest";
import { createDeepAgent } from "deepagents";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ContextOverflowError } from "@langchain/core/errors";
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage
} from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { z } from "zod";
import type { HarnessEvent } from "@tracking-harness/protocol";
import {
  compactConversationMessages,
  createAnthropicCacheBreakpointMiddleware,
  createAutoCompactionMiddleware,
  createChatModel,
  createContextOverflowRecoveryMiddleware,
  createInvalidToolCallsRecoveryMiddleware,
  createOpenAIToolNameCodec,
  decodeOpenAICompletionsStream,
  deriveDeterministicToolCallId,
  estimateMessageTokens,
  hasValidToolMessagePairing,
  ToolCallStreamAssembler
} from "../index.js";
import { createLazyModelFallbackMiddleware } from "../engine/agent-builder.js";

describe("Issue #815: ToolCallStreamAssembler 流式分片工具名与缺失 tool_calls[].id 对账", () => {
  it("拼接流式分片工具名并发出 updated，且终态 AIMessage.tool_calls 以权威名称纠正", () => {
    const assembler = new ToolCallStreamAssembler();

    const a1 = assembler.ingestStreamChunk(
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ index: 0, id: "c1", name: "read", args: "" }]
      }),
      "step-1"
    );
    expect(a1).toEqual([
      { kind: "started", toolCallId: "c1", toolName: "read", args: {} }
    ]);

    const a2 = assembler.ingestStreamChunk(
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ index: 0, name: "_file", args: '{"file_path":"/a.ts"}' }]
      }),
      "step-1"
    );
    expect(a2).toEqual([
      {
        kind: "updated",
        toolCallId: "c1",
        toolName: "read_file",
        args: { file_path: "/a.ts" }
      }
    ]);

    // 若终态权威名称与先前不一致（例如前段仅收到部分名且参数已完整），仍应纠正并发出 updated
    const assembler2 = new ToolCallStreamAssembler();
    const s1 = assembler2.ingestStreamChunk(
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ index: 0, id: "c2", name: "read", args: '{"file_path":"/a.ts"}' }]
      }),
      "step-2"
    );
    expect(s1[0]).toMatchObject({ kind: "started", toolCallId: "c2", toolName: "read" });

    const s2 = assembler2.ingestStreamChunk(
      new AIMessage({
        content: "",
        tool_calls: [{ id: "c2", name: "read_file", args: { file_path: "/a.ts" }, type: "tool_call" }]
      }),
      "step-2"
    );
    expect(s2).toEqual([
      {
        kind: "updated",
        toolCallId: "c2",
        toolName: "read_file",
        args: { file_path: "/a.ts" }
      }
    ]);
  });

  it("省略 tool_calls[].id 的单工具与并行多工具在流式+终态对账时不产生重复 started 且 ID 一致", () => {
    const assembler = new ToolCallStreamAssembler();

    // 单工具无 id
    const streamActions = assembler.ingestStreamChunk(
      new AIMessageChunk({
        id: "msg_single",
        content: "",
        tool_call_chunks: [{ index: 0, name: "read_file", args: '{"file_path":"/a.ts"}' }]
      }),
      "step-single"
    );
    expect(streamActions).toHaveLength(1);
    expect(streamActions[0]!.kind).toBe("started");
    const singleId = streamActions[0]!.toolCallId;
    expect(singleId).toBe(deriveDeterministicToolCallId("msg_single", 0));

    const finalActions = assembler.ingestStreamChunk(
      new AIMessage({
        id: "msg_single",
        content: "",
        tool_calls: [{ name: "read_file", args: { file_path: "/a.ts" } } as never]
      }),
      "step-single"
    );
    expect(finalActions).toEqual([]);

    // 并行双工具无 id（无 message.id 时按 stepKey + slotIndex 关联）
    const parallelStream = assembler.ingestStreamChunk(
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [
          { index: 0, name: "read_file", args: '{"file_path":"/x.ts"}' },
          { index: 1, name: "grep", args: '{"pattern":"foo"}' }
        ]
      }),
      "step-parallel"
    );
    expect(parallelStream).toHaveLength(2);
    expect(parallelStream.map((a) => a.kind)).toEqual(["started", "started"]);
    const [id0, id1] = parallelStream.map((a) => a.toolCallId);
    expect(id0).not.toBe(id1);

    const parallelFinal = assembler.ingestStreamChunk(
      new AIMessage({
        content: "",
        tool_calls: [
          { name: "read_file", args: { file_path: "/x.ts" } } as never,
          { name: "grep", args: { pattern: "foo", path: "/src" } } as never
        ]
      }),
      "step-parallel"
    );
    expect(parallelFinal).toEqual([
      {
        kind: "updated",
        toolCallId: id1!,
        toolName: "grep",
        args: { pattern: "foo", path: "/src" }
      }
    ]);

    // 缺失 tool_call_id 的 ToolMessage 能按工具名匹配到未完成合成 ID
    const completed = new Set<string>();
    expect(assembler.resolveUnmatchedToolCallId("read_file", completed)).toBe(singleId);
    completed.add(singleId);
    expect(assembler.resolveUnmatchedToolCallId("read_file", completed)).toBe(id0);
    completed.add(id0!);
    expect(assembler.resolveUnmatchedToolCallId("grep", completed)).toBe(id1);
  });

  it("afterModel 中间件在进入 ToolNode 前为缺失 id 的 tool_calls 补齐确定性 id，且 OpenAI 兼容流式层同步补齐", async () => {
    const recovery = createInvalidToolCallsRecoveryMiddleware();
    const afterModelHook =
      typeof recovery.afterModel === "function" ? recovery.afterModel : recovery.afterModel?.hook;
    expect(afterModelHook).toBeTypeOf("function");

    const aiWithoutIds = new AIMessage({
      id: "msg_no_ids",
      content: "",
      tool_calls: [
        { name: "read_file", args: { file_path: "/a.ts" } } as never,
        { name: "grep", args: { pattern: "hello" } } as never
      ]
    });
    const res = await afterModelHook!({ messages: [new HumanMessage("hi"), aiWithoutIds] } as never, {} as never);
    expect(res).toBeDefined();
    const repairedAi = (res as { messages: BaseMessage[] }).messages[0] as AIMessage;
    expect(repairedAi.tool_calls?.[0]?.id).toBe(deriveDeterministicToolCallId("msg_no_ids", 0));
    expect(repairedAi.tool_calls?.[1]?.id).toBe(deriveDeterministicToolCallId("msg_no_ids", 1));

    // OpenAI Chat Completions 传输层：上游流式省略 id 时首帧补齐稳定 id
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      const sse =
        `data: ${JSON.stringify({ id: "cmpl_1", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, type: "function", function: { name: "read_file", arguments: '{"file_path":' } }] }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ id: "cmpl_1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"/a.ts"}' } }] }, finish_reason: "tool_calls" }] })}\n\n` +
        `data: [DONE]\n\n`;
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    });
    const model = createChatModel(
      {
        id: "openai-no-id",
        provider: "openai",
        model: "gpt-4o",
        label: "OpenAI",
        enabled: true,
        baseUrl: "https://relay.example/v1",
        apiKey: "test",
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: []
      },
      { fetchImpl }
    );
    const bound = model.bindTools!([
      tool(async () => "ok", { name: "read_file", description: "read", schema: z.object({ file_path: z.string() }) })
    ]);
    const chunks: AIMessageChunk[] = [];
    for await (const chunk of await bound.stream([new HumanMessage("read")])) {
      chunks.push(chunk as AIMessageChunk);
    }
    const merged = chunks.reduce((acc, c) => acc.concat(c));
    expect(merged.tool_calls).toHaveLength(1);
    expect(merged.tool_calls![0]!.id).toBeTruthy();
    expect(merged.tool_calls![0]!.name).toBe("read_file");
    expect(merged.tool_calls![0]!.args).toEqual({ file_path: "/a.ts" });
  });
});

describe("Issue #816: OpenAI / OpenAI Responses / DeepSeek 工具名清洗与流式前缀防扣留", () => {
  const longMcpToolName =
    "corp.mcp:prod__get_customer_billing_subscription_invoice_history_records";
  const VALID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

  it("openai 与 deepseek 均清洗含非法字符及 >64 字符的 MCP 工具名并双向无损还原", async () => {
    for (const cfg of [
      { id: "oai", provider: "openai" as const, model: "gpt-4o" },
      { id: "ds", provider: "deepseek" as const, model: "deepseek-chat" }
    ]) {
      const capturedToolNames: string[] = [];
      let capturedHistoryNames: string[] = [];
      let capturedToolChoiceName: string | undefined;

      const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          tools?: Array<{ type: string; function: { name: string } }>;
          tool_choice?: { type: string; function?: { name: string } };
          messages: Array<{ role: string; name?: string; tool_calls?: Array<{ function: { name: string } }> }>;
        };
        const outNames = (body.tools ?? []).map((t) => t.function.name);
        for (const n of outNames) {
          expect(n).toMatch(VALID_RE);
        }
        capturedToolNames.push(...outNames);
        capturedToolChoiceName = body.tool_choice?.function?.name;
        capturedHistoryNames = body.messages.flatMap(
          (m) => m.tool_calls?.map((c) => c.function.name) ?? (m.name ? [m.name] : [])
        );

        const encodedTarget = outNames[0]!;
        const isFirst = capturedToolNames.length === outNames.length;
        const sse = isFirst
          ? `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: encodedTarget, arguments: '{"id":"inv_1"}' } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`
          : `data: ${JSON.stringify({ id: "c2", choices: [{ index: 0, delta: { role: "assistant", content: "已查询" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      });

      const model = createChatModel(
        {
          ...cfg,
          label: cfg.id,
          enabled: true,
          baseUrl: "https://relay.example/v1",
          apiKey: "test",
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        },
        { fetchImpl }
      );
      const mcpTool = tool(async () => "ok", {
        name: longMcpToolName,
        description: "Query billing",
        schema: z.object({ id: z.string() })
      });
      const bound = model.bindTools!([mcpTool], {
        tool_choice: { type: "function", function: { name: longMcpToolName } }
      });

      const chunks: AIMessageChunk[] = [];
      for await (const c of await bound.stream([new HumanMessage("查账单")])) {
        chunks.push(c as AIMessageChunk);
      }
      const aiMsg = chunks.reduce((a, b) => a.concat(b));
      expect(aiMsg.tool_calls).toEqual([
        { id: "call_1", name: longMcpToolName, args: { id: "inv_1" }, type: "tool_call" }
      ]);
      expect(capturedToolChoiceName).toBe(capturedToolNames[0]);

      // 第二轮回放时，assistant.tool_calls 与 tool.name 均编码为同一合法别名
      const boundNext = model.bindTools!([mcpTool]);
      let text = "";
      for await (const c of await boundNext.stream([
        new HumanMessage("查账单"),
        aiMsg,
        new ToolMessage({ name: longMcpToolName, tool_call_id: "call_1", content: "paid" })
      ])) {
        text += c.text;
      }
      expect(text).toBe("已查询");
      expect(capturedHistoryNames).toEqual([capturedToolNames[0], capturedToolNames[0]]);
    }
  });

  it("openai-responses 清洗超长/非法字符 MCP 工具名、tool_choice 与历史 function_call，并解码流式输出", async () => {
    const outboundTools: string[] = [];
    let outboundChoiceName: string | undefined;
    const outboundInputCallNames: string[] = [];
    let callCount = 0;

    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body)) as {
        tools?: Array<{ type: string; name?: string }>;
        tool_choice?: { type: string; name?: string };
        input?: Array<{ type?: string; name?: string }>;
      };
      const fnNames = (body.tools ?? [])
        .filter((t) => t.type === "function" && typeof t.name === "string")
        .map((t) => t.name!);
      for (const n of fnNames) {
        expect(n).toMatch(VALID_RE);
      }
      outboundTools.push(...fnNames);
      outboundChoiceName = body.tool_choice?.name;
      for (const item of body.input ?? []) {
        if (item.type === "function_call" && item.name) {
          outboundInputCallNames.push(item.name);
        }
      }

      const encodedName = fnNames[0]!;
      if (callCount === 1) {
        const sse = [
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_r1", name: encodedName, arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: '{"id":"inv_9"}' })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_r1", name: encodedName, arguments: '{"id":"inv_9"}' } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [{ type: "function_call", id: "fc_1", call_id: "call_r1", name: encodedName, arguments: '{"id":"inv_9"}' }] } })}\n\n`
        ].join("");
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      }
      const sse = [
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Responses 完成" })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_2", status: "completed", output: [{ type: "message", id: "msg_r2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Responses 完成", annotations: [] }] }], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })}\n\n`
      ].join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    });

    const model = createChatModel(
      {
        id: "oai-resp",
        provider: "openai-responses",
        model: "gpt-5.2",
        label: "GPT-5.2",
        enabled: true,
        baseUrl: "https://relay.example/v1",
        apiKey: "test",
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: []
      },
      { fetchImpl }
    );
    const mcpTool = tool(async () => "ok", {
      name: longMcpToolName,
      description: "Query billing",
      schema: z.object({ id: z.string() })
    });
    const bound = model.bindTools!([mcpTool], {
      tool_choice: { type: "function", name: longMcpToolName }
    });

    const chunks: AIMessageChunk[] = [];
    for await (const c of await bound.stream([new HumanMessage("查账单")])) {
      chunks.push(c as AIMessageChunk);
    }
    const aiMsg = chunks.reduce((a, b) => a.concat(b));
    expect(outboundTools[0]).toMatch(VALID_RE);
    expect(outboundChoiceName).toBe(outboundTools[0]);
    expect(aiMsg.tool_calls).toEqual([
      { id: "call_r1", name: longMcpToolName, args: { id: "inv_9" }, type: "tool_call" }
    ]);

    const bound2 = model.bindTools!([mcpTool]);
    let reply = "";
    for await (const c of await bound2.stream([
      new HumanMessage("查账单"),
      aiMsg,
      new ToolMessage({ name: longMcpToolName, tool_call_id: "call_r1", content: "ok" })
    ])) {
      reply += c.text;
    }
    expect(reply).toContain("Responses 完成");
    expect(outboundInputCallNames).toEqual([outboundTools[0]]);
  });

  it("流式解码在存在前缀重叠改名工具（mcp_foo 与 mcp.foo）时，参数帧立即放行非别名工具名而不扣留到 finish_reason", async () => {
    const codec = createOpenAIToolNameCodec(["mcp_foo", "mcp.foo"]);
    const aliasForDot = codec.encode("mcp.foo");
    expect(aliasForDot.startsWith("mcp_foo_")).toBe(true);
    expect(codec.encode("mcp_foo")).toBe("mcp_foo");

    // 场景 1：调用非别名工具 mcp_foo（首帧 arguments:""，次帧 arguments:'{"x":1}'，尾帧 finish_reason:"tool_calls"）
    async function* makeNonAliasStream() {
      yield {
        id: "c1",
        object: "chat.completion.chunk" as const,
        created: 0,
        model: "glm-5",
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant" as const,
              tool_calls: [
                { index: 0, id: "call_1", type: "function" as const, function: { name: "mcp_foo", arguments: "" } }
              ]
            },
            finish_reason: null
          }
        ]
      };
      yield {
        id: "c1",
        object: "chat.completion.chunk" as const,
        created: 0,
        model: "glm-5",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '{"x":1}' } }]
            },
            finish_reason: null
          }
        ]
      };
      yield {
        id: "c1",
        object: "chat.completion.chunk" as const,
        created: 0,
        model: "glm-5",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" as const }]
      };
    }

    const emitted: Array<{ name?: string; args?: string; finish: string | null }> = [];
    for await (const chunk of decodeOpenAICompletionsStream(makeNonAliasStream(), codec)) {
      const choice = chunk.choices[0]!;
      const tc = choice.delta.tool_calls?.[0];
      emitted.push({
        name: tc?.function?.name,
        args: tc?.function?.arguments,
        finish: choice.finish_reason
      });
    }
    // 第二帧（参数流开始）即已放出 mcp_foo，不再拖到 finish_reason 尾帧
    expect(emitted[1]).toEqual({ name: "mcp_foo", args: '{"x":1}', finish: null });
    expect(emitted[2]).toEqual({ name: undefined, args: undefined, finish: "tool_calls" });

    // 场景 2：分片调用别名工具 mcp.foo（首帧 "mcp_foo"，次帧 "_<24hex>"）仍准确还原为 "mcp.foo"
    async function* makeSplitAliasStream() {
      yield {
        id: "c2",
        object: "chat.completion.chunk" as const,
        created: 0,
        model: "glm-5",
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant" as const,
              tool_calls: [
                { index: 0, id: "call_2", type: "function" as const, function: { name: "mcp_foo", arguments: "" } }
              ]
            },
            finish_reason: null
          }
        ]
      };
      yield {
        id: "c2",
        object: "chat.completion.chunk" as const,
        created: 0,
        model: "glm-5",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { name: aliasForDot.slice("mcp_foo".length), arguments: '{"y":2}' } }]
            },
            finish_reason: "tool_calls" as const
          }
        ]
      };
    }

    const decodedAliasNames: string[] = [];
    for await (const chunk of decodeOpenAICompletionsStream(makeSplitAliasStream(), codec)) {
      const name = chunk.choices[0]?.delta.tool_calls?.[0]?.function?.name;
      if (name) decodedAliasNames.push(name);
    }
    expect(decodedAliasNames).toEqual(["mcp.foo"]);
  });

  it("GLM 并发流式回放使用安全 AsyncLocalStorage.run，不同请求间 reasoning_content 互不串台", async () => {
    const seenReasoningByPrompt = new Map<string, string | undefined>();
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content?: string; reasoning_content?: string }>;
      };
      const userPrompt = body.messages.find((m) => m.role === "user")?.content ?? "";
      const assistantReasoning = body.messages.find((m) => m.role === "assistant")?.reasoning_content;
      seenReasoningByPrompt.set(userPrompt, assistantReasoning);
      await new Promise((resolve) => setTimeout(resolve, userPrompt === "req-A" ? 20 : 5));
      const sse = `data: ${JSON.stringify({ id: "g1", choices: [{ index: 0, delta: { role: "assistant", content: `ok:${userPrompt}` }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    });

    const model = createChatModel(
      {
        id: "glm-concurrent",
        provider: "openai",
        model: "glm-5.3-flash",
        label: "GLM",
        enabled: true,
        baseUrl: "https://relay.example/v1",
        apiKey: "test",
        reasoningEffort: "high",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: []
      },
      { fetchImpl }
    );

    const runOne = async (tag: string, reasoning: string) => {
      const assistant = new AIMessage({
        content: "",
        tool_calls: [{ id: `c_${tag}`, name: "read_file", args: {}, type: "tool_call" }],
        additional_kwargs: { reasoning_content: reasoning }
      });
      let text = "";
      for await (const chunk of await model.stream([
        new HumanMessage(tag),
        assistant,
        new ToolMessage({ name: "read_file", tool_call_id: `c_${tag}`, content: "done" })
      ])) {
        text += chunk.text;
      }
      return text;
    };

    const [resA, resB] = await Promise.all([
      runOne("req-A", "思考内容-A"),
      runOne("req-B", "思考内容-B")
    ]);
    expect(resA).toBe("ok:req-A");
    expect(resB).toBe("ok:req-B");
    expect(seenReasoningByPrompt.get("req-A")).toBe("思考内容-A");
    expect(seenReasoningByPrompt.get("req-B")).toBe("思考内容-B");
  });
});

describe("Issue #817: estimateMessageTokens 计入 tool_calls 并去重跳过 __gemini_parts 与 thoughtSignature", () => {
  it("准确估算含大参数 AIMessage.tool_calls（content 为空）的 Token 规模", () => {
    const bigPayload = "const x = 1;\n".repeat(3000);
    const msg = new AIMessage({
      content: "",
      tool_calls: [
        {
          id: "tc_1",
          name: "write_file",
          args: { file_path: "/big.ts", content: bigPayload },
          type: "tool_call"
        }
      ]
    });
    const tokens = estimateMessageTokens(msg);
    expect(tokens).toBeGreaterThan(9_000);
    expect(tokens).toBeLessThan(15_000);
  });

  it("同时携带 tool_calls 与 additional_kwargs.tool_calls 时不双倍计算", () => {
    const code = "export const value = 42;\n".repeat(400);
    const baseMsg = new AIMessage({
      content: "",
      tool_calls: [
        {
          id: "tc_dup",
          name: "write_file",
          args: { file_path: "/dup.ts", content: code },
          type: "tool_call"
        }
      ]
    });
    const openAiStyleMsg = new AIMessage({
      content: "",
      tool_calls: [
        {
          id: "tc_dup",
          name: "write_file",
          args: { file_path: "/dup.ts", content: code },
          type: "tool_call"
        }
      ],
      additional_kwargs: {
        tool_calls: [
          {
            id: "tc_dup",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({ file_path: "/dup.ts", content: code })
            }
          }
        ]
      }
    });

    const baseTokens = estimateMessageTokens(baseMsg);
    const dupTokens = estimateMessageTokens(openAiStyleMsg);
    expect(dupTokens).toBe(baseTokens);
  });

  it("跳过 Gemini __gemini_parts 与 thoughtSignature，避免重复计费与加密签名虚高", () => {
    const thoughtText = "先分析用户需求并核对现有模块结构。".repeat(20);
    const answerText = "已完成代码检查，结果如下。".repeat(20);
    const hugeSignature = "A".repeat(4500);
    const fakePngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk".repeat(20);

    const contentOnlyMsg = new AIMessage({
      content: [
        { type: "thinking", thinking: thoughtText },
        { type: "text", text: answerText },
        { type: "image", mimeType: "image/png", data: fakePngB64 }
      ]
    });

    const geminiMsg = new AIMessage({
      content: [
        { type: "thinking", thinking: thoughtText, thoughtSignature: hugeSignature },
        { type: "text", text: answerText },
        { type: "image", mimeType: "image/png", data: fakePngB64 }
      ],
      additional_kwargs: {
        __gemini_parts: [
          { thought: true, text: thoughtText, thoughtSignature: hugeSignature },
          { text: answerText },
          { inlineData: { mimeType: "image/png", data: fakePngB64 } }
        ],
        __openai_tool_call_extra_content: [
          { callIndex: 0, extraContent: { google: { thought_signature: hugeSignature } } }
        ]
      }
    });

    const baseline = estimateMessageTokens(contentOnlyMsg);
    const geminiTokens = estimateMessageTokens(geminiMsg);
    expect(geminiTokens).toBe(baseline);
    expect(geminiTokens).toBeLessThan(2500);
  });

  it("content 已有 thinking 块且 additional_kwargs 含 reasoning_content/reasoning 时去重不翻倍", () => {
    const reasoning = "逐步推理排查边界条件。".repeat(50);
    const base = new AIMessage({
      content: [
        { type: "thinking", thinking: reasoning },
        { type: "text", text: "结论" }
      ]
    });
    const withDuplicateKwargs = new AIMessage({
      content: [
        { type: "thinking", thinking: reasoning },
        { type: "text", text: "结论" }
      ],
      additional_kwargs: {
        reasoning_content: reasoning,
        reasoning
      }
    });
    expect(estimateMessageTokens(withDuplicateKwargs)).toBe(estimateMessageTokens(base));
  });
});

describe("Issue #818: 上下文自动溢出与手动压缩严守 AIMessage/ToolMessage 配对完整性", () => {
  it("6 并行与 12 并行工具调用触发溢出压缩恢复时，不切出孤立 ToolMessage", async () => {
    for (const parallelCount of [6, 12]) {
      const toolCalls = Array.from({ length: parallelCount }, (_, i) => ({
        id: `call_${i + 1}`,
        name: "read_file",
        args: { file_path: `/file_${i + 1}.ts` },
        type: "tool_call" as const
      }));
      const toolMessages = toolCalls.map(
        (tc) =>
          new ToolMessage({
            tool_call_id: tc.id,
            name: tc.name,
            content: `content of ${tc.id}`.repeat(20)
          })
      );
      const history: BaseMessage[] = [
        new HumanMessage({
          content: "Here is a summary of the conversation to date:\n\nEarlier work.",
          additional_kwargs: { lc_source: "summarization" }
        }),
        new AIMessage({ content: "", tool_calls: toolCalls }),
        ...toolMessages
      ];

      const summaryModel = {
        invoke: vi.fn(async () => new AIMessage("Summarized all parallel tool findings."))
      } as unknown as BaseChatModel;

      const emitted: HarnessEvent[] = [];
      const mw = createAutoCompactionMiddleware({
        model: summaryModel,
        totalTokens: 16_000,
        autocompactThresholdRatio: 0.8,
        staticOverheadTokens: 500,
        emit: (e) => emitted.push(e)
      });

      const seenRequests: BaseMessage[][] = [];
      let attempt = 0;
      const handler = vi.fn(async (req: { messages: BaseMessage[] }) => {
        attempt += 1;
        seenRequests.push(req.messages);
        if (attempt === 1) {
          throw new ContextOverflowError("maximum context length exceeded");
        }
        return new AIMessage("Recovered cleanly!");
      });

      await mw.wrapModelCall!({ messages: history, model: summaryModel } as never, handler as never);

      expect(seenRequests.length).toBeGreaterThanOrEqual(2);
      const retriedMessages = seenRequests[1]!;
      expect(ToolMessage.isInstance(retriedMessages[0])).toBe(false);
      expect(hasValidToolMessagePairing(retriedMessages)).toBe(true);
      expect(emitted.some((e) => e.type === "context.compacted")).toBe(true);
    }
  });

  it("手动压缩单边固定 ToolMessage 时自动连带保留对应 AIMessage 且不含孤立或悬空调用", async () => {
    const model = {
      invoke: vi.fn(async () => new AIMessage("Compact summary body."))
    } as unknown as BaseChatModel;

    const u1 = new HumanMessage({ id: "u1", content: "请读取两个文件" });
    const a1 = new AIMessage({
      id: "a1",
      content: "好的，我来读取",
      tool_calls: [
        { id: "tc_1", name: "read_file", args: { file_path: "/a.ts" }, type: "tool_call" },
        { id: "tc_2", name: "read_file", args: { file_path: "/b.ts" }, type: "tool_call" }
      ]
    });
    const t1 = new ToolMessage({ id: "t1", tool_call_id: "tc_1", name: "read_file", content: "A content" });
    const t2 = new ToolMessage({ id: "t2", tool_call_id: "tc_2", name: "read_file", content: "B content" });
    const a2 = new AIMessage({ id: "a2", content: "分析完成" });

    const res = await compactConversationMessages({
      messages: [u1, a1, t1, t2, a2],
      model,
      pinnedMessageIds: ["t1"]
    });

    expect(res.compacted).toBe(true);
    expect(hasValidToolMessagePairing(res.messages)).toBe(true);
    expect(ToolMessage.isInstance(res.messages[0])).toBe(false);
    // 保留了 summary + a1(仅含 tc_1) + t1(tc_1)
    expect(res.messages).toHaveLength(3);
    const keptAi = res.messages[1] as AIMessage;
    expect(AIMessage.isInstance(keptAi)).toBe(true);
    expect(keptAi.tool_calls?.map((tc) => tc.id)).toEqual(["tc_1"]);
    const keptTool = res.messages[2] as ToolMessage;
    expect(ToolMessage.isInstance(keptTool)).toBe(true);
    expect(keptTool.tool_call_id).toBe("tc_1");
  });

  it("手动压缩固定 AIMessage 同时排除对应 ToolMessage（或未固定 ToolMessage）时剥离悬空 tool_calls", async () => {
    const model = {
      invoke: vi.fn(async () => new AIMessage("Compact summary body."))
    } as unknown as BaseChatModel;

    const u1 = new HumanMessage({ id: "u1", content: "检查日志" });
    const a1 = new AIMessage({
      id: "a1",
      content: "",
      tool_calls: [{ id: "tc_1", name: "read_file", args: { file_path: "/log.txt" }, type: "tool_call" }]
    });
    const t1 = new ToolMessage({ id: "t1", tool_call_id: "tc_1", name: "read_file", content: "huge log" });
    const a2 = new AIMessage({ id: "a2", content: "完成" });

    const resExcluded = await compactConversationMessages({
      messages: [u1, a1, t1, a2],
      model,
      pinnedMessageIds: ["a1"],
      excludedToolCallIds: ["tc_1"]
    });

    expect(resExcluded.compacted).toBe(true);
    expect(hasValidToolMessagePairing(resExcluded.messages)).toBe(true);
    const keptAi = resExcluded.messages[1] as AIMessage;
    expect(AIMessage.isInstance(keptAi)).toBe(true);
    expect(keptAi.tool_calls ?? []).toEqual([]);
    expect(String(keptAi.content).length).toBeGreaterThan(0);

    // 仅固定 a1（未固定 t1）同样不得留下悬空 tool_calls
    const resUnpinnedTool = await compactConversationMessages({
      messages: [u1, a1, t1, a2],
      model,
      pinnedMessageIds: ["a1"]
    });
    expect(resUnpinnedTool.compacted).toBe(true);
    expect(hasValidToolMessagePairing(resUnpinnedTool.messages)).toBe(true);
    expect(((resUnpinnedTool.messages[1] as AIMessage).tool_calls ?? []).length).toBe(0);
  });
});

describe("Issue #819: createDeepAgent 溢出压缩与备用模型回退执行序及模型绑定", () => {
  class ScriptedTraceModel extends BaseChatModel {
    readonly tag: string;
    readonly trace: string[];
    readonly maxNonSystemMessages: number;
    readonly failAllWith?: () => Error;
    readonly simulateAnthropic: boolean;
    readonly seenSystemMessages: Array<BaseMessage | undefined> = [];
    private callIdx = 0;

    override lc_namespace: string[];

    constructor(options: {
      tag: string;
      trace: string[];
      maxNonSystemMessages?: number;
      failAllWith?: () => Error;
      simulateAnthropic?: boolean;
    }) {
      super({});
      this.tag = options.tag;
      this.trace = options.trace;
      this.maxNonSystemMessages = options.maxNonSystemMessages ?? Number.POSITIVE_INFINITY;
      this.failAllWith = options.failAllWith;
      this.simulateAnthropic = Boolean(options.simulateAnthropic);
      this.lc_namespace = this.simulateAnthropic
        ? ["langchain", "chat_models", "anthropic"]
        : ["langchain", "chat_models", "scripted"];
    }

    _llmType(): string {
      return this.simulateAnthropic ? "anthropic" : `scripted-${this.tag}`;
    }

    override bindTools() {
      return this;
    }

    override async _generate(messages: BaseMessage[]): Promise<ChatResult> {
      this.callIdx += 1;
      const firstText = String(messages[0]?.content ?? "");
      const isSummary =
        firstText.includes("[Tracking Harness Context Overflow Recovery Compaction]") ||
        firstText.includes("Context Extraction Assistant");
      const nonSys = messages.filter(
        (m) => (typeof m.getType === "function" ? m.getType() : "") !== "system"
      );
      this.trace.push(`${this.tag}#${this.callIdx}(msgs=${nonSys.length},isSummary=${isSummary})`);
      if (!isSummary) {
        this.seenSystemMessages.push(
          messages.find((m) => (typeof m.getType === "function" ? m.getType() : "") === "system")
        );
      }

      if (this.failAllWith) {
        throw this.failAllWith();
      }
      if (isSummary) {
        const msg = new AIMessage(`Summary generated by ${this.tag}`);
        return { generations: [{ text: String(msg.content), message: msg }] };
      }
      if (nonSys.length > this.maxNonSystemMessages) {
        throw new ContextOverflowError(`maximum context length exceeded on ${this.tag}`);
      }
      const reply = new AIMessage(`Reply from ${this.tag} (msgs=${nonSys.length})`);
      return { generations: [{ text: String(reply.content), message: reply }] };
    }
  }

  const seedMessages = [
    new HumanMessage("Turn 1 question"),
    new AIMessage("Turn 1 answer"),
    new HumanMessage("Turn 2 question"),
    new AIMessage("Turn 2 answer"),
    new HumanMessage("Turn 3 question")
  ];

  it("场景 A：主模型溢出时先在主模型上完成紧急压缩并续跑，不绕过压缩直接切备用模型", async () => {
    const trace: string[] = [];
    const primary = new ScriptedTraceModel({
      tag: "primary",
      trace,
      maxNonSystemMessages: 3
    });
    const fallback = new ScriptedTraceModel({
      tag: "fallback",
      trace,
      maxNonSystemMessages: 20
    });
    const events: HarnessEvent[] = [];

    const agent = createDeepAgent({
      model: primary,
      tools: [],
      checkpointer: new MemorySaver(),
      middleware: [
        createLazyModelFallbackMiddleware([{ id: "fallback", create: () => fallback }]),
        createContextOverflowRecoveryMiddleware({
          model: primary,
          totalTokens: 128_000,
          autocompactThresholdRatio: 0.8,
          staticOverheadTokens: 500,
          emit: (e) => events.push(e)
        }),
        createAnthropicCacheBreakpointMiddleware(),
        createAutoCompactionMiddleware({
          model: primary,
          totalTokens: 128_000,
          autocompactThresholdRatio: 0.8,
          staticOverheadTokens: 500,
          emit: (e) => events.push(e),
          enableOverflowRecovery: false
        })
      ]
    });

    const result = await agent.invoke(
      { messages: seedMessages },
      { configurable: { thread_id: "issue-819-scene-a" } }
    );

    const lastText = String(result.messages[result.messages.length - 1]?.content ?? "");
    expect(lastText).toContain("Reply from primary");
    expect(trace.some((entry) => entry.startsWith("fallback#"))).toBe(false);
    expect(trace.some((entry) => entry.includes("primary#") && entry.includes("isSummary=true"))).toBe(true);
    expect(events.some((e) => e.type === "context.compacted")).toBe(true);
  });

  it("场景 B：主模型 503 宕机回退小窗口备用模型后溢出，使用当前备用模型生成摘要并恢复（绝不回踩已宕机主模型）", async () => {
    const trace: string[] = [];
    const downPrimary = new ScriptedTraceModel({
      tag: "downPrimary",
      trace,
      failAllWith: () => new Error("503 Service Unavailable (primary down)")
    });
    const smallFallback = new ScriptedTraceModel({
      tag: "smallFallback",
      trace,
      maxNonSystemMessages: 3
    });
    const events: HarnessEvent[] = [];

    const agent = createDeepAgent({
      model: downPrimary,
      tools: [],
      checkpointer: new MemorySaver(),
      middleware: [
        createLazyModelFallbackMiddleware([{ id: "smallFallback", create: () => smallFallback }]),
        createContextOverflowRecoveryMiddleware({
          model: downPrimary,
          totalTokens: 128_000,
          autocompactThresholdRatio: 0.8,
          staticOverheadTokens: 500,
          emit: (e) => events.push(e)
        }),
        createAnthropicCacheBreakpointMiddleware(),
        createAutoCompactionMiddleware({
          model: downPrimary,
          totalTokens: 128_000,
          autocompactThresholdRatio: 0.8,
          staticOverheadTokens: 500,
          emit: (e) => events.push(e),
          enableOverflowRecovery: false
        })
      ]
    });

    const result = await agent.invoke(
      { messages: seedMessages },
      { configurable: { thread_id: "issue-819-scene-b" } }
    );

    const lastText = String(result.messages[result.messages.length - 1]?.content ?? "");
    expect(lastText).toContain("Reply from smallFallback");
    // downPrimary 只在首次正常调用失败 1 次，绝不被摘要阶段二次调用
    expect(trace.filter((entry) => entry.startsWith("downPrimary#"))).toHaveLength(1);
    expect(
      trace.some((entry) => entry.startsWith("smallFallback#") && entry.includes("isSummary=true"))
    ).toBe(true);
    expect(events.some((e) => e.type === "context.compacted")).toBe(true);
  });

  it("场景 C：非 Anthropic 主模型宕机切换到 Anthropic 备用模型时，CacheBreakpointMiddleware 仍按实际 request.model 附加缓存断点", async () => {
    const trace: string[] = [];
    const downOpenAiPrimary = new ScriptedTraceModel({
      tag: "downOpenAi",
      trace,
      failAllWith: () => new Error("503 Service Unavailable")
    });
    const anthropicFallback = new ScriptedTraceModel({
      tag: "anthropicFallback",
      trace,
      simulateAnthropic: true
    });

    const agent = createDeepAgent({
      model: downOpenAiPrimary,
      tools: [],
      systemPrompt: "You are a helpful coding assistant.",
      checkpointer: new MemorySaver(),
      middleware: [
        createLazyModelFallbackMiddleware([
          { id: "anthropicFallback", create: () => anthropicFallback }
        ]),
        createContextOverflowRecoveryMiddleware({
          model: downOpenAiPrimary,
          totalTokens: 128_000,
          autocompactThresholdRatio: 0.8,
          staticOverheadTokens: 500,
          emit: () => {}
        }),
        createAnthropicCacheBreakpointMiddleware(),
        createAutoCompactionMiddleware({
          model: downOpenAiPrimary,
          totalTokens: 128_000,
          autocompactThresholdRatio: 0.8,
          staticOverheadTokens: 500,
          emit: () => {},
          enableOverflowRecovery: false
        })
      ]
    });

    const result = await agent.invoke(
      { messages: [new HumanMessage("Hello")] },
      { configurable: { thread_id: "issue-819-scene-c" } }
    );

    expect(String(result.messages[result.messages.length - 1]?.content ?? "")).toContain(
      "Reply from anthropicFallback"
    );
    const seenSys = anthropicFallback.seenSystemMessages[0];
    expect(seenSys).toBeDefined();
    expect(Array.isArray(seenSys?.content)).toBe(true);
    const blocks = seenSys!.content as Array<Record<string, unknown>>;
    expect(blocks.some((b) => Boolean(b?.cache_control))).toBe(true);
  });
});
