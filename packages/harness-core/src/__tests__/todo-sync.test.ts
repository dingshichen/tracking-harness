import { describe, expect, it } from "vitest";
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";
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
import {
  HarnessEngine,
  analyzeTodoDriftSinceLastUpdate,
  extractTodosFromUpdateValue,
  extractTodosFromWriteTodosToolCompletion,
  normalizeRawTodos,
  reconcileTodosOnRunCompletion
} from "../index.js";

/**
 * 实时执行计划（Todo List）同步、防漂移提醒、限流豁免与回合结束对账回归测试。
 * @author ding.shichen
 */

function createInMemoryDriver(): IHarnessDriver & { files: Map<string, string> } {
  const files = new Map<string, string>([
    ["/README.md", "# Demo Repo\nLine 2\n"],
    ["/src/memory.ts", "export const MEMORY_VERSION = 1;\n"]
  ]);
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
      const next = replaceAll
        ? prev.split(oldString).join(newString)
        : prev.replace(oldString, newString);
      files.set(filePath, next);
      return { path: filePath, occurrences: 1 };
    },
    globInfo: async () => [],
    grepRaw: async (pattern): Promise<GrepMatch[]> => {
      const matches: GrepMatch[] = [];
      for (const [p, body] of files.entries()) {
        body.split("\n").forEach((line, idx) => {
          if (line.includes(pattern)) matches.push({ path: p, line: idx + 1, text: line });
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
    isGuiCapable: false,
    getVncEndpoint: () => undefined,
    navigate: async (url) => ({ url, title: "Demo", blocker: { blocked: false, url } }),
    click: async () => ({ url: "https://example.com" }),
    type: async () => ({ url: "https://example.com" }),
    screenshot: async () => ({ base64: "AAAA", url: "https://example.com" }),
    snapshot: async () => ({
      url: "https://example.com",
      title: "Demo",
      content: "Demo",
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
    list: async (prefix) => {
      const p = prefix.join("/");
      return Array.from(kvMap.values()).filter((e) => e.namespace.join("/").startsWith(p));
    }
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
    deletePreset: async () => true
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

class ScriptedChatModel extends BaseChatModel {
  private step = 0;
  readonly observedSystemPrompts: string[] = [];
  readonly observedTailMessages: string[] = [];
  readonly observedToolMessages: ToolMessage[][] = [];

  constructor(
    private readonly steps: Array<(messages: BaseMessage[], stepIndex: number) => AIMessage>
  ) {
    super({});
  }

  _llmType(): string {
    return "scripted-todo-test";
  }

  bindTools(): this {
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const sysText = messages
      .filter((m) => m.getType?.() === "system")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    this.observedSystemPrompts.push(sysText);
    const tailMsg = messages[messages.length - 1];
    this.observedTailMessages.push(
      tailMsg
        ? typeof tailMsg.content === "string"
          ? tailMsg.content
          : JSON.stringify(tailMsg.content)
        : ""
    );
    this.observedToolMessages.push(
      messages.filter((m): m is ToolMessage => m.getType?.() === "tool")
    );

    const idx = this.step;
    this.step += 1;
    const handler = this.steps[idx];
    const aiMsg = handler
      ? handler(messages, idx)
      : new AIMessage({ content: "Final summary complete." });
    return {
      generations: [
        {
          text: typeof aiMsg.content === "string" ? aiMsg.content : "",
          message: aiMsg
        }
      ]
    };
  }
}

async function enableMockModel(engine: HarnessEngine): Promise<void> {
  await engine.updateSettings({
    activeModelId: "prov-mock::scripted-agent",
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
        id: "prov-mock::scripted-agent",
        providerId: "prov-mock",
        provider: "mock",
        model: "scripted-agent",
        label: "Scripted Agent",
        enabled: true,
        supportsVision: false,
        reasoningEffort: "medium",
        contextWindowTokens: 128_000,
        maxOutputTokens: 8_192,
        temperature: 0,
        fallbackModels: []
      }
    ]
  });
}

async function waitForStatus(
  engine: HarnessEngine,
  sessionId: string,
  targets: SessionStatus[],
  timeoutMs = 8000
): Promise<SessionSummary> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const detail = await engine.getSessionDetail(sessionId);
    if (targets.includes(detail.session.status)) {
      return detail.session;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  const latest = await engine.getSessionDetail(sessionId);
  throw new Error(`Timed out waiting for ${targets.join(",")}; got ${latest.session.status}`);
}

describe("todo-sync pure helpers", () => {
  it("normalizes raw todos including done/in-progress/canceled variants", () => {
    const items = normalizeRawTodos([
      { content: "Step 1", status: "done" },
      { content: "Step 2", status: "in-progress" },
      { content: "Step 3", status: "canceled" },
      { content: "Step 4", status: "unknown" },
      { content: "   ", status: "pending" }
    ]);
    expect(items).toEqual([
      { id: "todo_0", content: "Step 1", status: "completed" },
      { id: "todo_1", content: "Step 2", status: "in_progress" },
      { id: "todo_2", content: "Step 3", status: "cancelled" },
      { id: "todo_3", content: "Step 4", status: "pending" }
    ]);
  });

  it("extracts todos from direct object, Command-like update wrapper, and parallel array outputs", () => {
    expect(
      extractTodosFromUpdateValue({
        todos: [{ content: "A", status: "in_progress" }]
      })
    ).toEqual([{ id: "todo_0", content: "A", status: "in_progress" }]);

    expect(
      extractTodosFromUpdateValue({
        update: { todos: [{ content: "B", status: "completed" }] }
      })
    ).toEqual([{ id: "todo_0", content: "B", status: "completed" }]);

    expect(
      extractTodosFromUpdateValue([
        { messages: [] },
        { update: { todos: [{ content: "C", status: "completed" }] } }
      ])
    ).toEqual([{ id: "todo_0", content: "C", status: "completed" }]);
  });

  it("extracts todos from successful write_todos ToolMessage and ignores errors", () => {
    const okMsg = new ToolMessage({
      name: "write_todos",
      tool_call_id: "c1",
      content: 'Updated todo list to [{"content":"Inspect","status":"completed"}]'
    });
    expect(extractTodosFromWriteTodosToolCompletion(okMsg)).toEqual([
      { id: "todo_0", content: "Inspect", status: "completed" }
    ]);

    const errMsg = new ToolMessage({
      name: "write_todos",
      tool_call_id: "c2",
      status: "error",
      content: "Error: parallel calls"
    });
    expect(extractTodosFromWriteTodosToolCompletion(errMsg)).toBeNull();
  });

  it("reconciles incomplete todos to completed while preserving cancelled items", () => {
    expect(
      reconcileTodosOnRunCompletion([
        { id: "todo_0", content: "One", status: "completed" },
        { id: "todo_1", content: "Two", status: "in_progress" },
        { id: "todo_2", content: "Three", status: "pending" },
        { id: "todo_3", content: "Four", status: "cancelled" }
      ])
    ).toEqual([
      { id: "todo_0", content: "One", status: "completed" },
      { id: "todo_1", content: "Two", status: "completed" },
      { id: "todo_2", content: "Three", status: "completed" },
      { id: "todo_3", content: "Four", status: "cancelled" }
    ]);

    expect(
      reconcileTodosOnRunCompletion([
        { id: "todo_0", content: "Done", status: "completed" }
      ])
    ).toBeNull();
  });

  it("measures tool steps since the last successful write_todos in current turn", () => {
    const messages: BaseMessage[] = [
      new HumanMessage("review memory"),
      new AIMessage({
        content: "",
        tool_calls: [
          { id: "t1", name: "write_todos", args: {} },
          { id: "t2", name: "ls", args: { path: "/" } }
        ]
      }),
      new ToolMessage({ name: "write_todos", tool_call_id: "t1", content: "Updated todo list to []" }),
      new ToolMessage({ name: "ls", tool_call_id: "t2", content: "ok" }),
      new AIMessage({
        content: "",
        tool_calls: [{ id: "t3", name: "read_file", args: { file_path: "/README.md" } }]
      }),
      new ToolMessage({ name: "read_file", tool_call_id: "t3", content: "ok" }),
      new AIMessage({
        content: "",
        tool_calls: [{ id: "t4", name: "read_file", args: { file_path: "/src/memory.ts" } }]
      }),
      new ToolMessage({ name: "read_file", tool_call_id: "t4", content: "ok" })
    ];

    expect(analyzeTodoDriftSinceLastUpdate(messages)).toEqual({
      stepsSinceLastUpdate: 2,
      toolCallsSinceLastUpdate: 2,
      hitToolCallLimit: false
    });
  });
});

describe("HarnessEngine live todo sync & completion reconciliation", () => {
  it("injects drift sync reminder after multiple tool steps and reconciles stale todos on normal completion", async () => {
    const driver = createInMemoryDriver();
    const model = new ScriptedChatModel([
      // 第 1 步：创建 3 项 todo（仅第 1 项 in_progress），同时调用 ls
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "c_todo_1",
              name: "write_todos",
              args: {
                todos: [
                  { content: "定位长期记忆入口", status: "in_progress" },
                  { content: "追踪上下文注入路径", status: "pending" },
                  { content: "总结实现机制与边界", status: "pending" }
                ]
              }
            },
            { id: "c_ls_1", name: "ls", args: { path: "/" } }
          ]
        }),
      // 第 2 步：未更新 todo，直接读文件
      () =>
        new AIMessage({
          content: "",
          tool_calls: [{ id: "c_read_1", name: "read_file", args: { file_path: "/README.md" } }]
        }),
      // 第 3 步：仍未更新 todo，继续读文件
      () =>
        new AIMessage({
          content: "",
          tool_calls: [{ id: "c_read_2", name: "read_file", args: { file_path: "/src/memory.ts" } }]
        }),
      // 第 4 步：模拟模型仍忘记调用 write_todos，直接输出最终完整总结
      () => new AIMessage({ content: "已完成长期记忆实现审查：由工作区记忆文件与状态通道协同驱动。" })
    ]);

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => model }
    });
    await enableMockModel(engine);
    const session = await engine.createSession();

    await engine.sendMessage({ sessionId: session.id, content: "审查长期记忆实现" });
    await waitForStatus(engine, session.id, ["idle"]);

    // 验证第 4 步（已连续 2 轮工具步骤未更新 todo）通过尾消息注入瞬态同步提醒，同时 systemMessage 保持完全稳定以命中前缀缓存
    expect(model.observedSystemPrompts).toHaveLength(4);
    expect(model.observedSystemPrompts[1]).toBe(model.observedSystemPrompts[0]);
    expect(model.observedSystemPrompts[2]).toBe(model.observedSystemPrompts[0]);
    expect(model.observedSystemPrompts[3]).toBe(model.observedSystemPrompts[0]);
    expect(model.observedTailMessages[1]).not.toContain("[Live Execution Plan Sync Reminder]");
    expect(model.observedTailMessages[3]).toContain("[Live Execution Plan Sync Reminder]");
    expect(model.observedTailMessages[3]).toContain("1. [in_progress] 定位长期记忆入口");
    expect(model.observedTailMessages[3]).toContain("2. [pending] 追踪上下文注入路径");

    // 验证任务正常完成后，遗留未更新的 todo 被自动收敛为全部 completed，且事件流无卡死状态
    const detail = await engine.getSessionDetail(session.id);
    expect(detail.todos).toEqual([
      { id: "todo_0", content: "定位长期记忆入口", status: "completed" },
      { id: "todo_1", content: "追踪上下文注入路径", status: "completed" },
      { id: "todo_2", content: "总结实现机制与边界", status: "completed" }
    ]);

    const todoEvents = detail.events.filter((e) => e.event.type === "todo.updated");
    expect(todoEvents).toHaveLength(2);
    if (todoEvents[0]?.event.type === "todo.updated" && todoEvents[1]?.event.type === "todo.updated") {
      expect(todoEvents[0].event.items.map((t) => t.status)).toEqual([
        "in_progress",
        "pending",
        "pending"
      ]);
      expect(todoEvents[1].event.items.map((t) => t.status)).toEqual([
        "completed",
        "completed",
        "completed"
      ]);
    }
  });

  it("exempts write_todos from action tool call limits so the agent can still reconcile todos after hitting runLimit", async () => {
    const driver = createInMemoryDriver();
    const model = new ScriptedChatModel([
      // 第 1 步：write_todos（不计入业务限额）+ ls（业务 1/2）
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "c_todo_init",
              name: "write_todos",
              args: {
                todos: [
                  { content: "读取项目说明", status: "in_progress" },
                  { content: "汇总结论", status: "pending" }
                ]
              }
            },
            { id: "c_act_1", name: "ls", args: { path: "/" } }
          ]
        }),
      // 第 2 步：read_file（业务 2/2）+ ls（业务 3/2 -> 被 runLimit 拦截！）
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            { id: "c_act_2", name: "read_file", args: { file_path: "/README.md" } },
            { id: "c_act_3", name: "ls", args: { path: "/" } }
          ]
        }),
      // 第 3 步：尽管业务工具已触达 runLimit=2，模型仍可成功调用 write_todos 更新全部完成
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "c_todo_done",
              name: "write_todos",
              args: {
                todos: [
                  { content: "读取项目说明", status: "completed" },
                  { content: "汇总结论", status: "completed" }
                ]
              }
            }
          ]
        }),
      // 第 4 步：输出最终总结
      () => new AIMessage({ content: "已根据读取结果完成汇总。" })
    ]);

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => model },
      toolCallLimit: { threadLimit: 20, runLimit: 2, exemptRunLimit: 10 }
    });
    await enableMockModel(engine);
    const session = await engine.createSession();

    await engine.sendMessage({ sessionId: session.id, content: "读取说明并汇总" });
    await waitForStatus(engine, session.id, ["idle"]);

    const detail = await engine.getSessionDetail(session.id);

    // 验证第 3 次业务工具调用确实触发了限流并提示仍可调用 write_todos
    const blockedLs = detail.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolCallId === "c_act_3"
    );
    expect(blockedLs?.event.type).toBe("tool.completed");
    if (blockedLs?.event.type === "tool.completed") {
      expect(blockedLs.event.isError).toBe(true);
      expect(blockedLs.event.result).toContain("write_todos");
    }

    // 验证第 3 步通过尾消息注入触达限额后的同步提醒且不污染 systemMessage，且 write_todos 成功执行未被拦截
    expect(model.observedSystemPrompts[2]).toBe(model.observedSystemPrompts[0]);
    expect(model.observedTailMessages[2]).toContain("[Live Execution Plan Sync Reminder]");
    expect(model.observedTailMessages[2]).toContain("exempt from the action tool limit");

    const finalTodoCall = detail.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolCallId === "c_todo_done"
    );
    expect(finalTodoCall?.event.type).toBe("tool.completed");
    if (finalTodoCall?.event.type === "tool.completed") {
      expect(finalTodoCall.event.isError).toBe(false);
    }

    expect(detail.todos).toEqual([
      { id: "todo_0", content: "读取项目说明", status: "completed" },
      { id: "todo_1", content: "汇总结论", status: "completed" }
    ]);
  });

  it("emits deduplicated incremental todo.updated events across multi-step updates", async () => {
    const driver = createInMemoryDriver();
    const model = new ScriptedChatModel([
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "c1",
              name: "write_todos",
              args: {
                todos: [
                  { content: "阶段一", status: "in_progress" },
                  { content: "阶段二", status: "pending" }
                ]
              }
            },
            { id: "c2", name: "ls", args: { path: "/" } }
          ]
        }),
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "c3",
              name: "write_todos",
              args: {
                todos: [
                  { content: "阶段一", status: "completed" },
                  { content: "阶段二", status: "in_progress" }
                ]
              }
            },
            { id: "c4", name: "read_file", args: { file_path: "/README.md" } }
          ]
        }),
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "c5",
              name: "write_todos",
              args: {
                todos: [
                  { content: "阶段一", status: "completed" },
                  { content: "阶段二", status: "completed" }
                ]
              }
            }
          ]
        }),
      () => new AIMessage({ content: "两阶段任务全部完成。" })
    ]);

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => model }
    });
    await enableMockModel(engine);
    const session = await engine.createSession();

    await engine.sendMessage({ sessionId: session.id, content: "分两阶段执行" });
    await waitForStatus(engine, session.id, ["idle"]);

    const detail = await engine.getSessionDetail(session.id);
    const todoEvents = detail.events.filter((e) => e.event.type === "todo.updated");
    // 精确发射 3 次 todo.updated，绝不因 tool.completed + updates 双路径而重复发射
    expect(todoEvents).toHaveLength(3);
    const statuses = todoEvents.map((e) =>
      e.event.type === "todo.updated" ? e.event.items.map((item) => item.status) : []
    );
    expect(statuses).toEqual([
      ["in_progress", "pending"],
      ["completed", "in_progress"],
      ["completed", "completed"]
    ]);
  });

  it("does NOT mark incomplete todos as completed when suspended for clarification or terminated by error", async () => {
    // 场景 A：澄清中断挂起
    const driverClarify = createInMemoryDriver();
    const clarifyModel = new ScriptedChatModel([
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "t_todo",
              name: "write_todos",
              args: {
                todos: [
                  { content: "确认需求范围", status: "in_progress" },
                  { content: "生成最终文档", status: "pending" }
                ]
              }
            }
          ]
        }),
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "t_clarify",
              name: "request_clarification",
              args: {
                title: "确认输出格式",
                questions: [
                  {
                    id: "q1",
                    question: "请选择格式",
                    options: [
                      { id: "md", label: "Markdown" },
                      { id: "json", label: "JSON" }
                    ]
                  }
                ]
              }
            }
          ]
        })
    ]);

    const clarifyEngine = new HarnessEngine({
      driver: driverClarify,
      modelFactoryOptions: { mockModelFactory: () => clarifyModel }
    });
    await enableMockModel(clarifyEngine);
    const clarifySession = await clarifyEngine.createSession();
    await clarifyEngine.sendMessage({ sessionId: clarifySession.id, content: "先澄清再做" });
    await waitForStatus(clarifyEngine, clarifySession.id, ["awaiting_clarification"]);

    const clarifyDetail = await clarifyEngine.getSessionDetail(clarifySession.id);
    expect(clarifyDetail.todos.map((t) => t.status)).toEqual(["in_progress", "pending"]);

    // 场景 B：执行过程异常报错
    const driverErr = createInMemoryDriver();
    const errModel = new ScriptedChatModel([
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "e_todo",
              name: "write_todos",
              args: {
                todos: [
                  { content: "第一步", status: "in_progress" },
                  { content: "第二步", status: "pending" }
                ]
              }
            }
          ]
        }),
      () => {
        throw new Error("Simulated upstream LLM failure");
      },
      // 报错后的纯问答追问（不调用任何工具），不应误把上一轮失败的未完成计划标为 completed
      () => new AIMessage({ content: "刚才是因为上游接口模拟异常导致的失败。" })
    ]);

    const errEngine = new HarnessEngine({
      driver: driverErr,
      modelFactoryOptions: { mockModelFactory: () => errModel }
    });
    await enableMockModel(errEngine);
    const errSession = await errEngine.createSession();
    await errEngine.sendMessage({ sessionId: errSession.id, content: "模拟报错" });
    await waitForStatus(errEngine, errSession.id, ["error"]);

    const errDetail = await errEngine.getSessionDetail(errSession.id);
    expect(errDetail.todos.map((t) => t.status)).toEqual(["in_progress", "pending"]);

    await errEngine.sendMessage({ sessionId: errSession.id, content: "刚才为什么报错？" });
    await waitForStatus(errEngine, errSession.id, ["idle"]);
    const afterFollowupDetail = await errEngine.getSessionDetail(errSession.id);
    expect(afterFollowupDetail.todos.map((t) => t.status)).toEqual(["in_progress", "pending"]);
  });
});

