// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HarnessSettingsSchema,
  type BotDecisionCard,
  type HarnessSettings,
  type SessionSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { RightInspector } from "../components/RightInspector.js";
import { CustomizeModal, SettingsModal } from "../components/Modals.js";
import { BotActivityStatusBar, BotDecisionShortCards } from "../components/ChatThread.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

/**
 * 云端工作台手动创建 Bot、禁用 Bot/群聊切模型、思考与任务处理状态栏、非阻塞拍板短卡片及自定义说明/记忆测试。
 * @author ding.shichen
 */

const defaultBridge = createBrowserPlatformBridge({
  defaultServerUrl: "http://127.0.0.1:17721",
  defaultControlCenterUrl: "http://127.0.0.1:17721"
});

const baseSettings: HarnessSettings = HarnessSettingsSchema.parse({
  activeModelId: "m1",
  permissionMode: "auto",
  providers: [
    {
      id: "p1",
      name: "Org OpenAI",
      type: "openai",
      enabled: true,
      managed: true
    }
  ],
  models: [
    {
      id: "m1",
      providerId: "p1",
      providerName: "Org OpenAI",
      provider: "openai",
      model: "gpt-5.2",
      label: "GPT-5.2",
      enabled: true,
      supportsVision: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      reasoningEffort: "high",
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: [],
      managed: true
    }
  ],
  mcpServers: [],
  plugins: []
});

