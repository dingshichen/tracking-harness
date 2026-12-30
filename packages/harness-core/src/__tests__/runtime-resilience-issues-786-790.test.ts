import http from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createDeepAgent } from "deepagents";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ContextOverflowError } from "@langchain/core/errors";
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage
} from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { MemorySaver } from "@langchain/langgraph";
import type { HarnessEvent } from "@tracking-harness/protocol";
import {
  createAutoCompactionMiddleware,
  createResilientGatewayFetch,
  extractOpenAIResponsesFailureError,
  HarnessEngine,
  isContextOverflowError,
  parseRetryAfterMs,
  resolveEffectiveReasoningEffort
} from "../index.js";
import { createInMemoryDriver, waitForStatus } from "./helpers/harness-core-helpers.js";

/**
 * 可控上下文溢出模型桩：支持按请求消息条数/调用轮次抛出 ContextOverflowError，
 * 并可独立控制摘要请求成功、抛错或返回失败占位文案。
 *
 * @author ding.shichen
 */
class ControllableOverflowChatModel extends BaseChatModel {
  readonly mainCalls: BaseMessage[][] = [];
  readonly summaryCalls: BaseMessage[][] = [];
  private readonly maxAllowedMessages: number;
  private readonly summaryBehavior: "ok" | "throw" | "error-text";

  constructor(options: {
    maxAllowedMessages: number;
    summaryBehavior?: "ok" | "throw" | "error-text";
  }) {
    super({});
    this.maxAllowedMessages = options.maxAllowedMessages;
    this.summaryBehavior = options.summaryBehavior ?? "ok";
  }

  _llmType(): string {
    return "controllable-overflow-mock";
  }

  override bindTools() {
    return this;
  }

  override async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const firstText = String(messages[0]?.content ?? "");
    const isSummaryCall =
      firstText.includes("[Tracking Harness Context Overflow Recovery Compaction]") ||
      firstText.includes("Context Extraction Assistant");
    if (isSummaryCall) {
      this.summaryCalls.push(messages);
      if (this.summaryBehavior === "throw") {
        throw new Error("Summary model 503 unavailable");
      }
      if (this.summaryBehavior === "error-text") {
        const msg = new AIMessage("Error generating summary: upstream timeout");
        return { generations: [{ text: String(msg.content), message: msg }] };
      }
      const summary = new AIMessage("Condensed prior turns into compact context.");
      return { generations: [{ text: String(summary.content), message: summary }] };
    }

    this.mainCalls.push(messages);
    const nonSystemMessages = messages.filter(
      (m) => (typeof m.getType === "function" ? m.getType() : "") !== "system"
    );
    if (nonSystemMessages.length > this.maxAllowedMessages) {
      throw new ContextOverflowError("Upstream context_length_exceeded: prompt too long");
    }

    const reply = new AIMessage(`Recovered answer (${nonSystemMessages.length} msgs)`);
    return { generations: [{ text: String(reply.content), message: reply }] };
  }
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
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind local mock server");
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

