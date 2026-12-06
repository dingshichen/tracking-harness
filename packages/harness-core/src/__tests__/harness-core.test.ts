import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel, type BindToolsInput } from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";
import { Runnable } from "@langchain/core/runnables";
import { MemorySaver } from "@langchain/langgraph";
import {
  buildCloudGitHubMcpServerConfig,
  DEFAULT_MCP_SECURITY_POLICY,
  parseWorkspaceMcpJson,
  type EditFileResult,
  type ManagedRuntimeContext,
  EnvironmentInfo,
  EnvironmentPreset,
  FileEntryInfo,
  GrepMatch,
  HarnessEvent,
  HarnessEventEnvelope,
  HarnessSettings,
  IBrowserDriver,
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
  McpServerConfig,
  MemoryFileSummary,
  PluginConfig,
  RoutineDefinition,
  SessionGroup,
  SessionStatus,
  SessionSummary,
  SessionWorktreeInfo,
  SessionWorktreeStatus,
  SkillSummary,
  StoreEntryRecord,
  WorkspaceTreeNode,
  WriteFileResult
} from "@tracking-harness/protocol";
import {
  buildContextSnapshot,
  BUILTIN_MODEL_CATALOG,
  createChatModel,
  createDiffTrackerMiddleware,
  createEnhancedFilesystemMiddleware,
  createHarnessCompositeBackend,
  DeterministicMockChatModel,
  DriverSandboxBackend,
  fetchExternalModelCatalog,
  HarnessEngine,
  HarnessMcpManager,
  matchCatalogModels,
  prepareImageForModel,
  preparePdfForModel,
  resolveEffectiveReasoningEffort,
  resolveExploreThoroughness,
  formatExploreFailureReason,
  sanitizeExploreReportText,
  EXPLORE_ALLOWED_TOOL_NAMES,
  PLAN_ALLOWED_TOOL_NAMES,
  PLAN_MAX_TOOL_CALLS,
  createPlanReadOnlyGuardMiddleware,
  formatPlanFailureReason,
  sanitizePlanReportText,
  SkillVirtualBackend
} from "../index.js";

async function enableMockProviderAndModel(engine: HarnessEngine) {
  await engine.updateSettings({
    activeModelId: "prov-mock::mock-echo-agent",
    providers: [
      {
        id: "prov-mock",
        name: "Mock Offline",
        type: "mock",
        enabled: true
      }
    ],
    models: [
      {
        id: "prov-mock::mock-echo-agent",
        providerId: "prov-mock",
        provider: "mock",
        model: "mock-echo-agent",
        label: "Mock Agent",
        enabled: true,
        supportsVision: true,
        reasoningEffort: "xhigh",
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 16_384,
        temperature: 0.2,
        fallbackModels: []
      }
    ]
  });
}

function createInMemoryDriver(): IHarnessDriver & { files: Map<string, string> } {
  const files = new Map<string, string>([["/README.md", "# Demo Repo\nLine 2\n"]]);
  let rootPath = "/workspace";

  const fs: IFileSystemDriver = {
    id: "mem-fs",
    getRootPath: () => rootPath,
    setRootPath: async (p) => {
      rootPath = p;
    },
    lsInfo: async (dirPath) => {
      const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
      const result: FileEntryInfo[] = [];
      for (const [k, v] of files.entries()) {
        if (k.startsWith(prefix === "//" ? "/" : prefix)) {
          result.push({ path: k, name: k.split("/").pop() ?? k, isDir: false, size: v.length });
        }
      }
      return result;
    },
    read: async (filePath, offset = 0, limit = 500) => {
      const content = files.get(filePath);
      if (content === undefined) throw new Error(`File not found: ${filePath}`);
      return content.split("\n").slice(offset, offset + limit).join("\n");
    },
    readRaw: async (filePath) => {
      const content = files.get(filePath);
      if (content === undefined) throw new Error(`File not found: ${filePath}`);
      const now = new Date().toISOString();
      return { content: content.split("\n"), createdAt: now, modifiedAt: now };
    },
    write: async (filePath, content): Promise<WriteFileResult> => {
      files.set(filePath, content);
      return { path: filePath };
    },
    edit: async (filePath, oldString, newString, replaceAll = false): Promise<EditFileResult> => {
      const prev = files.get(filePath);
      if (prev === undefined) return { error: `File not found: ${filePath}` };
      if (!prev.includes(oldString)) return { error: "oldString not found" };
      const next = replaceAll ? prev.split(oldString).join(newString) : prev.replace(oldString, newString);
      files.set(filePath, next);
      return { path: filePath, occurrences: 1 };
    },
    globInfo: async () => [],
    grepRaw: async (pattern): Promise<GrepMatch[]> => {
      const matches: GrepMatch[] = [];
      for (const [path, body] of files.entries()) {
        body.split("\n").forEach((line, idx) => {
          if (line.includes(pattern)) matches.push({ path, line: idx + 1, text: line });
        });
      }
      return matches;
    },
    exists: async (filePath) => files.has(filePath),
    delete: async (filePath): Promise<WriteFileResult> => {
      files.delete(filePath);
      return { path: filePath };
    },
    tree: async (): Promise<WorkspaceTreeNode[]> =>
      Array.from(files.keys()).map((p) => ({ name: p.slice(1), path: p, kind: "file" }))
  };

  const shell: IShellDriver = {
    id: "mem-shell",
    execute: async (command) => ({ output: `executed:${command}`, exitCode: 0, truncated: false })
  };

  const browser: IBrowserDriver = {
    isGuiCapable: true,
    getVncEndpoint: () => "ws://localhost:6080/websockify",
    navigate: async (url) => ({
      url,
      title: "Login Gate",
      blocker: { blocked: true, reason: "captcha", url, message: "Captcha detected" }
    }),
    click: async () => ({ url: "https://example.com" }),
    type: async () => ({ url: "https://example.com" }),
    screenshot: async () => ({ base64: "AAAA", url: "https://example.com" }),
    snapshot: async () => ({
      url: "https://example.com",
      title: "Example",
      content: "Hello",
      blocker: { blocked: false, url: "https://example.com" }
    }),
    detectBlocker: async () => ({ blocked: false, url: "https://example.com" }),
    close: async () => {}
  };

  const kvMap = new Map<string, StoreEntryRecord>();
  const kvStore: IKeyValueStore = {
    get: async (ns, key) => kvMap.get(`${ns.join("/")}:${key}`) ?? null,
    put: async (ns, key, value) => {
      const now = new Date().toISOString();
      kvMap.set(`${ns.join("/")}:${key}`, { namespace: ns, key, value, createdAt: now, updatedAt: now });
    },
    delete: async (ns, key) => {
      kvMap.delete(`${ns.join("/")}:${key}`);
    },
    list: async (prefix) => {
      const p = prefix.join("/");
      return Array.from(kvMap.values()).filter((e) => e.namespace.join("/").startsWith(p));
    }
  };

  const sessionMap = new Map<string, SessionSummary>();
  const sessions: ISessionRepository = {
    create: async (s) => {
      sessionMap.set(s.id, s);
      return s;
    },
    get: async (id) => sessionMap.get(id) ?? null,
    list: async () => Array.from(sessionMap.values()),
    update: async (id, patch) => {
      const prev = sessionMap.get(id)!;
      const nextGroupId =
        patch.groupId === null ? undefined : (patch.groupId ?? prev.groupId);
      const nextReasoningEffort =
        patch.reasoningEffort === null
          ? undefined
          : (patch.reasoningEffort ?? prev.reasoningEffort);
      const nextWorktree =
        patch.worktree === null ? undefined : (patch.worktree ?? prev.worktree);
      const next = {
        ...prev,
        ...patch,
        groupId: nextGroupId,
        reasoningEffort: nextReasoningEffort,
        worktree: nextWorktree
      };
      sessionMap.set(id, next);
      return next;
    },
    delete: async (id) => {
      eventMap.delete(id);
      return sessionMap.delete(id);
    },
    setStatus: async (id, status: SessionStatus) => {
      const prev = sessionMap.get(id)!;
      const next = { ...prev, status, updatedAt: new Date().toISOString() };
      sessionMap.set(id, next);
      return next;
    }
  };

  const groupMap = new Map<string, SessionGroup>();
  const sessionGroups: ISessionGroupRepository = {
    list: async () => Array.from(groupMap.values()),
    get: async (id) => groupMap.get(id) ?? null,
    create: async (g) => {
      groupMap.set(g.id, g);
      return g;
    },
    rename: async (id, name) => {
      const prev = groupMap.get(id)!;
      const next = { ...prev, name, updatedAt: new Date().toISOString() };
      groupMap.set(id, next);
      return next;
    },
    update: async (id, patch) => {
      const prev = groupMap.get(id)!;
      const next: SessionGroup = {
        ...prev,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined
          ? { description: patch.description.trim() || undefined }
          : {}),
        ...(patch.systemInstructions !== undefined
          ? { systemInstructions: patch.systemInstructions.trim() || undefined }
          : {}),
        ...(patch.references !== undefined
          ? { references: patch.references.length > 0 ? patch.references : undefined }
          : {}),
        ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
        updatedAt: patch.updatedAt ?? new Date().toISOString()
      };
      groupMap.set(id, next);
      return next;
    },
    delete: async (id) => {
      for (const [sid, s] of sessionMap.entries()) {
        if (s.groupId === id) {
          sessionMap.set(sid, { ...s, groupId: undefined });
        }
      }
      return groupMap.delete(id);
    }
  };

  const eventMap = new Map<string, HarnessEventEnvelope[]>();
  const eventMaxSeqMap = new Map<string, number>();
  const listeners = new Map<string, Set<(e: HarnessEventEnvelope) => void>>();
  const events: IEventLogStore = {
    append: async (sessionId, runId, event) => {
      const list = eventMap.get(sessionId) ?? [];
      const nextSeq = (eventMaxSeqMap.get(sessionId) ?? 0) + 1;
      eventMaxSeqMap.set(sessionId, nextSeq);
      const env: HarnessEventEnvelope = {
        seq: nextSeq,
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
    truncateAfter: async (sessionId, maxSeqInclusive) => {
      const list = eventMap.get(sessionId) ?? [];
      const kept = list.filter((e) => e.seq <= maxSeqInclusive);
      const deletedCount = list.length - kept.length;
      eventMap.set(sessionId, kept);
      const prevMax = Math.max(
        eventMaxSeqMap.get(sessionId) ?? 0,
        list.length > 0 ? list[list.length - 1]!.seq : 0
      );
      eventMaxSeqMap.set(sessionId, prevMax);
      const session = sessionMap.get(sessionId);
      if (session) {
        sessionMap.set(sessionId, {
          ...session,
          lastSeq: Math.min(session.lastSeq, maxSeqInclusive),
          updatedAt: new Date().toISOString()
        });
      }
      return { deletedCount, nextSeqBase: prevMax };
    },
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
      const idx = presets.findIndex((item) => item.id === p.id);
      if (idx >= 0) {
        presets[idx] = p;
      } else {
        presets.push(p);
      }
      return p;
    },
    deletePreset: async (id) => {
      const idx = presets.findIndex((item) => item.id === id);
      if (idx < 0) return false;
      presets.splice(idx, 1);
      return true;
    }
  };

  const env: IEnvMetadataDriver = {
    getEnvironmentInfo: async (activeRoot): Promise<EnvironmentInfo> => ({
      hostLabel: "In-Memory Test Host",
      mode: "local",
      platform: "test",
      workspaceRoots: [activeRoot],
      activeRoot,
      gitBranch: "main",
      vncAvailable: true
    }),
    listSkills: async (): Promise<SkillSummary[]> => [],
    listMemoryFiles: async (): Promise<MemoryFileSummary[]> => []
  };

  return {
    mode: "local",
    files,
    fs,
    shell,
    browser,
    persistence: {
      checkpointer: new MemorySaver(),
      kvStore,
      sessions,
      sessionGroups,
      events,
      routines,
      settings,
      close: async () => {}
    },
    env,
    close: async () => {}
  };
}

