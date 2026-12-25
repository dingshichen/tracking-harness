import { describe, expect, it, vi } from "vitest";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, AIMessageChunk, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { MemorySaver } from "@langchain/langgraph";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type {
  EditFileResult,
  EnvironmentInfo,
  EnvironmentPreset,
  FileEntryInfo,
  HarnessEventEnvelope,
  HarnessSettings,
  IEnvMetadataDriver,
  IEventLogStore,
  IFileSystemDriver,
  IHarnessDriver,
  IKeyValueStore,
  IRoutineRepository,
  ISessionGroupRepository,
  ISessionRepository,
  ISettingsRepository,
  IShellDriver,
  ITraceRepository,
  MemoryFileSummary,
  RoutineDefinition,
  SessionGroup,
  SessionStatus,
  SessionSummary,
  SkillSummary,
  StoreEntryRecord,
  TraceRunSummary,
  TraceSpanPayload,
  TraceSpanSummary,
  WriteFileResult
} from "@tracking-harness/protocol";
import {
  createChatModel,
  extractRetryAfterMsFromError,
  extractTextContent,
  formatExploreFailureReason,
  formatPlanFailureReason,
  HarnessEngine,
  isRetryableTransientModelError,
  patchChatModelTransientRetry
} from "../index.js";

function createSseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    }
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" }
  });
}

