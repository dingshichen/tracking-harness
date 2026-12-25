import { describe, expect, it } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import {
  resolveToolPermissionDecision,
  type EditFileResult,
  type EnvironmentInfo,
  type EnvironmentPreset,
  type FileEntryInfo,
  type GrepMatch,
  type HarnessEventEnvelope,
  type HarnessSettings,
  type IBrowserDriver,
  type IEnvMetadataDriver,
  type IEventLogStore,
  type IFileSystemDriver,
  type IHarnessDriver,
  type IKeyValueStore,
  type IRoutineRepository,
  type ISessionGroupRepository,
  type ISessionRepository,
  type ISettingsRepository,
  type IShellDriver,
  type ManagedRuntimeContext,
  type MemoryFileSummary,
  type RoutineDefinition,
  type SessionGroup,
  type SessionStatus,
  type SessionSummary,
  type SkillSummary,
  type StoreEntryRecord,
  type WorkspaceTreeNode,
  type WriteFileResult
} from "@tracking-harness/protocol";
import {
  createWebToolsMiddleware,
  DeterministicMockChatModel,
  HarnessEngine
} from "../index.js";

function createTestDriver(): IHarnessDriver {
  let rootPath = "/workspace";
  const sessions = new Map<string, SessionSummary>();
  const groups = new Map<string, SessionGroup>();
  const eventsBySession = new Map<string, HarnessEventEnvelope[]>();
  const kv = new Map<string, StoreEntryRecord>();
  let savedSettings: HarnessSettings | null = null;

  const fs: IFileSystemDriver = {
    id: "mem-fs",
    getRootPath: () => rootPath,
    setRootPath: async (p) => {
      rootPath = p;
    },
    lsInfo: async () => [] as FileEntryInfo[],
    read: async () => "",
    readRaw: async () => {
      const now = new Date().toISOString();
      return { content: [], createdAt: now, modifiedAt: now };
    },
    write: async (filePath): Promise<WriteFileResult> => ({ path: filePath }),
    edit: async (filePath): Promise<EditFileResult> => ({ path: filePath, occurrences: 0 }),
    delete: async (filePath): Promise<WriteFileResult> => ({ path: filePath }),
    globInfo: async () => [] as FileEntryInfo[],
    grepRaw: async () => [] as GrepMatch[],
    exists: async () => false,
    tree: async () => [] as WorkspaceTreeNode[]
  };
  const shell: IShellDriver = {
    id: "mem-shell",
    execute: async () => ({ output: "", exitCode: 0, truncated: false })
  };
  const browser: IBrowserDriver = {
    isGuiCapable: false,
    getVncEndpoint: () => undefined,
    navigate: async (url) => ({ url, title: "" }),
    click: async () => ({ url: "https://example.com" }),
    type: async () => ({ url: "https://example.com" }),
    screenshot: async () => ({ base64: "", url: "https://example.com" }),
    snapshot: async () => ({
      url: "",
      title: "",
      content: "",
      blocker: { blocked: false, url: "" }
    }),
    detectBlocker: async () => ({ blocked: false, url: "" }),
    close: async () => {}
  };
  const env: IEnvMetadataDriver = {
    getEnvironmentInfo: async (): Promise<EnvironmentInfo> => ({
      hostLabel: "Test",
      mode: "local",
      platform: "linux",
      workspaceRoots: [rootPath],
      activeRoot: rootPath,
      vncAvailable: false
    }),
    listSkills: async (): Promise<SkillSummary[]> => [],
    listMemoryFiles: async (): Promise<MemoryFileSummary[]> => []
  };

  const sessionsRepo: ISessionRepository = {
    create: async (s) => {
      sessions.set(s.id, s);
      return s;
    },
    get: async (id) => sessions.get(id) ?? null,
    list: async () => Array.from(sessions.values()),
    update: async (id, patch) => {
      const prev = sessions.get(id)!;
      const next = {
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
    setStatus: async (id, status: SessionStatus) => {
      const cur = sessions.get(id)!;
      const next = { ...cur, status };
      sessions.set(id, next);
      return next;
    },
    delete: async (id) => sessions.delete(id)
  };
  const sessionGroupsRepo: ISessionGroupRepository = {
    list: async () => Array.from(groups.values()),
    get: async (id) => groups.get(id) ?? null,
    create: async (g) => {
      groups.set(g.id, g);
      return g;
    },
    rename: async (id, name) => {
      const cur = groups.get(id)!;
      const next = { ...cur, name };
      groups.set(id, next);
      return next;
    },
    update: async (id, patch) => {
      const cur = groups.get(id)!;
      const next = { ...cur, ...patch, updatedAt: patch.updatedAt ?? new Date().toISOString() };
      groups.set(id, next);
      return next;
    },
    delete: async (id) => groups.delete(id)
  };
  const eventsStore: IEventLogStore = {
    append: async (sessionId, runId, event) => {
      const list = eventsBySession.get(sessionId) ?? [];
      const envItem: HarnessEventEnvelope = {
        seq: list.length + 1,
        sessionId,
        runId,
        timestamp: new Date().toISOString(),
        event
      };
      list.push(envItem);
      eventsBySession.set(sessionId, list);
      return envItem;
    },
    readAfter: async (sessionId, afterSeq = 0) =>
      (eventsBySession.get(sessionId) ?? []).filter((e) => e.seq > afterSeq),
    subscribe: () => () => {}
  };
  const settingsRepo: ISettingsRepository = {
    get: async () => savedSettings,
    save: async (s) => {
      savedSettings = s;
      return s;
    },
    listPresets: async () => [] as EnvironmentPreset[],
    savePreset: async (p) => p,
    deletePreset: async () => true
  };
  const routinesRepo: IRoutineRepository = {
    list: async () => [] as RoutineDefinition[],
    get: async () => null,
    upsert: async (r) => r,
    delete: async () => true
  };
  const kvStore: IKeyValueStore = {
    get: async (ns, key) => kv.get(`${ns.join("/")}:${key}`) ?? null,
    put: async (ns, key, val) => {
      const now = new Date().toISOString();
      kv.set(`${ns.join("/")}:${key}`, {
        namespace: ns,
        key,
        value: val,
        createdAt: now,
        updatedAt: now
      });
    },
    delete: async (ns, key) => {
      kv.delete(`${ns.join("/")}:${key}`);
    },
    list: async () => []
  };

  return {
    mode: "local",
    fs,
    shell,
    browser,
    env,
    persistence: {
      sessions: sessionsRepo,
      sessionGroups: sessionGroupsRepo,
      events: eventsStore,
      settings: settingsRepo,
      routines: routinesRepo,
      kvStore,
      checkpointer: new MemorySaver(),
      close: async () => {}
    },
    close: async () => {}
  };
}

describe("harness-core web tools middleware & engine integration", () => {
  it("mounts web_search and web_fetch only when enabled and proxies calls with bearer token", async () => {
    const disabledMw = createWebToolsMiddleware({
      webTools: {
        enabled: false,
        searchEnabled: true,
        fetchEnabled: true,
        gatewayBaseUrl: "http://127.0.0.1:17721/web-tools",
        defaultSearchCount: 10,
        maxFetchContentChars: 40000
      },
      llmToken: "tok_123",
      sessionId: "sess_1",
      callSource: "interactive"
    });
    expect(disabledMw.tools).toHaveLength(0);

    const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : String(input);
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, auth: headers.get("authorization"), body });
      if (url.endsWith("/search")) {
        return new Response(
          JSON.stringify({
            providerId: "wtp_1",
            providerType: "deepseek",
            providerName: "DeepSeek",
            query: body.query,
            results: [{ title: "Result 1", url: "https://example.com", snippet: "Snippet 1" }],
            latencyMs: 32
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ code: "PAGE_NOT_FOUND", error: "目标网页无法抓取" }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      );
    };

    const enabledMw = createWebToolsMiddleware({
      webTools: {
        enabled: true,
        searchEnabled: true,
        fetchEnabled: true,
        gatewayBaseUrl: "http://127.0.0.1:17721/web-tools",
        defaultSearchCount: 10,
        maxFetchContentChars: 40000
      },
      llmToken: "tok_abc",
      sessionId: "sess_1",
      callSource: "interactive",
      fetchImpl: mockFetch
    });

    const mwTools = enabledMw.tools ?? [];
    expect(mwTools.map((t) => t.name)).toEqual(["web_search", "web_fetch"]);
    const searchTool = mwTools.find((t) => t.name === "web_search")!;
    const fetchTool = mwTools.find((t) => t.name === "web_fetch")!;

    const searchOut = JSON.parse(
      String(await searchTool.invoke({ query: "DeepSeek Search", count: 5 }))
    ) as { results: Array<{ title: string }> };
    expect(searchOut.results[0]?.title).toBe("Result 1");
    expect(calls[0]?.url).toBe("http://127.0.0.1:17721/web-tools/search");
    expect(calls[0]?.auth).toBe("Bearer tok_abc");

    const fetchOut = JSON.parse(
      String(await fetchTool.invoke({ url: "https://example.com/404" }))
    ) as { ok: boolean; code: string; error: string };
    expect(fetchOut.ok).toBe(false);
    expect(fetchOut.code).toBe("PAGE_NOT_FOUND");
  });

  it("allows web_search/web_fetch in ask mode by default and respects org deniedTools & user rules", () => {
    expect(resolveToolPermissionDecision("web_search", "manual").decision).toBe("allow");
    expect(resolveToolPermissionDecision("web_fetch", "manual").decision).toBe("allow");
    expect(
      resolveToolPermissionDecision("web_fetch", "auto", null, ["web_*"]).decision
    ).toBe("deny");
    expect(
      resolveToolPermissionDecision("web_search", "auto", { ask: ["web_search"], allow: [], deny: [] })
        .decision
    ).toBe("ask");
  });

  it("executes web_search end-to-end inside HarnessEngine with managedContext and records category 'web'", async () => {
    const driver = createTestDriver();
    const seenToolRequests: Array<{ name: string; args: unknown }> = [];
    const gatewayFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : String(input);
      seenToolRequests.push({
        name: url.endsWith("/search") ? "web_search" : "web_fetch",
        args: JSON.parse(String(init?.body ?? "{}"))
      });
      return new Response(
        JSON.stringify({
          providerId: "wtp_1",
          providerType: "deepseek",
          providerName: "DeepSeek",
          query: "Tracking Harness",
          results: [{ title: "TH Docs", url: "https://example.com/th", snippet: "ok" }],
          latencyMs: 15
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    class SingleTurnWebSearchMockModel extends DeterministicMockChatModel {
      private makeDelegate(messages: Parameters<DeterministicMockChatModel["_generate"]>[0]) {
        const hasToolResult = messages.some((m) => m.getType?.() === "tool");
        return new DeterministicMockChatModel({
          modelName: this.modelName,
          scriptedResponses: hasToolResult
            ? [{ content: "已完成联网检索并整理结果。" }]
            : [
                {
                  content: "",
                  toolCalls: [
                    {
                      id: "tc_ws_1",
                      name: "web_search",
                      args: { query: "Tracking Harness" }
                    }
                  ]
                }
              ]
        });
      }

      override bindTools(...args: Parameters<DeterministicMockChatModel["bindTools"]>) {
        const baseBound = super.bindTools(...args);
        const clone = new SingleTurnWebSearchMockModel({ modelName: this.modelName });
        Object.assign(clone, baseBound);
        return clone;
      }

      override async _generate(
        messages: Parameters<DeterministicMockChatModel["_generate"]>[0],
        options: Parameters<DeterministicMockChatModel["_generate"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_generate"]>[2]
      ) {
        return this.makeDelegate(messages)._generate(messages, options, runManager);
      }

      override async *_streamResponseChunks(
        messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0],
        options: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[2]
      ) {
        yield* this.makeDelegate(messages)._streamResponseChunks(messages, options, runManager);
      }
    }

    const engine = new HarnessEngine({
      driver,
      webToolsFetchImpl: gatewayFetch,
      modelFactoryOptions: {
        mockModelFactory: (cfg) => new SingleTurnWebSearchMockModel({ modelName: cfg.model })
      }
    });

    const ctx: ManagedRuntimeContext = {
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: "http://127.0.0.1:17721/llm",
      llmToken: "tok_engine",
      models: [
        {
          id: "m_mock",
          providerId: "p_mock",
          providerName: "Mock",
          providerType: "mock",
          scope: "org",
          modelKey: "mock-echo",
          label: "Mock Model",
          enabled: true,
          reasoningEffort: "off",
          contextWindowTokens: 128000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModelIds: []
        }
      ],
      defaultModelId: "m_mock",
      webTools: {
        enabled: true,
        searchEnabled: true,
        fetchEnabled: true,
        gatewayBaseUrl: "http://127.0.0.1:17721/web-tools",
        searchProviderType: "deepseek",
        searchProviderName: "DeepSeek",
        fetchProviderType: "deepseek",
        fetchProviderName: "DeepSeek",
        defaultSearchCount: 10,
        maxFetchContentChars: 40000
      }
    };
    engine.setManagedContext(ctx);

    const session = await engine.createSession({ title: "Web Search Run" });
    await engine.sendMessage({ sessionId: session.id, content: "帮我搜索 Tracking Harness" });

    // 等待异步执行结束进入 idle
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const snap = await engine.getSessionDetail(session.id);
      if (snap.session.status === "idle" || snap.session.status === "error") break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const detail = await engine.getSessionDetail(session.id);
    expect(detail.session.status).toBe("idle");
    const started = detail.events.find(
      (e) => e.event.type === "tool.started" && e.event.toolName === "web_search"
    );
    expect(started?.event.type).toBe("tool.started");
    if (started?.event.type === "tool.started") {
      expect(started.event.category).toBe("web");
    }
    expect(seenToolRequests.length).toBe(1);
    expect(seenToolRequests[0]?.name).toBe("web_search");
  });
});
