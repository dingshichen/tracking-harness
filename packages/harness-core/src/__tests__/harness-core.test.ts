import { describe, expect, it } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import type {
  EditFileResult,
  EnvironmentInfo,
  EnvironmentPreset,
  FileEntryInfo,
  GrepMatch,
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
  MemoryFileSummary,
  RoutineDefinition,
  SessionGroup,
  SessionStatus,
  SessionSummary,
  SkillSummary,
  StoreEntryRecord,
  WorkspaceTreeNode,
  WriteFileResult
} from "@tracking-harness/protocol";
import { buildContextSnapshot, HarnessEngine } from "../index.js";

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
      const next = { ...prev, ...patch, groupId: nextGroupId };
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
  const listeners = new Map<string, Set<(e: HarnessEventEnvelope) => void>>();
  const events: IEventLogStore = {
    append: async (sessionId, runId, event) => {
      const list = eventMap.get(sessionId) ?? [];
      const env: HarnessEventEnvelope = {
        seq: list.length + 1,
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
    ).rejects.toThrow(/No enabled model configured/);

    // 获取兼容 OpenAI 的模型
    const openaiFetched = await engine.fetchProviderModels({
      type: "openai",
      baseUrl: "https://relay.example.com/v1/",
      apiKey: "sk-openai-test"
    });
    expect(openaiFetched.models.map((m) => m.model)).toEqual(["gpt-4o", "gpt-4o-mini"]);
    expect(fetchCalls[0]?.url).toBe("https://relay.example.com/v1/models");

    // 获取 Anthropic 模型
    const anthropicFetched = await engine.fetchProviderModels({
      type: "anthropic",
      apiKey: "sk-ant-test"
    });
    expect(anthropicFetched.models).toEqual([
      {
        model: "claude-sonnet-4-5",
        label: "Claude Sonnet 4.5",
        contextWindowTokens: undefined,
        maxOutputTokens: undefined,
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
    ).rejects.toThrow(/No enabled model configured/);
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
      { path: "/memories/AGENTS.md", title: "Project AGENTS.md", tokensEstimate: 120 }
    ];
    driver.env.listSkills = async () => [
      {
        id: "qa-skill",
        name: "qa-skill",
        description: "QA skill",
        path: "/skills/qa-skill/SKILL.md",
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
    expect(session.title).toBe("New conversation");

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

  it("enforces ManagedRuntimeContext policy, strips local provider mutations, and routes models via gateway", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });

    engine.setManagedContext({
      managed: true,
      llmGatewayBaseUrl: "http://127.0.0.1:14400/llm",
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

    // 托管模式下禁止通过 settings.update 覆盖 providers 或 models，且禁止切换到未授权模式
    await expect(
      engine.updateSettings({ permissionMode: "auto" })
    ).rejects.toThrow(/disabled by organization policy/);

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
});
