// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { type SessionSummary } from "@tracking-harness/protocol";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { RightInspector } from "../components/RightInspector.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { SettingsModal } from "../components/Modals.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { defaultBridge, baseSettings, registerCloudBotWorkbenchHooks } from "./helpers/cloud-bot-workbench-helpers.js";

registerCloudBotWorkbenchHooks();

describe("cloud bot sidebar, sections, context menus & contacts UI", () => {
  it("hides all bot and group entry points in local-daemon mode, and allows creating bot only from manual sidebar entry in cloud mode", () => {
    const { rerender } = render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    // 本机模式下不出现通讯录 / 新建 Bot / 建群入口及云端分段
    expect(screen.queryByTestId("sidebar-cloud-im-create-btn")).toBeNull();
    expect(screen.queryByTestId("sidebar-contacts-btn")).toBeNull();
    expect(screen.queryByTestId("sidebar-new-bot-btn")).toBeNull();
    expect(screen.queryByTestId("sidebar-cloud-direct-im-section")).toBeNull();
    expect(screen.queryByTestId("sidebar-cloud-bots-section")).toBeNull();
    expect(screen.queryByTestId("sidebar-cloud-groups-section")).toBeNull();
    expect(screen.queryByTestId("sidebar-cloud-chats-section")).toBeNull();
    expect(screen.queryByTestId("sidebar-bots-section-add-btn")).toBeNull();
    expect(screen.queryByTestId("sidebar-group-chats-section-add-btn")).toBeNull();

    // 云端模式下保留独立的新建 Bot 与发起群聊入口，设置弹窗与普通对话头部不放创建入口
    useHarnessStore.setState({
      executionMode: "cloud",
      settingsModalOpen: true,
      sessions: [
        {
          id: "sess_direct_1",
          title: "普通对话",
          kind: "direct",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "",
          lastSeq: 2,
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:05:00.000Z"
        }
      ],
      activeSessionId: "sess_direct_1",
      messages: [
        {
          id: "msg_u1",
          role: "user",
          text: "你好",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: "2026-12-02T10:00:00.000Z",
          isStreaming: false
        }
      ],
      settings: baseSettings,
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {})
    });
    rerender(
      <ContextMenuProvider>
        <WorkbenchLayout platformBridge={defaultBridge} />
        <SettingsModal />
      </ContextMenuProvider>
    );

    expect(screen.queryByTestId("sidebar-cloud-im-create-btn")).toBeNull();
    expect(screen.queryByTestId("sidebar-new-bot-btn")).toBeNull();
    expect(screen.getByTestId("sidebar-contacts-btn")).toBeTruthy();
    const botsSection = screen.getByTestId("sidebar-cloud-bots-section");
    const botAddBtn = within(botsSection).getByTestId("sidebar-bots-section-add-btn");
    const groupAddBtn = screen.getByTestId("sidebar-group-chats-section-add-btn");
    expect(botAddBtn).toBeTruthy();
    expect(botAddBtn.textContent?.trim()).toBe("");
    expect(botAddBtn.getAttribute("aria-label")).toBe("新建 Bot");
    expect(botAddBtn.getAttribute("title")).toBe("新建 Bot");
    expect(groupAddBtn).toBeTruthy();
    expect(botAddBtn.className).not.toContain("opacity-0");
    expect(groupAddBtn.className).not.toContain("opacity-0");
    expect(screen.queryByTestId("header-draft-bot-btn")).toBeNull();
    expect(screen.queryByTestId("inline-bot-draft-card")).toBeNull();
    expect(screen.queryByText("创建 Bot")).toBeNull();
    expect(screen.getByLabelText("当前模型")).toBeTruthy();
  });

  it("renders bot_dm and group session rows with only name and latest message preview (no status badges or sync tags)", () => {
    const dmSession: SessionSummary = {
      id: "sess_bot_dm_1",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      lastMessagePreview: "已整理好本周重点进展",
      status: "running",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 4,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:05:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_1",
      title: "发布协同群",
      kind: "group",
      lastMessagePreview: "发布助手：今晚窗口一切正常",
      participants: [
        { type: "user", id: "u1", name: "张三" },
        { type: "bot", id: "bot_2", name: "发布助手" }
      ],
      status: "awaiting_approval",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 6,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:06:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      sessions: [grpSession, dmSession],
      activeSessionId: dmSession.id,
      cloudSyncStatus: "error",
      cloudSyncError: "network error"
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
        <RightInspector platformBridge={defaultBridge} />
      </ContextMenuProvider>
    );

    // 侧栏显示名字与最近一句，不显示运行中聚合区、运行状态胶囊、同步状态提示
    expect(screen.getByText("周报助手")).toBeTruthy();
    expect(screen.getByTestId("im-session-preview-sess_bot_dm_1").textContent).toBe(
      "已整理好本周重点进展"
    );
    expect(screen.getByTestId("im-session-preview-sess_grp_1").textContent).toBe(
      "发布助手：今晚窗口一切正常"
    );
    expect(screen.queryByTestId("sidebar-running-sessions")).toBeNull();
    expect(screen.queryByTestId("session-status-badge-sess_bot_dm_1")).toBeNull();
    expect(screen.queryByTestId("session-status-badge-sess_grp_1")).toBeNull();
    expect(screen.queryByTestId("session-sync-meta")).toBeNull();

    // 右侧检查器在 Bot 会话下不显示内置浏览器 / noVNC 虚拟桌面按钮
    expect(screen.queryByTitle("打开/关闭内置浏览器 / noVNC")).toBeNull();
  });

  it("groups cloud sessions into Bots, 群聊, and 聊天 sections with preview limits, expand/collapse toggles, quick create buttons, and preserves date groups in local mode", () => {
    const nowIso = new Date().toISOString();
    const makeBotSession = (idx: number, isUnread = false): SessionSummary => ({
      id: `sess_bot_${idx}`,
      title: `机器人-${idx}`,
      kind: "bot_dm",
      botId: `bot_${idx}`,
      lastMessagePreview: `来自机器人-${idx} 的回复`,
      isUnread,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    });
    const makeGroupSession = (idx: number): SessionSummary => ({
      id: `sess_grp_${idx}`,
      title: `协作群-${idx}`,
      kind: "group",
      lastMessagePreview: `协作群-${idx} 最新消息`,
      participants: [{ type: "bot", id: "bot_1", name: "机器人-1" }],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    });
    const makeDirectSession = (idx: number): SessionSummary => ({
      id: `sess_chat_${idx}`,
      title: `普通聊天-${idx}`,
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    });

    const botSessions = [
      makeBotSession(1, true),
      makeBotSession(2),
      makeBotSession(3),
      makeBotSession(4),
      makeBotSession(5),
      makeBotSession(6)
    ];
    const groupSessions = [
      makeGroupSession(1),
      makeGroupSession(2),
      makeGroupSession(3),
      makeGroupSession(4)
    ];
    const directSessions = [
      makeDirectSession(1),
      makeDirectSession(2),
      makeDirectSession(3),
      makeDirectSession(4),
      makeDirectSession(5),
      makeDirectSession(6)
    ];

    useHarnessStore.setState({
      executionMode: "cloud",
      sessions: [...botSessions, ...groupSessions, ...directSessions],
      sessionGroups: [
        {
          id: "grp_custom_1",
          name: "架构专项",
          sortOrder: 0,
          createdAt: nowIso,
          updatedAt: nowIso
        }
      ]
    });

    const { rerender } = render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    const botsSection = screen.getByTestId("sidebar-cloud-bots-section");
    const groupsSection = screen.getByTestId("sidebar-cloud-groups-section");
    const chatsSection = screen.getByTestId("sidebar-cloud-chats-section");

    // 1) 云端模式下不再按日期标题（今天）分组，Bots、群聊和聊天独立分段，自定义会话分组归入聊天段，Bot 未读标记保留
    expect(screen.queryByText("今天")).toBeNull();
    expect(screen.queryByTestId("sidebar-new-bot-btn")).toBeNull();
    expect(within(botsSection).getByLabelText("未读")).toBeTruthy();
    expect(within(chatsSection).getByTestId("sidebar-session-group-grp_custom_1")).toBeTruthy();
    expect(within(chatsSection).getByText("架构专项")).toBeTruthy();
    expect(within(chatsSection).queryByText("暂无对话")).toBeNull();
    expect(within(botsSection).getByTestId("sidebar-bots-section-add-btn").className).not.toContain("opacity-0");
    expect(within(groupsSection).getByTestId("sidebar-group-chats-section-add-btn").className).not.toContain("opacity-0");

    // 2) 默认预览截断：Bots 5 条、群聊 3 条、聊天 5 条
    expect(within(botsSection).getByText("机器人-1")).toBeTruthy();
    expect(within(botsSection).getByText("机器人-5")).toBeTruthy();
    expect(within(botsSection).queryByText("机器人-6")).toBeNull();
    expect(within(groupsSection).getByText("协作群-1")).toBeTruthy();
    expect(within(groupsSection).getByText("协作群-3")).toBeTruthy();
    expect(within(groupsSection).queryByText("协作群-4")).toBeNull();
    expect(within(chatsSection).getByText("普通聊天-1")).toBeTruthy();
    expect(within(chatsSection).getByText("普通聊天-5")).toBeTruthy();
    expect(within(chatsSection).queryByText("普通聊天-6")).toBeNull();

    // 3) 点击展开 / 收起按钮可切换完整列表
    const botsExpandBtn = screen.getByTestId("sidebar-bots-expand-btn");
    expect(botsExpandBtn.textContent).toBe("展开");
    fireEvent.click(botsExpandBtn);
    expect(within(botsSection).getByText("机器人-6")).toBeTruthy();
    expect(botsExpandBtn.textContent).toBe("收起");
    fireEvent.click(botsExpandBtn);
    expect(within(botsSection).queryByText("机器人-6")).toBeNull();

    const botsToggle = within(botsSection).getByRole("button", { name: "Bots" });
    expect(botsToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(botsToggle);
    expect(botsToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(botsSection).queryByText("机器人-1")).toBeNull();
    expect(within(groupsSection).getByText("协作群-1")).toBeTruthy();
    fireEvent.click(botsToggle);
    expect(within(botsSection).getByText("机器人-1")).toBeTruthy();

    const groupsExpandBtn = screen.getByTestId("sidebar-group-chats-expand-btn");
    fireEvent.click(groupsExpandBtn);
    expect(within(groupsSection).getByText("协作群-4")).toBeTruthy();
    expect(groupsExpandBtn.textContent).toBe("收起");
    fireEvent.click(groupsExpandBtn);
    expect(within(groupsSection).queryByText("协作群-4")).toBeNull();

    const chatsExpandBtn = screen.getByTestId("sidebar-chats-expand-btn");
    fireEvent.click(chatsExpandBtn);
    expect(within(chatsSection).getByText("普通聊天-6")).toBeTruthy();
    expect(chatsExpandBtn.textContent).toBe("收起");
    fireEvent.click(chatsExpandBtn);
    expect(within(chatsSection).queryByText("普通聊天-6")).toBeNull();

    // 4) Bots 分组 + 按钮与群聊 + 按钮可直接打开创建 Bot / 发起群聊弹窗，且不误触分组折叠
    fireEvent.click(within(botsSection).getByTestId("sidebar-bots-section-add-btn"));
    expect(botsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("create-bot-dialog-form")).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("create-bot-dialog-form")).getByText("取消"));
    expect(screen.queryByTestId("create-bot-dialog-form")).toBeNull();

    fireEvent.click(screen.getByTestId("sidebar-group-chats-section-add-btn"));
    expect(screen.getByTestId("create-group-dialog-form")).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("create-group-dialog-form")).getByText("取消"));
    expect(screen.queryByTestId("create-group-dialog-form")).toBeNull();

    // 5) 切回本机模式时恢复时间轴分组，不再显示云端分组容器与通讯录/新建 Bot 入口
    useHarnessStore.setState({
      executionMode: "local-daemon",
      sessions: [makeDirectSession(1), makeDirectSession(6)]
    });
    rerender(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    expect(screen.queryByTestId("sidebar-contacts-btn")).toBeNull();
    expect(screen.queryByTestId("sidebar-new-bot-btn")).toBeNull();
    expect(screen.queryByTestId("sidebar-bots-section-add-btn")).toBeNull();
    expect(screen.queryByTestId("sidebar-cloud-direct-im-section")).toBeNull();
    expect(screen.queryByTestId("sidebar-cloud-bots-section")).toBeNull();
    expect(screen.queryByTestId("sidebar-cloud-groups-section")).toBeNull();
    expect(screen.queryByTestId("sidebar-cloud-chats-section")).toBeNull();
    expect(screen.getByText("今天")).toBeTruthy();
  });

  it("excludes move-to-group and new-group from bot_dm/group context menus, allows removing legacy misgrouped IM sessions, and preserves direct grouping (#270)", async () => {
    const nowIso = new Date().toISOString();
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.update") {
        const target = useHarnessStore.getState().sessions.find((s) => s.id === params?.sessionId);
        return {
          ...target,
          groupId: params?.groupId === null ? undefined : (params?.groupId as string | undefined)
        };
      }
      return { ok: true };
    });

    const dmNormal: SessionSummary = {
      id: "sess_dm_270",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const grpNormal: SessionSummary = {
      id: "sess_grp_270",
      title: "版本发布群",
      kind: "group",
      participants: [{ type: "bot", id: "bot_1", name: "周报助手" }],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const legacyMisgroupedDm: SessionSummary = {
      id: "sess_dm_legacy_270",
      title: "历史误分组 Bot",
      kind: "bot_dm",
      botId: "bot_2",
      groupId: "grp_folder_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const directSess: SessionSummary = {
      id: "sess_direct_270",
      title: "个人代码任务",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      sessions: [dmNormal, grpNormal, legacyMisgroupedDm, directSess],
      sessionGroups: [
        {
          id: "grp_folder_1",
          name: "个人专项",
          sortOrder: 0,
          createdAt: nowIso,
          updatedAt: nowIso
        }
      ],
      activeSessionId: legacyMisgroupedDm.id,
      settings: baseSettings,
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    try {
      render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      // 1) 已误入会话分组的 IM 会话打开后仍为即时通讯对话（不展示右侧检查器）
      expect(screen.queryByRole("complementary", { name: "右侧检查器" })).toBeNull();

      // 2) 普通 bot_dm 右键菜单不含「重命名」，group 仍保留「重命名」，两者均不出现「移动到分组」「+ 新建分组...」(#270/#317)
      for (const [sid, expectRename] of [
        [dmNormal.id, false],
        [grpNormal.id, true]
      ] as const) {
        const row = document.querySelector(`[data-session-id="${sid}"]`) as HTMLElement;
        expect(row).toBeTruthy();
        fireEvent.contextMenu(row);
        const menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
        expect(menu).toBeTruthy();
        if (expectRename) {
          expect(within(menu).getByText("重命名")).toBeTruthy();
        } else {
          expect(within(menu).queryByText("重命名")).toBeNull();
        }
        expect(within(menu).queryByText("移动到分组")).toBeNull();
        expect(within(menu).queryByText("+ 新建分组...")).toBeNull();
        expect(within(menu).queryByText("移出分组")).toBeNull();
        fireEvent.keyDown(window, { key: "Escape" });
      }

      // 3) Store 拦截对 IM 会话加入分组，不发 RPC
      await useHarnessStore.getState().moveSessionToGroup(dmNormal.id, "grp_folder_1");
      await useHarnessStore.getState().moveSessionToGroup(grpNormal.id, "grp_folder_1");
      expect(callSpy).not.toHaveBeenCalled();

      // 4) 历史误分入会话分组的 IM 会话右键仅提供「移出分组」，点击后移出并归回 Bot 分区
      const legacyRow = document.querySelector(`[data-session-id="${legacyMisgroupedDm.id}"]`) as HTMLElement;
      expect(legacyRow).toBeTruthy();
      fireEvent.contextMenu(legacyRow);
      const legacyMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(legacyMenu).queryByText("移动到分组")).toBeNull();
      expect(within(legacyMenu).queryByText("+ 新建分组...")).toBeNull();
      const removeBtn = within(legacyMenu).getByText("移出分组");
      fireEvent.click(removeBtn);

      await waitFor(() => {
        expect(callSpy).toHaveBeenCalledWith("session.update", {
          sessionId: legacyMisgroupedDm.id,
          groupId: null
        });
      });
      const botsSection = screen.getByTestId("sidebar-cloud-bots-section");
      expect(within(botsSection).getByText("历史误分组 Bot")).toBeTruthy();

      // 5) 普通 direct 会话仍保留「移动到分组」
      const directRow = document.querySelector(`[data-session-id="${directSess.id}"]`) as HTMLElement;
      fireEvent.contextMenu(directRow);
      const directMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(directMenu).getByText("移动到分组")).toBeTruthy();
    } finally {
      useHarnessStore.setState({
        bootstrapControlCenter: origBootstrap
      });
    }
  });

  it("keeps Bot/Group/Chat section headers visible when empty with always-visible + buttons and removes merged create button (#282)", async () => {
    const createNewSessionSpy = vi.fn(async () => {});
    const origCreateNewSession = useHarnessStore.getState().createNewSession;
    const origRefreshBots = useHarnessStore.getState().refreshCloudBotsAndMembers;

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      sessions: [],
      sessionGroups: [],
      sessionsLoading: false,
      activeSessionId: null,
      createNewSession: createNewSessionSpy,
      refreshCloudBotsAndMembers: vi.fn(async () => {})
    });

    try {
      const { rerender } = render(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );

      const sidebar = screen.getByLabelText("左侧导航栏");
      expect(within(sidebar).queryByTestId("sidebar-cloud-im-create-btn")).toBeNull();
      expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();
      expect(within(sidebar).queryByText("暂无对话")).toBeNull();

      const botsSection = within(sidebar).getByTestId("sidebar-cloud-bots-section");
      const groupsSection = within(sidebar).getByTestId("sidebar-cloud-groups-section");
      const chatsSection = within(sidebar).getByTestId("sidebar-cloud-chats-section");

      expect(within(botsSection).getByRole("button", { name: "Bots" })).toBeTruthy();
      expect(within(sidebar).queryByTestId("sidebar-new-bot-btn")).toBeNull();
      expect(within(sidebar).getByTestId("sidebar-contacts-btn")).toBeTruthy();
      expect(within(groupsSection).getByText("群聊")).toBeTruthy();
      expect(within(chatsSection).getByText("聊天")).toBeTruthy();

      // Bots 分组旁 + 与群聊旁 + 无需悬停直接可见；聊天段无 + 按钮 (#282/#350)
      const botAddBtn = within(botsSection).getByTestId("sidebar-bots-section-add-btn");
      const groupAddBtn = within(groupsSection).getByTestId("sidebar-group-chats-section-add-btn");
      expect(botAddBtn.textContent?.trim()).toBe("");
      expect(botAddBtn.getAttribute("aria-label")).toBe("新建 Bot");
      expect(botAddBtn.className).not.toContain("opacity-0");
      expect(botAddBtn.className).not.toContain("group-hover");
      expect(groupAddBtn.className).not.toContain("opacity-0");
      expect(groupAddBtn.className).not.toContain("group-hover");
      expect(within(chatsSection).queryByTestId("sidebar-chats-section-add-btn")).toBeNull();

      // 「新建对话」只负责新建普通聊天
      fireEvent.click(within(sidebar).getByRole("button", { name: "新建对话" }));
      expect(createNewSessionSpy).toHaveBeenCalledTimes(1);
      expect(createNewSessionSpy).toHaveBeenCalledWith();

      // 从 Bots 分段标题旁 + 与群聊分段标题旁 + 分别直接打开弹窗，建群仍保持 #271 单一名单收口
      fireEvent.click(botAddBtn);
      expect(screen.getByTestId("create-bot-dialog-form")).toBeTruthy();
      fireEvent.click(within(screen.getByTestId("create-bot-dialog-form")).getByText("取消"));
      expect(screen.queryByTestId("create-bot-dialog-form")).toBeNull();

      fireEvent.click(groupAddBtn);
      const groupDialog = screen.getByTestId("create-group-dialog-form");
      expect(within(groupDialog).queryByText("选择 Bot")).toBeNull();
      expect(within(groupDialog).queryByText("选择成员")).toBeNull();
      expect(within(groupDialog).queryByText("还没有 Bot")).toBeNull();
      fireEvent.click(within(groupDialog).getByText("取消"));
      expect(screen.queryByTestId("create-group-dialog-form")).toBeNull();

      // 切回本机模式时恢复本机空态，不展示云端入口与分段
      useHarnessStore.setState({ executionMode: "local-daemon" });
      rerender(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );
      expect(within(sidebar).queryByTestId("sidebar-contacts-btn")).toBeNull();
      expect(within(sidebar).queryByTestId("sidebar-new-bot-btn")).toBeNull();
      expect(within(sidebar).queryByTestId("sidebar-bots-section-add-btn")).toBeNull();
      expect(within(sidebar).queryByTestId("sidebar-cloud-direct-im-section")).toBeNull();
      expect(within(sidebar).queryByTestId("sidebar-cloud-groups-section")).toBeNull();
      expect(within(sidebar).queryByTestId("sidebar-cloud-chats-section")).toBeNull();
      expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();
      expect(within(sidebar).queryByText("暂无对话")).toBeNull();
    } finally {
      useHarnessStore.setState({
        createNewSession: origCreateNewSession,
        refreshCloudBotsAndMembers: origRefreshBots
      });
    }
  });

  it("nests user session groups under Cloud Chat section without empty copy while keeping IM sessions out (#282)", () => {
    const nowIso = "2026-12-04T00:00:00.000Z";
    const groupedDirect: SessionSummary = {
      id: "sess_direct_grouped_282",
      title: "普通任务A",
      kind: "direct",
      groupId: "grp_filled_282",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const botDm: SessionSummary = {
      id: "sess_bot_282",
      title: "值班助理",
      kind: "bot_dm",
      botId: "bot_282",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      sessions: [groupedDirect, botDm],
      sessionGroups: [
        {
          id: "grp_empty_282",
          name: "空专题",
          sortOrder: 0,
          createdAt: nowIso,
          updatedAt: nowIso
        },
        {
          id: "grp_filled_282",
          name: "研发专项",
          sortOrder: 1,
          createdAt: nowIso,
          updatedAt: nowIso
        }
      ],
      sessionsLoading: false
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    const sidebar = screen.getByLabelText("左侧导航栏");
    const botsSection = within(sidebar).getByTestId("sidebar-cloud-bots-section");
    const groupsSection = within(sidebar).getByTestId("sidebar-cloud-groups-section");
    const chatsSection = within(sidebar).getByTestId("sidebar-cloud-chats-section");

    // Bot 在 Bots 分组，群聊常驻空标题，两个自定义分组均归到「聊天」下
    expect(within(botsSection).getByText("值班助理")).toBeTruthy();
    expect(within(groupsSection).getByText("群聊")).toBeTruthy();
    const emptyGrp = within(chatsSection).getByTestId("sidebar-session-group-grp_empty_282");
    const filledGrp = within(chatsSection).getByTestId("sidebar-session-group-grp_filled_282");
    expect(within(emptyGrp).getByText("空专题")).toBeTruthy();
    expect(within(filledGrp).getByText("研发专项")).toBeTruthy();
    expect(within(filledGrp).getByText("普通任务A")).toBeTruthy();

    // 空分组和空段不渲染「暂无对话」或「暂无对话记录」
    expect(within(sidebar).queryByText("暂无对话")).toBeNull();
    expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();

    // 折叠「聊天」段时，下属分组随之一并折叠，再展开恢复
    const chatsToggle = within(chatsSection).getByRole("button", { name: "聊天" });
    fireEvent.click(chatsToggle);
    expect(within(chatsSection).queryByTestId("sidebar-session-group-grp_empty_282")).toBeNull();
    expect(within(chatsSection).queryByTestId("sidebar-session-group-grp_filled_282")).toBeNull();
    fireEvent.click(chatsToggle);
    expect(within(chatsSection).getByTestId("sidebar-session-group-grp_empty_282")).toBeTruthy();
    expect(within(chatsSection).getByTestId("sidebar-session-group-grp_filled_282")).toBeTruthy();
  });

  it("omits export and copy-link items from bot_dm and group session menus while keeping them on direct sessions (#351)", async () => {
    const nowIso = "2026-12-04T12:00:00.000Z";
    const dmSession: SessionSummary = {
      id: "sess_dm_351",
      title: "测试助手",
      kind: "bot_dm",
      botId: "bot_351",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const groupSession: SessionSummary = {
      id: "sess_grp_351",
      title: "测试群",
      kind: "group",
      participants: [{ type: "user", id: "usr_1", name: "张三" }],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const directSession: SessionSummary = {
      id: "sess_dir_351",
      title: "普通工作台对话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      leftSidebarOpen: true,
      sessions: [dmSession, groupSession, directSession],
      activeSessionId: directSession.id,
      bots: [
        {
          id: "bot_351",
          name: "测试助手",
          dmSessionId: dmSession.id,
          isOwner: true,
          createdAt: nowIso,
          updatedAt: nowIso
        }
      ],
      selectSession: vi.fn(async () => {})
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    const dmRow = document.querySelector(`[data-session-id="${dmSession.id}"]`) as HTMLElement;
    fireEvent.contextMenu(dmRow);
    const dmMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
    expect(within(dmMenu).queryByText("导出对话")).toBeNull();
    expect(within(dmMenu).queryByText("复制会话链接")).toBeNull();
    expect(within(dmMenu).getByText("归档")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });

    const grpRow = document.querySelector(`[data-session-id="${groupSession.id}"]`) as HTMLElement;
    fireEvent.contextMenu(grpRow);
    const grpMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
    expect(within(grpMenu).queryByText("导出对话")).toBeNull();
    expect(within(grpMenu).queryByText("复制会话链接")).toBeNull();
    expect(within(grpMenu).getByText("重命名")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });

    const dirRow = document.querySelector(`[data-session-id="${directSession.id}"]`) as HTMLElement;
    fireEvent.contextMenu(dirRow);
    const dirMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
    expect(within(dirMenu).getByText("导出对话")).toBeTruthy();
    expect(within(dirMenu).getByText("复制会话链接")).toBeTruthy();
  });

  it("scopes cloud sidebar background context menu between IM sections and direct chats (#358)", () => {
    const botDm: SessionSummary = {
      id: "sess_358_bot",
      kind: "bot_dm",
      botId: "bot_358",
      title: "发布官",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T08:00:00.000Z",
      lastMessagePreview: ""
    };
    const groupChat: SessionSummary = {
      id: "sess_358_grp",
      kind: "group",
      title: "发布群",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      ownerUserId: "usr_me",
      createdAt: "2026-12-05T08:01:00.000Z",
      updatedAt: "2026-12-05T08:01:00.000Z",
      lastMessagePreview: ""
    };
    const directChat: SessionSummary = {
      id: "sess_358_direct",
      kind: "direct",
      title: "通用对话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:02:00.000Z",
      updatedAt: "2026-12-05T08:02:00.000Z",
      lastMessagePreview: ""
    };

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        sessions: [botDm, groupChat, directChat],
        activeSessionId: botDm.id,
        bots: [
          {
            id: "bot_358",
            name: "发布官",
            instructions: "",
            dmSessionId: botDm.id,
            isOwner: true,
            status: "idle"
          } as never
        ],
        sessionGroups: [],
        presets: [
          {
            id: "preset_358",
            name: "Docker 环境",
            workspaceRoots: ["/workspace"],
            connectorIds: [],
            permissionMode: "auto",
            createdAt: "2026-12-05T08:00:00.000Z"
          }
        ],
        currentUser: { id: "usr_me", displayName: "我", role: "member", email: "me@example.com" } as never
      });

      const { container } = render(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );

      const aside = container.querySelector("aside") as HTMLElement;
      const botsSection = screen.getByTestId("sidebar-cloud-bots-section");
      const groupsSection = screen.getByTestId("sidebar-cloud-groups-section");
      const chatsSection = screen.getByTestId("sidebar-cloud-chats-section");

      // 1) 当前在 Bot 私聊时，右键侧栏空白处只呈现 Bot/群聊菜单，不出现工作台菜单
      fireEvent.contextMenu(aside);
      let menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("创建 Bot")).toBeTruthy();
      expect(within(menu).getByText("发起群聊")).toBeTruthy();
      expect(within(menu).queryByText("新建临时会话")).toBeNull();
      expect(within(menu).queryByText("使用环境预设新建对话")).toBeNull();
      expect(within(menu).queryByText("新建分组")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // 2) 右键 Bot 分区与群聊分区同样隐藏工作台菜单
      fireEvent.contextMenu(botsSection);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("创建 Bot")).toBeTruthy();
      expect(within(menu).queryByText("新建临时会话")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      fireEvent.contextMenu(groupsSection);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("发起群聊")).toBeTruthy();
      expect(within(menu).queryByText("使用环境预设新建对话")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // 3) 右键「聊天」分区时仍保留工作台临时会话与分组菜单
      fireEvent.contextMenu(chatsSection);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("新建临时会话")).toBeTruthy();
      expect(within(menu).getByText("使用环境预设新建对话")).toBeTruthy();
      expect(within(menu).getByText("新建分组")).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });

      // 4) #383: 切到普通 direct 会话时，云端顶栏「新建对话」旁不渲染临时会话/预设按钮，右键侧栏空白处也不再出现这两项全局操作
      expect(within(aside).queryByTestId("sidebar-new-ephemeral-session-btn")).toBeNull();
      expect(within(aside).queryByRole("button", { name: "从环境预设新建对话" })).toBeNull();
      const directChat383: SessionSummary = {
        id: "sess_383_direct",
        kind: "direct",
        title: "工作台会话383",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/workspace",
        lastSeq: 0,
        createdAt: "2026-12-05T08:00:00.000Z",
        updatedAt: "2026-12-05T08:00:00.000Z",
        lastMessagePreview: ""
      };
      act(() => {
        useHarnessStore.setState({
          sessions: [botDm, directChat383],
          activeSessionId: directChat383.id
        });
      });
      fireEvent.contextMenu(aside);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("新建对话")).toBeTruthy();
      expect(within(menu).queryByText("新建临时会话")).toBeNull();
      expect(within(menu).queryByText("使用环境预设新建对话")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // 切回本机模式：顶栏按钮与侧栏全局右键菜单保持原样
      act(() => {
        useHarnessStore.setState({ executionMode: "local-daemon" });
      });
      expect(within(aside).getByTestId("sidebar-new-ephemeral-session-btn")).toBeTruthy();
      expect(within(aside).getByRole("button", { name: "从环境预设新建对话" })).toBeTruthy();
      fireEvent.contextMenu(aside);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("新建临时会话")).toBeTruthy();
      expect(within(menu).getByText("使用环境预设新建对话")).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });
    } finally {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        sessions: [],
        activeSessionId: null,
        bots: [],
        sessionGroups: [],
        presets: [],
        currentUser: null
      });
    }
  });

  it("renders cloud contacts popover, separates user DMs from Bots with restrained Bot tags, and renders quiet user_dm IM chrome (#350)", async () => {
    const origOpenOrCreateUserDm = useHarnessStore.getState().openOrCreateUserDm;
    const origSelectSession = useHarnessStore.getState().selectSession;
    const origDeleteSession = useHarnessStore.getState().deleteSession;
    const origCcClient = useHarnessStore.getState().controlCenterClient;

    const listOrgMembersPaginatedSpy = vi.fn(
      async (params?: { query?: string; limit?: number; offset?: number; excludeSelf?: boolean }) => {
        const all = [
          { userId: "usr_yu", displayName: "余记者" },
          { userId: "usr_lin", displayName: "林清和" },
          { userId: "usr_zhao", displayName: "赵予安" }
        ];
        const q = (params?.query ?? "").trim();
        const filtered = q ? all.filter((m) => m.displayName.includes(q)) : all;
        const offset = params?.offset ?? 0;
        const limit = params?.limit ?? 30;
        return {
          items: filtered.slice(offset, offset + limit),
          total: filtered.length
        };
      }
    );

    const botUi: SessionSummary = {
      id: "sess_bot_ui_350",
      title: "UI 设计师",
      kind: "bot_dm",
      botId: "bot_ui_350",
      lastMessagePreview: "你是谁?",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T10:00:00.000Z"
    };
    const userYu: SessionSummary = {
      id: "sess_user_yu_350",
      title: "余记者",
      kind: "user_dm",
      participants: [
        { type: "user", id: "usr_self_350", name: "丁先生" },
        { type: "user", id: "usr_yu", name: "余记者" }
      ],
      lastMessagePreview: "下午把那份纪要发我就行",
      isUnread: true,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-05T08:30:00.000Z",
      updatedAt: "2026-12-05T09:30:00.000Z"
    };
    const botUx: SessionSummary = {
      id: "sess_bot_ux_350",
      title: "UX 产品经理",
      kind: "bot_dm",
      botId: "bot_ux_350",
      lastMessagePreview: "你是谁?",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T09:00:00.000Z"
    };
    const directChat: SessionSummary = {
      id: "sess_direct_350",
      title: "普通工作台对话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-05T07:00:00.000Z",
      updatedAt: "2026-12-05T07:00:00.000Z"
    };

    const deleteSessionSpy = vi.fn(async () => true);
    const openOrCreateUserDmSpy = vi.fn(async (peerUserId: string) => {
      const target =
        peerUserId === "usr_yu"
          ? { ...userYu, isUnread: false, updatedAt: "2026-12-05T10:30:00.000Z" }
          : {
              id: `sess_dm_${peerUserId}`,
              title: peerUserId === "usr_lin" ? "林清和" : "赵予安",
              kind: "user_dm" as const,
              participants: [
                { type: "user" as const, id: "usr_self_350", name: "丁先生" },
                {
                  type: "user" as const,
                  id: peerUserId,
                  name: peerUserId === "usr_lin" ? "林清和" : "赵予安"
                }
              ],
              status: "idle" as const,
              permissionMode: "auto" as const,
              workspaceRoot: "",
              lastSeq: 0,
              createdAt: "2026-12-05T10:30:00.000Z",
              updatedAt: "2026-12-05T10:30:00.000Z"
            };
      useHarnessStore.setState((s) => ({
        sessions: [target, ...s.sessions.filter((item) => item.id !== target.id)],
        activeSessionId: target.id,
        rightInspectorOpen: true,
        imRightPanelTab: "details",
        messages:
          peerUserId === "usr_yu"
            ? [
                {
                  id: "msg_self_350",
                  role: "user",
                  text: "纪要你那边方便看一下吗？",
                  sender: { kind: "user", id: "usr_self_350", name: "丁先生" },
                  toolCalls: [],
                  diffs: [],
                  artifacts: [],
                  createdAt: "2026-12-05T09:20:00.000Z",
                  isStreaming: false
                },
                {
                  id: "msg_yu_350",
                  role: "user",
                  text: "下午把那份纪要发我就行",
                  sender: { kind: "user", id: "usr_yu", name: "余记者" },
                  toolCalls: [],
                  diffs: [],
                  artifacts: [],
                  createdAt: "2026-12-05T09:30:00.000Z",
                  isStreaming: false
                }
              ]
            : []
      }));
      return target;
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "usr_self_350",
        email: "ding@test.local",
        displayName: "丁先生",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      sessions: [botUi, userYu, botUx, directChat],
      activeSessionId: botUi.id,
      rightInspectorOpen: true,
      imRightPanelTab: "tasks",
      bots: [
        {
          id: "bot_ui_350",
          name: "UI 设计师",
          dmSessionId: botUi.id,
          isOwner: true,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z"
        },
        {
          id: "bot_ux_350",
          name: "UX 产品经理",
          dmSessionId: botUx.id,
          isOwner: true,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z"
        }
      ],
      orgMembers: [
        { userId: "usr_self_350", displayName: "丁先生" },
        { userId: "usr_yu", displayName: "余记者" },
        { userId: "usr_lin", displayName: "林清和" },
        { userId: "usr_zhao", displayName: "赵予安" }
      ],
      settings: baseSettings,
      controlCenterClient: Object.assign(
        Object.create(Object.getPrototypeOf(origCcClient)),
        origCcClient,
        { listOrgMembersPaginated: listOrgMembersPaginatedSpy }
      ) as ReturnType<typeof useHarnessStore.getState>["controlCenterClient"],
      openOrCreateUserDm: openOrCreateUserDmSpy,
      selectSession: vi.fn(async () => {}),
      deleteSession: deleteSessionSpy
    });

    try {
      render(<WorkbenchLayout platformBridge={defaultBridge} />);

      const sidebar = screen.getByLabelText("左侧导航栏");

      // 1) 通讯录按钮仅图标、无未读数字；顶部不再放置「新建 Bot」，「新建 Bot」以 + 按钮位于 Bots 分组标题右侧同行
      const contactsBtn = within(sidebar).getByTestId("sidebar-contacts-btn");
      expect(contactsBtn.getAttribute("aria-label")).toBe("通讯录");
      expect(contactsBtn.textContent?.trim()).toBe("");
      expect(within(sidebar).queryByTestId("sidebar-new-bot-btn")).toBeNull();
      // 2) 人员私聊独立展示，Bot 在分组内按最近活动排序，Bot 行与顶栏保留标签
      const directImSection = within(sidebar).getByTestId("sidebar-cloud-direct-im-section");
      const botsSection = within(sidebar).getByTestId("sidebar-cloud-bots-section");
      const botAddBtn = within(botsSection).getByTestId("sidebar-bots-section-add-btn");
      expect(botAddBtn.textContent?.trim()).toBe("");
      expect(botAddBtn.getAttribute("aria-label")).toBe("新建 Bot");
      expect(botAddBtn.closest(".group\\/row")).toBe(
        within(botsSection).getByRole("button", { name: "Bots" }).closest(".group\\/row")
      );
      const rowIds = (section: HTMLElement) => Array.from(
        section.querySelectorAll("[data-session-id]"), (el) => el.getAttribute("data-session-id")
      );
      expect(rowIds(directImSection)).toEqual([userYu.id]);
      expect(rowIds(botsSection)).toEqual([botUi.id, botUx.id]);
      expect(within(botsSection).getByTestId(`sidebar-bot-badge-${botUi.id}`).textContent).toBe("Bot");
      expect(within(botsSection).getByTestId(`sidebar-bot-badge-${botUx.id}`).textContent).toBe("Bot");
      expect(within(directImSection).queryByTestId(`sidebar-bot-badge-${userYu.id}`)).toBeNull();
      expect(screen.getByTestId("header-im-bot-badge").textContent).toBe("Bot");

      // 普通工作台对话仍在「聊天」段
      const chatsSection = within(sidebar).getByTestId("sidebar-cloud-chats-section");
      expect(within(chatsSection).getByText("普通工作台对话")).toBeTruthy();

      // 3) 点开通讯录浮动层：无整页遮罩（无 data-modal-backdrop），有安静搜索框，只列组织其他成员（无自己、无 Bot）
      fireEvent.click(contactsBtn);
      const popover = await screen.findByTestId("contacts-popover");
      expect(document.querySelector('[data-modal-backdrop="true"]')).toBeNull();
      expect(within(popover).getByText("通讯录")).toBeTruthy();
      await waitFor(() => {
        expect(within(popover).getByTestId("contacts-member-item-usr_yu")).toBeTruthy();
      });
      expect(within(popover).getByPlaceholderText("搜索")).toBeTruthy();
      expect(within(popover).queryByTestId("contacts-member-item-usr_self_350")).toBeNull();
      expect(within(popover).queryByText("UI 设计师")).toBeNull();
      expect(popover.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);

      // 按 Esc 关闭，再打开支持键盘筛选与 Enter 直接进入一对一并关闭浮动层
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByTestId("contacts-popover")).toBeNull();

      fireEvent.click(contactsBtn);
      const popover2 = await screen.findByTestId("contacts-popover");
      await waitFor(() => {
        expect(within(popover2).getByTestId("contacts-member-item-usr_yu")).toBeTruthy();
      });
      const searchInput = within(popover2).getByTestId("contacts-search-input");
      fireEvent.keyDown(searchInput, { key: "Enter" });

      await waitFor(() => {
        expect(openOrCreateUserDmSpy).toHaveBeenCalledWith("usr_yu");
      });
      expect(screen.queryByTestId("contacts-popover")).toBeNull();

      // 4) 进入与余记者的一对一：顶栏无 Bot 标签、有用户头像；右侧仅「详情」「资料库」（无任务、无成员），详情仅头像与姓名
      await waitFor(() => {
        expect(screen.getByTestId("workbench-header-title").textContent).toBe("余记者");
      });
      expect(screen.queryByTestId("header-im-bot-badge")).toBeNull();
      expect(screen.getByTestId("header-im-user-avatar")).toBeTruthy();

      const rightPanel = screen.getByTestId("im-right-panel");
      expect(within(rightPanel).getByTestId("im-right-tab-details")).toBeTruthy();
      expect(within(rightPanel).getByTestId("im-right-tab-library")).toBeTruthy();
      expect(within(rightPanel).queryByTestId("im-right-tab-tasks")).toBeNull();
      expect(within(rightPanel).queryByTestId("im-right-tab-members")).toBeNull();
      expect(within(rightPanel).getByTestId("im-detail-user-avatar")).toBeTruthy();
      expect(within(rightPanel).getByTestId("im-detail-name").textContent).toBe("余记者");
      expect(within(rightPanel).queryByText("发消息")).toBeNull();
      expect(within(rightPanel).queryByText("邀请进群")).toBeNull();
      expect(screen.queryByRole("complementary", { name: "右侧检查器" })).toBeNull();

      // 对方发的消息靠左带头像气泡，己方发的消息靠右无头像
      const selfMsgRow = document.querySelector('[data-user-message-id="msg_self_350"]') as HTMLElement;
      const peerMsgRow = document.querySelector('[data-user-message-id="msg_yu_350"]') as HTMLElement;
      expect(selfMsgRow.className).toContain("items-end");
      expect(peerMsgRow.className).toContain("items-start");
      expect(screen.getByTestId("dm-msg-sender-avatar-msg_yu_350")).toBeTruthy();

      // 5) 删除人的一对一：右键菜单为「删除」（非「删除 Bot」，无重命名），确认框仅删除记录
      const yuRow = sidebar.querySelector(`[data-session-id="${userYu.id}"]`) as HTMLElement;
      fireEvent.contextMenu(yuRow);
      const menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).queryByText("删除 Bot")).toBeNull();
      expect(within(menu).queryByText("重命名")).toBeNull();
      expect(within(menu).queryByText("移动到分组")).toBeNull();
      fireEvent.click(within(menu).getByText("删除"));

      const confirmDialog = document.querySelector('[data-modal-backdrop="true"]') as HTMLElement;
      expect(confirmDialog.textContent).toContain("删除对话");
      expect(confirmDialog.textContent).toContain("对话记录");
      expect(confirmDialog.textContent).not.toContain("删除 Bot");
      fireEvent.click(within(confirmDialog).getByTestId("sidebar-delete-session-confirm-btn"));
      await waitFor(() => {
        expect(deleteSessionSpy).toHaveBeenCalledWith(userYu.id);
      });

      // 6) 空通讯录不写说明文案
      listOrgMembersPaginatedSpy.mockResolvedValueOnce({ items: [], total: 0 });
      fireEvent.click(contactsBtn);
      const emptyPopover = await screen.findByTestId("contacts-popover");
      await waitFor(() => {
        expect(listOrgMembersPaginatedSpy).toHaveBeenCalled();
      });
      expect(within(emptyPopover).getByTestId("contacts-member-list").textContent?.trim()).toBe("");
      expect(within(emptyPopover).queryByText(/暂无|还没有|查看组织成员/)).toBeNull();
    } finally {
      useHarnessStore.setState({
        openOrCreateUserDm: origOpenOrCreateUserDm,
        selectSession: origSelectSession,
        deleteSession: origDeleteSession,
        controlCenterClient: origCcClient,
        messages: []
      });
    }
  });

  it("keeps pinned/archived Bots & Groups in their own sections (#360) and differentiates group dissolve vs leave (#363)", async () => {
    const origDeleteSession = useHarnessStore.getState().deleteSession;
    const origUpdateGroupParticipants = useHarnessStore.getState().updateCloudGroupParticipants;
    const origShowToast = useHarnessStore.getState().showToast;

    const botPinned: SessionSummary = {
      id: "sess_360_bot_pin",
      kind: "bot_dm",
      botId: "bot_360_1",
      title: "置顶助手",
      isPinned: true,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T08:00:00.000Z",
      lastMessagePreview: ""
    };
    const botNormal: SessionSummary = {
      id: "sess_360_bot_normal",
      kind: "bot_dm",
      botId: "bot_360_2",
      title: "常规助手",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:10:00.000Z",
      updatedAt: "2026-12-05T08:10:00.000Z",
      lastMessagePreview: ""
    };
    const botArchived: SessionSummary = {
      id: "sess_360_bot_arch",
      kind: "bot_dm",
      botId: "bot_360_3",
      title: "归档助手",
      isArchived: true,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:20:00.000Z",
      updatedAt: "2026-12-05T08:20:00.000Z",
      lastMessagePreview: ""
    };
    const groupOwnerPinned: SessionSummary = {
      id: "sess_360_grp_owner",
      kind: "group",
      title: "我创建的置顶群",
      ownerUserId: "usr_me",
      isPinned: true,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T08:00:00.000Z",
      lastMessagePreview: ""
    };
    const groupMemberNormal: SessionSummary = {
      id: "sess_360_grp_member",
      kind: "group",
      title: "别人建的群",
      ownerUserId: "usr_other",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:30:00.000Z",
      updatedAt: "2026-12-05T08:30:00.000Z",
      lastMessagePreview: ""
    };
    const groupArchived: SessionSummary = {
      id: "sess_360_grp_arch",
      kind: "group",
      title: "归档项目群",
      ownerUserId: "usr_me",
      isArchived: true,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:05:00.000Z",
      updatedAt: "2026-12-05T08:05:00.000Z",
      lastMessagePreview: ""
    };
    const directPinned: SessionSummary = {
      id: "sess_360_chat_pin",
      kind: "direct",
      title: "置顶普通对话",
      isPinned: true,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T08:00:00.000Z",
      lastMessagePreview: ""
    };
    const directArchived: SessionSummary = {
      id: "sess_360_chat_arch",
      kind: "direct",
      title: "归档普通对话",
      isArchived: true,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T08:00:00.000Z",
      lastMessagePreview: ""
    };

    const deleteSessionMock = vi.fn(async () => true);
    const updateParticipantsMock = vi.fn(async () => null);
    const showToastMock = vi.fn();

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        currentUser: {
          id: "usr_me",
          displayName: "我",
          email: "me@example.com",
          role: "member"
        } as never,
        sessions: [
          botNormal,
          botPinned,
          botArchived,
          groupMemberNormal,
          groupOwnerPinned,
          groupArchived,
          directPinned,
          directArchived
        ],
        activeSessionId: groupOwnerPinned.id,
        bots: [
          { id: "bot_360_1", name: "置顶助手", instructions: "", dmSessionId: botPinned.id, isOwner: true, status: "idle" } as never,
          { id: "bot_360_2", name: "常规助手", instructions: "", dmSessionId: botNormal.id, isOwner: true, status: "idle" } as never,
          { id: "bot_360_3", name: "归档助手", instructions: "", dmSessionId: botArchived.id, isOwner: true, status: "idle" } as never
        ],
        deleteSession: deleteSessionMock,
        updateCloudGroupParticipants: updateParticipantsMock,
        showToast: showToastMock
      });

      render(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );

      // 1) #360: 置顶的 Bot/群聊留在各自栏位顶部并显示置顶图标，不出现在顶部通用置顶区
      const botsSection = screen.getByTestId("sidebar-cloud-bots-section");
      const groupsSection = screen.getByTestId("sidebar-cloud-groups-section");
      const chatsSection = screen.getByTestId("sidebar-cloud-chats-section");
      const bottomArchivedSection = screen.getByTestId("sidebar-archived-chats-section");

      expect(within(botsSection).getByText("置顶助手")).toBeTruthy();
      expect(within(botsSection).getByTestId(`im-session-pinned-${botPinned.id}`)).toBeTruthy();
      const botItems = Array.from(
        botsSection.querySelectorAll('[data-session-id^="sess_360_bot_"]')
      );
      expect(botItems[0]?.getAttribute("data-session-id")).toBe(botPinned.id);
      expect(botItems[1]?.getAttribute("data-session-id")).toBe(botNormal.id);

      expect(within(groupsSection).getByText("我创建的置顶群")).toBeTruthy();
      expect(
        within(groupsSection).getByTestId(`im-session-pinned-${groupOwnerPinned.id}`)
      ).toBeTruthy();

      // 顶部置顶（非 IM 分区）仅保留 directPinned，底部「已归档」仅包含 directArchived
      expect(within(chatsSection).queryByText("置顶助手")).toBeNull();
      expect(within(chatsSection).queryByText("我创建的置顶群")).toBeNull();
      expect(screen.getByText("置顶普通对话")).toBeTruthy();

      expect(within(bottomArchivedSection).queryByText("归档助手")).toBeNull();
      expect(within(bottomArchivedSection).queryByText("归档项目群")).toBeNull();
      const bottomArchToggle = bottomArchivedSection.querySelector("button")!;
      fireEvent.click(bottomArchToggle);
      expect(within(bottomArchivedSection).getByText("归档普通对话")).toBeTruthy();

      // 归档的 Bot / 群聊位于各自栏位内可折叠的「归档」子区
      const botsArchived = screen.getByTestId("sidebar-cloud-bots-archived");
      fireEvent.click(botsArchived.querySelector("button")!);
      expect(within(botsArchived).getByText("归档助手")).toBeTruthy();

      const groupsArchived = screen.getByTestId("sidebar-cloud-groups-archived");
      fireEvent.click(groupsArchived.querySelector("button")!);
      expect(within(groupsArchived).getByText("归档项目群")).toBeTruthy();

      // 2) #363: 群主右键「我创建的置顶群」展示「解散群聊」，确认文案明确说明解散整群并调用 deleteSession
      const ownerGroupItem = groupsSection.querySelector(
        `[data-session-id="${groupOwnerPinned.id}"]`
      ) as HTMLElement;
      fireEvent.contextMenu(ownerGroupItem);
      let ctxMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(ctxMenu).getByText("解散群聊")).toBeTruthy();
      expect(within(ctxMenu).queryByText("删除")).toBeNull();
      expect(within(ctxMenu).queryByText("退出群聊")).toBeNull();
      fireEvent.click(within(ctxMenu).getByText("解散群聊"));
      const dissolveConfirmBtn = await screen.findByTestId("sidebar-dissolve-group-confirm-btn");
      expect(document.body.textContent).toContain("解散后该群会对所有成员结束");
      fireEvent.click(dissolveConfirmBtn);
      await waitFor(() => {
        expect(deleteSessionMock).toHaveBeenCalledWith(groupOwnerPinned.id);
      });

      // 3) #363: 非群主右键「别人建的群」展示「退出群聊」，确认调用 updateCloudGroupParticipants 移除自己且不弹 toast
      const memberGroupItem = groupsSection.querySelector(
        `[data-session-id="${groupMemberNormal.id}"]`
      ) as HTMLElement;
      fireEvent.contextMenu(memberGroupItem);
      ctxMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(ctxMenu).getByText("退出群聊")).toBeTruthy();
      expect(within(ctxMenu).queryByText("解散群聊")).toBeNull();
      expect(within(ctxMenu).queryByText("删除")).toBeNull();
      fireEvent.click(within(ctxMenu).getByText("退出群聊"));
      const leaveConfirmBtn = await screen.findByTestId("sidebar-leave-group-confirm-btn");
      expect(document.body.textContent).toContain("退出后该群将从你的列表移除");
      fireEvent.click(leaveConfirmBtn);
      await waitFor(() => {
        expect(updateParticipantsMock).toHaveBeenCalledWith({
          sessionId: groupMemberNormal.id,
          removeParticipant: { type: "user", id: "usr_me" }
        });
      });
      expect(showToastMock).not.toHaveBeenCalled();
    } finally {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        currentUser: null,
        sessions: [],
        activeSessionId: null,
        bots: [],
        deleteSession: origDeleteSession,
        updateCloudGroupParticipants: origUpdateGroupParticipants,
        showToast: origShowToast
      });
    }
  });
});