function createSubagentTestDriver(): IHarnessDriver {
  let rootPath = "/workspace";
  const files = new Map<string, string>([
    ["/README.md", "# Tracking Harness\nTest repo\n"],
    ["/src/app.ts", "export const app = true;\n"],
    ["/src/ui.tsx", "export const ui = true;\n"]
  ]);
  const fs: IFileSystemDriver = {
    id: "mem-fs",
    getRootPath: () => rootPath,
    setRootPath: async (p) => {
      rootPath = p;
    },
    lsInfo: async (dirPath) => {
      const prefix = dirPath === "/" ? "/" : `${dirPath.replace(/\/+$/, "")}/`;
      return Array.from(files.keys())
        .filter((k) => k.startsWith(prefix))
        .map((p): FileEntryInfo => ({
          path: p,
          name: p.split("/").pop() ?? p,
          isDir: false,
          size: files.get(p)!.length
        }));
    },
    read: async (filePath) => files.get(filePath) ?? `Error: File not found: ${filePath}`,
    readRaw: async (filePath) => ({
      content: (files.get(filePath) ?? "").split("\n"),
      createdAt: "2026-12-06T00:00:00.000Z",
      modifiedAt: "2026-12-06T00:00:00.000Z"
    }),
    write: async (filePath, content): Promise<WriteFileResult> => {
      files.set(filePath, content);
      return { path: filePath };
    },
    edit: async (filePath): Promise<EditFileResult> => ({ path: filePath, occurrences: 0 }),
    globInfo: async () =>
      Array.from(files.keys()).map((p): FileEntryInfo => ({
        path: p,
        name: p.split("/").pop() ?? p,
        isDir: false,
        size: files.get(p)!.length
      })),
    grepRaw: async () => [],
    exists: async (filePath) => files.has(filePath),
    delete: async (filePath): Promise<WriteFileResult> => {
      files.delete(filePath);
      return { path: filePath };
    },
    tree: async () => []
  };

  const shell: IShellDriver = {
    id: "mem-shell",
    execute: async () => ({ output: "", exitCode: 0, truncated: false })
  };

  const kvMap = new Map<string, StoreEntryRecord>();
  const kvStore: IKeyValueStore = {
    get: async (ns, key) => kvMap.get(`${ns.join("/")}:${key}`) ?? null,
    put: async (ns, key, value) => {
      const now = new Date().toISOString();
      kvMap.set(`${ns.join("/")}:${key}`, {
        namespace: ns,
        key,
        value,
        createdAt: now,
        updatedAt: now
      });
    },
    delete: async (ns, key) => {
      kvMap.delete(`${ns.join("/")}:${key}`);
    },
    list: async () => Array.from(kvMap.values())
  };

  const sessionMap = new Map<string, SessionSummary>();
  const eventMap = new Map<string, HarnessEventEnvelope[]>();
  const eventSeqMap = new Map<string, number>();
  const listeners = new Map<string, Set<(e: HarnessEventEnvelope) => void>>();
  const runs = new Map<string, TraceRunSummary>();
  const spansByRun = new Map<string, TraceSpanSummary[]>();
  const payloadsBySpan = new Map<string, TraceSpanPayload>();

  const sessions: ISessionRepository = {
    create: async (s) => {
      sessionMap.set(s.id, s);
      return s;
    },
    get: async (id) => sessionMap.get(id) ?? null,
    list: async () => Array.from(sessionMap.values()),
    update: async (id, patch) => {
      const prev = sessionMap.get(id)!;
      const next: SessionSummary = {
        ...prev,
        ...patch,
        groupId: patch.groupId === null ? undefined : (patch.groupId ?? prev.groupId),
        projectId: patch.projectId === null ? undefined : (patch.projectId ?? prev.projectId),
        reasoningEffort:
          patch.reasoningEffort === null
            ? undefined
            : (patch.reasoningEffort ?? prev.reasoningEffort),
        worktree: patch.worktree === null ? undefined : (patch.worktree ?? prev.worktree)
      };
      sessionMap.set(id, next);
      return next;
    },
    delete: async (id) => sessionMap.delete(id),
    setStatus: async (id, status: SessionStatus) => sessions.update(id, { status })
  };

  const groupMap = new Map<string, SessionGroup>();
  const sessionGroups: ISessionGroupRepository = {
    list: async () => Array.from(groupMap.values()),
    get: async (id) => groupMap.get(id) ?? null,
    create: async (g) => {
      groupMap.set(g.id, g);
      return g;
    },
    rename: async (id, name) => sessionGroups.update(id, { name }),
    update: async (id, patch) => {
      const prev = groupMap.get(id)!;
      const next = { ...prev, ...patch };
      groupMap.set(id, next);
      return next;
    },
    delete: async (id) => groupMap.delete(id)
  };

  const events: IEventLogStore = {
    append: async (sessionId, runId, event) => {
      const list = eventMap.get(sessionId) ?? [];
      const seq = (eventSeqMap.get(sessionId) ?? 0) + 1;
      eventSeqMap.set(sessionId, seq);
      const env: HarnessEventEnvelope = {
        seq,
        sessionId,
        runId,
        timestamp: new Date().toISOString(),
        event
      };
      list.push(env);
      eventMap.set(sessionId, list);
      listeners.get(sessionId)?.forEach((fn) => fn(env));
      return env;
    },
    readAfter: async (sessionId, afterSeq = 0) =>
      (eventMap.get(sessionId) ?? []).filter((e) => e.seq > afterSeq),
    subscribe: (sessionId, fn) => {
      const set = listeners.get(sessionId) ?? new Set();
      set.add(fn);
      listeners.set(sessionId, set);
      return () => set.delete(fn);
    }
  };

  const routinesMap = new Map<string, RoutineDefinition>();
  const routines: IRoutineRepository = {
    list: async () => Array.from(routinesMap.values()),
    get: async (id) => routinesMap.get(id) ?? null,
    upsert: async (r) => {
      routinesMap.set(r.id, r);
      return r;
    },
    delete: async (id) => routinesMap.delete(id)
  };

  let savedSettings: HarnessSettings | null = null;
  const presets: EnvironmentPreset[] = [];
  const settings: ISettingsRepository = {
    get: async () => savedSettings,
    save: async (s) => {
      savedSettings = s;
      return s;
    },
    listPresets: async () => presets,
    savePreset: async (p) => {
      presets.push(p);
      return p;
    },
    deletePreset: async () => false
  };

  const traces: ITraceRepository = {
    upsertRun: async (run) => {
      runs.set(run.runId, run);
    },
    upsertSpan: async (span, payload) => {
      const list = spansByRun.get(span.runId) ?? [];
      const idx = list.findIndex((s) => s.spanId === span.spanId);
      const next: TraceSpanSummary = { ...span, hasFullPayload: Boolean(payload) };
      if (idx >= 0) list[idx] = next;
      else list.push(next);
      list.sort((a, b) => a.seq - b.seq);
      spansByRun.set(span.runId, list);
      if (payload) payloadsBySpan.set(span.spanId, payload);
    },
    listRunsBySession: async (sessionId) =>
      Array.from(runs.values()).filter((r) => r.sessionId === sessionId),
    getRunDetail: async (sessionId, runId) => {
      const run = runs.get(runId);
      if (!run || run.sessionId !== sessionId) return null;
      return { run, spans: spansByRun.get(runId) ?? [] };
    },
    getSpanPayload: async (_sessionId, spanId) => payloadsBySpan.get(spanId) ?? null,
    getStorageStats: async () => ({
      runCount: runs.size,
      spanCount: 0,
      fullSpanCount: payloadsBySpan.size,
      payloadBytes: 0,
      maxStorageBytes: 100 * 1024 * 1024
    }),
    prunePayloads: async () => ({ clearedSpans: 0, freedBytes: 0 })
  };

  const env: IEnvMetadataDriver = {
    getEnvironmentInfo: async (activeRoot): Promise<EnvironmentInfo> => ({
      hostLabel: "test-host",
      mode: "local",
      platform: "test",
      workspaceRoots: [activeRoot],
      activeRoot,
      vncAvailable: false
    }),
    listSkills: async (): Promise<SkillSummary[]> => [],
    listMemoryFiles: async (): Promise<MemoryFileSummary[]> => []
  };

  return {
    mode: "local",
    fs,
    shell,
    persistence: {
      checkpointer: new MemorySaver(),
      kvStore,
      sessions,
      sessionGroups,
      events,
      routines,
      settings,
      traces,
      close: async () => {}
    },
    env,
    close: async () => {}
  };
}

