// @vitest-environment happy-dom
import path from "node:path";
import React from "react";
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
  within
} from "@testing-library/react";
import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import { DEFAULT_WORKTREE_BRANCH_PREFIX } from "@tracking-harness/protocol";
import type {
  EnvironmentPreset,
  HarnessSettings,
  PermissionMode,
  SessionGroup,
  SessionSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { ControlCenterClient } from "../client/control-center-client.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import {
  getComposerInputValue,
  REAL_INIT,
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("packages/ui 中文右键菜单与会话管理功能", () => {
  it("全局阻止浏览器原生右键菜单，并在空白区域与输入框展示对应中文菜单", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText, readText: vi.fn(async () => "粘贴内容") },
      configurable: true
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-ctx-global",
          title: "全局菜单测试",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      sessionGroups: [],
      settings: null,
      sideChatOpen: false,
      activeSessionId: "sess-ctx-global",
      messages: [
        {
          id: "m-ast-code",
          role: "assistant",
          text: "```ts\nconst answer = 42;\n```",
          attachments: [],
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: new Date().toISOString()
        }
      ],
      workspaceTree: [
        { name: "src", path: "/src", kind: "directory", children: [{ name: "app.ts", path: "/src/app.ts", kind: "file" }] }
      ],
      openPanels: ["files"]
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 头部空白区右键应阻止原生菜单并展示工作区中文菜单
    const header = document.querySelector("header")!;
    const headerAllowed = fireEvent.contextMenu(header, { clientX: 400, clientY: 20 });
    expect(headerAllowed).toBe(false);
    const menu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(within(menu).getByText("新建对话")).toBeTruthy();
    expect(within(menu).getByText("打开侧边对话")).toBeTruthy();
    expect(within(menu).getByText("打开全局设置")).toBeTruthy();

    // 2. 输入框右键应展示中文编辑菜单并可执行全选/复制/清空
    const textarea = screen.getByTestId("composer-input");
    setComposerInputValue(textarea, "Hello Context Menu");
    const sel = window.getSelection();
    if (sel && textarea.firstChild) {
      const range = document.createRange();
      range.setStart(textarea.firstChild, 0);
      range.setEnd(textarea.firstChild, 5);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    const inputAllowed = fireEvent.contextMenu(textarea, { clientX: 300, clientY: 600 });
    expect(inputAllowed).toBe(false);
    const editMenu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(within(editMenu).getByText("剪切")).toBeTruthy();
    expect(within(editMenu).getByText("复制")).toBeTruthy();
    expect(within(editMenu).getByText("粘贴")).toBeTruthy();
    expect(within(editMenu).getByText("全选")).toBeTruthy();
    fireEvent.click(within(editMenu).getByText("复制"));
    expect(writeText).toHaveBeenCalledWith("Hello");

    // 3. 文件树节点右键：引用路径到输入框
    const fileBtn = screen.getByText("app.ts").closest("button")!;
    fireEvent.contextMenu(fileBtn, { clientX: 180, clientY: 200 });
    const fileMenu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(within(fileMenu).getByText("预览文件内容")).toBeTruthy();
    fireEvent.click(within(fileMenu).getByText("在对话中引用 (@路径)"));
    await waitFor(() => {
      expect(getComposerInputValue(textarea)).toContain("@/src/app.ts");
    });

    // 4. 代码块右键：复制代码 / 插入代码到输入框
    const codeEl = document.querySelector("pre code")!;
    fireEvent.contextMenu(codeEl, { clientX: 450, clientY: 320 });
    const codeMenu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(within(codeMenu).getByText("复制整段代码")).toBeTruthy();
    expect(within(codeMenu).getByText("在侧边对话中解释此代码")).toBeTruthy();
    fireEvent.click(within(codeMenu).getByText("插入代码到输入框"));
    await waitFor(() => {
      expect(getComposerInputValue(textarea)).toContain("const answer = 42;");
    });
  });

  it("对话记录右键呈现完整中文菜单并实现标记未读、置顶、重命名、分组、归档与删除功能", async () => {
    const now = new Date().toISOString();
    let dbSessions: SessionSummary[] = [
      {
        id: "sess-1",
        title: "需求讨论一",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 1,
        isUnread: false,
        isPinned: false,
        isArchived: false,
        createdAt: now,
        updatedAt: now
      },
      {
        id: "sess-2",
        title: "代码重构二",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 1,
        isUnread: false,
        isPinned: false,
        isArchived: false,
        createdAt: now,
        updatedAt: now
      }
    ];
    let dbGroups: SessionGroup[] = [];

    const fakeClient = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "session.list") return dbSessions;
        if (method === "session.get") {
          const found = dbSessions.find((s) => s.id === params?.sessionId) ?? dbSessions[0]!;
          return { session: found, events: [], todos: [], diffs: [], artifacts: [] };
        }
        if (method === "session.update") {
          const sid = String(params?.sessionId);
          dbSessions = dbSessions.map((s) => {
            if (s.id !== sid) return s;
            return {
              ...s,
              ...(params?.title !== undefined ? { title: String(params.title) } : {}),
              ...(params?.isUnread !== undefined ? { isUnread: Boolean(params.isUnread) } : {}),
              ...(params?.isPinned !== undefined ? { isPinned: Boolean(params.isPinned) } : {}),
              ...(params?.isArchived !== undefined ? { isArchived: Boolean(params.isArchived) } : {}),
              ...(params?.groupId !== undefined
                ? { groupId: params.groupId === null ? undefined : String(params.groupId) }
                : {})
            };
          });
          return dbSessions.find((s) => s.id === sid)!;
        }
        if (method === "session.delete") {
          const sid = String(params?.sessionId);
          dbSessions = dbSessions.filter((s) => s.id !== sid);
          return { deleted: true };
        }
        if (method === "sessionGroup.list") return dbGroups;
        if (method === "sessionGroup.create") {
          const grp = {
            id: `grp-${dbGroups.length + 1}`,
            name: String(params?.name ?? "分组"),
            sortOrder: dbGroups.length,
            createdAt: now,
            updatedAt: now
          };
          dbGroups = [...dbGroups, grp];
          return grp;
        }
        if (method === "sessionGroup.delete") {
          const gid = String(params?.groupId);
          dbGroups = dbGroups.filter((g) => g.id !== gid);
          dbSessions = dbSessions.map((s) =>
            s.groupId === gid ? { ...s, groupId: undefined } : s
          );
          return { deleted: true };
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: dbSessions,
      sessionGroups: [],
      settings: null,
      activeSessionId: "sess-1"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const sidebar = screen.getByLabelText("左侧导航栏");

    // 1. 右键“需求讨论一”：检查与截图完全一致的中文菜单项与快捷键提示
    const row1 = sidebar.querySelector('[data-session-id="sess-1"]')!;
    fireEvent.contextMenu(row1, { clientX: 120, clientY: 220 });
    const menu1 = screen.getByRole("menu", { name: "上下文菜单" });
    expect(within(menu1).getByText("标记为未读")).toBeTruthy();
    expect(within(menu1).getByText("U")).toBeTruthy();
    expect(within(menu1).getByText("置顶")).toBeTruthy();
    expect(within(menu1).getByText("P")).toBeTruthy();
    expect(within(menu1).getByText("重命名")).toBeTruthy();
    expect(within(menu1).getByText("R")).toBeTruthy();
    expect(within(menu1).getByText("移动到分组")).toBeTruthy();
    expect(within(menu1).getByText("归档")).toBeTruthy();
    expect(within(menu1).getByText("A")).toBeTruthy();
    expect(within(menu1).getByText("删除")).toBeTruthy();
    expect(within(menu1).getByText("D")).toBeTruthy();

    // 2. 点击“标记为未读”并验证未读标记，点击该会话后自动清除
    fireEvent.click(within(menu1).getByText("标记为未读"));
    await waitFor(() => {
      expect(within(sidebar).getByLabelText("未读")).toBeTruthy();
    });
    // 再次右键应显示“标记为已读”
    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-1"]')!, {
      clientX: 120,
      clientY: 220
    });
    expect(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("标记为已读")).toBeTruthy();
    // 按键盘快捷键 P 置顶“需求讨论一”
    fireEvent.keyDown(window, { key: "p" });
    await waitFor(() => {
      expect(within(sidebar).getByText("置顶")).toBeTruthy();
    });

    // 3. 点击“需求讨论一”清除未读
    fireEvent.click(within(sidebar).getByText("需求讨论一"));
    await waitFor(() => {
      expect(within(sidebar).queryByLabelText("未读")).toBeNull();
    });

    // 4. 右键“代码重构二” -> 重命名（R）
    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-2"]')!, {
      clientX: 120,
      clientY: 280
    });
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("重命名"));
    const renameInput = await within(sidebar).findByLabelText("重命名对话");
    fireEvent.change(renameInput, { target: { value: "已重构会话" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    await waitFor(() => {
      expect(within(sidebar).getByText("已重构会话")).toBeTruthy();
    });

    // 5. 右键“已重构会话” -> 移动到分组 -> + 新建分组...
    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-2"]')!, {
      clientX: 120,
      clientY: 280
    });
    fireEvent.mouseEnter(
      within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("移动到分组").closest("button")!
    );
    const subMenu = screen.getByRole("menu", { name: "子菜单" });
    fireEvent.click(within(subMenu).getByText("+ 新建分组..."));
    const groupDialog = await screen.findByRole("dialog", { name: "新建分组" });
    fireEvent.change(within(groupDialog).getByLabelText("分组名称"), {
      target: { value: "日常研发" }
    });
    fireEvent.click(within(groupDialog).getByText("确定"));
    await waitFor(() => {
      expect(within(sidebar).getByText("日常研发")).toBeTruthy();
    });

    // 6. 归档“需求讨论一”并验证底部“已归档”折叠区与恢复
    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-1"]')!, {
      clientX: 120,
      clientY: 220
    });
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("归档"));
    await waitFor(() => {
      expect(within(sidebar).getByText("已归档")).toBeTruthy();
    });
    fireEvent.click(within(sidebar).getByText("已归档"));
    const archivedRow = sidebar.querySelector('[data-session-id="sess-1"]')!;
    fireEvent.contextMenu(archivedRow, { clientX: 120, clientY: 420 });
    expect(
      within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("取消归档")
    ).toBeTruthy();

    // 7. 删除“需求讨论一”（点击删除 -> 二次确认）
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("删除"));
    const delDialog = await screen.findByRole("dialog", { name: "删除对话" });
    fireEvent.click(within(delDialog).getByText("确认删除"));
    await waitFor(() => {
      expect(sidebar.querySelector('[data-session-id="sess-1"]')).toBeNull();
    });
  });

  it("删除唯一激活对话后彻底清空列表且不立即重建同名占位会话，发送新消息时自动建新会话", async () => {
    const now = new Date().toISOString();
    let dbSessions: SessionSummary[] = [
      {
        id: "sess-only",
        title: "New conversation",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 0,
        isUnread: false,
        isPinned: false,
        isArchived: false,
        createdAt: now,
        updatedAt: now
      }
    ];
    let createdCount = 0;

    const fakeClient = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "session.delete") {
          const sid = String(params?.sessionId);
          dbSessions = dbSessions.filter((s) => s.id !== sid);
          return { deleted: true };
        }
        if (method === "session.create") {
          createdCount += 1;
          const created: SessionSummary = {
            id: `sess-auto-${createdCount}`,
            title: "New conversation",
            status: "idle",
            permissionMode: "auto",
            workspaceRoot: "/repo",
            lastSeq: 0,
            isUnread: false,
            isPinned: false,
            isArchived: false,
            createdAt: now,
            updatedAt: now
          };
          dbSessions = [created, ...dbSessions];
          return created;
        }
        if (method === "session.get") {
          const found = dbSessions.find((s) => s.id === params?.sessionId) ?? dbSessions[0]!;
          return { session: found, events: [], todos: [], diffs: [], artifacts: [] };
        }
        if (method === "session.send") {
          return { runId: "run-1", accepted: true };
        }
        if (method === "session.list") {
          return dbSessions;
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: dbSessions,
      sessionGroups: [],
      settings: null,
      activeSessionId: "sess-only"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("左侧导航栏");

    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-only"]')!, {
      clientX: 120,
      clientY: 220
    });
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("删除"));
    const delDialog = await screen.findByRole("dialog", { name: "删除对话" });
    fireEvent.click(within(delDialog).getByText("确认删除"));

    await waitFor(() => {
      expect(sidebar.querySelector('[data-session-id="sess-only"]')).toBeNull();
      expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();
      expect(within(sidebar).queryByText("暂无对话")).toBeNull();
    });
    expect(useHarnessStore.getState().sessions).toHaveLength(0);
    expect(useHarnessStore.getState().activeSessionId).toBeNull();
    expect(createdCount).toBe(0);

    // 清空后发送消息应自动创建新会话
    await act(async () => {
      await useHarnessStore.getState().sendMessage("重新开始对话");
    });
    expect(createdCount).toBe(1);
    expect(useHarnessStore.getState().activeSessionId).toBe("sess-auto-1");
  });

  it("删除请求失败时保留对话并展示明确错误提示，不静默关闭弹窗", async () => {
    const now = new Date().toISOString();
    const fakeClient = {
      call: vi.fn(async (method: string) => {
        if (method === "session.delete") {
          throw new Error("Method not found: session.delete");
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-fail",
          title: "删除失败测试",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      sessionGroups: [],
      settings: null,
      activeSessionId: "sess-fail"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("左侧导航栏");

    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-fail"]')!, {
      clientX: 120,
      clientY: 220
    });
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("删除"));
    const delDialog = await screen.findByRole("dialog", { name: "删除对话" });
    fireEvent.click(within(delDialog).getByText("确认删除"));

    const alert = await within(delDialog).findByRole("alert");
    expect(alert.textContent).toContain("Method not found: session.delete");
    expect(sidebar.querySelector('[data-session-id="sess-fail"]')).not.toBeNull();
    expect(useHarnessStore.getState().sessions).toHaveLength(1);
  });

  it("并发执行 init（模拟 StrictMode 双重挂载）保持空欢迎态而不创建冗余占位会话", async () => {
    const now = new Date().toISOString();
    const dbSessions: SessionSummary[] = [];
    let createCalls = 0;

    const callSpy = vi.spyOn(HarnessRpcClient.prototype, "call").mockImplementation((async (
      method: string,
      params?: Record<string, unknown>
    ) => {
      if (method === "session.list") return [...dbSessions];
      if (method === "sessionGroup.list") return [];
      if (method === "session.create") {
        createCalls += 1;
        const created: SessionSummary = {
          id: `sess-init-${createCalls}`,
          title: String(params?.title ?? "New conversation"),
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        };
        dbSessions.push(created);
        return created;
      }
      if (method === "session.get") {
        const found = dbSessions.find((s) => s.id === params?.sessionId) ?? dbSessions[0]!;
        return { session: found, events: [], todos: [], diffs: [], artifacts: [] };
      }
      if (method === "settings.get") {
        return {
          activeModelId: "",
          providers: [],
          models: [],
          systemInstructions: "",
          permissionMode: "auto",
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          mcpServers: [],
          plugins: [],
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          activeGatewayId: "local-daemon",
          gateways: []
        };
      }
      return [];
    }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    try {
      useHarnessStore.setState({ init: REAL_INIT, sessions: [], activeSessionId: null });
      await Promise.all([
        useHarnessStore.getState().init("http://127.0.0.1:19998"),
        useHarnessStore.getState().init("http://127.0.0.1:19998")
      ]);
      expect(createCalls).toBe(0);
      expect(useHarnessStore.getState().sessions).toHaveLength(0);
      expect(useHarnessStore.getState().activeSessionId).toBeNull();
      expect(callSpy.mock.calls.filter(([m]) => m === "session.list")).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("packages/ui 冷启动去重与空会话欢迎引导 (#13)", () => {
  const realClient = useHarnessStore.getState().client;

  afterEach(() => {
    cleanup();
    localStorage.clear();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      connected: false,
      connectionError: null,
      sessions: [],
      sessionGroups: [],
      activeSessionId: null,
      openPanels: [],
      messages: [],
      settings: null,
      settingsModalOpen: false,
      pendingComposerInsertion: null
    });
    vi.restoreAllMocks();
  });

  it("React.StrictMode 双重挂载与尾部斜杠 URL 并发 init 仅创建 1 条初始会话", async () => {
    const now = new Date().toISOString();
    const dbSessions: SessionSummary[] = [];
    let createCalls = 0;

    vi.spyOn(HarnessRpcClient.prototype, "call").mockImplementation((async (
      method: string,
      params?: Record<string, unknown>
    ) => {
      // 模拟真实网络延迟，确保 StrictMode 第二次挂载时首个 init 仍在飞行中
      await Promise.resolve();
      if (method === "session.list") return [...dbSessions];
      if (method === "sessionGroup.list") return [];
      if (method === "session.create") {
        createCalls += 1;
        const created: SessionSummary = {
          id: `sess-strict-${createCalls}`,
          title: "New conversation",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        };
        dbSessions.push(created);
        return created;
      }
      if (method === "session.get") {
        const found = dbSessions.find((s) => s.id === params?.sessionId) ?? dbSessions[0]!;
        return { session: found, events: [], todos: [], diffs: [], artifacts: [] };
      }
      if (method === "settings.get") {
        return {
          activeModelId: "",
          providers: [],
          models: [],
          systemInstructions: "",
          permissionMode: "auto",
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          mcpServers: [],
          plugins: [],
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          activeGatewayId: "local-daemon",
          gateways: []
        };
      }
      if (method === "workspace.env") {
        return {
          hostLabel: "本机",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["/repo"],
          activeRoot: "/repo",
          vncAvailable: false
        };
      }
      return [];
    }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    useHarnessStore.setState({ init: REAL_INIT, sessions: [], activeSessionId: null });
    const bridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      defaultServerUrl: "http://127.0.0.1:19997"
    });

    render(
      <React.StrictMode>
        <WorkbenchLayout platformBridge={bridge} />
      </React.StrictMode>
    );

    await waitFor(() => {
      expect(useHarnessStore.getState().connected).toBe(true);
    });

    expect(createCalls).toBe(0);
    expect(useHarnessStore.getState().activeSessionId).toBeNull();
    expect(useHarnessStore.getState().sessions).toHaveLength(0);
    const sidebar = screen.getByLabelText("左侧导航栏");
    expect(sidebar.querySelectorAll("[data-session-id]")).toHaveLength(0);
    expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();

    // 并发调用仅尾部斜杠差异的相同地址也应复用同一初始化请求
    await Promise.all([
      useHarnessStore.getState().init("http://127.0.0.1:19997"),
      useHarnessStore.getState().init("http://127.0.0.1:19997/")
    ]);
    expect(createCalls).toBe(0);

    // 仅在发送消息后才创建 1 条对话记录
    await act(async () => {
      await useHarnessStore.getState().sendMessage("Start first message");
    });
    expect(createCalls).toBe(1);
    expect(useHarnessStore.getState().activeSessionId).toBe("sess-strict-1");
    expect(sidebar.querySelectorAll("[data-session-id]")).toHaveLength(1);
  });

  it("空会话欢迎页展示快捷提示卡片与无模型温和引导，点击可填入输入框并打开 Settings", async () => {
    const emptySettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      openPanels: [],
      settings: emptySettings,
      settingsModalOpen: false,
      sessions: [
        {
          id: "sess-welcome-1",
          title: "New conversation",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-welcome-1",
      messages: []
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 未配置模型时展示温和引导，点击一步直达 Settings
    expect(screen.getByText("暂未配置可用模型")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("region", { name: "模型配置引导" })).getByRole("button", { name: "前往设置配置模型" }));
    expect(useHarnessStore.getState().settingsModalOpen).toBe(true);
    expect(screen.getByRole("dialog", { name: "设置" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useHarnessStore.getState().settingsModalOpen).toBe(false);

    // 2. 欢迎页已精简：不再渲染 4 个示例问题快捷卡片
    expect(document.querySelectorAll("button[data-starter-prompt]").length).toBe(0);
    expect(screen.queryByRole("button", { name: /梳理仓库架构/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /审查本地 Git 变更/ })).toBeNull();

    // 3. 配置并启用模型后，无模型引导自动消失
    act(() => {
      useHarnessStore.setState({
        settings: {
          ...emptySettings,
          activeModelId: "p1::mock-echo-agent",
          providers: [
            { id: "p1", name: "Mock", type: "mock", enabled: true }
          ],
          models: [
            {
              id: "p1::mock-echo-agent",
              providerId: "p1",
              provider: "mock",
              model: "mock-echo-agent",
              label: "Mock Agent",
              enabled: true,
              reasoningEffort: "xhigh",
              contextWindowTokens: 128_000,
              maxOutputTokens: 16_384,
              temperature: 0.2,
              fallbackModels: []
            }
          ]
        }
      });
    });

    expect(screen.queryByText("暂未配置可用模型")).toBeNull();
    expect(document.querySelectorAll("button[data-starter-prompt]").length).toBe(0);
  });

  it("无关滚动容器（如主聊天区切换会话重置 scrollTop）不会误关侧边栏右键菜单，滚动锚点祖先容器时正常关闭", async () => {
    const now = new Date().toISOString();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      openPanels: [],
      sessions: [
        {
          id: "sess-ctx-scroll-1",
          title: "Scroll Isolation Session",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-ctx-scroll-1",
      messages: []
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const sidebar = screen.getByLabelText("左侧导航栏");
    const row = sidebar.querySelector('[data-session-id="sess-ctx-scroll-1"]') as HTMLElement;
    expect(row).toBeTruthy();

    // 右键左侧会话行打开中文上下文菜单
    fireEvent.contextMenu(row, { clientX: 80, clientY: 160 });
    expect(screen.getByRole("menu", { name: "上下文菜单" })).toBeTruthy();

    // 模拟主工作区聊天视口因切换会话或流式输出触发 scroll，不应关闭侧边栏右键菜单
    const chatViewport = document.querySelector("main .slim-scroll") as HTMLElement;
    expect(chatViewport).toBeTruthy();
    fireEvent.scroll(chatViewport);
    expect(screen.getByRole("menu", { name: "上下文菜单" })).toBeTruthy();

    // 滚动左侧边栏自身（菜单锚点的祖先滚动容器）时应自动关闭菜单
    const sidebarScroll = sidebar.querySelector(".slim-scroll") as HTMLElement;
    expect(sidebarScroll).toBeTruthy();
    fireEvent.scroll(sidebarScroll);
    expect(screen.queryByRole("menu", { name: "上下文菜单" })).toBeNull();
  });

  it("并发乱序返回的旧 selectSession 不会覆盖后发起的新会话选择", async () => {
    const now = new Date().toISOString();
    const s1: SessionSummary = {
      id: "sess-slow",
      title: "Slow Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const s2: SessionSummary = {
      id: "sess-fast",
      title: "Fast Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };

    let resolveSlow!: (val: unknown) => void;
    const slowPromise = new Promise((resolve) => {
      resolveSlow = resolve;
    });

    const mockClient = {
      call: vi.fn((method: string, params?: Record<string, unknown>) => {
        if (method === "session.get" && params?.sessionId === "sess-slow") {
          return slowPromise;
        }
        if (method === "session.get" && params?.sessionId === "sess-fast") {
          return Promise.resolve({
            session: s2,
            events: [],
            todos: [],
            diffs: [],
            artifacts: []
          });
        }
        return Promise.resolve({});
      }),
      subscribe: vi.fn(() => vi.fn())
    };

    useHarnessStore.setState({
      client: mockClient as never,
      sessions: [s1, s2],
      activeSessionId: null
    });

    const pSlow = useHarnessStore.getState().selectSession("sess-slow", true);
    const pFast = useHarnessStore.getState().selectSession("sess-fast", true);
    await pFast;

    expect(useHarnessStore.getState().activeSessionId).toBe("sess-fast");
    expect(mockClient.subscribe).toHaveBeenCalledTimes(1);
    expect(mockClient.subscribe).toHaveBeenLastCalledWith("sess-fast", 0, expect.any(Function));

    // 旧请求后到达时必须被丢弃，不能覆写 activeSessionId 或重复订阅
    resolveSlow({
      session: s1,
      events: [],
      todos: [],
      diffs: [],
      artifacts: []
    });
    await pSlow;

    expect(useHarnessStore.getState().activeSessionId).toBe("sess-fast");
    expect(mockClient.subscribe).toHaveBeenCalledTimes(1);
  });
});

describe("packages/ui init() 与 bootstrapControlCenter() 并发竞态防护 (#90)", () => {
  const REAL_INIT = useHarnessStore.getState().init;
  const REAL_CLIENT = useHarnessStore.getState().client;
  const PREFS_KEY = "tracking-harness:ui-prefs";

  const makeSession = (id: string, title = id): SessionSummary => {
    const now = new Date().toISOString();
    return {
      id,
      title,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
  };

  const baseSettings: HarnessSettings = {
    activeModelId: "",
    providers: [],
    models: [],
    systemInstructions: "",
    permissionMode: "auto",
    autocompactThresholdRatio: 0.82,
    autocompactBufferRatio: 0.15,
    mcpServers: [],
    plugins: [],
    disabledSkillIds: [],
    disabledMemoryPaths: [],
    activeGatewayId: "local-daemon",
    gateways: []
  };

  const baseEnv = {
    hostLabel: "本机",
    mode: "local" as const,
    platform: "win32",
    workspaceRoots: ["/repo"],
    activeRoot: "/repo",
    vncAvailable: false
  };

  afterEach(async () => {
    cleanup();
    localStorage.removeItem(PREFS_KEY);
    vi.spyOn(ControlCenterClient.prototype, "logout").mockResolvedValue(undefined);
    await useHarnessStore.getState().logoutFromControlCenter().catch(() => {});
    vi.restoreAllMocks();
    useHarnessStore.setState({
      init: REAL_INIT,
      client: REAL_CLIENT,
      platformBridge: null,
      authStatus: "checking",
      authError: null,
      connected: false,
      connectionError: null,
      sessions: [],
      sessionGroups: [],
      activeSessionId: null,
      settings: null
    });
  });

  it("init() 延迟返回期间并发调用 createNewSession() 时保持草稿态且不被回退到旧会话", async () => {
    const oldSession = makeSession("sess-old-15e", "Old Session 15c");
    localStorage.setItem(PREFS_KEY, JSON.stringify({ activeSessionId: oldSession.id }));

    let resolveSessionList!: (val: SessionSummary[]) => void;
    const sessionListPromise = new Promise<SessionSummary[]>((resolve) => {
      resolveSessionList = resolve;
    });

    const callSpy = vi
      .spyOn(HarnessRpcClient.prototype, "call")
      .mockImplementation((async (method: string, _params?: { sessionId?: string }) => {
        if (method === "session.list") return sessionListPromise;
        if (method === "session.get") {
          return { session: oldSession, events: [], todos: [], diffs: [], artifacts: [] };
        }
        if (method === "settings.get") return baseSettings;
        if (method === "workspace.env") return baseEnv;
        return [];
      }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    useHarnessStore.setState({ init: REAL_INIT, sessions: [], activeSessionId: null });
    const initPromise = useHarnessStore.getState().init("http://127.0.0.1:19991");
    await Promise.resolve();

    await useHarnessStore.getState().createNewSession();
    expect(useHarnessStore.getState().activeSessionId).toBeNull();
    expect(useHarnessStore.getState().sessions).toHaveLength(0);
    expect(callSpy).not.toHaveBeenCalledWith("session.create", expect.anything());

    resolveSessionList([oldSession]);
    await initPromise;

    expect(useHarnessStore.getState().connected).toBe(true);
    expect(useHarnessStore.getState().sessions.map((s) => s.id)).toEqual([oldSession.id]);
    expect(useHarnessStore.getState().activeSessionId).toBeNull();
    expect(callSpy).not.toHaveBeenCalledWith("session.get", { sessionId: oldSession.id });
  });

  it("init() 返回空会话列表期间并发发送消息时仅创建一条会话且保留于顶部", async () => {
    const createdSession = makeSession("sess-concurrent-empty", "First delayed message");
    let resolveSessionList!: (val: SessionSummary[]) => void;
    const sessionListPromise = new Promise<SessionSummary[]>((resolve) => {
      resolveSessionList = resolve;
    });
    let resolveCreate!: (val: SessionSummary) => void;
    const createPromise = new Promise<SessionSummary>((resolve) => {
      resolveCreate = resolve;
    });
    let listCallCount = 0;
    let createFinished = false;

    const callSpy = vi
      .spyOn(HarnessRpcClient.prototype, "call")
      .mockImplementation((async (method: string) => {
        if (method === "session.list") {
          listCallCount += 1;
          return listCallCount === 1 && !createFinished
            ? sessionListPromise
            : createFinished
              ? [createdSession]
              : [];
        }
        if (method === "session.create") {
          const created = await createPromise;
          createFinished = true;
          return created;
        }
        if (method === "session.send") return { runId: "run-1", accepted: true };
        if (method === "session.get") {
          return { session: createdSession, events: [], todos: [], diffs: [], artifacts: [] };
        }
        if (method === "settings.get") return baseSettings;
        if (method === "workspace.env") return baseEnv;
        return [];
      }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    useHarnessStore.setState({ init: REAL_INIT, sessions: [], activeSessionId: null });
    const initPromise = useHarnessStore.getState().init("http://127.0.0.1:19993");
    await Promise.resolve();

    const sendActionPromise = useHarnessStore.getState().sendMessage("First delayed message");
    resolveSessionList([]);
    await initPromise;

    resolveCreate(createdSession);
    await sendActionPromise;

    expect(callSpy.mock.calls.filter(([m]) => m === "session.create")).toHaveLength(1);
    expect(useHarnessStore.getState().sessions.map((s) => s.id)).toEqual([createdSession.id]);
    expect(useHarnessStore.getState().activeSessionId).toBe(createdSession.id);
  });

  it("init() 延迟返回期间并发调用 selectSession() 时不被本地偏好 lastId 覆写", async () => {
    const sessA = makeSession("sess-init-a", "Session A");
    const sessB = makeSession("sess-init-b", "Session B");
    localStorage.setItem(PREFS_KEY, JSON.stringify({ activeSessionId: sessA.id }));

    let resolveSessionList!: (val: SessionSummary[]) => void;
    const sessionListPromise = new Promise<SessionSummary[]>((resolve) => {
      resolveSessionList = resolve;
    });

    const callSpy = vi
      .spyOn(HarnessRpcClient.prototype, "call")
      .mockImplementation((async (method: string, params?: { sessionId?: string }) => {
        if (method === "session.list") return sessionListPromise;
        if (method === "session.get") {
          const target = params?.sessionId === sessB.id ? sessB : sessA;
          return { session: target, events: [], todos: [], diffs: [], artifacts: [] };
        }
        if (method === "settings.get") return baseSettings;
        if (method === "workspace.env") return baseEnv;
        return [];
      }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    useHarnessStore.setState({ init: REAL_INIT, sessions: [sessA, sessB], activeSessionId: null });
    const initPromise = useHarnessStore.getState().init("http://127.0.0.1:19992");
    await Promise.resolve();

    await useHarnessStore.getState().selectSession(sessB.id, true);
    expect(useHarnessStore.getState().activeSessionId).toBe(sessB.id);

    resolveSessionList([sessA, sessB]);
    await initPromise;

    expect(useHarnessStore.getState().activeSessionId).toBe(sessB.id);
    expect(callSpy).not.toHaveBeenCalledWith("session.get", { sessionId: sessA.id });
  });

  it("bootstrapControlCenter() 在完成 client 切换与 init() 前保持 checking 态，不提前挂载可点击工作台", async () => {
    const daemonSession = makeSession("sess-daemon-1", "Daemon Session");
    let resolveSessionList!: (val: SessionSummary[]) => void;
    const sessionListPromise = new Promise<SessionSummary[]>((resolve) => {
      resolveSessionList = resolve;
    });

    const nowIso = new Date().toISOString();
    vi.spyOn(ControlCenterClient.prototype, "refreshWithToken").mockResolvedValue({
      accessToken: "cc-access-token",
      refreshToken: "cc-refresh-token-next",
      expiresInSec: 900,
      user: {
        id: "u1",
        email: "dev@acme.test",
        displayName: "Dev",
        platformRole: "user",
        status: "active",
        createdAt: nowIso
      },
      activeOrg: {
        id: "org1",
        name: "Acme",
        slug: "acme",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["accept_edits", "manual", "plan", "auto"],
        maxSandboxes: 5,
        maxRunningSandboxes: 2,
        maxRunningSessionSpaces: 2,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "tracking-harness/sandbox:latest",
        systemInstructionsPrefix: "",
        createdAt: nowIso,
        updatedAt: nowIso
      },
      orgRole: "org_admin",
      organizations: [
        {
          orgId: "org1",
          orgSlug: "acme",
          orgName: "Acme",
          role: "org_admin"
        }
      ]
    });
    vi.spyOn(ControlCenterClient.prototype, "getAccessToken").mockReturnValue("cc-access-token");
    vi.spyOn(ControlCenterClient.prototype, "getEffectiveCatalog").mockResolvedValue({
      models: [],
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["accept_edits", "manual", "plan", "auto"],
        systemInstructionsPrefix: ""
      },
      defaultModelId: ""
    });
    vi.spyOn(ControlCenterClient.prototype, "getMyUsage").mockResolvedValue(null as never);
    vi.spyOn(ControlCenterClient.prototype, "getRuntimeContext").mockResolvedValue({
      managed: true,
      allowLocalCustomProviders: true,
      llmGatewayBaseUrl: "http://127.0.0.1:14491/llm",
      llmToken: "short-lived-token",
      tokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["accept_edits", "manual", "plan", "auto"],
        systemInstructionsPrefix: ""
      },
      models: []
    });
    vi.spyOn(ControlCenterClient.prototype, "logout").mockResolvedValue(undefined);
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true })
    } as Response);

    vi.spyOn(HarnessRpcClient.prototype, "call").mockImplementation((async (method: string) => {
      if (method === "session.list") return sessionListPromise;
      if (method === "session.get") {
        return { session: daemonSession, events: [], todos: [], diffs: [], artifacts: [] };
      }
      if (method === "settings.get") return baseSettings;
      if (method === "workspace.env") return baseEnv;
      return [];
    }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    const bridge = createBrowserPlatformBridge({
      isDesktop: true,
      platform: "windows",
      runtimeMode: "local-daemon",
      defaultServerUrl: "http://127.0.0.1:14391",
      localDaemonUrl: "http://127.0.0.1:14391",
      defaultControlCenterUrl: "http://127.0.0.1:14491",
      requireControlCenterAuth: true,
      loadAuthSession: async () => ({
        controlCenterUrl: "http://127.0.0.1:14491",
        refreshToken: "cc-refresh-token"
      }),
      saveAuthSession: vi.fn(async () => {})
    });

    useHarnessStore.setState({ init: REAL_INIT, authStatus: "checking" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // init() 尚未完成前，client 已切换为 localDaemonUrl，但仍停留在 checking 态避免误点 + New
    await waitFor(() => {
      expect(useHarnessStore.getState().client.getBaseUrl()).toBe("http://127.0.0.1:14391");
    });
    expect(useHarnessStore.getState().authStatus).toBe("checking");
    expect(screen.queryByRole("button", { name: "New" })).toBeNull();
    expect(screen.getByText("正在校验中控中心登录状态...")).toBeTruthy();

    resolveSessionList([daemonSession]);
    await waitFor(() => {
      expect(useHarnessStore.getState().authStatus).toBe("authenticated");
      expect(useHarnessStore.getState().connected).toBe(true);
      expect(useHarnessStore.getState().activeSessionId).toBe(daemonSession.id);
    });
    expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();
  });
});

describe("packages/ui 延迟创建会话流（点击 New 不产生 New conversation 占位）", () => {
  const realClient = useHarnessStore.getState().client;
  const realInit = useHarnessStore.getState().init;

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useHarnessStore.setState({
      client: realClient,
      init: realInit,
      connected: false,
      authStatus: "checking",
      sessions: [],
      sessionGroups: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      messages: [],
      pendingAttachments: [],
      inlineComments: [],
      sessionDrafts: {},
      pendingSessionGroupId: null,
      pendingSessionPermissionMode: null,
      pendingSessionWorkspaceRoot: null,
      pendingSessionReasoningEffort: null,
      activePresetId: null,
      settings: null,
      presets: []
    });
  });

  it("连续点击左侧栏 New 仅进入草稿欢迎态而不生成 New conversation 记录，发送首条消息后才创建对话", async () => {
    const now = "2026-11-27T00:00:00.000Z";
    const existingSession: SessionSummary = {
      id: "sess-existing-1",
      title: "Existing Chat",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 2,
      createdAt: now,
      updatedAt: now
    };
    const dbSessions = new Map<string, SessionSummary>([[existingSession.id, existingSession]]);
    let seq = 1;

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.create") {
        const created: SessionSummary = {
          id: `sess-delayed-${seq++}`,
          title: String(params?.title ?? "New conversation"),
          status: "idle",
          permissionMode: (params?.permissionMode as PermissionMode) ?? "auto",
          workspaceRoot: String(params?.workspaceRoot ?? "/repo"),
          lastSeq: 0,
          groupId: typeof params?.groupId === "string" ? params.groupId : undefined,
          createdAt: now,
          updatedAt: now
        };
        dbSessions.set(created.id, created);
        return created;
      }
      if (method === "session.get") {
        const s = dbSessions.get(String(params?.sessionId))!;
        return {
          session: s,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: { usedTokens: 1200, totalTokens: 128000, usedPercent: 1, categories: [] }
        };
      }
      if (method === "session.list") {
        return Array.from(dbSessions.values()).reverse();
      }
      if (method === "session.send") {
        return { runId: "run-delayed-1", accepted: true };
      }
      if (method === "workspace.contextPreview") {
        return { usedTokens: 800, totalTokens: 128000, usedPercent: 1, categories: [] };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      sessions: [existingSession],
      activeSessionId: existingSession.id,
      messages: [
        {
          id: "m-old-1",
          role: "user",
          text: "Old question",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now
        }
      ],
      settings: {
        activeModelId: "prov-1::mock-echo",
        providers: [
          { id: "prov-1", name: "Mock", type: "mock", enabled: true }
        ],
        models: [
          {
            id: "prov-1::mock-echo",
            providerId: "prov-1",
            provider: "mock",
            model: "mock-echo",
            label: "Mock Echo",
            enabled: true,
            reasoningEffort: "medium",
            maxOutputTokens: 16384,
            temperature: 0.2,
            fallbackModels: [],
            contextWindowTokens: 128000
          }
        ],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const sidebar = screen.getByLabelText("左侧导航栏");
    const newBtn = within(sidebar).getByRole("button", { name: "新建对话" });

    // 连续点击两次 New，均不得调用 session.create，侧边栏不新增 New conversation
    fireEvent.click(newBtn);
    await waitFor(() => {
      expect(useHarnessStore.getState().activeSessionId).toBeNull();
    });
    fireEvent.click(newBtn);
    await waitFor(() => {
      expect(sidebar.querySelectorAll("[data-session-id]")).toHaveLength(1);
    });
    expect(within(sidebar).queryByText("New conversation")).toBeNull();
    expect(call).not.toHaveBeenCalledWith("session.create", expect.anything());

    // 输入首条消息并发送后才创建对话记录，并以消息内容为标题
    const textarea = screen.getByTestId("composer-input");
    setComposerInputValue(textarea, "帮我排查登录问题");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(call.mock.calls.filter(([m]) => m === "session.create")).toHaveLength(1);
    });
    expect(call).toHaveBeenCalledWith(
      "session.create",
      expect.objectContaining({ title: "帮我排查登录问题" })
    );
    expect(call).toHaveBeenCalledWith(
      "session.send",
      expect.objectContaining({ sessionId: "sess-delayed-1", content: "帮我排查登录问题" })
    );
    await waitFor(() => {
      expect(sidebar.querySelectorAll("[data-session-id]")).toHaveLength(2);
      expect(within(sidebar).getByText("帮我排查登录问题")).toBeTruthy();
    });
  });

  it("在分组右键「在此分组中新建对话」及草稿态挂载目录/应用预设均不提前创建会话，发送消息时才透传 groupId", async () => {
    const now = "2026-11-27T00:00:00.000Z";
    const group: SessionGroup = { id: "grp-1", name: "研发任务", sortOrder: 0, createdAt: now, updatedAt: now };
    const existingSession: SessionSummary = {
      id: "sess-in-grp",
      title: "Grouped Chat",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      groupId: group.id,
      createdAt: now,
      updatedAt: now
    };
    const preset: EnvironmentPreset = {
      id: "preset-draft-1",
      name: "Plan Mode Env",
      workspaceRoots: ["/repo/sub"],
      connectorIds: [],
      permissionMode: "plan",
      createdAt: now
    };
    const createdBySend: SessionSummary = {
      id: "sess-grp-delayed",
      title: "Start grouped task",
      status: "idle",
      permissionMode: "plan",
      workspaceRoot: "/repo/custom",
      lastSeq: 0,
      groupId: group.id,
      createdAt: now,
      updatedAt: now
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.mount") {
        const rootPath = String(params?.rootPath ?? "/repo");
        return {
          hostLabel: "This computer",
          mode: "local",
          platform: "win32",
          workspaceRoots: [rootPath],
          activeRoot: rootPath,
          vncAvailable: false
        };
      }
      if (method === "workspace.tree" || method === "skills.list" || method === "memories.list") {
        return [];
      }
      if (method === "workspace.contextPreview") {
        return { usedTokens: 400, totalTokens: 128000, usedPercent: 0, categories: [] };
      }
      if (method === "session.create") return createdBySend;
      if (method === "session.get") {
        return { session: createdBySend, events: [], todos: [], diffs: [], artifacts: [] };
      }
      if (method === "session.send") return { runId: "run-grp-1", accepted: true };
      if (method === "session.list") return [createdBySend, existingSession];
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      sessions: [existingSession],
      sessionGroups: [group],
      presets: [preset],
      activeSessionId: existingSession.id,
      environment: {
        hostLabel: "This computer",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["/repo"],
        activeRoot: "/repo",
        vncAvailable: false
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const sidebar = screen.getByLabelText("左侧导航栏");
    fireEvent.contextMenu(within(sidebar).getByText("研发任务"), { clientX: 80, clientY: 160 });
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("在此分组中新建对话"));

    await waitFor(() => {
      expect(useHarnessStore.getState().activeSessionId).toBeNull();
      expect(screen.getByTestId("draft-session-group-hint").textContent).toContain("研发任务");
    });

    // 在草稿态应用预设并挂载自定义目录，均不触发 session.create
    await act(async () => {
      await useHarnessStore.getState().applyPreset(preset.id);
      await useHarnessStore.getState().mountFolder("/repo/custom");
    });
    expect(call).not.toHaveBeenCalledWith("session.create", expect.anything());
    expect(useHarnessStore.getState().pendingSessionPermissionMode).toBe("plan");
    expect(useHarnessStore.getState().pendingSessionWorkspaceRoot).toBe("/repo/custom");

    await act(async () => {
      await useHarnessStore.getState().sendMessage("Start grouped task");
    });
    expect(call).toHaveBeenCalledWith(
      "session.create",
      expect.objectContaining({
        title: "Start grouped task",
        groupId: group.id,
        permissionMode: "plan",
        workspaceRoot: "/repo/custom"
      })
    );
  });

  it("shows Git Worktree entry controls in any Git repo without mode switching and handles settings prefix & cleanup dialog (#105)", async () => {
    const worktreeSession: SessionSummary = {
      id: "sess-wt-ui",
      title: "Worktree Feature Task",
      status: "idle",
      permissionMode: "accept_edits",
      workspaceRoot: "/worktrees/sess-wt-ui",
      worktree: {
        path: "/worktrees/sess-wt-ui",
        branch: "feat/worktree-feature",
        repoRoot: "/repo",
        baseBranch: "main"
      },
      lastSeq: 0,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z"
    };

    const sessionList: SessionSummary[] = [worktreeSession];
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "settings.update") {
        const cur = useHarnessStore.getState().settings!;
        const nextWorktreePrefs = (
          params as { worktreePreferences?: HarnessSettings["worktreePreferences"] }
        )?.worktreePreferences;
        return {
          ...cur,
          worktreePreferences: {
            worktreeBranchPrefix:
              nextWorktreePrefs?.worktreeBranchPrefix ??
              cur.worktreePreferences?.worktreeBranchPrefix ??
              DEFAULT_WORKTREE_BRANCH_PREFIX,
            defaultUseWorktree:
              nextWorktreePrefs?.defaultUseWorktree ??
              cur.worktreePreferences?.defaultUseWorktree ??
              false
          }
        };
      }
      if (method === "session.list") {
        return [...sessionList];
      }
      if (method === "session.create") {
        const created: SessionSummary = {
          ...worktreeSession,
          id: "sess-wt-created",
          title: String(params?.title ?? "新对话")
        };
        sessionList.unshift(created);
        return created;
      }
      if (method === "session.get") {
        return {
          session: worktreeSession,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          environment: {
            hostLabel: "This computer",
            mode: "local",
            platform: "win32",
            workspaceRoots: [worktreeSession.worktree!.path],
            activeRoot: worktreeSession.worktree!.path,
            isGitRepo: true,
            gitRepoRoot: "/repo",
            gitBranch: worktreeSession.worktree!.branch,
            gitDirtyCount: 2,
            vncAvailable: false
          }
        };
      }
      if (method === "session.send") return { runId: "run-wt-1", accepted: true };
      if (method === "session.worktreeStatus") {
        return {
          bound: true,
          path: worktreeSession.worktree!.path,
          branch: worktreeSession.worktree!.branch,
          repoRoot: "/repo",
          baseBranch: "main",
          existsOnDisk: true,
          registeredInGit: true,
          dirty: true,
          dirtyCount: 2,
          unmergedCommits: 1,
          mergeCommand: "git checkout main && git merge --no-ff feat/worktree-feature"
        };
      }
      if (method === "session.delete") {
        return { deleted: true, worktreeRemoved: true };
      }
      if (method === "workspace.env") {
        return useHarnessStore.getState().environment;
      }
      if (method === "workspace.tree" || method === "skills.list" || method === "memories.list") {
        return [];
      }
      if (method === "workspace.contextPreview") {
        return { usedTokens: 200, totalTokens: 128000, usedPercent: 0, categories: [] };
      }
      return {};
    });

    const baseSettings: HarnessSettings = {
      activeModelId: "prov-mock::mock-echo-agent",
      providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::mock-echo-agent",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock",
          enabled: true,
          reasoningEffort: "medium",
          contextWindowTokens: 128000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: [],
      worktreePreferences: {
        worktreeBranchPrefix: DEFAULT_WORKTREE_BRANCH_PREFIX,
        defaultUseWorktree: false,
        defaultAllowRemoteControl: true
      }
    };

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      activeSessionId: null,
      pendingSessionUseWorktree: false,
      sessions: [worktreeSession],
      settings: baseSettings,
      environment: {
        hostLabel: "This computer",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["/tmp/non-git"],
        activeRoot: "/tmp/non-git",
        isGitRepo: false,
        vncAvailable: false
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 融合工作台不再渲染模式切换器，草稿态顶栏展示「新对话」
    expect(screen.queryByRole("tablist", { name: "工作模式" })).toBeNull();
    expect(screen.getByTestId("workbench-header-title").textContent).toBe("新对话");

    // 1. 非 Git 目录时隐藏独立 Git Worktree 入口（欢迎页不再渲染重复卡片）
    expect(screen.queryByTestId("new-session-worktree-toggle-bar")).toBeNull();
    expect(screen.queryByTestId("composer-worktree-toggle")).toBeNull();
    expect(screen.queryByTestId("sidebar-new-worktree-session-btn")).toBeNull();

    // 2. 挂载 Git 仓库后无需切换模式即自动在底栏展示 Worktree 开关
    await act(async () => {
      useHarnessStore.setState({
        environment: {
          hostLabel: "This computer",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["/repo"],
          activeRoot: "/repo",
          isGitRepo: true,
          gitRepoRoot: "/repo",
          gitBranch: "main",
          vncAvailable: false
        }
      });
    });
    expect(screen.queryByTestId("new-session-worktree-toggle-bar")).toBeNull();
    expect(screen.getByTestId("composer-worktree-toggle")).toBeTruthy();
    expect(screen.getByTestId("sidebar-new-worktree-session-btn")).toBeTruthy();

    // 3. 在底栏开启 Worktree 开关并发送首条消息，传递 useWorktree: true
    fireEvent.click(screen.getByTestId("composer-worktree-toggle"));
    expect(screen.getByTestId("composer-worktree-toggle").getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      await useHarnessStore.getState().sendMessage("Start parallel code task");
    });
    expect(call).toHaveBeenCalledWith(
      "session.create",
      expect.objectContaining({
        useWorktree: true
      })
    );

    // 4. 在设置「Git Worktree 隔离偏好」中校验非法前缀拦截并保存合法自定义前缀
    await act(async () => {
      useHarnessStore.getState().openSettings("worktree");
    });
    const prefixInput = screen.getByTestId("worktree-prefix-input");
    fireEvent.change(prefixInput, { target: { value: "../bad" } });
    expect(screen.getByTestId("worktree-prefix-error")).toBeTruthy();
    expect(
      (screen.getByTestId("save-worktree-preferences-btn") as HTMLButtonElement).disabled
    ).toBe(true);

    fireEvent.change(prefixInput, { target: { value: "feat" } });
    fireEvent.click(screen.getByTestId("default-worktree-toggle"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("save-worktree-preferences-btn"));
    });
    expect(call).toHaveBeenCalledWith("settings.update", {
      worktreePreferences: {
        worktreeBranchPrefix: "feat/",
        defaultUseWorktree: true,
        defaultAllowRemoteControl: true
      }
    });
    // 关闭设置弹窗并选中 Worktree 会话，校验顶栏标题更新及右侧栏 Worktree 卡片、删除确认安全守卫
    await act(async () => {
      useHarnessStore.getState().setModalOpen("settings", false);
      await useHarnessStore.getState().selectSession(worktreeSession.id, true);
    });
    expect(screen.getByTestId("workbench-header-title").textContent).toBe("Worktree Feature Task");
    expect(screen.getByTestId("environment-worktree-card")).toBeTruthy();
    expect(screen.getByTestId("environment-worktree-branch").textContent).toBe("feat/worktree-feature");
    expect(screen.getByTestId("environment-worktree-path").textContent).toBe("/worktrees/sess-wt-ui");
    expect(screen.getByTestId("composer-worktree-toggle").getAttribute("aria-checked")).toBe("true");
    expect((screen.getByTestId("composer-worktree-toggle") as HTMLButtonElement).disabled).toBe(true);

    // 触发删除 Worktree 会话 -> 弹窗显示 dirty 告警与合并命令并强制要求勾选风险确认
    const sidebar = screen.getByLabelText("左侧导航栏");
    fireEvent.click(within(sidebar).getByRole("button", { name: "对话操作：Worktree Feature Task" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("删除"));

    await waitFor(() => {
      expect(screen.getByTestId("worktree-cleanup-dialog")).toBeTruthy();
      expect(screen.getByTestId("worktree-dirty-warning")).toBeTruthy();
      expect(screen.getByTestId("worktree-unmerged-warning")).toBeTruthy();
      expect(screen.getByTestId("worktree-merge-guide")).toBeTruthy();
    });

    // 响应式断点切换（1440 -> 1024 -> 1440）不得卸载或销毁打开中的 WorktreeCleanupDialog
    const prevWidthDesc = Object.getOwnPropertyDescriptor(window, "innerWidth");
    const prevInnerWidth = window.innerWidth;
    try {
      await act(async () => {
        Object.defineProperty(window, "innerWidth", {
          configurable: true,
          writable: true,
          value: 1024
        });
        fireEvent(window, new Event("resize"));
      });
      expect(screen.getByTestId("worktree-cleanup-dialog")).toBeTruthy();
    } finally {
      await act(async () => {
        if (prevWidthDesc) {
          Object.defineProperty(window, "innerWidth", prevWidthDesc);
        } else {
          Object.defineProperty(window, "innerWidth", {
            configurable: true,
            writable: true,
            value: prevInnerWidth
          });
        }
        fireEvent(window, new Event("resize"));
      });
    }
    expect(screen.getByTestId("worktree-cleanup-dialog")).toBeTruthy();

    const confirmBtn = screen.getByTestId("worktree-cleanup-confirm-btn") as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId("worktree-delete-branch-checkbox"));
    fireEvent.click(screen.getByTestId("worktree-force-cleanup-checkbox"));
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(confirmBtn);
    });
    expect(call).toHaveBeenCalledWith("session.delete", {
      sessionId: worktreeSession.id,
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
  });
});

describe("桌面端多会话并行执行：新建对话不中止原运行中会话、保持防休眠、后台刷新及草稿物化隔离", () => {
  const realInit = useHarnessStore.getState().init;
  const realClient = useHarnessStore.getState().client;
  const realSyncLocal = useHarnessStore.getState().syncLocalDaemonRuntimeContext;

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useHarnessStore.setState({
      init: realInit,
      client: realClient,
      syncLocalDaemonRuntimeContext: realSyncLocal,
      platformBridge: null,
      executionMode: "local-daemon",
      connected: false,
      authStatus: "unauthenticated",
      activeSessionId: null,
      activeSessionStatus: "idle",
      activeEphemeralSession: null,
      sessions: [],
      messages: [],
      preventSleepEnabled: true,
      preventSleepActive: false,
      composerText: "",
      pendingAttachments: []
    });
  });

  it("运行中会话按 Escape 或点击新建对话并发起第二会话时不触发 session.abort，且保持防休眠并在后台刷新后释放", async () => {
    const now = new Date().toISOString();
    let s1Status: "running" | "idle" = "running";
    let s2Status: "running" | "idle" = "idle";
    const s1Summary: SessionSummary = {
      id: "sess-parallel-1",
      title: "后台运行会话 1",
      status: "running",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      modelId: "m-local-1",
      lastSeq: 2,
      createdAt: now,
      updatedAt: now
    };
    const s2Summary: SessionSummary = {
      id: "sess-parallel-2",
      title: "并行任务 2",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      modelId: "m-local-1",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    let s2Created = false;
    const setPreventSleep = vi.fn(async () => {});

    const rpcCall = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.create") {
        s2Created = true;
        return { ...s2Summary, title: String(params?.title || s2Summary.title) };
      }
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "");
        const target = sid === s2Summary.id ? { ...s2Summary, status: s2Status } : { ...s1Summary, status: s1Status };
        return {
          session: target,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          checkpoints: [],
          environment: {
            mode: "local",
            hostLabel: "本机",
            platform: "win32",
            workspaceRoots: ["/repo"],
            activeRoot: "/repo",
            isGitRepo: false,
            vncAvailable: false
          }
        };
      }
      if (method === "session.send") {
        if (params?.sessionId === s2Summary.id) {
          s2Status = "running";
        }
        return { runId: "run-s2", accepted: true };
      }
      if (method === "session.list") {
        return [
          ...(s2Created ? [{ ...s2Summary, status: s2Status }] : []),
          { ...s1Summary, status: s1Status }
        ];
      }
      if (method === "workspace.contextPreview") {
        return {
          usedTokens: 0,
          totalTokens: 128_000,
          autocompactThresholdTokens: 100_000,
          categories: []
        };
      }
      if (method === "trace.listRuns") {
        return { runs: [] };
      }
      if (method === "session.abort" || method === "session.delete") {
        throw new Error(`Unexpected termination RPC: ${method}`);
      }
      return {};
    });

    const mockClient = {
      call: rpcCall,
      subscribe: vi.fn(() => () => {}),
      sendKeepaliveRpc: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310"
    };

    const desktopBridge = createBrowserPlatformBridge({
      isDesktop: true,
      platform: "windows",
      runtimeMode: "local-daemon",
      requireControlCenterAuth: false,
      localDaemonUrl: "http://127.0.0.1:14310",
      defaultServerUrl: "http://127.0.0.1:14310",
      setPreventSleep
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      syncLocalDaemonRuntimeContext: vi.fn(async () => {}),
      client: mockClient as never,
      platformBridge: desktopBridge,
      executionMode: "local-daemon",
      connected: true,
      authStatus: "authenticated",
      preventSleepEnabled: true,
      leftSidebarOpen: true,
      activeSessionId: s1Summary.id,
      activeSessionStatus: "running",
      sessions: [s1Summary],
      settings: {
        activeModelId: "m-local-1",
        permissionMode: "auto",
        providers: [{ id: "p-1", name: "OpenAI", type: "openai", enabled: true }],
        models: [
          {
            id: "m-local-1",
            providerId: "p-1",
            provider: "openai",
            model: "gpt-4o-mini",
            label: "GPT-4o Mini",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    render(
      <ContextMenuProvider>
        <WorkbenchLayout platformBridge={desktopBridge} />
      </ContextMenuProvider>
    );

    expect(setPreventSleep).toHaveBeenCalledWith(true, "Tracking Harness agent task running");
    setPreventSleep.mockClear();

    // 1. 运行中在聚焦输入框内按 Escape 不得触发 session.abort
    const composerInput = screen.getByTestId("composer-input");
    fireEvent.keyDown(composerInput, { key: "Escape" });
    expect(rpcCall).not.toHaveBeenCalledWith("session.abort", expect.anything());

    // 2. 点击侧栏「新建对话」切入新草稿：原 S1 不被终止，且防休眠锁因后台仍有运行中的本地会话而保持开启
    fireEvent.click(screen.getByText("新建对话"));
    await waitFor(() => {
      expect(useHarnessStore.getState().activeSessionId).toBeNull();
    });
    expect(rpcCall).not.toHaveBeenCalledWith("session.abort", expect.anything());
    expect(rpcCall).not.toHaveBeenCalledWith("session.delete", expect.anything());
    expect(setPreventSleep).not.toHaveBeenCalledWith(false, undefined);
    expect(useHarnessStore.getState().preventSleepActive).toBe(true);

    // 3. 在新草稿发起第二会话 S2：与 S1 并行运行
    await act(async () => {
      const ok = await useHarnessStore.getState().sendMessage("并行任务 2");
      expect(ok).toBe(true);
    });
    expect(useHarnessStore.getState().activeSessionId).toBe(s2Summary.id);
    expect(rpcCall).toHaveBeenCalledWith(
      "session.send",
      expect.objectContaining({ sessionId: s2Summary.id, content: "并行任务 2" })
    );
    expect(rpcCall).not.toHaveBeenCalledWith("session.abort", expect.anything());
    expect(useHarnessStore.getState().sessions.find((s) => s.id === s1Summary.id)?.status).toBe("running");

    // 4. S1 与 S2 在后台均完成后，窗口聚焦触发 local-daemon 后台状态同步并释放防休眠锁
    s1Status = "idle";
    s2Status = "idle";
    fireEvent(window, new Event("focus"));
    await waitFor(() => {
      expect(useHarnessStore.getState().sessions.find((s) => s.id === s1Summary.id)?.status).toBe("idle");
      expect(useHarnessStore.getState().preventSleepActive).toBe(false);
    });
    expect(setPreventSleep).toHaveBeenCalledWith(false, undefined);
  });

  it("草稿 session.create 在途期间点击新建对话并发起第二会话，互不劫持且分别并行创建并发送", async () => {
    const now = new Date().toISOString();
    let resolveFirstCreate!: (sess: SessionSummary) => void;
    const firstCreatePromise = new Promise<SessionSummary>((resolve) => {
      resolveFirstCreate = resolve;
    });

    const createdS1: SessionSummary = {
      id: "sess-race-1",
      title: "任务一",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      modelId: "m-local-1",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const createdS2: SessionSummary = {
      id: "sess-race-2",
      title: "任务二",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      modelId: "m-local-1",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };

    let createCount = 0;
    const rpcCall = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.create") {
        createCount += 1;
        if (createCount === 1) {
          return firstCreatePromise;
        }
        return createdS2;
      }
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "");
        const target = sid === createdS1.id ? createdS1 : createdS2;
        return {
          session: target,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          checkpoints: []
        };
      }
      if (method === "session.send") {
        return { runId: `run-${String(params?.sessionId)}`, accepted: true };
      }
      if (method === "session.list") {
        return [
          { ...createdS2, status: "running" as const },
          { ...createdS1, status: "running" as const }
        ];
      }
      if (method === "workspace.contextPreview") {
        return { usedTokens: 0, totalTokens: 128_000, autocompactThresholdTokens: 100_000, categories: [] };
      }
      if (method === "trace.listRuns") {
        return { runs: [] };
      }
      return {};
    });

    const mockClient = {
      call: rpcCall,
      subscribe: vi.fn(() => () => {}),
      sendKeepaliveRpc: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310"
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      syncLocalDaemonRuntimeContext: vi.fn(async () => {}),
      client: mockClient as never,
      executionMode: "local-daemon",
      connected: true,
      activeSessionId: null,
      activeSessionStatus: "idle",
      sessions: [],
      settings: {
        activeModelId: "m-local-1",
        permissionMode: "auto",
        providers: [{ id: "p-1", name: "OpenAI", type: "openai", enabled: true }],
        models: [
          {
            id: "m-local-1",
            providerId: "p-1",
            provider: "openai",
            model: "gpt-4o-mini",
            label: "GPT-4o Mini",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    // 1. 从空草稿发起任务一（session.create 暂未返回）
    const send1Promise = useHarnessStore.getState().sendMessage("任务一");
    await waitFor(() => {
      expect(createCount).toBe(1);
    });

    // 2. 立即点击新建对话并发起任务二
    await useHarnessStore.getState().createNewSession();
    const ok2 = await useHarnessStore.getState().sendMessage("任务二");
    expect(ok2).toBe(true);
    expect(createCount).toBe(2);
    expect(useHarnessStore.getState().activeSessionId).toBe(createdS2.id);

    // 3. 任务一的 session.create 返回：应在后台继续发送任务一，但不得抢回当前视图焦点
    resolveFirstCreate(createdS1);
    const ok1 = await send1Promise;
    expect(ok1).toBe(true);
    expect(useHarnessStore.getState().activeSessionId).toBe(createdS2.id);
    expect(rpcCall).toHaveBeenCalledWith(
      "session.send",
      expect.objectContaining({ sessionId: createdS1.id, content: "任务一" })
    );
    expect(rpcCall).toHaveBeenCalledWith(
      "session.send",
      expect.objectContaining({ sessionId: createdS2.id, content: "任务二" })
    );
    expect(rpcCall).not.toHaveBeenCalledWith("session.abort", expect.anything());
  });

  it("桌面端在非默认工作目录新建并直接发起对话时保留当前工作目录而不跳变为守护进程默认目录", async () => {
    const now = "2026-12-08T10:00:00.000Z";
    const daemonDefaultRoot = "D:/daemon-default";
    const projectAlphaRoot = "D:/work/project-alpha";
    const existingAlphaSession: SessionSummary = {
      id: "sess-alpha-existing",
      title: "Alpha 旧对话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: projectAlphaRoot,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const sessionsById = new Map<string, SessionSummary>([[existingAlphaSession.id, existingAlphaSession]]);

    const makeEnv = (root: string) => ({
      hostLabel: "本机",
      mode: "local" as const,
      platform: "win32 (x64)",
      workspaceRoots: [root],
      activeRoot: root,
      isGitRepo: true,
      gitRepoRoot: root,
      gitBranch: "main",
      vncAvailable: false
    });

    const rpcCall = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.create") {
        const p = (params ?? {}) as { title?: string; workspaceRoot?: string };
        // 模拟守护进程全局变量仍停留在 daemonDefaultRoot 的场景：若未传 workspaceRoot 则会退回默认目录
        const actualRoot = p.workspaceRoot || daemonDefaultRoot;
        const created: SessionSummary = {
          id: "sess-alpha-new",
          title: p.title || "新对话",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: actualRoot,
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        };
        sessionsById.set(created.id, created);
        return created;
      }
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "");
        const sess = sessionsById.get(sid) ?? existingAlphaSession;
        return {
          session: sess,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          environment: makeEnv(sess.workspaceRoot)
        };
      }
      if (method === "session.send") return { runId: "run-alpha-1", accepted: true };
      if (method === "session.list") return Array.from(sessionsById.values());
      if (method === "workspace.env") {
        const sid = typeof params?.sessionId === "string" ? params.sessionId : undefined;
        const sess = sid ? sessionsById.get(sid) : undefined;
        return makeEnv(sess?.workspaceRoot ?? daemonDefaultRoot);
      }
      if (method === "workspace.contextPreview") {
        return { usedTokens: 200, totalTokens: 128000, usedPercent: 0, categories: [] };
      }
      if (method === "workspace.tree" || method === "skills.list" || method === "memories.list") {
        return [];
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: rpcCall,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "local-daemon",
      sessions: [existingAlphaSession],
      activeSessionId: existingAlphaSession.id,
      environment: makeEnv(projectAlphaRoot),
      settings: {
        activeModelId: "m-1",
        permissionMode: "auto",
        providers: [{ id: "p-1", name: "OpenAI", type: "openai", enabled: true }],
        models: [
          {
            id: "m-1",
            providerId: "p-1",
            provider: "openai",
            model: "gpt-4o-mini",
            label: "GPT-4o Mini",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    const bridge = createBrowserPlatformBridge({
      isDesktop: true,
      runtimeMode: "local-daemon",
      platform: "windows"
    });
    render(<WorkbenchLayout platformBridge={bridge} />);

    expect(screen.getByTestId("composer-workspace-btn").textContent).toContain("project-alpha");

    await act(async () => {
      await useHarnessStore.getState().createNewSession();
    });
    expect(useHarnessStore.getState().activeSessionId).toBeNull();
    expect(useHarnessStore.getState().pendingSessionWorkspaceRoot).toBe(projectAlphaRoot);
    expect(screen.getByTestId("composer-workspace-btn").textContent).toContain("project-alpha");

    await act(async () => {
      await useHarnessStore.getState().sendMessage("在 project-alpha 直接发起对话");
    });

    expect(rpcCall).toHaveBeenCalledWith(
      "session.create",
      expect.objectContaining({
        workspaceRoot: projectAlphaRoot
      })
    );
    expect(useHarnessStore.getState().environment?.activeRoot).toBe(projectAlphaRoot);
    expect(screen.getByTestId("composer-workspace-btn").textContent).toContain("project-alpha");
  });

  it("本地草稿态即使 pendingSessionWorkspaceRoot 为空也会携带 environment.activeRoot，而云端沙箱不透传本地路径", async () => {
    const now = "2026-12-08T10:05:00.000Z";
    const localRoot = "D:/work/local-only";
    const rpcCall = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.create") {
        const p = (params ?? {}) as { workspaceRoot?: string };
        return {
          id: p.workspaceRoot ? "sess-local-1" : "sess-cloud-1",
          title: "测试",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: p.workspaceRoot ?? "/workspace",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        };
      }
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "");
        const root = sid === "sess-local-1" ? localRoot : "/workspace";
        return {
          session: {
            id: sid,
            title: "测试",
            status: "idle",
            permissionMode: "auto",
            workspaceRoot: root,
            lastSeq: 0,
            createdAt: now,
            updatedAt: now
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          environment: {
            hostLabel: sid === "sess-local-1" ? "本机" : "云端沙箱",
            mode: sid === "sess-local-1" ? "local" : "sandbox",
            platform: "win32",
            workspaceRoots: [root],
            activeRoot: root,
            vncAvailable: false
          }
        };
      }
      if (method === "session.send") return { runId: "run-1", accepted: true };
      if (method === "session.list") return [];
      return {};
    });

    const baseSettings: HarnessSettings = {
      activeModelId: "m-1",
      permissionMode: "auto",
      providers: [{ id: "p-1", name: "OpenAI", type: "openai", enabled: true }],
      models: [
        {
          id: "m-1",
          providerId: "p-1",
          provider: "openai",
          model: "gpt-4o-mini",
          label: "GPT-4o Mini",
          enabled: true,
          reasoningEffort: "medium",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      systemInstructions: "",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    // 1. 本地草稿态 pendingSessionWorkspaceRoot 为 null 时，应兜底传递 environment.activeRoot
    useHarnessStore.setState({
      client: {
        call: rpcCall,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      connected: true,
      executionMode: "local-daemon",
      activeSessionId: null,
      pendingSessionWorkspaceRoot: null,
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32",
        workspaceRoots: [localRoot],
        activeRoot: localRoot,
        vncAvailable: false
      },
      settings: baseSettings
    });

    await useHarnessStore.getState().sendMessage("本地直接发送");
    expect(rpcCall).toHaveBeenCalledWith(
      "session.create",
      expect.objectContaining({ workspaceRoot: localRoot })
    );

    // 2. 已登录云端沙箱模式下，不向 session.create 透传 workspaceRoot
    rpcCall.mockClear();
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      activeSessionId: null,
      pendingSessionWorkspaceRoot: null,
      environment: {
        hostLabel: "Cloud Sandbox",
        mode: "sandbox",
        platform: "linux",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: false
      }
    });

    await useHarnessStore.getState().sendMessage("云端直接发送");
    const cloudCreateCall = rpcCall.mock.calls.find(([m]) => m === "session.create");
    expect(cloudCreateCall).toBeTruthy();
    expect(cloudCreateCall?.[1]).not.toHaveProperty("workspaceRoot");
  });

  it("从 Worktree 会话点击新建对话时还原并继承所属主仓库而非守护进程默认目录", async () => {
    const now = "2026-12-08T10:10:00.000Z";
    const daemonDefaultRoot = "D:/daemon-default";
    const repoRoot = "D:/work/repo-main";
    const wtPath = "D:/work/worktrees/wt-99";
    const wtSession: SessionSummary = {
      id: "sess-wt-99",
      title: "Worktree 会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: wtPath,
      worktree: {
        path: wtPath,
        branch: "th/feat-99",
        repoRoot,
        baseBranch: "main"
      },
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };

    const rpcCall = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.mount") {
        const rootPath = String(params?.rootPath ?? daemonDefaultRoot);
        return {
          hostLabel: "本机",
          mode: "local",
          platform: "win32",
          workspaceRoots: [rootPath],
          activeRoot: rootPath,
          isGitRepo: true,
          gitRepoRoot: rootPath,
          gitBranch: "main",
          vncAvailable: false
        };
      }
      if (method === "workspace.env") {
        return {
          hostLabel: "本机",
          mode: "local",
          platform: "win32",
          workspaceRoots: [daemonDefaultRoot],
          activeRoot: daemonDefaultRoot,
          isGitRepo: false,
          vncAvailable: false
        };
      }
      if (method === "session.create") {
        const p = (params ?? {}) as { workspaceRoot?: string };
        return {
          id: "sess-after-wt",
          title: "新对话",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: p.workspaceRoot ?? daemonDefaultRoot,
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        };
      }
      if (method === "session.get") {
        return {
          session: {
            id: "sess-after-wt",
            title: "新对话",
            status: "idle",
            permissionMode: "auto",
            workspaceRoot: repoRoot,
            lastSeq: 0,
            createdAt: now,
            updatedAt: now
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          environment: {
            hostLabel: "本机",
            mode: "local",
            platform: "win32",
            workspaceRoots: [repoRoot],
            activeRoot: repoRoot,
            isGitRepo: true,
            gitRepoRoot: repoRoot,
            gitBranch: "main",
            vncAvailable: false
          }
        };
      }
      if (method === "session.send") return { runId: "run-wt-next", accepted: true };
      if (method === "session.list") return [wtSession];
      if (method === "workspace.contextPreview") {
        return { usedTokens: 200, totalTokens: 128000, usedPercent: 0, categories: [] };
      }
      if (method === "workspace.tree" || method === "skills.list" || method === "memories.list") {
        return [];
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: rpcCall,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      connected: true,
      executionMode: "local-daemon",
      sessions: [wtSession],
      activeSessionId: wtSession.id,
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32",
        workspaceRoots: [wtPath],
        activeRoot: wtPath,
        isGitRepo: true,
        gitRepoRoot: repoRoot,
        gitBranch: "th/feat-99",
        vncAvailable: false
      },
      settings: {
        activeModelId: "m-1",
        permissionMode: "auto",
        providers: [{ id: "p-1", name: "OpenAI", type: "openai", enabled: true }],
        models: [
          {
            id: "m-1",
            providerId: "p-1",
            provider: "openai",
            model: "gpt-4o-mini",
            label: "GPT-4o Mini",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    await useHarnessStore.getState().createNewSession();

    expect(rpcCall).toHaveBeenCalledWith("workspace.mount", { rootPath: repoRoot });
    expect(useHarnessStore.getState().environment?.activeRoot).toBe(repoRoot);
    expect(useHarnessStore.getState().pendingSessionWorkspaceRoot).toBe(repoRoot);

    await useHarnessStore.getState().sendMessage("基于主仓库继续");
    expect(rpcCall).toHaveBeenCalledWith(
      "session.create",
      expect.objectContaining({ workspaceRoot: repoRoot })
    );
  });

  it("init() 在途期间并发调用 mountFolder 时，init() 完成后不覆写已切换的工作目录", async () => {
    const oldDefaultRoot = "D:/daemon-default";
    const mountedRoot = "D:/work/user-picked";

    let resolveWorkspaceEnv!: (val: unknown) => void;
    const workspaceEnvPromise = new Promise((resolve) => {
      resolveWorkspaceEnv = resolve;
    });

    const baseSettings: HarnessSettings = {
      activeModelId: "m-1",
      permissionMode: "auto",
      providers: [],
      models: [],
      systemInstructions: "",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    vi.spyOn(HarnessRpcClient.prototype, "call").mockImplementation((async (
      method: string,
      params?: Record<string, unknown>
    ) => {
      if (method === "workspace.env") return workspaceEnvPromise;
      if (method === "workspace.mount") {
        const rootPath = String(params?.rootPath ?? mountedRoot);
        return {
          hostLabel: "本机",
          mode: "local",
          platform: "win32",
          workspaceRoots: [rootPath],
          activeRoot: rootPath,
          vncAvailable: false
        };
      }
      if (method === "settings.get") return baseSettings;
      if (method === "workspace.contextPreview") {
        return { usedTokens: 100, totalTokens: 128000, usedPercent: 0, categories: [] };
      }
      return [];
    }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    useHarnessStore.setState({
      init: REAL_INIT,
      executionMode: "local-daemon",
      sessions: [],
      activeSessionId: null
    });

    const initPromise = useHarnessStore.getState().init("http://127.0.0.1:19992");
    await Promise.resolve();

    await useHarnessStore.getState().mountFolder(mountedRoot);
    expect(useHarnessStore.getState().environment?.activeRoot).toBe(mountedRoot);

    resolveWorkspaceEnv({
      hostLabel: "本机",
      mode: "local",
      platform: "win32",
      workspaceRoots: [oldDefaultRoot],
      activeRoot: oldDefaultRoot,
      vncAvailable: false
    });
    await initPromise;

    expect(useHarnessStore.getState().environment?.activeRoot).toBe(mountedRoot);
    expect(useHarnessStore.getState().pendingSessionWorkspaceRoot).toBe(mountedRoot);
  });
});
