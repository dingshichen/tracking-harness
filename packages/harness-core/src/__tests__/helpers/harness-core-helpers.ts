import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { MemorySaver } from "@langchain/langgraph";
import {
  type EditFileResult,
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
import { HarnessEngine } from "../../index.js";

export async function enableMockProviderAndModel(engine: HarnessEngine) {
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

export function createInMemoryDriver(): IHarnessDriver & { files: Map<string, string> } {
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
      const nextProjectId =
        patch.projectId === null ? undefined : (patch.projectId ?? prev.projectId);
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
        projectId: nextProjectId,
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

export async function waitForStatus(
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

export async function startLocalStreamableMcpStub(requiredAuthHeader?: string) {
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