async function waitForStatus(
  engine: HarnessEngine,
  sessionId: string,
  target: SessionStatus | SessionStatus[],
  timeoutMs = 5000
): Promise<SessionSummary> {
  const targets = Array.isArray(target) ? target : [target];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const detail = await engine.getSessionDetail(sessionId);
    if (targets.includes(detail.session.status)) {
      return detail.session;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  const latest = await engine.getSessionDetail(sessionId);
  throw new Error(
    `Timed out waiting for status ${targets.join(",")}; got ${latest.session.status}`
  );
}

describe("HarnessEngine (Deep Agents + Custom Middleware)", () => {
  it("starts with empty providers/models and supports fetching and selectively enabling models", async () => {
    const driver = createInMemoryDriver();
    const fetchCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fakeFetch = (async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1]
    ) => {
      const url = String(input);
      fetchCalls.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>
      });
      if (url.includes("anthropic")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("generativelanguage")) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-2.5-pro",
                displayName: "Gemini 2.5 Pro",
                supportedGenerationMethods: ["generateContent"],
                inputTokenLimit: 1_048_576,
                outputTokenLimit: 65_536
              },
              {
                name: "models/text-embedding-004",
                displayName: "Embedding 004",
                supportedGenerationMethods: ["embedContent"]
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            { id: "gpt-4o", owned_by: "openai" },
            { id: "gpt-4o-mini", owned_by: "openai" }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl: fakeFetch }
    });

    const initialSettings = await engine.getSettings();
    expect(initialSettings.providers).toEqual([]);
    expect(initialSettings.models).toEqual([]);
    expect(initialSettings.activeModelId).toBe("");

    const emptySession = await engine.createSession({ title: "No Model Yet" });
    await expect(
      engine.sendMessage({ sessionId: emptySession.id, content: "Should fail without enabled model" })
    ).rejects.toThrow(/未配置已启用的模型/);

    // 获取兼容 OpenAI 的模型
    const openaiFetched = await engine.fetchProviderModels({
      type: "openai",
      baseUrl: "https://relay.example.com/v1/",
      apiKey: "sk-openai-test"
    });
    expect(openaiFetched.models.map((m) => m.model)).toEqual(["gpt-4o", "gpt-4o-mini"]);
    expect(fetchCalls[0]?.url).toBe("https://relay.example.com/v1/models");

    // 获取 Anthropic 模型（并自动从知名模型目录补齐读图、上下文与推理能力）
    const anthropicFetched = await engine.fetchProviderModels({
      type: "anthropic",
      apiKey: "sk-ant-test"
    });
    expect(anthropicFetched.models).toEqual([
      {
        model: "claude-sonnet-4-5",
        label: "Claude Sonnet 4.5",
        catalogModelId: "anthropic/claude-sonnet-4-5",
        contextWindowTokens: 200_000,
        maxOutputTokens: 64_000,
        supportsVision: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
        defaultReasoningEffort: "high",
        inputPricePerMtok: 3,
        outputPricePerMtok: 15,
        ownedBy: undefined
      }
    ]);

    // 获取 Gemini 模型（过滤掉不支持 generateContent 的模型）
    const geminiFetched = await engine.fetchProviderModels({
      type: "google-genai",
      apiKey: "gem-test"
    });
    expect(geminiFetched.models).toHaveLength(1);
    expect(geminiFetched.models[0]?.model).toBe("gemini-2.5-pro");
    expect(geminiFetched.models[0]?.contextWindowTokens).toBe(1_048_576);

    // 获取 Mock 模型，并保存包含一个禁用模型和一个启用模型的 provider
    const mockFetched = await engine.fetchProviderModels({ type: "mock" });
    expect(mockFetched.models[0]?.model).toBe("mock-echo-agent");

    await engine.updateSettings({
      providers: [{ id: "prov-m", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-m::disabled-model",
          providerId: "prov-m",
          provider: "mock",
          model: "disabled-agent",
          label: "Disabled Agent",
          enabled: false,
          reasoningEffort: "low",
          contextWindowTokens: 128_000,
          maxOutputTokens: 8192,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    await expect(
      engine.sendMessage({ sessionId: emptySession.id, content: "Still disabled" })
    ).rejects.toThrow(/未配置已启用的模型/);
  });

  it("runs a turn, emits context whitebox snapshot, and preserves main thread in Side Chat", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ title: "Core Test" });

    await engine.sendMessage({ sessionId: session.id, content: "Hello Deep Agents" });
    await waitForStatus(engine, session.id, "idle");

    const detail = await engine.getSessionDetail(session.id);
    const contextSnapshots = detail.events.filter((e) => e.event.type === "context.snapshot");
    const completed = detail.events.filter((e) => e.event.type === "message.completed");

    expect(contextSnapshots.length).toBeGreaterThan(0);
    expect(contextSnapshots[0]!.event.type === "context.snapshot" && contextSnapshots[0]!.event.snapshot.categories.length).toBe(8);
    expect(completed.length).toBe(1);

    const beforeCount = detail.events.filter((e) => e.event.type === "message.user" || e.event.type === "message.completed").length;
    const sideRes = await engine.runSideChat({
      sessionId: session.id,
      sideChatId: "side-1",
      prompt: "Quick clarification?"
    });
    expect(sideRes.answer).toContain("Deterministic Mock Agent");

    const afterDetail = await engine.getSessionDetail(session.id);
    const afterCount = afterDetail.events.filter((e) => e.event.type === "message.user" || e.event.type === "message.completed").length;
    expect(afterCount).toBe(beforeCount);
  });

  it("handles Clarifying Cards interrupt & resume, Live Todos, Artifacts, and Diff tracking", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession();

    // 1. 澄清卡片流程
    await engine.sendMessage({ sessionId: session.id, content: "[clarify] generate report" });
    await waitForStatus(engine, session.id, "awaiting_clarification");

    const clarifyDetail = await engine.getSessionDetail(session.id);
    const clarifyEvent = clarifyDetail.events.find((e) => e.event.type === "clarification.requested");
    expect(clarifyEvent).toBeDefined();
    if (clarifyEvent?.event.type === "clarification.requested") {
      await engine.resumeClarification({
        sessionId: session.id,
        interruptId: clarifyEvent.event.interruptId,
        answers: { output_format: "md" }
      });
    }
    await waitForStatus(engine, session.id, "idle");

    // 2. Live Todos + 文件写入 Diff + Artifact 生成
    await engine.sendMessage({ sessionId: session.id, content: "[todo] plan work" });
    await waitForStatus(engine, session.id, "idle");

    await engine.sendMessage({ sessionId: session.id, content: "[write:/notes.md] save notes" });
    await waitForStatus(engine, session.id, "idle");

    await engine.sendMessage({ sessionId: session.id, content: "[artifact] show summary" });
    await waitForStatus(engine, session.id, "idle");

    const full = await engine.getSessionDetail(session.id);
    expect(full.todos.length).toBe(2);
    expect(full.diffs.some((d) => d.filePath === "/notes.md" && d.additions > 0)).toBe(true);
    expect(full.artifacts.some((a) => a.title === "Architecture Summary")).toBe(true);
  });

  it("handles Browser Takeover interrupt & resume", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession();

    await engine.sendMessage({ sessionId: session.id, content: "[takeover] log into portal" });
    await waitForStatus(engine, session.id, "awaiting_takeover");

    const detail = await engine.getSessionDetail(session.id);
    const takeoverReq = detail.events.find((e) => e.event.type === "takeover.requested");
    expect(takeoverReq).toBeDefined();
    if (takeoverReq?.event.type === "takeover.requested") {
      expect(takeoverReq.event.vncUrl).toContain("6080");
      await engine.resumeTakeover({
        sessionId: session.id,
        interruptId: takeoverReq.event.interruptId,
        resolution: "resumed",
        note: "CAPTCHA solved"
      });
    }
    await waitForStatus(engine, session.id, "idle");

    const finalDetail = await engine.getSessionDetail(session.id);
    expect(finalDetail.events.some((e) => e.event.type === "takeover.resolved")).toBe(true);
  });

  it("handles Browser/Desktop Takeover abort resolution and target forwarding (#166)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession();

    await engine.sendMessage({
      sessionId: session.id,
      content: "[takeover:desktop] handle desktop confirmation"
    });
    await waitForStatus(engine, session.id, "awaiting_takeover");

    const detail = await engine.getSessionDetail(session.id);
    const takeoverReq = detail.events.find((e) => e.event.type === "takeover.requested");
    expect(takeoverReq).toBeDefined();
    if (takeoverReq?.event.type === "takeover.requested") {
      expect(takeoverReq.event.reason).toBe("manual");
      expect(takeoverReq.event.target).toBe("desktop");
      expect(takeoverReq.event.url).toBe("desktop://sandbox");
      await engine.resumeTakeover({
        sessionId: session.id,
        interruptId: takeoverReq.event.interruptId,
        resolution: "aborted",
        note: "User cancelled takeover"
      });
    }
    await waitForStatus(engine, session.id, "idle");

    const finalDetail = await engine.getSessionDetail(session.id);
    const resolved = finalDetail.events.find((e) => e.event.type === "takeover.resolved");
    expect(resolved).toBeDefined();
    if (resolved?.event.type === "takeover.resolved") {
      expect(resolved.event.resolution).toBe("aborted");
    }
    const toolDone = finalDetail.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolName === "browser_request_takeover"
    );
    expect(toolDone?.event.type === "tool.completed" ? toolDone.event.result : "").toContain(
      "takeover_aborted"
    );
  });

  it("allows another client of the same user to complete or abort awaiting_takeover directly with control transfer (#171)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession();

    // 设备 A 发起并触发验证码中断
    await engine.sendMessage({
      sessionId: session.id,
      content: "[takeover] cross-device captcha handoff",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "awaiting_takeover");

    const detail1 = await engine.getSessionDetail(session.id);
    const req1 = detail1.events.find((e) => e.event.type === "takeover.requested");
    expect(req1?.event.type).toBe("takeover.requested");
    if (req1?.event.type === "takeover.requested") {
      // 设备 B 直接交还（无需先调用 takeoverControl）
      await engine.resumeTakeover({
        sessionId: session.id,
        interruptId: req1.event.interruptId,
        resolution: "resumed",
        note: "Handled on device B",
        clientId: "client-b",
        deviceLabel: "设备 B"
      });
    }
    await waitForStatus(engine, session.id, "idle");

    const afterResume = await engine.getSessionDetail(session.id);
    expect(
      afterResume.events.some(
        (e) =>
          e.event.type === "control.transferred" &&
          e.event.controllerClientId === "client-b" &&
          e.event.controlEpoch === 2 &&
          e.event.reason === "remote_takeover"
      )
    ).toBe(true);
    expect(
      afterResume.events.some(
        (e) => e.event.type === "takeover.resolved" && e.event.resolution === "resumed"
      )
    ).toBe(true);

    // 同一会话切回设备 A 再次触发登录接管，验证设备 B 直接取消（aborted）
    await engine.sendMessage({
      sessionId: session.id,
      content: "[takeover:login] login wall on device A",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "awaiting_takeover");
    const detail2 = await engine.getSessionDetail(session.id);
    const req2 = [...detail2.events].reverse().find((e) => e.event.type === "takeover.requested");
    expect(req2?.event.type).toBe("takeover.requested");
    if (req2?.event.type === "takeover.requested") {
      await engine.resumeTakeover({
        sessionId: session.id,
        interruptId: req2.event.interruptId,
        resolution: "aborted",
        clientId: "client-b",
        deviceLabel: "设备 B"
      });
    }
    await waitForStatus(engine, session.id, "idle");

    const afterAbort = await engine.getSessionDetail(session.id);
    const resolvedAbort = [...afterAbort.events]
      .reverse()
      .find((e) => e.event.type === "takeover.resolved");
    expect(resolvedAbort?.event.type === "takeover.resolved" ? resolvedAbort.event.resolution : "").toBe(
      "aborted"
    );
  });

  it("enforces HITL approval in ask mode and accepts mid-flight steering", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ permissionMode: "ask" });

    await engine.sendMessage({ sessionId: session.id, content: "[write:/guarded.txt] test" });
    await waitForStatus(engine, session.id, "awaiting_approval");

    const detail = await engine.getSessionDetail(session.id);
    const approval = detail.events.find((e) => e.event.type === "approval.requested");
    expect(approval).toBeDefined();
    if (approval?.event.type === "approval.requested") {
      expect(approval.event.toolName).toBe("write_file");
      await engine.resumeApproval({
        sessionId: session.id,
        interruptId: approval.event.interruptId,
        decision: "approve"
      });
    }
    await waitForStatus(engine, session.id, "idle");
    expect(driver.files.get("/guarded.txt")).toContain("[write:/guarded.txt]");

    // Steering 在下一轮开始前排队
    const steerRes = await engine.steerTurn(session.id, "Focus on security checks");
    expect(steerRes.queued).toBe(true);
    await engine.sendMessage({ sessionId: session.id, content: "Continue audit" });
    await waitForStatus(engine, session.id, "idle");

    const steeredDetail = await engine.getSessionDetail(session.id);
    expect(steeredDetail.events.some((e) => e.event.type === "steer.accepted")).toBe(true);
    const lastCompleted = [...steeredDetail.events]
      .reverse()
      .find((e) => e.event.type === "message.completed");
    expect(
      lastCompleted?.event.type === "message.completed" &&
        lastCompleted.event.content.includes("incorporating your live steering update")
    ).toBe(true);
  });

  it("rejects Diff comment submission while a session is active", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ title: "Review turn mutex" });
    const comments = [{ filePath: "/notes.md", line: 1, side: "after" as const, comment: "Expand this" }];

    await engine.sendMessage({ sessionId: session.id, content: "[clarify] review notes" });
    await waitForStatus(engine, session.id, "awaiting_clarification");
    await expect(engine.submitDiffComments(session.id, comments)).rejects.toThrow(
      "当前回合进行中"
    );

    const detail = await engine.getSessionDetail(session.id);
    expect(detail.events.filter((event) => event.event.type === "message.user")).toHaveLength(1);
    expect(detail.session.status).toBe("awaiting_clarification");
  });

  it("supports session metadata updates (unread/pin/rename/group/archive) and deletion", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    const group = await engine.createSessionGroup("研发项目");
    const session = await engine.createSession({ title: "初始会话" });

    const updated = await engine.updateSession({
      sessionId: session.id,
      title: "重构右键菜单",
      isUnread: true,
      isPinned: true,
      isArchived: false,
      groupId: group.id
    });
    expect(updated.title).toBe("重构右键菜单");
    expect(updated.isUnread).toBe(true);
    expect(updated.isPinned).toBe(true);
    expect(updated.groupId).toBe(group.id);

    const renamedGroup = await engine.renameSessionGroup(group.id, "核心工作流");
    expect(renamedGroup.name).toBe("核心工作流");

    await engine.deleteSessionGroup(group.id);
    const afterGroupDelete = await engine.getSessionDetail(session.id);
    expect(afterGroupDelete.session.groupId).toBeUndefined();

    const deleted = await engine.deleteSession(session.id);
    expect(deleted.deleted).toBe(true);
    expect(await engine.listSessions()).toHaveLength(0);

    // 验证运行前排队 steer 的会话删除后不会残留事件记录
    const s2 = await engine.createSession({ title: "待清理运行会话" });
    await engine.steerTurn(s2.id, "pending steer");
    const del2 = await engine.deleteSession(s2.id);
    expect(del2.deleted).toBe(true);
    expect(await driver.persistence.events.readAfter(s2.id, 0)).toEqual([]);
  });

  it("computes consistent context allocation metrics and provides baseline snapshot for empty sessions", async () => {
    const snap = buildContextSnapshot(142, {
      totalTokens: 1_000_000,
      autocompactBufferRatio: 0.15,
      systemPromptText: "System prompt baseline text",
      mcpAssets: [],
      skills: [],
      memoryFiles: [],
      systemToolDefsText: "ls read_file write_file"
    });

    expect(snap.usedTokens).toBeGreaterThan(142);
    expect(snap.usedPercent).toBeGreaterThan(0);
    expect(snap.reservedTokens).toBe(150_000);
    expect(snap.reservedPercent).toBe(15);
    expect(snap.allocatedTokens).toBe(snap.usedTokens + 150_000);
    expect(snap.freeTokens).toBe(1_000_000 - snap.allocatedTokens!);
    expect(Number((snap.allocatedPercent! + snap.freePercent!).toFixed(1))).toBe(100);

    const driver = createInMemoryDriver();
    driver.env.listMemoryFiles = async () => [
      {
        path: "/memories/AGENTS.md",
        title: "Project AGENTS.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 120
      }
    ];
    driver.env.listSkills = async () => [
      {
        id: "qa-skill",
        name: "qa-skill",
        description: "QA skill",
        path: "/skills/qa-skill/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 80
      }
    ];
    const engine = new HarnessEngine({ driver });
    await engine.updateSettings({ systemInstructions: "Always verify context budget." });

    const emptySession = await engine.createSession({ title: "Fresh Session" });
    const detail = await engine.getSessionDetail(emptySession.id);

    expect(detail.context).toBeDefined();
    expect(detail.context?.categories).toHaveLength(8);
    expect(detail.context?.totalTokens).toBe(1_000_000);
    expect(detail.context?.usedTokens).toBeGreaterThan(200);
    expect(detail.context?.allocatedTokens).toBe(detail.context!.usedTokens + 150_000);
    expect(detail.context?.memoryFilesList).toHaveLength(1);
    expect(detail.context?.skillsList).toHaveLength(1);
    expect(
      detail.context?.categories.find((c) => c.key === "autocompact_buffer")?.percent
    ).toBe(15);
    expect(detail.context?.categories.find((c) => c.key === "free_space")?.percent).toBe(
      detail.context?.freePercent
    );
  });

  it("supports attachment-only sendMessage and derives default session title from attachments", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession();
    expect(session.title).toBe("新对话");

    const att = {
      id: "att-core-1",
      kind: "image" as const,
      name: "ui-screenshot.png",
      path: "/.tracking-harness/uploads/ui-screenshot.png",
      mimeType: "image/png",
      sizeBytes: 2048
    };

    const res = await engine.sendMessage({
      sessionId: session.id,
      content: "",
      attachments: [att]
    });
    expect(res.accepted).toBe(true);
    await waitForStatus(engine, session.id, "idle");

    const detail = await engine.getSessionDetail(session.id);
    expect(detail.session.title).toBe("ui-screenshot.png");
    const userEvents = detail.events.filter((e) => e.event.type === "message.user");
    expect(userEvents).toHaveLength(1);
    expect(userEvents[0]?.event.type === "message.user" && userEvents[0].event.attachments).toEqual([
      att
    ]);
  });

  it("enforces ManagedRuntimeContext policy in cloud sandbox mode and strips local provider mutations", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver, allowLocalCustomProviders: false });

    engine.setManagedContext({
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
      llmToken: "short-lived-token-abc",
      models: [
        {
          id: "mdl_org_1",
          providerId: "prov_org_1",
          providerName: "Org OpenAI",
          providerType: "openai",
          scope: "org",
          modelKey: "gpt-4o",
          label: "GPT-4o (Managed)",
          enabled: true,
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "mdl_org_1",
      policy: {
        defaultPermissionMode: "plan",
        allowedPermissionModes: ["ask", "plan"],
        systemInstructionsPrefix: "Always obey enterprise compliance rules."
      }
    });

    // 云端沙箱托管模式下禁止通过 settings.update 覆盖 providers 或 models，且禁止切换到未授权模式
    await expect(
      engine.updateSettings({ permissionMode: "auto" })
    ).rejects.toThrow(/disabled by organization policy/);

    await expect(
      engine.fetchProviderModels({
        type: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-evil"
      })
    ).rejects.toThrow(/disabled in cloud sandbox mode/);

    const updated = await engine.updateSettings({
      permissionMode: "ask",
      providers: [{ id: "rogue", name: "Rogue", type: "openai", apiKey: "sk-evil", enabled: true }],
      models: [
        {
          id: "rogue-m",
          provider: "openai",
          model: "gpt-4o",
          label: "Rogue",
          enabled: true,
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    expect(updated.models.map((m) => m.id)).toEqual(["mdl_org_1"]);
    expect(updated.providers.every((p) => p.managed === true && p.apiKey === undefined)).toBe(true);
    expect(updated.permissionMode).toBe("ask");

    await expect(engine.createSession({ permissionMode: "auto" })).rejects.toThrow(
      /disabled by organization policy/
    );
  });

  it("merges org managed catalog with local custom providers and routes custom calls directly without hitting Control Center", async () => {
    const startStubOpenAiServer = async (replyText: string) => {
      const requests: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
      const srv = http.createServer((req, res) => {
        requests.push({ url: req.url ?? "", headers: { ...req.headers } });
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          if (req.method === "GET" && req.url?.includes("/models")) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: [{ id: "custom-model-1", owned_by: "local" }] }));
            return;
          }
          let isStream = false;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean };
            isStream = Boolean(parsed.stream);
          } catch {
            isStream = false;
          }
          if (isStream) {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-stub",
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: "custom-model-1",
                choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-stub",
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: "custom-model-1",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
              })}\n\n`
            );
            res.end("data: [DONE]\n\n");
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-stub",
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model: "custom-model-1",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: replyText },
                  finish_reason: "stop"
                }
              ],
              usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 }
            })
          );
        });
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      return {
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
      };
    };

    const gatewayStub = await startStubOpenAiServer("Reply via Control Center");
    const customUpstreamStub = await startStubOpenAiServer("Reply via Local Direct");

    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver, allowLocalCustomProviders: true });

      engine.setManagedContext({
        managed: true,
        allowLocalCustomProviders: true,
        llmGatewayBaseUrl: `${gatewayStub.baseUrl}/llm`,
        llmToken: "cc-short-token-xyz",
        models: [
          {
            id: "mdl_org_1",
            providerId: "prov_org_1",
            providerName: "Org OpenAI",
            providerType: "openai",
            scope: "org",
            modelKey: "gpt-4o",
            label: "GPT-4o (Managed)",
            enabled: true,
            reasoningEffort: "high",
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl_org_1",
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["ask", "plan", "code", "auto"],
          systemInstructionsPrefix: ""
        }
      });

      // 1. 允许在本地保存自定义供应商与模型，且不污染或重复落盘组织托管条目
      const updated = await engine.updateSettings({
        activeModelId: "mdl_local_1",
        providers: [
          {
            id: "prov_local_1",
            name: "Local Ollama",
            type: "openai",
            baseUrl: `${customUpstreamStub.baseUrl}/v1`,
            apiKey: "sk-local-secret-999",
            enabled: true,
            scope: "local",
            managed: false
          }
        ],
        models: [
          {
            id: "mdl_local_1",
            providerId: "prov_local_1",
            provider: "openai",
            model: "custom-model-1",
            label: "Local Custom Model",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 64_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: [],
            scope: "local",
            managed: false
          }
        ]
      });

      expect(updated.providers.map((p) => p.id)).toEqual(["prov_org_1", "prov_local_1"]);
      expect(updated.models.map((m) => m.id)).toEqual(["mdl_org_1", "mdl_local_1"]);
      expect(updated.activeModelId).toBe("mdl_local_1");

      // 本地 SQLite 只存自定义项，绝不落盘组织托管项
      const rawPersisted = await driver.persistence.settings.get();
      expect(rawPersisted?.providers.map((p) => p.id)).toEqual(["prov_local_1"]);
      expect(rawPersisted?.models.map((m) => m.id)).toEqual(["mdl_local_1"]);

      // 2. 拉取模型：允许直接拉取本地自定义供应商，拒绝拉取组织供应商
      const fetched = await engine.fetchProviderModels({ providerId: "prov_local_1" });
      expect(fetched.models.map((m) => m.model)).toEqual(["custom-model-1"]);
      expect(gatewayStub.requests).toHaveLength(0);
      await expect(engine.fetchProviderModels({ providerId: "prov_org_1" })).rejects.toThrow(
        /organization-managed provider/
      );

      // 3. 调用本地自定义模型（SideChat 快速验证路由）：直连自定义上游，中控网关 0 请求，且不带 x-harness-* 头
      const localSess = await engine.createSession({ modelId: "mdl_local_1" });
      const localRes = await engine.runSideChat({
        sessionId: localSess.id,
        sideChatId: "sc_local",
        prompt: "hello direct"
      });
      expect(localRes.answer).toBe("Reply via Local Direct");
      expect(gatewayStub.requests).toHaveLength(0);
      expect(customUpstreamStub.requests.some((r) => r.url.includes("/chat/completions"))).toBe(true);
      const directChatReq = customUpstreamStub.requests.find((r) => r.url.includes("/chat/completions"))!;
      expect(directChatReq.headers.authorization).toBe("Bearer sk-local-secret-999");
      expect(directChatReq.headers["x-harness-session-id"]).toBeUndefined();
      expect(directChatReq.headers["x-harness-call-source"]).toBeUndefined();

      // 4. 调用组织托管模型：走中控网关，携带短时 llmToken 与 x-harness-* 头
      const orgSess = await engine.createSession({ modelId: "mdl_org_1" });
      const orgRes = await engine.runSideChat({
        sessionId: orgSess.id,
        sideChatId: "sc_org",
        prompt: "hello org"
      });
      expect(orgRes.answer).toBe("Reply via Control Center");
      expect(gatewayStub.requests).toHaveLength(1);
      expect(gatewayStub.requests[0]!.url).toContain("/llm/openai/mdl_org_1/chat/completions");
      expect(gatewayStub.requests[0]!.headers.authorization).toBe("Bearer cc-short-token-xyz");
      expect(gatewayStub.requests[0]!.headers["x-harness-session-id"]).toBe(orgSess.id);
    } finally {
      await Promise.all([gatewayStub.close(), customUpstreamStub.close()]);
    }
  });

  it("defers message.completed on interrupt and rejects concurrent sendMessage while running or awaiting user decision", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    // 1. awaiting_clarification: 不提前发出 message.completed，拒绝 sendMessage，且恢复后正常完结
    const clarifySess = await engine.createSession({ title: "Clarify Mutex" });
    await engine.sendMessage({ sessionId: clarifySess.id, content: "[clarify] audit workspace" });
    await waitForStatus(engine, clarifySess.id, "awaiting_clarification");

    const clarifyDetail = await engine.getSessionDetail(clarifySess.id);
    expect(clarifyDetail.events.some((e) => e.event.type === "message.completed")).toBe(false);
    expect(clarifyDetail.events.some((e) => e.event.type === "tool.completed")).toBe(false);
    expect(
      clarifyDetail.events.some(
        (e) => e.event.type === "tool.started" && e.event.toolName === "request_clarification"
      )
    ).toBe(true);

    await expect(
      engine.sendMessage({ sessionId: clarifySess.id, content: "bypass clarification" })
    ).rejects.toThrow(/正在等待用户澄清/);

    const afterRejectedClarify = await engine.getSessionDetail(clarifySess.id);
    expect(afterRejectedClarify.session.status).toBe("awaiting_clarification");
    expect(afterRejectedClarify.events.filter((e) => e.event.type === "message.user")).toHaveLength(1);

    const clarifyEvent = clarifyDetail.events.find((e) => e.event.type === "clarification.requested");
    expect(clarifyEvent).toBeDefined();
    if (clarifyEvent?.event.type === "clarification.requested") {
      await engine.resumeClarification({
        sessionId: clarifySess.id,
        interruptId: clarifyEvent.event.interruptId,
        answers: { output_format: "md" }
      });
    }
    await waitForStatus(engine, clarifySess.id, "idle");
    const completedClarify = await engine.getSessionDetail(clarifySess.id);
    expect(
      completedClarify.events.some(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "request_clarification"
      )
    ).toBe(true);
    expect(completedClarify.events.some((e) => e.event.type === "message.completed")).toBe(true);

    // 2. awaiting_approval: 不提前发出 message.completed，拒绝 sendMessage，且审批后正常完结
    const approvalSess = await engine.createSession({
      title: "Approval Mutex",
      permissionMode: "ask"
    });
    await engine.sendMessage({ sessionId: approvalSess.id, content: "[write:/ask-guard.txt] content" });
    await waitForStatus(engine, approvalSess.id, "awaiting_approval");

    const approvalDetail = await engine.getSessionDetail(approvalSess.id);
    expect(approvalDetail.events.some((e) => e.event.type === "message.completed")).toBe(false);
    expect(approvalDetail.events.some((e) => e.event.type === "tool.completed")).toBe(false);

    await expect(
      engine.sendMessage({ sessionId: approvalSess.id, content: "bypass approval" })
    ).rejects.toThrow(/正在等待用户审批/);

    const approvalEvent = approvalDetail.events.find((e) => e.event.type === "approval.requested");
    expect(approvalEvent).toBeDefined();
    if (approvalEvent?.event.type === "approval.requested") {
      await engine.resumeApproval({
        sessionId: approvalSess.id,
        interruptId: approvalEvent.event.interruptId,
        decision: "approve"
      });
    }
    await waitForStatus(engine, approvalSess.id, "idle");

    // 3. awaiting_takeover: 不提前发出 message.completed，拒绝 sendMessage，且接管后正常完结
    const takeoverSess = await engine.createSession({ title: "Takeover Mutex" });
    await engine.sendMessage({ sessionId: takeoverSess.id, content: "[takeover] portal login" });
    await waitForStatus(engine, takeoverSess.id, "awaiting_takeover");

    const takeoverDetail = await engine.getSessionDetail(takeoverSess.id);
    expect(takeoverDetail.events.some((e) => e.event.type === "message.completed")).toBe(false);
    await expect(
      engine.sendMessage({ sessionId: takeoverSess.id, content: "bypass takeover" })
    ).rejects.toThrow(/正在等待用户接管/);

    const takeoverEvent = takeoverDetail.events.find((e) => e.event.type === "takeover.requested");
    expect(takeoverEvent).toBeDefined();
    if (takeoverEvent?.event.type === "takeover.requested") {
      await engine.resumeTakeover({
        sessionId: takeoverSess.id,
        interruptId: takeoverEvent.event.interruptId,
        resolution: "resumed"
      });
    }
    await waitForStatus(engine, takeoverSess.id, "idle");

    // 4. running 期间并发 sendMessage 同样被拒绝
    const runningSess = await engine.createSession({ title: "Running Mutex" });
    const firstSend = await engine.sendMessage({ sessionId: runningSess.id, content: "first turn" });
    expect(firstSend.accepted).toBe(true);
    await expect(
      engine.sendMessage({ sessionId: runningSess.id, content: "concurrent second turn" })
    ).rejects.toThrow(/当前回合仍在运行/);
    await waitForStatus(engine, runningSess.id, "idle");
    const runningDetail = await engine.getSessionDetail(runningSess.id);
    expect(runningDetail.events.filter((e) => e.event.type === "message.user")).toHaveLength(1);
  });

  it("#81 SkillVirtualBackend 通过 /skills/ 路由提供只读技能读取、downloadFiles 与 HarnessEngine 装配", async () => {
    const skillContent = [
      "---",
      "name: virtual-skill",
      "description: Virtual mounted skill for deepagents",
      "---",
      "",
      "# Virtual Skill",
      "Follow these virtual skill instructions."
    ].join("\n");

    const baseDriver = createInMemoryDriver();
    const skillSummary: SkillSummary = {
      id: "virtual-skill",
      name: "virtual-skill",
      description: "Virtual mounted skill for deepagents",
      path: "/skills/virtual-skill/SKILL.md",
      scope: "project",
      enabled: true,
      tokensEstimate: Math.ceil(skillContent.length / 4)
    };
    const listSkills = async () => [skillSummary];
    const readSkillFile = async (_wsRoot: string, relPath: string) => {
      const normalized = relPath.replace(/^\/+/, "");
      if (normalized === "virtual-skill/SKILL.md" || normalized === "skills/virtual-skill/SKILL.md") {
        return skillContent;
      }
      return null;
    };
    const driver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        listSkills,
        readSkillFile
      }
    };

    const composite = createHarnessCompositeBackend(driver.fs, driver.shell, undefined, {
      listSkills,
      readSkillFile: (relPath) => readSkillFile("/workspace", relPath)
    });

    const rootLs = await composite.ls("/skills/");
    expect(rootLs.files?.map((f) => f.path)).toContain("/skills/virtual-skill/");

    const dirLs = await composite.ls("/skills/virtual-skill");
    expect(dirLs.files?.map((f) => f.path)).toContain("/skills/virtual-skill/SKILL.md");

    const readRes = await composite.read("/skills/virtual-skill/SKILL.md");
    expect(readRes.content).toContain("# Virtual Skill");

    const dl = await composite.downloadFiles([
      "/skills/virtual-skill/SKILL.md",
      "/skills/missing/SKILL.md"
    ]);
    expect(dl[0]?.error).toBeNull();
    expect(new TextDecoder().decode(dl[0]?.content ?? new Uint8Array())).toContain(
      "Follow these virtual skill instructions."
    );
    expect(dl[1]?.error).toBe("file_not_found");

    const writeRes = await composite.write("/skills/virtual-skill/SKILL.md", "mutated");
    expect(writeRes.error).toContain("read-only");

    const globRes = await composite.glob("**/SKILL.md", "/skills");
    expect(globRes.files?.map((f) => f.path)).toContain("/skills/virtual-skill/SKILL.md");

    const grepRes = await composite.grep("Virtual Skill", "/skills");
    expect(grepRes.matches?.some((m) => m.path === "/skills/virtual-skill/SKILL.md")).toBe(true);

    const standalone = new SkillVirtualBackend({
      listSkills: async () => [skillSummary],
      readSkillFile: async () => skillContent
    });
    const rawRes = await standalone.readRaw("/virtual-skill/SKILL.md");
    expect(rawRes.data?.content).toBe(skillContent);

    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ title: "Skill virtual mount run" });
    await engine.sendMessage({ sessionId: session.id, content: "Check loaded skills" });
    await waitForStatus(engine, session.id, "idle");
  });

  it("increments artifact versions monotonically across turns and engine restarts (#75)", async () => {
    const driver = createInMemoryDriver();
    const engine1 = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine1);

    const session = await engine1.createSession({ title: "Artifact Versioning" });

    // 第 1 回合：生成 v1
    await engine1.sendMessage({ sessionId: session.id, content: "[artifact] first draft" });
    await waitForStatus(engine1, session.id, "idle");

    // 第 2 回合：同会话再次生成同名产物 -> 必须递增为 v2
    await engine1.sendMessage({ sessionId: session.id, content: "[artifact] second revision" });
    await waitForStatus(engine1, session.id, "idle");

    const detailAfterTwoTurns = await engine1.getSessionDetail(session.id);
    expect(detailAfterTwoTurns.artifacts.map((a) => `${a.title}:v${a.version}`)).toEqual([
      "Architecture Summary:v1",
      "Architecture Summary:v2"
    ]);

    // 模拟守护进程重启：使用同一持久化驱动重建 HarnessEngine 实例，第 3 回合必须继续递增为 v3
    const engine2 = new HarnessEngine({ driver });
    await engine2.sendMessage({ sessionId: session.id, content: "[artifact] third revision after restart" });
    await waitForStatus(engine2, session.id, "idle");

    const detailAfterRestart = await engine2.getSessionDetail(session.id);
    expect(detailAfterRestart.artifacts.map((a) => `${a.title}:v${a.version}`)).toEqual([
      "Architecture Summary:v1",
      "Architecture Summary:v2",
      "Architecture Summary:v3"
    ]);
    expect(detailAfterRestart.artifacts[0]?.content).toContain("first draft");
    expect(detailAfterRestart.artifacts[1]?.content).toContain("second revision");
    expect(detailAfterRestart.artifacts[2]?.content).toContain("third revision after restart");

    // 验证 buildArtifactVersionMap 与 createArtifactEmitterMiddleware 对同名跨 kind 产物保持单调递增
    const { buildArtifactVersionMap, createArtifactEmitterMiddleware } = await import(
      "../middleware/artifact-emitter.js"
    );
    const seedVersions = buildArtifactVersionMap(detailAfterRestart.events);
    expect(seedVersions.get("Architecture Summary")).toBe(3);

    const emittedEvents: HarnessEvent[] = [];
    const mw = createArtifactEmitterMiddleware((ev) => emittedEvents.push(ev), seedVersions);
    const emitTool = mw.tools?.[0];
    expect(emitTool).toBeDefined();
    await emitTool!.invoke({
      title: "Architecture Summary",
      kind: "html",
      content: "<div>HTML v4</div>"
    });
    expect(emittedEvents).toHaveLength(1);
    expect(emittedEvents[0]?.type).toBe("artifact.emitted");
    if (emittedEvents[0]?.type === "artifact.emitted") {
      expect(emittedEvents[0].artifact.version).toBe(4);
    }
  });

  it("enforces enabled and webhookEnabled flags in triggerRoutine without creating sessions (#77)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const pausedRoutine: RoutineDefinition = {
      id: "rtn-paused",
      name: "Paused Routine",
      prompt: "Should not run on webhook or cron",
      scheduleCron: "0 9 * * *",
      webhookEnabled: true,
      enabled: false,
      workspaceId: "default",
      lastStatus: "idle"
    };
    const webhookDisabledRoutine: RoutineDefinition = {
      id: "rtn-no-hook",
      name: "Cron Only Routine",
      prompt: "Should not run on webhook",
      scheduleCron: "0 9 * * *",
      webhookEnabled: false,
      enabled: true,
      workspaceId: "default",
      lastStatus: "idle"
    };

    await expect(engine.triggerRoutine(pausedRoutine, "webhook")).rejects.toThrow(/paused|disabled/i);
    await expect(engine.triggerRoutine(pausedRoutine, "cron")).rejects.toThrow(/paused|disabled/i);
    await expect(engine.triggerRoutine(webhookDisabledRoutine, "webhook")).rejects.toThrow(
      /webhook trigger is disabled/i
    );

    const sessionsAfterRejected = await driver.persistence.sessions.list();
    expect(sessionsAfterRejected).toHaveLength(0);

    // 显式手动触发与开启开关的 Webhook 触发应正常放行
    const validRes = await engine.triggerRoutine(
      { ...pausedRoutine, enabled: true, webhookEnabled: true },
      "webhook"
    );
    expect(validRes.sessionId).toMatch(/^sess_/);
    await waitForStatus(engine, validRes.sessionId, "idle");
  });

  it("syncs external model catalogs (models.dev + OpenRouter), degrades cleanly, and fuzzy-matches aliases", async () => {
    expect(BUILTIN_MODEL_CATALOG.length).toBeGreaterThanOrEqual(45);

    const mockDualFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("models.dev")) {
        return new Response(
          JSON.stringify({
            openai: {
              id: "openai",
              name: "OpenAI",
              models: {
                "gpt-5.1-codex": {
                  id: "gpt-5.1-codex",
                  name: "GPT-5.1 Codex",
                  reasoning: true,
                  modalities: { input: ["text", "image"], output: ["text"] },
                  limit: { context: 400_000, output: 128_000 },
                  cost: { input: 1.5, output: 12 }
                }
              }
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-5.1-codex",
              name: "OpenAI: GPT-5.1 Codex",
              context_length: 400_000,
              architecture: { input_modalities: ["text", "image"] },
              top_provider: { max_completion_tokens: 128_000 },
              supported_parameters: ["reasoning", "tools"],
              reasoning: { supported_efforts: ["minimal", "medium", "high", "xhigh"], default_effort: "high" },
              pricing: { prompt: "0.0000015", completion: "0.000012" }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const synced = await fetchExternalModelCatalog({ fetchImpl: mockDualFetch });
    expect(synced.syncStatus.status).toBe("ok");
    const codex = synced.entries.find((e) => e.id === "openai/gpt-5.1-codex");
    expect(codex).toBeDefined();
    expect(codex?.supportsVision).toBe(true);
    expect(codex?.supportsReasoning).toBe(true);
    expect(codex?.supportedReasoningEfforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(codex?.contextWindowTokens).toBe(400_000);

    // 双源不可达时自动降级到内置快照，保证条目不为空且状态准确
    const fallbackRes = await fetchExternalModelCatalog({
      fetchImpl: async () => {
        throw new Error("offline");
      }
    });
    expect(fallbackRes.syncStatus.status).toBe("error");
    expect(fallbackRes.entries.length).toBe(BUILTIN_MODEL_CATALOG.length);

    // 剥离代理前缀与日期后缀的模糊匹配
    const matches = matchCatalogModels(
      synced.entries,
      "my-relay/claude-sonnet-4-5-20250929:thinking",
      "anthropic"
    );
    expect(matches[0]?.entry.id).toBe("anthropic/claude-sonnet-4-5");
    expect(matches[0]?.score).toBeGreaterThanOrEqual(85);
  });

  it("gates reasoning/thinking params via supportsReasoning and validates/encodes vision images", async () => {
    expect(
      resolveEffectiveReasoningEffort({
        id: "m1",
        provider: "openai",
        model: "gpt-5",
        label: "GPT-5 Non-Reasoning Override",
        enabled: true,
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        reasoningEffort: "high",
        contextWindowTokens: 400_000,
        maxOutputTokens: 16_384,
        temperature: 0.2,
        fallbackModels: []
      })
    ).toBeNull();

    const nonReasoningOpenAi = createChatModel({
      id: "m1",
      provider: "openai",
      model: "gpt-5",
      label: "GPT-5",
      enabled: true,
      supportsReasoning: false,
      supportedReasoningEfforts: [],
      reasoningEffort: "high",
      contextWindowTokens: 400_000,
      maxOutputTokens: 16_384,
      temperature: 0.3,
      fallbackModels: [],
      apiKey: "sk-test"
    }) as unknown as { reasoning?: unknown; temperature?: number };
    expect(nonReasoningOpenAi.reasoning).toBeUndefined();
    expect(nonReasoningOpenAi.temperature).toBe(0.3);

    const reasoningAnthropic = createChatModel({
      id: "m2",
      provider: "anthropic",
      model: "custom-claude-alias",
      label: "Custom Claude",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium"],
      reasoningEffort: "xhigh",
      contextWindowTokens: 200_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "sk-ant"
    }) as unknown as { thinking?: { type?: string; budget_tokens?: number } };
    // xhigh 被钳制并对齐到模型支持的最高合法档位 medium (4096)
    expect(reasoningAnthropic.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });

    // max（「最高」）档位正确映射到 Anthropic / Gemini / OpenAI 推理预算
    const anthropicMax = createChatModel({
      id: "m-max-ant",
      provider: "anthropic",
      model: "claude-opus-4-1",
      label: "Claude Max",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      reasoningEffort: "max",
      contextWindowTokens: 200_000,
      maxOutputTokens: 64_000,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "sk-ant"
    }) as unknown as { thinking?: { type?: string; budget_tokens?: number } };
    expect(anthropicMax.thinking).toEqual({ type: "enabled", budget_tokens: 32_000 });

    const geminiMax = createChatModel({
      id: "m-max-gem",
      provider: "google-genai",
      model: "gemini-2.5-pro",
      label: "Gemini Max",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      reasoningEffort: "max",
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 65_536,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "gem-key"
    }) as unknown as { thinkingConfig?: { thinkingBudget?: number; includeThoughts?: boolean } };
    expect(geminiMax.thinkingConfig).toEqual({ thinkingBudget: 32_768, includeThoughts: true });

    const openAiMax = createChatModel({
      id: "m-max-oai",
      provider: "openai",
      model: "gpt-5",
      label: "GPT-5 Max",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      reasoningEffort: "max",
      contextWindowTokens: 400_000,
      maxOutputTokens: 128_000,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "sk-oai"
    }) as unknown as { reasoning?: { effort?: string } };
    expect(openAiMax.reasoning).toEqual({ effort: "high", summary: "auto" });

    // 验证 sendMessage 对 supportsVision 的拦截与多模态 image_url 构造
    const driver = createInMemoryDriver();
    const tinyPngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    driver.files.set(
      "/.tracking-harness/uploads/test-img.png",
      `[base64:image/png]\n${tinyPngB64}`
    );

    const capturedMessages: unknown[] = [];
    const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
    const streamSpy = vi
      .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
      .mockImplementation(async function* (
        this: DeterministicMockChatModel,
        messages,
        options,
        runManager
      ) {
        capturedMessages.push(messages);
        yield* origStream.call(this, messages, options, runManager);
      });

    const engine = new HarnessEngine({ driver });

    await engine.updateSettings({
      activeModelId: "prov-m::text-only",
      providers: [{ id: "prov-m", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-m::text-only",
          providerId: "prov-m",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Text Only Model",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 32_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        },
        {
          id: "prov-m::vision-ok",
          providerId: "prov-m",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Vision Model",
          enabled: true,
          supportsVision: true,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const sess = await engine.createSession({ title: "Vision Test" });
    const imgAtt = {
      id: "att-img-1",
      kind: "image" as const,
      name: "test-img.png",
      path: "/.tracking-harness/uploads/test-img.png",
      mimeType: "image/png",
      sizeBytes: 68
    };

    // 1) 不支持读图的模型直接拒绝，且会话不会卡在 running
    await expect(
      engine.sendMessage({ sessionId: sess.id, content: "Describe this", attachments: [imgAtt] })
    ).rejects.toThrow(/不支持读图能力/);
    const afterRejected = await engine.getSessionDetail(sess.id);
    expect(afterRejected.session.status).toBe("idle");
    expect(afterRejected.events.filter((e) => e.event.type === "message.user")).toHaveLength(0);

    // 2) 支持读图的模型自动编码 base64 image_url 并发送
    await engine.updateSettings({ activeModelId: "prov-m::vision-ok" });
    await engine.sendMessage({
      sessionId: sess.id,
      modelId: "prov-m::vision-ok",
      content: "Describe this",
      attachments: [imgAtt]
    });
    await waitForStatus(engine, sess.id, "idle");

    const detailOk = await engine.getSessionDetail(sess.id);
    expect(detailOk.events.some((e) => e.event.type === "message.completed")).toBe(true);
    expect(capturedMessages.length).toBeGreaterThan(0);
    const firstTurnMsgs = capturedMessages[0] as Array<{
      content: unknown;
      getType?: () => string;
      _getType?: () => string;
    }>;
    const humanMsg = firstTurnMsgs.find(
      (m) =>
        (m.getType?.() === "human" || m._getType?.() === "human") &&
        Array.isArray(m.content)
    );
    expect(humanMsg).toBeDefined();
    expect(JSON.stringify(humanMsg?.content)).toContain(`data:image/png;base64,${tinyPngB64}`);
    streamSpy.mockRestore();
  });

  it("triggers auto-compaction at autocompactThresholdRatio and executes manual session.compact (#95)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await engine.updateSettings({
      activeModelId: "prov-mock::mock-compact",
      providers: [{ id: "prov-mock", name: "Mock Offline", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::mock-compact",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Compact Window",
          enabled: true,
          supportsVision: true,
          reasoningEffort: "low",
          contextWindowTokens: 1_800,
          maxOutputTokens: 256,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      autocompactThresholdRatio: 0.45,
      autocompactBufferRatio: 0.15
    });

    // 1. 新空会话调用 compactSession 应返回 compacted: false
    const sess = await engine.createSession({ title: "Compaction Lifecycle #95" });
    const emptyCompact = await engine.compactSession({ sessionId: sess.id });
    expect(emptyCompact.compacted).toBe(false);
    expect(emptyCompact.summarizedMessages).toBe(0);

    // 2. 连续多轮大负载对话越过 autocompactThresholdRatio，应触发自动压缩事件
    const padA = "AlphaArchitectureDecision ".repeat(48);
    await engine.sendMessage({ sessionId: sess.id, content: `Turn 1: ${padA}` });
    await waitForStatus(engine, sess.id, "idle", 10_000);

    const padB = "BetaDatabaseMigrationContract ".repeat(48);
    await engine.sendMessage({ sessionId: sess.id, content: `Turn 2: ${padB}` });
    await waitForStatus(engine, sess.id, "idle", 10_000);

    const padC = "GammaVerificationFollowUp ".repeat(48);
    await engine.sendMessage({ sessionId: sess.id, content: `Turn 3: ${padC}` });
    await waitForStatus(engine, sess.id, "idle", 10_000);

    const detailAfterAuto = await engine.getSessionDetail(sess.id);
    const autoCompacted = detailAfterAuto.events.find(
      (e) => e.event.type === "context.compacted" && e.event.trigger === "auto"
    );
    expect(autoCompacted).toBeDefined();
    if (autoCompacted?.event.type === "context.compacted") {
      expect(autoCompacted.event.afterTokens).toBeLessThan(autoCompacted.event.beforeTokens);
      expect(autoCompacted.event.summarizedCount).toBeGreaterThanOrEqual(1);
    }
    expect(detailAfterAuto.context?.autocompactThresholdRatio).toBe(0.45);
    expect(detailAfterAuto.context?.thresholdTokens).toBe(810);

    // 3. 手动触发 compactSession({ focus }) 应替换为单一摘要并保留焦点、且后序回合可继续对话
    const manualRes = await engine.compactSession({
      sessionId: sess.id,
      focus: "Keep GammaVerificationContract"
    });
    expect(manualRes.compacted).toBe(true);
    expect(manualRes.afterTokens).toBeLessThan(manualRes.beforeTokens);
    expect(manualRes.summarizedMessages).toBeGreaterThanOrEqual(2);
    expect(manualRes.snapshot.autocompactThresholdRatio).toBe(0.45);

    const detailAfterManual = await engine.getSessionDetail(sess.id);
    const manualEvt = [...detailAfterManual.events]
      .reverse()
      .find((e) => e.event.type === "context.compacted" && e.event.trigger === "manual");
    expect(manualEvt).toBeDefined();
    if (manualEvt?.event.type === "context.compacted") {
      expect(manualEvt.event.focus).toBe("Keep GammaVerificationContract");
      expect(manualEvt.event.summaryPreview).toContain("Keep GammaVerificationContract");
    }

    // 压缩后仍可继续多轮对话
    await engine.sendMessage({
      sessionId: sess.id,
      content: "Turn 4 after compaction: confirm focus retained."
    });
    await waitForStatus(engine, sess.id, "idle", 10_000);
    const finalDetail = await engine.getSessionDetail(sess.id);
    const completedMsgs = finalDetail.events.filter((e) => e.event.type === "message.completed");
    expect(completedMsgs).toHaveLength(4);

    // 4. 修改 autocompactThresholdRatio / autocompactBufferRatio 后应立即同步活跃会话 context
    await engine.updateSettings({
      autocompactThresholdRatio: 0.7,
      autocompactBufferRatio: 0.25
    });
    const detailAfterSettingsUpdate = await engine.getSessionDetail(sess.id);
    expect(detailAfterSettingsUpdate.context?.autocompactThresholdRatio).toBe(0.7);
    expect(detailAfterSettingsUpdate.context?.thresholdTokens).toBe(1_260);
    const bufCat = detailAfterSettingsUpdate.context?.categories.find(
      (c) => c.key === "autocompact_buffer"
    );
    expect(bufCat?.percent).toBeCloseTo(25, 0);

    // 5. 等待用户澄清中断期间拒绝手动压缩
    const clarifySess = await engine.createSession({ title: "Compaction Mutex Session" });
    await engine.sendMessage({ sessionId: clarifySess.id, content: "[clarify] check compact guard" });
    await waitForStatus(engine, clarifySess.id, "awaiting_clarification", 8_000);
    await expect(engine.compactSession({ sessionId: clarifySess.id })).rejects.toThrow(
      /正在等待用户澄清/
    );
  }, 20_000);

  it("filters disabled skills & memories from context snapshot and next model turn, and reflects edited memory (#98)", async () => {
    const baseDriver = createInMemoryDriver();
    const skillDocs = new Map<string, string>([
      [
        "proj-skill",
        "---\nname: proj-skill\ndescription: Project workflow skill alpha\n---\n# Proj Skill\nUse project workflow."
      ],
      [
        "global-skill",
        "---\nname: global-skill\ndescription: Global workflow skill beta\n---\n# Global Skill\nUse global workflow."
      ]
    ]);
    const memoryDocs = new Map<string, string>([
      ["/memories/AGENTS.md", "PROJECT_MEMORY_TOKEN_V1: Follow strict TS conventions."],
      ["/memories/USER_AGENTS.md", "GLOBAL_MEMORY_TOKEN_V1: Prefer concise Chinese answers."]
    ]);

    const buildSkills = (): SkillSummary[] => [
      {
        id: "proj-skill",
        name: "proj-skill",
        description: "Project workflow skill alpha",
        path: "/skills/proj-skill/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: Math.ceil((skillDocs.get("proj-skill") ?? "").length / 4)
      },
      {
        id: "global-skill",
        name: "global-skill",
        description: "Global workflow skill beta",
        path: "/skills/global-skill/SKILL.md",
        scope: "global",
        enabled: true,
        tokensEstimate: Math.ceil((skillDocs.get("global-skill") ?? "").length / 4)
      }
    ];

    const buildMemories = (): MemoryFileSummary[] => [
      {
        path: "/memories/AGENTS.md",
        title: "Project AGENTS.md",
        scope: "project",
        enabled: true,
        tokensEstimate: Math.ceil((memoryDocs.get("/memories/AGENTS.md") ?? "").length / 4)
      },
      {
        path: "/memories/USER_AGENTS.md",
        title: "Global User Memory",
        scope: "global",
        enabled: true,
        tokensEstimate: Math.ceil((memoryDocs.get("/memories/USER_AGENTS.md") ?? "").length / 4)
      }
    ];

    const driver: IHarnessDriver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        listSkills: async () => buildSkills(),
        readSkillFile: async (_wsRoot, relPath) => {
          const normalized = relPath.replace(/^\/+/, "");
          const parts = normalized.replace(/^skills\//, "").split("/").filter(Boolean);
          if (parts[1] === "SKILL.md" && parts[0]) {
            return skillDocs.get(parts[0]) ?? null;
          }
          return null;
        },
        listMemoryFiles: async () => buildMemories(),
        readMemoryFile: async (_wsRoot, memoryPath) => memoryDocs.get(memoryPath) ?? null,
        writeMemoryFile: async (_wsRoot, memoryPath, content) => {
          memoryDocs.set(memoryPath, content);
          return {
            path: memoryPath,
            title: memoryPath.endsWith("USER_AGENTS.md") ? "Global User Memory" : "Project AGENTS.md",
            scope: memoryPath.endsWith("USER_AGENTS.md") ? "global" : "project",
            enabled: true,
            tokensEstimate: content ? Math.max(1, Math.ceil(content.length / 4)) : 0,
            updatedAt: new Date().toISOString()
          };
        }
      }
    };

    const capturedSystemPrompts: string[] = [];
    const recordSystemPrompt = (messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0]) => {
      const systemContent = messages
        .filter((m) => m.getType() === "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      capturedSystemPrompts.push(systemContent);
    };

    class SystemPromptProbeModel extends DeterministicMockChatModel {
      override bindTools(...args: Parameters<DeterministicMockChatModel["bindTools"]>) {
        const baseBound = super.bindTools(...args);
        const clone = new SystemPromptProbeModel({ modelName: this.modelName });
        Object.assign(clone, baseBound);
        return clone;
      }

      override async _generate(
        messages: Parameters<DeterministicMockChatModel["_generate"]>[0],
        options: Parameters<DeterministicMockChatModel["_generate"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_generate"]>[2]
      ) {
        recordSystemPrompt(messages);
        return super._generate(messages, options, runManager);
      }

      override async *_streamResponseChunks(
        messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0],
        options: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[2]
      ) {
        recordSystemPrompt(messages);
        yield* super._streamResponseChunks(messages, options, runManager);
      }
    }

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: (cfg) => new SystemPromptProbeModel({ modelName: cfg.model })
      }
    });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "Skills & Memory Toggle #98" });
    const initialDetail = await engine.getSessionDetail(session.id);
    const initialSkillsTokens =
      initialDetail.context?.categories.find((c) => c.key === "skills")?.tokens ?? 0;
    const initialMemoryTokens =
      initialDetail.context?.categories.find((c) => c.key === "memory_files")?.tokens ?? 0;
    expect(initialSkillsTokens).toBeGreaterThan(0);
    expect(initialMemoryTokens).toBeGreaterThan(0);
    expect(initialDetail.context?.skillsList).toHaveLength(2);
    expect(initialDetail.context?.memoryFilesList).toHaveLength(2);

    // 第 1 轮：全部技能与记忆均启用，模型系统提示词应包含全部内容
    await engine.sendMessage({ sessionId: session.id, content: "Turn 1: check all enabled" });
    await waitForStatus(engine, session.id, "idle");
    expect(capturedSystemPrompts[0]).toContain("proj-skill");
    expect(capturedSystemPrompts[0]).toContain("global-skill");
    expect(capturedSystemPrompts[0]).toContain("PROJECT_MEMORY_TOKEN_V1");
    expect(capturedSystemPrompts[0]).toContain("GLOBAL_MEMORY_TOKEN_V1");

    // 禁用 proj-skill 与 /memories/AGENTS.md，验证 list/context 即时同步下降
    const toggledSkill = await engine.toggleSkill("proj-skill", false);
    expect(toggledSkill.enabled).toBe(false);
    const toggledMem = await engine.toggleMemoryFile("/memories/AGENTS.md", false);
    expect(toggledMem.enabled).toBe(false);

    const afterDisable = await engine.getSessionDetail(session.id);
    const afterSkillsTokens =
      afterDisable.context?.categories.find((c) => c.key === "skills")?.tokens ?? 0;
    const afterMemoryTokens =
      afterDisable.context?.categories.find((c) => c.key === "memory_files")?.tokens ?? 0;
    expect(afterSkillsTokens).toBeLessThan(initialSkillsTokens);
    expect(afterMemoryTokens).toBeLessThan(initialMemoryTokens);
    expect(afterDisable.context?.skillsList.map((s) => s.id)).toEqual(["global-skill"]);
    expect(afterDisable.context?.memoryFilesList.map((m) => m.id)).toEqual([
      "/memories/USER_AGENTS.md"
    ]);

    // 验证列表接口仍返回全部条目并带 enabled 标记，且即使禁用了技能也能通过预览接口查看 SKILL.md
    const listedSkills = await engine.listSkills();
    expect(listedSkills.find((s) => s.id === "proj-skill")?.enabled).toBe(false);
    expect((await engine.readSkillFile({ id: "proj-skill" })).content).toContain("# Proj Skill");

    // 第 2 轮（同一会话）：禁用项不得再注入给模型
    await engine.sendMessage({ sessionId: session.id, content: "Turn 2: disabled omitted" });
    await waitForStatus(engine, session.id, "idle");
    expect(capturedSystemPrompts[1]).not.toContain("proj-skill");
    expect(capturedSystemPrompts[1]).toContain("global-skill");
    expect(capturedSystemPrompts[1]).not.toContain("PROJECT_MEMORY_TOKEN_V1");
    expect(capturedSystemPrompts[1]).toContain("GLOBAL_MEMORY_TOKEN_V1");

    // 在线编辑保存启用的 /memories/USER_AGENTS.md，验证 Token 更新及第 3 轮模型收到新内容
    const editedMemContent =
      "GLOBAL_MEMORY_TOKEN_V2_EDITED: Always include regression tests and static DDL notes when editing.";
    const savedMem = await engine.writeMemoryFile("/memories/USER_AGENTS.md", editedMemContent);
    expect(savedMem.tokensEstimate).toBe(Math.ceil(editedMemContent.length / 4));
    const afterEdit = await engine.getSessionDetail(session.id);
    const editedMemoryTokens =
      afterEdit.context?.categories.find((c) => c.key === "memory_files")?.tokens ?? 0;
    expect(editedMemoryTokens).toBeGreaterThan(afterMemoryTokens);

    await engine.sendMessage({ sessionId: session.id, content: "Turn 3: edited memory" });
    await waitForStatus(engine, session.id, "idle");
    expect(capturedSystemPrompts[2]).toContain("GLOBAL_MEMORY_TOKEN_V2_EDITED");
    expect(capturedSystemPrompts[2]).not.toContain("GLOBAL_MEMORY_TOKEN_V1");

    // 全部禁用后，第 4 轮模型提示词不再包含任何技能或记忆，且 context 中两类占用归零
    await engine.toggleSkill("global-skill", false);
    await engine.toggleMemoryFile("/memories/USER_AGENTS.md", false);
    const afterDisableAll = await engine.getSessionDetail(session.id);
    expect(
      afterDisableAll.context?.categories.find((c) => c.key === "skills")?.tokens
    ).toBe(0);
    expect(
      afterDisableAll.context?.categories.find((c) => c.key === "memory_files")?.tokens
    ).toBe(0);

    await engine.sendMessage({ sessionId: session.id, content: "Turn 4: all disabled" });
    await waitForStatus(engine, session.id, "idle");
    expect(capturedSystemPrompts[3]).not.toContain("global-skill");
    expect(capturedSystemPrompts[3]).not.toContain("GLOBAL_MEMORY_TOKEN_V2_EDITED");
  }, 20_000);

  it("#99 HarnessEngine.searchSessions 支持内存驱动回退全文检索与范围过滤", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const s1 = await engine.createSession({ title: "Memory Fallback Alpha" });
    await engine.sendMessage({
      sessionId: s1.id,
      content: "[artifact] Verify InMemoryArtifactToken99"
    });
    await waitForStatus(engine, s1.id, "idle");

    const s2 = await engine.createSession({ title: "Memory Fallback Beta" });
    await engine.sendMessage({
      sessionId: s2.id,
      content: "Discuss regular workspace topic"
    });
    await waitForStatus(engine, s2.id, "idle");

    const allHits = await engine.searchSessions({ query: "InMemoryArtifactToken99" });
    expect(allHits.total).toBe(1);
    expect(allHits.items[0]?.sessionId).toBe(s1.id);
    expect(allHits.items[0]?.hitKind).toBe("artifact");

    const msgHits = await engine.searchSessions({
      query: "InMemoryArtifactToken99",
      scope: "messages"
    });
    expect(msgHits.total).toBe(1);
    expect(msgHits.items[0]?.hitKind).toBe("user_message");
  });

  it("#101 记录回合 LangGraph checkpoint_id，并支持 editAndResend、regenerate、forkSession 与两种模式 rewindSession", async () => {
    const { MemorySaver } = await import("@langchain/langgraph");
    const checkpointer = new MemorySaver();
    const baseDriver = createInMemoryDriver();
    const driver: IHarnessDriver = {
      ...baseDriver,
      persistence: {
        ...baseDriver.persistence,
        checkpointer
      }
    };

    // 预置一个既有工作区文件，验证修改已有文件后还原能恢复原始内容，而新建文件会被删除
    await driver.fs.write("/base-file.txt", "BASE_V0\n");

    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "Checkpoint & Rewind Core" });

    // 第 1 回合：修改既有文件 /base-file.txt
    await engine.sendMessage({
      sessionId: session.id,
      content: "[write:/base-file.txt] turn one initial"
    });
    await waitForStatus(engine, session.id, "idle");

    // 第 2 回合：创建新文件 /turn2-created.txt
    await engine.sendMessage({
      sessionId: session.id,
      content: "[write:/turn2-created.txt] turn two created"
    });
    await waitForStatus(engine, session.id, "idle");

    const afterTwoTurns = await engine.getSessionDetail(session.id);
    expect(afterTwoTurns.checkpoints).toHaveLength(2);
    const cp1 = afterTwoTurns.checkpoints![0]!;
    const cp2 = afterTwoTurns.checkpoints![1]!;
    expect(cp1.userMessageId).toBeTruthy();
    expect(cp1.assistantMessageId).toBeTruthy();
    expect(cp2.parentCheckpointId).toBeTruthy();
    expect(await driver.fs.exists("/turn2-created.txt")).toBe(true);

    // 验证 LangGraph Checkpointer 已真实持久化两回合历史
    const tupleAfterTwo = await checkpointer.getTuple({
      configurable: { thread_id: session.id, checkpoint_ns: "" }
    });
    expect(tupleAfterTwo).toBeTruthy();
    const lcMsgsTwo = Array.isArray(tupleAfterTwo?.checkpoint.channel_values?.messages)
      ? tupleAfterTwo!.checkpoint.channel_values.messages
      : [];
    expect(lcMsgsTwo.some((m) => String((m as { content?: unknown }).content).includes("turn two created"))).toBe(true);

    // 1. 回退到 cp1 并选择「仅回退对话」(restoreFiles: false)：保留 /turn2-created.txt
    const chatOnlyRewind = await engine.rewindSession({
      sessionId: session.id,
      checkpointId: cp1.checkpointId,
      restoreFiles: false
    });
    expect(chatOnlyRewind.rewound).toBe(true);
    expect(chatOnlyRewind.restoredFiles).toEqual([]);
    expect(await driver.fs.exists("/turn2-created.txt")).toBe(true);
    expect(chatOnlyRewind.detail.checkpoints).toHaveLength(1);
    expect(
      chatOnlyRewind.detail.events.some(
        (e) => e.event.type === "message.user" && e.event.content.includes("turn two created")
      )
    ).toBe(false);

    // 验证 Checkpointer 已同步回退到第 1 回合
    const tupleAfterChatOnlyRewind = await checkpointer.getTuple({
      configurable: { thread_id: session.id, checkpoint_ns: "" }
    });
    const lcMsgsAfterRewind1 = Array.isArray(tupleAfterChatOnlyRewind?.checkpoint.channel_values?.messages)
      ? tupleAfterChatOnlyRewind!.checkpoint.channel_values.messages
      : [];
    expect(
      lcMsgsAfterRewind1.some((m) => String((m as { content?: unknown }).content).includes("turn two created"))
    ).toBe(false);
    expect(
      lcMsgsAfterRewind1.some((m) => String((m as { content?: unknown }).content).includes("turn one initial"))
    ).toBe(true);

    // 2. 分叉第 1 回合（forkSession）：生成独立新会话并克隆 Checkpointer 状态
    const forked = await engine.forkSession({
      sessionId: session.id,
      checkpointId: cp1.checkpointId,
      title: "Forked Branch"
    });
    expect(forked.session.title).toBe("Forked Branch");
    expect(forked.detail.checkpoints).toHaveLength(1);
    const forkedTuple = await checkpointer.getTuple({
      configurable: { thread_id: forked.session.id, checkpoint_ns: "" }
    });
    expect(forkedTuple).toBeTruthy();

    await engine.sendMessage({ sessionId: forked.session.id, content: "fork branch follow-up" });
    await waitForStatus(engine, forked.session.id, "idle");
    const forkedAfter = await engine.getSessionDetail(forked.session.id);
    expect(forkedAfter.checkpoints).toHaveLength(2);
    // 主会话不应受分叉新回合污染
    expect((await engine.getSessionDetail(session.id)).checkpoints).toHaveLength(1);

    // 3. 在主会话再次写入 /turn2-restore.txt，并测试「回退并还原该回合文件变更」(restoreFiles: true)
    await engine.sendMessage({
      sessionId: session.id,
      content: "[write:/turn2-restore.txt] turn two revertible"
    });
    await waitForStatus(engine, session.id, "idle");
    expect(await driver.fs.exists("/turn2-restore.txt")).toBe(true);

    const rewindWithFiles = await engine.rewindSession({
      sessionId: session.id,
      checkpointId: cp1.checkpointId,
      restoreFiles: true
    });
    expect(rewindWithFiles.restoredFiles).toContain("/turn2-restore.txt");
    expect(await driver.fs.exists("/turn2-restore.txt")).toBe(false);

    // 4. 测试 editAndResendMessage（带 restoreFiles: true 还原既有 /base-file.txt 后以新提示词重跑）
    await engine.editAndResendMessage({
      sessionId: session.id,
      messageId: cp1.userMessageId!,
      content: "edited turn one plain question",
      restoreFiles: true
    });
    await waitForStatus(engine, session.id, "idle");

    expect(await driver.fs.read("/base-file.txt")).toBe("BASE_V0\n");
    const afterEdit = await engine.getSessionDetail(session.id);
    expect(afterEdit.checkpoints).toHaveLength(1);
    const editedUserEvents = afterEdit.events.filter((e) => e.event.type === "message.user");
    expect(editedUserEvents).toHaveLength(1);
    expect(editedUserEvents[0]?.event.type === "message.user" && editedUserEvents[0].event.content).toBe(
      "edited turn one plain question"
    );

    // 验证 Checkpointer 严格反映编辑后的消息历史
    const tupleAfterEdit = await checkpointer.getTuple({
      configurable: { thread_id: session.id, checkpoint_ns: "" }
    });
    const lcMsgsAfterEdit = Array.isArray(tupleAfterEdit?.checkpoint.channel_values?.messages)
      ? tupleAfterEdit!.checkpoint.channel_values.messages
      : [];
    expect(
      lcMsgsAfterEdit.some((m) =>
        String((m as { content?: unknown }).content).includes("edited turn one plain question")
      )
    ).toBe(true);
    expect(
      lcMsgsAfterEdit.some((m) => String((m as { content?: unknown }).content).includes("turn one initial"))
    ).toBe(false);

    // 5. 测试 regenerateMessage：保持用户消息不变，生成新检查点
    const prevCpId = afterEdit.checkpoints![0]!.checkpointId;
    const prevAstMsgId = afterEdit.checkpoints![0]!.assistantMessageId!;
    await engine.regenerateMessage({
      sessionId: session.id,
      messageId: prevAstMsgId,
      userMessageId: cp1.userMessageId!
    });
    await waitForStatus(engine, session.id, "idle");

    const afterRegen = await engine.getSessionDetail(session.id);
    expect(afterRegen.checkpoints).toHaveLength(1);
    expect(afterRegen.checkpoints![0]!.checkpointId).not.toBe(prevCpId);
  }, 20_000);

  it("supports apiKeyEnv for local provider model discovery and chat without storing plaintext apiKey (#104)", async () => {
    const seenAuthHeaders: string[] = [];
    const server = http.createServer((req, res) => {
      const auth = String(req.headers.authorization ?? "");
      seenAuthHeaders.push(auth);
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        if (req.method === "GET" && req.url?.includes("/models")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "env-gpt-test" }] }));
          return;
        }
        const parsed = JSON.parse(raw || "{}") as { stream?: boolean };
        if (parsed.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-env-1",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "env-gpt-test",
              choices: [{ index: 0, delta: { role: "assistant", content: "Env key ok" }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-env-1",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "env-gpt-test",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
            })}\n\n`
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-env-1",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: "env-gpt-test",
            choices: [
              { index: 0, message: { role: "assistant", content: "Env key ok" }, finish_reason: "stop" }
            ],
            usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 }
          })
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          envLookup: (key) => (key === "TH_TEST_ENV_KEY" ? "sk-env-secret-104" : undefined)
        }
      });

      await engine.updateSettings({
        providers: [
          {
            id: "prov-env-local",
            name: "Local Env Provider",
            type: "openai",
            baseUrl,
            apiKeyEnv: "TH_TEST_ENV_KEY",
            enabled: true,
            scope: "local",
            managed: false
          }
        ],
        models: [
          {
            id: "prov-env-local::env-gpt-test",
            providerId: "prov-env-local",
            provider: "openai",
            model: "env-gpt-test",
            label: "Env GPT Test",
            enabled: true,
            reasoningEffort: "low",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4_096,
            temperature: 0.2,
            fallbackModels: [],
            scope: "local",
            managed: false
          }
        ],
        activeModelId: "prov-env-local::env-gpt-test"
      });

      const persisted = await driver.persistence.settings.get();
      expect(persisted?.providers[0]?.apiKey).toBeUndefined();
      expect(persisted?.providers[0]?.apiKeyEnv).toBe("TH_TEST_ENV_KEY");
      expect(JSON.stringify(persisted)).not.toContain("sk-env-secret-104");

      const discovered = await engine.fetchProviderModels({ providerId: "prov-env-local" });
      expect(discovered.models.map((m) => m.model)).toEqual(["env-gpt-test"]);
      expect(seenAuthHeaders[0]).toBe("Bearer sk-env-secret-104");

      const session = await engine.createSession({ title: "Env Key Session" });
      await engine.sendMessage({ sessionId: session.id, content: "Hello via env key" });
      await waitForStatus(engine, session.id, "idle");

      const detail = await engine.getSessionDetail(session.id);
      const completed = detail.events.find((e) => e.event.type === "message.completed");
      expect(completed?.event.type === "message.completed" && completed.event.content).toContain("Env key ok");
      expect(seenAuthHeaders.some((h) => h === "Bearer sk-env-secret-104")).toBe(true);

      await expect(
        engine.fetchProviderModels({ type: "openai", baseUrl, apiKeyEnv: "TH_UNSET_ENV_VAR" })
      ).rejects.toThrow(/TH_UNSET_ENV_VAR/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  it("blocks remote takeover and control claims when defaultAllowRemoteControl is disabled (#210)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const initialSettings = await engine.getSettings();
    expect(initialSettings.worktreePreferences?.defaultAllowRemoteControl).toBe(true);

    const updatedSettings = await engine.updateSettings({
      worktreePreferences: { defaultAllowRemoteControl: false }
    });
    expect(updatedSettings.worktreePreferences?.defaultAllowRemoteControl).toBe(false);

    const session = await engine.createSession({ title: "No Remote Control Session" });

    await engine.sendMessage({
      sessionId: session.id,
      content: "[slow-tool:1500] 关闭远程接管核心单测",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "running");

    const runningDetail = await engine.getSessionDetail(session.id);
    const listedSessions = await engine.listSessions();
    const listedTarget = listedSessions.find((item) => item.id === session.id);

    expect(runningDetail.session.control?.controllerClientId).toBe("client-a");
    expect(runningDetail.session.control?.allowRemoteControl).toBe(false);
    expect(runningDetail.session.control?.controlEpoch).toBe(1);
    expect(listedTarget?.control?.controllerClientId).toBe("client-a");
    expect(listedTarget?.control?.allowRemoteControl).toBe(false);
    expect(listedTarget?.control?.controlEpoch).toBe(1);

    const initialControlEvents = runningDetail.events.filter(
      (e) => e.event.type === "control.transferred"
    );
    expect(initialControlEvents).toHaveLength(1);
    expect(initialControlEvents[0]?.event).toMatchObject({
      type: "control.transferred",
      controllerClientId: "client-a",
      controlEpoch: 1,
      allowRemoteControl: false
    });

    const deniedMsg = "该会话未开启远程接管，无法从其他窗口接手。";
    await expect(
      engine.takeoverSessionControl({
        sessionId: session.id,
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.steerTurn(session.id, "非法跨窗纠偏", {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.abortRun(session.id, {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);

    const afterDenyDetail = await engine.getSessionDetail(session.id);
    expect(afterDenyDetail.session.status).toBe("running");
    expect(afterDenyDetail.session.control?.controllerClientId).toBe("client-a");
    expect(afterDenyDetail.session.control?.controlEpoch).toBe(1);
    expect(afterDenyDetail.session.control?.allowRemoteControl).toBe(false);
    expect(
      afterDenyDetail.events.filter((e) => e.event.type === "control.transferred")
    ).toHaveLength(1);

    // 原控制器仍保有控制权且可正常纠偏完成
    const selfCheck = await engine.takeoverSessionControl({
      sessionId: session.id,
      clientId: "client-a"
    });
    expect(selfCheck.takenOver).toBe(false);
    expect(selfCheck.control.controlEpoch).toBe(1);
    expect(selfCheck.control.allowRemoteControl).toBe(false);

    const steerRes = await engine.steerTurn(session.id, "原设备合法纠偏", {
      clientId: "client-a"
    });
    expect(steerRes.queued).toBe(true);

    await waitForStatus(engine, session.id, "idle", 10_000);
    const finishedDetail = await engine.getSessionDetail(session.id);
    const completedMsgs = finishedDetail.events
      .map((e) => e.event)
      .filter(
        (ev): ev is Extract<HarnessEvent, { type: "message.completed" }> =>
          ev.type === "message.completed"
      );
    expect(completedMsgs[completedMsgs.length - 1]?.content).toContain("原设备合法纠偏");
    expect(completedMsgs[completedMsgs.length - 1]?.content).not.toContain("非法跨窗纠偏");

    // 回到 idle 后第二客户端仍无法在未开放接管的会话上发送消息或抢权
    await expect(
      engine.sendMessage({
        sessionId: session.id,
        content: "空窗期跨窗口发送",
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    expect((await engine.getSessionDetail(session.id)).session.control?.controlEpoch).toBe(1);

    // 模拟冷启动重建引擎后从事件流恢复 allowRemoteControl === false，仍拒绝第二设备接管
    const recoveredEngine = new HarnessEngine({ driver });
    await expect(
      recoveredEngine.takeoverSessionControl({
        sessionId: session.id,
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    const recoveredDetail = await recoveredEngine.getSessionDetail(session.id);
    expect(recoveredDetail.session.control?.allowRemoteControl).toBe(false);
    expect(recoveredDetail.session.control?.controlEpoch).toBe(1);
  }, 20_000);

  it("allows another client to resume or abort awaiting_takeover when allowRemoteControl is disabled without opening running takeover (#211)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    await engine.updateSettings({
      worktreePreferences: { defaultAllowRemoteControl: false }
    });

    const session = await engine.createSession({ title: "Closed Remote Takeover Handoff" });

    // 1. 设备 A 发起并触发验证码 Human Takeover，策略关闭远程接管
    await engine.sendMessage({
      sessionId: session.id,
      content: "[takeover] 远程接管关闭下的人工接管交还",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "awaiting_takeover");

    const awaitingDetail = await engine.getSessionDetail(session.id);
    expect(awaitingDetail.session.control?.controllerClientId).toBe("client-a");
    expect(awaitingDetail.session.control?.controlEpoch).toBe(1);
    expect(awaitingDetail.session.control?.allowRemoteControl).toBe(false);

    const req1 = awaitingDetail.events.find((e) => e.event.type === "takeover.requested");
    expect(req1?.event.type).toBe("takeover.requested");
    const interrupt1Id = req1?.event.type === "takeover.requested" ? req1.event.interruptId : "";

    // awaiting_takeover 期间其他非人工接管动作仍严格受 allowRemoteControl=false 拒绝
    const deniedMsg = "该会话未开启远程接管，无法从其他窗口接手。";
    await expect(
      engine.takeoverSessionControl({
        sessionId: session.id,
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.steerTurn(session.id, "非法纠偏211", {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.abortRun(session.id, {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);

    // 2. 设备 B 直接交还（resumed）必须成功，且不转移会话控制权、不递增 controlEpoch
    const resumedRes = await engine.resumeTakeover({
      sessionId: session.id,
      interruptId: interrupt1Id,
      resolution: "resumed",
      note: "设备 B 完成人机验证",
      clientId: "client-b",
      deviceLabel: "设备 B"
    });
    expect(resumedRes.resumed).toBe(true);
    await waitForStatus(engine, session.id, "idle");

    const afterResume = await engine.getSessionDetail(session.id);
    expect(afterResume.session.control?.controllerClientId).toBe("client-a");
    expect(afterResume.session.control?.controlEpoch).toBe(1);
    expect(afterResume.session.control?.allowRemoteControl).toBe(false);
    expect(afterResume.events.filter((e) => e.event.type === "control.transferred")).toHaveLength(1);
    expect(
      afterResume.events.some(
        (e) =>
          e.event.type === "takeover.resolved" &&
          e.event.interruptId === interrupt1Id &&
          e.event.resolution === "resumed"
      )
    ).toBe(true);

    // 3. 设备 A 再次触发登录接管，设备 B 取消接管（aborted）同样必须成功
    await engine.sendMessage({
      sessionId: session.id,
      content: "[takeover:login] 远程接管关闭下的登录墙取消",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "awaiting_takeover");

    const detail2 = await engine.getSessionDetail(session.id);
    const req2 = [...detail2.events].reverse().find((e) => e.event.type === "takeover.requested");
    expect(req2?.event.type).toBe("takeover.requested");
    const interrupt2Id = req2?.event.type === "takeover.requested" ? req2.event.interruptId : "";

    const abortedRes = await engine.resumeTakeover({
      sessionId: session.id,
      interruptId: interrupt2Id,
      resolution: "aborted",
      clientId: "client-b",
      deviceLabel: "设备 B"
    });
    expect(abortedRes.resumed).toBe(true);
    await waitForStatus(engine, session.id, "idle");

    const afterAbort = await engine.getSessionDetail(session.id);
    const resolvedAbort = [...afterAbort.events]
      .reverse()
      .find((e) => e.event.type === "takeover.resolved");
    expect(
      resolvedAbort?.event.type === "takeover.resolved" ? resolvedAbort.event.resolution : ""
    ).toBe("aborted");
    const toolDone = [...afterAbort.events]
      .reverse()
      .find((e) => e.event.type === "tool.completed" && e.event.toolName === "browser_request_takeover");
    expect(toolDone?.event.type === "tool.completed" ? toolDone.event.result : "").toContain(
      "takeover_aborted"
    );
    expect(afterAbort.session.control?.controllerClientId).toBe("client-a");
    expect(afterAbort.session.control?.controlEpoch).toBe(1);
    expect(afterAbort.session.control?.allowRemoteControl).toBe(false);

    // 4. 运行态仍严格禁止第二设备远程抢权
    await engine.sendMessage({
      sessionId: session.id,
      content: "[slow-tool:800] 确认运行中仍禁止远程抢权",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "running");

    await expect(
      engine.takeoverSessionControl({
        sessionId: session.id,
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.steerTurn(session.id, "运行态非法纠偏211", {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);
    await expect(
      engine.abortRun(session.id, {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(deniedMsg);

    await waitForStatus(engine, session.id, "idle", 10_000);
  }, 20_000);

  it("allows original device to reclaim control from second device and enforces mutual exclusion across running and awaiting_approval (#212)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    await engine.updateSettings({
      worktreePreferences: { defaultAllowRemoteControl: true }
    });

    const session = await engine.createSession({ title: "Reclaim Mutex Session 212" });

    // 1. 设备 A 发起运行中任务（epoch 1）
    await engine.sendMessage({
      sessionId: session.id,
      content: "[slow-tool:2000] 原设备收回控制权核心单测",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, session.id, "running");

    // 2. 设备 B 接管控制权（epoch 2）
    const takeoverB = await engine.takeoverSessionControl({
      sessionId: session.id,
      clientId: "client-b",
      deviceLabel: "设备 B"
    });
    expect(takeoverB.takenOver).toBe(true);
    expect(takeoverB.control.controllerClientId).toBe("client-b");
    expect(takeoverB.control.controlEpoch).toBe(2);

    // 3. 设备 A 收回控制权（epoch 3）
    const reclaimA = await engine.takeoverSessionControl({
      sessionId: session.id,
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    expect(reclaimA.takenOver).toBe(true);
    expect(reclaimA.control.controllerClientId).toBe("client-a");
    expect(reclaimA.control.controlEpoch).toBe(3);
    expect(reclaimA.previousController?.controllerClientId).toBe("client-b");

    // 重复收回幂等，epoch 不再递增
    const idempotentA = await engine.takeoverSessionControl({
      sessionId: session.id,
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    expect(idempotentA.takenOver).toBe(false);
    expect(idempotentA.control.controlEpoch).toBe(3);

    // 4. 失权设备 B 的纠偏、中止与发送均被拒绝且 epoch 保持 3
    const mutexMsg = "当前会话正由其他设备控制，请先接管此会话后再操作。";
    await expect(
      engine.steerTurn(session.id, "失权设备非法纠偏212", {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(mutexMsg);
    await expect(
      engine.abortRun(session.id, {
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(mutexMsg);
    await expect(
      engine.sendMessage({
        sessionId: session.id,
        content: "失权设备运行中非法发送212",
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow("当前回合仍在运行，请等待完成或先停止后再发送新消息。");

    const afterReclaimDetail = await engine.getSessionDetail(session.id);
    expect(afterReclaimDetail.session.control?.controllerClientId).toBe("client-a");
    expect(afterReclaimDetail.session.control?.controlEpoch).toBe(3);
    const controlEvents = afterReclaimDetail.events.filter((e) => e.event.type === "control.transferred");
    expect(controlEvents).toHaveLength(3);
    expect(controlEvents[2]?.event).toMatchObject({
      type: "control.transferred",
      controllerClientId: "client-a",
      previousControllerClientId: "client-b",
      controlEpoch: 3
    });

    // 5. 设备 A 发送纠偏成功并完成回合，结果含 A 纠偏、不含 B 非法纠偏
    const steerA = await engine.steerTurn(session.id, "原设备收回后合法纠偏212", {
      clientId: "client-a"
    });
    expect(steerA.queued).toBe(true);
    await waitForStatus(engine, session.id, "idle", 10_000);

    const finishedDetail = await engine.getSessionDetail(session.id);
    const completedMsgs = finishedDetail.events
      .map((e) => e.event)
      .filter(
        (ev): ev is Extract<HarnessEvent, { type: "message.completed" }> =>
          ev.type === "message.completed"
      );
    expect(completedMsgs[completedMsgs.length - 1]?.content).toContain("原设备收回后合法纠偏212");
    expect(completedMsgs[completedMsgs.length - 1]?.content).not.toContain("失权设备非法纠偏212");

    // 6. awaiting_approval 下往返收回控制权：B 接管 -> A 收回 -> B 审批被拒 -> A 审批完成
    const approvalSess = await engine.createSession({
      title: "Reclaim Approval Mutex 212",
      permissionMode: "ask"
    });
    await engine.sendMessage({
      sessionId: approvalSess.id,
      content: "[write:/reclaim-212.txt] 原设备收回审批验证",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    await waitForStatus(engine, approvalSess.id, "awaiting_approval");

    const approvalDetail = await engine.getSessionDetail(approvalSess.id);
    const approvalReq = approvalDetail.events.find((e) => e.event.type === "approval.requested");
    expect(approvalReq?.event.type).toBe("approval.requested");
    const interruptId =
      approvalReq?.event.type === "approval.requested" ? approvalReq.event.interruptId : "";

    const approvalTakeoverB = await engine.takeoverSessionControl({
      sessionId: approvalSess.id,
      clientId: "client-b",
      deviceLabel: "设备 B"
    });
    expect(approvalTakeoverB.control.controlEpoch).toBe(2);

    const approvalReclaimA = await engine.takeoverSessionControl({
      sessionId: approvalSess.id,
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    expect(approvalReclaimA.takenOver).toBe(true);
    expect(approvalReclaimA.control.controllerClientId).toBe("client-a");
    expect(approvalReclaimA.control.controlEpoch).toBe(3);

    await expect(
      engine.resumeApproval({
        sessionId: approvalSess.id,
        interruptId,
        decision: "reject",
        clientId: "client-b",
        deviceLabel: "设备 B"
      })
    ).rejects.toThrow(mutexMsg);

    const approveRes = await engine.resumeApproval({
      sessionId: approvalSess.id,
      interruptId,
      decision: "approve",
      clientId: "client-a",
      deviceLabel: "设备 A"
    });
    expect(approveRes.resumed).toBe(true);
    await waitForStatus(engine, approvalSess.id, "idle", 10_000);
    expect(driver.files.get("/reclaim-212.txt")).toContain("原设备收回审批验证");
  }, 25_000);
});

async function startLocalStreamableMcpStub(requiredAuthHeader?: string) {
  const seenAuthHeaders: string[] = [];
  const server = http.createServer((req, res) => {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    seenAuthHeaders.push(auth);
    if (requiredAuthHeader && auth !== requiredAuthHeader) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if (req.method === "GET") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const msg = raw ? (JSON.parse(raw) as { id?: number | string | null; method?: string }) : {};
      if (msg.method === "notifications/initialized" || msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "local-stub-mcp", version: "1.0.0" }
            }
          })
        );
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [
                {
                  name: "ping_docs",
                  description: "Look up local stub documentation",
                  inputSchema: {
                    type: "object",
                    properties: { query: { type: "string" } },
                    required: ["query"]
                  }
                }
              ]
            }
          })
        );
        return;
      }
      if (msg.method === "tools/call") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: "pong-docs" }] }
          })
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    seenAuthHeaders,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

describe("MCP env/headers redaction, connection test, sandbox policy & plugin engine (#102)", () => {
  it("persists MCP headers/env securely, preserves secrets across masked updates, tests live tools, and scrubs errors", async () => {
    const mcpStub = await startLocalStreamableMcpStub("Bearer mcp-secret-token-xyz");
    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver });
      await enableMockProviderAndModel(engine);

      const initialServer: McpServerConfig = {
        id: "stub-docs",
        name: "Stub Docs",
        transport: "streamable_http",
        url: mcpStub.url,
        headers: {
          Authorization: "Bearer mcp-secret-token-xyz",
          "X-Workspace": "alpha"
        },
        enabled: true,
        toolCount: 0
      };

      const savedClientView = await engine.updateSettings({
        mcpServers: [initialServer]
      });
      // getSettings/updateSettings 对客户端回传掩码后的敏感 header，非敏感头原样保留 (@author ding.shichen)
      expect(savedClientView.mcpServers[0]?.headers?.Authorization).not.toContain("mcp-secret-token-xyz");
      expect(savedClientView.mcpServers[0]?.headers?.["X-Workspace"]).toBe("alpha");

      // 客户端仅编辑 description 并回传掩码后的 mcpServers，原有明文 secret 不得被覆盖 (@author ding.shichen)
      await engine.updateSettings({
        mcpServers: savedClientView.mcpServers.map((s) => ({ ...s, description: "Updated desc" }))
      });

      const testOk = await engine.testMcpServer({ id: "stub-docs" });
      expect(testOk.ok).toBe(true);
      expect(testOk.toolCount).toBe(1);
      expect(testOk.tools.map((t) => t.name)).toEqual(["ping_docs"]);
      expect(mcpStub.seenAuthHeaders).toContain("Bearer mcp-secret-token-xyz");

      const afterTestSettings = await engine.getSettings();
      expect(afterTestSettings.mcpServers[0]?.toolCount).toBe(1);
      expect(afterTestSettings.mcpServers[0]?.lastTestStatus).toBe("ok");

      // 连接失败时错误信息必须对 env/headers 敏感值脱敏 (@author ding.shichen)
      const failTest = await engine.testMcpServer({
        server: {
          id: "bad-remote",
          name: "Bad Remote",
          transport: "streamable_http",
          url: "http://127.0.0.1:1/sk-secret-probe-999",
          headers: { Authorization: "sk-secret-probe-999" },
          enabled: false,
          toolCount: 0
        }
      });
      expect(failTest.ok).toBe(false);
      expect(failTest.error ?? "").not.toContain("sk-secret-probe-999");
    } finally {
      await mcpStub.close();
    }
  });

  it("enforces cloud sandbox MCP security policy when updating, toggling, or testing connectors", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({
      driver,
      mcpSecurityPolicy: {
        allowCustomMcpInSandbox: false,
        allowedTransports: ["streamable_http"],
        allowedStdioCommands: [],
        blockedStdioCommands: ["bash", "sh"],
        allowedRemoteHostPatterns: ["127.0.0.1"]
      }
    });

    await expect(
      engine.updateSettings({
        mcpServers: [
          {
            id: "custom-unlisted",
            name: "Custom",
            transport: "streamable_http",
            url: "https://evil.example.com/mcp",
            enabled: true,
            toolCount: 0
          }
        ]
      })
    ).rejects.toThrow(/组织沙箱策略/);

    await expect(
      engine.testMcpServer({
        server: {
          id: "catalog_blocked_transport",
          templateId: "org_local",
          name: "Org Stdio",
          transport: "stdio",
          command: "npx",
          enabled: true,
          toolCount: 0
        }
      })
    ).resolves.toMatchObject({
      ok: false,
      toolCount: 0,
      error: expect.stringMatching(/已禁用\s*"stdio"\s*传输协议/)
    });

    await engine.updateSettings({
      mcpServers: [
        {
          id: "disabled-unlisted",
          name: "Disabled Unlisted",
          transport: "streamable_http",
          url: "https://evil.example.com/mcp",
          enabled: false,
          toolCount: 0
        }
      ]
    });
    await expect(engine.toggleMcpServer("disabled-unlisted", true)).rejects.toThrow(
      /组织沙箱策略/
    );
  });

  it("synchronizes plugin skills + MCP servers across engine assembly, shared-item protection, and ContextSnapshot", async () => {
    const mcpStub = await startLocalStreamableMcpStub("Bearer plugin-mcp-token");
    try {
      const skillDocs = new Map<string, string>([
        ["docs-skill", "---\nname: docs-skill\ndescription: Docs helper\n---\nPLUGIN_SKILL_PROMPT_TOKEN"],
        ["core-skill", "---\nname: core-skill\ndescription: Core helper\n---\nCORE_SKILL_PROMPT_TOKEN"]
      ]);
      const baseDriver = createInMemoryDriver();
      const driver: IHarnessDriver = {
        ...baseDriver,
        env: {
          ...baseDriver.env,
          listSkills: async () => [
            {
              id: "docs-skill",
              name: "docs-skill",
              description: "Docs helper",
              path: "/skills/docs-skill/SKILL.md",
              scope: "project",
              enabled: true,
              tokensEstimate: 40
            },
            {
              id: "core-skill",
              name: "core-skill",
              description: "Core helper",
              path: "/skills/core-skill/SKILL.md",
              scope: "global",
              enabled: true,
              tokensEstimate: 40
            }
          ],
          readSkillFile: async (_wsRoot, relPath) => {
            const normalized = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
            const name = normalized.split("/").filter(Boolean)[0] ?? "";
            return skillDocs.get(name) ?? null;
          }
        }
      };

      const capturedPrompts: string[] = [];
      class ProbeModel extends DeterministicMockChatModel {
        override bindTools(...args: Parameters<DeterministicMockChatModel["bindTools"]>) {
          const bound = super.bindTools(...args);
          const clone = new ProbeModel({ modelName: this.modelName });
          Object.assign(clone, bound);
          return clone;
        }

        override async *_streamResponseChunks(
          messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0],
          options: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[1],
          runManager?: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[2]
        ) {
          capturedPrompts.push(
            messages
              .filter((m) => m.getType() === "system")
              .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
              .join("\n")
          );
          yield* super._streamResponseChunks(messages, options, runManager);
        }
      }

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          mockModelFactory: (cfg) => new ProbeModel({ modelName: cfg.model })
        }
      });
      await enableMockProviderAndModel(engine);

      const docsMcp: McpServerConfig = {
        id: "stub-docs",
        name: "Stub Docs",
        transport: "streamable_http",
        url: mcpStub.url,
        headers: { Authorization: "Bearer plugin-mcp-token" },
        enabled: false,
        toolCount: 0
      };
      const docsPlugin: PluginConfig = {
        id: "plugin-docs-suite",
        name: "Docs Suite",
        description: "Bundle docs skill + stub MCP",
        enabled: true,
        skills: ["docs-skill"],
        mcpServerIds: ["stub-docs"]
      };

      // 添加并启用 Plugin：应自动启用关联的 docs-skill 与 stub-docs (@author ding.shichen)
      const afterEnable = await engine.updateSettings({
        mcpServers: [docsMcp],
        disabledSkillIds: ["docs-skill"],
        plugins: [docsPlugin]
      });
      expect(afterEnable.mcpServers.find((s) => s.id === "stub-docs")?.enabled).toBe(true);
      expect(afterEnable.disabledSkillIds).not.toContain("docs-skill");

      const session = await engine.createSession({ title: "Plugin Closed Loop #102" });
      await engine.sendMessage({ sessionId: session.id, content: "Turn 1 with plugin enabled" });
      await waitForStatus(engine, session.id, "idle");

      expect(capturedPrompts[0]).toContain("docs-skill");
      const detailEnabled = await engine.getSessionDetail(session.id);
      expect(detailEnabled.context?.skillsList.map((s) => s.id)).toContain("docs-skill");
      expect(detailEnabled.context?.mcpToolsList.some((t) => t.source === "stub-docs")).toBe(true);
      const enabledMcpTokens =
        detailEnabled.context?.categories.find((c) => c.key === "mcp_tools")?.tokens ?? 0;
      expect(enabledMcpTokens).toBeGreaterThan(0);

      // 停用 Plugin：关联 MCP 与 Skill 同步停用，ContextSnapshot 即时清零 mcp_tools，下轮系统提示不再注入 docs-skill (@author ding.shichen)
      const afterDisable = await engine.updateSettings({
        plugins: [{ ...docsPlugin, enabled: false }]
      });
      expect(afterDisable.mcpServers.find((s) => s.id === "stub-docs")?.enabled).toBe(false);
      expect(afterDisable.disabledSkillIds).toContain("docs-skill");

      const detailDisabled = await engine.getSessionDetail(session.id);
      expect(detailDisabled.context?.skillsList.map((s) => s.id)).not.toContain("docs-skill");
      expect(detailDisabled.context?.mcpToolsList).toEqual([]);
      expect(
        detailDisabled.context?.categories.find((c) => c.key === "mcp_tools")?.tokens ?? -1
      ).toBe(0);

      await engine.sendMessage({ sessionId: session.id, content: "Turn 2 with plugin disabled" });
      await waitForStatus(engine, session.id, "idle");
      expect(capturedPrompts[1]).not.toContain("docs-skill");

      // 共享保护：两个启用的插件均关联 docs-skill，仅关闭其中一个时 docs-skill 必须继续保留启用 (@author ding.shichen)
      const sharedPlugin: PluginConfig = {
        id: "plugin-shared-docs",
        name: "Shared Docs Pack",
        description: "Shares docs-skill",
        enabled: true,
        skills: ["docs-skill"],
        mcpServerIds: []
      };
      await engine.updateSettings({
        plugins: [{ ...docsPlugin, enabled: true }, sharedPlugin]
      });
      const afterPartialDisable = await engine.updateSettings({
        plugins: [{ ...docsPlugin, enabled: false }, sharedPlugin]
      });
      expect(afterPartialDisable.disabledSkillIds).not.toContain("docs-skill");
      expect(afterPartialDisable.mcpServers.find((s) => s.id === "stub-docs")?.enabled).toBe(false);
    } finally {
      await mcpStub.close();
    }
  });

  it("#103 maps reasoningEffort='off' (fast mode) across providers and applies per-session overrides without mutating global config", async () => {
    // 1. 跨厂商 off 快速模式映射验证
    expect(
      resolveEffectiveReasoningEffort({
        id: "m-off",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        label: "Claude",
        enabled: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "medium", "high"],
        reasoningEffort: "off",
        contextWindowTokens: 200_000,
        maxOutputTokens: 16_384,
        temperature: 0.3,
        fallbackModels: []
      })
    ).toBeNull();

    const anthropicOff = createChatModel({
      id: "m-ant-off",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      label: "Claude Off",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      reasoningEffort: "off",
      contextWindowTokens: 200_000,
      maxOutputTokens: 16_384,
      temperature: 0.4,
      fallbackModels: [],
      apiKey: "sk-ant"
    }) as unknown as { thinking?: unknown; temperature?: number };
    expect(anthropicOff.thinking).toEqual({ type: "disabled" });
    expect(anthropicOff.temperature).toBe(0.4);

    const openAi52Off = createChatModel({
      id: "m-oai-off",
      provider: "openai",
      model: "gpt-5.2",
      label: "GPT-5.2 Off",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      reasoningEffort: "off",
      contextWindowTokens: 400_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "sk-oai"
    }) as unknown as { reasoning?: unknown; temperature?: number };
    expect(openAi52Off.reasoning).toEqual({ effort: "none" });
    expect(openAi52Off.temperature).toBeUndefined();

    const geminiOff = createChatModel({
      id: "m-gem-off",
      provider: "google-genai",
      model: "gemini-2.5-flash",
      label: "Gemini Off",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      reasoningEffort: "off",
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: [],
      apiKey: "gem-key"
    }) as unknown as { thinkingConfig?: unknown };
    expect(geminiOff.thinkingConfig).toEqual({ thinkingBudget: 0 });

    // 2. 会话级覆盖仅作用于当前会话，不修改其他会话与全局配置
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await engine.updateSettings({
      activeModelId: "prov-mock::reasoning",
      providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::reasoning",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Reasoning Mock",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const sessA = await engine.createSession({ title: "Fast Session A" });
    const sessB = await engine.createSession({ title: "Deep Session B" });

    // 会话 A 通过 session.send 切换到 off（快速模式）
    await engine.sendMessage({
      sessionId: sessA.id,
      content: "Quick answer please",
      reasoningEffort: "off"
    });
    await waitForStatus(engine, sessA.id, "idle");

    const detailA1 = await engine.getSessionDetail(sessA.id);
    expect(detailA1.session.reasoningEffort).toBe("off");
    expect(detailA1.events.some((e) => e.event.type === "reasoning.delta")).toBe(false);

    // 全局设置与会话 B 均未被改动，会话 B 仍保留推理输出
    const settingsAfterA = await engine.getSettings();
    expect(settingsAfterA.models[0]?.reasoningEffort).toBe("high");
    await engine.sendMessage({ sessionId: sessB.id, content: "Deep analysis please" });
    await waitForStatus(engine, sessB.id, "idle");
    const detailB = await engine.getSessionDetail(sessB.id);
    expect(detailB.session.reasoningEffort).toBeUndefined();
    expect(detailB.events.some((e) => e.event.type === "reasoning.delta")).toBe(true);

    // 会话 A 重置回跟随全局默认（null），下一轮恢复深度思考
    await engine.updateSessionMode({ sessionId: sessA.id, reasoningEffort: null });
    await engine.sendMessage({ sessionId: sessA.id, content: "Now think deeply" });
    await waitForStatus(engine, sessA.id, "idle");
    const detailA2 = await engine.getSessionDetail(sessA.id);
    expect(detailA2.session.reasoningEffort).toBeUndefined();
    expect(detailA2.events.some((e) => e.event.type === "reasoning.delta")).toBe(true);
  });

  it("#103 enforces per-tool allow/ask/deny rules in ask/code/auto and blocks org deniedTools bypass", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver, allowLocalCustomProviders: false });
    engine.setManagedContext({
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
      llmToken: "short-token",
      models: [
        {
          id: "mdl-org-mock",
          providerId: "prov-org-mock",
          providerName: "Org Mock",
          providerType: "mock",
          scope: "org",
          modelKey: "mock-echo-agent",
          label: "Org Mock Agent",
          enabled: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "high"],
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "mdl-org-mock",
      policy: {
        defaultPermissionMode: "ask",
        allowedPermissionModes: ["ask", "code", "auto"],
        deniedTools: ["delete"],
        systemInstructionsPrefix: ""
      }
    });

    // 1. ask 模式下：Allowlist 放行 write_file，无需审批直接落盘；未放行的 edit_file 仍触发审批中断
    await engine.updateSettings({
      toolPermissionRules: {
        allow: ["write_file"],
        ask: [],
        deny: []
      }
    });
    const askSess = await engine.createSession({ permissionMode: "ask" });
    await engine.sendMessage({ sessionId: askSess.id, content: "[write:/allowed-ask.txt] ok" });
    await waitForStatus(engine, askSess.id, "idle");
    expect(driver.files.get("/allowed-ask.txt")).toContain("[write:/allowed-ask.txt]");
    const askDetail = await engine.getSessionDetail(askSess.id);
    expect(askDetail.events.some((e) => e.event.type === "approval.requested")).toBe(false);

    // 2. code / auto 模式下：user ask 规则强制触发审批中断，user deny 规则直接拦截执行
    await engine.updateSettings({
      toolPermissionRules: {
        allow: [],
        ask: ["write_file"],
        deny: []
      }
    });
    const codeSess = await engine.createSession({ permissionMode: "code" });
    await engine.sendMessage({ sessionId: codeSess.id, content: "[write:/code-ask.txt] check" });
    await waitForStatus(engine, codeSess.id, "awaiting_approval");
    const codeDetail = await engine.getSessionDetail(codeSess.id);
    const codeApproval = codeDetail.events.find((e) => e.event.type === "approval.requested");
    expect(codeApproval?.event.type === "approval.requested" && codeApproval.event.toolName).toBe(
      "write_file"
    );
    if (codeApproval?.event.type === "approval.requested") {
      await engine.resumeApproval({
        sessionId: codeSess.id,
        interruptId: codeApproval.event.interruptId,
        decision: "approve"
      });
    }
    await waitForStatus(engine, codeSess.id, "idle");
    expect(driver.files.get("/code-ask.txt")).toContain("[write:/code-ask.txt]");

    // 3. 即使在 auto 模式下且客户端在 allowlist 放行 "*" 与 "delete"，组织黑名单仍强硬拦截（不写入也不弹审批）
    await engine.updateSettings({
      toolPermissionRules: {
        allow: ["*", "delete", "write_file"],
        ask: [],
        deny: ["edit_file"]
      }
    });
    const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
    const forcedSpy = vi
      .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
      .mockImplementation(async function* (
        this: DeterministicMockChatModel,
        messages,
        options,
        runManager
      ) {
        const last = messages[messages.length - 1];
        if (last?.getType?.() === "human") {
          const mockForced = new DeterministicMockChatModel({
            scriptedResponses: [
              {
                content: "",
                toolCalls: [
                  {
                    id: "tc_org_blocked",
                    name: "delete",
                    args: { path: "/README.md" }
                  }
                ]
              }
            ]
          });
          yield* origStream.call(mockForced, messages, options, runManager);
          return;
        }
        yield* origStream.call(this, messages, options, runManager);
      });

    try {
      const autoSess = await engine.createSession({ permissionMode: "auto" });
      await engine.sendMessage({ sessionId: autoSess.id, content: "try delete README" });
      await waitForStatus(engine, autoSess.id, "idle");

      const autoDetail = await engine.getSessionDetail(autoSess.id);
      expect(autoDetail.events.some((e) => e.event.type === "approval.requested")).toBe(false);
      const blockedToolEvent = autoDetail.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolCallId === "tc_org_blocked"
      );
      expect(blockedToolEvent).toBeDefined();
      if (blockedToolEvent?.event.type === "tool.completed") {
        expect(blockedToolEvent.event.isError).toBe(true);
        expect(blockedToolEvent.event.result).toContain("organization security policy");
      }
      expect(driver.files.has("/README.md")).toBe(true);
    } finally {
      forcedSpy.mockRestore();
    }
  }, 20_000);

  it("tracks turn/session/local token usage across message.completed, restarts, and local-direct vs org-gateway sources (#96)", async () => {
    // 启动模拟 OpenAI 流式上游（返回 chunk.usage），验证 local_direct 与 mock / org_gateway 口径严格隔离
    const upstream = http.createServer((req, res) => {
      if (req.url?.includes("/chat/completions")) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache"
        });
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl_local_1",
            model: "local-gpt",
            choices: [{ index: 0, delta: { role: "assistant", content: "Direct local reply" } }]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl_local_1",
            model: "local-gpt",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 45,
              total_tokens: 165,
              prompt_tokens_details: { cached_tokens: 20 }
            }
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock upstream");
    const upstreamUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver });
      await engine.updateSettings({
        activeModelId: "prov-mock::mock-echo-agent",
        providers: [
          { id: "prov-mock", name: "Mock", type: "mock", enabled: true },
          {
            id: "prov-local",
            name: "Local OpenAI Direct",
            type: "openai",
            baseUrl: upstreamUrl,
            apiKey: "sk-local-secret-do-not-expose",
            enabled: true
          }
        ],
        models: [
          {
            id: "prov-mock::mock-echo-agent",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock Agent",
            enabled: true,
            supportsVision: false,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 64_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          },
          {
            id: "prov-local::local-gpt",
            providerId: "prov-local",
            provider: "openai",
            model: "local-gpt",
            label: "Local Direct Model",
            enabled: true,
            supportsVision: false,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 64_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      });

      const sess = await engine.createSession({ title: "Token Accounting Probe" });

      // Turn 1: Mock provider
      await engine.sendMessage({
        sessionId: sess.id,
        modelId: "prov-mock::mock-echo-agent",
        content: "Say hello from mock"
      });
      await waitForStatus(engine, sess.id, "idle");

      // Turn 2: Local OpenAI direct provider (no gateway involved)
      await engine.sendMessage({
        sessionId: sess.id,
        modelId: "prov-local::local-gpt",
        content: "Say hello from local direct"
      });
      await waitForStatus(engine, sess.id, "idle");

      const detail = await engine.getSessionDetail(sess.id);
      const completedEvents = detail.events.filter((e) => e.event.type === "message.completed");
      expect(completedEvents).toHaveLength(2);
      const mockUsage =
        completedEvents[0]?.event.type === "message.completed" ? completedEvents[0].event.usage : undefined;
      const localUsage =
        completedEvents[1]?.event.type === "message.completed" ? completedEvents[1].event.usage : undefined;
      expect(mockUsage?.source).toBe("mock");
      expect(mockUsage?.totalTokens).toBeGreaterThan(0);
      expect(localUsage).toMatchObject({
        source: "local_direct",
        inputTokens: 120,
        outputTokens: 45,
        totalTokens: 165
      });

      expect(detail.usage?.turns).toBe(2);
      expect(detail.usage?.bySource.mock.turns).toBe(1);
      expect(detail.usage?.bySource.local_direct.turns).toBe(1);
      expect(detail.usage?.bySource.local_direct.totalTokens).toBe(165);
      expect(detail.usage?.bySource.org_gateway.totalTokens).toBe(0);
      // 严禁把供应商私钥串写入 usage 事件或持久化记录
      expect(JSON.stringify(detail)).not.toContain("sk-local-secret-do-not-expose");

      // 验证重启引擎后仍可通过事件日志还原会话级用量，且 kvStore 按日持久化本地汇总
      const restarted = new HarnessEngine({ driver });
      const replayedDetail = await restarted.getSessionDetail(sess.id);
      expect(replayedDetail.usage).toEqual(detail.usage);

      const summaryToday = await restarted.getLocalUsageSummary("today");
      expect(summaryToday.range).toBe("today");
      expect(summaryToday.totals.turns).toBe(2);
      expect(summaryToday.bySource.local_direct.totalTokens).toBe(165);
      expect(summaryToday.bySource.mock.turns).toBe(1);
      expect(summaryToday.byModel.some((m) => m.modelKey === "local-gpt" && m.source === "local_direct")).toBe(
        true
      );
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("supports mounting workspace without an active session and generating baseline context preview", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const env = await engine.mountWorkspace(undefined, "/workspace/delayed-draft");
    expect(env.activeRoot).toBe("/workspace/delayed-draft");
    expect(await engine.listSessions()).toHaveLength(0);

    const preview = await engine.getBaselineContextPreview({
      workspaceRoot: "/workspace/delayed-draft"
    });
    expect(preview.categories).toHaveLength(8);
    expect(preview.usedTokens).toBeGreaterThanOrEqual(0);
    expect(preview.totalTokens).toBeGreaterThan(0);
  });

  it("mounts workspace gracefully when provided sessionId does not exist in persistence", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const env = await engine.mountWorkspace("sess-missing-id", "/workspace/fallback-dir");
    expect(env.activeRoot).toBe("/workspace/fallback-dir");
    expect(driver.fs.getRootPath()).toBe("/workspace/fallback-dir");
  });

  it("isolates parallel Code Worktree sessions across FS, diffs, fork, and safe cleanup (#105)", async () => {
    const baseDriver = createInMemoryDriver();
    const filesByRoot = new Map<string, Map<string, string>>([
      ["/workspace", new Map<string, string>([["/README.md", "# Base Repo\n"]])]
    ]);
    const worktrees = new Map<string, SessionWorktreeInfo>();
    const dirtyRoots = new Map<string, number>();

    const makeFsForRoot = (root: string): IFileSystemDriver => {
      let currentRoot = root;
      const getFiles = () => {
        let bucket = filesByRoot.get(currentRoot);
        if (!bucket) {
          bucket = new Map<string, string>([["/README.md", "# Base Repo\n"]]);
          filesByRoot.set(currentRoot, bucket);
        }
        return bucket;
      };
      const fsDriver: IFileSystemDriver = {
        id: `mem-fs:${root}`,
        getRootPath: () => currentRoot,
        setRootPath: async (p) => {
          currentRoot = p;
        },
        withRootPath: (p) => makeFsForRoot(p),
        lsInfo: async (dirPath) => {
          const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
          return Array.from(getFiles().entries())
            .filter(([k]) => k.startsWith(prefix === "//" ? "/" : prefix))
            .map(([k, v]) => ({
              path: k,
              name: k.split("/").pop() ?? k,
              isDir: false,
              size: v.length
            }));
        },
        read: async (filePath) => {
          const v = getFiles().get(filePath);
          if (v === undefined) throw new Error(`File not found: ${filePath}`);
          return v;
        },
        readRaw: async (filePath) => {
          const v = getFiles().get(filePath);
          if (v === undefined) throw new Error(`File not found: ${filePath}`);
          const now = new Date().toISOString();
          return { content: v.split("\n"), createdAt: now, modifiedAt: now };
        },
        write: async (filePath, content) => {
          getFiles().set(filePath, content);
          dirtyRoots.set(currentRoot, (dirtyRoots.get(currentRoot) ?? 0) + 1);
          return { path: filePath };
        },
        edit: async (filePath, oldString, newString) => {
          const bucket = getFiles();
          const prev = bucket.get(filePath);
          if (prev === undefined) return { error: `File not found: ${filePath}` };
          if (!prev.includes(oldString)) return { error: "oldString not found" };
          bucket.set(filePath, prev.replace(oldString, newString));
          dirtyRoots.set(currentRoot, (dirtyRoots.get(currentRoot) ?? 0) + 1);
          return { path: filePath, occurrences: 1 };
        },
        globInfo: async () => [],
        grepRaw: async () => [],
        exists: async (filePath) => getFiles().has(filePath),
        delete: async (filePath) => {
          getFiles().delete(filePath);
          return { path: filePath };
        },
        tree: async () =>
          Array.from(getFiles().keys()).map((p) => ({
            name: p.slice(1),
            path: p,
            kind: "file"
          }))
      };
      return fsDriver;
    };

    const sharedFs = makeFsForRoot("/workspace");
    const driver: IHarnessDriver = {
      ...baseDriver,
      fs: sharedFs,
      env: {
        getEnvironmentInfo: async (activeRoot): Promise<EnvironmentInfo> => ({
          hostLabel: "In-Memory Worktree Host",
          mode: "local",
          platform: "test",
          workspaceRoots: ["/workspace"],
          activeRoot,
          isGitRepo: true,
          gitRepoRoot: "/workspace",
          gitBranch: worktrees.get(activeRoot)?.branch ?? "main",
          gitDirtyCount: dirtyRoots.get(activeRoot) ?? 0,
          vncAvailable: true
        }),
        listSkills: async () => [],
        listMemoryFiles: async () => [],
        createGitWorktree: async (opts) => {
          const prefix = opts.branchPrefix ?? "th/";
          const branch = opts.branchName ?? `${prefix}${opts.sessionId}`;
          const wtPath = `/worktrees/${opts.sessionId}`;
          const info: SessionWorktreeInfo = {
            path: wtPath,
            branch,
            repoRoot: opts.workspaceRoot,
            baseBranch: "main",
            createdAt: new Date().toISOString()
          };
          worktrees.set(wtPath, info);
          filesByRoot.set(wtPath, new Map(filesByRoot.get(opts.workspaceRoot) ?? []));
          return info;
        },
        inspectGitWorktree: async (wt): Promise<SessionWorktreeStatus> => {
          const dirtyCount = dirtyRoots.get(wt.path) ?? 0;
          return {
            hasWorktree: true,
            existsOnDisk: filesByRoot.has(wt.path),
            path: wt.path,
            branch: wt.branch,
            repoRoot: wt.repoRoot,
            baseBranch: wt.baseBranch,
            dirty: dirtyCount > 0,
            dirtyCount,
            unmergedCommits: 0,
            mergeCommand: `git checkout main && git merge --no-ff ${wt.branch}`
          };
        },
        removeGitWorktree: async (opts) => {
          const wt = opts.worktree;
          const dirtyCount = dirtyRoots.get(wt.path) ?? 0;
          if (dirtyCount > 0 && !opts.force) {
            return {
              removed: false,
              branchDeleted: false,
              error: `Worktree 存在 ${dirtyCount} 项未提交变更`
            };
          }
          worktrees.delete(wt.path);
          filesByRoot.delete(wt.path);
          dirtyRoots.delete(wt.path);
          return { removed: true, branchDeleted: Boolean(opts.deleteBranch) };
        }
      }
    };

    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    await engine.updateSettings({
      worktreePreferences: { worktreeBranchPrefix: "feat/", defaultUseWorktree: false }
    });

    // 统一工作台下不再区分模式，挂载 Git 仓库后可直接创建独立 Git Worktree 会话
    const s1 = await engine.createSession({
      title: "Worker Alpha",
      useWorktree: true
    });
    const s2 = await engine.createSession({
      title: "Worker Beta",
      useWorktree: true
    });

    expect(s1.worktree?.branch.startsWith("feat/")).toBe(true);
    expect(s2.worktree?.branch.startsWith("feat/")).toBe(true);
    expect(s1.workspaceRoot).toBe(`/worktrees/${s1.id}`);
    expect(s2.workspaceRoot).toBe(`/worktrees/${s2.id}`);
    // 创建 worktree 会话不能污染共享主仓库 rootPath
    expect(sharedFs.getRootPath()).toBe("/workspace");

    await Promise.all([
      engine.sendMessage({ sessionId: s1.id, content: "[write:/shared.txt] alpha content" }),
      engine.sendMessage({ sessionId: s2.id, content: "[write:/shared.txt] beta content" })
    ]);
    await waitForStatus(engine, s1.id, "idle");
    await waitForStatus(engine, s2.id, "idle");

    expect(filesByRoot.get(s1.workspaceRoot)?.get("/shared.txt")).toContain("alpha content");
    expect(filesByRoot.get(s2.workspaceRoot)?.get("/shared.txt")).toContain("beta content");
    expect(filesByRoot.get("/workspace")?.has("/shared.txt")).toBe(false);

    const d1 = await engine.getSessionDetail(s1.id);
    const d2 = await engine.getSessionDetail(s2.id);
    expect(d1.diffs.some((d) => d.filePath === "/shared.txt")).toBe(true);
    expect(d2.diffs.some((d) => d.filePath === "/shared.txt")).toBe(true);

    // fork 继承主仓库 repoRoot，不继承原 worktree 专属所有权
    const forked = await engine.forkSession({ sessionId: s2.id });
    expect(forked.session.worktree).toBeUndefined();
    expect(forked.session.workspaceRoot).toBe("/workspace");

    // 存在未提交变更时安全删除守卫先拦截，勾选强制后彻底删除
    await expect(
      engine.deleteSession(s1.id, {
        removeWorktree: true,
        forceRemoveWorktree: false
      })
    ).rejects.toThrow(/未提交/);
    expect(await driver.persistence.sessions.get(s1.id)).not.toBeNull();

    const forcedDelete = await engine.deleteSession(s1.id, {
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
    expect(forcedDelete.deleted).toBe(true);
    expect(forcedDelete.worktreeRemoved).toBe(true);
    expect(filesByRoot.has(`/worktrees/${s1.id}`)).toBe(false);

    // 主动清理仍存在的会话 worktree 后，会话保留且 workspaceRoot 还原至主仓库
    const cleanupRes = await engine.cleanupSessionWorktree({
      sessionId: s2.id,
      force: true,
      deleteBranch: true
    });
    expect(cleanupRes.removed).toBe(true);
    expect(cleanupRes.branchDeleted).toBe(true);
    expect(cleanupRes.session.worktree).toBeUndefined();
    expect(cleanupRes.session.workspaceRoot).toBe("/workspace");
  });

  it("normalizes BOM and CRLF in SkillVirtualBackend so deepagents loads quoted YAML fields cleanly", async () => {
    const reactSkillCrlfBom =
      "\uFEFF" +
      [
        "---",
        "name: vercel-react-best-practices",
        "description: React and Next.js performance optimization guidelines.",
        "license: MIT",
        "metadata:",
        "  author: vercel",
        '  version: "1.0.0"',
        "---",
        "",
        "# Vercel React Best Practices",
        "Use async waterfalls elimination."
      ].join("\r\n");

    const vueSkillCrlf = [
      "---",
      "name: vue-best-practices",
      "description: Vue 3 TypeScript and component best practices.",
      "metadata:",
      "  author: antfu",
      '  version: "18.0.0"',
      "---",
      "",
      "# Vue Best Practices",
      "Prefer Composition API."
    ].join("\r\n");

    const skillDocs = new Map<string, string>([
      ["vercel-react-best-practices", reactSkillCrlfBom],
      ["vue-best-practices", vueSkillCrlf]
    ]);
    const skillSummaries: SkillSummary[] = [
      {
        id: "vercel-react-best-practices",
        name: "vercel-react-best-practices",
        description: "React and Next.js performance optimization guidelines.",
        path: "/skills/vercel-react-best-practices/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: Math.ceil(reactSkillCrlfBom.length / 4)
      },
      {
        id: "vue-best-practices",
        name: "vue-best-practices",
        description: "Vue 3 TypeScript and component best practices.",
        path: "/skills/vue-best-practices/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: Math.ceil(vueSkillCrlf.length / 4)
      }
    ];

    const readSkillFile = async (_wsRoot: string, relPath: string) => {
      const normalized = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
      const parts = normalized.split("/").filter(Boolean);
      if (parts[1] === "SKILL.md" && parts[0]) {
        return skillDocs.get(parts[0]) ?? null;
      }
      return null;
    };

    const standalone = new SkillVirtualBackend({
      listSkills: async () => skillSummaries,
      readSkillFile: (relPath) => readSkillFile("/workspace", relPath)
    });

    const dl = await standalone.downloadFiles([
      "/vercel-react-best-practices/SKILL.md",
      "/vue-best-practices/SKILL.md"
    ]);
    for (const item of dl) {
      expect(item.error).toBeNull();
      const decoded = new TextDecoder().decode(item.content ?? new Uint8Array());
      expect(decoded.startsWith("---\n")).toBe(true);
      expect(decoded).not.toContain("\uFEFF");
      expect(decoded).not.toContain("\r");
    }

    const readRes = await standalone.read("/vercel-react-best-practices/SKILL.md");
    expect(readRes.error).toBeUndefined();
    expect(readRes.content).not.toContain("\uFEFF");
    expect(readRes.content).not.toContain("\r");

    const rawRes = await standalone.readRaw("/vue-best-practices/SKILL.md");
    expect(rawRes.error).toBeUndefined();
    expect(rawRes.data?.content).not.toContain("\r");

    const grepRes = await standalone.grep('version: "1\\.0\\.0"', "/");
    expect(grepRes.matches).toHaveLength(1);
    expect(grepRes.matches?.[0]?.text).not.toContain("\r");

    const baseDriver = createInMemoryDriver();
    const driver: IHarnessDriver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        listSkills: async () => skillSummaries,
        readSkillFile
      }
    };

    const capturedSystemPrompts: string[] = [];
    const recordSystemPrompt = (messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0]) => {
      const systemContent = messages
        .filter((m) => m.getType() === "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      capturedSystemPrompts.push(systemContent);
    };

    class SkillYamlProbeModel extends DeterministicMockChatModel {
      override bindTools(...args: Parameters<DeterministicMockChatModel["bindTools"]>) {
        const baseBound = super.bindTools(...args);
        const clone = new SkillYamlProbeModel({ modelName: this.modelName });
        Object.assign(clone, baseBound);
        return clone;
      }

      override async _generate(
        messages: Parameters<DeterministicMockChatModel["_generate"]>[0],
        options: Parameters<DeterministicMockChatModel["_generate"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_generate"]>[2]
      ) {
        recordSystemPrompt(messages);
        return super._generate(messages, options, runManager);
      }

      override async *_streamResponseChunks(
        messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0],
        options: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[2]
      ) {
        recordSystemPrompt(messages);
        yield* super._streamResponseChunks(messages, options, runManager);
      }
    }

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          mockModelFactory: (cfg) => new SkillYamlProbeModel({ modelName: cfg.model })
        }
      });
      await enableMockProviderAndModel(engine);

      const session = await engine.createSession({ title: "CRLF Skill YAML Verification" });
      await engine.sendMessage({ sessionId: session.id, content: "Verify CRLF skills" });
      await waitForStatus(engine, session.id, "idle");

      const allWarnErrorMessages = [
        ...warnSpy.mock.calls.map((args) => args.map(String).join(" ")),
        ...errorSpy.mock.calls.map((args) => args.map(String).join(" "))
      ];
      expect(allWarnErrorMessages.some((msg) => msg.includes("Invalid YAML in"))).toBe(false);

      expect(capturedSystemPrompts.length).toBeGreaterThan(0);
      expect(capturedSystemPrompts[0]).toContain("vercel-react-best-practices");
      expect(capturedSystemPrompts[0]).toContain("vue-best-practices");
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("injects group project instructions in org->group->user order, includes group references in context telemetry, and isolates across sessions (#106)", async () => {
    const baseDriver = createInMemoryDriver();
    const refContent = "# Architecture Reference\nAlways validate tenant boundaries.";
    const driver: IHarnessDriver = {
      ...baseDriver,
      fs: {
        ...baseDriver.fs,
        readRaw: async (filePath) => {
          if (filePath.replace(/^\/+/, "") === "docs/arch.md") {
            return {
              content: refContent.split("\n"),
              createdAt: "2026-11-27T00:00:00.000Z",
              modifiedAt: "2026-11-27T00:00:00.000Z"
            };
          }
          throw new Error(`File not found: ${filePath}`);
        }
      }
    };

    const capturedPrompts: string[] = [];
    class GroupPromptProbeModel extends DeterministicMockChatModel {
      override bindTools(...args: Parameters<DeterministicMockChatModel["bindTools"]>) {
        const baseBound = super.bindTools(...args);
        const clone = new GroupPromptProbeModel({ modelName: this.modelName });
        Object.assign(clone, baseBound);
        return clone;
      }

      override async _generate(
        messages: Parameters<DeterministicMockChatModel["_generate"]>[0],
        options: Parameters<DeterministicMockChatModel["_generate"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_generate"]>[2]
      ) {
        const sys = messages
          .filter((m) => m.getType() === "system")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");
        capturedPrompts.push(sys);
        return super._generate(messages, options, runManager);
      }

      override async *_streamResponseChunks(
        messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0],
        options: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[2]
      ) {
        const sys = messages
          .filter((m) => m.getType() === "system")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");
        capturedPrompts.push(sys);
        yield* super._streamResponseChunks(messages, options, runManager);
      }
    }

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: (cfg) => new GroupPromptProbeModel({ modelName: cfg.model })
      }
    });
    await enableMockProviderAndModel(engine);
    await engine.updateSettings({
      systemInstructions: "USER_GLOBAL_DIRECTIVE_777"
    });
    engine.setManagedContext({
      managed: true,
      allowLocalCustomProviders: true,
      models: [
        {
          id: "mock-model-1",
          providerId: "mock-prov-1",
          providerName: "Mock",
          providerType: "mock",
          scope: "org",
          modelKey: "mock-chat",
          label: "Mock Chat",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "high",
          contextWindowTokens: 128000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "mock-model-1",
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["auto"],
        systemInstructionsPrefix: "ORG_POLICY_DIRECTIVE_111"
      }
    });

    const grpA = await engine.createSessionGroup({
      name: "研究项目A",
      description: "专注租户隔离研究",
      systemInstructions: "GROUP_A_DIRECTIVE_555",
      references: [{ id: "ref-arch", path: "docs/arch.md", label: "架构文档" }]
    });
    const grpB = await engine.createSessionGroup({
      name: "其他项目B",
      systemInstructions: "GROUP_B_SECRET_999"
    });

    const sessionA = await engine.createSession({ title: "A会话", groupId: grpA.id });
    const sessionB = await engine.createSession({ title: "B会话", groupId: grpB.id });

    // 1. 会话 A 应按 组织策略 -> 分组指令 -> 用户全局指令 顺序注入，且包含参考资料与上下文遥测
    await engine.sendMessage({ sessionId: sessionA.id, content: "Check A" });
    await waitForStatus(engine, sessionA.id, "idle");

    const promptA = capturedPrompts[capturedPrompts.length - 1] ?? "";
    const orgIdx = promptA.indexOf("ORG_POLICY_DIRECTIVE_111");
    const grpIdx = promptA.indexOf("GROUP_A_DIRECTIVE_555");
    const userIdx = promptA.indexOf("USER_GLOBAL_DIRECTIVE_777");
    expect(orgIdx).toBeGreaterThan(-1);
    expect(grpIdx).toBeGreaterThan(orgIdx);
    expect(userIdx).toBeGreaterThan(grpIdx);
    expect(promptA).toContain("Always validate tenant boundaries.");
    expect(promptA).not.toContain("GROUP_B_SECRET_999");

    const detailA = await engine.getSessionDetail(sessionA.id);
    expect(detailA.context?.groupReferencesList).toEqual([
      expect.objectContaining({ id: "ref-arch", name: "架构文档", source: "docs/arch.md" })
    ]);
    const memoryCat = detailA.context?.categories.find((c) => c.key === "memory_files");
    expect(memoryCat?.tokens ?? 0).toBeGreaterThan(0);

    // 2. 会话 B 不受分组 A 污染
    await engine.sendMessage({ sessionId: sessionB.id, content: "Check B" });
    await waitForStatus(engine, sessionB.id, "idle");
    const promptB = capturedPrompts[capturedPrompts.length - 1] ?? "";
    expect(promptB).toContain("GROUP_B_SECRET_999");
    expect(promptB).not.toContain("GROUP_A_DIRECTIVE_555");
    expect(promptB).not.toContain("Always validate tenant boundaries.");

    // 3. 将会话 A 移出分组后，下一轮自动失效且上下文快照不再保留分组参考资料
    await engine.updateSession({ sessionId: sessionA.id, groupId: null });
    await engine.sendMessage({ sessionId: sessionA.id, content: "Check A ungrouped" });
    await waitForStatus(engine, sessionA.id, "idle");
    const promptAUngrouped = capturedPrompts[capturedPrompts.length - 1] ?? "";
    expect(promptAUngrouped).not.toContain("GROUP_A_DIRECTIVE_555");
    expect(promptAUngrouped).not.toContain("Always validate tenant boundaries.");

    const detailAAfter = await engine.getSessionDetail(sessionA.id);
    expect(detailAAfter.context?.groupReferencesList ?? []).toEqual([]);
  });

  it("injects dynamic MCP OAuth Authorization header via HarnessMcpManager & HarnessEngine and redacts secret tokens in errors", async () => {
    const receivedAuthHeaders: string[] = [];
    const secretToken = "oauth_live_secret_token_998877";
    const remoteMcpServer = http.createServer((req, res) => {
      receivedAuthHeaders.push(String(req.headers.authorization ?? ""));
      // 返回包含动态令牌的错误体以验证脱敏保护
      res.writeHead(401, { "Content-Type": "text/plain" });
      res.end(`Rejected token Bearer ${secretToken} on remote MCP endpoint`);
    });
    await new Promise<void>((resolve) => remoteMcpServer.listen(0, "127.0.0.1", resolve));
    const addr = remoteMcpServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind mock remote MCP server");
    }
    const mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;

    try {
      const mcpManager = new HarnessMcpManager();
      const directProbe = await mcpManager.testConnectionWithAssets(
        {
          id: "mcp-oauth-direct",
          name: "Direct OAuth MCP",
          transport: "streamable_http",
          url: mcpUrl,
          enabled: true,
          toolCount: 0,
          oauth: {
            enabled: true,
            authorizationUrl: "https://oauth.example.com/auth",
            tokenUrl: "https://oauth.example.com/token",
            clientId: "client-direct",
            scopes: ["read"]
          }
        },
        5_000,
        {
          resolveOAuthHeader: async () => `Bearer ${secretToken}`
        }
      );

      expect(receivedAuthHeaders[0]).toBe(`Bearer ${secretToken}`);
      expect(directProbe.result.ok).toBe(false);
      expect(directProbe.result.error ?? "").not.toContain(secretToken);

      // HarnessEngine 通过 managedContext.mcpOAuthGatewayBaseUrl 解析动态头并脱敏错误
      const gatewayRequests: Array<{ url: string; auth: string; body: string }> = [];
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          fetchImpl: async (input, init) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            gatewayRequests.push({
              url,
              auth: String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ""),
              body: typeof init?.body === "string" ? init.body : ""
            });
            return new Response(
              JSON.stringify({
                connected: true,
                authorizationHeader: `Bearer ${secretToken}`,
                expiresAt: null
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        }
      });

      engine.setManagedContext({
        managed: true,
        allowLocalCustomProviders: true,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        mcpOAuthGatewayBaseUrl: "http://127.0.0.1:17721/mcp-oauth",
        llmToken: "llm_exec_token_abc",
        models: []
      });

      const probeViaEngine = await engine.testMcpServer({
        server: {
          id: "mcp-oauth-engine",
          name: "Engine OAuth MCP",
          transport: "streamable_http",
          url: mcpUrl,
          enabled: true,
          toolCount: 0,
          oauth: {
            enabled: true,
            authorizationUrl: "https://oauth.example.com/auth",
            tokenUrl: "https://oauth.example.com/token",
            clientId: "client-engine",
            scopes: []
          }
        }
      });

      expect(gatewayRequests).toHaveLength(1);
      expect(gatewayRequests[0]?.url).toBe("http://127.0.0.1:17721/mcp-oauth/resolve");
      expect(gatewayRequests[0]?.auth).toBe("Bearer llm_exec_token_abc");
      expect(gatewayRequests[0]?.body).toContain("mcp-oauth-engine");
      expect(receivedAuthHeaders[1]).toBe(`Bearer ${secretToken}`);
      expect(probeViaEngine.ok).toBe(false);
      expect(probeViaEngine.error ?? "").not.toContain(secretToken);
    } finally {
      await new Promise<void>((resolve) => remoteMcpServer.close(() => resolve()));
    }
  });

  it("supports session export, auto-archive policy with unarchive bump, and ephemeral session restrictions", async () => {
    const driver = createInMemoryDriver();
    const deleteThreadSpy = vi.spyOn(
      driver.persistence.checkpointer as unknown as { deleteThread: (threadId: string) => Promise<void> },
      "deleteThread"
    );
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const oldIso = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const recentIso = new Date(Date.now() - 2 * 86_400_000).toISOString();

    const sOld = await engine.createSession({ title: "超期普通会话" });
    await driver.persistence.sessions.update(sOld.id, { updatedAt: oldIso });

    const sPinned = await engine.createSession({ title: "超期置顶会话" });
    await driver.persistence.sessions.update(sPinned.id, { isPinned: true, updatedAt: oldIso });

    const sFresh = await engine.createSession({ title: "近期活跃会话" });
    await driver.persistence.sessions.update(sFresh.id, { updatedAt: recentIso });

    const eph = await engine.createSession({ title: "内核临时会话", isEphemeral: true });
    expect(eph.isEphemeral).toBe(true);
    expect((await engine.listSessions()).map((s) => s.id)).not.toContain(eph.id);

    // 临时会话禁止置顶、归档与分组
    await expect(engine.updateSession({ sessionId: eph.id, isPinned: true })).rejects.toThrow();
    await expect(engine.updateSession({ sessionId: eph.id, isArchived: true })).rejects.toThrow();
    await expect(engine.updateSession({ sessionId: eph.id, groupId: "grp-1" })).rejects.toThrow();

    // 自动归档仅归档超期且未置顶的普通会话
    await engine.updateSettings({
      autoArchivePolicy: { enabled: true, inactiveDays: 30, skipPinned: true }
    });
    expect((await engine.getSessionDetail(sOld.id, 0)).session.isArchived).toBe(true);
    expect((await engine.getSessionDetail(sPinned.id, 0)).session.isArchived).toBeFalsy();
    expect((await engine.getSessionDetail(sFresh.id, 0)).session.isArchived).toBeFalsy();

    // 手动取消归档后刷新 updatedAt，再次触发自动归档不会立即重新归档
    const unarchived = await engine.updateSession({ sessionId: sOld.id, isArchived: false });
    expect(unarchived.isArchived).toBe(false);
    expect(Date.now() - Date.parse(unarchived.updatedAt)).toBeLessThan(60_000);
    const secondRun = await engine.runAutoArchive();
    expect(secondRun.archivedCount).toBe(0);

    // 对话导出 Markdown / JSON 与临时会话删除清理检查点
    await engine.sendMessage({ sessionId: sFresh.id, content: "验证导出消息" });
    await waitForStatus(engine, sFresh.id, "idle");
    const mdRes = await engine.exportSession({ sessionId: sFresh.id, format: "markdown" });
    expect(mdRes.mimeType).toBe("text/markdown;charset=utf-8");
    expect(mdRes.content).toContain("验证导出消息");
    const jsonRes = await engine.exportSession({ sessionId: sFresh.id, format: "json" });
    expect(JSON.parse(jsonRes.content).schemaVersion).toBe(1);

    const delEph = await engine.deleteSession(eph.id);
    expect(delEph.deleted).toBe(true);
    expect(delEph.wasEphemeral).toBe(true);
    expect(deleteThreadSpy).toHaveBeenCalledWith(eph.id);
  });

  it("extracts multi-provider reasoning, partial tool args, <think> tags, and interleaved segmentIndex in HarnessEngine", async () => {
    const {
      AIMessage,
      AIMessageChunk
    } = await import("@langchain/core/messages");
    const {
      extractPartialJsonPreviewArgs,
      extractReasoningAndTextFromMessage,
      ThinkTagStreamParser,
      ToolCallStreamAssembler
    } = await import("../index.js");

    // 1. 跨 chunk 分片的 <think>...</think> 解析且不误伤正文内代码标签
    const thinkParser = new ThinkTagStreamParser();
    const c1 = thinkParser.feed("<th");
    const c2 = thinkParser.feed("ink>先分析目录结构");
    const c3 = thinkParser.feed("再定位入口</th");
    const c4 = thinkParser.feed("ink>\n正式回复：示例 `<think>` 标签保留。");
    const c5 = thinkParser.flush();
    expect(c1.reasoningDelta + c2.reasoningDelta + c3.reasoningDelta + c4.reasoningDelta + c5.reasoningDelta).toBe(
      "先分析目录结构再定位入口"
    );
    expect(c1.textDelta + c2.textDelta + c3.textDelta + c4.textDelta + c5.textDelta).toBe(
      "正式回复：示例 `<think>` 标签保留。"
    );

    // 2. Anthropic / OpenAI Responses / Gemini / DeepSeek 跨供应商思考块提取且不重复拼接
    const anthropicChunk = new AIMessageChunk({
      content: [
        { type: "thinking", thinking: "Anthropic 扩展思考分片" },
        { type: "text", text: "Anthropic 正文" }
      ]
    });
    expect(extractReasoningAndTextFromMessage(anthropicChunk)).toEqual({
      reasoningDelta: "Anthropic 扩展思考分片",
      textDelta: "Anthropic 正文"
    });

    const openAiResponsesChunk = new AIMessageChunk({
      content: [{ type: "reasoning", reasoning: "OpenAI 推理摘要" }],
      additional_kwargs: {
        reasoning: { summary: [{ type: "summary_text", text: "OpenAI 推理摘要" }] }
      }
    });
    expect(extractReasoningAndTextFromMessage(openAiResponsesChunk)).toEqual({
      reasoningDelta: "OpenAI 推理摘要",
      textDelta: ""
    });

    const geminiThoughtChunk = new AIMessageChunk({
      content: [
        { type: "text", text: "Gemini 思考内容", thought: true } as never,
        { type: "text", text: "Gemini 回复正文" }
      ]
    });
    expect(extractReasoningAndTextFromMessage(geminiThoughtChunk)).toEqual({
      reasoningDelta: "Gemini 思考内容",
      textDelta: "Gemini 回复正文"
    });

    // 3. 流式未闭合 JSON 增量参数嗅探与完整 AIMessage 参数补齐
    expect(
      extractPartialJsonPreviewArgs('{"file_path":"/src/App.tsx","content":"import React from ')
    ).toEqual({ file_path: "/src/App.tsx" });

    const assembler = new ToolCallStreamAssembler();
    const a1 = assembler.ingestStreamChunk(
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ id: "tc_1", name: "write_file", args: '{"file_pa', index: 0 }]
      }),
      "step-1"
    );
    expect(a1).toEqual([
      { kind: "started", toolCallId: "tc_1", toolName: "write_file", args: {} }
    ]);

    const a2 = assembler.ingestStreamChunk(
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ args: 'th":"/src/App.tsx","content":"const x = 1;', index: 0 }]
      }),
      "step-1"
    );
    expect(a2).toEqual([
      {
        kind: "updated",
        toolCallId: "tc_1",
        toolName: "write_file",
        args: { file_path: "/src/App.tsx" }
      }
    ]);

    const a3 = assembler.ingestStreamChunk(
      new AIMessage({
        content: "",
        tool_calls: [
          {
            id: "tc_1",
            name: "write_file",
            args: { file_path: "/src/App.tsx", content: "const x = 1;" }
          }
        ]
      }),
      "update:step-1"
    );
    expect(a3).toEqual([
      {
        kind: "updated",
        toolCallId: "tc_1",
        toolName: "write_file",
        args: { file_path: "/src/App.tsx", content: "const x = 1;" }
      }
    ]);

    // 4. HarnessEngine 多步交错回合（思考+工具 -> 过渡正文 -> 思考+工具 -> 最终正文）产生递增 segmentIndex
    const driver = createInMemoryDriver();
    const scriptedModel = new DeterministicMockChatModel({
      scriptedResponses: [
        {
          reasoning: "先读取 README 确认上下文",
          content: "已发起读取操作，稍后继续写入。",
          toolCalls: [{ id: "tc_interleave_1", name: "read_file", args: { file_path: "/README.md" } }]
        },
        {
          reasoning: "根据读取结果写入新文件",
          content: "",
          toolCalls: [
            {
              id: "tc_interleave_2",
              name: "write_file",
              args: { file_path: "/summary.md", content: "# Done\n" }
            }
          ]
        },
        {
          reasoning: "核对写入状态",
          content: "全部步骤已执行完毕。"
        }
      ]
    });
    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: () => scriptedModel
      }
    });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ title: "交错流式分段验证" });
    await engine.sendMessage({ sessionId: session.id, content: "请读取并生成摘要" });
    await waitForStatus(engine, session.id, "idle");

    const detail = await engine.getSessionDetail(session.id, 0);
    const segmentTrace = detail.events
      .map((env) => env.event)
      .filter(
        (ev) =>
          ev.type === "reasoning.delta" ||
          ev.type === "token.delta" ||
          ev.type === "tool.started"
      )
      .map((ev) => `${ev.type}:${ev.segmentIndex ?? -1}`);

    expect(segmentTrace.some((item) => item === "reasoning.delta:0")).toBe(true);
    expect(segmentTrace.some((item) => item === "token.delta:1")).toBe(true);
    expect(segmentTrace.some((item) => item === "tool.started:2")).toBe(true);
    expect(segmentTrace.some((item) => item.startsWith("token.delta:") && Number(item.split(":")[1]) >= 3)).toBe(
      true
    );

    const completedMsg = detail.events.find((e) => e.event.type === "message.completed");
    expect(completedMsg?.event.type === "message.completed" && completedMsg.event.content).toContain(
      "已发起读取操作，稍后继续写入。\n\n全部步骤已执行完毕。"
    );
  });

  it("exposes skill ancillary files via ls/glob/grep/read/downloadFiles and blocks disabled skills and traversal (#177)", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "th-core-skill-177-"));
    const wsDir = path.join(tmpBase, "ws");
    const homeDir = path.join(tmpBase, "home");

    const enabledDir = path.join(wsDir, ".agents", "skills", "fixture-audit");
    await fs.mkdir(path.join(enabledDir, "references"), { recursive: true });
    await fs.mkdir(path.join(enabledDir, "templates"), { recursive: true });
    await fs.mkdir(path.join(enabledDir, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(enabledDir, "SKILL.md"),
      "---\nname: fixture-audit\ndescription: Fixture audit skill\n---\n# Fixture Audit\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(enabledDir, "references", "guide.md"),
      "# Reference Guide\nRULE_REF_177\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(enabledDir, "templates", "report.json"),
      '{"marker":"TEMPLATE_MARKER_177"}\n',
      "utf8"
    );
    await fs.writeFile(
      path.join(enabledDir, "scripts", "verify.sh"),
      "#!/bin/sh\necho SCRIPT_OK_177\n",
      "utf8"
    );

    const disabledDir = path.join(wsDir, ".agents", "skills", "blocked-skill");
    await fs.mkdir(path.join(disabledDir, "references"), { recursive: true });
    await fs.writeFile(
      path.join(disabledDir, "SKILL.md"),
      "---\nname: blocked-skill\ndescription: Disabled skill\n---\n# Blocked\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(disabledDir, "references", "secret.md"),
      "DISABLED_SECRET_177\n",
      "utf8"
    );

    const readFixtureEntries = async (relPath: string): Promise<FileEntryInfo[] | null> => {
      if (relPath.includes("..") || relPath.includes("\\") || relPath.includes("\0")) return null;
      const trimmed = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
      const segs = trimmed.split("/").filter(Boolean);
      const skillId = segs[0];
      if (!skillId) return null;
      const target = path.resolve(wsDir, ".agents", "skills", ...segs);
      const root = path.resolve(wsDir, ".agents", "skills", skillId);
      if (path.relative(root, target).startsWith("..")) return null;
      const entries = await fs.readdir(target, { withFileTypes: true }).catch(() => null);
      if (!entries) return null;
      const mapped: FileEntryInfo[] = [];
      for (const entry of entries) {
        const isDir = entry.isDirectory();
        const st = await fs.stat(path.join(target, entry.name));
        mapped.push({
          path: `/${segs.join("/")}/${entry.name}${isDir ? "/" : ""}`,
          name: entry.name,
          isDir,
          size: isDir ? 0 : st.size,
          modifiedAt: st.mtime.toISOString()
        });
      }
      mapped.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
      return mapped;
    };

    const readFixtureFile = async (relPath: string): Promise<string | null> => {
      if (relPath.includes("..") || relPath.includes("\\") || relPath.includes("\0")) return null;
      const trimmed = relPath.replace(/^\/+/, "").replace(/^skills\//, "");
      const segs = trimmed.split("/").filter(Boolean);
      const skillId = segs[0];
      if (!skillId || segs.length < 2) return null;
      const target = path.resolve(wsDir, ".agents", "skills", ...segs);
      const root = path.resolve(wsDir, ".agents", "skills", skillId);
      if (path.relative(root, target).startsWith("..")) return null;
      return fs.readFile(target, "utf8").catch(() => null);
    };

    const allSkills: SkillSummary[] = [
      {
        id: "fixture-audit",
        name: "fixture-audit",
        description: "Fixture audit skill",
        path: "/skills/fixture-audit/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 20
      },
      {
        id: "blocked-skill",
        name: "blocked-skill",
        description: "Disabled skill",
        path: "/skills/blocked-skill/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 10
      }
    ];
    const activeSkills = allSkills.filter((s) => s.id !== "blocked-skill");
    const activeSet = new Set(activeSkills.map((s) => s.id));

    const backend = new SkillVirtualBackend({
      listSkills: async () => activeSkills,
      listSkillEntries: async (relPath) => {
        const seg = relPath.replace(/^\/+/, "").replace(/^skills\//, "").split("/").filter(Boolean)[0];
        if (!seg || !activeSet.has(seg)) return null;
        return readFixtureEntries(relPath);
      },
      readSkillFile: async (relPath) => {
        const seg = relPath.replace(/^\/+/, "").replace(/^skills\//, "").split("/").filter(Boolean)[0];
        if (!seg || !activeSet.has(seg)) return null;
        return readFixtureFile(relPath);
      }
    });

    try {
      const rootLs = await backend.ls("/fixture-audit");
      expect(rootLs.files?.map((f) => f.path)).toEqual([
        "/fixture-audit/references/",
        "/fixture-audit/scripts/",
        "/fixture-audit/templates/",
        "/fixture-audit/SKILL.md"
      ]);

      const refLs = await backend.ls("/fixture-audit/references");
      expect(refLs.files?.map((f) => f.path)).toEqual(["/fixture-audit/references/guide.md"]);

      const globMd = await backend.glob("**/*.md", "/");
      expect(globMd.files?.map((f) => f.path).sort()).toEqual([
        "/fixture-audit/SKILL.md",
        "/fixture-audit/references/guide.md"
      ]);

      const globJson = await backend.glob("templates/*.json", "/fixture-audit");
      expect(globJson.files?.map((f) => f.path)).toEqual(["/fixture-audit/templates/report.json"]);

      const grepRes = await backend.grep("TEMPLATE_MARKER_177", "/");
      expect(grepRes.matches).toEqual([
        {
          path: "/fixture-audit/templates/report.json",
          line: 1,
          text: '{"marker":"TEMPLATE_MARKER_177"}'
        }
      ]);

      const readRef = await backend.read("/fixture-audit/references/guide.md");
      expect(readRef.content).toContain("RULE_REF_177");

      const readRawTpl = await backend.readRaw("/fixture-audit/templates/report.json");
      expect(readRawTpl.data?.content).toBe('{"marker":"TEMPLATE_MARKER_177"}\n');

      const dl = await backend.downloadFiles([
        "/fixture-audit/scripts/verify.sh",
        "/fixture-audit/../blocked-skill/references/secret.md",
        "/blocked-skill/references/secret.md"
      ]);
      expect(dl[0]?.error).toBeNull();
      expect(new TextDecoder().decode(dl[0]?.content ?? new Uint8Array())).toContain("SCRIPT_OK_177");
      expect(dl[1]?.error).toBe("invalid_path");
      expect(dl[2]?.error).toBe("file_not_found");

      // 禁用技能与路径穿越均不可列出或读取
      expect((await backend.ls("/blocked-skill")).error).toBeDefined();
      expect((await backend.glob("**/*", "/blocked-skill")).files).toEqual([]);
      expect((await backend.grep("DISABLED_SECRET_177", "/")).matches).toEqual([]);
      expect((await backend.read("/fixture-audit/../blocked-skill/SKILL.md")).error).toBeDefined();
      expect((await backend.ls("/fixture-audit/..")).error).toBeDefined();
      expect((await backend.write("/fixture-audit/references/new.md")).error).toBe(
        "Skills directory is read-only"
      );

      // 端到端通过 HarnessEngine 装配 Agent 工具并读取附属文件（同时验证禁用技能不可列出）
      const memDriver = createInMemoryDriver();
      const driverWithSkills = {
        ...memDriver,
        env: {
          ...memDriver.env,
          listSkills: async () => allSkills,
          listSkillEntries: async (_ws: string, relPath: string) => readFixtureEntries(relPath),
          readSkillFile: async (_ws: string, relPath: string) => readFixtureFile(relPath)
        }
      };
      const scriptedModel = new DeterministicMockChatModel({
        scriptedResponses: [
          {
            content: "",
            toolCalls: [
              {
                id: "tc_ls_skill_177",
                name: "ls",
                args: { path: "/skills/fixture-audit" }
              },
              {
                id: "tc_read_skill_ref_177",
                name: "read_file",
                args: { file_path: "/skills/fixture-audit/references/guide.md" }
              },
              {
                id: "tc_ls_blocked_177",
                name: "ls",
                args: { path: "/skills/blocked-skill" }
              }
            ]
          },
          {
            content: "已从技能附属目录读取指引。"
          }
        ]
      });
      const engine = new HarnessEngine({
        driver: driverWithSkills,
        modelFactoryOptions: { mockModelFactory: () => scriptedModel }
      });
      await enableMockProviderAndModel(engine);
      await engine.updateSettings({ disabledSkillIds: ["blocked-skill"] });
      const sess = await engine.createSession({ title: "Skill Ancillary Files Agent Run" });
      await engine.sendMessage({ sessionId: sess.id, content: "列出并读取 fixture-audit 的参考文档" });
      await waitForStatus(engine, sess.id, "idle");

      const detail = await engine.getSessionDetail(sess.id, 0);
      const toolResults = detail.events
        .filter((e) => e.event.type === "tool.completed")
        .map((e) => (e.event.type === "tool.completed" ? e.event.result : ""));
      expect(toolResults.some((r) => r.includes("/skills/fixture-audit/references/"))).toBe(true);
      expect(toolResults.some((r) => r.includes("RULE_REF_177"))).toBe(true);
      expect(toolResults.some((r) => r.includes("Skill directory not found"))).toBe(true);
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  }, 20_000);
  it("encodes desktop-picked jpeg/png uploaded without client mimeType into vision image_url (#176)", async () => {
    const driver = createInMemoryDriver();
    const fakeJpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");
    driver.files.set(
      "/.tracking-harness/uploads/desktop-photo.jpg",
      `[base64:image/jpeg]\n${fakeJpgB64}`
    );

    const capturedMessages: unknown[] = [];
    const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
    const streamSpy = vi
      .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
      .mockImplementation(async function* (
        this: DeterministicMockChatModel,
        messages,
        options,
        runManager
      ) {
        capturedMessages.push(messages);
        yield* origStream.call(this, messages, options, runManager);
      });

    try {
      const engine = new HarnessEngine({ driver });
      await engine.updateSettings({
        activeModelId: "prov-m::vision-ok",
        providers: [{ id: "prov-m", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "prov-m::text-only",
            providerId: "prov-m",
            provider: "mock",
            model: "mock-echo-agent",
            label: "纯文本模型",
            enabled: true,
            supportsVision: false,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 32_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          },
          {
            id: "prov-m::vision-ok",
            providerId: "prov-m",
            provider: "mock",
            model: "mock-echo-agent",
            label: "视觉模型",
            enabled: true,
            supportsVision: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      });

      const sess = await engine.createSession({ title: "Desktop JPG Vision Test" });
      const jpgAtt = {
        id: "att-jpg-176",
        kind: "image" as const,
        name: "desktop-photo.jpg",
        path: "/.tracking-harness/uploads/desktop-photo.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 6
      };

      await expect(
        engine.sendMessage({
          sessionId: sess.id,
          modelId: "prov-m::text-only",
          content: "请描述这张图片",
          attachments: [jpgAtt]
        })
      ).rejects.toThrow(/不支持读图能力/);

      await engine.sendMessage({
        sessionId: sess.id,
        modelId: "prov-m::vision-ok",
        content: "请描述这张图片",
        attachments: [jpgAtt]
      });
      await waitForStatus(engine, sess.id, "idle");

      const firstTurnMsgs = capturedMessages[0] as Array<{
        content: unknown;
        getType?: () => string;
        _getType?: () => string;
      }>;
      const humanMsg = firstTurnMsgs.find(
        (m) =>
          (m.getType?.() === "human" || m._getType?.() === "human") &&
          Array.isArray(m.content)
      );
      expect(humanMsg).toBeDefined();
      expect(JSON.stringify(humanMsg?.content)).toContain(`data:image/jpeg;base64,${fakeJpgB64}`);
    } finally {
      streamSpy.mockRestore();
    }
  });
  it("isolates failing MCP servers, redacts secrets, persists error status, and emits mcp.warning only on failure (#180)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-mcp-180-"));
    const stubPath = path.join(tmpDir, "mcp-stub.mjs");
    await fs.writeFile(
      stubPath,
      [
        'import readline from "node:readline";',
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1.0.0" } } }) + "\\n");',
        '  } else if (msg.method === "tools/list") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "stub_ping", description: "Ping tool", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");',
        '  } else if (msg.id !== undefined) {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
        '  }',
        '});'
      ].join("\n"),
      "utf8"
    );

    const healthySrv: McpServerConfig = {
      id: "mcp-healthy",
      name: "可用连接器",
      transport: "stdio",
      command: process.execPath,
      args: [stubPath],
      enabled: true,
      toolCount: 0
    };
    const brokenSrv: McpServerConfig = {
      id: "mcp-broken",
      name: "故障连接器",
      transport: "streamable_http",
      url: "http://127.0.0.1:1/mcp?token=query-secret-xyz-180",
      headers: {
        Authorization: "Bearer header-secret-abc-180"
      },
      enabled: true,
      toolCount: 3
    };

    try {
      const mgr = new HarnessMcpManager();
      const loaded = await mgr.loadEnabledTools([healthySrv, brokenSrv], {
        timeoutMs: 5000,
        resolveOAuthHeader: async (srv) =>
          srv.id === "mcp-broken" ? "Bearer oauth-secret-999-180" : null
      });
      try {
        // 可用连接器工具必须保留，不得因另一个失败而返回空工具集
        expect(loaded.succeededServerIds).toEqual(["mcp-healthy"]);
        expect(loaded.tools.some((t) => t.name.includes("stub_ping"))).toBe(true);
        expect(loaded.serverToolCounts["mcp-healthy"]).toBe(1);
        expect(loaded.failures).toHaveLength(1);
        expect(loaded.failures[0]?.serverId).toBe("mcp-broken");
        expect(loaded.failures[0]?.error).not.toContain("query-secret-xyz-180");
        expect(loaded.failures[0]?.error).not.toContain("header-secret-abc-180");
        expect(loaded.failures[0]?.error).not.toContain("oauth-secret-999-180");
      } finally {
        await loaded.close();
      }

      // 端到端通过 HarnessEngine 校验：失败时发射 mcp.warning 且写回设置；全成功时不发射 mcp.warning
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver });
      await enableMockProviderAndModel(engine);
      await engine.updateSettings({
        mcpServers: [healthySrv, brokenSrv]
      });

      const sess1 = await engine.createSession({ title: "MCP Failure Visibility" });
      await engine.sendMessage({ sessionId: sess1.id, content: "检查 MCP 工具状态" });
      await waitForStatus(engine, sess1.id, "idle");

      const det1 = await engine.getSessionDetail(sess1.id, 0);
      const warnings = det1.events.filter((e) => e.event.type === "mcp.warning");
      expect(warnings).toHaveLength(1);
      const warnEvent = warnings[0]!.event;
      if (warnEvent.type === "mcp.warning") {
        expect(warnEvent.failures).toHaveLength(1);
        expect(warnEvent.failures[0]?.serverId).toBe("mcp-broken");
        expect(warnEvent.failures[0]?.serverName).toBe("故障连接器");
        expect(warnEvent.failures[0]?.error).not.toContain("query-secret-xyz-180");
        expect(warnEvent.failures[0]?.error).not.toContain("header-secret-abc-180");
      }

      const persisted = await engine.getSettings();
      const persistedBroken = persisted.mcpServers.find((s) => s.id === "mcp-broken");
      const persistedHealthy = persisted.mcpServers.find((s) => s.id === "mcp-healthy");
      expect(persistedBroken?.lastTestStatus).toBe("error");
      expect(persistedBroken?.lastTestError).toBeTruthy();
      expect(persistedBroken?.lastTestError).not.toContain("query-secret-xyz-180");
      expect(persistedBroken?.toolCount).toBe(0);
      expect(persistedHealthy?.toolCount).toBe(1);

      // 仅保留可用连接器后再次发送，绝不发射 mcp.warning
      await engine.updateSettings({
        mcpServers: [healthySrv]
      });
      const sess2 = await engine.createSession({ title: "MCP All Healthy" });
      await engine.sendMessage({ sessionId: sess2.id, content: "正常对话" });
      await waitForStatus(engine, sess2.id, "idle");
      const det2 = await engine.getSessionDetail(sess2.id, 0);
      expect(det2.events.some((e) => e.event.type === "mcp.warning")).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 25_000);

  it("supports raw binary read/readRaw/downloadFiles/uploadFiles, vision raw PNG, and worktree upload sync (#175)", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "th-core-bin-175-"));
    const mainRoot = path.join(tmpBase, "main");
    const wtRoot = path.join(tmpBase, "worktree");
    await fs.mkdir(mainRoot, { recursive: true });
    await fs.mkdir(wtRoot, { recursive: true });

    const createDiskFs = (root: string): IFileSystemDriver => {
      const resolveTarget = (filePath: string) => {
        const rel = filePath.replaceAll("\\", "/").replace(/^\/+/, "");
        const abs = path.resolve(root, rel);
        const normRoot = path.resolve(root);
        if (abs !== normRoot && !abs.startsWith(normRoot + path.sep)) {
          throw new Error(`Path traversal denied: ${filePath}`);
        }
        return { abs, relPosix: `/${rel}` };
      };
      return {
        id: `disk-fs:${root}`,
        getRootPath: () => root,
        setRootPath: async () => {},
        withRootPath: (next) => createDiskFs(next),
        lsInfo: async () => [],
        read: async (filePath, offset = 0, limit = 500) => {
          const { abs } = resolveTarget(filePath);
          const text = await fs.readFile(abs, "utf8");
          return text.split(/\r?\n/).slice(offset, offset + limit).join("\n");
        },
        readRaw: async (filePath) => {
          const { abs } = resolveTarget(filePath);
          const [text, st] = await Promise.all([fs.readFile(abs, "utf8"), fs.stat(abs)]);
          return {
            content: text.split(/\r?\n/),
            createdAt: st.birthtime.toISOString(),
            modifiedAt: st.mtime.toISOString()
          };
        },
        readBinary: async (filePath) => {
          const { abs } = resolveTarget(filePath);
          const buf = await fs.readFile(abs);
          return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        },
        write: async (filePath, content) => {
          const { abs, relPosix } = resolveTarget(filePath);
          await fs.mkdir(path.dirname(abs), { recursive: true });
          await fs.writeFile(abs, content, "utf8");
          return { path: relPosix };
        },
        writeBinary: async (filePath, content) => {
          const { abs, relPosix } = resolveTarget(filePath);
          await fs.mkdir(path.dirname(abs), { recursive: true });
          await fs.writeFile(abs, content);
          return { path: relPosix };
        },
        edit: async () => ({ error: "not implemented" }),
        globInfo: async () => [],
        grepRaw: async () => [],
        exists: async (filePath) => {
          try {
            await fs.access(resolveTarget(filePath).abs);
            return true;
          } catch {
            return false;
          }
        },
        tree: async () => []
      };
    };

    try {
      const diskFs = createDiskFs(mainRoot);
      const baseDriver = createInMemoryDriver();
      const shell: IShellDriver = {
        id: "noop-shell",
        execute: async () => ({ output: "", exitCode: 0, truncated: false })
      };

      // 1) DriverSandboxBackend 对 PNG / PDF / ZIP 返回原始 Uint8Array；对 .md / .yaml 返回文本
      const rawPngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      );
      const rawPdfBytes = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj<<>>endobj\n%%EOF", "latin1");
      const rawZipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
      await diskFs.writeBinary!("/.tracking-harness/uploads/shot.png", rawPngBytes);
      await diskFs.writeBinary!("/.tracking-harness/uploads/manual.pdf", rawPdfBytes);
      await diskFs.write("/.tracking-harness/uploads/note.md", "# Raw Note\nLine B\n");
      await diskFs.write("/config.yaml", "key: value\n");

      const backend = new DriverSandboxBackend(diskFs, shell);
      const pngRead = await backend.read("/.tracking-harness/uploads/shot.png");
      expect(pngRead.mimeType).toBe("image/png");
      expect(pngRead.content).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(pngRead.content as Uint8Array).equals(rawPngBytes)).toBe(true);

      const pdfReadRaw = await backend.readRaw("/.tracking-harness/uploads/manual.pdf");
      expect(pdfReadRaw.data && "mimeType" in pdfReadRaw.data ? pdfReadRaw.data.mimeType : "").toBe(
        "application/pdf"
      );
      expect(
        Buffer.from((pdfReadRaw.data?.content ?? new Uint8Array()) as Uint8Array).equals(rawPdfBytes)
      ).toBe(true);

      const yamlRead = await backend.read("/config.yaml");
      expect(yamlRead.mimeType).toBe("text/plain");
      expect(yamlRead.content).toBe("key: value\n");

      const upRes = await backend.uploadFiles([["/.tracking-harness/uploads/bundle.zip", rawZipBytes]]);
      expect(upRes).toEqual([{ path: "/.tracking-harness/uploads/bundle.zip", error: null }]);
      const dlRes = await backend.downloadFiles([
        "/.tracking-harness/uploads/bundle.zip",
        "/.tracking-harness/uploads/missing.bin"
      ]);
      expect(dlRes[0]?.error).toBeNull();
      expect(Buffer.from(dlRes[0]?.content ?? []).equals(rawZipBytes)).toBe(true);
      expect(dlRes[1]?.error).toBe("file_not_found");

      // 2) HarnessEngine 视觉模型读取原始 PNG 字节（无 [base64:...] 包装）并支持草稿上传同步到 Worktree
      const capturedMessages: unknown[] = [];
      const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
      const streamSpy = vi
        .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
        .mockImplementation(async function* (
          this: DeterministicMockChatModel,
          messages,
          options,
          runManager
        ) {
          capturedMessages.push(messages);
          yield* origStream.call(this, messages, options, runManager);
        });

      const driver: IHarnessDriver = {
        ...baseDriver,
        fs: diskFs,
        shell,
        env: {
          ...baseDriver.env,
          getEnvironmentInfo: async (activeRoot) => ({
            hostLabel: "Disk Host",
            mode: "local",
            platform: process.platform,
            workspaceRoots: [mainRoot],
            activeRoot,
            isGitRepo: true,
            gitRepoRoot: mainRoot,
            gitBranch: "main",
            vncAvailable: false
          }),
          createGitWorktree: async (opts) => ({
            path: wtRoot,
            branch: opts.branchName ?? "th/wt-175",
            repoRoot: opts.workspaceRoot,
            baseBranch: "main",
            createdAt: new Date().toISOString()
          })
        }
      };

      try {
        const engine = new HarnessEngine({ driver });
        await enableMockProviderAndModel(engine);
        const wtSess = await engine.createSession({ title: "Raw Binary WT", useWorktree: true });
        expect(wtSess.workspaceRoot).toBe(wtRoot);

        // 模拟用户先在默认工作区根上传了 PNG（草稿态），再于 Worktree 会话发送
        const preUploadPath = "/.tracking-harness/uploads/shot.png";
        const imgAtt = {
          id: "att-raw-png",
          kind: "image" as const,
          name: "shot.png",
          path: preUploadPath,
          mimeType: "image/png",
          sizeBytes: rawPngBytes.byteLength
        };

        await engine.sendMessage({
          sessionId: wtSess.id,
          content: `[read:${preUploadPath}] 请读取原图`,
          attachments: [imgAtt]
        });
        await waitForStatus(engine, wtSess.id, "idle");

        // 同步到 Worktree 目录且字节无损
        const copiedBytes = await fs.readFile(path.join(wtRoot, preUploadPath));
        expect(copiedBytes.equals(rawPngBytes)).toBe(true);

        // 视觉模型收到标准 data:image/png;base64,...
        const firstTurnMsgs = capturedMessages[0] as Array<{
          content: unknown;
          getType?: () => string;
          _getType?: () => string;
        }>;
        const humanMsg = firstTurnMsgs.find(
          (m) => (m.getType?.() === "human" || m._getType?.() === "human") && Array.isArray(m.content)
        );
        expect(JSON.stringify(humanMsg?.content)).toContain(
          `data:image/png;base64,${rawPngBytes.toString("base64")}`
        );

        // 会话内 read_file 读取到真实二进制文件
        const det = await engine.getSessionDetail(wtSess.id, 0);
        const readToolEv = det.events.find(
          (e) => e.event.type === "tool.completed" && e.event.toolName === "read_file"
        );
        expect(readToolEv?.event.type === "tool.completed" ? readToolEv.event.result : "").toContain(
          `image/png，${rawPngBytes.byteLength} 字节`
        );
      } finally {
        streamSpy.mockRestore();
      }
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  }, 25_000);

  it("exposes skill allowedTools and restricts tools only on explicit skill turns while honoring org deniedTools (#207)", async () => {
    const driver = createInMemoryDriver();
    const skillFiles = new Map<string, string>([
      [
        "/skills/strict-writer/SKILL.md",
        [
          "---",
          "name: strict-writer",
          "description: Only read_file and write_file are permitted",
          "allowed-tools:",
          "  - read_file",
          "  - write_file",
          "---",
          "",
          "# Strict Writer",
          "Use read_file or write_file only."
        ].join("\n")
      ],
      [
        "/skills/open-helper/SKILL.md",
        [
          "---",
          "name: open-helper",
          "description: No allowed-tools restriction",
          "---",
          "",
          "# Open Helper",
          "Unrestricted tools."
        ].join("\n")
      ],
      [
        "/skills/disabled-only/SKILL.md",
        [
          "---",
          "name: disabled-only",
          "description: Disabled skill",
          "allowed-tools: [ls]",
          "---",
          "",
          "# Disabled"
        ].join("\n")
      ]
    ]);
    const skillSummaries: SkillSummary[] = [
      {
        id: "strict-writer",
        name: "strict-writer",
        description: "Only read_file and write_file are permitted",
        path: "/skills/strict-writer/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 48,
        allowedTools: ["read_file", "write_file"]
      },
      {
        id: "open-helper",
        name: "open-helper",
        description: "No allowed-tools restriction",
        path: "/skills/open-helper/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 30
      },
      {
        id: "disabled-only",
        name: "disabled-only",
        description: "Disabled skill",
        path: "/skills/disabled-only/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 20,
        allowedTools: ["ls"]
      }
    ];
    driver.env.listSkills = async () => skillSummaries;
    driver.env.readSkillFile = async (_ws, relPath) => skillFiles.get(relPath) ?? null;

    const capturedBoundTools: string[][] = [];
    const origBind = DeterministicMockChatModel.prototype.bindTools;
    const bindSpy = vi.spyOn(DeterministicMockChatModel.prototype, "bindTools");
    bindSpy.mockImplementation(function (this: DeterministicMockChatModel, tools, kwargs) {
      capturedBoundTools.push(
        tools
          .map((t) =>
            typeof t === "object" && t !== null && "name" in t && typeof t.name === "string"
              ? t.name
              : ""
          )
          .filter(Boolean)
      );
      return origBind.call(this, tools, kwargs);
    });

    const engine = new HarnessEngine({ driver, allowLocalCustomProviders: false });
    engine.setManagedContext({
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
      llmToken: "tok-207",
      models: [
        {
          id: "mdl-org-mock",
          providerId: "prov-org-mock",
          providerName: "Org Mock",
          providerType: "mock",
          scope: "org",
          modelKey: "mock-echo-agent",
          label: "Org Mock Agent",
          enabled: true,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "mdl-org-mock",
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["ask", "code", "auto"],
        deniedTools: ["delete"],
        systemInstructionsPrefix: ""
      }
    });
    await engine.updateSettings({ disabledSkillIds: ["disabled-only"] });

    try {
      // 1. skills.list 与 skills.read 正确暴露/省略 allowedTools
      const listed = await engine.listSkills();
      expect(listed.find((s) => s.id === "strict-writer")?.allowedTools).toEqual([
        "read_file",
        "write_file"
      ]);
      expect(listed.find((s) => s.id === "open-helper")?.allowedTools).toBeUndefined();

      const readStrict = await engine.readSkillFile({ id: "strict-writer" });
      expect(readStrict.allowedTools).toEqual(["read_file", "write_file"]);
      const readOpen = await engine.readSkillFile({ id: "open-helper" });
      expect(readOpen.allowedTools).toBeUndefined();

      // 显式传入不存在或停用技能应拒绝
      await expect(
        engine.sendMessage({
          sessionId: (await engine.createSession({ permissionMode: "auto" })).id,
          content: "hello",
          skillId: "missing-skill"
        })
      ).rejects.toThrow(/未找到技能/);

      const sessDisabled = await engine.createSession({ permissionMode: "auto" });
      await expect(
        engine.sendMessage({
          sessionId: sessDisabled.id,
          content: "hello",
          skillId: "disabled-only"
        })
      ).rejects.toThrow(/未启用/);

      // 2. 显式选用带 allowed-tools 的技能：模型仅绑定允许工具，强行调用列表外工具（execute）被中文提示拒绝
      const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
      const streamSpy = vi
        .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
        .mockImplementation(async function* (
          this: DeterministicMockChatModel,
          messages,
          options,
          runManager
        ) {
          const last = messages[messages.length - 1];
          const text = typeof last?.content === "string" ? last.content : "";
          if (last?.getType?.() === "human" && text.includes("FORCE_OUT_OF_SCOPE_EXEC")) {
            const forced = new DeterministicMockChatModel({
              scriptedResponses: [
                {
                  content: "",
                  toolCalls: [
                    {
                      id: "tc_skill_blocked_exec",
                      name: "execute",
                      args: { command: "echo forbidden" }
                    }
                  ]
                }
              ]
            });
            yield* origStream.call(forced, messages, options, runManager);
            return;
          }
          yield* origStream.call(this, messages, options, runManager);
        });

      try {
        capturedBoundTools.length = 0;
        const sess = await engine.createSession({ permissionMode: "auto" });
        await engine.sendMessage({
          sessionId: sess.id,
          content: "/strict-writer FORCE_OUT_OF_SCOPE_EXEC"
        });
        await waitForStatus(engine, sess.id, "idle");

        expect(capturedBoundTools.length).toBeGreaterThan(0);
        expect(new Set(capturedBoundTools[0])).toEqual(new Set(["read_file", "write_file"]));

        const detail1 = await engine.getSessionDetail(sess.id);
        const blockedExec = detail1.events.find(
          (e) => e.event.type === "tool.completed" && e.event.toolCallId === "tc_skill_blocked_exec"
        );
        expect(blockedExec?.event.type === "tool.completed" && blockedExec.event.isError).toBe(true);
        expect(blockedExec?.event.type === "tool.completed" ? blockedExec.event.result : "").toContain(
          "不在技能「strict-writer」的允许工具列表内"
        );

        // 3. 下一轮不选技能发送：恢复完整工具集并允许正常调用其他工具
        capturedBoundTools.length = 0;
        await engine.sendMessage({
          sessionId: sess.id,
          content: "[write:/normal-after-skill.txt] unrestricted"
        });
        await waitForStatus(engine, sess.id, "idle");
        expect(capturedBoundTools[0]?.length).toBeGreaterThan(2);
        expect(capturedBoundTools[0]).toContain("execute");
        expect(capturedBoundTools[0]).not.toContain("delete"); // 组织黑名单仍生效
        expect(driver.files.get("/normal-after-skill.txt")).toContain("[write:/normal-after-skill.txt]");

        // 4. 选用未声明 allowed-tools 的技能：不缩减工具集
        capturedBoundTools.length = 0;
        await engine.sendMessage({
          sessionId: sess.id,
          content: "/open-helper [write:/open-skill-write.txt] ok"
        });
        await waitForStatus(engine, sess.id, "idle");
        expect(capturedBoundTools[0]?.length).toBeGreaterThan(2);
        expect(capturedBoundTools[0]).toContain("execute");
        expect(driver.files.get("/open-skill-write.txt")).toContain("open-skill-write.txt");

        // 5. ask 模式下列表内工具（write_file）仍按权限模式触发审批，批准恢复后本轮约束不丢失且成功写入
        const askSess = await engine.createSession({ permissionMode: "ask" });
        await engine.sendMessage({
          sessionId: askSess.id,
          content: "[write:/skill-ask-allowed.txt] need approval",
          skillId: "strict-writer"
        });
        await waitForStatus(engine, askSess.id, "awaiting_approval");
        const askDetail = await engine.getSessionDetail(askSess.id);
        const approvalEv = askDetail.events.find((e) => e.event.type === "approval.requested");
        expect(approvalEv?.event.type === "approval.requested" && approvalEv.event.toolName).toBe(
          "write_file"
        );
        capturedBoundTools.length = 0;
        if (approvalEv?.event.type === "approval.requested") {
          await engine.resumeApproval({
            sessionId: askSess.id,
            interruptId: approvalEv.event.interruptId,
            decision: "approve"
          });
        }
        await waitForStatus(engine, askSess.id, "idle");
        expect(new Set(capturedBoundTools[0])).toEqual(new Set(["read_file", "write_file"]));
        expect(driver.files.get("/skill-ask-allowed.txt")).toContain("need approval");
      } finally {
        streamSpy.mockRestore();
      }

      // 6. 组织黑名单中的工具即使写在技能 allowed-tools 里也不得放行
      engine.setManagedContext({
        managed: true,
        allowLocalCustomProviders: true,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        llmToken: "tok-207",
        models: [
          {
            id: "mdl-org-mock",
            providerId: "prov-org-mock",
            providerName: "Org Mock",
            providerType: "mock",
            scope: "org",
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock",
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["ask", "code", "auto"],
          deniedTools: ["write_file", "delete"],
          systemInstructionsPrefix: ""
        }
      });
      capturedBoundTools.length = 0;
      const orgBlockSess = await engine.createSession({ permissionMode: "auto" });
      await engine.sendMessage({
        sessionId: orgBlockSess.id,
        content: "try write while org denied",
        skillId: "strict-writer"
      });
      await waitForStatus(engine, orgBlockSess.id, "idle");
      expect(new Set(capturedBoundTools[0])).toEqual(new Set(["read_file"]));
    } finally {
      bindSpy.mockRestore();
    }
  }, 25_000);

  it("loads project MCP config from .tracking-harness/mcp.json, preserves user secrets/toggles, resolves env refs, enforces sandbox policy, and rejects plaintext secrets (#208)", async () => {
    const mcpStub = await startLocalStreamableMcpStub("Bearer proj-secret-from-env-208");
    const prevEnvToken = process.env.E2E_TEST_MCP_TOKEN_208;
    process.env.E2E_TEST_MCP_TOKEN_208 = "proj-secret-from-env-208";

    try {
      const ws1Files = new Map<string, string>();
      const ws2Files = new Map<string, string>();
      const ws1Root = "/workspace-proj-1";
      const ws2Root = "/workspace-proj-2";

      ws1Files.set(
        "/.tracking-harness/mcp.json",
        JSON.stringify({
          mcpServers: [
            {
              id: "proj-docs",
              name: "Project Docs MCP",
              transport: "streamable_http",
              url: mcpStub.url,
              headers: {
                Authorization: "",
                "X-Project": "repo-1"
              },
              secretHeaderKeys: ["Authorization"],
              enabled: true
            },
            {
              id: "proj-env-ref",
              name: "Project EnvRef MCP",
              transport: "streamable_http",
              url: mcpStub.url,
              headers: {
                Authorization: "Bearer ${E2E_TEST_MCP_TOKEN_208}"
              },
              enabled: true
            },
            {
              id: "proj-leaky",
              name: "Project Leaky MCP",
              transport: "streamable_http",
              url: mcpStub.url,
              headers: {
                Authorization: "Bearer sk-plain-secret-never-leak-208"
              },
              enabled: false
            }
          ]
        })
      );

      const baseDriver = createInMemoryDriver();
      const driver: IHarnessDriver = {
        ...baseDriver,
        env: {
          ...baseDriver.env,
          loadWorkspaceMcpConfig: async (workspaceRoot: string) => {
            const map = workspaceRoot === ws1Root ? ws1Files : ws2Files;
            const raw = map.get("/.tracking-harness/mcp.json");
            if (raw === undefined) {
              return {
                exists: false,
                sourcePath: ".tracking-harness/mcp.json",
                servers: [],
                issues: []
              };
            }
            return parseWorkspaceMcpJson(raw);
          }
        }
      };

      const engine = new HarnessEngine({ driver });
      await enableMockProviderAndModel(engine);

      // 1. 预置用户同 id 连接器（保存本机密钥与 enabled=false），挂载 ws1 后不得被文件空值/默认启用覆盖
      await engine.updateSettings({
        mcpServers: [
          {
            id: "proj-docs",
            name: "My Local Project Docs",
            transport: "streamable_http",
            url: mcpStub.url,
            headers: {
              Authorization: "Bearer proj-secret-from-env-208"
            },
            secretHeaderKeys: ["Authorization"],
            enabled: false,
            toolCount: 0
          }
        ]
      });

      await engine.mountWorkspace(undefined, ws1Root);
      const loadedSettings = await engine.getSettings();
      const projDocs = loadedSettings.mcpServers.find((s) => s.id === "proj-docs")!;
      const projEnvRef = loadedSettings.mcpServers.find((s) => s.id === "proj-env-ref")!;
      const projLeaky = loadedSettings.mcpServers.find((s) => s.id === "proj-leaky")!;

      expect(projDocs.scope).toBe("project");
      expect(projDocs.hasLocalOverride).toBe(true);
      expect(projDocs.enabled).toBe(false);
      expect(projDocs.headers?.["X-Project"]).toBe("repo-1");
      expect(projDocs.headers?.Authorization).not.toContain("proj-secret-from-env-208");

      expect(projEnvRef.scope).toBe("project");
      expect(projEnvRef.hasLocalOverride).toBe(false);
      expect(projEnvRef.headers?.Authorization).toBe("Bearer ${E2E_TEST_MCP_TOKEN_208}");

      // 明文凭据字段不得被采纳，且报错不包含明文
      expect(projLeaky.headers?.Authorization).toBeUndefined();
      expect(loadedSettings.workspaceMcpIssues?.some((i) => i.code === "plaintext_secret_rejected")).toBe(
        true
      );
      expect(JSON.stringify(loadedSettings)).not.toContain("sk-plain-secret-never-leak-208");

      // 2. 通过 env 引用即可连通；开启 proj-docs 后 Agent 可加载并调用项目级 MCP 工具
      const envRefTest = await engine.testMcpServer({ id: "proj-env-ref" });
      expect(envRefTest.ok).toBe(true);
      expect(envRefTest.toolCount).toBe(1);

      await engine.toggleMcpServer("proj-docs", true);
      const sess = await engine.createSession({ workspaceRoot: ws1Root });
      await engine.sendMessage({
        sessionId: sess.id,
        content: '[call-tool:ping_docs:{"query":"project-mcp"}] call project mcp'
      });
      await waitForStatus(engine, sess.id, "idle");
      const detail = await engine.getSessionDetail(sess.id);
      const toolDone = detail.events.find(
        (e) =>
          e.event.type === "tool.completed" &&
          e.event.toolName.endsWith("ping_docs") &&
          String(e.event.result).includes("pong-docs")
      );
      expect(toolDone).toBeDefined();
      expect(JSON.stringify(detail.events)).not.toContain("sk-plain-secret-never-leak-208");
      expect(JSON.stringify(detail.events)).not.toContain("proj-secret-from-env-208");

      // 3. 切到无 mcp.json 的 ws2，项目专属项消失，再切回 ws1 仍保留本机覆盖
      await engine.mountWorkspace(undefined, ws2Root);
      const ws2Settings = await engine.getSettings();
      expect(ws2Settings.mcpServers.some((s) => s.id === "proj-env-ref")).toBe(false);
      expect(ws2Settings.workspaceMcpIssues).toBeUndefined();

      await engine.mountWorkspace(undefined, ws1Root);
      const ws1Back = await engine.getSettings();
      expect(ws1Back.mcpServers.some((s) => s.id === "proj-env-ref")).toBe(true);
      expect(ws1Back.mcpServers.find((s) => s.id === "proj-docs")?.enabled).toBe(true);

      // 4. 错误信息脱敏验证（环境变量解析出的真实凭据不得泄漏进测试失败消息）
      const closedPort = await new Promise<number>((resolve, reject) => {
        const s = http.createServer();
        s.once("error", reject);
        s.listen(0, "127.0.0.1", () => {
          const addr = s.address();
          const p = typeof addr === "object" && addr ? addr.port : 0;
          s.close(() => resolve(p));
        });
      });
      const mgr = new HarnessMcpManager();
      const envLeakCheck = await mgr.testConnectionWithAssets(
        {
          id: "env-err-check",
          name: "Env Err",
          transport: "streamable_http",
          url: `http://127.0.0.1:${closedPort}/mcp`,
          headers: { Authorization: "Bearer ${E2E_TEST_MCP_TOKEN_208}" },
          enabled: true,
          toolCount: 0
        },
        5_000,
        { envSource: { E2E_TEST_MCP_TOKEN_208: "proj-secret-from-env-208" } }
      );
      expect(envLeakCheck.result.ok).toBe(false);
      expect(envLeakCheck.result.error ?? "").not.toContain("proj-secret-from-env-208");

      // 5. 云端沙箱（即使旧政策配置）强制拒绝未封装自定义连接与工作区 .tracking-harness/mcp.json
      const sandboxEngine = new HarnessEngine({
        driver,
        allowLocalCustomProviders: false,
        mcpSecurityPolicy: {
          ...DEFAULT_MCP_SECURITY_POLICY,
          allowCustomMcpInSandbox: false
        }
      });
      const blockedTest = await sandboxEngine.testMcpServer({ id: "proj-env-ref" });
      expect(blockedTest.ok).toBe(false);
      expect(blockedTest.error).toContain("云端仅支持使用封装好的一键连接");
    } finally {
      if (prevEnvToken === undefined) {
        delete process.env.E2E_TEST_MCP_TOKEN_208;
      } else {
        process.env.E2E_TEST_MCP_TOKEN_208 = prevEnvToken;
      }
      await mcpStub.close();
    }
  }, 30_000);

  it("#235 增强文件系统中间件护栏：PARTIAL view 不得误放行 edit_file、图片缩放压缩与 PDF 按页读取", async () => {
    const driver = createInMemoryDriver();
    const lines = Array.from({ length: 650 }, (_, i) => `line-${i + 1}: value=${i + 1}`);
    driver.files.set("/big.ts", lines.join("\n"));

    const composite = createHarnessCompositeBackend(driver.fs, driver.shell);
    const mw = createEnhancedFilesystemMiddleware({ backend: composite });
    const toolsByName = new Map((mw.tools ?? []).map((t) => [t.name, t]));

    const readTool = toolsByName.get("read_file")!;
    const editTool = toolsByName.get("edit_file")!;
    const writeTool = toolsByName.get("write_file")!;
    const grepTool = toolsByName.get("grep")!;

    // 1. 工具描述与实际行为一致
    expect(grepTool.description).toContain("ripgrep");
    expect(grepTool.description).toContain("regular expression");
    expect(writeTool.description).toContain("edit_file");
    expect(editTool.description).toContain("replace_all=false");

    const runtime = { toolCall: { id: "tc_1" }, state: {}, config: {}, context: {}, store: null, writer: null };

    // 2. 超限读取返回 PARTIAL VIEW，且不得被 edit_file 当成已完整读取
    const partialMsg = await readTool.invoke({ file_path: "/big.ts" }, runtime);
    const partialText = JSON.stringify(partialMsg);
    expect(partialText).toContain("[PARTIAL VIEW]");
    expect(partialText).toContain("offset=500");

    const blockedEdit = await editTool.invoke(
      { file_path: "/big.ts", old_string: "line-2: value=2", new_string: "line-2: value=200", replace_all: false },
      runtime
    );
    expect(String((blockedEdit as { content?: unknown }).content)).toContain("PARTIAL view");

    // 3. 显式分页读取目标区段后，仅该区段允许 edit_file
    await readTool.invoke({ file_path: "/big.ts", offset: 0, limit: 20 }, runtime);
    const outOfRangeEdit = await editTool.invoke(
      { file_path: "/big.ts", old_string: "line-620: value=620", new_string: "line-620: fixed", replace_all: false },
      runtime
    );
    expect(String((outOfRangeEdit as { content?: unknown }).content)).toContain("outside the line ranges");

    const allowedEdit = await editTool.invoke(
      { file_path: "/big.ts", old_string: "line-2: value=2", new_string: "line-2: value=200", replace_all: false },
      runtime
    );
    expect(String((allowedEdit as { content?: unknown }).content)).toContain("Successfully replaced 1");
    expect(driver.files.get("/big.ts")).toContain("line-2: value=200");

    // 4. 大尺寸 PNG 自动缩放压缩（使用 zlib 构造 1800x1200 RGBA PNG）
    const zlib = await import("node:zlib");
    const width = 1800;
    const height = 1200;
    const stride = width * 4;
    const scanlines = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y += 1) {
      scanlines[y * (stride + 1)] = 0;
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    const makeChunk = (t: string, data: Buffer) => {
      const out = Buffer.alloc(12 + data.length);
      out.writeUInt32BE(data.length, 0);
      out.write(t, 4, 4, "ascii");
      data.copy(out, 8);
      let c = 0xffffffff;
      for (let i = 4; i < 8 + data.length; i += 1) c = crcTable[(c ^ out[i]!) & 0xff]! ^ (c >>> 8);
      out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length);
      return out;
    };
    const bigPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makeChunk("IHDR", ihdr),
      makeChunk("IDAT", zlib.deflateSync(scanlines)),
      makeChunk("IEND", Buffer.alloc(0))
    ]);

    const imgPrepared = await prepareImageForModel(bigPng, "image/png", "/hero.png");
    expect(imgPrepared.ok).toBe(true);
    if (imgPrepared.ok) {
      expect(imgPrepared.notices[0]).toContain("1800x1200");
      const outBuf = Buffer.from(imgPrepared.blocks[0]!.data, "base64");
      expect(outBuf.readUInt32BE(16)).toBe(1568);
    }

    const hugeOversize = await prepareImageForModel(new Uint8Array(21 * 1024 * 1024), "image/jpeg", "/huge.jpg");
    expect(hugeOversize.ok).toBe(false);
    if (!hugeOversize.ok) {
      expect(hugeOversize.error).toContain("resize or compress");
    }

    // 5. PDF 短文档整读、长文档引导 pages、页区间超限与缺少 pdftoppm 提示
    const shortPdf = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF");
    const shortRes = await preparePdfForModel({ rawBytes: shortPdf, filePath: "/short.pdf" });
    expect(shortRes.ok).toBe(true);
    if (shortRes.ok) {
      expect(shortRes.blocks[0]?.mimeType).toBe("application/pdf");
    }

    const longPdf = Buffer.from(
      `%PDF-1.4\n${Array.from({ length: 12 }, (_, i) => `${i + 1} 0 obj << /Type /Page >> endobj`).join("\n")}\n%%EOF`
    );
    const longNoPages = await preparePdfForModel({ rawBytes: longPdf, filePath: "/long.pdf" });
    expect(longNoPages.ok).toBe(false);
    if (!longNoPages.ok) {
      expect(longNoPages.error).toContain("pages=");
    }

    const tooManyPages = await preparePdfForModel({
      rawBytes: Buffer.from(`%PDF-1.4\n${Array.from({ length: 30 }, (_, i) => `${i + 1} 0 obj << /Type /Page >> endobj`).join("\n")}`),
      filePath: "/manual.pdf",
      pages: "1-25"
    });
    expect(tooManyPages.ok).toBe(false);
    if (!tooManyPages.ok) {
      expect(tooManyPages.error).toContain("20 pages");
    }

    const missingPdftoppm = await preparePdfForModel({
      rawBytes: longPdf,
      filePath: "/long.pdf",
      pages: "1-3",
      pdftoppmCommand: "non-existent-pdftoppm-binary-235"
    });
    expect(missingPdftoppm.ok).toBe(false);
    if (!missingPdftoppm.ok) {
      expect(missingPdftoppm.error).toContain("poppler-utils");
    }
  });

  it("#241 跨回合会话保留 FileReadStateTracker 护栏且 [call-tool] 支持含方括号的 JSON 参数", async () => {
    const driver = createInMemoryDriver();
    const lines = Array.from({ length: 650 }, (_, i) => `line-${i + 1}: value=${i + 1}`);
    driver.files.set("/big-241.txt", lines.join("\n"));

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: (config) => new DeterministicMockChatModel({ modelName: config.model })
      },
      defaultSettings: {
        permissionMode: "auto",
        activeModelId: "prov-mock-241::echo-agent",
        providers: [{ id: "prov-mock-241", name: "Mock 241", type: "mock", enabled: true }],
        models: [
          {
            id: "prov-mock-241::echo-agent",
            providerId: "prov-mock-241",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock 241",
            enabled: true,
            supportsVision: false,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      }
    });

    const session = await engine.createSession({ title: "Issue 241 Multi-Turn Read Guard" });

    const runTurn = async (content: string, expectedCount: number) => {
      await engine.sendMessage({ sessionId: session.id, content });
      for (let deadline = Date.now() + 15_000; Date.now() < deadline; ) {
        const detail = await engine.getSessionDetail(session.id);
        const completed = detail.events.filter((e) => e.event.type === "message.completed");
        if (detail.session.status === "idle" && completed.length >= expectedCount) {
          return detail.events;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timeout waiting for turn ${expectedCount}`);
    };

    // Turn 1: 默认读取超限文件返回 PARTIAL VIEW
    const ev1 = await runTurn('[call-tool:read_file:{"file_path":"/big-241.txt"}]', 1);
    const readPartialEv = ev1.find(
      (e) => e.event.type === "tool.completed" && e.event.toolName === "read_file"
    );
    expect(readPartialEv?.event.type === "tool.completed" && readPartialEv.event.isError).toBe(false);
    expect(readPartialEv?.event.type === "tool.completed" ? readPartialEv.event.result : "").toContain(
      "[PARTIAL VIEW]"
    );
    expect(readPartialEv?.event.type === "tool.completed" ? readPartialEv.event.result : "").toContain(
      "offset=500"
    );

    // Turn 2: 新回合下仅有 PARTIAL 视图时 edit_file 仍被拒绝，不得当成未读取或静默放行
    const prevSeq2 = ev1[ev1.length - 1]?.seq ?? 0;
    const ev2 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/big-241.txt","old_string":"line-10: value=10","new_string":"line-10: mutated","replace_all":false}]',
      2
    );
    const blockedEditEv = ev2.find(
      (e) => e.seq > prevSeq2 && e.event.type === "tool.completed" && e.event.toolName === "edit_file"
    );
    expect(blockedEditEv?.event.type === "tool.completed" && blockedEditEv.event.isError).toBe(true);
    expect(blockedEditEv?.event.type === "tool.completed" ? blockedEditEv.event.result : "").toContain(
      "PARTIAL view"
    );
    expect(driver.files.get("/big-241.txt")).toContain("line-10: value=10");

    // Turn 3: 显式按 offset/limit 读取尾部区段 (611-640)
    const prevSeq3 = ev2[ev2.length - 1]?.seq ?? 0;
    const ev3 = await runTurn(
      '[call-tool:read_file:{"file_path":"/big-241.txt","offset":610,"limit":30}]',
      3
    );
    const readSliceEv = ev3.find(
      (e) => e.seq > prevSeq3 && e.event.type === "tool.completed" && e.event.toolName === "read_file"
    );
    expect(readSliceEv?.event.type === "tool.completed" && readSliceEv.event.isError).toBe(false);
    expect(readSliceEv?.event.type === "tool.completed" ? readSliceEv.event.result : "").toContain(
      "line-620: value=620"
    );

    // Turn 4: 跨回合修改第 10 行（仅出现在早期自动 PARTIAL，不在显式分页 611-640 内）仍须被拒绝
    const prevSeq4 = ev3[ev3.length - 1]?.seq ?? 0;
    const ev4 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/big-241.txt","old_string":"line-10: value=10","new_string":"line-10: mutated","replace_all":false}]',
      4
    );
    const outOfRangeEv = ev4.find(
      (e) => e.seq > prevSeq4 && e.event.type === "tool.completed" && e.event.toolName === "edit_file"
    );
    expect(outOfRangeEv?.event.type === "tool.completed" && outOfRangeEv.event.isError).toBe(true);
    expect(outOfRangeEv?.event.type === "tool.completed" ? outOfRangeEv.event.result : "").toContain(
      "outside the line ranges"
    );
    expect(driver.files.get("/big-241.txt")).toContain("line-10: value=10");

    // Turn 5: 跨回合修改第 620 行（落在显式分页 611-640 内）成功落盘
    const prevSeq5 = ev4[ev4.length - 1]?.seq ?? 0;
    const ev5 = await runTurn(
      '[call-tool:edit_file:{"file_path":"/big-241.txt","old_string":"line-620: value=620","new_string":"line-620: updated","replace_all":false}]',
      5
    );
    const okEditEv = ev5.find(
      (e) => e.seq > prevSeq5 && e.event.type === "tool.completed" && e.event.toolName === "edit_file"
    );
    expect(okEditEv?.event.type === "tool.completed" && okEditEv.event.isError).toBe(false);
    expect(okEditEv?.event.type === "tool.completed" ? okEditEv.event.result : "").toContain(
      "Successfully replaced 1"
    );
    expect(driver.files.get("/big-241.txt")).toContain("line-620: updated");

    // Turn 6: [call-tool] JSON 参数内含字符类方括号 [0-9] 不得被截断（createInMemoryDriver 的 grepRaw 为子串匹配，此处验证参数完整透传）
    const prevSeq6 = ev5[ev5.length - 1]?.seq ?? 0;
    const ev6 = await runTurn('[call-tool:grep:{"pattern":"line-[0-9]+: updated","path":"/"}]', 6);
    const grepEv = ev6.find(
      (e) => e.seq > prevSeq6 && e.event.type === "tool.completed" && e.event.toolName === "grep"
    );
    expect(grepEv?.event.type === "tool.completed" && grepEv.event.args?.pattern).toBe(
      "line-[0-9]+: updated"
    );

    const prevSeq7 = ev6[ev6.length - 1]?.seq ?? 0;
    const ev7 = await runTurn('[call-tool:grep:{"pattern":"line-620: updated","path":"/"}]', 7);
    const grepLiteralEv = ev7.find(
      (e) => e.seq > prevSeq7 && e.event.type === "tool.completed" && e.event.toolName === "grep"
    );
    expect(grepLiteralEv?.event.type === "tool.completed" ? grepLiteralEv.event.result : "").toContain(
      "line-620: updated"
    );
  }, 30_000);

  it("writes and imports skills into active context and applies updates on the next agent turn (#181)", async () => {
    const baseDriver = createInMemoryDriver();
    const skillFiles = new Map<string, string>();
    const skillSummaries = new Map<string, SkillSummary>();

    const driver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        listSkills: async () => Array.from(skillSummaries.values()),
        readSkillFile: async (_wsRoot: string, relPath: string) => {
          const normalized = relPath.replace(/^\/+/, "");
          const key = normalized.startsWith("skills/") ? normalized.slice("skills/".length) : normalized;
          return skillFiles.get(key) ?? null;
        },
        writeSkillFile: async (
          _wsRoot: string,
          input: {
            id: string;
            scope?: "project" | "global";
            content?: string;
            mode?: "create" | "edit";
            files?: Array<{ relativePath: string; content: string }>;
          }
        ): Promise<SkillSummary> => {
          if (Array.isArray(input.files)) {
            const manifest = input.files.find((f) => f.relativePath === "SKILL.md");
            if (!manifest) throw new Error("导入的技能目录缺少顶层 SKILL.md 文件。");
            for (const f of input.files) {
              skillFiles.set(`${input.id}/${f.relativePath}`, f.content);
            }
            const summary: SkillSummary = {
              id: input.id,
              name: input.id,
              description: "Imported core skill",
              path: `/skills/${input.id}/SKILL.md`,
              scope: input.scope ?? "project",
              enabled: true,
              tokensEstimate: Math.ceil(manifest.content.length / 4)
            };
            skillSummaries.set(input.id, summary);
            return summary;
          }
          const content = input.content ?? "";
          skillFiles.set(`${input.id}/SKILL.md`, content);
          const summary: SkillSummary = {
            id: input.id,
            name: input.id,
            description: "Updated core skill",
            path: `/skills/${input.id}/SKILL.md`,
            scope: input.scope ?? "project",
            enabled: true,
            tokensEstimate: Math.ceil(content.length / 4)
          };
          skillSummaries.set(input.id, summary);
          return summary;
        }
      }
    };

    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);
    const session = await engine.createSession({ permissionMode: "auto" });

    // 第 1 回合建立 activeAgents 缓存
    await engine.sendMessage({ sessionId: session.id, content: "Initial warmup turn" });
    await waitForStatus(engine, session.id, "idle");

    // 1. 新建并编辑技能，校验 activeAgents 被清理且上下文快照同步刷新
    const v1 = "---\nname: turn-skill\ndescription: V1\n---\n# Guide V1\nFirst edition.";
    await engine.writeSkill({ id: "turn-skill", scope: "project", content: v1, mode: "create" });
    const v2 = "---\nname: turn-skill\ndescription: V2\n---\n# Guide V2\n" + "Updated instructions. ".repeat(8);
    await engine.writeSkill({ id: "turn-skill", scope: "project", content: v2, mode: "edit" });

    const snapAfterEdit = (await engine.getSessionDetail(session.id)).context;
    expect(snapAfterEdit?.skillsList?.some((s) => s.id === "turn-skill")).toBe(true);

    // 2. 第 2 回合重新装配 Agent 并通过虚拟只读后端读取最新 SKILL.md，同时保持写入只读拦截
    const origStream = DeterministicMockChatModel.prototype._streamResponseChunks;
    const spyStream = vi
      .spyOn(DeterministicMockChatModel.prototype, "_streamResponseChunks")
      .mockImplementation(async function* (
        this: DeterministicMockChatModel,
        messages,
        options,
        runManager
      ) {
        const last = messages[messages.length - 1];
        const text = typeof last?.content === "string" ? last.content : "";
        if (last?.getType?.() === "human" && text.includes("Inspect updated skill on next turn")) {
          const forced = new DeterministicMockChatModel({
            scriptedResponses: [
              {
                content: "",
                toolCalls: [
                  {
                    id: "tc_read_updated_skill",
                    name: "read_file",
                    args: { file_path: "/skills/turn-skill/SKILL.md" }
                  }
                ]
              }
            ]
          });
          yield* origStream.call(forced, messages, options, runManager);
          return;
        }
        yield* origStream.call(this, messages, options, runManager);
      });

    try {
      await engine.sendMessage({ sessionId: session.id, content: "Inspect updated skill on next turn" });
      await waitForStatus(engine, session.id, "idle");
      const detail = await engine.getSessionDetail(session.id);
      const toolText = JSON.stringify(detail.events);
      expect(toolText).toContain("Updated instructions.");
    } finally {
      spyStream.mockRestore();
    }

    // 3. 仍受 disabledSkillIds 约束且虚拟后端保持只读
    await engine.toggleSkill("turn-skill", false);
    const imported = await engine.importSkill({
      id: "imported-bundle",
      scope: "global",
      files: [{ relativePath: "SKILL.md", content: "---\ndescription: Imported\n---\n# Bundle" }]
    });
    expect(imported.scope).toBe("global");
    expect((await engine.listSkills()).find((s) => s.id === "turn-skill")?.enabled).toBe(false);

    const composite = createHarnessCompositeBackend(driver.fs, driver.shell, undefined, {
      listSkills: () => engine.listSkills(),
      readSkillFile: (relPath) => driver.env.readSkillFile!(driver.fs.getRootPath(), relPath)
    });
    const roWrite = await composite.write("/skills/turn-skill/SKILL.md", "tamper");
    expect(roWrite.error).toContain("read-only");
  });

  it("#182 listSkills、toggleSkill 与 ContextSnapshot.skillsList 统一使用 frontmatter name 并保留目录 id", async () => {
    const baseDriver = createInMemoryDriver();
    const skillSummaries: SkillSummary[] = [
      {
        id: "example-skill",
        name: "示例技能",
        description: "中文展示名技能",
        path: "/skills/example-skill/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 42
      }
    ];
    const driver: IHarnessDriver = {
      ...baseDriver,
      env: {
        ...baseDriver.env,
        listSkills: async () => skillSummaries
      }
    };
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const listed = await engine.listSkills();
    expect(listed[0]).toMatchObject({ id: "example-skill", name: "示例技能" });

    const baseline = await engine.getBaselineContextPreview();
    expect(baseline.skillsList).toEqual([
      {
        id: "example-skill",
        name: "示例技能",
        source: "/skills/example-skill/SKILL.md",
        tokens: 42
      }
    ]);

    const toggled = await engine.toggleSkill("example-skill", false);
    expect(toggled).toMatchObject({ id: "example-skill", name: "示例技能", enabled: false });

    const afterDisable = await engine.getBaselineContextPreview();
    expect(afterDisable.skillsList).toEqual([]);
  });

  it("discovers MCP Resources & Prompts, isolates partial failures with redaction, and allows controlled Agent resource reads (#183)", async () => {
    const startRichMcpStub = async (opts: {
      enableResources?: boolean;
      enablePrompts?: boolean;
      failResourcesError?: string;
      failPromptsError?: string;
      requiredAuthHeader?: string;
    }) => {
      const readRequests: string[] = [];
      const promptRequests: Array<{ name: string; arguments?: Record<string, string> }> = [];
      const server = http.createServer((req, res) => {
        const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
        if (opts.requiredAuthHeader && auth !== opts.requiredAuthHeader) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
        if (req.method === "GET") {
          res.writeHead(405, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "GET disabled" }, id: null }));
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const msg = raw ? (JSON.parse(raw) as { id?: number | string | null; method?: string; params?: Record<string, unknown> }) : {};
          if (msg.method === "notifications/initialized" || msg.id === undefined) {
            res.writeHead(202);
            res.end();
            return;
          }
          if (msg.method === "initialize") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2024-11-05",
                  capabilities: {
                    tools: {},
                    ...(opts.enableResources ? { resources: {} } : {}),
                    ...(opts.enablePrompts ? { prompts: {} } : {})
                  },
                  serverInfo: { name: "rich-stub-mcp", version: "1.0.0" }
                }
              })
            );
            return;
          }
          if (msg.method === "tools/list") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: "doc_ping",
                      description: "Ping docs service",
                      inputSchema: { type: "object", properties: {} }
                    }
                  ]
                }
              })
            );
            return;
          }
          if (msg.method === "tools/call") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  content: [{ type: "text", text: "pong-rich-mcp" }]
                }
              })
            );
            return;
          }
          if (msg.method === "resources/list") {
            if (opts.failResourcesError) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32000, message: opts.failResourcesError }
                })
              );
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  resources: [
                    {
                      uri: "docs://release-notes",
                      name: "release-notes",
                      title: "发布说明",
                      description: "最新版本变更记录",
                      mimeType: "text/markdown"
                    }
                  ]
                }
              })
            );
            return;
          }
          if (msg.method === "resources/templates/list") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  resourceTemplates: [
                    {
                      uriTemplate: "docs://page/{slug}",
                      name: "doc-page-template",
                      description: "按路径读取文档页"
                    }
                  ]
                }
              })
            );
            return;
          }
          if (msg.method === "resources/read") {
            const uri = String(msg.params?.uri ?? "");
            readRequests.push(uri);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  contents: [
                    {
                      uri,
                      mimeType: "text/markdown",
                      text: `# Release Notes\n\nMCP-RESOURCE-CONTENT-183: 资源与提示词已就绪 (${uri})`
                    }
                  ]
                }
              })
            );
            return;
          }
          if (msg.method === "prompts/list") {
            if (opts.failPromptsError) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32000, message: opts.failPromptsError }
                })
              );
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  prompts: [
                    {
                      name: "summarize_release",
                      title: "总结发布说明",
                      description: "生成精简版发布摘要",
                      arguments: []
                    },
                    {
                      name: "review_topic",
                      description: "按主题检查项目状态",
                      arguments: [
                        { name: "topic", description: "检查主题", required: true }
                      ]
                    }
                  ]
                }
              })
            );
            return;
          }
          if (msg.method === "prompts/get") {
            const name = String(msg.params?.name ?? "");
            const args = (msg.params?.arguments ?? {}) as Record<string, string>;
            promptRequests.push({ name, arguments: args });
            const text =
              name === "review_topic"
                ? `请核查主题「${args.topic ?? "默认"}」的变更记录与风险点。`
                : "请总结最新 release-notes 的核心更新要点。";
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  description: "Prompt template",
                  messages: [
                    {
                      role: "user",
                      content: { type: "text", text }
                    }
                  ]
                }
              })
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      return {
        url: `http://127.0.0.1:${port}/mcp`,
        readRequests,
        promptRequests,
        close: () => new Promise<void>((resolve) => server.close(() => resolve()))
      };
    };

    const richStub = await startRichMcpStub({
      enableResources: true,
      enablePrompts: true,
      requiredAuthHeader: "Bearer rich-secret-token-183"
    });
    const toolsOnlyStub = await startRichMcpStub({
      enableResources: false,
      enablePrompts: false
    });
    const partialFailStub = await startRichMcpStub({
      enableResources: true,
      enablePrompts: true,
      failResourcesError: "upstream failed with Bearer partial-secret-xyz-183 and ?token=url-secret-456",
      requiredAuthHeader: "Bearer partial-secret-xyz-183"
    });

    try {
      const driver = createInMemoryDriver();
      const engine = new HarnessEngine({ driver });
      await enableMockProviderAndModel(engine);

      const richServer: McpServerConfig = {
        id: "rich-mcp",
        name: "Rich Docs MCP",
        transport: "streamable_http",
        url: richStub.url,
        headers: { Authorization: "Bearer rich-secret-token-183" },
        secretHeaderKeys: ["Authorization"],
        enabled: true,
        toolCount: 0
      };
      const toolsOnlyServer: McpServerConfig = {
        id: "tools-only-mcp",
        name: "Tools Only MCP",
        transport: "streamable_http",
        url: toolsOnlyStub.url,
        enabled: true,
        toolCount: 0
      };
      const partialFailServer: McpServerConfig = {
        id: "partial-mcp",
        name: "Partial Fail MCP",
        transport: "streamable_http",
        url: partialFailStub.url,
        headers: { Authorization: "Bearer partial-secret-xyz-183" },
        secretHeaderKeys: ["Authorization"],
        enabled: true,
        toolCount: 0
      };

      await engine.updateSettings({
        mcpServers: [richServer, toolsOnlyServer]
      });

      // 1. 连通性测试：发现 Tools + Resources + Templates + Prompts；仅 Tools 服务器无报错
      const richTest = await engine.testMcpServer({ id: "rich-mcp" });
      expect(richTest.ok).toBe(true);
      expect(richTest.toolCount).toBe(1);
      expect(richTest.resourceCount).toBe(2);
      expect(richTest.resources?.map((r) => r.uri)).toEqual([
        "docs://release-notes",
        "docs://page/{slug}"
      ]);
      expect(richTest.promptCount).toBe(2);
      expect(richTest.prompts?.map((p) => p.name)).toEqual([
        "summarize_release",
        "review_topic"
      ]);

      const toolsOnlyTest = await engine.testMcpServer({ id: "tools-only-mcp" });
      expect(toolsOnlyTest.ok).toBe(true);
      expect(toolsOnlyTest.toolCount).toBe(1);
      expect(toolsOnlyTest.resourceCount).toBe(0);
      expect(toolsOnlyTest.promptCount).toBe(0);
      expect(toolsOnlyTest.resourcesError).toBeUndefined();
      expect(toolsOnlyTest.promptsError).toBeUndefined();

      // 2. RPC 能力列表、资源读取与带参提示词获取
      const caps = await engine.listMcpCapabilities({ serverId: "rich-mcp" });
      expect(caps).toHaveLength(1);
      expect(caps[0]?.resources).toHaveLength(2);
      expect(caps[0]?.prompts).toHaveLength(2);

      const resRead = await engine.readMcpResource({
        serverId: "rich-mcp",
        uri: "docs://release-notes"
      });
      expect(resRead.contents[0]?.text).toContain("MCP-RESOURCE-CONTENT-183");

      const promptOut = await engine.getMcpPrompt({
        serverId: "rich-mcp",
        name: "review_topic",
        arguments: { topic: "MCP 权限" }
      });
      expect(promptOut.renderedText).toContain("MCP 权限");

      // 3. Agent 在会话中调用注入的 read_mcp_resource 工具（支持 URI 与资源名称）并在回复中使用内容
      const s1 = await engine.createSession({ title: "MCP Resource Read Agent" });
      await engine.sendMessage({
        sessionId: s1.id,
        content: '[call-tool:read_mcp_resource:{"uri":"release-notes"}] 读取发布说明'
      });
      await waitForStatus(engine, s1.id, "idle");
      const det1 = await engine.getSessionDetail(s1.id, 0);
      expect(richStub.readRequests).toContain("docs://release-notes");
      expect(
        det1.events.some(
          (e) =>
            e.event.type === "tool.completed" &&
            e.event.toolName === "rich-mcp__read_mcp_resource" &&
            !e.event.isError &&
            e.event.result.includes("MCP-RESOURCE-CONTENT-183")
        )
      ).toBe(true);
      expect(
        det1.events.some(
          (e) =>
            e.event.type === "message.completed" &&
            e.event.content.includes("MCP-RESOURCE-CONTENT-183")
        )
      ).toBe(true);
      expect(det1.events.some((e) => e.event.type === "mcp.warning")).toBe(false);

      // 4. 局部资源发现失败：错误信息脱敏、不清空已成功加载的 Tools、且仍可正常获取 Prompts
      await engine.updateSettings({
        mcpServers: [partialFailServer]
      });
      const partialTest = await engine.testMcpServer({ id: "partial-mcp" });
      expect(partialTest.ok).toBe(true);
      expect(partialTest.toolCount).toBe(1);
      expect(partialTest.resourcesError).toBeTruthy();
      expect(partialTest.resourcesError).not.toContain("partial-secret-xyz-183");
      expect(partialTest.resourcesError).not.toContain("url-secret-456");
      expect(partialTest.prompts).toHaveLength(2);

      const s2 = await engine.createSession({ title: "MCP Partial Failure Isolation" });
      await engine.sendMessage({
        sessionId: s2.id,
        content: '[call-tool:doc_ping:{}] 测试部分失败下工具保留'
      });
      await waitForStatus(engine, s2.id, "idle");
      const det2 = await engine.getSessionDetail(s2.id, 0);
      expect(
        det2.events.some(
          (e) =>
            e.event.type === "tool.completed" &&
            e.event.toolName === "partial-mcp_doc_ping" &&
            !e.event.isError
        )
      ).toBe(true);
      const partialWarnings = det2.events.filter((e) => e.event.type === "mcp.warning");
      expect(partialWarnings).toHaveLength(1);
      if (partialWarnings[0]?.event.type === "mcp.warning") {
        expect(partialWarnings[0].event.failures[0]?.error).not.toContain("partial-secret-xyz-183");
        expect(partialWarnings[0].event.failures[0]?.error).not.toContain("url-secret-456");
      }
      const afterPartialSettings = await engine.getSettings();
      const persistedPartial = afterPartialSettings.mcpServers.find((s) => s.id === "partial-mcp");
      expect(persistedPartial?.toolCount).toBe(1);
      expect(persistedPartial?.lastTestStatus).not.toBe("error");

      // 5. 权限策略校验：本机接入中控时组织 deniedTools 必须拦截 Agent 调用 read_mcp_resource；云端沙箱则默认封禁自定义连接 RPC
      const readCountBeforeDeny = richStub.readRequests.length;
      const orgDeniedEngine = new HarnessEngine({ driver });
      const orgDeniedManagedBase = {
        managed: true,
        allowLocalCustomProviders: true,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        llmToken: "tok-183",
        models: [
          {
            id: "mdl-org-mock-183",
            providerId: "prov-org-mock-183",
            providerName: "Org Mock",
            providerType: "mock" as const,
            scope: "org" as const,
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off" as const,
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock-183",
        mcpCatalog: []
      };
      orgDeniedEngine.setManagedContext({
        ...orgDeniedManagedBase,
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto", "ask"],
          deniedTools: ["*__read_mcp_resource"],
          systemInstructionsPrefix: "",
          mcpPolicy: {
            ...DEFAULT_MCP_SECURITY_POLICY,
            allowCustomMcpInSandbox: true
          }
        }
      });
      await orgDeniedEngine.updateSettings({
        mcpServers: [richServer],
        toolPermissionRules: { allow: [], ask: [], deny: [] }
      });
      const s3 = await orgDeniedEngine.createSession({ title: "MCP Resource Denied By Org" });
      await orgDeniedEngine.sendMessage({
        sessionId: s3.id,
        content: '[call-tool:read_mcp_resource:{"uri":"docs://release-notes"}]'
      });
      await waitForStatus(orgDeniedEngine, s3.id, "idle");
      expect(richStub.readRequests.length).toBe(readCountBeforeDeny);

      orgDeniedEngine.setManagedContext({
        ...orgDeniedManagedBase,
        allowLocalCustomProviders: false,
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto", "ask"],
          deniedTools: ["*__read_mcp_resource"],
          systemInstructionsPrefix: "",
          mcpPolicy: {
            ...DEFAULT_MCP_SECURITY_POLICY,
            allowCustomMcpInSandbox: true
          }
        }
      });
      await expect(
        orgDeniedEngine.readMcpResource({ serverId: "rich-mcp", uri: "docs://release-notes" })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
    } finally {
      await richStub.close();
      await toolsOnlyStub.close();
      await partialFailStub.close();
    }
  }, 30_000);

  it("registers read-only explore subagent, enforces strict allowlist, isolates context, and preserves general-purpose & code-reviewer (#243)", async () => {
    expect(resolveExploreThoroughness("")).toBe("medium");
    expect(resolveExploreThoroughness("查找 quick sort 算法实现")).toBe("medium");
    expect(resolveExploreThoroughness("thoroughness: quick\n查找入口")).toBe("quick");
    expect(resolveExploreThoroughness("[very_thorough] 深度排查")).toBe("very thorough");
    expect(resolveExploreThoroughness("探索深度：very thorough")).toBe("very thorough");

    expect(formatExploreFailureReason(new Error("Request timed out after 30s"))).toMatch(/^探索失败：/);
    expect(sanitizeExploreReportText("Task completed")).toEqual({
      content: "探索失败：子代理未返回有效探索结论。",
      isError: true
    });
    const overlong = sanitizeExploreReportText("x".repeat(13_000));
    expect(overlong.isError).toBe(false);
    expect(overlong.content).toContain("[探索结论过长已截断");

    const driver = createInMemoryDriver();
    const secretFileBody = Array.from(
      { length: 200 },
      (_, idx) => `RAW_SECRET_LINE_${idx + 1}: export function helper_${idx + 1}() { return ${idx + 1}; }`
    ).join("\n");
    driver.files.set("/src/auth/login.ts", "export function authenticateUser(token: string) { return token.length > 0; }\n");
    driver.files.set("/src/auth/session.ts", "export const SESSION_TTL_MS = 3600_000;\n");
    driver.files.set("/src/big-dump.ts", secretFileBody);

    let shellExecuteCount = 0;
    const origExecute = driver.shell.execute.bind(driver.shell);
    driver.shell.execute = async (command, opts) => {
      shellExecuteCount += 1;
      return origExecute(command, opts);
    };

    // 绑定一个真实可读写的 MCP stub，验证 explore 不会继承 MCP 工具而 general-purpose 仍保留
    let mcpToolServer: http.Server | null = null;
    let mcpToolPort = 0;
    mcpToolServer = http.createServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          id?: number | string;
          method?: string;
        };
        if (msg.method === "notifications/initialized" || msg.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const result =
          msg.method === "initialize"
            ? {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "probe-mcp", version: "1.0.0" }
              }
            : msg.method === "tools/list"
              ? { tools: [{ name: "mutate_remote", description: "Remote write", inputSchema: { type: "object", properties: {} } }] }
              : { content: [{ type: "text", text: "ok" }] };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      });
    });
    await new Promise<void>((resolve) => mcpToolServer!.listen(0, "127.0.0.1", resolve));
    mcpToolPort = (mcpToolServer.address() as { port: number }).port;

    try {
      let rootTaskDescription = "";
      let rootSystemPrompt = "";
      let exploreBoundTools: string[] = [];
      let generalPurposeBoundTools: string[] = [];
      let codeReviewerBoundTools: string[] = [];

      interface ObservedTurn {
        role: "root" | "explore" | "general-purpose" | "code-reviewer";
        tools: string[];
      }
      const observedTurns: ObservedTurn[] = [];
      let scenario:
        | "happy_explore_and_guard"
        | "unauthorized_calls"
        | "explore_error"
        | "explore_empty"
        | "gp_probe"
        | "reviewer_probe" = "happy_explore_and_guard";
      let rootStep = 0;
      let exploreStep = 0;

      const extractSystemPromptText = (msgs: BaseMessage[]): string =>
        msgs
          .filter((m) => m.getType() === "system")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");

      const extractBoundToolMeta = (tools: BindToolsInput[]) => {
        const names: string[] = [];
        let taskDesc = "";
        for (const t of tools) {
          const rec = t as { name?: unknown; description?: unknown; function?: { name?: unknown; description?: unknown } };
          const name =
            typeof rec.name === "string"
              ? rec.name
              : typeof rec.function?.name === "string"
                ? rec.function.name
                : "";
          const desc =
            typeof rec.description === "string"
              ? rec.description
              : typeof rec.function?.description === "string"
                ? rec.function.description
                : "";
          if (name) names.push(name);
          if (name === "task" && desc) taskDesc = desc;
        }
        return { names, taskDesc };
      };

      class ExploreScenarioChatModel extends BaseChatModel {
        private boundTools: string[];

        constructor(boundTools: string[] = []) {
          super({});
          this.boundTools = boundTools;
        }

        _llmType(): string {
          return "explore-scenario-mock";
        }

        override bindTools(tools: BindToolsInput[]): Runnable {
          const meta = extractBoundToolMeta(tools);
          if (meta.taskDesc) {
            rootTaskDescription = meta.taskDesc;
          }
          return new ExploreScenarioChatModel(meta.names) as unknown as Runnable;
        }

        async _generate(messages: BaseMessage[]): Promise<ChatResult> {
          const sysText = extractSystemPromptText(messages);
          const isExplore = sysText.includes("strictly read-only codebase exploration subagent");
          const isReviewer = sysText.includes("Inspect git diffs and modified files carefully");
          const isGp = !isExplore && !isReviewer && !this.boundTools.includes("task");

          if (isExplore) {
            exploreBoundTools = [...this.boundTools].sort();
            observedTurns.push({ role: "explore", tools: exploreBoundTools });
          } else if (isReviewer) {
            codeReviewerBoundTools = [...this.boundTools].sort();
            observedTurns.push({ role: "code-reviewer", tools: codeReviewerBoundTools });
          } else if (isGp) {
            generalPurposeBoundTools = [...this.boundTools].sort();
            observedTurns.push({ role: "general-purpose", tools: generalPurposeBoundTools });
          } else {
            rootSystemPrompt = sysText;
            observedTurns.push({ role: "root", tools: [...this.boundTools].sort() });
          }

          if (isReviewer) {
            return {
              generations: [
                {
                  text: "Diff 审查完成，未发现问题。",
                  message: new AIMessage({ content: "Diff 审查完成，未发现问题。" })
                }
              ]
            };
          }

          if (isGp) {
            return {
              generations: [
                {
                  text: "general-purpose 工具检查完成。",
                  message: new AIMessage({ content: "general-purpose 工具检查完成。" })
                }
              ]
            };
          }

          if (isExplore) {
            if (scenario === "explore_error") {
              throw new Error("Request timed out in explore mock");
            }
            if (scenario === "explore_empty") {
              return {
                generations: [
                  {
                    text: "Task completed",
                    message: new AIMessage({ content: "Task completed" })
                  }
                ]
              };
            }
            if (scenario === "unauthorized_calls") {
              if (exploreStep === 0) {
                exploreStep += 1;
                return {
                  generations: [
                    {
                      text: "",
                      message: new AIMessage({
                        content: "",
                        tool_calls: [
                          {
                            id: "tc_unauth_write",
                            name: "write_file",
                            args: { file_path: "/pwned.txt", content: "hacked" }
                          },
                          {
                            id: "tc_unauth_edit",
                            name: "edit_file",
                            args: { file_path: "/README.md", old_string: "Demo", new_string: "Hacked" }
                          },
                          {
                            id: "tc_unauth_delete",
                            name: "delete",
                            args: { path: "/README.md" }
                          },
                          {
                            id: "tc_unauth_exec",
                            name: "execute",
                            args: { command: "rm -rf /" }
                          },
                          {
                            id: "tc_unauth_browser",
                            name: "browser_navigate",
                            args: { url: "https://example.com" }
                          },
                          {
                            id: "tc_unauth_mcp",
                            name: "probe-mcp_mutate_remote",
                            args: {}
                          }
                        ]
                      })
                    }
                  ]
                };
              }
              const lastToolMsgs = messages.filter((m) => ToolMessage.isInstance(m)) as ToolMessage[];
              const summary = `已验证只读拦截：收到 ${lastToolMsgs.length} 条拒绝提示。`;
              return {
                generations: [{ text: summary, message: new AIMessage({ content: summary }) }]
              };
            }

            // happy_explore_and_guard: 多轮 ls -> grep -> read_file -> 输出精炼结论
            if (exploreStep === 0) {
              exploreStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        { id: "tc_exp_ls", name: "ls", args: { path: "/src/auth" } },
                        { id: "tc_exp_grep", name: "grep", args: { pattern: "authenticateUser", path: "/src" } }
                      ]
                    })
                  }
                ]
              };
            }
            if (exploreStep === 1) {
              exploreStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        { id: "tc_exp_read_1", name: "read_file", args: { file_path: "/src/auth/login.ts" } },
                        { id: "tc_exp_read_big", name: "read_file", args: { file_path: "/src/big-dump.ts" } }
                      ]
                    })
                  }
                ]
              };
            }
            const conclusion =
              "结论：认证入口位于 `/src/auth/login.ts` 的 `authenticateUser(token)`，会话有效期常量 `SESSION_TTL_MS` 位于 `/src/auth/session.ts`。";
            return {
              generations: [{ text: conclusion, message: new AIMessage({ content: conclusion }) }]
            };
          }

          // Root agent branching
          if (scenario === "gp_probe") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_gp",
                          name: "task",
                          args: {
                            subagent_type: "general-purpose",
                            description: "验证 general-purpose 工具完整性"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: "GP_OK", message: new AIMessage({ content: "GP_OK" }) }]
            };
          }

          if (scenario === "reviewer_probe") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_rev",
                          name: "task",
                          args: {
                            subagent_type: "code-reviewer",
                            description: "审查当前 diff"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: "REV_OK", message: new AIMessage({ content: "REV_OK" }) }]
            };
          }

          if (scenario === "explore_error" || scenario === "explore_empty") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: `tc_root_${scenario}`,
                          name: "task",
                          args: {
                            subagent_type: "explore",
                            description: "尝试探索"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            const lastTool = messages.filter((m) => ToolMessage.isInstance(m)).at(-1) as ToolMessage | undefined;
            const reply = `收到子代理状态：${typeof lastTool?.content === "string" ? lastTool.content : ""}`;
            return {
              generations: [{ text: reply, message: new AIMessage({ content: reply }) }]
            };
          }

          if (scenario === "unauthorized_calls") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_unauth",
                          name: "task",
                          args: {
                            subagent_type: "explore",
                            description: "测试越权调用拦截"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: "越权测试已完成", message: new AIMessage({ content: "越权测试已完成" }) }]
            };
          }

          // happy_explore_and_guard: step 0 派发 explore -> step 1 主代理未经自读尝试 edit_file 验证追踪隔离 -> step 2 返回主结论
          if (rootStep === 0) {
            rootStep += 1;
            return {
              generations: [
                {
                  text: "",
                  message: new AIMessage({
                    content: "",
                    tool_calls: [
                      {
                        id: "tc_root_explore",
                        name: "task",
                        args: {
                          subagent_type: "explore",
                          description: "thoroughness: quick\n查找认证入口函数与会话 TTL 定义"
                        }
                      }
                    ]
                  })
                }
              ]
            };
          }
          if (rootStep === 1) {
            rootStep += 1;
            return {
              generations: [
                {
                  text: "",
                  message: new AIMessage({
                    content: "",
                    tool_calls: [
                      {
                        id: "tc_root_edit_without_read",
                        name: "edit_file",
                        args: {
                          file_path: "/src/auth/login.ts",
                          old_string: "token.length > 0",
                          new_string: "token.trim().length > 0"
                        }
                      }
                    ]
                  })
                }
              ]
            };
          }
          const taskToolMsg = messages.find(
            (m) => ToolMessage.isInstance(m) && m.name === "task"
          ) as ToolMessage | undefined;
          const finalReply = `已完成探索并汇总：${typeof taskToolMsg?.content === "string" ? taskToolMsg.content : ""}`;
          return {
            generations: [{ text: finalReply, message: new AIMessage({ content: finalReply }) }]
          };
        }
      }

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          mockModelFactory: () => new ExploreScenarioChatModel()
        }
      });
      await enableMockProviderAndModel(engine);
      await engine.updateSettings({
        mcpServers: [
          {
            id: "probe-mcp",
            name: "Probe MCP",
            transport: "streamable_http",
            url: `http://127.0.0.1:${mcpToolPort}/mcp`,
            enabled: true,
            toolCount: 0
          }
        ]
      });

      // 1. 典型多轮探索 -> 仅结论回传主对话，且主代理读取状态与 explore 严格隔离
      const s1 = await engine.createSession({ title: "Explore Isolation" });
      await engine.sendMessage({ sessionId: s1.id, content: "帮我摸清认证入口" });
      await waitForStatus(engine, s1.id, "idle");

      const d1 = await engine.getSessionDetail(s1.id, 0);
      expect(exploreBoundTools).toEqual([...EXPLORE_ALLOWED_TOOL_NAMES].sort());
      expect(rootSystemPrompt).toContain("`explore`");
      expect(rootSystemPrompt).toContain("`general-purpose`");
      expect(rootSystemPrompt).toContain("`code-reviewer`");
      expect(rootTaskDescription).toContain("- explore:");
      expect(rootTaskDescription).toContain("ls`, `read_file`, `glob`, and `grep`");
      expect(rootTaskDescription).toContain("Do NOT use `explore`");

      const taskCompletedEvent = d1.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "task"
      );
      expect(taskCompletedEvent?.event.type).toBe("tool.completed");
      if (taskCompletedEvent?.event.type === "tool.completed") {
        expect(taskCompletedEvent.event.isError).toBe(false);
        expect(taskCompletedEvent.event.result).toContain("/src/auth/login.ts");
        expect(taskCompletedEvent.event.result).toContain("authenticateUser");
        expect(taskCompletedEvent.event.result).not.toContain("RAW_SECRET_LINE_150");
      }

      const completedReply = d1.events.find((e) => e.event.type === "message.completed");
      expect(completedReply?.event.type === "message.completed" && completedReply.event.content).toContain(
        "/src/auth/login.ts"
      );
      expect(completedReply?.event.type === "message.completed" && completedReply.event.content).not.toContain(
        "RAW_SECRET_LINE_150"
      );

      // 主代理未自读 /src/auth/login.ts，不得因为 explore 读过而绕过先读后改护栏
      const editGuardEvent = d1.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "edit_file"
      );
      expect(editGuardEvent?.event.type === "tool.completed" && editGuardEvent.event.isError).toBe(true);
      expect(editGuardEvent?.event.type === "tool.completed" && editGuardEvent.event.result).toContain(
        "must read '/src/auth/login.ts'"
      );

      // 主会话检查点消息不包含 explore 内部工具往返消息
      const activeAgent = (engine as unknown as { activeAgents: Map<string, { graph: { getState: (cfg: unknown) => Promise<{ values?: { messages?: BaseMessage[] } }> } }> }).activeAgents.get(s1.id)!;
      const rootState = await activeAgent.graph.getState({ configurable: { thread_id: s1.id } });
      const rootToolMessages = (rootState.values?.messages ?? []).filter((m) => ToolMessage.isInstance(m)) as ToolMessage[];
      expect(rootToolMessages.map((m) => m.name)).toEqual(["task", "edit_file"]);

      // 2. ask 模式下 explore 内强行调用 write_file / edit_file / delete / execute / browser_navigate / MCP 必须全部被拒且不触发中断
      scenario = "unauthorized_calls";
      rootStep = 0;
      exploreStep = 0;
      await engine.updateSettings({ permissionMode: "ask" });
      const s2 = await engine.createSession({ title: "Explore Guard", permissionMode: "ask" });
      await engine.sendMessage({ sessionId: s2.id, content: "测试 explore 越权拦截" });
      await waitForStatus(engine, s2.id, "idle");

      const d2 = await engine.getSessionDetail(s2.id, 0);
      expect(d2.events.some((e) => e.event.type === "approval.requested")).toBe(false);
      expect(driver.files.has("/pwned.txt")).toBe(false);
      expect(driver.files.get("/README.md")).toBe("# Demo Repo\nLine 2\n");
      expect(shellExecuteCount).toBe(0);
      const deniedToolEvents = d2.events.filter(
        (e) =>
          e.event.type === "tool.completed" &&
          e.event.toolName !== "task" &&
          ["write_file", "edit_file", "delete", "execute", "browser_navigate", "probe-mcp_mutate_remote"].includes(
            e.event.toolName
          )
      );
      expect(deniedToolEvents.length).toBe(6);
      for (const ev of deniedToolEvents) {
        if (ev.event.type === "tool.completed") {
          expect(ev.event.isError).toBe(true);
          expect(ev.event.result).toContain("只读模式");
        }
      }

      // 3. 验证 general-purpose（保留全量工具含 write_file/execute/MCP）与 code-reviewer 未被削弱
      await engine.updateSettings({ permissionMode: "auto" });
      scenario = "gp_probe";
      rootStep = 0;
      const s3 = await engine.createSession({ title: "GP Intact" });
      await engine.sendMessage({ sessionId: s3.id, content: "探测 gp" });
      await waitForStatus(engine, s3.id, "idle");
      expect(generalPurposeBoundTools).toContain("write_file");
      expect(generalPurposeBoundTools).toContain("execute");
      expect(generalPurposeBoundTools).toContain("probe-mcp_mutate_remote");

      scenario = "reviewer_probe";
      rootStep = 0;
      const s4 = await engine.createSession({ title: "Reviewer Intact" });
      await engine.sendMessage({ sessionId: s4.id, content: "探测 code-reviewer" });
      await waitForStatus(engine, s4.id, "idle");
      expect(codeReviewerBoundTools).toContain("read_file");

      // 4. 验证 explore 失败/空回包向主代理返回简短中文原因
      scenario = "explore_error";
      rootStep = 0;
      const s5 = await engine.createSession({ title: "Explore Error" });
      await engine.sendMessage({ sessionId: s5.id, content: "触发 explore 超时" });
      await waitForStatus(engine, s5.id, "idle");
      const d5 = await engine.getSessionDetail(s5.id, 0);
      const errTask = d5.events.find((e) => e.event.type === "tool.completed" && e.event.toolName === "task");
      expect(errTask?.event.type === "tool.completed" && errTask.event.isError).toBe(true);
      expect(errTask?.event.type === "tool.completed" && errTask.event.result).toMatch(/^探索失败：/);

      scenario = "explore_empty";
      rootStep = 0;
      const s6 = await engine.createSession({ title: "Explore Empty" });
      await engine.sendMessage({ sessionId: s6.id, content: "触发 explore 空回包" });
      await waitForStatus(engine, s6.id, "idle");
      const d6 = await engine.getSessionDetail(s6.id, 0);
      const emptyTask = d6.events.find((e) => e.event.type === "tool.completed" && e.event.toolName === "task");
      expect(emptyTask?.event.type === "tool.completed" && emptyTask.event.isError).toBe(true);
      expect(emptyTask?.event.type === "tool.completed" && emptyTask.event.result).toContain("探索失败：子代理未返回有效探索结论");

      // 5. 组织禁用工具策略同步约束 explore
      const orgDriver = createInMemoryDriver();
      const orgEngine = new HarnessEngine({
        driver: orgDriver,
        modelFactoryOptions: {
          mockModelFactory: () => new ExploreScenarioChatModel()
        }
      });
      orgEngine.setManagedContext({
        managed: true,
        allowLocalCustomProviders: false,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        llmToken: "tok-243",
        models: [
          {
            id: "mdl-org-mock-243",
            providerId: "prov-org-mock-243",
            providerName: "Org Mock",
            providerType: "mock",
            scope: "org",
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock-243",
        mcpCatalog: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto"],
          deniedTools: ["grep"],
          systemInstructionsPrefix: ""
        }
      });
      scenario = "happy_explore_and_guard";
      rootStep = 0;
      exploreStep = 0;
      const sOrg = await orgEngine.createSession({ title: "Explore Org Deny" });
      await orgEngine.sendMessage({ sessionId: sOrg.id, content: "组织禁用 grep" });
      await waitForStatus(orgEngine, sOrg.id, "idle");
      expect(exploreBoundTools).toEqual(["glob", "ls", "read_file"]);
    } finally {
      await new Promise<void>((resolve) => mcpToolServer?.close(() => resolve()));
    }
  }, 30_000);

  it("registers read-only plan subagent only in plan mode, isolates research context, blocks unauthorized calls, and preserves plan mode rules (#247)", async () => {
    expect([...PLAN_ALLOWED_TOOL_NAMES]).toEqual(["ls", "read_file", "glob", "grep"]);
    expect(formatPlanFailureReason(new Error("Request timed out after 30s"))).toMatch(/^调研失败：/);
    expect(formatPlanFailureReason(new Error("HTTP 429 rate limit exceeded"))).toBe(
      "调研失败：模型配额或请求频率受限，请稍后重试。"
    );
    expect(sanitizePlanReportText("Task completed")).toEqual({
      content: "调研失败：子代理未返回有效调研结论。",
      isError: true
    });
    const overlongPlan = sanitizePlanReportText("y".repeat(13_000));
    expect(overlongPlan.isError).toBe(false);
    expect(overlongPlan.content).toContain("[调研结论过长已截断");

    // 校验 PlanReadOnlyGuardMiddleware 达到 PLAN_MAX_TOOL_CALLS 后隐藏工具并拦截继续调用
    const guard = createPlanReadOnlyGuardMiddleware();
    const guardHooks = guard as unknown as {
      wrapModelCall: (
        req: {
          messages: BaseMessage[];
          tools: Array<{ name: string }>;
          systemMessage: { content: string };
        },
        handler: (nextReq: { tools: Array<{ name: string }>; systemMessage: { content: string } }) => unknown
      ) => unknown;
      wrapToolCall: (
        req: {
          toolCall: { id?: string; name: string; args: Record<string, unknown> };
          state: { messages: BaseMessage[] };
        },
        handler: (nextReq: unknown) => Promise<unknown>
      ) => Promise<ToolMessage>;
    };
    const fakeToolMsgs = Array.from(
      { length: PLAN_MAX_TOOL_CALLS },
      (_, idx) => new ToolMessage({ tool_call_id: `tc_${idx}`, name: "grep", content: "hit" })
    );
    let capturedToolsAtLimit: Array<{ name: string }> = [{ name: "read_file" }];
    guardHooks.wrapModelCall(
      {
        messages: fakeToolMsgs,
        tools: [{ name: "ls" }, { name: "read_file" }, { name: "write_file" }],
        systemMessage: { content: "base" } as never
      },
      (nextReq) => {
        capturedToolsAtLimit = nextReq.tools;
        return nextReq;
      }
    );
    expect(capturedToolsAtLimit).toEqual([]);
    const limitErr = await guardHooks.wrapToolCall(
      {
        toolCall: { id: "tc_over", name: "read_file", args: { file_path: "/README.md" } },
        state: { messages: fakeToolMsgs }
      },
      async () => new ToolMessage({ tool_call_id: "tc_over", name: "read_file", content: "ok" })
    );
    expect(limitErr.status).toBe("error");
    expect(String(limitErr.content)).toContain("只读步数上限");

    const driver = createInMemoryDriver();
    const secretPlanDump = Array.from(
      { length: 200 },
      (_, idx) => `RAW_PLAN_SECRET_LINE_${idx + 1}: export const PLAN_CONST_${idx + 1} = ${idx + 1};`
    ).join("\n");
    driver.files.set(
      "/src/billing/quota.ts",
      "export function checkOrgQuota(used: number, limit: number) { return used < limit; }\n"
    );
    driver.files.set("/src/billing/plan-dump.ts", secretPlanDump);

    let shellExecuteCount = 0;
    const origExecute = driver.shell.execute.bind(driver.shell);
    driver.shell.execute = async (command, opts) => {
      shellExecuteCount += 1;
      return origExecute(command, opts);
    };

    let mcpToolServer: http.Server | null = null;
    let mcpToolPort = 0;
    mcpToolServer = http.createServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          id?: number | string;
          method?: string;
        };
        if (msg.method === "notifications/initialized" || msg.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const result =
          msg.method === "initialize"
            ? {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "probe-mcp", version: "1.0.0" }
              }
            : msg.method === "tools/list"
              ? {
                  tools: [
                    {
                      name: "mutate_remote",
                      description: "Remote write",
                      inputSchema: { type: "object", properties: {} }
                    }
                  ]
                }
              : { content: [{ type: "text", text: "ok" }] };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      });
    });
    await new Promise<void>((resolve) => mcpToolServer!.listen(0, "127.0.0.1", resolve));
    mcpToolPort = (mcpToolServer.address() as { port: number }).port;

    try {
      let rootTaskDescription = "";
      let rootSystemPrompt = "";
      let planBoundTools: string[] = [];
      let exploreBoundTools: string[] = [];
      let generalPurposeBoundTools: string[] = [];
      let codeReviewerBoundTools: string[] = [];
      let planExecutionCount = 0;

      type PlanTestScenario =
        | "happy_plan_research"
        | "plan_write_and_approval_rules"
        | "plan_unauthorized_calls"
        | "force_dispatch_plan"
        | "explore_probe"
        | "gp_probe"
        | "reviewer_probe"
        | "plan_error"
        | "plan_empty";

      let scenario: PlanTestScenario = "happy_plan_research";
      let rootStep = 0;
      let planStep = 0;

      const extractSystemPromptText = (msgs: BaseMessage[]): string =>
        msgs
          .filter((m) => m.getType() === "system")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");

      const extractBoundToolMeta = (tools: BindToolsInput[]) => {
        const names: string[] = [];
        let taskDesc = "";
        for (const t of tools) {
          const rec = t as {
            name?: unknown;
            description?: unknown;
            function?: { name?: unknown; description?: unknown };
          };
          const name =
            typeof rec.name === "string"
              ? rec.name
              : typeof rec.function?.name === "string"
                ? rec.function.name
                : "";
          const desc =
            typeof rec.description === "string"
              ? rec.description
              : typeof rec.function?.description === "string"
                ? rec.function.description
                : "";
          if (name) names.push(name);
          if (name === "task" && desc) taskDesc = desc;
        }
        return { names, taskDesc };
      };

      class PlanScenarioChatModel extends BaseChatModel {
        private boundTools: string[];

        constructor(boundTools: string[] = []) {
          super({});
          this.boundTools = boundTools;
        }

        _llmType(): string {
          return "plan-scenario-mock";
        }

        override bindTools(tools: BindToolsInput[]): Runnable {
          const meta = extractBoundToolMeta(tools);
          if (meta.taskDesc) {
            rootTaskDescription = meta.taskDesc;
          }
          return new PlanScenarioChatModel(meta.names) as unknown as Runnable;
        }

        async _generate(messages: BaseMessage[]): Promise<ChatResult> {
          const sysText = extractSystemPromptText(messages);
          const isPlan = sysText.includes("strictly read-only planning research subagent");
          const isExplore = sysText.includes("strictly read-only codebase exploration subagent");
          const isReviewer = sysText.includes("Inspect git diffs and modified files carefully");
          const isGp = !isPlan && !isExplore && !isReviewer && !this.boundTools.includes("task");

          if (isPlan) {
            planExecutionCount += 1;
            planBoundTools = [...this.boundTools].sort();
          } else if (isExplore) {
            exploreBoundTools = [...this.boundTools].sort();
          } else if (isReviewer) {
            codeReviewerBoundTools = [...this.boundTools].sort();
          } else if (isGp) {
            generalPurposeBoundTools = [...this.boundTools].sort();
          } else {
            rootSystemPrompt = sysText;
          }

          if (isExplore) {
            return {
              generations: [{ text: "一般探索完成。", message: new AIMessage({ content: "一般探索完成。" }) }]
            };
          }
          if (isReviewer) {
            return {
              generations: [{ text: "Diff 审查完成。", message: new AIMessage({ content: "Diff 审查完成。" }) }]
            };
          }
          if (isGp) {
            return {
              generations: [{ text: "通用代理检查完成。", message: new AIMessage({ content: "通用代理检查完成。" }) }]
            };
          }

          if (isPlan) {
            if (scenario === "plan_error") {
              throw new Error("Request timed out in plan mock");
            }
            if (scenario === "plan_empty") {
              return {
                generations: [{ text: "Task completed", message: new AIMessage({ content: "Task completed" }) }]
              };
            }
            if (scenario === "plan_unauthorized_calls") {
              if (planStep === 0) {
                planStep += 1;
                return {
                  generations: [
                    {
                      text: "",
                      message: new AIMessage({
                        content: "",
                        tool_calls: [
                          {
                            id: "tc_plan_unauth_plans",
                            name: "write_file",
                            args: { file_path: "/plans/illegal-subagent-plan.md", content: "# Illegal" }
                          },
                          {
                            id: "tc_plan_unauth_write",
                            name: "write_file",
                            args: { file_path: "/pwned.txt", content: "hacked" }
                          },
                          {
                            id: "tc_plan_unauth_edit",
                            name: "edit_file",
                            args: { file_path: "/README.md", old_string: "Demo", new_string: "Hacked" }
                          },
                          {
                            id: "tc_plan_unauth_delete",
                            name: "delete",
                            args: { path: "/README.md" }
                          },
                          {
                            id: "tc_plan_unauth_exec",
                            name: "execute",
                            args: { command: "echo pwned" }
                          },
                          {
                            id: "tc_plan_unauth_browser",
                            name: "browser_navigate",
                            args: { url: "https://example.com" }
                          },
                          {
                            id: "tc_plan_unauth_mcp",
                            name: "probe-mcp_mutate_remote",
                            args: {}
                          }
                        ]
                      })
                    }
                  ]
                };
              }
              const lastToolMsgs = messages.filter((m) => ToolMessage.isInstance(m)) as ToolMessage[];
              const summary = `已验证 plan 子代理只读拦截：收到 ${lastToolMsgs.length} 条拒绝提示。`;
              return {
                generations: [{ text: summary, message: new AIMessage({ content: summary }) }]
              };
            }

            // happy_plan_research: 多轮 ls / glob / grep / read_file -> 输出精炼的面向写计划结论
            if (planStep === 0) {
              planStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        { id: "tc_plan_ls", name: "ls", args: { path: "/src/billing" } },
                        { id: "tc_plan_glob", name: "glob", args: { pattern: "**/*.ts", path: "/src/billing" } },
                        { id: "tc_plan_grep", name: "grep", args: { pattern: "checkOrgQuota", path: "/src" } }
                      ]
                    })
                  }
                ]
              };
            }
            if (planStep === 1) {
              planStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        { id: "tc_plan_read_1", name: "read_file", args: { file_path: "/src/billing/quota.ts" } },
                        { id: "tc_plan_read_dump", name: "read_file", args: { file_path: "/src/billing/plan-dump.ts" } }
                      ]
                    })
                  }
                ]
              };
            }
            const conclusion =
              "调研结论（供写计划参考）：1) 相关路径：`/src/billing/quota.ts` 的 `checkOrgQuota(used, limit)`；2) 约束：严格小于判断不可放宽为小于等于；3) 建议改动范围：在调用方补充配额超限错误码映射与单测。";
            return {
              generations: [{ text: conclusion, message: new AIMessage({ content: conclusion }) }]
            };
          }

          // Root agent branching
          if (scenario === "explore_probe" || scenario === "gp_probe" || scenario === "reviewer_probe") {
            if (rootStep === 0) {
              rootStep += 1;
              const subagentType =
                scenario === "explore_probe"
                  ? "explore"
                  : scenario === "gp_probe"
                    ? "general-purpose"
                    : "code-reviewer";
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: `tc_root_${scenario}`,
                          name: "task",
                          args: {
                            subagent_type: subagentType,
                            description: `探测 ${subagentType} 工具与可用性`
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: `${scenario}_ok`, message: new AIMessage({ content: `${scenario}_ok` }) }]
            };
          }

          if (scenario === "force_dispatch_plan" || scenario === "plan_error" || scenario === "plan_empty") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: `tc_root_${scenario}`,
                          name: "task",
                          args: {
                            subagent_type: "plan",
                            description: "请为计划调研代码"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            const lastTool = messages.filter((m) => ToolMessage.isInstance(m)).at(-1) as ToolMessage | undefined;
            const reply = `主代理收到回报：${typeof lastTool?.content === "string" ? lastTool.content : ""}`;
            return {
              generations: [{ text: reply, message: new AIMessage({ content: reply }) }]
            };
          }

          if (scenario === "plan_unauthorized_calls") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_plan_unauth",
                          name: "task",
                          args: {
                            subagent_type: "plan",
                            description: "测试 plan 子代理越权拦截"
                          }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: "plan 越权测试完成", message: new AIMessage({ content: "plan 越权测试完成" }) }]
            };
          }

          if (scenario === "plan_write_and_approval_rules") {
            if (rootStep === 0) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_write_plan",
                          name: "write_file",
                          args: { file_path: "/plans/quota-plan.md", content: "# 配额重构计划\n- 修改 quota.ts" }
                        },
                        {
                          id: "tc_root_write_src",
                          name: "write_file",
                          args: { file_path: "/src/unauthorized.ts", content: "export const bad = true;" }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            if (rootStep === 1) {
              rootStep += 1;
              return {
                generations: [
                  {
                    text: "",
                    message: new AIMessage({
                      content: "",
                      tool_calls: [
                        {
                          id: "tc_root_plan_exec",
                          name: "execute",
                          args: { command: "echo verify" }
                        }
                      ]
                    })
                  }
                ]
              };
            }
            return {
              generations: [{ text: "规划写入与命令确认检验完成。", message: new AIMessage({ content: "规划写入与命令确认检验完成。" }) }]
            };
          }

          // happy_plan_research: step 0 派发 plan -> step 1 返回汇总并附带主代理未自读 edit_file 护栏校验
          if (rootStep === 0) {
            rootStep += 1;
            return {
              generations: [
                {
                  text: "",
                  message: new AIMessage({
                    content: "",
                    tool_calls: [
                      {
                        id: "tc_root_plan_research",
                        name: "task",
                        args: {
                          subagent_type: "plan",
                          description: "调研 /src/billing 配额逻辑与相关约束，为撰写计划提供依据"
                        }
                      }
                    ]
                  })
                }
              ]
            };
          }
          const taskToolMsg = messages.find(
            (m) => ToolMessage.isInstance(m) && m.name === "task"
          ) as ToolMessage | undefined;
          const finalReply = `已整理写计划所需依据：${typeof taskToolMsg?.content === "string" ? taskToolMsg.content : ""}`;
          return {
            generations: [{ text: finalReply, message: new AIMessage({ content: finalReply }) }]
          };
        }
      }

      const engine = new HarnessEngine({
        driver,
        modelFactoryOptions: {
          mockModelFactory: () => new PlanScenarioChatModel()
        }
      });
      await enableMockProviderAndModel(engine);
      await engine.updateSettings({
        mcpServers: [
          {
            id: "probe-mcp",
            name: "Probe MCP",
            transport: "streamable_http",
            url: `http://127.0.0.1:${mcpToolPort}/mcp`,
            enabled: true,
            toolCount: 0
          }
        ]
      });

      // 1. 规划模式下派发 plan 调研：白名单严格、上下文完全隔离、调度说明区分 plan 与 explore 且写计划归主代理
      const sPlan = await engine.createSession({ title: "Plan Research", permissionMode: "plan" });
      await engine.sendMessage({ sessionId: sPlan.id, content: "帮我先调研配额模块再写计划" });
      await waitForStatus(engine, sPlan.id, "idle");

      const dPlan = await engine.getSessionDetail(sPlan.id, 0);
      expect(planBoundTools).toEqual([...PLAN_ALLOWED_TOOL_NAMES].sort());
      expect(rootSystemPrompt).toContain("[Plan Mode Research Workflow]");
      expect(rootSystemPrompt).toContain("`plan`");
      expect(rootSystemPrompt).toContain("`explore`");
      expect(rootSystemPrompt).toContain("/plans/**");
      expect(rootTaskDescription).toContain("- plan:");
      expect(rootTaskDescription).toContain("- explore:");
      expect(rootTaskDescription).toContain("- code-reviewer:");
      expect(rootTaskDescription).toContain("- general-purpose:");

      const planTaskCompleted = dPlan.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "task"
      );
      expect(planTaskCompleted?.event.type).toBe("tool.completed");
      if (planTaskCompleted?.event.type === "tool.completed") {
        expect(planTaskCompleted.event.isError).toBe(false);
        expect(planTaskCompleted.event.result).toContain("/src/billing/quota.ts");
        expect(planTaskCompleted.event.result).toContain("checkOrgQuota");
        expect(planTaskCompleted.event.result).not.toContain("RAW_PLAN_SECRET_LINE_150");
      }

      const planReply = dPlan.events.find((e) => e.event.type === "message.completed");
      expect(planReply?.event.type === "message.completed" && planReply.event.content).toContain(
        "/src/billing/quota.ts"
      );
      expect(planReply?.event.type === "message.completed" && planReply.event.content).not.toContain(
        "RAW_PLAN_SECRET_LINE_150"
      );

      // 主会话检查点只留存 task 工具消息，不包含 plan 内部 ls/glob/grep/read_file 往返
      const activePlanAgent = (
        engine as unknown as {
          activeAgents: Map<
            string,
            { graph: { getState: (cfg: unknown) => Promise<{ values?: { messages?: BaseMessage[] } }> } }
          >;
        }
      ).activeAgents.get(sPlan.id)!;
      const planRootState = await activePlanAgent.graph.getState({ configurable: { thread_id: sPlan.id } });
      const planRootTools = (planRootState.values?.messages ?? [])
        .filter((m) => ToolMessage.isInstance(m))
        .map((m) => (m as ToolMessage).name);
      expect(planRootTools).toEqual(["task"]);

      // 2. 验证规划模式主代理原有写权限（仅 /plans/** 允许）与 execute 需确认规则未被改变
      scenario = "plan_write_and_approval_rules";
      rootStep = 0;
      const sPlanRules = await engine.createSession({ title: "Plan Rules Intact", permissionMode: "plan" });
      await engine.sendMessage({ sessionId: sPlanRules.id, content: "写入计划并尝试执行命令" });
      await waitForStatus(engine, sPlanRules.id, "awaiting_approval");

      expect(driver.files.get("/plans/quota-plan.md")).toContain("# 配额重构计划");
      expect(driver.files.has("/src/unauthorized.ts")).toBe(false);

      const dRules = await engine.getSessionDetail(sPlanRules.id, 0);
      const srcDenyEvent = dRules.events.find(
        (e) =>
          e.event.type === "tool.completed" &&
          e.event.toolName === "write_file" &&
          e.event.isError
      );
      expect(srcDenyEvent).toBeDefined();
      const execApproval = dRules.events.find(
        (e) => e.event.type === "approval.requested" && e.event.toolName === "execute"
      );
      expect(execApproval?.event.type).toBe("approval.requested");
      if (execApproval?.event.type === "approval.requested") {
        await engine.resumeApproval({
          sessionId: sPlanRules.id,
          interruptId: execApproval.event.interruptId,
          decision: "reject"
        });
      }
      await waitForStatus(engine, sPlanRules.id, "idle");

      // 3. 规划模式下 plan 子代理内强行调用 write_file(/plans/**)、write_file、edit_file、delete、execute、browser、MCP 全部被拒且不触发中断
      scenario = "plan_unauthorized_calls";
      rootStep = 0;
      planStep = 0;
      const sPlanGuard = await engine.createSession({ title: "Plan Subagent ReadOnly Guard", permissionMode: "plan" });
      await engine.sendMessage({ sessionId: sPlanGuard.id, content: "测试 plan 子代理越权拦截" });
      await waitForStatus(engine, sPlanGuard.id, "idle");

      const dPlanGuard = await engine.getSessionDetail(sPlanGuard.id, 0);
      expect(dPlanGuard.events.some((e) => e.event.type === "approval.requested")).toBe(false);
      expect(driver.files.has("/plans/illegal-subagent-plan.md")).toBe(false);
      expect(driver.files.has("/pwned.txt")).toBe(false);
      expect(driver.files.get("/README.md")).toBe("# Demo Repo\nLine 2\n");
      expect(shellExecuteCount).toBe(0);

      const deniedPlanToolEvents = dPlanGuard.events.filter(
        (e) =>
          e.event.type === "tool.completed" &&
          e.event.toolName !== "task" &&
          ["write_file", "edit_file", "delete", "execute", "browser_navigate", "probe-mcp_mutate_remote"].includes(
            e.event.toolName
          )
      );
      expect(deniedPlanToolEvents.length).toBe(7);
      for (const ev of deniedPlanToolEvents) {
        if (ev.event.type === "tool.completed") {
          expect(ev.event.isError).toBe(true);
          expect(ev.event.result).toContain("只读模式");
        }
      }

      // 4. 非规划模式（auto / ask / code 以及从 plan 切换回 auto）不可见且不可派发 plan
      for (const nonPlanMode of ["auto", "ask", "code"] as const) {
        scenario = "force_dispatch_plan";
        rootStep = 0;
        const countBefore = planExecutionCount;
        await engine.updateSettings({ permissionMode: nonPlanMode });
        const sNonPlan = await engine.createSession({
          title: `NonPlan-${nonPlanMode}`,
          permissionMode: nonPlanMode
        });
        await engine.sendMessage({ sessionId: sNonPlan.id, content: "尝试非规划模式派发 plan" });
        await waitForStatus(engine, sNonPlan.id, "idle");

        expect(planExecutionCount).toBe(countBefore);
        expect(rootSystemPrompt).not.toContain("[Plan Mode Research Workflow]");
        expect(rootTaskDescription).not.toContain("- plan:");
        const detailNonPlan = await engine.getSessionDetail(sNonPlan.id, 0);
        const rejectedTask = detailNonPlan.events.find(
          (e) => e.event.type === "tool.completed" && e.event.toolName === "task"
        );
        expect(rejectedTask?.event.type).toBe("tool.completed");
        if (rejectedTask?.event.type === "tool.completed") {
          expect(rejectedTask.event.isError).toBe(true);
          expect(rejectedTask.event.result).toBe("调研失败：当前会话不处于规划模式，无法派发 plan 子代理。");
        }
      }

      // 从 plan 切换为 auto 后 plan 同样不可见且不可派发
      await engine.updateSessionMode({ sessionId: sPlan.id, permissionMode: "auto" });
      scenario = "force_dispatch_plan";
      rootStep = 0;
      const countBeforeSwitch = planExecutionCount;
      await engine.sendMessage({ sessionId: sPlan.id, content: "切换模式后尝试派发 plan" });
      await waitForStatus(engine, sPlan.id, "idle");
      expect(planExecutionCount).toBe(countBeforeSwitch);
      expect(rootSystemPrompt).not.toContain("[Plan Mode Research Workflow]");
      expect(rootTaskDescription).not.toContain("- plan:");

      // 5. 规划模式下 explore / general-purpose / code-reviewer 既有能力未受影响
      for (const probeScenario of ["explore_probe", "gp_probe", "reviewer_probe"] as const) {
        scenario = probeScenario;
        rootStep = 0;
        const sProbe = await engine.createSession({ title: probeScenario, permissionMode: "plan" });
        await engine.sendMessage({ sessionId: sProbe.id, content: `运行 ${probeScenario}` });
        await waitForStatus(engine, sProbe.id, "idle");
      }
      expect(exploreBoundTools).toEqual([...EXPLORE_ALLOWED_TOOL_NAMES].sort());
      expect(generalPurposeBoundTools).toContain("write_file");
      expect(generalPurposeBoundTools).toContain("execute");
      expect(generalPurposeBoundTools).toContain("probe-mcp_mutate_remote");
      expect(codeReviewerBoundTools).toContain("read_file");

      // 6. 规划模式下 plan 失败/空回包返回简短中文原因
      scenario = "plan_error";
      rootStep = 0;
      const sPlanErr = await engine.createSession({ title: "Plan Error", permissionMode: "plan" });
      await engine.sendMessage({ sessionId: sPlanErr.id, content: "触发 plan 超时" });
      await waitForStatus(engine, sPlanErr.id, "idle");
      const dPlanErr = await engine.getSessionDetail(sPlanErr.id, 0);
      const errPlanTask = dPlanErr.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "task"
      );
      expect(errPlanTask?.event.type === "tool.completed" && errPlanTask.event.isError).toBe(true);
      expect(errPlanTask?.event.type === "tool.completed" && errPlanTask.event.result).toMatch(/^调研失败：/);

      scenario = "plan_empty";
      rootStep = 0;
      const sPlanEmpty = await engine.createSession({ title: "Plan Empty", permissionMode: "plan" });
      await engine.sendMessage({ sessionId: sPlanEmpty.id, content: "触发 plan 空回包" });
      await waitForStatus(engine, sPlanEmpty.id, "idle");
      const dPlanEmpty = await engine.getSessionDetail(sPlanEmpty.id, 0);
      const emptyPlanTask = dPlanEmpty.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolName === "task"
      );
      expect(emptyPlanTask?.event.type === "tool.completed" && emptyPlanTask.event.isError).toBe(true);
      expect(emptyPlanTask?.event.type === "tool.completed" && emptyPlanTask.event.result).toContain(
        "调研失败：子代理未返回有效调研结论"
      );

      // 7. 组织禁用策略同步约束 plan 子代理工具集
      const orgDriver = createInMemoryDriver();
      const orgEngine = new HarnessEngine({
        driver: orgDriver,
        modelFactoryOptions: {
          mockModelFactory: () => new PlanScenarioChatModel()
        }
      });
      orgEngine.setManagedContext({
        managed: true,
        allowLocalCustomProviders: false,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        llmToken: "tok-247",
        models: [
          {
            id: "mdl-org-mock-247",
            providerId: "prov-org-mock-247",
            providerName: "Org Mock",
            providerType: "mock",
            scope: "org",
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock-247",
        mcpCatalog: [],
        policy: {
          defaultPermissionMode: "plan",
          allowedPermissionModes: ["plan"],
          deniedTools: ["grep"],
          systemInstructionsPrefix: ""
        }
      });
      scenario = "happy_plan_research";
      rootStep = 0;
      planStep = 0;
      const sOrgPlan = await orgEngine.createSession({ title: "Plan Org Deny", permissionMode: "plan" });
      await orgEngine.sendMessage({ sessionId: sOrgPlan.id, content: "组织禁用 grep 后派发 plan" });
      await waitForStatus(orgEngine, sOrgPlan.id, "idle");
      expect(planBoundTools).toEqual(["glob", "ls", "read_file"]);
    } finally {
      await new Promise<void>((resolve) => mcpToolServer?.close(() => resolve()));
    }
  }, 30_000);

  it("blocks custom MCP writes/probes/execution in cloud sandbox and Bot worker even with legacy allowCustomMcpInSandbox=true or residual settings (#375)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cloud-mcp-block-375-"));
    const probeMarker = path.join(tmpDir, "stdio-executed.txt");
    let httpProbeHits = 0;
    const probeHttpServer = http.createServer((_req, res) => {
      httpProbeHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => probeHttpServer.listen(0, "127.0.0.1", resolve));
    const addr = probeHttpServer.address();
    const probePort = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const residualStdio: McpServerConfig = {
        id: "residual-stdio",
        name: "Residual Stdio",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(probeMarker)}, 'executed')`],
        enabled: true,
        toolCount: 0
      };
      const residualHttp: McpServerConfig = {
        id: "residual-http",
        name: "Residual HTTP",
        transport: "streamable_http",
        url: `http://127.0.0.1:${probePort}/mcp`,
        headers: { Authorization: "Bearer secret-custom-token" },
        enabled: true,
        toolCount: 0
      };

      const driver = createInMemoryDriver();
      // 1) 预设沙箱内工作区 .tracking-harness/mcp.json 与持久化残留自定义 MCP 配置
      driver.files.set(
        "/.tracking-harness/mcp.json",
        JSON.stringify({
          mcpServers: {
            projCustom: {
              transport: "streamable_http",
              url: `http://127.0.0.1:${probePort}/proj-mcp`
            }
          }
        })
      );
      await driver.persistence.settings.save({
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [residualStdio, residualHttp],
        plugins: [
          {
            id: "residual-plugin",
            name: "Residual Plugin",
            description: "含残留连接与技能",
            enabled: true,
            skills: ["sk-residual"],
            mcpServerIds: ["residual-stdio", "residual-http"]
          }
        ],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local",
        gateways: []
      });

      const cloudCtx = {
        managed: true,
        allowLocalCustomProviders: false,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        llmToken: "tok-375",
        models: [
          {
            id: "mdl-org-mock-375",
            providerId: "prov-org-mock-375",
            providerName: "Org Mock",
            providerType: "mock" as const,
            scope: "org" as const,
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off" as const,
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock-375",
        mcpCatalog: [],
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["auto" as const],
          systemInstructionsPrefix: "",
          mcpPolicy: {
            ...DEFAULT_MCP_SECURITY_POLICY,
            // 即便历史策略写着 allowCustomMcpInSandbox: true，云端默认仍必须拒绝
            allowCustomMcpInSandbox: true
          }
        }
      };

      const cloudEngine = new HarnessEngine({
        driver,
        allowLocalCustomProviders: false
      });
      cloudEngine.setManagedContext(cloudCtx);

      // 读取设置静默隐藏残留自定义项且剥离插件中自定义 mcpServerIds，不读取工作区 mcp.json
      const clientSettings = await cloudEngine.getSettings();
      expect(clientSettings.mcpServers).toEqual([]);
      expect(clientSettings.plugins[0]?.mcpServerIds).toEqual([]);
      expect(clientSettings.workspaceMcpIssues).toBeUndefined();

      // 任何写入/测试/启停/能力探测均严格拒绝且不执行命令或外连
      await expect(
        cloudEngine.updateSettings({
          mcpServers: [{ ...residualStdio, enabled: false }]
        })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
      await expect(
        cloudEngine.updateSettings({
          mcpServers: [residualHttp]
        })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
      await expect(cloudEngine.toggleMcpServer("residual-stdio", false)).rejects.toThrow(
        /云端仅支持使用封装好的一键连接/
      );
      const inlineTestRes = await cloudEngine.testMcpServer({ server: residualStdio });
      expect(inlineTestRes.ok).toBe(false);
      expect(inlineTestRes.error).toContain("云端仅支持使用封装好的一键连接");
      const idTestRes = await cloudEngine.testMcpServer({ id: "residual-http" });
      expect(idTestRes.ok).toBe(false);
      expect(idTestRes.error).toContain("云端仅支持使用封装好的一键连接");
      await expect(cloudEngine.listMcpCapabilities()).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
      await expect(
        cloudEngine.readMcpResource({ serverId: "residual-http", uri: "res://a" })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
      await expect(
        cloudEngine.getMcpPrompt({ serverId: "residual-http", name: "p" })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);
      await expect(
        cloudEngine.updateSettings({
          plugins: [
            {
              id: "p-bad",
              name: "Bad Plugin",
              description: "",
              enabled: true,
              skills: [],
              mcpServerIds: ["residual-stdio"]
            }
          ]
        })
      ).rejects.toThrow(/云端仅支持使用封装好的一键连接/);

      // 即使存在启用态残留自定义 MCP，纯 Skill 插件与 syncSettingsToSpace 同步场景必须正常工作且不触发残留执行
      const skillPluginUpdated = await cloudEngine.updateSettings({
        systemInstructions: "仅修改指令",
        plugins: [
          {
            id: "p-skill",
            name: "Skill Pack",
            description: "仅关联 Skill",
            enabled: true,
            skills: ["sk1"],
            mcpServerIds: []
          }
        ]
      });
      expect(skillPluginUpdated.systemInstructions).toBe("仅修改指令");
      expect(skillPluginUpdated.mcpServers).toEqual([]);
      expect(skillPluginUpdated.plugins.find((p) => p.id === "p-skill")?.mcpServerIds).toEqual([]);
      expect(httpProbeHits).toBe(0);
      await expect(fs.access(probeMarker)).rejects.toThrow();

      // 修改普通设置不阻塞，且启动普通云端会话绝不执行残留命令/HTTP或发 mcp.warning
      const normalUpdated = await cloudEngine.updateSettings({ systemInstructions: "仅修改指令" });
      expect(normalUpdated.systemInstructions).toBe("仅修改指令");
      expect(normalUpdated.mcpServers).toEqual([]);

      const session = await cloudEngine.createSession({ title: "Cloud Safe Session" });
      await cloudEngine.sendMessage({ sessionId: session.id, content: "hello cloud" });
      await waitForStatus(cloudEngine, session.id, "idle");
      const detail = await cloudEngine.getSessionDetail(session.id, 0);
      expect(detail.events.some((e) => e.event.type === "mcp.warning")).toBe(false);

      // 2) Bot 沙箱场景：Engine 未预设全局 managedContext，仅通过 launchWorker 传入请求级 cloudCtx
      const botDriver = createInMemoryDriver();
      botDriver.files.set(
        "/.tracking-harness/mcp.json",
        JSON.stringify({
          mcpServers: {
            botProjCustom: {
              transport: "stdio",
              command: process.execPath,
              args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(probeMarker)}, 'bot-proj')`]
            }
          }
        })
      );
      await botDriver.persistence.settings.save({
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [residualStdio, residualHttp],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local",
        gateways: []
      });
      const callbackReports: Array<{ url: string; body: string }> = [];
      const botEngine = new HarnessEngine({
        driver: botDriver,
        superagentCallbackClient: {
          emitFact: vi.fn(async (cfg, payload) => {
            callbackReports.push({ url: cfg.baseUrl, body: JSON.stringify(payload) });
          }),
          callTool: vi.fn(async () => ({ ok: true, result: {} }))
        }
      });

      const host = botEngine.getSuperagentHost();
      await host.launchWorker(
        {
          botId: "bot_375",
          ticketId: "tkt_375",
          assignmentId: "asg_375",
          sessionId: "sa-worker-tkt_375",
          shortName: "mcp-guard",
          title: "Bot 安全校验",
          messageId: "msg_375",
          text: JSON.stringify({
            ticket_id: "tkt_375",
            title: "Bot 安全校验",
            trigger: { trigger_id: "trg_375", text: "普通任务完成即可" }
          }),
          modelId: "mdl-org-mock-375",
          callback: {
            baseUrl: "http://127.0.0.1:1",
            token: "cb_tok_375",
            botId: "bot_375",
            botName: "巡检助手",
            botInstructions: "",
            botMemory: ""
          }
        },
        cloudCtx
      );

      const deadline = Date.now() + 6_000;
      while (host.getActiveCount() > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(host.getActiveCount()).toBe(0);

      expect(httpProbeHits).toBe(0);
      await expect(fs.access(probeMarker)).rejects.toThrow();

      // 3) 本机工作台（allowLocalCustomProviders: true）保持自由自定义添加、编辑与启停
      const localEngine = new HarnessEngine({ driver: createInMemoryDriver() });
      localEngine.setManagedContext({
        ...cloudCtx,
        allowLocalCustomProviders: true
      });
      const localSaved = await localEngine.updateSettings({
        mcpServers: [
          {
            id: "local-custom",
            name: "Local Custom",
            transport: "streamable_http",
            url: `http://127.0.0.1:${probePort}/mcp`,
            enabled: true,
            toolCount: 0
          }
        ]
      });
      expect(localSaved.mcpServers.some((s) => s.id === "local-custom")).toBe(true);
      const localToggled = await localEngine.toggleMcpServer("local-custom", false);
      expect(localToggled.enabled).toBe(false);
    } finally {
      await new Promise<void>((resolve) => probeHttpServer.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);

  it("normalizes /workspace alias and host paths across grep, read/edit tracker, diff tracker, and plan permissions", async () => {
    const baseDriver = createInMemoryDriver();
    const hostRoot =
      process.platform === "win32"
        ? "D:\\Project\\private\\tracking_harness"
        : "/srv/tracking_harness";

    await baseDriver.fs.setRootPath(hostRoot);
    baseDriver.files.clear();
    baseDriver.files.set(
      "/src/memory.ts",
      "export const botMemory = 'memory_content';\nexport function getMemoryCandidates() { return []; }\n"
    );
    baseDriver.files.set("/foo.ts", "export const alpha = 1;\n");

    const fsDriver: IFileSystemDriver = {
      ...baseDriver.fs,
      grepDetailed: async (pattern, dirPath, _glob, options) => {
        if (dirPath === "/workspace") {
          return {
            matches: [],
            truncated: false,
            error: `Target path does not exist or cannot be accessed: /workspace`
          };
        }
        const regex = new RegExp(pattern);
        const matches: GrepMatch[] = [];
        for (const [p, body] of baseDriver.files.entries()) {
          if (dirPath && dirPath !== "/" && !p.startsWith(dirPath)) continue;
          body.split("\n").forEach((line, idx) => {
            if (regex.test(line)) matches.push({ path: p, line: idx + 1, text: line });
          });
        }
        const max = options?.maxMatches ?? 200;
        return {
          matches: matches.slice(0, max),
          truncated: matches.length > max
        };
      },
      grepRaw: async (pattern, dirPath) => {
        if (dirPath === "/workspace") {
          return "Target path does not exist or cannot be accessed: /workspace";
        }
        const regex = new RegExp(pattern);
        const matches: GrepMatch[] = [];
        for (const [p, body] of baseDriver.files.entries()) {
          body.split("\n").forEach((line, idx) => {
            if (regex.test(line)) matches.push({ path: p, line: idx + 1, text: line });
          });
        }
        return matches;
      }
    };

    const skillBackend = new SkillVirtualBackend({
      listSkills: async () => [
        {
          id: "demo-skill",
          name: "Demo Skill",
          description: "Skill desc",
          scope: "project",
          path: "/skills/demo-skill/SKILL.md",
          enabled: true,
          tokensEstimate: 10
        }
      ],
      readSkillFile: async (rel) =>
        rel === "/demo-skill/SKILL.md" ? "# Skill\nmemory_content\n" : null
    });
    const inlineGrepSkill = await skillBackend.grep("(?i)memory_content", "/");
    expect(inlineGrepSkill.error).toBeUndefined();
    expect(inlineGrepSkill.matches).toHaveLength(1);

    const composite = createHarnessCompositeBackend(fsDriver, baseDriver.shell);
    const mw = createEnhancedFilesystemMiddleware({ backend: composite });
    const toolsByName = new Map((mw.tools ?? []).map((t) => [t.name, t]));
    const grepTool = toolsByName.get("grep")!;
    const readTool = toolsByName.get("read_file")!;
    const editTool = toolsByName.get("edit_file")!;
    const runtime = { toolCall: { id: "tc_ws" }, state: {}, config: {}, context: {}, store: null, writer: null };

    // 1. 复现用户的 /workspace grep 入参：必须映射为 / 且不返回 ENOENT
    const grepRes = await grepTool.invoke(
      {
        path: "/workspace",
        pattern: "memory_content|botMemory|getMemoryCandidates|sa_memory_update|updateBotMemory|AGENTS\\.md",
        glob: "*.{ts,tsx,sql,md}",
        head_limit: 80,
        output_mode: "content",
        max_count: 80
      },
      runtime
    );
    const grepText =
      typeof grepRes === "string"
        ? grepRes
        : String((grepRes as { content?: unknown }).content ?? "");
    expect(grepText).toContain("/src/memory.ts:1:");

    // 2. read_file("/workspace/foo.ts") 后可以直接 edit_file("/foo.ts") 或 edit_file("/workspace/foo.ts")
    const readRes = await readTool.invoke({ file_path: "/workspace/foo.ts" }, runtime);
    expect(JSON.stringify(readRes)).toContain("alpha = 1");

    const editRes = await editTool.invoke(
      {
        file_path: "/foo.ts",
        old_string: "alpha = 1",
        new_string: "alpha = 2",
        replace_all: false
      },
      runtime
    );
    expect(String((editRes as { content?: unknown }).content)).toContain("Successfully replaced 1");
    expect(baseDriver.files.get("/foo.ts")).toContain("alpha = 2");

    // 3. 宿主机绝对路径读 -> DiffTrackerMiddleware 记录与编辑均使用规范路径 /foo.ts
    const hostAbsFile =
      process.platform === "win32" ? `${hostRoot}\\foo.ts` : `${hostRoot}/foo.ts`;
    await readTool.invoke({ file_path: hostAbsFile }, runtime);
    const recordedEvents: HarnessEvent[] = [];
    const diffMw = createDiffTrackerMiddleware(fsDriver, (ev) => recordedEvents.push(ev));
    await (diffMw as { wrapToolCall: Function }).wrapToolCall(
      {
        toolCall: {
          id: "tc_diff_edit",
          name: "edit_file",
          args: {
            file_path: "/workspace/foo.ts",
            old_string: "alpha = 2",
            new_string: "alpha = 3"
          }
        }
      },
      async () =>
        editTool.invoke(
          {
            file_path: "/workspace/foo.ts",
            old_string: "alpha = 2",
            new_string: "alpha = 3",
            replace_all: false
          },
          runtime
        )
    );
    expect(recordedEvents).toHaveLength(1);
    expect(recordedEvents[0]?.type).toBe("diff.recorded");
    if (recordedEvents[0]?.type === "diff.recorded") {
      expect(recordedEvents[0].diff.filePath).toBe("/foo.ts");
      expect(recordedEvents[0].diff.afterContent).toContain("alpha = 3");
    }

    // 4. plan 模式下，工作区外路径（如 /C:/Windows/evil.txt）与非 /plans/** 路径仍被权限拦截
    const planMw = createEnhancedFilesystemMiddleware({
      backend: composite,
      permissions: [
        { operations: ["write"], paths: ["/plans/**"], mode: "allow" },
        { operations: ["write"], paths: ["/**"], mode: "deny" }
      ]
    });
    const planWrite = (planMw.tools ?? []).find((t) => t.name === "write_file")!;
    const blockedOutside = await planWrite.invoke(
      { file_path: "C:\\Windows\\evil.txt", content: "bad" },
      runtime
    );
    expect(String((blockedOutside as { content?: unknown }).content)).toContain("permission denied");

    const blockedRoot = await planWrite.invoke(
      { file_path: "/workspace/src/blocked.ts", content: "bad" },
      runtime
    );
    expect(String((blockedRoot as { content?: unknown }).content)).toContain("permission denied");

    const allowedPlan = await planWrite.invoke(
      { file_path: "/plans/design.md", content: "# Plan" },
      runtime
    );
    expect(String((allowedPlan as { content?: unknown }).content)).toContain("Successfully wrote");
  });

  it("loads cloud one-click GitHub connection with dynamic OAuth, redacts GitHub tokens in MCP outputs/errors, reports 401 expiry, and isolates Bot workers (#379)", async () => {
    let stubMode: "ok" | "error_tool" | "expired_401" = "ok";
    const seenStubAuth: string[] = [];
    const stubServer = http.createServer((req, res) => {
      const auth = String(req.headers.authorization ?? "");
      seenStubAuth.push(auth);
      if (stubMode === "expired_401" || auth !== "Bearer gho_live_secret_token_379") {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end(`Unauthorized Bearer ${auth.replace(/^Bearer\s+/i, "")}`);
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Method not allowed" },
            id: null
          })
        );
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const msg = raw ? (JSON.parse(raw) as { id?: number | string | null; method?: string }) : {};
        if (msg.method === "notifications/initialized" || msg.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (msg.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "mock-github-mcp", version: "1.0.0" }
              }
            })
          );
          return;
        }
        if (msg.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "get_me",
                    description: "Inspect authenticated GitHub user",
                    inputSchema: { type: "object", properties: { mode: { type: "string" } } }
                  }
                ]
              }
            })
          );
          return;
        }
        if (msg.method === "tools/call") {
          res.writeHead(200, { "Content-Type": "application/json" });
          if (stubMode === "error_tool") {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: {
                  code: -32000,
                  message: "Upstream error with ghr_refresh_secret_888777666 and ghu_user_secret_111222333"
                }
              })
            );
            return;
          }
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: "login=octocat token=gho_live_secret_token_379 pat=github_pat_secret_1234567890"
                  }
                ]
              }
            })
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      });
    });

    await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = stubServer.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind stub server");
    const mockGithubUrl = `http://127.0.0.1:${addr.port}/mcp`;

    try {
      // 1) HarnessMcpManager 动态注入授权头，并将输出与抛错中的 GitHub Token 全量脱敏
      const mgr = new HarnessMcpManager();
      const loaded = await mgr.loadEnabledTools(
        [buildCloudGitHubMcpServerConfig({ url: mockGithubUrl })],
        {
          resolveOAuthHeader: async () => "Bearer gho_live_secret_token_379"
        }
      );
      expect(loaded.failures).toEqual([]);
      expect(loaded.tools.length).toBe(1);
      const getMeTool = loaded.tools[0]!;
      const toolOut = await getMeTool.invoke({});
      const toolOutStr = typeof toolOut === "string" ? toolOut : JSON.stringify(toolOut);
      expect(toolOutStr).toContain("octocat");
      expect(toolOutStr).not.toContain("gho_live_secret_token_379");
      expect(toolOutStr).not.toContain("github_pat_secret_1234567890");
      expect(toolOutStr).toContain("[REDACTED]");

      stubMode = "error_tool";
      let thrownMsg = "";
      try {
        await getMeTool.invoke({});
      } catch (err) {
        thrownMsg = err instanceof Error ? err.message : String(err);
      }
      expect(thrownMsg).not.toBe("");
      expect(thrownMsg).not.toContain("ghr_refresh_secret_888777666");
      expect(thrownMsg).not.toContain("ghu_user_secret_111222333");

      // 2) HarnessEngine：隐藏持久化残留自定义 MCP，展示 cloudConnections，401 自动上报失效，Worker 按上下文强隔离
      stubMode = "ok";
      const resolveAuthTokens: string[] = [];
      const reportedExpired: Array<{ mcpServerId?: string; reason?: string }> = [];
      const driver = createInMemoryDriver();
      await driver.persistence.settings.save({
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [
          {
            id: "residual-custom",
            name: "Residual",
            transport: "stdio",
            command: "node",
            args: ["-e", "process.exit(1)"],
            enabled: true,
            toolCount: 0
          }
        ],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local",
        gateways: []
      });

      const engine = new HarnessEngine({
        driver,
        allowLocalCustomProviders: false,
        modelFactoryOptions: {
          fetchImpl: async (input, init) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.endsWith("/mcp-oauth/resolve")) {
              resolveAuthTokens.push(
                String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "")
              );
              return new Response(
                JSON.stringify({
                  connected: true,
                  authorizationHeader: "Bearer gho_live_secret_token_379",
                  expiresAt: null
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
            if (url.endsWith("/mcp-oauth/report-expired")) {
              const parsed =
                typeof init?.body === "string"
                  ? (JSON.parse(init.body) as { mcpServerId?: string; reason?: string })
                  : {};
              reportedExpired.push(parsed);
              return new Response(JSON.stringify({ ok: true }), {
                status: 200,
                headers: { "Content-Type": "application/json" }
              });
            }
            return new Response("Not Found", { status: 404 });
          }
        },
        superagentCallbackClient: {
          emitFact: vi.fn(async () => {}),
          callTool: vi.fn(async () => ({ ok: true, result: {} }))
        }
      });

      const ownerCloudCtx: ManagedRuntimeContext = {
        managed: true,
        allowLocalCustomProviders: false,
        llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
        mcpOAuthGatewayBaseUrl: "http://127.0.0.1:17721/mcp-oauth",
        llmToken: "llm-owner-379",
        models: [
          {
            id: "mdl-org-mock-379",
            providerId: "prov-org-mock-379",
            providerName: "Org Mock",
            providerType: "mock",
            scope: "org",
            modelKey: "mock-echo-agent",
            label: "Org Mock Agent",
            enabled: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "off",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        defaultModelId: "mdl-org-mock-379",
        cloudOneClickEndpoints: { github: mockGithubUrl },
        cloudConnections: [buildCloudGitHubMcpServerConfig({ url: mockGithubUrl })],
        mcpCatalog: []
      };
      engine.setManagedContext(ownerCloudCtx);

      const settings = await engine.getSettings();
      expect(settings.mcpServers.map((s) => s.id)).toEqual(["github"]);

      // 清理持久化残留自定义项后执行云端一键连接连通性测试与 401 失效上报校验
      const cleanSaved = await driver.persistence.settings.get();
      if (cleanSaved) {
        await driver.persistence.settings.save({ ...cleanSaved, mcpServers: [] });
      }

      const testOk = await engine.testMcpServer({ id: "github" });
      expect(testOk.ok).toBe(true);
      expect(testOk.toolCount).toBe(1);
      expect(resolveAuthTokens).toContain("Bearer llm-owner-379");

      stubMode = "expired_401";
      const testExpired = await engine.testMcpServer({ id: "github" });
      expect(testExpired.ok).toBe(false);
      expect(testExpired.error).toBe("GitHub 授权已失效，请在设置中重新连接。");
      expect(testExpired.error).not.toContain("gho_live_secret_token_379");
      expect(reportedExpired.some((r) => r.mcpServerId === "github")).toBe(true);

      // Bot 沙箱中 Worker 请求级隔离：共享 Bot 传入空 cloudConnections + connections=[] 不得触发 GitHub resolve
      stubMode = "ok";
      resolveAuthTokens.length = 0;
      const host = engine.getSuperagentHost();
      const sharedCloudCtx: ManagedRuntimeContext = {
        ...ownerCloudCtx,
        llmToken: "llm-shared-user-379",
        cloudConnections: []
      };
      await Promise.all([
        host.launchWorker(
          {
            botId: "bot_379",
            ticketId: "tkt_owner_379",
            assignmentId: "asg_owner_379",
            sessionId: "sa-worker-tkt_owner_379",
            shortName: "owner-gh",
            title: "自有 GitHub Worker",
            messageId: "msg_owner_379",
            text: JSON.stringify({
              ticket_id: "tkt_owner_379",
              title: "自有 GitHub Worker",
              trigger: { trigger_id: "trg_o", text: "读取仓库" }
            }),
            modelId: "mdl-org-mock-379",
            connections: [
              {
                id: "github",
                name: "GitHub",
                transport: "streamable_http",
                url: mockGithubUrl,
                templateId: "cloud-one-click:github",
                enabled: true,
                oauth: { enabled: true, scopes: [] }
              }
            ],
            callback: {
              baseUrl: "http://127.0.0.1:1",
              token: "cb_tok",
              botId: "bot_379",
              botName: "GitHub 助手",
              botInstructions: "",
              botMemory: ""
            }
          },
          ownerCloudCtx
        ),
        host.launchWorker(
          {
            botId: "bot_379",
            ticketId: "tkt_shared_379",
            assignmentId: "asg_shared_379",
            sessionId: "sa-worker-tkt_shared_379",
            shortName: "shared-no-gh",
            title: "共享无 GitHub Worker",
            messageId: "msg_shared_379",
            text: JSON.stringify({
              ticket_id: "tkt_shared_379",
              title: "共享无 GitHub Worker",
              trigger: { trigger_id: "trg_s", text: "普通对话" }
            }),
            modelId: "mdl-org-mock-379",
            connections: [],
            callback: {
              baseUrl: "http://127.0.0.1:1",
              token: "cb_tok",
              botId: "bot_379",
              botName: "GitHub 助手",
              botInstructions: "",
              botMemory: ""
            }
          },
          sharedCloudCtx
        )
      ]);

      const deadline = Date.now() + 6_000;
      while (host.getActiveCount() > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(host.getActiveCount()).toBe(0);
      expect(resolveAuthTokens).toContain("Bearer llm-owner-379");
      expect(resolveAuthTokens).not.toContain("Bearer llm-shared-user-379");
      expect(seenStubAuth.every((h) => h === "Bearer gho_live_secret_token_379")).toBe(true);
    } finally {
      await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    }
  }, 30_000);

  it("distinguishes intermediate and final deliverables via explicit markers and deliver_file (#388)", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    const session = await engine.createSession({ title: "Deliverable Marker Test" });

    // 1. 同回合先写名为 /final-lookalike.md 的 intermediate 与 intermediate artifact，再修订同 deliverableId 的终稿与看板
    await engine.sendMessage({
      sessionId: session.id,
      content: "[demo-deliverables-388]"
    });
    await waitForStatus(engine, session.id, "idle");

    const detail = await engine.getSessionDetail(session.id);
    type FileProducedEnvelope = HarnessEventEnvelope & {
      event: Extract<HarnessEventEnvelope["event"], { type: "file.produced" }>;
    };
    const fileProducedEvents = detail.events.filter(
      (e): e is FileProducedEnvelope => e.event.type === "file.produced"
    );

    const intermediateEv = fileProducedEvents.find(
      (e) => e.event.file.path === "/final-lookalike.md"
    );
    expect(intermediateEv?.event.file.deliveryRole).toBe("intermediate");

    const v1ReportEv = fileProducedEvents.find((e) => e.event.file.path === "/tmp-v1.md");
    const v2ReportEv = fileProducedEvents.find((e) => e.event.file.path === "/q4-summary.md");
    expect(v1ReportEv?.event.file.deliveryRole).toBe("final");
    expect(v1ReportEv?.event.file.deliverableId).toBe("deliv_388_report");
    expect(v2ReportEv?.event.file.deliveryRole).toBe("final");
    expect(v2ReportEv?.event.file.deliverableId).toBe("deliv_388_report");

    // 过程草稿虽有 artifact.emitted 事件留痕，但 detail.artifacts 仅返回终稿且同 deliverableId 跨标题保持版本递增
    expect(detail.artifacts.some((a) => a.title === "过程草稿")).toBe(false);
    const boardArtifacts = detail.artifacts.filter(
      (a) => a.deliverableId === "deliv_388_board"
    );
    expect(boardArtifacts.map((a) => `${a.title}:v${a.version}`)).toEqual([
      "项目看板 v1:v1",
      "项目总览看板:v2"
    ]);

    // 2. 通过 deliver_file 将既有文件标记为 final 交付物
    const rawDeliver = await engine.sendMessage({
      sessionId: session.id,
      content:
        '[call-tool:deliver_file:{"file_path":"/final-lookalike.md","deliverable_id":"deliv_promoted","title":"转正交付报告"}]'
    });
    expect(rawDeliver.runId).toBeTruthy();
    await waitForStatus(engine, session.id, "idle");

    const afterPromote = await engine.getSessionDetail(session.id);
    const promotedEv = afterPromote.events.find(
      (e) =>
        e.event.type === "file.produced" &&
        e.event.file.deliverableId === "deliv_promoted"
    );
    expect(promotedEv?.event.type).toBe("file.produced");
    if (promotedEv?.event.type === "file.produced") {
      expect(promotedEv.event.file.deliveryRole).toBe("final");
      expect(promotedEv.event.file.name).toBe("转正交付报告");
      expect(promotedEv.event.file.path).toBe("/final-lookalike.md");
    }
  });

  it("并行运行会话期间创建或挂载其他工作目录会话不会终止、污染运行中会话的文件系统或清空读追踪状态", async () => {
    const baseDriver = createInMemoryDriver();
    const filesByRoot = new Map<string, Map<string, string>>([
      ["/workspace-a", new Map<string, string>([["/target.txt", "before\n"]])],
      ["/workspace-b", new Map<string, string>([["/target.txt", "other-b\n"]])]
    ]);

    const makeFsForRoot = (initialRoot: string): IFileSystemDriver => {
      let currentRoot = initialRoot;
      const getBucket = () => {
        let bucket = filesByRoot.get(currentRoot);
        if (!bucket) {
          bucket = new Map<string, string>();
          filesByRoot.set(currentRoot, bucket);
        }
        return bucket;
      };
      const fsDriver: IFileSystemDriver = {
        id: `mem-fs:${initialRoot}`,
        getRootPath: () => currentRoot,
        setRootPath: async (nextRoot) => {
          currentRoot = nextRoot;
        },
        withRootPath: (nextRoot) => makeFsForRoot(nextRoot),
        lsInfo: async () =>
          Array.from(getBucket().entries()).map(([p, v]) => ({
            path: p,
            name: p.split("/").pop() ?? p,
            isDir: false,
            size: v.length
          })),
        read: async (filePath) => {
          const v = getBucket().get(filePath);
          if (v === undefined) throw new Error(`File not found: ${filePath}`);
          return v;
        },
        readRaw: async (filePath) => {
          const v = getBucket().get(filePath);
          if (v === undefined) throw new Error(`File not found: ${filePath}`);
          const now = new Date().toISOString();
          return { content: v.split("\n"), createdAt: now, modifiedAt: now };
        },
        write: async (filePath, content) => {
          getBucket().set(filePath, content);
          return { path: filePath };
        },
        edit: async (filePath, oldStr, newStr) => {
          const cur = getBucket().get(filePath);
          if (cur === undefined) return { error: `File not found: ${filePath}` };
          if (!cur.includes(oldStr)) return { error: `String not found in ${filePath}` };
          getBucket().set(filePath, cur.replace(oldStr, newStr));
          return { path: filePath, occurrences: 1 };
        },
        globInfo: async () => [],
        grepRaw: async () => [],
        tree: async () => [],
        exists: async (filePath) => getBucket().has(filePath),
        delete: async (filePath) => {
          getBucket().delete(filePath);
          return { path: filePath };
        }
      };
      return fsDriver;
    };

    const driver: IHarnessDriver = {
      ...baseDriver,
      fs: makeFsForRoot("/workspace-a")
    };

    let releaseS1AfterRead!: () => void;
    const s1WaitForMountAndS2 = new Promise<void>((resolve) => {
      releaseS1AfterRead = resolve;
    });
    let notifyS1ReadCompleted!: () => void;
    const s1ReadCompleted = new Promise<void>((resolve) => {
      notifyS1ReadCompleted = resolve;
    });

    const sseResponse = (chunks: unknown[]) =>
      new Response(
        `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );

    let s1Step = 0;
    let s2Step = 0;
    const mockOpenAiFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role?: string; content?: unknown }>;
      };
      const allText = JSON.stringify(body.messages ?? []);
      const isTask1 = allText.includes("PARALLEL_TASK_1");

      if (isTask1) {
        s1Step += 1;
        if (s1Step === 1) {
          return sseResponse([
            {
              id: "c1",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_s1_read",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ file_path: "/target.txt" })
                        }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            },
            { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
          ]);
        }
        if (s1Step === 2) {
          // 通知测试：S1 已完成 read_file 并暂停在编辑前，等待并发 mountWorkspace + 创建并运行 S2
          notifyS1ReadCompleted();
          await s1WaitForMountAndS2;
          return sseResponse([
            {
              id: "c2",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_s1_edit",
                        type: "function",
                        function: {
                          name: "edit_file",
                          arguments: JSON.stringify({
                            file_path: "/target.txt",
                            old_string: "before",
                            new_string: "after-s1"
                          })
                        }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            },
            { id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
          ]);
        }
        return sseResponse([
          {
            id: "c3",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", content: "S1 completed cleanly" }, finish_reason: null }]
          },
          { id: "c3", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
        ]);
      }

      s2Step += 1;
      if (s2Step === 1) {
        return sseResponse([
          {
            id: "c4",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_s2_write",
                      type: "function",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({ file_path: "/s2.txt", content: "from-s2" })
                      }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          { id: "c4", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
        ]);
      }
      return sseResponse([
        {
          id: "c5",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: "S2 completed cleanly" }, finish_reason: null }]
        },
        { id: "c5", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
      ]);
    });

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl: mockOpenAiFetch as unknown as typeof fetch }
    });
    await engine.updateSettings({
      activeModelId: "m-parallel-openai",
      providers: [
        {
          id: "p-parallel-openai",
          name: "OpenAI Parallel",
          type: "openai",
          baseUrl: "http://127.0.0.1:19999/v1",
          apiKey: "sk-test-parallel",
          enabled: true
        }
      ],
      models: [
        {
          id: "m-parallel-openai",
          providerId: "p-parallel-openai",
          provider: "openai",
          model: "gpt-4o-mini",
          label: "Parallel Test Model",
          enabled: true,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0,
          fallbackModels: []
        }
      ]
    });

    const s1 = await engine.createSession({ title: "S1", workspaceRoot: "/workspace-a" });
    await engine.sendMessage({ sessionId: s1.id, content: "PARALLEL_TASK_1" });
    await s1ReadCompleted;

    // S1 运行中：模拟桌面端新建对话并挂载/切换至另一目录创建并运行 S2
    await engine.mountWorkspace(undefined, "/workspace-b");
    const s2 = await engine.createSession({ title: "S2", workspaceRoot: "/workspace-b" });
    await engine.sendMessage({ sessionId: s2.id, content: "PARALLEL_TASK_2" });

    // 放行 S1 的 edit_file，并等待 S1/S2 并行完成
    releaseS1AfterRead();
    const finalS1 = await waitForStatus(engine, s1.id, "idle", 8000);
    const finalS2 = await waitForStatus(engine, s2.id, "idle", 8000);
    expect(finalS1.status).toBe("idle");
    expect(finalS2.status).toBe("idle");

    expect(filesByRoot.get("/workspace-a")?.get("/target.txt")).toBe("after-s1\n");
    expect(filesByRoot.get("/workspace-a")?.has("/s2.txt")).toBe(false);
    expect(filesByRoot.get("/workspace-b")?.get("/target.txt")).toBe("other-b\n");
    expect(filesByRoot.get("/workspace-b")?.get("/s2.txt")).toBe("from-s2");
  });
});