async function waitForSessionIdle(engine: HarnessEngine, sessionId: string): Promise<void> {
  for (let i = 0; i < 80; i += 1) {
    const detail = await engine.getSessionDetail(sessionId);
    if (detail.session.status === "idle" || detail.session.status === "error") {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for session idle");
}

describe("Issue #413: transient stream overload retry, subagent messaging & parallel trace attribution", () => {
  it("classifies transient overload/capacity errors vs non-retryable quota/auth/abort errors accurately", () => {
    expect(
      isRetryableTransientModelError(
        new Error("Our servers are currently overloaded. Please try again later.")
      )
    ).toBe(true);
    expect(isRetryableTransientModelError(Object.assign(new Error("Too many requests"), { status: 429 }))).toBe(true);
    expect(
      isRetryableTransientModelError(
        Object.assign(new Error("Rate limit"), { name: "RateLimitCapacityError" })
      )
    ).toBe(true);
    expect(
      isRetryableTransientModelError(
        Object.assign(new Error("Overloaded"), { error: { type: "overloaded_error" } })
      )
    ).toBe(true);
    expect(isRetryableTransientModelError(Object.assign(new Error("529"), { status: 529 }))).toBe(true);
    expect(isRetryableTransientModelError(Object.assign(new Error("503"), { status: 503 }))).toBe(true);

    // 严格排除不可重试异常
    expect(
      isRetryableTransientModelError(
        Object.assign(new Error("The operation was aborted"), { name: "AbortError" })
      )
    ).toBe(false);
    expect(
      isRetryableTransientModelError(
        Object.assign(new Error("429 You exceeded your current quota"), {
          status: 429,
          code: "insufficient_quota"
        })
      )
    ).toBe(false);
    expect(
      isRetryableTransientModelError(
        Object.assign(new Error("Rate limit stop"), { status: 429, rateLimitType: "stop" })
      )
    ).toBe(false);
    expect(
      isRetryableTransientModelError(Object.assign(new Error("组织配额超限"), { status: 402 }))
    ).toBe(false);
    expect(
      isRetryableTransientModelError(Object.assign(new Error("Invalid API key"), { status: 401 }))
    ).toBe(false);
    expect(
      isRetryableTransientModelError(
        Object.assign(new Error("maximum context length exceeded"), { status: 400 })
      )
    ).toBe(false);

    expect(
      extractRetryAfterMsFromError({
        headers: new Headers({ "retry-after": "2" })
      })
    ).toBe(2000);
    expect(extractRetryAfterMsFromError(new Error("Please try again in 1.5s"))).toBe(1500);
  });

  it("retries OpenAI HTTP 200 SSE pre-first-chunk overload error seamlessly even after bindTools/withConfig", async () => {
    const slept: number[] = [];
    let fetchCalls = 0;
    const mockFetch = vi.fn(async () => {
      fetchCalls += 1;
      if (fetchCalls <= 2) {
        return createSseResponse([
          'data: {"error":{"message":"Our servers are currently overloaded. Please try again later.","type":"server_error"}}\n\n'
        ]);
      }
      return createSseResponse([
        'data: {"id":"chatcmpl-ok","object":"chat.completion.chunk","created":1700000000,"model":"gpt-6.2-sol","choices":[{"index":0,"delta":{"role":"assistant","content":"Recovered "},"finish_reason":null}]}\n\n',
        'data: {"id":"chatcmpl-ok","object":"chat.completion.chunk","created":1700000000,"model":"gpt-6.2-sol","choices":[{"index":0,"delta":{"content":"cleanly!"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ]);
    }) as unknown as typeof fetch;

    const model = createChatModel(
      {
        id: "local::gpt-6.2-sol",
        provider: "openai",
        model: "gpt-6.2-sol",
        label: "GPT-6.2 Sol",
        enabled: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["high"],
        reasoningEffort: "high",
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 16_384,
        temperature: 0.2,
        fallbackModels: [],
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-local-test"
      },
      {
        fetchImpl: mockFetch,
        transientRetry: {
          maxRetries: 4,
          initialDelayMs: 100,
          maxDelayMs: 1000,
          maxTotalWaitMs: 5000,
          jitterRatio: 0,
          sleepImpl: async (ms) => {
            slept.push(ms);
          }
        }
      }
    );

    const dummyTool = tool(async () => "ok", {
      name: "noop_tool",
      description: "noop",
      schema: z.object({})
    });
    const bound = model.bindTools!([dummyTool]);
    const reply = await bound.invoke([new HumanMessage("hello")]);

    expect(fetchCalls).toBe(3);
    expect(slept).toEqual([100, 200]);
    expect(String(reply.content)).toBe("Recovered cleanly!");
  });

  it("retries OpenAI HTTP 200 SSE overload even after an empty role-only handshake chunk (sub2api pattern) without leaking failed preamble callbacks", async () => {
    const slept: number[] = [];
    const observedTokens: Array<{ token: string; id?: string }> = [];
    let fetchCalls = 0;
    const mockFetch = vi.fn(async () => {
      fetchCalls += 1;
      if (fetchCalls <= 2) {
        return createSseResponse([
          `data: {"id":"resp_fail_${fetchCalls}","object":"chat.completion.chunk","created":1796610639,"model":"gpt-6.1-terra","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}],"service_tier":"auto"}\n\n`,
          'data: {"error":{"message":"Our servers are currently overloaded. Please try again later.","type":"upstream_error"}}\n\n'
        ]);
      }
      return createSseResponse([
        'data: {"id":"resp_ok_3","object":"chat.completion.chunk","created":1796610640,"model":"gpt-6.1-terra","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}],"service_tier":"auto"}\n\n',
        'data: {"id":"resp_ok_3","object":"chat.completion.chunk","created":1796610640,"model":"gpt-6.1-terra","choices":[{"index":0,"delta":{"content":"Recovered "},"finish_reason":null}]}\n\n',
        'data: {"id":"resp_ok_3","object":"chat.completion.chunk","created":1796610640,"model":"gpt-6.1-terra","choices":[{"index":0,"delta":{"content":"after handshake!"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ]);
    }) as unknown as typeof fetch;

    const model = createChatModel(
      {
        id: "mdl_terra",
        provider: "openai",
        model: "gpt-6.1-terra",
        label: "GPT-6.1 Terra",
        enabled: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["high"],
        reasoningEffort: "high",
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 16_384,
        temperature: 0.2,
        fallbackModels: [],
        baseUrl: "http://control-plane:17721/llm/openai/mdl_terra",
        apiKey: "tok-test"
      },
      {
        fetchImpl: mockFetch,
        gatewayRetry: true,
        transientRetry: {
          maxRetries: 4,
          initialDelayMs: 50,
          maxDelayMs: 500,
          maxTotalWaitMs: 5000,
          jitterRatio: 0,
          sleepImpl: async (ms) => {
            slept.push(ms);
          }
        }
      }
    );

    const dummyTool = tool(async () => "ok", {
      name: "noop_tool",
      description: "noop",
      schema: z.object({})
    });
    const bound = model.bindTools!([dummyTool]);
    const reply = await bound.invoke([new HumanMessage("hello")], {
      callbacks: [
        {
          handleLLMNewToken(token, _idx, _runId, _parentRunId, _tags, fields) {
            const msgId = (fields?.chunk as { message?: { id?: string } } | undefined)?.message?.id;
            observedTokens.push({ token, id: msgId });
          }
        }
      ]
    });

    expect(fetchCalls).toBe(3);
    expect(slept).toEqual([50, 100]);
    expect(String(reply.content)).toBe("Recovered after handshake!");
    // 失败尝试的空握手首包不得泄露到下游回调
    expect(observedTokens.some((t) => t.id?.startsWith("resp_fail_"))).toBe(false);
    expect(observedTokens.map((t) => t.token).join("")).toBe("Recovered after handshake!");
  });

  it("retries _streamChatModelEvents after metadata-only preamble events and Anthropic message_start overload", async () => {
    const slept: number[] = [];
    let eventAttempts = 0;

    class PreambleEventMockModel extends BaseChatModel {
      _llmType(): string {
        return "preamble-event-mock";
      }
      async _generate() {
        return { generations: [] };
      }
      async *_streamResponseChunks(
        _messages: BaseMessage[],
        _options: this["ParsedCallOptions"]
      ) {
        eventAttempts += 1;
        // 模拟 Anthropic message_start（output_tokens = 0）后立即过载
        yield new ChatGenerationChunk({
          text: "",
          message: new AIMessageChunk({
            id: `msg_attempt_${eventAttempts}`,
            content: [],
            usage_metadata: {
              input_tokens: 120,
              output_tokens: 0,
              total_tokens: 120
            }
          })
        });
        if (eventAttempts === 1) {
          throw Object.assign(new Error("Overloaded"), {
            error: { type: "overloaded_error", message: "Overloaded" }
          });
        }
        yield new ChatGenerationChunk({
          text: "Anthropic recovered",
          message: new AIMessageChunk({
            id: `msg_attempt_${eventAttempts}`,
            content: "Anthropic recovered"
          })
        });
      }
      async *_streamChatModelEvents() {
        eventAttempts += 1;
        yield { event: "message-start" as const, id: `evt_${eventAttempts}` };
        yield {
          event: "provider" as const,
          provider: "openai",
          name: "stream_metadata",
          payload: { model: "gpt-6.1-terra" }
        };
        if (eventAttempts === 3) {
          throw Object.assign(
            new Error("Our servers are currently overloaded. Please try again later."),
            { type: "upstream_error" }
          );
        }
        yield {
          event: "content-block-start" as const,
          index: 0,
          content: { type: "text" as const, text: "" }
        };
        yield {
          event: "content-block-delta" as const,
          index: 0,
          delta: { type: "text-delta" as const, text: "Events recovered" }
        };
      }
    }

    const patched = patchChatModelTransientRetry(new PreambleEventMockModel({}), {
      maxRetries: 3,
      initialDelayMs: 60,
      maxDelayMs: 200,
      maxTotalWaitMs: 2000,
      jitterRatio: 0,
      sleepImpl: async (ms) => {
        slept.push(ms);
      }
    });

    const streamedChunks: ChatGenerationChunk[] = [];
    for await (const chunk of patched._streamResponseChunks([new HumanMessage("hi")], {})) {
      streamedChunks.push(chunk);
    }
    expect(eventAttempts).toBe(2);
    expect(streamedChunks.map((c) => c.message.id)).not.toContain("msg_attempt_1");
    expect(streamedChunks.map((c) => c.text).join("")).toBe("Anthropic recovered");

    const streamedEvents: Array<Record<string, unknown>> = [];
    const modelWithEvents = patched as unknown as {
      _streamChatModelEvents: (m: unknown, o: unknown) => AsyncGenerator<Record<string, unknown>>;
    };
    for await (const ev of modelWithEvents._streamChatModelEvents([new HumanMessage("hi")], {})) {
      streamedEvents.push(ev);
    }
    expect(eventAttempts).toBe(4);
    expect(streamedEvents.some((e) => e.id === "evt_3")).toBe(false);
    expect(streamedEvents.some((e) => e.id === "evt_4")).toBe(true);
    expect(slept).toEqual([60, 60]);
  });

  it("never retries after first SSE chunk is already emitted and respects Retry-After budget & AbortSignal", async () => {
    let midStreamCalls = 0;
    const midStreamFetch = vi.fn(async () => {
      midStreamCalls += 1;
      return createSseResponse([
        'data: {"id":"chatcmpl-part","object":"chat.completion.chunk","created":1700000000,"model":"gpt-6.2-sol","choices":[{"index":0,"delta":{"role":"assistant","content":"Partial "},"finish_reason":null}]}\n\n',
        'data: {"error":{"message":"Our servers are currently overloaded. Please try again later."}}\n\n'
      ]);
    }) as unknown as typeof fetch;

    const model = createChatModel(
      {
        id: "local::mid",
        provider: "openai",
        model: "gpt-6.2-sol",
        label: "GPT-6.2 Sol",
        enabled: true,
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: [],
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-local-test"
      },
      {
        fetchImpl: midStreamFetch,
        transientRetry: {
          maxRetries: 3,
          initialDelayMs: 50,
          sleepImpl: async () => {}
        }
      }
    );

    await expect(model.invoke([new HumanMessage("hello")])).rejects.toThrow(/overloaded/i);
    expect(midStreamCalls).toBe(1);

    // Retry-After 超出 maxTotalWaitMs 时立即放弃，不长时间阻塞
    let longWaitCalls = 0;
    const longWaitFetch = vi.fn(async () => {
      longWaitCalls += 1;
      return new Response(
        JSON.stringify({ error: { message: "Rate limit exceeded" } }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "120"
          }
        }
      );
    }) as unknown as typeof fetch;
    const longWaitModel = createChatModel(
      {
        id: "local::longwait",
        provider: "openai",
        model: "gpt-6.2-sol",
        label: "GPT-6.2 Sol",
        enabled: true,
        reasoningEffort: "off",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: [],
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-local-test"
      },
      {
        fetchImpl: longWaitFetch,
        transientRetry: {
          maxRetries: 3,
          maxTotalWaitMs: 5000,
          sleepImpl: async () => {}
        }
      }
    );
    await expect(longWaitModel.invoke([new HumanMessage("hello")])).rejects.toThrow(/rate limit/i);
    expect(longWaitCalls).toBe(1);
  });

  it("formats subagent overload failure clearly while preserving rate-limit precedence", () => {
    expect(
      formatPlanFailureReason(
        new Error("Our servers are currently overloaded. Please try again later.")
      )
    ).toBe("调研失败：模型服务当前过载或暂不可用，请稍后重试。");
    expect(
      formatExploreFailureReason(
        new Error("Our servers are currently overloaded. Please try again later.")
      )
    ).toBe("探索失败：模型服务当前过载或暂不可用，请稍后重试。");
    expect(
      formatPlanFailureReason(
        new Error("HTTP 429 rate limit exceeded. Please try again later.")
      )
    ).toBe("调研失败：模型配额或请求频率受限，请稍后重试。");
    expect(
      formatExploreFailureReason(
        new Error("HTTP 429 rate limit exceeded. Please try again later.")
      )
    ).toBe("探索失败：模型配额或请求频率受限，请稍后重试。");
  });

  it("recovers plan subagent from pre-first-chunk overload AND attributes parallel task + root read_file spans accurately", async () => {
    let subagentAttemptsForTask1 = 0;

    class ParallelSubagentOverloadMockModel extends BaseChatModel {
      _llmType(): string {
        return "parallel-subagent-mock";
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
        return {
          generations: aggregated ? [aggregated] : []
        };
      }

      async *_streamResponseChunks(
        messages: BaseMessage[],
        _options: this["ParsedCallOptions"],
        runManager?: CallbackManagerForLLMRun
      ): AsyncGenerator<ChatGenerationChunk> {
        const sysText = messages
          .filter((m) => m.getType?.() === "system")
          .map((m) => extractTextContent(m.content))
          .join("\n");
        const isPlanSubagent = sysText.includes("strictly read-only planning research subagent");
        const humanText = messages
          .filter((m) => m.getType?.() === "human")
          .map((m) => extractTextContent(m.content))
          .join("\n");
        const hasToolMsg = messages.some((m) => m.getType?.() === "tool");

        let msg: AIMessage;
        if (isPlanSubagent) {
          if (humanText.includes("TASK_ALPHA")) {
            if (!hasToolMsg) {
              subagentAttemptsForTask1 += 1;
              if (subagentAttemptsForTask1 === 1) {
                throw new Error("Our servers are currently overloaded. Please try again later.");
              }
              msg = new AIMessage({
                content: "",
                tool_calls: [
                  {
                    id: "call_sub_alpha_ls",
                    name: "ls",
                    args: { path: "/src" }
                  }
                ],
                usage_metadata: { input_tokens: 100, output_tokens: 15, total_tokens: 115 }
              });
            } else {
              msg = new AIMessage({
                content: "Alpha 调研完成：定位到 /src/app.ts。",
                usage_metadata: { input_tokens: 150, output_tokens: 25, total_tokens: 175 }
              });
            }
          } else {
            if (!hasToolMsg) {
              msg = new AIMessage({
                content: "",
                tool_calls: [
                  {
                    id: "call_sub_beta_glob",
                    name: "glob",
                    args: { pattern: "**/*.tsx", path: "/src" }
                  }
                ],
                usage_metadata: { input_tokens: 110, output_tokens: 15, total_tokens: 125 }
              });
            } else {
              msg = new AIMessage({
                content: "Beta 调研完成：定位到 /src/ui.tsx。",
                usage_metadata: { input_tokens: 160, output_tokens: 25, total_tokens: 185 }
              });
            }
          }
        } else if (!hasToolMsg) {
          // 主代理同一轮并行发起两个 plan 子任务 + 一个兄弟 read_file（精准复现 Issue #413 截图 2 场景）
          msg = new AIMessage({
            content: "",
            tool_calls: [
              {
                id: "call_root_task_alpha",
                name: "task",
                args: { subagent_type: "plan", description: "TASK_ALPHA 调研后端" }
              },
              {
                id: "call_root_task_beta",
                name: "task",
                args: { subagent_type: "plan", description: "TASK_BETA 调研前端" }
              },
              {
                id: "call_root_read_readme",
                name: "read_file",
                args: { file_path: "/README.md" }
              }
            ],
            usage_metadata: { input_tokens: 300, output_tokens: 60, total_tokens: 360 }
          });
        } else {
          msg = new AIMessage({
            content: "两个并行子任务与主代理读取均已完成。",
            usage_metadata: { input_tokens: 500, output_tokens: 30, total_tokens: 530 }
          });
        }

        const chunk = new AIMessageChunk({
          content: msg.content,
          tool_calls: msg.tool_calls,
          usage_metadata: msg.usage_metadata
        });
        const text = typeof msg.content === "string" ? msg.content : "";
        await runManager?.handleLLMNewToken(text || " ", undefined, undefined, undefined, undefined, {
          chunk
        });
        yield new ChatGenerationChunk({ text, message: chunk });
      }
    }

    const driver = createSubagentTestDriver();
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: () =>
          patchChatModelTransientRetry(new ParallelSubagentOverloadMockModel({}), {
            maxRetries: 3,
            initialDelayMs: 10,
            jitterRatio: 0,
            sleepImpl: async () => {}
          })
      }
    });

    await engine.updateSettings({
      activeModelId: "prov-mock::mock-plan",
      providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::mock-plan",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-plan",
          label: "Mock Plan",
          enabled: true,
          reasoningEffort: "medium",
          contextWindowTokens: 100_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const session = await engine.createSession({
      title: "Issue 413 Parallel Plan",
      permissionMode: "plan"
    });
    const sendRes = await engine.sendMessage({
      sessionId: session.id,
      content: "并行调研前后端"
    });
    await waitForSessionIdle(engine, session.id);

    // 1. TASK_ALPHA 首次遭遇过载后自动重试成功（共尝试 2 次）
    expect(subagentAttemptsForTask1).toBe(2);

    // 2. 验证事件流中两个子任务均成功，且各自子图工具精确归属到对应的 task toolCallId
    const allEvents = await driver.persistence.events.readAfter(session.id, 0);
    const taskAlphaDone = allEvents.find(
      (e) =>
        e.event.type === "tool.completed" && e.event.toolCallId === "call_root_task_alpha"
    );
    const taskBetaDone = allEvents.find(
      (e) =>
        e.event.type === "tool.completed" && e.event.toolCallId === "call_root_task_beta"
    );
    expect(taskAlphaDone?.event.type === "tool.completed" && taskAlphaDone.event.isError).toBe(
      false
    );
    expect(taskBetaDone?.event.type === "tool.completed" && taskBetaDone.event.isError).toBe(false);

    const subAlphaLs = allEvents.find(
      (e) => e.event.type === "tool.completed" && e.event.toolCallId === "call_sub_alpha_ls"
    );
    const subBetaGlob = allEvents.find(
      (e) => e.event.type === "tool.completed" && e.event.toolCallId === "call_sub_beta_glob"
    );
    expect(
      subAlphaLs?.event.type === "tool.completed" ? subAlphaLs.event.parentToolCallId : undefined
    ).toBe("call_root_task_alpha");
    expect(
      subBetaGlob?.event.type === "tool.completed" ? subBetaGlob.event.parentToolCallId : undefined
    ).toBe("call_root_task_beta");

    // 3. 验证执行分析 Trace 中两个并行 task 与兄弟 read_file 均为 root，且子代理 LLM span 正确挂载到各自的 task span
    const trace = await engine.getTraceRunDetail(session.id, sendRes.runId);
    const alphaTaskSpan = trace.spans.find(
      (s) => s.kind === "tool" && s.toolMeta?.toolCallId === "call_root_task_alpha"
    );
    const betaTaskSpan = trace.spans.find(
      (s) => s.kind === "tool" && s.toolMeta?.toolCallId === "call_root_task_beta"
    );
    const rootReadSpan = trace.spans.find(
      (s) => s.kind === "tool" && s.toolMeta?.toolCallId === "call_root_read_readme"
    );

    expect(alphaTaskSpan?.actor).toBe("root");
    expect(alphaTaskSpan?.parentSpanId).toBeUndefined();
    expect(alphaTaskSpan?.status).toBe("ok");

    expect(betaTaskSpan?.actor).toBe("root");
    expect(betaTaskSpan?.parentSpanId).toBeUndefined();
    expect(betaTaskSpan?.status).toBe("ok");

    expect(rootReadSpan?.actor).toBe("root");
    expect(rootReadSpan?.parentSpanId).toBeUndefined();

    const subagentLlmSpans = trace.spans.filter(
      (s) => s.kind === "llm" && s.actor === "subagent"
    );
    const alphaChildLlms = subagentLlmSpans.filter(
      (s) => s.parentSpanId === alphaTaskSpan?.spanId
    );
    const betaChildLlms = subagentLlmSpans.filter(
      (s) => s.parentSpanId === betaTaskSpan?.spanId
    );
    expect(alphaChildLlms.length).toBe(2);
    expect(betaChildLlms.length).toBe(2);
    expect(alphaChildLlms.some((s) => s.llmMeta?.toolCallNames.includes("ls"))).toBe(true);
    expect(betaChildLlms.some((s) => s.llmMeta?.toolCallNames.includes("glob"))).toBe(true);
    expect(alphaChildLlms.every((s) => (s.llmMeta?.systemPromptChars ?? 0) > 0)).toBe(true);
  });

  it("falls back to configured fallbackModels inside plan subagent when primary stays overloaded, and surfaces clear Chinese overload error when no fallback exists", async () => {
    // 1. 有 fallbackModels 时，子代理主模型持续过载可自动切换至回退模型完成调研
    let fallbackSubagentCalls = 0;

    class AlwaysOverloadedPlanSubagentModel extends BaseChatModel {
      private readonly role: "primary" | "fallback";

      constructor(role: "primary" | "fallback") {
        super({});
        this.role = role;
      }

      _llmType(): string {
        return `fallback-test-${this.role}`;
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
        messages: BaseMessage[],
        _options: this["ParsedCallOptions"],
        runManager?: CallbackManagerForLLMRun
      ): AsyncGenerator<ChatGenerationChunk> {
        const sysText = messages
          .filter((m) => m.getType?.() === "system")
          .map((m) => extractTextContent(m.content))
          .join("\n");
        const isPlanSubagent = sysText.includes("strictly read-only planning research subagent");
        const hasToolMsg = messages.some((m) => m.getType?.() === "tool");

        let msg: AIMessage;
        if (isPlanSubagent) {
          if (this.role === "primary") {
            throw new Error("Our servers are currently overloaded. Please try again later.");
          }
          fallbackSubagentCalls += 1;
          msg = new AIMessage({
            content: "已通过回退模型完成只读方案调研。",
            usage_metadata: { input_tokens: 90, output_tokens: 20, total_tokens: 110 }
          });
        } else if (!hasToolMsg) {
          msg = new AIMessage({
            content: "",
            tool_calls: [
              {
                id: "call_task_with_fallback",
                name: "task",
                args: { subagent_type: "plan", description: "调研核心模块" }
              }
            ],
            usage_metadata: { input_tokens: 120, output_tokens: 25, total_tokens: 145 }
          });
        } else {
          msg = new AIMessage({
            content: "调研完成。",
            usage_metadata: { input_tokens: 180, output_tokens: 15, total_tokens: 195 }
          });
        }

        const chunk = new AIMessageChunk({
          content: msg.content,
          tool_calls: msg.tool_calls,
          usage_metadata: msg.usage_metadata
        });
        const text = typeof msg.content === "string" ? msg.content : "";
        await runManager?.handleLLMNewToken(text || " ", undefined, undefined, undefined, undefined, {
          chunk
        });
        yield new ChatGenerationChunk({ text, message: chunk });
      }
    }

    const driver1 = createSubagentTestDriver();
    const engine1 = new HarnessEngine({
      driver: driver1,
      modelFactoryOptions: {
        mockModelFactory: (cfg) =>
          patchChatModelTransientRetry(
            new AlwaysOverloadedPlanSubagentModel(cfg.model === "mock-fallback" ? "fallback" : "primary"),
            {
              maxRetries: 1,
              initialDelayMs: 5,
              jitterRatio: 0,
              sleepImpl: async () => {}
            }
          )
      }
    });

    await engine1.updateSettings({
      activeModelId: "prov-mock::mock-primary",
      providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::mock-primary",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-primary",
          label: "Mock Primary",
          enabled: true,
          reasoningEffort: "medium",
          contextWindowTokens: 100_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: ["prov-mock::mock-fallback"]
        },
        {
          id: "prov-mock::mock-fallback",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-fallback",
          label: "Mock Fallback",
          enabled: true,
          reasoningEffort: "medium",
          contextWindowTokens: 100_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const sess1 = await engine1.createSession({ title: "Fallback Plan", permissionMode: "plan" });
    await engine1.sendMessage({ sessionId: sess1.id, content: "调研架构" });
    await waitForSessionIdle(engine1, sess1.id);

    expect(fallbackSubagentCalls).toBe(1);
    const events1 = await driver1.persistence.events.readAfter(sess1.id, 0);
    const fallbackTaskDone = events1.find(
      (e) =>
        e.event.type === "tool.completed" && e.event.toolCallId === "call_task_with_fallback"
    );
    expect(
      fallbackTaskDone?.event.type === "tool.completed" ? fallbackTaskDone.event.isError : true
    ).toBe(false);
    expect(
      fallbackTaskDone?.event.type === "tool.completed" ? fallbackTaskDone.event.result : ""
    ).toContain("已通过回退模型完成只读方案调研");

    // 2. 无回退模型且重试耗尽时，返回准确中文过载提示而非误导性的「请缩小调研范围」
    const driver2 = createSubagentTestDriver();
    const engine2 = new HarnessEngine({
      driver: driver2,
      modelFactoryOptions: {
        mockModelFactory: () =>
          patchChatModelTransientRetry(new AlwaysOverloadedPlanSubagentModel("primary"), {
            maxRetries: 1,
            initialDelayMs: 5,
            jitterRatio: 0,
            sleepImpl: async () => {}
          })
      }
    });
    await engine2.updateSettings({
      activeModelId: "prov-mock::mock-primary",
      providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::mock-primary",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-primary",
          label: "Mock Primary",
          enabled: true,
          reasoningEffort: "medium",
          contextWindowTokens: 100_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });
    const sess2 = await engine2.createSession({ title: "Exhausted Plan", permissionMode: "plan" });
    await engine2.sendMessage({ sessionId: sess2.id, content: "调研架构" });
    await waitForSessionIdle(engine2, sess2.id);

    const events2 = await driver2.persistence.events.readAfter(sess2.id, 0);
    const exhaustedTaskDone = events2.find(
      (e) =>
        e.event.type === "tool.completed" && e.event.toolCallId === "call_task_with_fallback"
    );
    expect(
      exhaustedTaskDone?.event.type === "tool.completed" ? exhaustedTaskDone.event.isError : false
    ).toBe(true);
    expect(
      exhaustedTaskDone?.event.type === "tool.completed" ? exhaustedTaskDone.event.result : ""
    ).toBe("调研失败：模型服务当前过载或暂不可用，请稍后重试。");
  });
});