describe("Issues #786 #787 #789 #790 runtime resilience regressions", () => {
  describe("#786 自动压缩中间件上下文溢出恢复与失败保护", () => {
    it("recovers from ContextOverflowError below estimated threshold, updates checkpoint, and emits context.compacted", async () => {
      const emitted: HarnessEvent[] = [];
      const model = new ControllableOverflowChatModel({ maxAllowedMessages: 3 });
      const checkpointer = new MemorySaver();
      const agent = createDeepAgent({
        model,
        checkpointer,
        middleware: [
          createAutoCompactionMiddleware({
            model,
            totalTokens: 1_000_000,
            autocompactThresholdRatio: 0.8,
            staticOverheadTokens: 100,
            emit: (ev) => emitted.push(ev)
          })
        ]
      });

      const threadConfig = { configurable: { thread_id: "overflow-recover-1" } };
      const initialHistory = [
        new HumanMessage({ id: "h1", content: "First turn question about module A." }),
        new AIMessage({ id: "a1", content: "First turn answer detailing module A." }),
        new HumanMessage({ id: "h2", content: "Second turn follow-up about module B." }),
        new AIMessage({ id: "a2", content: "Second turn answer detailing module B." }),
        new HumanMessage({ id: "h3", content: "Third turn final question." })
      ];

      const result = await agent.invoke({ messages: initialHistory }, threadConfig);

      // 首次主调用溢出 -> 生成摘要 -> 重试成功（主调用 2 次，摘要调用 1 次）
      expect(model.mainCalls.length).toBe(2);
      expect(model.summaryCalls.length).toBe(1);
      expect(emitted.filter((e) => e.type === "context.compacted")).toHaveLength(1);
      const compactedEvent = emitted.find((e) => e.type === "context.compacted");
      expect(compactedEvent).toMatchObject({
        type: "context.compacted",
        trigger: "auto"
      });

      const finalMessages = (result.messages ?? []) as BaseMessage[];
      expect(
        finalMessages.some((m) => m.additional_kwargs?.lc_source === "summarization")
      ).toBe(true);
      expect(String(finalMessages[finalMessages.length - 1]?.content ?? "")).toContain(
        "Recovered answer"
      );

      // 检查点已原子保存压缩后的历史，后续续聊正常
      const snapshot = await agent.graph.getState(threadConfig);
      const persisted = (snapshot.values as { messages?: BaseMessage[] }).messages ?? [];
      expect(persisted.some((m) => m.additional_kwargs?.lc_source === "summarization")).toBe(true);
    });

    it("falls back to bounded second-round full compaction and stops after bound without looping", async () => {
      const emitted: HarnessEvent[] = [];
      // 仅允许 1 条消息进入模型：第 1 轮保留尾部后仍有 2 条（摘要+最新消息）会再次溢出，第 2 轮全量归约为 1 条后成功
      const model2Round = new ControllableOverflowChatModel({ maxAllowedMessages: 1 });
      const agent2Round = createDeepAgent({
        model: model2Round,
        checkpointer: new MemorySaver(),
        middleware: [
          createAutoCompactionMiddleware({
            model: model2Round,
            totalTokens: 1_000_000,
            autocompactThresholdRatio: 0.8,
            staticOverheadTokens: 100,
            emit: (ev) => emitted.push(ev)
          })
        ]
      });

      await agent2Round.invoke(
        {
          messages: [
            new HumanMessage({ id: "b1", content: "Turn 1" }),
            new AIMessage({ id: "b2", content: "Answer 1" }),
            new HumanMessage({ id: "b3", content: "Turn 2" })
          ]
        },
        { configurable: { thread_id: "overflow-2round" } }
      );
      expect(model2Round.mainCalls.length).toBe(3);
      expect(model2Round.summaryCalls.length).toBe(2);
      expect(emitted.filter((e) => e.type === "context.compacted")).toHaveLength(1);

      // 即使全量压缩后仍然溢出：必须有界停止（主调用最多 3 次、摘要最多 2 次），绝不死循环且不发 context.compacted
      const emittedFailed: HarnessEvent[] = [];
      const alwaysOverflowModel = new ControllableOverflowChatModel({ maxAllowedMessages: 0 });
      const agentAlwaysFail = createDeepAgent({
        model: alwaysOverflowModel,
        checkpointer: new MemorySaver(),
        middleware: [
          createAutoCompactionMiddleware({
            model: alwaysOverflowModel,
            totalTokens: 1_000_000,
            autocompactThresholdRatio: 0.8,
            staticOverheadTokens: 100,
            emit: (ev) => emittedFailed.push(ev)
          })
        ]
      });
      await expect(
        agentAlwaysFail.invoke(
          {
            messages: [
              new HumanMessage({ id: "c1", content: "Turn 1" }),
              new AIMessage({ id: "c2", content: "Answer 1" }),
              new HumanMessage({ id: "c3", content: "Turn 2" })
            ]
          },
          { configurable: { thread_id: "overflow-bounded-fail" } }
        )
      ).rejects.toThrow(/context_length_exceeded/i);
      expect(alwaysOverflowModel.mainCalls.length).toBe(3);
      expect(alwaysOverflowModel.summaryCalls.length).toBe(2);
      expect(emittedFailed).toEqual([]);
    });

    it("preserves prior checkpoint when summary generation fails during overflow recovery", async () => {
      const emitted: HarnessEvent[] = [];
      const checkpointer = new MemorySaver();
      const threadConfig = { configurable: { thread_id: "overflow-summary-fail" } };

      // 先正常完成两轮建立有效检查点
      const healthyModel = new ControllableOverflowChatModel({ maxAllowedMessages: 10 });
      const healthyAgent = createDeepAgent({
        model: healthyModel,
        checkpointer,
        middleware: [
          createAutoCompactionMiddleware({
            model: healthyModel,
            totalTokens: 1_000_000,
            autocompactThresholdRatio: 0.8,
            staticOverheadTokens: 100,
            emit: (ev) => emitted.push(ev)
          })
        ]
      });
      await healthyAgent.invoke(
        { messages: [new HumanMessage({ id: "ok1", content: "Establish checkpoint turn 1" })] },
        threadConfig
      );
      const beforeSnapshot = await healthyAgent.graph.getState(threadConfig);
      const beforeMessages = (beforeSnapshot.values as { messages?: BaseMessage[] }).messages ?? [];
      expect(beforeMessages.length).toBe(2);

      // 下一轮遇到溢出，同时摘要模型报错（或返回失败占位文案）
      for (const summaryBehavior of ["throw", "error-text"] as const) {
        const brokenModel = new ControllableOverflowChatModel({
          maxAllowedMessages: 2,
          summaryBehavior
        });
        const brokenAgent = createDeepAgent({
          model: brokenModel,
          checkpointer,
          middleware: [
            createAutoCompactionMiddleware({
              model: brokenModel,
              totalTokens: 1_000_000,
              autocompactThresholdRatio: 0.8,
              staticOverheadTokens: 100,
              emit: (ev) => emitted.push(ev)
            })
          ]
        });

        await expect(
          brokenAgent.invoke(
            { messages: [new HumanMessage({ id: `bad-${summaryBehavior}`, content: "Trigger overflow" })] },
            threadConfig
          )
        ).rejects.toThrow(/context_length_exceeded/i);
        expect(emitted).toEqual([]);
      }

      // 旧检查点未被破坏，换回正常容量模型仍能基于旧历史续聊
      const afterSnapshot = await healthyAgent.graph.getState(threadConfig);
      const persisted = (afterSnapshot.values as { messages?: BaseMessage[] }).messages ?? [];
      expect(persisted.some((m) => String(m.content).includes("Establish checkpoint turn 1"))).toBe(
        true
      );
      expect(
        persisted.some((m) => String(m.content).includes("Error generating summary"))
      ).toBe(false);
    });

    it("does not attempt summarization for non-compactable histories (single message, summary-only, or indivisible tool pair)", async () => {
      expect(isContextOverflowError(new ContextOverflowError("too long"))).toBe(true);
      expect(isContextOverflowError(new Error("429 rate limit exceeded"))).toBe(false);

      const cases: Array<{ name: string; messages: BaseMessage[] }> = [
        {
          name: "single oversized user message",
          messages: [new HumanMessage({ id: "single", content: "One massive message" })]
        },
        {
          name: "only prior summary messages",
          messages: [
            new HumanMessage({
              id: "sum1",
              content: "Here is a summary of the conversation to date:\n\nPrior summary.",
              additional_kwargs: { lc_source: "summarization" }
            }),
            new HumanMessage({
              id: "sum2",
              content: "Here is a summary of the conversation to date:\n\nPrior summary 2.",
              additional_kwargs: { lc_source: "summarization" }
            })
          ]
        },
        {
          name: "indivisible tool call pair only",
          messages: [
            new AIMessage({
              id: "ai_tc",
              content: "",
              tool_calls: [{ id: "tc_1", name: "read_file", args: { file_path: "/a.txt" } }]
            }),
            new ToolMessage({
              id: "tool_1",
              tool_call_id: "tc_1",
              name: "read_file",
              content: "huge file output"
            })
          ]
        }
      ];

      for (const testCase of cases) {
        const emitted: HarnessEvent[] = [];
        const summarySpy = vi.fn(async () => new AIMessage("should never be called"));
        const middleware = createAutoCompactionMiddleware({
          model: { invoke: summarySpy } as never,
          totalTokens: 1_000_000,
          autocompactThresholdRatio: 0.8,
          staticOverheadTokens: 50,
          emit: (ev) => emitted.push(ev)
        });

        const wrap = middleware.wrapModelCall!;
        await expect(
          wrap(
            { messages: testCase.messages } as never,
            async () => {
              throw new ContextOverflowError(`overflow: ${testCase.name}`);
            }
          )
        ).rejects.toThrow(/overflow/);
        expect(summarySpy).not.toHaveBeenCalled();
        expect(emitted).toEqual([]);
      }
    });
  });

  describe("#787 OpenAI Responses response.failed 终态错误传播", () => {
    function buildSseEvent(event: string, data: Record<string, unknown>): string {
      return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    }

    async function runResponsesScenario(
      sseBody: string,
      maxRetries = 0
    ): Promise<{
      status: string;
      events: Array<{ type: string; [k: string]: unknown }>;
    }> {
      const server = await startLocalHttpServer((_req, _body, res) => {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache"
        });
        res.end(sseBody);
      });

      try {
        const driver = createInMemoryDriver();
        const engine = new HarnessEngine({
          driver,
          modelFactoryOptions: {
            transientRetry: { maxRetries }
          }
        });
        await engine.updateSettings({
          activeModelId: "prov-resp::gpt-5",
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
              id: "prov-resp::gpt-5",
              providerId: "prov-resp",
              provider: "openai-responses",
              model: "gpt-5",
              label: "GPT-5 Responses",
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

        const session = await engine.createSession({ title: "Responses Failure Test" });
        await engine.sendMessage({
          sessionId: session.id,
          content: "Say hello"
        });
        await waitForStatus(engine, session.id, ["idle", "error"], 10_000);
        const detail = await engine.getSessionDetail(session.id);
        return {
          status: detail.session.status,
          events: detail.events.map((e) => e.event as { type: string; [k: string]: unknown })
        };
      } finally {
        await server.close();
      }
    }

    it("propagates response.failed after partial text delta without emitting message.completed", async () => {
      const sse = [
        buildSseEvent("response.created", {
          type: "response.created",
          response: { id: "resp_partial_fail", status: "in_progress", model: "gpt-5" }
        }),
        buildSseEvent("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta: "unfinished"
        }),
        buildSseEvent("response.failed", {
          type: "response.failed",
          response: {
            id: "resp_partial_fail",
            status: "failed",
            model: "gpt-5",
            error: {
              code: "server_error",
              message: "Upstream server error during generation"
            }
          }
        })
      ].join("");

      const { status, events } = await runResponsesScenario(sse);

      expect(status).toBe("error");
      // 已显示的片段仍作为 token.delta 保留为未完成状态，绝不得写成 message.completed
      const deltaText = events
        .filter((e) => e.type === "token.delta")
        .map((e) => String(e.delta ?? ""))
        .join("");
      expect(deltaText).toContain("unfinished");
      expect(events.some((e) => e.type === "message.completed")).toBe(false);

      const errorEvent = events.find((e) => e.type === "error");
      expect(errorEvent).toBeDefined();
      expect(String(errorEvent?.message ?? "")).toContain("server_error");
      expect(String(errorEvent?.message ?? "")).toContain("Upstream server error during generation");
    });

    it("propagates response.failed before any text delta without emitting message.completed", async () => {
      const sse = [
        buildSseEvent("response.created", {
          type: "response.created",
          response: { id: "resp_early_fail", status: "in_progress", model: "gpt-5" }
        }),
        buildSseEvent("response.failed", {
          type: "response.failed",
          response: {
            id: "resp_early_fail",
            status: "failed",
            model: "gpt-5",
            error: {
              code: "rate_limit_exceeded",
              message: "Quota exhausted upstream"
            }
          }
        })
      ].join("");

      const { status, events } = await runResponsesScenario(sse);

      expect(status).toBe("error");
      expect(events.some((e) => e.type === "message.completed")).toBe(false);
      const errorEvent = events.find((e) => e.type === "error");
      expect(errorEvent).toBeDefined();
      expect(String(errorEvent?.message ?? "")).toContain("rate_limit_exceeded");
    });

    it("emits message.completed and transitions to idle on normal response.completed stream", async () => {
      const sse = [
        buildSseEvent("response.created", {
          type: "response.created",
          response: { id: "resp_ok", status: "in_progress", model: "gpt-5" }
        }),
        buildSseEvent("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: "msg_ok",
          output_index: 0,
          content_index: 0,
          delta: "finished answer"
        }),
        buildSseEvent("response.completed", {
          type: "response.completed",
          response: {
            id: "resp_ok",
            status: "completed",
            model: "gpt-5",
            output: [
              {
                id: "msg_ok",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "finished answer", annotations: [] }]
              }
            ],
            usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }
          }
        })
      ].join("");

      const { status, events } = await runResponsesScenario(sse);

      expect(status).toBe("idle");
      expect(events.some((e) => e.type === "error")).toBe(false);
      const completed = events.find((e) => e.type === "message.completed");
      expect(completed).toBeDefined();
      expect(String(completed?.content ?? "")).toContain("finished answer");
    });

    it("detects top-level SSE error event and non-stream status=failed payloads", () => {
      const sseErr = extractOpenAIResponsesFailureError({
        type: "error",
        code: "server_error",
        message: "Internal failure"
      });
      expect(sseErr).not.toBeNull();
      expect(sseErr?.code).toBe("server_error");
      expect(sseErr?.message).toContain("Internal failure");

      const nonStreamErr = extractOpenAIResponsesFailureError({
        id: "resp_sync_fail",
        status: "failed",
        error: { code: "model_error", message: "Backend failed" }
      });
      expect(nonStreamErr).not.toBeNull();
      expect(nonStreamErr?.code).toBe("model_error");
      expect(nonStreamErr?.responseId).toBe("resp_sync_fail");
    });
  });

  describe("#789 中控网关 Retry-After 完整解析与等待预算判定", () => {
    it("aborts retry immediately without sleeping when numeric Retry-After exceeds maxTotalWaitMs", async () => {
      const slept: number[] = [];
      const baseFetch = vi.fn(
        async () =>
          new Response("Service Unavailable", {
            status: 503,
            headers: { "Retry-After": "120" }
          })
      ) as unknown as typeof fetch;

      const resilient = createResilientGatewayFetch(baseFetch, {
        maxRetries: 1,
        maxDelayMs: 4_000,
        maxTotalWaitMs: 20_000,
        jitterRatio: 0,
        sleepImpl: async (ms) => {
          slept.push(ms);
        }
      });

      const res = await resilient("http://control-plane:17721/llm/openai/m1/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5", input: "hi" })
      });

      expect(res.status).toBe(503);
      expect(baseFetch).toHaveBeenCalledTimes(1);
      expect(slept).toEqual([]);
    });

    it("waits the full Retry-After duration when within maxTotalWaitMs even if larger than maxDelayMs", async () => {
      const slept: number[] = [];
      let calls = 0;
      const baseFetch = vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("Service Unavailable", {
            status: 503,
            headers: { "Retry-After": "8" }
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch;

      const resilient = createResilientGatewayFetch(baseFetch, {
        maxRetries: 2,
        maxDelayMs: 4_000,
        maxTotalWaitMs: 20_000,
        jitterRatio: 0,
        sleepImpl: async (ms) => {
          slept.push(ms);
        }
      });

      const res = await resilient("http://control-plane:17721/llm/openai/m1/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5", input: "hi" })
      });

      expect(res.status).toBe(200);
      expect(baseFetch).toHaveBeenCalledTimes(2);
      expect(slept).toEqual([8_000]);
    });

    it("parses HTTP-date Retry-After against injected clock for both within-budget and over-budget responses", async () => {
      const fixedNow = Date.UTC(2026, 11, 30, 8, 0, 0);
      const plus10s = new Date(fixedNow + 10_000).toUTCString();
      const plus60s = new Date(fixedNow + 60_000).toUTCString();
      const minus5s = new Date(fixedNow - 5_000).toUTCString();

      expect(parseRetryAfterMs("120", fixedNow)).toBe(120_000);
      expect(parseRetryAfterMs(plus10s, fixedNow)).toBe(10_000);
      expect(parseRetryAfterMs(plus60s, fixedNow)).toBe(60_000);
      expect(parseRetryAfterMs(minus5s, fixedNow)).toBe(0);

      // 未来 +10s 在 20s 预算内：精确等待 10_000ms 并重试成功
      const sleptInBudget: number[] = [];
      let calls1 = 0;
      const fetchInBudget = vi.fn(async () => {
        calls1 += 1;
        if (calls1 === 1) {
          return new Response("Unavailable", {
            status: 503,
            headers: { "Retry-After": plus10s }
          });
        }
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch;

      const resilient1 = createResilientGatewayFetch(fetchInBudget, {
        maxRetries: 2,
        maxDelayMs: 4_000,
        maxTotalWaitMs: 20_000,
        nowImpl: () => fixedNow,
        sleepImpl: async (ms) => {
          sleptInBudget.push(ms);
        }
      });
      const res1 = await resilient1("http://control-plane:17721/llm/openai/m1/responses", {
        method: "POST",
        body: "{}"
      });
      expect(res1.status).toBe(200);
      expect(fetchInBudget).toHaveBeenCalledTimes(2);
      expect(sleptInBudget).toEqual([10_000]);

      // 未来 +60s 超出 20s 预算：不等待、直接返回 503
      const sleptOverBudget: number[] = [];
      const fetchOverBudget = vi.fn(
        async () =>
          new Response("Unavailable", {
            status: 503,
            headers: { "Retry-After": plus60s }
          })
      ) as unknown as typeof fetch;

      const resilient2 = createResilientGatewayFetch(fetchOverBudget, {
        maxRetries: 2,
        maxDelayMs: 4_000,
        maxTotalWaitMs: 20_000,
        nowImpl: () => fixedNow,
        sleepImpl: async (ms) => {
          sleptOverBudget.push(ms);
        }
      });
      const res2 = await resilient2("http://control-plane:17721/llm/openai/m1/responses", {
        method: "POST",
        body: "{}"
      });
      expect(res2.status).toBe(503);
      expect(fetchOverBudget).toHaveBeenCalledTimes(1);
      expect(sleptOverBudget).toEqual([]);
    });

    it("keeps exponential backoff capped at maxDelayMs when Retry-After header is absent", async () => {
      const slept: number[] = [];
      let calls = 0;
      const baseFetch = vi.fn(async () => {
        calls += 1;
        if (calls <= 4) {
          return new Response("Unavailable", { status: 503 });
        }
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch;

      const resilient = createResilientGatewayFetch(baseFetch, {
        maxRetries: 5,
        initialDelayMs: 1_000,
        maxDelayMs: 4_000,
        maxTotalWaitMs: 20_000,
        jitterRatio: 0,
        sleepImpl: async (ms) => {
          slept.push(ms);
        }
      });

      const res = await resilient("http://control-plane:17721/llm/openai/m1/responses", {
        method: "POST",
        body: "{}"
      });
      expect(res.status).toBe(200);
      expect(slept).toEqual([1_000, 2_000, 4_000, 4_000]);
    });
  });

  describe("#790 切换会话模型时按新模型支持列表重置不兼容的关闭推理档", () => {
    it("clears unsupported reasoningEffort='off' when switching from gemini-2.5-flash to gemini-3-pro-preview and sends HIGH upstream", async () => {
      const capturedThinkingLevels: Array<string | undefined> = [];
      const server = await startLocalHttpServer((_req, body, res) => {
        const parsed = JSON.parse(body || "{}") as {
          generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
        };
        capturedThinkingLevels.push(parsed.generationConfig?.thinkingConfig?.thinkingLevel);
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        const payload = {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "Gemini 3 Pro reply" }] },
              finishReason: "STOP"
            }
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
        };
        res.end(`data: ${JSON.stringify(payload)}\n\n`);
      });

      try {
        const driver = createInMemoryDriver();
        const engine = new HarnessEngine({
          driver,
          modelFactoryOptions: { transientRetry: { maxRetries: 0 } }
        });
        await engine.updateSettings({
          activeModelId: "prov-gm::gemini-2.5-flash",
          providers: [
            {
              id: "prov-gm",
              name: "Google Gemini",
              type: "google-genai",
              baseUrl: server.baseUrl,
              apiKey: "gm-test-key",
              enabled: true
            }
          ],
          models: [
            {
              id: "prov-gm::gemini-2.5-flash",
              providerId: "prov-gm",
              provider: "google-genai",
              model: "gemini-2.5-flash",
              label: "Gemini 2.5 Flash",
              enabled: true,
              supportsReasoning: true,
              supportedReasoningEfforts: ["off", "low", "medium", "high"],
              reasoningEffort: "medium",
              contextWindowTokens: 1_048_576,
              maxOutputTokens: 65_536,
              temperature: 0.2,
              fallbackModels: []
            },
            {
              id: "prov-gm::gemini-3-pro-preview",
              providerId: "prov-gm",
              provider: "google-genai",
              model: "gemini-3-pro-preview",
              label: "Gemini 3 Pro Preview",
              enabled: true,
              supportsReasoning: true,
              supportedReasoningEfforts: ["low", "high"],
              reasoningEffort: "high",
              contextWindowTokens: 1_048_576,
              maxOutputTokens: 65_536,
              temperature: 0.2,
              fallbackModels: []
            }
          ]
        });

        // 1. 在模型 A（允许 off）创建会话并显式设为关闭推理
        const session = await engine.createSession({
          title: "Switch Model Session",
          modelId: "prov-gm::gemini-2.5-flash",
          reasoningEffort: "off"
        });
        expect(session.reasoningEffort).toBe("off");

        // 2. 切换至模型 B（仅支持 low/high，默认 high）：session.updateMode 必须清除不兼容的 off
        const updated = await engine.updateSessionMode({
          sessionId: session.id,
          modelId: "prov-gm::gemini-3-pro-preview"
        });
        expect(updated.modelId).toBe("prov-gm::gemini-3-pro-preview");
        expect(updated.reasoningEffort).toBeUndefined();

        // 3. 发起对话调用：模拟上游必须收到新模型默认档 thinkingLevel: HIGH（而非 LOW）
        await engine.sendMessage({
          sessionId: session.id,
          content: "Verify thinking level after model switch"
        });
        await waitForStatus(engine, session.id, "idle", 10_000);
        expect(capturedThinkingLevels).toEqual(["HIGH"]);

        // 4. 若在模型 A 选的是新模型支持的档位（low），切换后应保留该档位
        const sessKeep = await engine.createSession({
          title: "Switch Model Keep Low",
          modelId: "prov-gm::gemini-2.5-flash",
          reasoningEffort: "low"
        });
        const updatedKeep = await engine.updateSessionMode({
          sessionId: sessKeep.id,
          modelId: "prov-gm::gemini-3-pro-preview"
        });
        expect(updatedKeep.reasoningEffort).toBe("low");

        // 5. 即使底层直接对不支持关闭思考的 gemini-3-pro-preview 传入 off，也不得绕过支持列表返回 null
        expect(
          resolveEffectiveReasoningEffort({
            id: "prov-gm::gemini-3-pro-preview",
            providerId: "prov-gm",
            provider: "google-genai",
            model: "gemini-3-pro-preview",
            label: "Gemini 3 Pro Preview",
            enabled: true,
            supportsReasoning: true,
            supportedReasoningEfforts: ["low", "high"],
            reasoningEffort: "off",
            contextWindowTokens: 1_048_576,
            maxOutputTokens: 65_536,
            temperature: 0.2,
            fallbackModels: []
          })
        ).toBe("high");
      } finally {
        await server.close();
      }
    });
  });
});
