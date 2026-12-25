import { describe, expect, it, vi } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import type {
  EditFileResult,
  EnvironmentInfo,
  EnvironmentPreset,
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
  MemoryFileSummary,
  RoutineDefinition,
  SessionGroup,
  SessionStatus,
  SessionSummary,
  SkillSummary,
  StoreEntryRecord,
  WriteFileResult
} from "@tracking-harness/protocol";
import {
  createResilientGatewayFetch,
  DeterministicMockChatModel,
  HarnessEngine,
  runWithGatewayRetry
} from "../index.js";

function createMinimalInMemoryDriver(): IHarnessDriver {
  let rootPath = "/workspace";
  const fs: IFileSystemDriver = {
    id: "mem-fs",
    getRootPath: () => rootPath,
    setRootPath: async (p) => {
      rootPath = p;
    },
    lsInfo: async () => [],
    read: async () => "",
    readRaw: async () => {
      const now = new Date().toISOString();
      return { content: [], createdAt: now, modifiedAt: now };
    },
    write: async (filePath): Promise<WriteFileResult> => ({ path: filePath }),
    edit: async (filePath): Promise<EditFileResult> => ({ path: filePath, occurrences: 0 }),
    globInfo: async () => [],
    grepRaw: async () => [],
    exists: async () => false,
    delete: async (filePath): Promise<WriteFileResult> => ({ path: filePath }),
    tree: async () => []
  };

  const shell: IShellDriver = {
    id: "mem-shell",
    execute: async (command) => ({ output: `executed:${command}`, exitCode: 0, truncated: false })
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
    list: async () => Array.from(kvMap.values())
  };

  const sessionMap = new Map<string, SessionSummary>();
  const eventMap = new Map<string, HarnessEventEnvelope[]>();
  const eventMaxSeqMap = new Map<string, number>();
  const listeners = new Map<string, Set<(e: HarnessEventEnvelope) => void>>();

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
    delete: async (id) => groupMap.delete(id)
  };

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
      eventMap.set(sessionId, kept);
      const prevMax = Math.max(
        eventMaxSeqMap.get(sessionId) ?? 0,
        list.length > 0 ? list[list.length - 1]!.seq : 0
      );
      eventMaxSeqMap.set(sessionId, prevMax);
      return { deletedCount: list.length - kept.length, nextSeqBase: prevMax };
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
      presets.push(p);
      return p;
    },
    deletePreset: async () => false
  };

  const env: IEnvMetadataDriver = {
    getEnvironmentInfo: async (activeRoot): Promise<EnvironmentInfo> => ({
      hostLabel: "In-Memory Test Host",
      mode: "local",
      platform: "test",
      workspaceRoots: [activeRoot],
      activeRoot,
      gitBranch: "main",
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
      close: async () => {}
    },
    env,
    close: async () => {}
  };
}