describe("cloud bot & group chat workbench UI", () => {
  beforeEach(() => {
    useHarnessStore.setState({
      executionMode: "local-daemon",
      authStatus: "authenticated",
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      sessions: [],
      sessionGroups: [],
      activeSessionId: null,
      messages: [],
      bots: [],
      orgMembers: [],
      activeBotActivities: [],
      pendingBotDecisions: [],
      dismissedDecisionIds: {},
      pendingInterrupt: null
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("hides all bot and group entry points in local-daemon mode, and allows creating bot only from manual sidebar entry in cloud mode", () => {
    const { rerender } = render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    // 本机模式下不出现创建 Bot / 建群入口
    expect(screen.queryByTestId("sidebar-cloud-im-create-btn")).toBeNull();

    // 切换至云端模式后，新建对话旁出现创建/建群入口，设置弹窗内不堆放创建入口，普通对话头部也不再有存为 Bot 入口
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

    expect(screen.getByTestId("sidebar-cloud-im-create-btn")).toBeTruthy();
    expect(screen.queryByTestId("header-draft-bot-btn")).toBeNull();
    expect(screen.queryByTestId("inline-bot-draft-card")).toBeNull();
    expect(screen.queryByText("创建 Bot")).toBeNull();
    expect(screen.getByLabelText("当前模型")).toBeTruthy();
  });

  it("hides model and reasoning selectors in bot_dm and group sessions while keeping them in direct sessions", () => {
    const dmSession: SessionSummary = {
      id: "sess_bot_dm_1",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:05:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_1",
      title: "研发协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u1", name: "张三" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:06:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      sessions: [dmSession, grpSession],
      activeSessionId: dmSession.id,
      settings: baseSettings,
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {})
    });

    const { rerender } = render(<WorkbenchLayout platformBridge={defaultBridge} />);
    expect(screen.queryByLabelText("当前模型")).toBeNull();
    expect(screen.queryByTestId("session-reasoning-select")).toBeNull();

    useHarnessStore.setState({ activeSessionId: grpSession.id });
    rerender(<WorkbenchLayout platformBridge={defaultBridge} />);
    expect(screen.queryByLabelText("当前模型")).toBeNull();
    expect(screen.queryByTestId("session-reasoning-select")).toBeNull();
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

  it("displays bot thinking/working activity bar from bot.activity events and supports non-blocking dismissible decision short cards", async () => {
    const callSpy = vi.fn(async (method: string) => {
      if (method === "bot.create") {
        return {
          bot: {
            id: "bot_new",
            name: "巡检搭档",
            dmSessionId: "sess_new_dm",
            instructions: "每天跟进构建",
            memoryContent: "",
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          },
          session: {
            id: "sess_new_dm",
            title: "巡检搭档",
            kind: "bot_dm" as const,
            botId: "bot_new",
            status: "idle" as const,
            permissionMode: "auto" as const,
            workspaceRoot: "",
            lastSeq: 0,
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          }
        };
      }
      if (method === "session.get") {
        return {
          session: {
            id: "sess_new_dm",
            title: "巡检搭档",
            kind: "bot_dm",
            botId: "bot_new",
            status: "idle",
            permissionMode: "auto",
            workspaceRoot: "",
            lastSeq: 0,
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          pendingDecisions: []
        };
      }
      return {};
    });

    const card: BotDecisionCard = {
      decisionId: "dec_short_1",
      sessionId: "sess_new_dm",
      botId: "bot_new",
      botName: "巡检搭档",
      invocationId: "inv_1",
      recipientUserId: "usr_1",
      actionSummary: "执行全组告警静音 1 小时",
      consequence: "静音期间非紧急告警将暂不推送",
      status: "pending",
      createdAt: "2026-12-02T10:20:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"],
      activeSessionId: null,
      sessions: []
    });

    await useHarnessStore.getState().createCloudBot({
      name: "巡检搭档",
      instructions: "每天跟进构建"
    });
    expect(useHarnessStore.getState().activeSessionId).toBe("sess_new_dm");

    const { rerender } = render(
      <>
        <BotActivityStatusBar />
        <BotDecisionShortCards />
      </>
    );

    // 创建后进入空会话立即展示「正在思考...」
    expect(screen.getByTestId("bot-activity-status-bar").textContent).toContain("正在思考...");

    // 收到服务端 bot.activity (working) 事件切换为「正在思考并处理任务...」
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 1,
        sessionId: "sess_new_dm",
        runId: "inv_task",
        timestamp: "2026-12-02T10:01:00.000Z",
        event: {
          type: "bot.activity",
          botId: "bot_new",
          botName: "巡检搭档",
          invocationId: "inv_task",
          state: "working"
        }
      });
    });
    expect(screen.getByTestId("bot-activity-status-bar").textContent).toContain(
      "正在思考并处理任务..."
    );

    // 收到 idle 后状态栏消失
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 2,
        sessionId: "sess_new_dm",
        runId: "inv_task",
        timestamp: "2026-12-02T10:02:00.000Z",
        event: {
          type: "bot.activity",
          botId: "bot_new",
          botName: "巡检搭档",
          invocationId: "inv_task",
          state: "idle"
        }
      });
    });
    expect(screen.queryByTestId("bot-activity-status-bar")).toBeNull();

    // 注入一张待决拍板短卡片，验证关掉卡片不等于答复，且不会设置阻塞输入栏的 pendingInterrupt
    useHarnessStore.setState({
      pendingBotDecisions: [card]
    });
    rerender(
      <>
        <BotActivityStatusBar />
        <BotDecisionShortCards />
      </>
    );

    expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    const cardEl = screen.getByTestId("bot-decision-card-dec_short_1");
    expect(within(cardEl).getByText("执行全组告警静音 1 小时")).toBeTruthy();
    expect(within(cardEl).getByText("静音期间非紧急告警将暂不推送")).toBeTruthy();

    // 点击关掉卡片按钮：仅收起，绝不调用 session.resolveBotDecision
    fireEvent.click(screen.getByTestId("bot-decision-dismiss-dec_short_1"));
    expect(
      callSpy.mock.calls.some(([m]) => m === "session.resolveBotDecision")
    ).toBe(false);
    expect(screen.getByTestId("bot-decision-dismissed-bar").textContent).toContain(
      "还有 1 项待确认"
    );

    // 重新展开并点击同意
    fireEvent.click(screen.getByTestId("bot-decision-reopen-btn"));
    fireEvent.click(screen.getByTestId("bot-decision-approve-dec_short_1"));
    await waitFor(() => {
      expect(
        callSpy.mock.calls.some(([m]) => m === "session.resolveBotDecision")
      ).toBe(true);
    });
  });

  it("allows viewing and editing bot instructions and long-term memory on demand inside CustomizeModal", async () => {
    const callSpy = vi.fn(async (method: string) => {
      if (method === "bot.list") {
        return [
          {
            id: "bot_1",
            name: "周报助手",
            dmSessionId: "sess_dm_1",
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          }
        ];
      }
      if (method === "bot.get") {
        return {
          id: "bot_1",
          name: "周报助手",
          dmSessionId: "sess_dm_1",
          instructions: "负责收集团队每周重点",
          memoryContent: "- 周五下午 4 点前截稿",
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z"
        };
      }
      if (method === "bot.update") {
        return {
          id: "bot_1",
          name: "周报助手",
          dmSessionId: "sess_dm_1",
          instructions: "负责收集并精简团队每周重点",
          memoryContent: "- 周五下午 5 点前截稿",
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:10:00.000Z"
        };
      }
      if (method === "skills.list" || method === "memories.list") {
        return [];
      }
      return {};
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "unauthenticated",
      customizeModalOpen: true,
      bots: [
        {
          id: "bot_1",
          name: "周报助手",
          dmSessionId: "sess_dm_1",
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z"
        }
      ],
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    render(<CustomizeModal />);

    fireEvent.click(screen.getByTestId("customize-bots-toggle-btn"));
    const memInput = (await screen.findByTestId(
      "customize-bot-memory-input"
    )) as HTMLTextAreaElement;
    expect(memInput.value).toContain("周五下午 4 点前截稿");

    fireEvent.change(memInput, { target: { value: "- 周五下午 5 点前截稿" } });
    fireEvent.click(screen.getByTestId("customize-bot-save-btn"));

    await waitFor(() => {
      expect(callSpy.mock.calls.some(([m]) => m === "bot.update")).toBe(true);
    });
  });

  it("groups cloud sessions into Bot, 群聊, and 聊天 sections with preview limits, expand/collapse toggles, quick create buttons, and preserves date groups in local mode", () => {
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
      makeBotSession(4)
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

    // 1) 云端模式下不再按日期标题（今天）分组，分别归入 Bot / 群聊 / 聊天，且保留未读标记
    expect(screen.queryByText("今天")).toBeNull();
    expect(within(botsSection).getByLabelText("未读")).toBeTruthy();

    // 2) 默认预览截断：Bot 3 条、群聊 3 条、聊天 5 条
    expect(within(botsSection).getByText("机器人-1")).toBeTruthy();
    expect(within(botsSection).getByText("机器人-3")).toBeTruthy();
    expect(within(botsSection).queryByText("机器人-4")).toBeNull();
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
    expect(within(botsSection).getByText("机器人-4")).toBeTruthy();
    expect(botsExpandBtn.textContent).toBe("收起");
    fireEvent.click(botsExpandBtn);
    expect(within(botsSection).queryByText("机器人-4")).toBeNull();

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

    // 4) 分区标题栏 + 按钮可直接打开创建 Bot / 发起群聊弹窗
    fireEvent.click(screen.getByTestId("sidebar-bots-section-add-btn"));
    expect(screen.getByTestId("create-bot-dialog-form")).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("create-bot-dialog-form")).getByText("取消"));
    expect(screen.queryByTestId("create-bot-dialog-form")).toBeNull();

    fireEvent.click(screen.getByTestId("sidebar-group-chats-section-add-btn"));
    expect(screen.getByTestId("create-group-dialog-form")).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("create-group-dialog-form")).getByText("取消"));
    expect(screen.queryByTestId("create-group-dialog-form")).toBeNull();

    // 5) 切回本机模式时恢复时间轴分组，不再显示云端分组容器
    useHarnessStore.setState({
      executionMode: "local-daemon",
      sessions: [makeDirectSession(1), makeDirectSession(6)]
    });
    rerender(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    expect(screen.queryByTestId("sidebar-cloud-bots-section")).toBeNull();
    expect(screen.queryByTestId("sidebar-cloud-groups-section")).toBeNull();
    expect(screen.queryByTestId("sidebar-cloud-chats-section")).toBeNull();
    expect(screen.getByText("今天")).toBeTruthy();
  });
});
