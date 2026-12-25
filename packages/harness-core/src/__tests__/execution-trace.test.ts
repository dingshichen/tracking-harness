import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { MemorySaver } from "@langchain/langgraph";
import type {
  EnvironmentInfo,
  EnvironmentPreset,
  FileEntryInfo,
  HarnessEvent,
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
  RoutineDefinition,
  SessionGroup,
  SessionStatus,
  SessionSummary,
  StoreEntryRecord,
  TraceRunSummary,
  TraceSpanPayload,
  TraceSpanSummary
} from "@tracking-harness/protocol";
import {
  HarnessEngine,
  HarnessTraceLogger,
  redactSensitiveText,
  sanitizeTraceText
} from "../index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

class TwoStepToolMockChatModel extends BaseChatModel {
  private callCount = 0;

  _llmType(): string {
    return "two-step-mock";
  }

  bindTools(): this {
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.callCount += 1;
    let lastHumanIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.getType?.() === "human") {
        lastHumanIdx = i;
        break;
      }
    }
    const hasToolReplyInTurn = messages
      .slice(lastHumanIdx + 1)
      .some((m) => m.getType?.() === "tool");
    if (!hasToolReplyInTurn) {
      return {
        generations: [
          {
            text: "",
            message: new AIMessage({
              content: "",
              tool_calls: [
                {
                  id: `call_step_${this.callCount}`,
                  name: "read_file",
                  args: { file_path: "/README.md" }
                }
              ],
              usage_metadata: {
                input_tokens: 120,
                output_tokens: 20,
                total_tokens: 140
              }
            })
          }
        ]
      };
    }
    return {
      generations: [
        {
          text: "Done reading README.",
          message: new AIMessage({
            content: "Done reading README.",
            usage_metadata: {
              input_tokens: 210,
              output_tokens: 35,
              total_tokens: 245
            }
          })
        }
      ]
    };
  }

  async *_streamResponseChunks(
    messages: BaseMessage[],
    _options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const res = await this._generate(messages);
    const msg = res.generations[0]!.message as AIMessage;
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

function createTraceTestDriver(): IHarnessDriver {
  const files = new Map<string, string>([
    ["/README.md", "# Trace Demo\nSecret: sk-1234567890abcdef12345\n"]
  ]);
  const kv = new Map<string, StoreEntryRecord>();
  const sessions = new Map<string, SessionSummary>();
  const groups = new Map<string, SessionGroup>();
  const eventsBySession = new Map<string, HarnessEventEnvelope[]>();
  const listeners = new Map<string, Set<(env: HarnessEventEnvelope) => void>>();
  const routines = new Map<string, RoutineDefinition>();
  const presets = new Map<string, EnvironmentPreset>();
  let savedSettings: HarnessSettings | null = null;
  let seqCounter = 0;

  const runs = new Map<string, TraceRunSummary>();
  const spansByRun = new Map<string, TraceSpanSummary[]>();
  const payloadsBySpan = new Map<string, TraceSpanPayload>();

  const fsDriver: IFileSystemDriver = {
    id: "mem-fs",
    getRootPath: () => "/workspace",
    setRootPath: async () => {},
    lsInfo: async () =>
      Array.from(files.keys()).map((p): FileEntryInfo => ({
        path: p,
        name: p.slice(1),
        isDir: false,
        size: files.get(p)!.length
      })),
    read: async (filePath) => files.get(filePath) ?? `Error: File not found: ${filePath}`,
    readRaw: async (filePath) => ({
      content: (files.get(filePath) ?? "").split("\n"),
      createdAt: "2026-11-30T00:00:00.000Z",
      modifiedAt: "2026-11-30T00:00:00.000Z"
    }),
    write: async (filePath, content) => {
      files.set(filePath, content);
      return { path: filePath };
    },
    edit: async (filePath) => ({ path: filePath, occurrences: 0 }),
    globInfo: async () => [],
    grepRaw: async () => [],
    exists: async (filePath) => files.has(filePath),
    tree: async () => []
  };

  const shellDriver: IShellDriver = {
    id: "mem-shell",
    execute: async () => ({ output: "", exitCode: 0, truncated: false })
  };

  const kvStore: IKeyValueStore = {
    get: async (ns, key) => kv.get(`${JSON.stringify(ns)}::${key}`) ?? null,
    put: async (ns, key, value) => {
      const now = new Date().toISOString();
      kv.set(`${JSON.stringify(ns)}::${key}`, {
        namespace: ns,
        key,
        value,
        createdAt: now,
        updatedAt: now
      });
    },
    delete: async (ns, key) => {
      kv.delete(`${JSON.stringify(ns)}::${key}`);
    },
    list: async () => []
  };

  const sessionRepo: ISessionRepository = {
    create: async (s) => {
      sessions.set(s.id, s);
      return s;
    },
    get: async (id) => sessions.get(id) ?? null,
    list: async () => Array.from(sessions.values()),
    update: async (id, patch) => {
      const prev = sessions.get(id);
      if (!prev) throw new Error(`Missing session ${id}`);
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
      sessions.set(id, next);
      return next;
    },
    delete: async (id) => sessions.delete(id),
    setStatus: async (id, status: SessionStatus) => sessionRepo.update(id, { status })
  };

  const groupRepo: ISessionGroupRepository = {
    list: async () => Array.from(groups.values()),
    get: async (id) => groups.get(id) ?? null,
    create: async (g) => {
      groups.set(g.id, g);
      return g;
    },
    rename: async (id, name) => groupRepo.update(id, { name }),
    update: async (id, patch) => {
      const prev = groups.get(id);
      if (!prev) throw new Error(`Missing group ${id}`);
      const next = { ...prev, ...patch };
      groups.set(id, next);
      return next;
    },
    delete: async (id) => groups.delete(id)
  };

  const events: IEventLogStore = {
    append: async (sessionId, runId, event: HarnessEvent) => {
      const env: HarnessEventEnvelope = {
        seq: ++seqCounter,
        sessionId,
        runId,
        timestamp: new Date().toISOString(),
        event
      };
      const list = eventsBySession.get(sessionId) ?? [];
      list.push(env);
      eventsBySession.set(sessionId, list);
      for (const cb of listeners.get(sessionId) ?? []) {
        cb(env);
      }
      return env;
    },
    readAfter: async (sessionId, afterSeq = 0) =>
      (eventsBySession.get(sessionId) ?? []).filter((e) => e.seq > afterSeq),
    subscribe: (sessionId, listener) => {
      const set = listeners.get(sessionId) ?? new Set();
      set.add(listener);
      listeners.set(sessionId, set);
      return () => {
        set.delete(listener);
      };
    }
  };

  const routinesRepo: IRoutineRepository = {
    list: async () => Array.from(routines.values()),
    get: async (id) => routines.get(id) ?? null,
    upsert: async (r) => {
      routines.set(r.id, r);
      return r;
    },
    delete: async (id) => routines.delete(id)
  };

  const settingsRepo: ISettingsRepository = {
    get: async () => savedSettings,
    save: async (s) => {
      savedSettings = s;
      return s;
    },
    listPresets: async () => Array.from(presets.values()),
    savePreset: async (p) => {
      presets.set(p.id, p);
      return p;
    },
    deletePreset: async (id) => presets.delete(id)
  };

  const tracesRepo: ITraceRepository = {
    upsertRun: async (run) => {
      runs.set(run.runId, run);
    },
    upsertSpan: async (span, payload) => {
      const list = spansByRun.get(span.runId) ?? [];
      const idx = list.findIndex((s) => s.spanId === span.spanId);
      const storedSpan: TraceSpanSummary = {
        ...span,
        hasFullPayload: Boolean(payload)
      };
      if (idx >= 0) {
        list[idx] = storedSpan;
      } else {
        list.push(storedSpan);
      }
      list.sort((a, b) => a.seq - b.seq);
      spansByRun.set(span.runId, list);
      if (payload) {
        payloadsBySpan.set(span.spanId, payload);
      }
    },
    listRunsBySession: async (sessionId) =>
      Array.from(runs.values())
        .filter((r) => r.sessionId === sessionId)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    getRunDetail: async (sessionId, runId) => {
      const run = runs.get(runId);
      if (!run || run.sessionId !== sessionId) return null;
      return { run, spans: spansByRun.get(runId) ?? [] };
    },
    getSpanPayload: async (_sessionId, spanId) => payloadsBySpan.get(spanId) ?? null,
    getStorageStats: async () => ({
      runCount: runs.size,
      spanCount: Array.from(spansByRun.values()).reduce((acc, l) => acc + l.length, 0),
      fullSpanCount: payloadsBySpan.size,
      payloadBytes: Array.from(payloadsBySpan.values()).reduce(
        (acc, p) => acc + Buffer.byteLength(JSON.stringify(p), "utf8"),
        0
      ),
      maxStorageBytes: 100 * 1024 * 1024
    }),
    prunePayloads: async () => {
      const count = payloadsBySpan.size;
      payloadsBySpan.clear();
      return { clearedSpans: count, freedBytes: count * 100 };
    }
  };

  const env: IEnvMetadataDriver = {
    getEnvironmentInfo: async (activeRoot): Promise<EnvironmentInfo> => ({
      hostLabel: "test-host",
      mode: "local",
      platform: "linux",
      workspaceRoots: [activeRoot],
      activeRoot,
      vncAvailable: false
    }),
    listSkills: async () => [],
    listMemoryFiles: async () => []
  };

  return {
    mode: "local",
    fs: fsDriver,
    shell: shellDriver,
    persistence: {
      checkpointer: new MemorySaver(),
      kvStore,
      sessions: sessionRepo,
      sessionGroups: groupRepo,
      events,
      routines: routinesRepo,
      settings: settingsRepo,
      traces: tracesRepo,
      close: async () => {}
    },
    env,
    close: async () => {}
  };
}

async function waitForIdle(engine: HarnessEngine, sessionId: string): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    const detail = await engine.getSessionDetail(sessionId);
    if (detail.session.status === "idle" || detail.session.status === "error") {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for session idle");
}

describe("execution trace redaction, rolling logger and engine instrumentation", () => {
  it("redacts secrets and truncates oversized payloads safely", () => {
    const raw =
      "Authorization: Bearer abcdefghijklmnop12345\n" +
      '{"apiKey":"sk-secretvalue1234567890"}\n' +
      "data:image/png;base64," +
      "A".repeat(200);
    const cleaned = redactSensitiveText(raw);
    expect(cleaned).not.toContain("abcdefghijklmnop12345");
    expect(cleaned).not.toContain("sk-secretvalue1234567890");
    expect(cleaned).toContain("[REDACTED]");
    expect(cleaned).toContain("[已省略图片载荷 (image/png)");

    const longText = "X".repeat(1200);
    const truncated = sanitizeTraceText(longText, 300);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text).toContain("已截断");
    expect(truncated.originalBytes).toBe(1200);
  });

  it("rotates jsonl trace files when exceeding maxFileBytes", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "trace-log-rot-"));
    tempDirs.push(dir);
    const logPath = path.join(dir, "agent-trace.jsonl");
    const stdoutLines: string[] = [];
    const logger = new HarnessTraceLogger({
      logFilePath: logPath,
      maxFileBytes: 1200,
      maxFiles: 3,
      silentStdout: false,
      stdoutWriter: (l) => stdoutLines.push(l)
    });

    for (let i = 0; i < 5; i += 1) {
      logger.logSpanDone(
        {
          spanId: `spn_${i}`,
          runId: "run_rot",
          sessionId: "sess_rot",
          seq: i + 1,
          kind: "tool",
          actor: "root",
          name: "read_file",
          startedAt: "2026-11-30T00:00:00.000Z",
          durationMs: 12,
          status: "ok",
          hasFullPayload: true,
          payloadBytes: 500
        },
        {
          kind: "tool",
          args: "a".repeat(200),
          result: "b".repeat(400),
          truncated: false,
          originalBytes: 600
        },
        "full"
      );
    }
    await logger.flush();

    const files = await fs.readdir(dir);
    expect(files).toContain("agent-trace.jsonl");
    expect(files).toContain("agent-trace.1.jsonl");
    expect(stdoutLines.length).toBe(5);
    expect(stdoutLines[0]).toContain("[trace] tool.done");
  });

  it("records summary metrics by default and captures sanitized full prompts when enabled", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "trace-eng-"));
    tempDirs.push(dir);
    const logPath = path.join(dir, "logs", "agent-trace.jsonl");
    const stdoutLines: string[] = [];
    const logger = new HarnessTraceLogger({
      logFilePath: logPath,
      silentStdout: false,
      stdoutWriter: (l) => stdoutLines.push(l)
    });

    const driver = createTraceTestDriver();
    const engine = new HarnessEngine({
      driver,
      traceLogger: logger,
      modelFactoryOptions: {
        mockModelFactory: () => new TwoStepToolMockChatModel({})
      }
    });

    await engine.updateSettings({
      activeModelId: "prov-mock::mock-2step",
      providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::mock-2step",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-2step",
          label: "Mock 2-Step",
          enabled: true,
          reasoningEffort: "medium",
          contextWindowTokens: 100_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const session = await engine.createSession({ title: "Trace E2E" });

    // 1. 默认轻量摘要模式
    const res1 = await engine.sendMessage({
      sessionId: session.id,
      content: "Read /README.md with token Bearer supersecret123456"
    });
    await waitForIdle(engine, session.id);

    const detail1 = await engine.getTraceRunDetail(session.id, res1.runId);
    expect(detail1.run.traceLevel).toBe("summary");
    expect(detail1.run.status).toBe("completed");
    expect(detail1.run.llmCallCount).toBe(2);
    expect(detail1.run.toolCallCount).toBe(1);
    expect(detail1.run.llmDurationMs).toBeGreaterThan(0);
    expect(detail1.run.toolDurationMs).toBeGreaterThan(0);
    expect(detail1.spans.filter((s) => s.kind === "llm")).toHaveLength(2);
    expect(detail1.spans.filter((s) => s.kind === "tool")).toHaveLength(1);
    expect(detail1.spans.every((s) => !s.hasFullPayload)).toBe(true);
    expect(
      (await engine.getTraceSpanPayload(session.id, detail1.spans[0]!.spanId)).payload
    ).toBeNull();
    // 默认 summary 不生成 jsonl 详情文件
    const jsonlExists1 = await fs
      .access(logPath)
      .then(() => true)
      .catch(() => false);
    expect(jsonlExists1).toBe(false);

    // 2. 在用户设置中开启「深度追踪」
    await engine.updateSettings({
      tracePolicy: { enabled: true, autoResetHours: 24 }
    });

    const res2 = await engine.sendMessage({
      sessionId: session.id,
      content: "Read /README.md again in full trace mode"
    });
    await waitForIdle(engine, session.id);

    const detail2 = await engine.getTraceRunDetail(session.id, res2.runId);
    expect(detail2.run.traceLevel).toBe("full");
    const llmSpans2 = detail2.spans.filter((s) => s.kind === "llm");
    const toolSpans2 = detail2.spans.filter((s) => s.kind === "tool");
    expect(llmSpans2).toHaveLength(2);
    expect(toolSpans2).toHaveLength(1);
    expect(llmSpans2[0]!.hasFullPayload).toBe(true);

    const llmPayload = await engine.getTraceSpanPayload(session.id, llmSpans2[0]!.spanId);
    expect(llmPayload.payload?.kind).toBe("llm");
    if (llmPayload.payload?.kind === "llm") {
      expect(llmPayload.payload.systemPrompt).toContain("Tracking Harness");
      expect(llmPayload.payload.tools.some((t) => t.name === "read_file")).toBe(true);
      const combinedMsgs = llmPayload.payload.messages.map((m) => m.content).join("\n");
      expect(combinedMsgs).not.toContain("supersecret123456");
    }

    const toolPayload = await engine.getTraceSpanPayload(session.id, toolSpans2[0]!.spanId);
    expect(toolPayload.payload?.kind).toBe("tool");
    if (toolPayload.payload?.kind === "tool") {
      expect(toolPayload.payload.result).toContain("sk-[REDACTED]");
      expect(toolPayload.payload.result).not.toContain("1234567890abcdef12345");
    }

    // 滚动日志文件中应写入了完整详情行
    const jsonlContent = await fs.readFile(logPath, "utf8");
    expect(jsonlContent).toContain(res2.runId);
    expect(jsonlContent).toContain("sk-[REDACTED]");
    expect(stdoutLines.some((l) => l.includes("[trace] run.done"))).toBe(true);
  });
});