describe("resilient gateway fetch & engine activity tracking", () => {
  it("retries transient 502/503/504 and network errors with backoff and respects Retry-After", async () => {
    const slept: number[] = [];
    let calls = 0;
    const baseFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        const err = new TypeError("fetch failed") as TypeError & { cause?: { code?: string } };
        err.cause = { code: "ECONNREFUSED" };
        throw err;
      }
      if (calls === 2) {
        return new Response("Bad Gateway", { status: 502 });
      }
      if (calls === 3) {
        return new Response("Service Unavailable", {
          status: 503,
          headers: { "Retry-After": "1" }
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const resilient = createResilientGatewayFetch(baseFetch, {
      maxRetries: 5,
      initialDelayMs: 100,
      maxDelayMs: 2000,
      maxTotalWaitMs: 10_000,
      jitterRatio: 0,
      sleepImpl: async (ms) => {
        slept.push(ms);
      }
    });

    const res = await resilient("http://control-plane:17721/llm/openai/m1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-4o", messages: [] })
    });

    expect(res.status).toBe(200);
    expect(calls).toBe(4);
    expect(slept).toEqual([100, 200, 1000]);
  });

  it("never retries 401/402/429 business responses and respects AbortSignal", async () => {
    for (const status of [400, 401, 402, 429, 500]) {
      const baseFetch = vi.fn(async () => new Response("err", { status })) as unknown as typeof fetch;
      const resilient = createResilientGatewayFetch(baseFetch, {
        sleepImpl: async () => {}
      });
      const res = await resilient("http://control-plane:17721/llm/openai/m1/chat/completions");
      expect(res.status).toBe(status);
      expect(baseFetch).toHaveBeenCalledTimes(1);
    }

    const controller = new AbortController();
    const failingFetch = vi.fn(async () => {
      controller.abort();
      return new Response("unavailable", { status: 503 });
    }) as unknown as typeof fetch;

    const resilient = createResilientGatewayFetch(failingFetch, {
      initialDelayMs: 500
    });
    await expect(
      resilient("http://control-plane:17721/llm/openai/m1/chat/completions", {
        signal: controller.signal
      })
    ).rejects.toThrow(/aborted/i);
    expect(failingFetch).toHaveBeenCalledTimes(1);
  });

  it("runWithGatewayRetry retries transient HTTP/network errors but not business errors", async () => {
    let attempts = 0;
    const result = await runWithGatewayRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error("503 Service Unavailable") as Error & { status?: number };
          err.status = 503;
          throw err;
        }
        return "recovered";
      },
      { sleepImpl: async () => {}, jitterRatio: 0 }
    );
    expect(result).toBe("recovered");
    expect(attempts).toBe(3);

    let authAttempts = 0;
    await expect(
      runWithGatewayRetry(
        async () => {
          authAttempts += 1;
          const err = new Error("Unauthorized") as Error & { status?: number };
          err.status = 401;
          throw err;
        },
        { sleepImpl: async () => {} }
      )
    ).rejects.toThrow("Unauthorized");
    expect(authAttempts).toBe(1);
  });

  it("tracks active runs and resolves waitForIdle only after in-flight agent run finishes", async () => {
    const driver = createMinimalInMemoryDriver();
    let enteredModel = false;
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    const baseMock = new DeterministicMockChatModel({ modelName: "slow-mock" });

    class ControlledSlowMockModel extends DeterministicMockChatModel {
      override bindTools() {
        return this;
      }

      override async *_streamResponseChunks(
        messages: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[0],
        options: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[1],
        runManager?: Parameters<DeterministicMockChatModel["_streamResponseChunks"]>[2]
      ) {
        enteredModel = true;
        await modelGate;
        yield* baseMock._streamResponseChunks(messages, options, runManager);
      }
    }

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: {
        mockModelFactory: () => new ControlledSlowMockModel({ modelName: "slow-mock" })
      }
    });

    try {
      await engine.updateSettings({
        providers: [{ id: "p1", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "m1",
            providerId: "p1",
            provider: "mock",
            model: "mock-1",
            label: "Mock 1",
            enabled: true,
            reasoningEffort: "off",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            temperature: 0,
            fallbackModels: []
          }
        ],
        activeModelId: "m1"
      });

      const session = await engine.createSession({ title: "activity-test", modelId: "m1" });
      expect(engine.getActivitySnapshot().busy).toBe(false);

      await engine.sendMessage({ sessionId: session.id, content: "慢任务测试" });
      expect(engine.getActivitySnapshot().busy).toBe(true);
      expect(engine.getActivitySnapshot().busyReasons).toContain("agent_run");

      let idleResolved = false;
      const idlePromise = engine.waitForIdle(5_000).then((ok) => {
        idleResolved = ok;
        return ok;
      });

      for (let i = 0; i < 40 && !enteredModel; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(idleResolved).toBe(false);

      releaseModel();
      expect(await idlePromise).toBe(true);
      expect(engine.getActivitySnapshot().busy).toBe(false);
    } finally {
      await driver.close();
    }
  });
});
