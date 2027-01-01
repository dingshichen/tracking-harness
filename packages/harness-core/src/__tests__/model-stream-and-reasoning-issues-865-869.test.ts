/**
 * 回归测试：覆盖 Issue #865 #866 #867 #868 #869
 * - #865 OpenAI 兼容流第二帧才返回工具 ID，同槽位应合并为单次调用且保留真实 ID 与完整参数
 * - #866 Gemini 返回 MALFORMED_FUNCTION_CALL 等候选级工具调用失败时显式报错并记录追踪失败
 * - #867 OpenAI Responses 返回 response.incomplete 时保留可读半截内容、不保存为完整回复且不静默重发
 * - #868 主模型关闭推理后自动回退，备用模型按自身支持列表重新解析推理档与温度，不改写主会话设置
 * - #869 OpenAI 兼容模型发现识别 reasoning_effort 与显式推理档位列表，区分未知能力与明确不支持
 *
 * @author ding.shichen
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { AIMessageChunk, HumanMessage } from "@langchain/core/messages";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import { tool } from "@langchain/core/tools";
import {
  resolveModelDisplayedReasoningEffort,
  type ITraceRepository,
  type ModelCatalogEntry,
  type ModelConfig,
  type TraceRunSummary,
  type TraceSpanPayload,
  type TraceSpanSummary
} from "@tracking-harness/protocol";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createChatModel,
  createOpenAIToolNameCodec,
  decodeOpenAICompletionsStream,
  enrichDiscoveredModels,
  extractGeminiCandidateFailureError,
  extractOpenAIResponsesFailureError,
  fetchProviderModels,
  GeminiApiError,
  GeminiChatModel,
  HarnessEngine,
  isRetryableTransientModelError,
  isSubstantiveChatGenerationChunk,
  resolveEffectiveReasoningEffort,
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

function createInMemoryTraceRepository(): {
  repo: ITraceRepository;
  runs: Map<string, TraceRunSummary>;
  spans: Map<string, TraceSpanSummary[]>;
} {
  const runs = new Map<string, TraceRunSummary>();
  const spans = new Map<string, TraceSpanSummary[]>();
  const payloads = new Map<string, TraceSpanPayload>();
  const repo: ITraceRepository = {
    async upsertRun(run) {
      runs.set(run.runId, { ...run });
    },
    async upsertSpan(span, payload) {
      const list = spans.get(span.runId) ?? [];
      const idx = list.findIndex((s) => s.spanId === span.spanId);
      if (idx >= 0) {
        list[idx] = { ...span };
      } else {
        list.push({ ...span });
      }
      spans.set(span.runId, list);
      if (payload) {
        payloads.set(span.spanId, payload);
      }
    },
    async listRunsBySession(sessionId) {
      return Array.from(runs.values()).filter((r) => r.sessionId === sessionId);
    },
    async getRunDetail(sessionId, runId) {
      const run = runs.get(runId);
      if (!run || run.sessionId !== sessionId) return null;
      return { run, spans: spans.get(runId) ?? [] };
    },
    async getSpanPayload(_sessionId, spanId) {
      return payloads.get(spanId) ?? null;
    },
    async getStorageStats() {
      return {
        runCount: runs.size,
        spanCount: Array.from(spans.values()).reduce((acc, list) => acc + list.length, 0),
        fullSpanCount: payloads.size,
        payloadBytes: 0,
        maxStorageBytes: 10_000_000
      };
    },
    async prunePayloads() {
      return { clearedSpans: 0, freedBytes: 0 };
    }
  };
  return { repo, runs, spans };
}

async function startLocalHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  };
}

function makeOpenAiModel(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id: "prov-oai::demo",
    providerId: "prov-oai",
    provider: "openai",
    model: "demo",
    label: "Demo Model",
    enabled: true,
    supportsReasoning: false,
    supportedReasoningEfforts: [],
    reasoningEffort: "off",
    contextWindowTokens: 128_000,
    maxOutputTokens: 4096,
    temperature: 0.2,
    fallbackModels: [],
    ...overrides
  };
}

// =========================================================================
// #865: OpenAI 兼容流第二帧才返回工具 ID
// =========================================================================
describe("Issue #865: OpenAI 兼容流工具调用 ID 晚到、始终缺失、重复与并行槽位合并", () => {
  it("merges late-arriving tool_calls[].id into a single ls('/plans/') call across HarnessEngine events and follow-up messages", async () => {
    const driver = createInMemoryDriver();
    await driver.fs.write("/README.md", "# Root readme");
    await driver.fs.write("/plans/roadmap.md", "# Roadmap");

    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      capturedBodies.push(body);
      const turn = capturedBodies.length;

      if (turn === 1) {
        const sse = [
          `data: ${JSON.stringify({
            id: "cmpl_late_1",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "demo",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      type: "function",
                      function: { name: "ls", arguments: '{"pa' }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          })}`,
          `data: ${JSON.stringify({
            id: "cmpl_late_1",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "demo",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_2",
                      type: "function",
                      function: { arguments: 'th":"/plans/"}' }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          })}`,
          `data: ${JSON.stringify({
            id: "cmpl_late_1",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "demo",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
          })}`,
          "data: [DONE]"
        ].join("\n\n");
        return new Response(`${sse}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" }
        });
      }

      const finalSse = [
        `data: ${JSON.stringify({
          id: "cmpl_late_2",
          object: "chat.completion.chunk",
          created: 1_700_000_001,
          model: "demo",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "Listed /plans/ successfully." },
              finish_reason: null
            }
          ]
        })}`,
        `data: ${JSON.stringify({
          id: "cmpl_late_2",
          object: "chat.completion.chunk",
          created: 1_700_000_001,
          model: "demo",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
        })}`,
        "data: [DONE]"
      ].join("\n\n");
      return new Response(`${finalSse}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" }
      });
    });

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        fetchImpl,
        transientRetry: { maxRetries: 0 }
      },
      autoClassifierModel: null
    });

    await engine.updateSettings({
      activeModelId: "prov-oai::demo",
      providers: [
        {
          id: "prov-oai",
          name: "Mock OpenAI",
          type: "openai",
          baseUrl: "https://mock.invalid/v1",
          apiKey: "sk-test",
          enabled: true
        }
      ],
      models: [makeOpenAiModel()]
    });

    const session = await engine.createSession({
      title: "Late Tool ID",
      permissionMode: "bypass_permissions"
    });
    await engine.sendMessage({ sessionId: session.id, content: "List /plans/" });
    await waitForStatus(engine, session.id, ["idle", "error"], 10_000);

    const detail = await engine.getSessionDetail(session.id);
    expect(detail.session.status).toBe("idle");

    const startedEvents = detail.events
      .map((e) => e.event)
      .filter((ev) => ev.type === "tool.started");
    const completedEvents = detail.events
      .map((e) => e.event)
      .filter((ev) => ev.type === "tool.completed");

    expect(startedEvents).toHaveLength(1);
    expect(completedEvents).toHaveLength(1);
    expect(startedEvents[0]).toMatchObject({
      type: "tool.started",
      toolCallId: "call_2",
      toolName: "ls"
    });
    expect(completedEvents[0]).toMatchObject({
      type: "tool.completed",
      toolCallId: "call_2",
      toolName: "ls",
      isError: false,
      args: { path: "/plans/" }
    });
    expect(String((completedEvents[0] as { result?: unknown }).result ?? "")).toContain(
      "/plans"
    );
    expect(String((completedEvents[0] as { result?: unknown }).result ?? "")).not.toContain(
      "README.md"
    );

    expect(capturedBodies).toHaveLength(2);
    const secondMessages = capturedBodies[1]!.messages as Array<{
      role?: string;
      tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
      tool_call_id?: string;
      content?: unknown;
    }>;
    const assistantMsg = secondMessages.find(
      (m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0
    );
    expect(assistantMsg?.tool_calls).toHaveLength(1);
    expect(assistantMsg?.tool_calls?.[0]?.id).toBe("call_2");
    expect(assistantMsg?.tool_calls?.[0]?.function?.name).toBe("ls");
    expect(JSON.parse(assistantMsg?.tool_calls?.[0]?.function?.arguments ?? "{}")).toEqual({
      path: "/plans/"
    });

    const toolMsgs = secondMessages.filter((m) => m.role === "tool");
    expect(toolMsgs).toHaveLength(1);
    expect(toolMsgs[0]?.tool_call_id).toBe("call_2");
    expect(String(toolMsgs[0]?.content ?? "")).not.toContain("Invalid JSON");
  });

  it("handles repeated IDs, conflicting late IDs, permanently missing IDs, and parallel mixed slots", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      const sse = [
        // slot 0: 首帧带 id 且次帧重复相同 id
        // slot 1: 首帧无 id，次帧晚到 id="call_late_1"
        // slot 2: 始终无 id（直到 finish_reason）
        // slot 3: 首帧带 id="call_lock_3"，次帧异常变更 id="call_bogus_3"（必须锁死为 call_lock_3）
        `data: ${JSON.stringify({
          id: "cmpl_mix",
          object: "chat.completion.chunk",
          created: 1_700_000_010,
          model: "demo",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  { index: 0, id: "call_0", type: "function", function: { name: "ls", arguments: '{"pa' } },
                  { index: 1, type: "function", function: { name: "ls", arguments: '{"pa' } },
                  { index: 2, type: "function", function: { name: "ls", arguments: '{"pa' } },
                  { index: 3, id: "call_lock_3", type: "function", function: { name: "ls", arguments: '{"pa' } }
                ]
              },
              finish_reason: null
            }
          ]
        })}`,
        `data: ${JSON.stringify({
          id: "cmpl_mix",
          object: "chat.completion.chunk",
          created: 1_700_000_010,
          model: "demo",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: "call_0", function: { arguments: 'th":"/zero"}' } },
                  { index: 1, id: "call_late_1", function: { arguments: 'th":"/one"}' } },
                  { index: 2, function: { arguments: 'th":"/two"}' } },
                  { index: 3, id: "call_bogus_3", function: { arguments: 'th":"/three"}' } }
                ]
              },
              finish_reason: null
            }
          ]
        })}`,
        `data: ${JSON.stringify({
          id: "cmpl_mix",
          object: "chat.completion.chunk",
          created: 1_700_000_010,
          model: "demo",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
        })}`,
        "data: [DONE]"
      ].join("\n\n");
      return new Response(`${sse}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" }
      });
    });

    const model = createChatModel(
      makeOpenAiModel({ baseUrl: "https://mock.invalid/v1", apiKey: "sk-test" }),
      { fetchImpl, transientRetry: { maxRetries: 0 } }
    );
    const bound = model.bindTools!([
      tool(async () => "ok", { name: "ls", description: "list", schema: z.object({ path: z.string() }) })
    ]);
    const chunks: AIMessageChunk[] = [];
    for await (const chunk of await bound.stream([new HumanMessage("parallel ls")])) {
      chunks.push(chunk as AIMessageChunk);
    }
    const merged = chunks.reduce((acc, c) => acc.concat(c));
    expect(merged.invalid_tool_calls).toEqual([]);
    expect(merged.tool_calls).toHaveLength(4);

    const byPath = new Map(
      (merged.tool_calls ?? []).map((tc) => [String((tc.args as { path?: string }).path), tc])
    );
    expect(byPath.get("/zero")?.id).toBe("call_0");
    expect(byPath.get("/one")?.id).toBe("call_late_1");
    expect(byPath.get("/two")?.id).toMatch(/^tc_/);
    expect(byPath.get("/three")?.id).toBe("call_lock_3");
  });

  it("flushes permanently missing IDs at EOF even when proxy omits finish_reason and preserves tool alias decoding", async () => {
    const codec = createOpenAIToolNameCodec(["corp.mcp:list_files"]);
    const encoded = codec.encode("corp.mcp:list_files");

    async function* makeStreamWithoutFinishReason() {
      yield {
        id: "cmpl_eof",
        object: "chat.completion.chunk" as const,
        created: 0,
        model: "demo",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  type: "function" as const,
                  function: { name: encoded.slice(0, 8), arguments: "" }
                }
              ]
            },
            finish_reason: null
          }
        ]
      };
      yield {
        id: "cmpl_eof",
        object: "chat.completion.chunk" as const,
        created: 0,
        model: "demo",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { name: encoded.slice(8), arguments: '{"path":"/a"}' }
                }
              ]
            },
            finish_reason: null
          }
        ]
      };
    }

    const calls: Array<{ id?: string; name?: string; args?: string }> = [];
    for await (const chunk of decodeOpenAICompletionsStream(makeStreamWithoutFinishReason(), codec)) {
      for (const tc of chunk.choices[0]?.delta.tool_calls ?? []) {
        calls.push({ id: tc.id, name: tc.function?.name, args: tc.function?.arguments });
      }
    }
    expect(calls).toHaveLength(2);
    expect(calls[0]?.id).toMatch(/^tc_/);
    expect(calls[1]?.id).toBeUndefined();
    expect(calls.map((c) => c.name ?? "").join("")).toBe("corp.mcp:list_files");
    expect(calls.map((c) => c.args ?? "").join("")).toBe('{"path":"/a"}');
  });
});

// =========================================================================
// #866: Gemini 候选级 MALFORMED_FUNCTION_CALL 失败反馈与追踪记录
// =========================================================================
describe("Issue #866: Gemini 候选级工具调用失败终态识别与追踪记录", () => {
  function createGeminiSse(frames: unknown[]): Response {
    const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" }
    });
  }

  it("surfaces MALFORMED_FUNCTION_CALL as error in HarnessEngine and marks trace llm/run spans as error", async () => {
    const baseDriver = createInMemoryDriver();
    const traceStore = createInMemoryTraceRepository();
    const driver = {
      ...baseDriver,
      persistence: { ...baseDriver.persistence, traces: traceStore.repo }
    };

    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return createGeminiSse([
        {
          candidates: [
            { finishReason: "MALFORMED_FUNCTION_CALL", finishMessage: "bad call" }
          ]
        }
      ]);
    };

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        fetchImpl,
        transientRetry: { maxRetries: 2, initialDelayMs: 1, maxDelayMs: 5 }
      },
      autoClassifierModel: null
    });

    await engine.updateSettings({
      activeModelId: "prov-gm::gemini-custom",
      providers: [
        {
          id: "prov-gm",
          name: "Gemini Custom",
          type: "google-genai",
          baseUrl: "https://gemini-fixture.test",
          apiKey: "gm-test-key",
          enabled: true
        }
      ],
      models: [
        {
          id: "prov-gm::gemini-custom",
          providerId: "prov-gm",
          provider: "google-genai",
          model: "gemini-2.5-flash",
          label: "Gemini Custom",
          enabled: true,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "off",
          contextWindowTokens: 1_000_000,
          maxOutputTokens: 8192,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const session = await engine.createSession({ title: "Gemini Malformed Call" });
    const sendRes = await engine.sendMessage({ sessionId: session.id, content: "run tool" });
    await waitForStatus(engine, session.id, ["idle", "error"], 10_000);

    // 不可重试：只发一次请求
    expect(calls).toBe(1);

    const detail = await engine.getSessionDetail(session.id);
    expect(detail.session.status).toBe("error");
    expect(detail.events.some((e) => e.event.type === "message.completed")).toBe(false);
    const errorEv = detail.events.find((e) => e.event.type === "error")?.event;
    expect(errorEv).toBeDefined();
    if (errorEv?.type === "error") {
      expect(errorEv.message).toContain("MALFORMED_FUNCTION_CALL");
      expect(errorEv.message).toContain("bad call");
    }

    const traceRun = traceStore.runs.get(sendRes.runId);
    expect(traceRun?.status).toBe("error");
    const llmSpans = (traceStore.spans.get(sendRes.runId) ?? []).filter((s) => s.kind === "llm");
    expect(llmSpans.length).toBeGreaterThanOrEqual(1);
    expect(llmSpans[0]?.status).toBe("error");
  });

  it("handles usage trailing frames, non-streaming responses, normal STOP, and textless valid functionCall", async () => {
    // 1) 带 usage 尾帧的 MALFORMED_FUNCTION_CALL
    const withUsageModel = new GeminiChatModel({
      model: "gemini-2.5-flash",
      apiKey: "gm-key",
      baseUrl: "https://gemini-fixture.test",
      streaming: true,
      fetchImpl: async () =>
        createGeminiSse([
          { candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL", finishMessage: "invalid args" }] },
          { usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 0, totalTokenCount: 12 } }
        ])
    });
    await expect(withUsageModel.invoke([new HumanMessage("hi")])).rejects.toMatchObject({
      name: "GeminiApiError",
      code: "MALFORMED_FUNCTION_CALL",
      finishReason: "MALFORMED_FUNCTION_CALL",
      finishMessage: "invalid args"
    });

    // 2) 非流式响应返回 MALFORMED_FUNCTION_CALL
    const nonStreamModel = new GeminiChatModel({
      model: "gemini-2.5-flash",
      apiKey: "gm-key",
      baseUrl: "https://gemini-fixture.test",
      streaming: false,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL", finishMessage: "sync bad call" }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    });
    let nonStreamErr: unknown;
    try {
      await nonStreamModel.invoke([new HumanMessage("hi")]);
    } catch (err) {
      nonStreamErr = err;
    }
    expect(nonStreamErr).toBeInstanceOf(GeminiApiError);
    expect(isRetryableTransientModelError(nonStreamErr)).toBe(false);
    expect((nonStreamErr as GeminiApiError).finishReason).toBe("MALFORMED_FUNCTION_CALL");
    expect((nonStreamErr as GeminiApiError).finishMessage).toBe("sync bad call");

    // 3) 正常 STOP 文本响应不受影响
    const stopModel = new GeminiChatModel({
      model: "gemini-2.5-flash",
      apiKey: "gm-key",
      baseUrl: "https://gemini-fixture.test",
      streaming: true,
      fetchImpl: async () =>
        createGeminiSse([
          { candidates: [{ content: { role: "model", parts: [{ text: "all good" }] }, finishReason: "STOP" }] }
        ])
    });
    const stopRes = await stopModel.invoke([new HumanMessage("hi")]);
    expect(extractMessageText(stopRes.content)).toContain("all good");

    // 4) 合法的无正文 functionCall 响应不被误判为空回复或失败
    const validToolCallModel = new GeminiChatModel({
      model: "gemini-2.5-flash",
      apiKey: "gm-key",
      baseUrl: "https://gemini-fixture.test",
      streaming: true,
      fetchImpl: async () =>
        createGeminiSse([
          {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ functionCall: { name: "ls", args: { path: "/plans" } } }]
                },
                finishReason: "STOP"
              }
            ]
          }
        ])
    });
    const toolRes = await validToolCallModel.invoke([new HumanMessage("list")]);
    expect(toolRes.tool_calls).toHaveLength(1);
    expect(toolRes.tool_calls?.[0]?.name).toBe("ls");
    expect(toolRes.tool_calls?.[0]?.args).toEqual({ path: "/plans" });

    // 5) isSubstantiveChatGenerationChunk 不把 MALFORMED_FUNCTION_CALL 误判为实质输出
    const malformedChunk = new ChatGenerationChunk({
      text: "",
      message: new AIMessageChunk({
        content: "",
        response_metadata: { finish_reason: "MALFORMED_FUNCTION_CALL" }
      }),
      generationInfo: { finish_reason: "MALFORMED_FUNCTION_CALL" }
    });
    expect(isSubstantiveChatGenerationChunk(malformedChunk)).toBe(false);
    expect(
      extractGeminiCandidateFailureError({
        candidates: [{ finishReason: "UNEXPECTED_TOOL_CALL", finishMessage: "unknown tool" }]
      })
    ).toBeInstanceOf(GeminiApiError);
  });
});

// =========================================================================
// #867: OpenAI Responses response.incomplete 截断终态识别
// =========================================================================
describe("Issue #867: OpenAI Responses response.incomplete 保留半截文本且拒绝保存为完整回复", () => {
  function buildSseEvent(event: string, data: Record<string, unknown>): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  async function runResponsesScenario(
    sseBody: string,
    maxRetries = 2
  ): Promise<{
    status: string;
    requestCount: number;
    runStatus?: string;
    events: Array<{ type: string; [k: string]: unknown }>;
  }> {
    let requestCount = 0;
    const server = await startLocalHttpServer((_req, _body, res) => {
      requestCount += 1;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache"
      });
      res.end(sseBody);
    });

    try {
      const baseDriver = createInMemoryDriver();
      const traceStore = createInMemoryTraceRepository();
      const driver = {
        ...baseDriver,
        persistence: { ...baseDriver.persistence, traces: traceStore.repo }
      };

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          transientRetry: { maxRetries, initialDelayMs: 1, maxDelayMs: 5 }
        },
        autoClassifierModel: null
      });
      await engine.updateSettings({
        activeModelId: "prov-resp::demo",
        providers: [
          {
            id: "prov-resp",
            name: "Mock Responses",
            type: "openai-responses",
            baseUrl: `${server.baseUrl}/v1`,
            apiKey: "sk-resp-test",
            enabled: true
          }
        ],
        models: [
          {
            id: "prov-resp::demo",
            providerId: "prov-resp",
            provider: "openai-responses",
            model: "demo",
            label: "Demo Responses",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 400_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      });

      const session = await engine.createSession({ title: "Responses Incomplete Test" });
      const sent = await engine.sendMessage({ sessionId: session.id, content: "Write long text" });
      await waitForStatus(engine, session.id, ["idle", "error"], 10_000);
      const detail = await engine.getSessionDetail(session.id);
      return {
        status: detail.session.status,
        requestCount,
        runStatus: traceStore.runs.get(sent.runId)?.status,
        events: detail.events.map((e) => e.event as { type: string; [k: string]: unknown })
      };
    } finally {
      await server.close();
    }
  }

  it("keeps partial token.delta, omits message.completed, records error trace, and never retries on max_output_tokens", async () => {
    const sse = [
      buildSseEvent("response.created", {
        type: "response.created",
        response: { id: "resp_t", status: "in_progress", model: "demo" }
      }),
      buildSseEvent("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: "unfinished"
      }),
      buildSseEvent("response.incomplete", {
        type: "response.incomplete",
        response: {
          id: "resp_t",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          model: "demo",
          output: []
        }
      })
    ].join("");

    const result = await runResponsesScenario(sse, 2);

    expect(result.requestCount).toBe(1);
    expect(result.status).toBe("error");
    expect(result.runStatus).toBe("error");
    expect(result.events.some((e) => e.type === "message.completed")).toBe(false);

    const deltaText = result.events
      .filter((e) => e.type === "token.delta")
      .map((e) => String(e.delta ?? ""))
      .join("");
    expect(deltaText).toBe("unfinished");

    const errorEvent = result.events.find((e) => e.type === "error");
    expect(errorEvent).toBeDefined();
    expect(String(errorEvent?.message ?? "")).toContain("max_output_tokens");
  });

  it("handles textless response.incomplete without retrying and preserves normal completed/failed paths", async () => {
    // 1) 无文本的未完成（content_filter）
    const emptyIncompleteSse = [
      buildSseEvent("response.created", {
        type: "response.created",
        response: { id: "resp_empty_inc", status: "in_progress", model: "demo" }
      }),
      buildSseEvent("response.incomplete", {
        type: "response.incomplete",
        response: {
          id: "resp_empty_inc",
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
          model: "demo",
          output: []
        }
      })
    ].join("");

    const emptyRes = await runResponsesScenario(emptyIncompleteSse, 2);
    expect(emptyRes.requestCount).toBe(1);
    expect(emptyRes.status).toBe("error");
    expect(emptyRes.runStatus).toBe("error");
    expect(emptyRes.events.some((e) => e.type === "message.completed")).toBe(false);
    expect(String(emptyRes.events.find((e) => e.type === "error")?.message ?? "")).toContain(
      "content_filter"
    );

    // 2) 正常完成
    const completedSse = [
      buildSseEvent("response.created", {
        type: "response.created",
        response: { id: "resp_done", status: "in_progress", model: "demo" }
      }),
      buildSseEvent("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: "msg_done",
        output_index: 0,
        content_index: 0,
        delta: "complete answer"
      }),
      buildSseEvent("response.completed", {
        type: "response.completed",
        response: {
          id: "resp_done",
          status: "completed",
          model: "demo",
          output: [
            {
              id: "msg_done",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "complete answer", annotations: [] }]
            }
          ]
        }
      })
    ].join("");

    const okRes = await runResponsesScenario(completedSse, 0);
    expect(okRes.status).toBe("idle");
    expect(okRes.runStatus).toBe("completed");
    expect(okRes.events.find((e) => e.type === "message.completed")?.content).toBe("complete answer");

    // 3) 非流式 status=incomplete 与 status=failed 均返回不可重试/结构化异常
    const nonStreamIncomplete = extractOpenAIResponsesFailureError({
      id: "resp_sync_inc",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" }
    });
    expect(nonStreamIncomplete).not.toBeNull();
    expect(nonStreamIncomplete?.incompleteReason).toBe("max_output_tokens");
    expect(nonStreamIncomplete?.code).toBe("max_output_tokens");
    expect(nonStreamIncomplete?.responseId).toBe("resp_sync_inc");
    expect(isRetryableTransientModelError(nonStreamIncomplete)).toBe(false);

    const nonStreamFailed = extractOpenAIResponsesFailureError({
      id: "resp_sync_fail",
      status: "failed",
      error: { code: "server_error", message: "boom" }
    });
    expect(nonStreamFailed).not.toBeNull();
    expect(nonStreamFailed?.code).toBe("server_error");
  });
});

// =========================================================================
// #868: 主模型关闭推理后自动回退到只支持 high 的备用模型
// =========================================================================
describe("Issue #868: 自动回退按目标备用模型能力重新解析推理档覆盖值", () => {
  it("re-resolves reasoningEffort='off' to 'high' (without temperature) on fallback model supporting only ['high'] without mutating session", async () => {
    const capturedRequests: Array<{
      model?: string;
      reasoning_effort?: unknown;
      temperature?: unknown;
    }> = [];

    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        reasoning_effort?: unknown;
        temperature?: unknown;
      };
      capturedRequests.push({
        model: body.model,
        reasoning_effort: body.reasoning_effort,
        temperature: body.temperature
      });

      if (body.model === "first") {
        return new Response(
          JSON.stringify({ error: { message: "primary model rejected", type: "invalid_request_error" } }),
          { status: 400, headers: { "content-type": "application/json" } }
        );
      }

      const sse = [
        `data: ${JSON.stringify({
          id: "cmpl_fb_1",
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model: body.model ?? "only-high",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "fallback answer" },
              finish_reason: null
            }
          ]
        })}`,
        `data: ${JSON.stringify({
          id: "cmpl_fb_1",
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model: body.model ?? "only-high",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
        })}`,
        "data: [DONE]"
      ].join("\n\n");
      return new Response(`${sse}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" }
      });
    });

    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl, transientRetry: { maxRetries: 0 } },
      autoClassifierModel: null
    });

    const onlyHighBase = makeOpenAiModel({
      id: "only-high",
      model: "only-high",
      label: "Only High",
      supportsReasoning: true,
      supportedReasoningEfforts: ["high"],
      reasoningEffort: "high",
      temperature: 0.2
    });

    await engine.updateSettings({
      activeModelId: "first",
      providers: [
        {
          id: "prov-oai",
          name: "Custom OpenAI",
          type: "openai",
          baseUrl: "https://mock.invalid/v1",
          apiKey: "sk-test",
          enabled: true
        }
      ],
      models: [
        makeOpenAiModel({
          id: "first",
          model: "first",
          label: "First",
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "high"],
          reasoningEffort: "high",
          temperature: 0.2,
          fallbackModels: ["only-high"]
        }),
        onlyHighBase
      ]
    });

    const session = await engine.createSession({ title: "Fallback Reasoning Test" });
    await engine.sendMessage({
      sessionId: session.id,
      content: "hello fallback",
      reasoningEffort: "off"
    });
    await waitForStatus(engine, session.id, ["idle", "error"], 10_000);

    const detail = await engine.getSessionDetail(session.id);
    expect(detail.session.status).toBe("idle");
    // 不改写主会话的 reasoningEffort 设置
    expect(detail.session.reasoningEffort).toBe("off");

    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]).toEqual({
      model: "first",
      reasoning_effort: undefined,
      temperature: 0.2
    });
    expect(capturedRequests[1]).toEqual({
      model: "only-high",
      reasoning_effort: "high",
      temperature: undefined
    });

    // 与 UI 回显口径及直接工厂解析同步为 high
    expect(resolveModelDisplayedReasoningEffort(onlyHighBase, "off")).toBe("high");
    expect(resolveEffectiveReasoningEffort({ ...onlyHighBase, reasoningEffort: "off" })).toBe("high");
    expect(resolveReportedReasoningEffort({ ...onlyHighBase, reasoningEffort: "off" })).toBe("high");
  });

  it("keeps respecting reasoningEffort='off' when fallback model explicitly supports 'off'", async () => {
    const capturedRequests: Array<{
      model?: string;
      reasoning_effort?: unknown;
      temperature?: unknown;
    }> = [];

    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        reasoning_effort?: unknown;
        temperature?: unknown;
      };
      capturedRequests.push({
        model: body.model,
        reasoning_effort: body.reasoning_effort,
        temperature: body.temperature
      });

      if (body.model === "first") {
        return new Response(JSON.stringify({ error: { message: "bad request" } }), {
          status: 400,
          headers: { "content-type": "application/json" }
        });
      }

      const sse = [
        `data: ${JSON.stringify({
          id: "cmpl_fb_off",
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model: body.model ?? "can-off",
          choices: [{ index: 0, delta: { role: "assistant", content: "fast fallback" }, finish_reason: "stop" }]
        })}`,
        "data: [DONE]"
      ].join("\n\n");
      return new Response(`${sse}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" }
      });
    });

    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl, transientRetry: { maxRetries: 0 } },
      autoClassifierModel: null
    });

    await engine.updateSettings({
      activeModelId: "first",
      providers: [
        {
          id: "prov-oai",
          name: "Custom OpenAI",
          type: "openai",
          baseUrl: "https://mock.invalid/v1",
          apiKey: "sk-test",
          enabled: true
        }
      ],
      models: [
        makeOpenAiModel({
          id: "first",
          model: "first",
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "high"],
          reasoningEffort: "high",
          temperature: 0.2,
          fallbackModels: ["can-off"]
        }),
        makeOpenAiModel({
          id: "can-off",
          model: "can-off",
          supportsReasoning: true,
          supportedReasoningEfforts: ["off", "high"],
          reasoningEffort: "high",
          temperature: 0.2
        })
      ]
    });

    const session = await engine.createSession({ title: "Fallback Supports Off" });
    await engine.sendMessage({
      sessionId: session.id,
      content: "keep fast mode",
      reasoningEffort: "off"
    });
    await waitForStatus(engine, session.id, ["idle", "error"], 10_000);

    const detail = await engine.getSessionDetail(session.id);
    expect(detail.session.status).toBe("idle");
    expect(detail.session.reasoningEffort).toBe("off");
    expect(capturedRequests[1]).toEqual({
      model: "can-off",
      reasoning_effort: undefined,
      temperature: 0.2
    });
  });
});

// =========================================================================
// #869: OpenAI 兼容模型发现识别 reasoning_effort 与显式推理档位
// =========================================================================
describe("Issue #869: OpenAI 兼容模型发现推理能力与档位解析", () => {
  it("recognizes reasoning_effort parameter and explicit efforts/default while distinguishing unknown vs unsupported", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "alias-r",
              supported_parameters: ["reasoning_effort"],
              supported_reasoning_efforts: ["low", "high"],
              default_reasoning_effort: "high"
            },
            {
              id: "efforts-only",
              supported_reasoning_efforts: ["low", "medium", "high"],
              default_reasoning_effort: "medium"
            },
            {
              id: "plain-params-only",
              supported_parameters: ["temperature", "top_p", "tools"]
            },
            {
              id: "off-effort-only",
              supported_parameters: ["temperature"],
              supported_reasoning_efforts: ["off"]
            },
            {
              id: "id-only-model"
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );

    const discovered = await fetchProviderModels(
      { type: "openai", baseUrl: "https://mock.invalid/v1", apiKey: "test" },
      { fetchImpl }
    );

    const aliasR = discovered.find((m) => m.model === "alias-r");
    expect(aliasR).toMatchObject({
      model: "alias-r",
      label: "alias-r",
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "high"
    });

    const effortsOnly = discovered.find((m) => m.model === "efforts-only");
    expect(effortsOnly).toMatchObject({
      model: "efforts-only",
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium"
    });

    const plainParamsOnly = discovered.find((m) => m.model === "plain-params-only");
    expect(plainParamsOnly?.supportsReasoning).toBe(false);
    expect(plainParamsOnly?.supportedReasoningEfforts).toBeUndefined();
    expect(plainParamsOnly?.defaultReasoningEffort).toBeUndefined();

    const offEffortOnly = discovered.find((m) => m.model === "off-effort-only");
    expect(offEffortOnly?.supportsReasoning).toBe(false);
    expect(offEffortOnly?.supportedReasoningEfforts).toBeUndefined();

    // 只给模型 ID 时保持未知（undefined），便于目录补全
    const idOnly = discovered.find((m) => m.model === "id-only-model");
    expect(idOnly).toBeDefined();
    expect("supportsReasoning" in (idOnly ?? {})).toBe(false);

    // 验证目录补全保留上游明确支持/明确不支持，同时为未知能力补全目录数据
    const catalog: ModelCatalogEntry[] = [
      {
        id: "acme/plain-params-only",
        vendor: "acme",
        vendorName: "Acme",
        modelKey: "plain-params-only",
        name: "Plain Params Only",
        aliases: ["plain-params-only"],
        suggestedProviderTypes: ["openai"],
        supportsVision: false,
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportsImageGeneration: false,
        supportsVideoGeneration: false,
        contextWindowTokens: 128_000,
        maxOutputTokens: 8192,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "high",
        inputPricePerMtok: 1,
        outputPricePerMtok: 2,
        source: "builtin",
        updatedAt: "2026-01-01T00:00:00Z"
      },
      {
        id: "acme/id-only-model",
        vendor: "acme",
        vendorName: "Acme",
        modelKey: "id-only-model",
        name: "ID Only Model",
        aliases: ["id-only-model"],
        suggestedProviderTypes: ["openai"],
        supportsVision: false,
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportsImageGeneration: false,
        supportsVideoGeneration: false,
        contextWindowTokens: 128_000,
        maxOutputTokens: 8192,
        supportsReasoning: true,
        supportedReasoningEfforts: ["off", "high"],
        defaultReasoningEffort: "high",
        inputPricePerMtok: 1,
        outputPricePerMtok: 2,
        source: "builtin",
        updatedAt: "2026-01-01T00:00:00Z"
      }
    ];

    const enriched = enrichDiscoveredModels(discovered, catalog, "openai");
    expect(enriched.find((m) => m.model === "plain-params-only")).toMatchObject({
      supportsReasoning: false,
      supportedReasoningEfforts: undefined,
      defaultReasoningEffort: undefined
    });
    expect(enriched.find((m) => m.model === "id-only-model")).toMatchObject({
      supportsReasoning: true,
      supportedReasoningEfforts: ["off", "high"],
      defaultReasoningEffort: "high"
    });
    expect(enriched.find((m) => m.model === "alias-r")).toMatchObject({
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "high"
    });
  });
});