describe("HarnessEngine tool call limit resilience & default budgets", () => {
  it("routes back to the model when every tool call in a step is blocked by runLimit so it can summarize cleanly", async () => {
    const driver = createInMemoryDriver();
    const model = new ScriptedChatModel([
      // 第 1 步：1/2
      () =>
        new AIMessage({
          content: "",
          tool_calls: [{ id: "tc_1", name: "ls", args: { path: "/" } }]
        }),
      // 第 2 步：2/2
      () =>
        new AIMessage({
          content: "",
          tool_calls: [{ id: "tc_2", name: "read_file", args: { file_path: "/README.md" } }]
        }),
      // 第 3 步：整步仅发起 1 次 execute 调用，全部被 runLimit=2 拦截
      () =>
        new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "tc_3_blocked",
              name: "execute",
              args: { command: 'git log -S "独立工作区" --oneline' }
            }
          ]
        }),
      // 第 4 步：因 jumpTo: "model" 被拉回模型，收到限流 ToolMessage 与预算提醒后产出最终答复
      () => new AIMessage({ content: "已达到单轮工具上限，当前仅完成 README 读取，尚未执行 git log。" })
    ]);

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => model },
      toolCallLimit: { threadLimit: 20, runLimit: 2, exemptRunLimit: 10 }
    });
    await enableMockModel(engine);
    const session = await engine.createSession({ permissionMode: "bypass_permissions" });

    await engine.sendMessage({ sessionId: session.id, content: "检查 git 历史" });
    await waitForStatus(engine, session.id, ["idle"]);

    const detail = await engine.getSessionDetail(session.id);
    const blockedCall = detail.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolCallId === "tc_3_blocked"
    );
    expect(blockedCall?.event.type).toBe("tool.completed");
    if (blockedCall?.event.type === "tool.completed") {
      expect(blockedCall.event.isError).toBe(true);
      expect(blockedCall.event.result).toContain("Tool call limit exceeded");
    }

    // 第 4 步必须被调用，通过尾消息收到预算耗尽引导且 systemMessage 保持稳定，前端拿到最终 assistant 回复而非被静音阻断
    expect(model.observedSystemPrompts).toHaveLength(4);
    expect(model.observedSystemPrompts[3]).toBe(model.observedSystemPrompts[0]);
    expect(model.observedTailMessages[3]).toContain("[Tool Call Budget Exhausted]");
    const completedMessages = detail.events.filter((e) => e.event.type === "message.completed");
    const lastMessage = completedMessages[completedMessages.length - 1];
    expect(lastMessage?.event.type).toBe("message.completed");
    if (lastMessage?.event.type === "message.completed") {
      expect(lastMessage.event.content).toContain("尚未执行 git log");
    }
  });

  it("terminates gracefully with fallback explanation if model ignores limit warning repeatedly", async () => {
    const driver = createInMemoryDriver();
    const model = new ScriptedChatModel([
      () =>
        new AIMessage({
          content: "",
          tool_calls: [{ id: "tc_ok", name: "ls", args: { path: "/" } }]
        }),
      () =>
        new AIMessage({
          content: "",
          tool_calls: [{ id: "tc_block_1", name: "read_file", args: { file_path: "/README.md" } }]
        }),
      () =>
        new AIMessage({
          content: "",
          tool_calls: [{ id: "tc_block_2", name: "execute", args: { command: "git status" } }]
        })
    ]);

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => model },
      toolCallLimit: { threadLimit: 20, runLimit: 1, exemptRunLimit: 10 }
    });
    await enableMockModel(engine);
    const session = await engine.createSession({ permissionMode: "bypass_permissions" });

    await engine.sendMessage({ sessionId: session.id, content: "持续尝试调用工具" });
    await waitForStatus(engine, session.id, ["idle"]);

    const detail = await engine.getSessionDetail(session.id);
    // 不得无限循环，第 3 步被第二次全拦截后直接兜底收敛
    expect(model.observedSystemPrompts).toHaveLength(3);
    const block2 = detail.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolCallId === "tc_block_2"
    );
    expect(block2?.event.type).toBe("tool.completed");
    if (block2?.event.type === "tool.completed") {
      expect(block2.event.isError).toBe(true);
    }

    const completedMessages = detail.events.filter((e) => e.event.type === "message.completed");
    const lastMessage = completedMessages[completedMessages.length - 1];
    expect(lastMessage?.event.type).toBe("message.completed");
    if (lastMessage?.event.type === "message.completed") {
      expect(lastMessage.event.content).toContain("工具调用次数已达到上限");
    }
  });

  it("resets per-run count on new run after prior run failure and preserves count across interrupt resume", async () => {
    const driver = createInMemoryDriver();
    let step = 0;
    const model = new ScriptedChatModel([
      // Run 1: 消耗 2/2 业务工具后抛错，afterAgent 不会运行
      () => {
        step += 1;
        return new AIMessage({
          content: "",
          tool_calls: [
            { id: "r1_1", name: "ls", args: { path: "/" } },
            { id: "r1_2", name: "read_file", args: { file_path: "/README.md" } }
          ]
        });
      },
      () => {
        step += 1;
        throw new Error("Simulated transient network abort");
      },
      // Run 2: 新回合应重新获得完整 runLimit=2，再触发一次审批中断并恢复后才触限
      () => {
        step += 1;
        return new AIMessage({
          content: "",
          tool_calls: [{ id: "r2_1", name: "ls", args: { path: "/" } }]
        });
      },
      () => {
        step += 1;
        return new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "r2_2_clarify",
              name: "request_clarification",
              args: {
                title: "确认继续",
                questions: [
                  {
                    id: "q1",
                    question: "是否继续",
                    options: [{ id: "yes", label: "继续" }]
                  }
                ]
              }
            }
          ]
        });
      },
      // 恢复后 r2 已累计 2/2，再发业务工具应受同一回合的 runLimit=2 约束
      () => {
        step += 1;
        return new AIMessage({
          content: "",
          tool_calls: [{ id: "r2_3_blocked", name: "read_file", args: { file_path: "/README.md" } }]
        });
      },
      () => new AIMessage({ content: "新回合重获配额并在中断恢复后正确收口。" })
    ]);

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => model },
      toolCallLimit: { threadLimit: 20, runLimit: 2, exemptRunLimit: 10 }
    });
    await enableMockModel(engine);
    const session = await engine.createSession({ permissionMode: "bypass_permissions" });

    await engine.sendMessage({ sessionId: session.id, content: "第一轮失败" });
    await waitForStatus(engine, session.id, ["error"]);

    await engine.sendMessage({ sessionId: session.id, content: "第二轮重试并澄清" });
    await waitForStatus(engine, session.id, ["awaiting_clarification"]);

    const midDetail = await engine.getSessionDetail(session.id);
    const r2First = midDetail.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolCallId === "r2_1"
    );
    expect(r2First?.event.type).toBe("tool.completed");
    if (r2First?.event.type === "tool.completed") {
      expect(r2First.event.isError).toBe(false);
    }

    const clarifyReq = midDetail.events.find((e) => e.event.type === "clarification.requested");
    expect(clarifyReq?.event.type).toBe("clarification.requested");
    if (clarifyReq?.event.type === "clarification.requested") {
      await engine.resumeClarification({
        sessionId: session.id,
        interruptId: clarifyReq.event.interruptId,
        answers: { q1: "yes" }
      });
    }
    await waitForStatus(engine, session.id, ["idle"]);

    const finalDetail = await engine.getSessionDetail(session.id);
    const r2Third = finalDetail.events.find(
      (e) => e.event.type === "tool.completed" && e.event.toolCallId === "r2_3_blocked"
    );
    expect(r2Third?.event.type).toBe("tool.completed");
    if (r2Third?.event.type === "tool.completed") {
      expect(r2Third.event.isError).toBe(true);
      expect(r2Third.event.result).toContain("Tool call limit exceeded");
    }
    expect(step).toBe(5);
  });

  it("imposes no tool call count limit on long tasks by default while still honoring explicit env overrides", async () => {
    const driver = createInMemoryDriver();
    const steps: Array<() => AIMessage> = [];
    // 5 轮 * 每轮 41 次 = 205 次工具调用，同时超越旧版 runLimit=40 与 threadLimit=200，验证默认不对长任务设限
    for (let turn = 0; turn < 5; turn += 1) {
      steps.push(
        () =>
          new AIMessage({
            content: "",
            tool_calls: Array.from({ length: 41 }, (_, idx) => ({
              id: `tc_long_${turn}_${idx}`,
              name: "ls",
              args: { path: "/" }
            }))
          })
      );
    }
    steps.push(() => new AIMessage({ content: "已完成 205 次工具调用的长任务，未触发任何次数上限。" }));

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { mockModelFactory: () => new ScriptedChatModel(steps) }
    });
    await enableMockModel(engine);
    const session = await engine.createSession({ permissionMode: "bypass_permissions" });

    await engine.sendMessage({ sessionId: session.id, content: "执行 205 次工具调用的长任务" });
    await waitForStatus(engine, session.id, ["idle"], 15_000);

    const detail = await engine.getSessionDetail(session.id);
    const toolEvents = detail.events.filter((e) => e.event.type === "tool.completed");
    expect(toolEvents).toHaveLength(205);
    expect(toolEvents.every((e) => e.event.type === "tool.completed" && !e.event.isError)).toBe(true);

    // 验证环境变量显式启用限额与单侧配置均正常工作
    const prevRunEnv = process.env.HARNESS_TOOL_CALL_RUN_LIMIT;
    const prevThreadEnv = process.env.HARNESS_TOOL_CALL_THREAD_LIMIT;
    try {
      process.env.HARNESS_TOOL_CALL_RUN_LIMIT = "3";
      process.env.HARNESS_TOOL_CALL_THREAD_LIMIT = "10";
      const envEngine = new HarnessEngine({
        driver: createInMemoryDriver(),
        modelFactoryOptions: {
          mockModelFactory: () =>
            new ScriptedChatModel([
              () =>
                new AIMessage({
                  content: "",
                  tool_calls: [
                    { id: "e1", name: "ls", args: { path: "/" } },
                    { id: "e2", name: "ls", args: { path: "/" } },
                    { id: "e3", name: "ls", args: { path: "/" } },
                    { id: "e4_blocked", name: "ls", args: { path: "/" } }
                  ]
                }),
              () => new AIMessage({ content: "环境变量限额生效。" })
            ])
        }
      });
      await enableMockModel(envEngine);
      const envSession = await envEngine.createSession({ permissionMode: "bypass_permissions" });
      await envEngine.sendMessage({ sessionId: envSession.id, content: "测试环境变量限额" });
      await waitForStatus(envEngine, envSession.id, ["idle"]);
      const envDetail = await envEngine.getSessionDetail(envSession.id);
      const blocked = envDetail.events.find(
        (e) => e.event.type === "tool.completed" && e.event.toolCallId === "e4_blocked"
      );
      expect(blocked?.event.type).toBe("tool.completed");
      if (blocked?.event.type === "tool.completed") {
        expect(blocked.event.isError).toBe(true);
      }

      expect(() =>
        new HarnessEngine({ driver: createInMemoryDriver(), toolCallLimit: { threadLimit: 20 } })
      ).not.toThrow();
    } finally {
      if (prevRunEnv === undefined) delete process.env.HARNESS_TOOL_CALL_RUN_LIMIT;
      else process.env.HARNESS_TOOL_CALL_RUN_LIMIT = prevRunEnv;
      if (prevThreadEnv === undefined) delete process.env.HARNESS_TOOL_CALL_THREAD_LIMIT;
      else process.env.HARNESS_TOOL_CALL_THREAD_LIMIT = prevThreadEnv;
    }
  }, 20_000);
});
