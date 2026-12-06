// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type ThreadMessageLike
} from "@assistant-ui/react";
import {
  HarnessSettingsSchema,
  type BotDetail,
  type BotTicketAttention,
  type BotTicketCard,
  type BotTicketDetail,
  type HarnessEventEnvelope,
  type HarnessSettings,
  type SessionDetail,
  type SessionSummary
} from "@tracking-harness/protocol";
import { clearBotAvatarCache } from "../utils/bot-avatar-cache.js";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { RightInspector } from "../components/RightInspector.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { CustomizeModal, SettingsModal } from "../components/Modals.js";
import { BotAttentionCards } from "../components/AttentionCard.js";
import { BotGroupRightPanel } from "../components/BotGroupRightPanel.js";
import { BotTasksPanel } from "../components/BotTasksPanel.js";
import { ThreadPanel } from "../components/ThreadPanel.js";
import { BotActivityStatusBar, ChatThread, LiveTodoStrip } from "../components/ChatThread.js";
import { ComposerDock } from "../components/ComposerDock.js";
import {
  isBotOrGroupSession,
  resolveRightPaneVisibility,
  useHarnessStore
} from "../store/useHarnessStore.js";
import { useHarnessRuntime } from "../runtime/useHarnessRuntime.js";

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
      sideChatOpen: false,
      openPanels: [],
      activeArtifactId: null,
      activeDiffId: null,
      todos: [],
      compactions: [],
      searchModalOpen: false,
      customizeModalOpen: false,
      routinesModalOpen: false,
      settingsModalOpen: false,
      shareModalOpen: false,
      sessions: [],
      sessionGroups: [],
      activeSessionId: null,
      messages: [],
      bots: [],
      orgMembers: [],
      botRouterStates: [],
      sessionTickets: [],
      pendingBotAttentions: [],
      dismissedAttentionIds: {},
      activeThreadRootId: null,
      activeThreadRootEvent: null,
      activeThreadEvents: [],
      activeThreadTickets: [],
      activeThreadLoading: false,
      selectedTicketDetail: null,
      selectedTicketLoading: false,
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

  it("displays router thinking & running ticket status bar and supports non-blocking dismissible Attention cards", async () => {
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
          tickets: [],
          pendingAttentions: []
        };
      }
      return { runId: "run_1", accepted: true };
    });

    const attention: BotTicketAttention = {
      id: "att_1",
      ticketId: "tkt_1",
      ticketTitle: "全组告警静音",
      botId: "bot_new",
      botName: "巡检搭档",
      sessionId: "sess_new_dm",
      threadRootId: "msg_root_1",
      question: "是否执行全组告警静音 1 小时？",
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
        <BotAttentionCards />
      </>
    );

    // 收到 bot.router.state (thinking) 事件展示克制单行「思考中…」
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 1,
        sessionId: "sess_new_dm",
        runId: "run_router",
        timestamp: "2026-12-02T10:01:00.000Z",
        event: {
          type: "bot.router.state",
          botId: "bot_new",
          botName: "巡检搭档",
          state: "thinking"
        }
      });
    });
    expect(screen.getByTestId("bot-activity-status-bar").textContent).toContain("巡检搭档 思考中…");

    // 收到进行中的工单事件后状态栏显示执行任务数与「查看任务」入口
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 2,
        sessionId: "sess_new_dm",
        runId: "run_tkt",
        timestamp: "2026-12-02T10:01:30.000Z",
        event: {
          type: "bot.ticket.updated",
          ticket: {
            ticketId: "tkt_1",
            botId: "bot_new",
            botName: "巡检搭档",
            sessionId: "sess_new_dm",
            threadRootId: "msg_root_1",
            title: "全组告警静音",
            shortName: "mute-alerts",
            state: "working",
            strength: "explicit",
            canRetry: false,
            preview: "",
            createdAt: "2026-12-02T10:01:30.000Z",
            updatedAt: "2026-12-02T10:01:30.000Z"
          }
        }
      });
    });
    expect(screen.getByTestId("bot-activity-status-bar").textContent).toContain("正在执行 1 项任务");
    expect(screen.getByTestId("bot-activity-open-tasks-btn")).toBeTruthy();

    // Router idle 且工单进入待回答后，状态栏消失并弹出非阻塞 Attention 卡片
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 3,
        sessionId: "sess_new_dm",
        runId: "run_router_idle",
        timestamp: "2026-12-02T10:02:00.000Z",
        event: {
          type: "bot.router.state",
          botId: "bot_new",
          botName: "巡检搭档",
          state: "idle"
        }
      });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 4,
        sessionId: "sess_new_dm",
        runId: "run_att",
        timestamp: "2026-12-02T10:02:05.000Z",
        event: {
          type: "bot.ticket.updated",
          ticket: {
            ticketId: "tkt_1",
            botId: "bot_new",
            botName: "巡检搭档",
            sessionId: "sess_new_dm",
            threadRootId: "msg_root_1",
            title: "全组告警静音",
            shortName: "mute-alerts",
            state: "person/answer",
            strength: "explicit",
            canRetry: false,
            preview: "等待确认",
            attention: { id: "att_1", question: attention.question },
            createdAt: "2026-12-02T10:01:30.000Z",
            updatedAt: "2026-12-02T10:02:05.000Z"
          }
        }
      });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 5,
        sessionId: "sess_new_dm",
        runId: "run_att",
        timestamp: "2026-12-02T10:02:06.000Z",
        event: {
          type: "bot.attention.requested",
          attention
        }
      });
    });
    expect(screen.queryByTestId("bot-activity-status-bar")).toBeNull();
    expect(useHarnessStore.getState().pendingInterrupt).toBeNull();

    rerender(
      <>
        <BotActivityStatusBar />
        <BotAttentionCards />
      </>
    );

    const cardEl = screen.getByTestId("bot-attention-card-att_1");
    expect(within(cardEl).getByText("待你回答")).toBeTruthy();
    expect(within(cardEl).getByText("是否执行全组告警静音 1 小时？")).toBeTruthy();
    expect(cardEl.textContent).not.toContain("输入回复或点击操作后将继续执行");
    expect(cardEl.textContent).not.toContain("收起卡片不会拒绝任务");

    // #332 输入框设置 fullWidth 独占首行，无模板占位符，操作按钮位于独立第二行
    const attInput = screen.getByTestId("bot-attention-input-att_1") as HTMLInputElement;
    const approveBtn = screen.getByTestId("bot-attention-approve-att_1");
    expect(attInput.className).toContain("w-full");
    expect(attInput.getAttribute("placeholder")).toBeNull();
    expect(attInput.parentElement).not.toBe(approveBtn.parentElement?.parentElement);

    // 点击暂时收起按钮：仅本地收起，绝不调用 session.send
    fireEvent.click(screen.getByTestId("bot-attention-dismiss-att_1"));
    expect(callSpy.mock.calls.some(([m]) => m === "session.send")).toBe(false);
    expect(screen.getByTestId("bot-attention-dismissed-bar").textContent).toContain(
      "还有 1 项待你回答"
    );

    // 重新展开并点击「同意继续」，以话题回复（带 replyToMessageId）发送给对应 Worker
    fireEvent.click(screen.getByTestId("bot-attention-reopen-btn"));
    fireEvent.click(screen.getByTestId("bot-attention-approve-att_1"));
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("session.send", {
        sessionId: "sess_new_dm",
        content: "同意继续",
        attachments: [],
        replyToMessageId: "msg_root_1"
      });
    });

    // #327 群聊场景下按 recipientUserId 过滤，非指定成员不可见他人的待回答卡片
    act(() => {
      useHarnessStore.setState({
        currentUser: {
          id: "usr_viewer_b",
          email: "b@example.com",
          displayName: "成员B",
          platformRole: "user",
          status: "active",
          createdAt: "2026-12-02T10:00:00.000Z"
        },
        sessions: [
          {
            id: "sess_grp_att",
            title: "运维值班群",
            kind: "group",
            status: "idle",
            workspaceRoot: "/workspace",
            permissionMode: "auto",
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:02:00.000Z",
            lastSeq: 1
          }
        ],
        activeSessionId: "sess_grp_att",
        pendingBotAttentions: [
          {
            id: "att_only_a",
            ticketId: "tkt_a",
            ticketTitle: "审批工单A",
            botId: "bot_sa",
            botName: "运维助手",
            sessionId: "sess_grp_att",
            recipientUserId: "usr_member_a",
            threadRootId: "msg_a",
            question: "仅限成员A拍板的问题",
            createdAt: "2026-12-02T10:02:00.000Z"
          }
        ],
        dismissedAttentionIds: {}
      });
    });
    expect(screen.queryByTestId("bot-attention-card-att_only_a")).toBeNull();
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

  it("supports short on-demand sharing selector for owners and read-only view for shared recipients", async () => {
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "bot.list") {
        return [
          {
            id: "bot_own",
            name: "我的助理",
            dmSessionId: "sess_own",
            isOwner: true,
            shareScope: "private",
            sharedUserIds: [],
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          },
          {
            id: "bot_shared",
            name: "同事助理",
            dmSessionId: "sess_shared",
            isOwner: false,
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          }
        ];
      }
      if (method === "bot.get") {
        if (params?.botId === "bot_shared") {
          return {
            id: "bot_shared",
            name: "同事助理",
            dmSessionId: "sess_shared",
            isOwner: false,
            instructions: "同事创建的职责",
            memoryContent: "- 我的个人记忆",
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          };
        }
        return {
          id: "bot_own",
          name: "我的助理",
          dmSessionId: "sess_own",
          isOwner: true,
          shareScope: "private",
          sharedUserIds: [],
          instructions: "个人职责",
          memoryContent: "",
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z"
        };
      }
      if (method === "bot.update") {
        return {
          id: "bot_own",
          name: "我的助理",
          dmSessionId: "sess_own",
          isOwner: true,
          shareScope: params?.shareScope ?? "users",
          sharedUserIds: params?.sharedUserIds ?? ["usr_lisi"],
          instructions: "个人职责",
          memoryContent: "",
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:10:00.000Z"
        };
      }
      if (method === "org.members") {
        return [
          { userId: "usr_zhangsan", displayName: "张三" },
          { userId: "usr_lisi", displayName: "李四" }
        ];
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
      currentUser: {
        id: "usr_zhangsan",
        email: "zhangsan@bot.test",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      orgMembers: [
        { userId: "usr_zhangsan", displayName: "张三" },
        { userId: "usr_lisi", displayName: "李四" }
      ],
      bots: [
        {
          id: "bot_own",
          name: "我的助理",
          dmSessionId: "sess_own",
          isOwner: true,
          shareScope: "private",
          sharedUserIds: [],
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z"
        },
        {
          id: "bot_shared",
          name: "同事助理",
          dmSessionId: "sess_shared",
          isOwner: false,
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

    // 创建者看到分享短选择，可以选「指定的人」并勾选李四后保存
    await screen.findByTestId("customize-bot-share-section");
    await waitFor(() => {
      expect((screen.getByTestId("customize-bot-name-input") as HTMLInputElement).value).toBe(
        "我的助理"
      );
    });
    fireEvent.click(screen.getByTestId("customize-bot-share-users"));
    fireEvent.click(await screen.findByTestId("customize-bot-share-user-usr_lisi"));
    fireEvent.click(screen.getByTestId("customize-bot-save-btn"));

    await waitFor(() => {
      const updateCall = callSpy.mock.calls.find(([m]) => m === "bot.update");
      expect(updateCall?.[1]).toMatchObject({
        botId: "bot_own",
        shareScope: "users",
        sharedUserIds: ["usr_lisi"]
      });
    });

    // 切换到非自己创建的被分享 Bot：只读态、无分享开关、无保存按钮
    fireEvent.click(screen.getByTestId("customize-select-bot-bot_shared"));
    const nameInput = (await screen.findByTestId(
      "customize-bot-name-input"
    )) as HTMLInputElement;
    await waitFor(() => {
      expect(nameInput.value).toBe("同事助理");
    });
    expect(nameInput.readOnly).toBe(true);
    expect(
      (screen.getByTestId("customize-bot-instructions-input") as HTMLTextAreaElement).readOnly
    ).toBe(true);
    expect(
      (screen.getByTestId("customize-bot-memory-input") as HTMLTextAreaElement).readOnly
    ).toBe(true);
    expect(screen.queryByTestId("customize-bot-share-section")).toBeNull();
    expect(screen.queryByTestId("customize-bot-save-btn")).toBeNull();
  });

  it("supports removing a member/bot and leaving a group from the member popover without badges or toasts", async () => {
    const grpSession: SessionSummary = {
      id: "sess_grp_members",
      title: "联调协同群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_zhangsan", name: "张三", canRemove: false },
        { type: "user", id: "usr_lisi", name: "李四", canRemove: true },
        { type: "bot", id: "bot_1", name: "周报助手", canRemove: true }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:00:00.000Z"
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.updateParticipants") {
        const rem = params?.removeParticipant as { type: "user" | "bot"; id: string } | undefined;
        return {
          ...grpSession,
          participants: (grpSession.participants ?? []).filter(
            (p) => !(rem && p.type === rem.type && p.id === rem.id)
          )
        };
      }
      if (method === "bot.list") {
        return [
          {
            id: "bot_1",
            name: "周报助手",
            dmSessionId: "sess_bot_1",
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          }
        ];
      }
      if (method === "session.create") {
        return {
          id: "sess_new_blank",
          title: "新对话",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "",
          lastSeq: 0,
          createdAt: "2026-12-02T10:10:00.000Z",
          updatedAt: "2026-12-02T10:10:00.000Z"
        };
      }
      if (method === "session.get") {
        return {
          session: {
            id: String(params?.sessionId ?? "sess_new_blank"),
            title: "新对话",
            status: "idle",
            permissionMode: "auto",
            workspaceRoot: "",
            lastSeq: 0,
            createdAt: "2026-12-02T10:10:00.000Z",
            updatedAt: "2026-12-02T10:10:00.000Z"
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: []
        };
      }
      return {};
    });

    const showToastSpy = vi.fn();
    const origShowToast = useHarnessStore.getState().showToast;
    const origBootstrapControlCenter = useHarnessStore.getState().bootstrapControlCenter;

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      currentUser: {
        id: "usr_zhangsan",
        email: "zhangsan@bot.test",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      sessions: [grpSession],
      activeSessionId: grpSession.id,
      bots: [
        {
          id: "bot_1",
          name: "周报助手",
          dmSessionId: "sess_bot_1",
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z"
        }
      ],
      orgMembers: [
        { userId: "usr_zhangsan", displayName: "张三" },
        { userId: "usr_lisi", displayName: "李四" }
      ],
      showToast: showToastSpy,
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    try {
      render(<WorkbenchLayout platformBridge={defaultBridge} />);

      // 按需打开成员页：仅显示名字与头像，不展示创建者/运行状态徽章，且请出和退出按需出现
      expect(screen.queryByTestId("group-members-popover")).toBeNull();
      fireEvent.click(screen.getByTestId("header-group-members-btn"));
      const membersPane = await screen.findByTestId("im-right-panel-members");
      expect(within(membersPane).getByTestId("group-member-row-user-usr_zhangsan")).toBeTruthy();
      expect(within(membersPane).getByTestId("group-member-row-bot-bot_1")).toBeTruthy();
      expect(within(membersPane).queryByText("群主")).toBeNull();
      expect(within(membersPane).queryByText("运行中")).toBeNull();
      expect(within(membersPane).queryByTestId("group-remove-member-bot-bot_1")).toBeNull();
      expect(within(membersPane).queryByTestId("group-leave-btn")).toBeNull();

      // 点击成员行更多操作再请出 Bot：先弹出克制的二次确认，取消则不做变更，确认后才移除且不弹 Toast (#352)
      fireEvent.click(within(membersPane).getByTestId("group-member-actions-btn-bot-bot_1"));
      fireEvent.click(within(membersPane).getByTestId("group-remove-member-bot-bot_1"));
      const removeDialog = await screen.findByTestId("group-member-confirm-dialog");
      expect(removeDialog.textContent).toContain("周报助手");
      expect(
        callSpy.mock.calls.some(([method]) => method === "session.updateParticipants")
      ).toBe(false);
      fireEvent.click(within(removeDialog).getByTestId("group-member-confirm-cancel-btn"));
      expect(screen.queryByTestId("group-member-confirm-dialog")).toBeNull();
      expect(
        useHarnessStore
          .getState()
          .sessions.find((s) => s.id === grpSession.id)
          ?.participants?.some((p) => p.id === "bot_1")
      ).toBe(true);

      fireEvent.click(within(membersPane).getByTestId("group-member-actions-btn-bot-bot_1"));
      fireEvent.click(within(membersPane).getByTestId("group-remove-member-bot-bot_1"));
      const removeDialogConfirm = await screen.findByTestId("group-member-confirm-dialog");
      fireEvent.click(within(removeDialogConfirm).getByTestId("group-member-confirm-submit-btn"));
      await waitFor(() => {
        expect(
          useHarnessStore
            .getState()
            .sessions.find((s) => s.id === grpSession.id)
            ?.participants?.some((p) => p.id === "bot_1")
        ).toBe(false);
      });
      expect(showToastSpy).not.toHaveBeenCalled();

      // 从底部更多菜单按需点击「退出群聊」：先弹出二次确认，取消保留群聊，确认后移除且不弹 Toast (#352)
      fireEvent.click(within(membersPane).getByTestId("group-members-more-btn"));
      fireEvent.click(within(membersPane).getByTestId("group-leave-btn"));
      const leaveDialog = await screen.findByTestId("group-member-confirm-dialog");
      expect(leaveDialog.textContent).toContain("联调协同群");
      fireEvent.click(within(leaveDialog).getByTestId("group-member-confirm-cancel-btn"));
      expect(screen.queryByTestId("group-member-confirm-dialog")).toBeNull();
      expect(useHarnessStore.getState().sessions.some((s) => s.id === grpSession.id)).toBe(true);

      fireEvent.click(within(membersPane).getByTestId("group-members-more-btn"));
      fireEvent.click(within(membersPane).getByTestId("group-leave-btn"));
      const leaveDialogConfirm = await screen.findByTestId("group-member-confirm-dialog");
      fireEvent.click(within(leaveDialogConfirm).getByTestId("group-member-confirm-submit-btn"));
      await waitFor(() => {
        expect(useHarnessStore.getState().sessions.some((s) => s.id === grpSession.id)).toBe(false);
      });
      expect(showToastSpy).not.toHaveBeenCalled();
    } finally {
      useHarnessStore.setState({
        showToast: origShowToast,
        bootstrapControlCenter: origBootstrapControlCenter
      });
    }
  });

  it("supports deleting own bot with short inline confirmation inside CustomizeModal, hides delete for non-owners, and avoids sidebar delete-bot buttons", async () => {
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "bot.list") {
        return [
          {
            id: "bot_own",
            name: "待删助理",
            dmSessionId: "sess_dm_own",
            isOwner: true,
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          },
          {
            id: "bot_other",
            name: "他人助理",
            dmSessionId: "sess_dm_other",
            isOwner: false,
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          }
        ];
      }
      if (method === "bot.get") {
        if (params?.botId === "bot_other") {
          return {
            id: "bot_other",
            name: "他人助理",
            dmSessionId: "sess_dm_other",
            isOwner: false,
            instructions: "他人创建",
            memoryContent: "",
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          };
        }
        return {
          id: "bot_own",
          name: "待删助理",
          dmSessionId: "sess_dm_own",
          isOwner: true,
          instructions: "我的助理",
          memoryContent: "",
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z"
        };
      }
      if (method === "bot.delete") {
        if (params?.botId === "bot_own") {
          return { deleted: true };
        }
        throw new Error("仅创建者可删除该 Bot。");
      }
      if (method === "session.delete") {
        return { deleted: true };
      }
      if (method === "session.get") {
        return {
          session: {
            id: String(params?.sessionId ?? "sess_grp_keep"),
            title: "协同群",
            kind: "group",
            participants: [{ type: "user", id: "u1", name: "张三" }],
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
          artifacts: []
        };
      }
      if (method === "skills.list" || method === "memories.list") {
        return [];
      }
      return {};
    });

    const dmOwn: SessionSummary = {
      id: "sess_dm_own",
      title: "待删助理",
      kind: "bot_dm",
      botId: "bot_own",
      lastMessagePreview: "收到",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:05:00.000Z"
    };
    const grpKeep: SessionSummary = {
      id: "sess_grp_keep",
      title: "协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u1", name: "张三" },
        { type: "bot", id: "bot_own", name: "待删助理" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:04:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "unauthenticated",
      customizeModalOpen: true,
      activeSessionId: "sess_dm_own",
      sessions: [dmOwn, grpKeep],
      bots: [
        {
          id: "bot_own",
          name: "待删助理",
          dmSessionId: "sess_dm_own",
          isOwner: true,
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z"
        },
        {
          id: "bot_other",
          name: "他人助理",
          dmSessionId: "sess_dm_other",
          isOwner: false,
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

    render(
      <ContextMenuProvider>
        <LeftSidebar />
        <CustomizeModal />
      </ContextMenuProvider>
    );

    // 侧栏会话行上不常驻删除 Bot 按钮
    expect(screen.queryByTestId("sidebar-delete-bot-bot_own")).toBeNull();

    // 切到非创建者的 Bot：看不到删除入口
    fireEvent.click(screen.getByTestId("customize-select-bot-bot_other"));
    await waitFor(() => {
      expect((screen.getByTestId("customize-bot-name-input") as HTMLInputElement).value).toBe(
        "他人助理"
      );
    });
    expect(screen.queryByTestId("customize-bot-delete-btn")).toBeNull();

    // 切回自己的 Bot，打开行内短确认 -> 取消 -> 再确认删除
    fireEvent.click(screen.getByTestId("customize-select-bot-bot_own"));
    await waitFor(() => {
      expect((screen.getByTestId("customize-bot-name-input") as HTMLInputElement).value).toBe(
        "待删助理"
      );
    });

    fireEvent.click(screen.getByTestId("customize-bot-delete-btn"));
    const confirmBox = screen.getByTestId("customize-bot-delete-confirm");
    expect(confirmBox.textContent).toContain("待删助理");
    expect(confirmBox.textContent).toContain("群聊");
    fireEvent.click(screen.getByTestId("customize-bot-delete-cancel-btn"));
    expect(screen.queryByTestId("customize-bot-delete-confirm")).toBeNull();

    fireEvent.click(screen.getByTestId("customize-bot-delete-btn"));
    fireEvent.click(screen.getByTestId("customize-bot-delete-confirm-btn"));

    await waitFor(() => {
      const stateAfter = useHarnessStore.getState();
      expect(stateAfter.bots.some((b) => b.id === "bot_own")).toBe(false);
      expect(stateAfter.sessions.some((s) => s.id === "sess_dm_own")).toBe(false);
      const updatedGrp = stateAfter.sessions.find((s) => s.id === "sess_grp_keep");
      expect(updatedGrp?.participants?.some((p) => p.type === "bot" && p.id === "bot_own")).toBe(
        false
      );
    });

    // 只删对话（deleteSession）不误删 remaining bot
    await useHarnessStore.getState().deleteSession("sess_grp_keep");
    expect(callSpy.mock.calls.some(([m]) => m === "session.delete")).toBe(true);
    expect(useHarnessStore.getState().bots.some((b) => b.id === "bot_other")).toBe(true);
  });

  it("reuses composer stop action during active bot work, allows stopping individual bots in group chat, and shows short error toast on failure (#262)", async () => {
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.abort") {
        if (params?.botId === "bot_fail") {
          return { aborted: false, reason: "未能确认停止当前任务，已拦截本次结果送回。" };
        }
        return {
          aborted: true,
          abortedBotIds: params?.botId ? [String(params.botId)] : ["bot_a"]
        };
      }
      return {};
    });

    const showToastSpy = vi.fn();
    const origShowToast = useHarnessStore.getState().showToast;
    const origBootstrapControlCenter = useHarnessStore.getState().bootstrapControlCenter;

    const grpSession: SessionSummary = {
      id: "sess_grp_stop",
      title: "双 Bot 协同群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_1", name: "张三" },
        { type: "bot", id: "bot_a", name: "发布助手" },
        { type: "bot", id: "bot_b", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T01:00:00.000Z",
      updatedAt: "2026-12-03T01:00:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      settings: baseSettings,
      sessions: [grpSession],
      activeSessionId: grpSession.id,
      activeSessionStatus: "idle",
      botRouterStates: [
        {
          botId: "bot_a",
          botName: "发布助手",
          state: "thinking",
          updatedAt: "2026-12-03T01:01:00.000Z"
        },
        {
          botId: "bot_b",
          botName: "周报助手",
          state: "thinking",
          updatedAt: "2026-12-03T01:01:00.000Z"
        }
      ],
      showToast: showToastSpy,
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    try {
      render(<WorkbenchLayout platformBridge={defaultBridge} />);

      // 空输入且有忙碌 Bot 时，主发送按钮位切换为停止按钮
      const composerStop = await screen.findByTestId("composer-stop-btn");
      expect(composerStop).toBeTruthy();

      // 一旦输入口头叫停文字（如「先停一下」），立即切换回可点击的发送按钮，不锁输入
      const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "先停一下" } });
      expect(screen.queryByTestId("composer-stop-btn")).toBeNull();
      expect(screen.getByRole("button", { name: "发送消息" })).toBeTruthy();

      // 清空输入恢复停止按钮
      fireEvent.change(input, { target: { value: "" } });
      expect(screen.getByTestId("composer-stop-btn")).toBeTruthy();

      expect(screen.getByTestId("bot-activity-status-bar").textContent).toContain(
        "发布助手、周报助手 思考中…"
      );
      expect(screen.queryByTestId("bot-activity-stop-bot_a")).toBeNull();
      expect(screen.queryByTestId("bot-activity-stop-bot_b")).toBeNull();

      // 多 Bot 同时活跃时点击输入栏停止按钮 -> 调用 session.abort 全停
      fireEvent.click(screen.getByTestId("composer-stop-btn"));
      await waitFor(() => {
        expect(callSpy).toHaveBeenCalledWith("session.abort", {
          sessionId: grpSession.id
        });
      });

      // 只剩 1 个忙碌 Bot 时再点底部停止按钮，自动带上 bot_b
      act(() => {
        useHarnessStore.setState({
          botRouterStates: [
            {
              botId: "bot_b",
              botName: "周报助手",
              state: "thinking",
              updatedAt: "2026-12-03T01:01:00.000Z"
            }
          ]
        });
      });
      fireEvent.click(screen.getByTestId("composer-stop-btn"));
      await waitFor(() => {
        expect(callSpy).toHaveBeenCalledWith("session.abort", {
          sessionId: grpSession.id,
          botId: "bot_b"
        });
      });

      // 验证失败时只提示一句简短中文原因
      await act(async () => {
        await useHarnessStore.getState().abortRun({ botId: "bot_fail", invocationId: "inv_fail" });
      });
      expect(showToastSpy).toHaveBeenCalledWith("未能确认停止当前任务，已拦截本次结果送回。");
    } finally {
      useHarnessStore.setState({
        showToast: origShowToast,
        bootstrapControlCenter: origBootstrapControlCenter
      });
    }
  });

  it("replaces RightInspector with Bot/group right panel while blocking workbench toggles/shortcuts, keeping desktop window controls, and restoring direct sessions (#264/#287)", async () => {
    const directSession: SessionSummary = {
      id: "sess_direct_insp",
      title: "普通工作台会话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T02:00:00.000Z",
      updatedAt: "2026-12-03T02:00:00.000Z"
    };
    const dmSession: SessionSummary = {
      id: "sess_dm_insp",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T02:01:00.000Z",
      updatedAt: "2026-12-03T02:01:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_insp",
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
      createdAt: "2026-12-03T02:02:00.000Z",
      updatedAt: "2026-12-03T02:02:00.000Z"
    };

    const origInnerWidth = window.innerWidth;
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const desktopBridge = {
      ...defaultBridge,
      platform: "windows" as const,
      isDesktop: true,
      minimizeWindow: vi.fn(async () => {}),
      toggleMaximizeWindow: vi.fn(async () => {}),
      closeWindow: vi.fn(async () => {})
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      settings: baseSettings,
      sessions: [directSession, dmSession, grpSession],
      bots: [
        {
          id: "bot_1",
          name: "周报助手",
          instructions: "汇总每周重点进展",
          dmSessionId: dmSession.id,
          createdAt: "2026-12-03T02:01:00.000Z",
          updatedAt: "2026-12-03T02:01:00.000Z"
        }
      ],
      activeSessionId: directSession.id,
      rightInspectorOpen: true,
      imRightPanelTab: "details",
      openPanels: []
    });

    try {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1440
      });

      const { rerender } = render(<WorkbenchLayout platformBridge={desktopBridge} />);

      // 普通 direct 会话保留右侧检查器与 5 个工作台入口
      const directInspector = screen.getByLabelText("右侧检查器");
      expect(within(directInspector).getByTitle("打开/关闭终端 (Ctrl+`)")).toBeTruthy();
      expect(within(directInspector).getByTitle("打开/关闭 Diff 审查")).toBeTruthy();
      expect(within(directInspector).getByTitle("打开/关闭内置浏览器 / noVNC")).toBeTruthy();
      expect(within(directInspector).getByTitle("打开/关闭文件浏览")).toBeTruthy();
      expect(within(directInspector).getByTestId("inspector-toggle-trace-btn")).toBeTruthy();
      expect(screen.queryByTestId("im-right-panel")).toBeNull();

      // 切换到 bot_dm（即使预设了 openPanels）：右侧替换为对话右侧栏（详情 / 资料库），无工作台检查器与任何工作台面板，且桌面窗口控件唯一
      act(() => {
        useHarnessStore.setState({
          activeSessionId: dmSession.id,
          openPanels: ["terminal", "files", "diff"]
        });
      });
      rerender(<WorkbenchLayout platformBridge={desktopBridge} />);

      expect(screen.queryByLabelText("右侧检查器")).toBeNull();
      expect(screen.queryByRole("button", { name: "展开右侧检查器" })).toBeNull();
      const dmRightPanel = screen.getByTestId("im-right-panel");
      expect(within(dmRightPanel).getByTestId("im-right-tab-details").getAttribute("aria-selected")).toBe("true");
      expect(within(dmRightPanel).getByTestId("im-right-tab-library")).toBeTruthy();
      expect(within(dmRightPanel).queryByTestId("im-right-tab-members")).toBeNull();
      expect(screen.queryByTitle("打开/关闭终端 (Ctrl+`)")).toBeNull();
      expect(screen.queryByTitle("打开/关闭 Diff 审查")).toBeNull();
      expect(screen.queryByTitle("打开/关闭文件浏览")).toBeNull();
      expect(screen.queryByTestId("inspector-toggle-trace-btn")).toBeNull();
      expect(screen.queryByTitle("打开/关闭内置浏览器 / noVNC")).toBeNull();
      expect(screen.queryByRole("region", { name: "终端" })).toBeNull();
      expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);

      // 尝试通过 store action 或 Ctrl+` 打开工作台面板均被拦截
      act(() => {
        useHarnessStore.getState().togglePanel("trace");
        useHarnessStore.getState().openBrowserPanel("browser");
        useHarnessStore.getState().openDiff("diff_1");
        void useHarnessStore.getState().openTracePanel("run_1");
      });
      fireEvent.keyDown(window, { key: "`", ctrlKey: true });
      expect(screen.queryByRole("region", { name: "终端" })).toBeNull();

      // 切换到 group 并在紧凑屏（1024px）下验证：不渲染工作台检查器与「关闭紧凑检查器」，按需可展开对话右侧栏抽屉且桌面窗口控件唯一
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1024
      });
      fireEvent(window, new Event("resize"));
      act(() => {
        useHarnessStore.setState({ activeSessionId: grpSession.id, rightInspectorOpen: false });
      });
      rerender(<WorkbenchLayout platformBridge={desktopBridge} />);

      expect(screen.queryByLabelText("右侧检查器")).toBeNull();
      expect(screen.queryByLabelText("关闭紧凑检查器")).toBeNull();
      expect(screen.queryByRole("button", { name: "展开右侧检查器" })).toBeNull();
      expect(screen.getByTestId("im-right-panel-expand-btn")).toBeTruthy();
      expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);

      fireEvent.click(screen.getByTestId("im-right-panel-expand-btn"));
      expect(screen.getByTestId("im-right-panel")).toBeTruthy();
      expect(screen.getByTestId("im-right-tab-members")).toBeTruthy();
      expect(screen.getByLabelText("关闭右侧栏")).toBeTruthy();
      expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);

      // 恢复宽屏并切回 direct 会话：右侧检查器与工作台入口完好恢复
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 1440
      });
      fireEvent(window, new Event("resize"));
      act(() => {
        useHarnessStore.setState({ activeSessionId: directSession.id, openPanels: [], rightInspectorOpen: true });
      });
      rerender(<WorkbenchLayout platformBridge={desktopBridge} />);

      const restoredInspector = screen.getByLabelText("右侧检查器");
      expect(within(restoredInspector).getByTitle("打开/关闭终端 (Ctrl+`)")).toBeTruthy();
      expect(within(restoredInspector).getByTestId("inspector-toggle-trace-btn")).toBeTruthy();
      expect(screen.queryByTestId("im-right-panel")).toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: origInnerWidth
      });
      useHarnessStore.setState({ bootstrapControlCenter: origBootstrap });
    }
  });

  it("hides LiveTodoStrip, compaction banner, inline diff pills, and terminal context menu in bot_dm and group while keeping them in direct sessions (#264)", () => {
    const directSession: SessionSummary = {
      id: "sess_direct_proc",
      title: "普通工作台会话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T02:10:00.000Z",
      updatedAt: "2026-12-03T02:10:00.000Z"
    };
    const dmSession: SessionSummary = {
      id: "sess_dm_proc",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T02:11:00.000Z",
      updatedAt: "2026-12-03T02:11:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_proc",
      title: "研发协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u1", name: "张三" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T02:12:00.000Z",
      updatedAt: "2026-12-03T02:12:00.000Z"
    };

    const sampleMessages = [
      {
        id: "u_1",
        role: "user" as const,
        text: "帮我整理周报",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T02:10:01.000Z",
        isStreaming: false
      },
      {
        id: "a_1",
        role: "assistant" as const,
        text: "本周核心进展已整理完毕。",
        toolCalls: [],
        diffs: [
          {
            diffId: "diff_1",
            filePath: "weekly.md",
            additions: 12,
            deletions: 2,
            patch: "@@ -1,2 +1,12 @@",
            timestamp: "2026-12-03T02:10:05.000Z"
          }
        ],
        artifacts: [],
        createdAt: "2026-12-03T02:10:05.000Z",
        isStreaming: false
      }
    ];
    const sampleTodos = [
      {
        id: "todo_1",
        content: "收集本周提交记录",
        status: "in_progress" as const
      }
    ];
    const sampleCompactions = [
      {
        id: "cmp_1",
        trigger: "auto" as const,
        beforeTokens: 24_000,
        afterTokens: 4_200,
        summarizedCount: 6,
        timestamp: "2026-12-03T02:10:08.000Z"
      }
    ];

    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      settings: baseSettings,
      sessions: [directSession, dmSession, grpSession],
      activeSessionId: dmSession.id,
      messages: sampleMessages,
      todos: sampleTodos,
      compactions: sampleCompactions
    });

    try {
      const { container, rerender } = render(
        <>
          <WorkbenchLayout platformBridge={defaultBridge} />
          <LiveTodoStrip />
        </>
      );

      // bot_dm 会话不渲染待办清单、上下文压缩条与 Diff 胶囊
      expect(screen.queryByRole("region", { name: "待办清单" })).toBeNull();
      expect(screen.queryByTestId("chat-compaction-banner")).toBeNull();
      expect(screen.queryByText(/上下文已自动压缩/)).toBeNull();
      expect(container.querySelector('[data-pill-kind="diff"]')).toBeNull();

      // bot_dm 空白区右键菜单正常打开，不再包含「切换视图密度」与「切换内置终端」(#264/#319)
      const dmViewport = container.querySelector('[data-testid="main-conversation-column"] .slim-scroll');
      expect(dmViewport).toBeTruthy();
      fireEvent.contextMenu(dmViewport!);
      expect(screen.queryByText("切换视图密度")).toBeNull();
      expect(screen.queryByText("切换内置终端")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // group 会话同样隐藏待办清单、上下文压缩条与 Diff 胶囊
      act(() => {
        useHarnessStore.setState({ activeSessionId: grpSession.id });
      });
      rerender(
        <>
          <WorkbenchLayout platformBridge={defaultBridge} />
          <LiveTodoStrip />
        </>
      );
      expect(screen.queryByRole("region", { name: "待办清单" })).toBeNull();
      expect(screen.queryByTestId("chat-compaction-banner")).toBeNull();
      expect(container.querySelector('[data-pill-kind="diff"]')).toBeNull();

      // 切回普通 direct 会话后，待办清单、上下文压缩提示与 Diff 胶囊均正常显示
      act(() => {
        useHarnessStore.setState({ activeSessionId: directSession.id });
      });
      rerender(
        <>
          <WorkbenchLayout platformBridge={defaultBridge} />
          <LiveTodoStrip />
        </>
      );
      expect(screen.getAllByRole("region", { name: "待办清单" }).length).toBeGreaterThan(0);
      const banner = screen.getByTestId("chat-compaction-banner");
      expect(banner.textContent).toContain("上下文已自动压缩");
      expect(banner.textContent).toContain("Token");
      expect(container.querySelector('[data-pill-kind="diff"]')).toBeTruthy();

      const directViewport = container.querySelector('[data-testid="main-conversation-column"] .slim-scroll');
      expect(directViewport).toBeTruthy();
      fireEvent.contextMenu(directViewport!);
      expect(screen.getByText("切换视图密度")).toBeTruthy();
      expect(screen.getByText("切换内置终端")).toBeTruthy();
    } finally {
      useHarnessStore.setState({ bootstrapControlCenter: origBootstrap });
    }
  });

  it("renders quiet IM composer chrome (attach button, no status bar or plus menu, clean placeholder) in bot_dm and group while keeping workbench controls in direct sessions (#263)", async () => {
    const pickFilesSpy = vi.fn(async () => []);
    const customBridge = {
      ...defaultBridge,
      pickFiles: pickFilesSpy
    };
    const origBootstrapControlCenter = useHarnessStore.getState().bootstrapControlCenter;
    const dmSession: SessionSummary = {
      id: "sess_bot_dm_im_263",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:05:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_im_263",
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
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:06:00.000Z"
    };
    const directSession: SessionSummary = {
      id: "sess_direct_im_263",
      title: "普通工作台对话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:07:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u1",
        email: "zhangsan@bot.test",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      sessions: [dmSession, grpSession, directSession],
      activeSessionId: dmSession.id,
      settings: baseSettings,
      workspaceTree: [{ name: "README.md", path: "README.md", kind: "file" }],
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {})
    });

    try {
      const { rerender } = render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={customBridge} />
        </ContextMenuProvider>
      );

      // 1) bot_dm：无模型、推理、权限、上下文环与 + 扩展菜单，仅保留安静附件按钮与 IM 占位符
      expect(screen.queryByLabelText("当前模型")).toBeNull();
      expect(screen.queryByTestId("session-reasoning-select")).toBeNull();
      expect(screen.queryByLabelText("执行权限模式")).toBeNull();
      expect(screen.queryByTestId("context-ring-gauge")).toBeNull();
      expect(screen.queryByRole("button", { name: "添加上下文" })).toBeNull();
      const dmAttachBtn = screen.getByTestId("composer-attach-btn");
      expect(dmAttachBtn.getAttribute("aria-label")).toBe("添加文件或图片");
      const dmInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      expect(dmInput.placeholder).toBe("输入消息...");

      fireEvent.click(dmAttachBtn);
      await waitFor(() => {
        expect(pickFilesSpy).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByTestId("composer-plus-menu")).toBeNull();

      // bot_dm 中输入 @ 不回落到工作区文件路径补全
      fireEvent.change(dmInput, { target: { value: "@" } });
      expect(screen.queryByTestId("file-mention-menu")).toBeNull();
      fireEvent.change(dmInput, { target: { value: "" } });

      // 2) group：同样无工作台状态条与 + 扩展菜单，保留安静附件按钮与群内 @ 点名
      act(() => {
        useHarnessStore.setState({ activeSessionId: grpSession.id });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={customBridge} />
        </ContextMenuProvider>
      );
      expect(screen.queryByLabelText("当前模型")).toBeNull();
      expect(screen.queryByTestId("session-reasoning-select")).toBeNull();
      expect(screen.queryByLabelText("执行权限模式")).toBeNull();
      expect(screen.queryByTestId("context-ring-gauge")).toBeNull();
      expect(screen.queryByRole("button", { name: "添加上下文" })).toBeNull();
      const grpAttachBtn = screen.getByTestId("composer-attach-btn");
      expect(grpAttachBtn).toBeTruthy();
      const grpInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      expect(grpInput.placeholder).toBe("输入消息...");
      fireEvent.change(grpInput, { target: { value: "@" } });
      expect(screen.getByTestId("group-mention-menu")).toBeTruthy();
      fireEvent.change(grpInput, { target: { value: "" } });

      // 3) direct：保持原有工作台状态条、+ 菜单与斜杠占位符不变
      act(() => {
        useHarnessStore.setState({ activeSessionId: directSession.id });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={customBridge} />
        </ContextMenuProvider>
      );
      expect(screen.getByLabelText("当前模型")).toBeTruthy();
      expect(screen.getByTestId("session-reasoning-select")).toBeTruthy();
      expect(screen.getByLabelText("执行权限模式")).toBeTruthy();
      expect(screen.getByTestId("context-ring-gauge")).toBeTruthy();
      expect(screen.getByRole("button", { name: "添加上下文" })).toBeTruthy();
      expect(screen.queryByTestId("composer-attach-btn")).toBeNull();
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).placeholder).toBe(
        "输入 / 查看快捷命令"
      );
    } finally {
      useHarnessStore.setState({
        workspaceTree: [],
        bootstrapControlCenter: origBootstrapControlCenter
      });
    }
  }, 15_000);

  it.each(["bot_dm", "group", "direct"] as const)("applies workbench send gates only to direct sessions (%s, #366)", async (kind) => {
    const previous = useHarnessStore.getState();
    const now = new Date().toISOString();
    const session: SessionSummary = {
      id: "sess_model_gate_366", kind, title: "周报对话", status: "idle", permissionMode: "auto",
      workspaceRoot: "", lastSeq: 1, createdAt: now, updatedAt: now
    };
    const image = { id: "img_366", name: "周报.png", kind: "image", path: "/周报.png", mimeType: "image/png" } as const;
    const call = vi.fn(async (method: string) => method === "session.list" ? [session] : { runId: "run_366" });
    const noModels = { ...baseSettings, models: [] };
    const textOnlyModel = { ...baseSettings, models: baseSettings.models.map((m) => ({ ...m, supportsVision: false })) };
    const isIm = kind !== "direct";
    try {
      useHarnessStore.setState({
        executionMode: "cloud", activeSessionId: session.id, activeSessionStatus: "idle", sessions: [session],
        settings: noModels, pendingAttachments: [], cloudSyncStatus: "synced", sessionSyncById: {},
        init: vi.fn(async () => {}), bootstrapControlCenter: vi.fn(async () => {}),
        client: { call, subscribe: () => () => {}, getBaseUrl: () => "http://127.0.0.1:17721" } as unknown as typeof previous.client
      });
      render(<ContextMenuProvider><WorkbenchLayout platformBridge={defaultBridge} /></ContextMenuProvider>);
      const input = screen.getByTestId("composer-input");
      fireEvent.change(input, { target: { value: "请看周报" } });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "发送消息" })));
      const textRequest = ["session.send", { sessionId: session.id, content: "请看周报", attachments: [] }] as const;
      const dock = screen.getByTestId("composer-dock");
      if (isIm) {
        expect(call).toHaveBeenCalledWith(...textRequest);
        expect(within(dock).queryByText("暂未配置可用模型")).toBeNull();
        expect(useHarnessStore.getState().settingsModalOpen).toBe(false);
      } else {
        expect(call).not.toHaveBeenCalledWith(...textRequest);
        expect(within(dock).getByText("暂未配置可用模型")).toBeTruthy();
      }

      act(() => useHarnessStore.setState({ settings: textOnlyModel, pendingAttachments: [image] }));
      fireEvent.change(input, { target: { value: "请看图片" } });
      const send = screen.getByRole<HTMLButtonElement>("button", { name: "发送消息" });
      expect(send.disabled).toBe(!isIm);
      expect(Boolean(screen.queryByTestId("vision-unsupported-warning"))).toBe(!isIm);
      if (isIm) {
        await act(async () => fireEvent.click(send));
        expect(call).toHaveBeenCalledWith("session.send", { sessionId: session.id, content: "请看图片", attachments: [image] });
      }
    } finally {
      cleanup();
      useHarnessStore.setState(previous);
    }
  });

  it("disables slash command palette, slash context menu entry, and slash execution (including skills) in bot_dm and group while keeping them active in direct sessions (#263)", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.send") {
        sentPayloads.push(params ?? {});
        return { runId: "run_im_263" };
      }
      return {};
    });
    const origBootstrapControlCenter = useHarnessStore.getState().bootstrapControlCenter;

    const dmSession: SessionSummary = {
      id: "sess_bot_dm_slash_263",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:05:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_slash_263",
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
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:06:00.000Z"
    };
    const directSession: SessionSummary = {
      id: "sess_direct_slash_263",
      title: "普通工作台对话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:07:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u1",
        email: "zhangsan@bot.test",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      sessions: [dmSession, grpSession, directSession],
      activeSessionId: dmSession.id,
      settings: baseSettings,
      skills: [
        {
          id: "weekly-report",
          name: "周报技能",
          description: "汇总周报",
          path: "/skills/weekly-report/SKILL.md",
          scope: "global",
          enabled: true,
          tokensEstimate: 120
        }
      ],
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    try {
      const { rerender } = render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      for (const targetSess of [dmSession, grpSession]) {
        act(() => {
          useHarnessStore.setState({ activeSessionId: targetSess.id });
        });
        rerender(
          <ContextMenuProvider>
            <WorkbenchLayout platformBridge={defaultBridge} />
          </ContextMenuProvider>
        );

        const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
        for (const probe of ["/", "/new", "/mode", "/weekly-report"]) {
          fireEvent.change(input, { target: { value: probe } });
          expect(screen.queryByTestId("composer-slash-palette")).toBeNull();
        }

        // 右键菜单不含「打开斜杠指令菜单」
        fireEvent.contextMenu(input);
        const menuPortal = document.querySelector('[data-context-menu-portal="true"]');
        expect(menuPortal).toBeTruthy();
        expect(within(menuPortal as HTMLElement).getByText("清空输入框")).toBeTruthy();
        expect(within(menuPortal as HTMLElement).queryByText("打开斜杠指令菜单")).toBeNull();
        fireEvent.keyDown(window, { key: "Escape" });

        // 直接发送斜杠文本与技能前缀，均作为普通聊天发送，不触发本地斜杠命令且不附带 skillId
        for (const slashText of [
          "/new",
          "/mode plan",
          "/routines",
          "/side 追问",
          "/compact",
          "/weekly-report 汇总"
        ]) {
          const prevSendCount = sentPayloads.length;
          fireEvent.change(input, { target: { value: slashText } });
          fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
          await waitFor(() => {
            expect(sentPayloads.length).toBe(prevSendCount + 1);
          });
          const lastPayload = sentPayloads[sentPayloads.length - 1];
          expect(lastPayload).toMatchObject({
            sessionId: targetSess.id,
            content: slashText
          });
          expect(lastPayload?.skillId).toBeUndefined();
          expect(useHarnessStore.getState().activeSessionId).toBe(targetSess.id);
          expect(useHarnessStore.getState().routinesModalOpen).toBe(false);
          expect(useHarnessStore.getState().sideChatOpen).toBe(false);
        }
      }

      expect(callSpy.mock.calls.some(([m]) => m === "session.create")).toBe(false);
      expect(callSpy.mock.calls.some(([m]) => m === "session.updateMode")).toBe(false);
      expect(callSpy.mock.calls.some(([m]) => m === "session.compact")).toBe(false);

      // 切回 direct 普通工作台会话后，斜杠命令面板与右键菜单入口保持可用
      act(() => {
        useHarnessStore.setState({ activeSessionId: directSession.id });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );
      const directInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      fireEvent.change(directInput, { target: { value: "/" } });
      expect(screen.getByTestId("composer-slash-palette")).toBeTruthy();

      fireEvent.contextMenu(directInput);
      const directMenuPortal = document.querySelector('[data-context-menu-portal="true"]');
      expect(directMenuPortal).toBeTruthy();
      expect(within(directMenuPortal as HTMLElement).getByText("打开斜杠指令菜单")).toBeTruthy();
    } finally {
      useHarnessStore.setState({
        skills: [],
        routinesModalOpen: false,
        sideChatOpen: false,
        bootstrapControlCenter: origBootstrapControlCenter
      });
    }
  }, 15_000);

  it("removes edit/fork/rewind/regenerate from user & assistant messages in bot_dm and group while keeping copy/quote and preserving direct session actions (#269)", async () => {
    const callSpy = vi.fn(async () => ({ ok: true }));
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origEnvironment = useHarnessStore.getState().environment;

    const grpSession: SessionSummary = {
      id: "sess_grp_im_269",
      title: "项目协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u_self", name: "张三" },
        { type: "user", id: "u_other", name: "李四" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 3,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:05:00.000Z"
    };
    const dmSession: SessionSummary = {
      id: "sess_dm_im_269",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:06:00.000Z"
    };
    const directSession: SessionSummary = {
      id: "sess_direct_269",
      title: "个人工作台会话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:07:00.000Z"
    };

    const groupMessages = [
      {
        id: "u_other_1",
        role: "user" as const,
        text: "李四的群内发言",
        sender: { kind: "user" as const, id: "u_other", name: "李四" },
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:01:00.000Z",
        isStreaming: false
      },
      {
        id: "u_self_1",
        role: "user" as const,
        text: "张三的群内发言",
        sender: { kind: "user" as const, id: "u_self", name: "张三" },
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:02:00.000Z",
        isStreaming: false
      },
      {
        id: "a_bot_1",
        role: "assistant" as const,
        text: "周报助手的群内回复",
        sender: { kind: "bot" as const, id: "bot_1", name: "周报助手" },
        turnUserMessageId: "u_self_1",
        checkpointId: "cp_grp_1",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:03:00.000Z",
        isStreaming: false
      }
    ];

    const dmMessages = [
      {
        id: "u_dm_1",
        role: "user" as const,
        text: "帮我整理本周进展",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:04:00.000Z",
        isStreaming: false
      },
      {
        id: "a_dm_1",
        role: "assistant" as const,
        text: "本周核心进展如下",
        turnUserMessageId: "u_dm_1",
        checkpointId: "cp_dm_1",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:05:00.000Z",
        isStreaming: false
      }
    ];

    const directMessages = [
      {
        id: "u_dir_1",
        role: "user" as const,
        text: "修复登录逻辑",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:06:00.000Z",
        isStreaming: false
      },
      {
        id: "a_dir_1",
        role: "assistant" as const,
        text: "已完成登录逻辑修复",
        turnUserMessageId: "u_dir_1",
        checkpointId: "cp_dir_1",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-03T08:07:00.000Z",
        isStreaming: false
      }
    ];

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u_self",
        email: "zhangsan@bot.test",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      sessions: [grpSession, dmSession, directSession],
      activeSessionId: grpSession.id,
      messages: groupMessages,
      checkpoints: [{ checkpointId: "cp_grp_1", seq: 1, userMessageId: "u_self_1", assistantMessageId: "a_bot_1", timestamp: "2026-12-03T08:03:00.000Z" }],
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
      const { rerender } = render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      // 1) 群聊中：他人消息、本人消息与 Bot 回复均只保留复制/引用，不提供编辑重发、分叉、回退、重新生成
      for (const userMsgId of ["u_other_1", "u_self_1"]) {
        const row = document.querySelector(`[data-user-message-id="${userMsgId}"]`) as HTMLElement;
        expect(row).toBeTruthy();
        const bar = within(row).getByTestId("user-message-actions");
        expect(within(bar).getByTestId("msg-action-copy")).toBeTruthy();
        expect(within(bar).queryByTestId("msg-action-edit")).toBeNull();
        expect(within(bar).queryByTestId("msg-action-fork")).toBeNull();
        expect(within(bar).queryByTestId("msg-action-rewind")).toBeNull();
        if (userMsgId === "u_other_1") {
          expect(bar.className).toContain("justify-start");
        } else {
          expect(bar.className).toContain("justify-end");
        }

        fireEvent.contextMenu(row);
        const menuPortal = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
        expect(menuPortal).toBeTruthy();
        expect(within(menuPortal).getByText("复制消息")).toBeTruthy();
        expect(within(menuPortal).getByText("引用")).toBeTruthy();
        expect(within(menuPortal).queryByText("重新填入输入框")).toBeNull();
        expect(within(menuPortal).queryByText("编辑并重发")).toBeNull();
        expect(within(menuPortal).queryByText("从此消息分叉新会话")).toBeNull();
        expect(within(menuPortal).queryByText("回退到此消息之前")).toBeNull();
        fireEvent.keyDown(window, { key: "Escape" });
      }

      const grpAstRow = document.querySelector('[data-message-id="a_bot_1"]') as HTMLElement;
      expect(grpAstRow).toBeTruthy();
      const grpAstBar = within(grpAstRow).getByTestId("assistant-message-actions");
      expect(within(grpAstBar).getByTestId("msg-action-copy")).toBeTruthy();
      expect(within(grpAstBar).queryByTestId("msg-action-fork")).toBeNull();
      expect(within(grpAstBar).queryByTestId("msg-action-rewind")).toBeNull();

      fireEvent.contextMenu(grpAstRow);
      const grpAstMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(grpAstMenu).getByText("复制回复内容")).toBeTruthy();
      expect(within(grpAstMenu).getByText("引用")).toBeTruthy();
      expect(within(grpAstMenu).queryByText("重新生成回复")).toBeNull();
      expect(within(grpAstMenu).queryByText("从此处分叉新会话")).toBeNull();
      expect(within(grpAstMenu).queryByText("回退到此检查点")).toBeNull();
      expect(within(grpAstMenu).queryByText("撤销本回合")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // Store 守卫拦截直接调用
      expect(await useHarnessStore.getState().editAndResendMessage({ messageId: "u_other_1", content: "篡改" })).toBe(false);
      expect(await useHarnessStore.getState().regenerateMessage({ messageId: "a_bot_1", userMessageId: "u_self_1" })).toBe(false);
      expect(await useHarnessStore.getState().forkSession({ messageId: "a_bot_1" })).toBeNull();
      expect(await useHarnessStore.getState().rewindSession({ beforeMessageId: "u_self_1" })).toBe(false);
      expect(callSpy).not.toHaveBeenCalled();

      // 2) Bot 私聊中：本人消息与 Bot 回复同样不提供编辑重发、分叉、回退、重新生成
      act(() => {
        useHarnessStore.setState({
          activeSessionId: dmSession.id,
          messages: dmMessages,
          checkpoints: [{ checkpointId: "cp_dm_1", seq: 2, userMessageId: "u_dm_1", assistantMessageId: "a_dm_1", timestamp: "2026-12-03T08:05:00.000Z" }]
        });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      const dmUserRow = document.querySelector('[data-user-message-id="u_dm_1"]') as HTMLElement;
      expect(within(dmUserRow).getByTestId("msg-action-copy")).toBeTruthy();
      expect(within(dmUserRow).queryByTestId("msg-action-edit")).toBeNull();
      expect(within(dmUserRow).queryByTestId("msg-action-fork")).toBeNull();
      expect(within(dmUserRow).queryByTestId("msg-action-rewind")).toBeNull();

      const dmAstRow = document.querySelector('[data-message-id="a_dm_1"]') as HTMLElement;
      expect(within(dmAstRow).getByTestId("msg-action-copy")).toBeTruthy();
      expect(within(dmAstRow).queryByTestId("msg-action-fork")).toBeNull();
      fireEvent.contextMenu(dmAstRow);
      const dmAstMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(dmAstMenu).queryByText("重新生成回复")).toBeNull();
      expect(within(dmAstMenu).queryByText("从此处分叉新会话")).toBeNull();
      expect(within(dmAstMenu).queryByText("撤销本回合")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // 3) 切回普通 direct 会话（本机工作台模式）：完整恢复编辑重发、分叉、回退、重新生成
      act(() => {
        useHarnessStore.setState({
          executionMode: "local-daemon",
          environment: {
            mode: "local",
            hostLabel: "本机",
            platform: "win32",
            workspaceRoots: [],
            activeRoot: "",
            vncAvailable: false,
            isGitRepo: false
          },
          activeSessionId: directSession.id,
          messages: directMessages,
          checkpoints: [{ checkpointId: "cp_dir_1", seq: 3, userMessageId: "u_dir_1", assistantMessageId: "a_dir_1", timestamp: "2026-12-03T08:07:00.000Z" }]
        });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      const dirUserRow = document.querySelector('[data-user-message-id="u_dir_1"]') as HTMLElement;
      expect(within(dirUserRow).getByTestId("msg-action-edit")).toBeTruthy();
      expect(within(dirUserRow).getByTestId("msg-action-fork")).toBeTruthy();
      expect(within(dirUserRow).getByTestId("msg-action-rewind")).toBeTruthy();

      const dirAstRow = document.querySelector('[data-message-id="a_dir_1"]') as HTMLElement;
      expect(within(dirAstRow).getByTestId("msg-action-fork")).toBeTruthy();
      fireEvent.contextMenu(dirAstRow);
      const dirAstMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(dirAstMenu).getByText("重新生成回复")).toBeTruthy();
      expect(within(dirAstMenu).getByText("从此处分叉新会话")).toBeTruthy();
      expect(within(dirAstMenu).getByText("撤销本回合")).toBeTruthy();
    } finally {
      useHarnessStore.setState({
        checkpoints: [],
        environment: origEnvironment,
        bootstrapControlCenter: origBootstrap
      });
    }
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

  it("unifies create-group candidate picker with mention list, removes section headers/empty copy and placeholder hint (#271)", async () => {
    const nowIso = "2026-12-03T08:00:00.000Z";
    const createGroupSpy = vi.fn(async () => ({
      id: "sess_grp_created_271",
      title: "周报助手、李四",
      kind: "group" as const,
      status: "idle" as const,
      permissionMode: "auto" as const,
      workspaceRoot: "",
      lastSeq: 0,
      createdAt: nowIso,
      updatedAt: nowIso
    }));
    const origCreateGroup = useHarnessStore.getState().createCloudGroupSession;
    const origRefreshBots = useHarnessStore.getState().refreshCloudBotsAndMembers;

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u_self",
        email: "zhangsan@bot.test",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      sessions: [
        {
          id: "sess_grp_existing_271",
          title: "已有协同群",
          kind: "group",
          participants: [{ type: "user", id: "u_self", name: "张三" }],
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "",
          lastSeq: 0,
          createdAt: nowIso,
          updatedAt: nowIso
        }
      ],
      bots: [],
      orgMembers: [],
      refreshCloudBotsAndMembers: vi.fn(async () => {}),
      createCloudGroupSession: createGroupSpy
    });

    try {
      const { rerender } = render(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );

      // 1) 从「群聊」分段标题旁 + 按钮打开发起群聊弹窗，无可选对象时不显示「还没有 Bot」「选择 Bot」「选择成员」和解释性 placeholder
      fireEvent.click(screen.getByTestId("sidebar-group-chats-section-add-btn"));

      const emptyDialogForm = screen.getByTestId("create-group-dialog-form");
      expect(within(emptyDialogForm).queryByText("选择 Bot")).toBeNull();
      expect(within(emptyDialogForm).queryByText("选择成员")).toBeNull();
      expect(within(emptyDialogForm).queryByText("还没有 Bot")).toBeNull();
      const emptyList = within(emptyDialogForm).getByTestId("create-group-candidates-list");
      expect(emptyList.children.length).toBe(0);

      const titleInput = within(emptyDialogForm).getByTestId(
        "create-group-title-input"
      ) as HTMLInputElement;
      expect(titleInput.getAttribute("placeholder") ?? "").not.toContain("留空则按成员名称生成");

      // 空勾选提交时显示统一的提示
      fireEvent.click(within(emptyDialogForm).getByTestId("create-group-submit-btn"));
      expect(within(emptyDialogForm).getByRole("alert").textContent).toBe("请至少选择一位成员");

      // 2) 同时存在 Bot 与其他成员时：合并为单一列表，只展示头像和名字，并排除当前登录用户本人
      act(() => {
        useHarnessStore.setState({
          bots: [
            {
              id: "bot_1",
              name: "周报助手",
              dmSessionId: "sess_dm_1",
              isOwner: true,
              shareScope: "private",
              sharedUserIds: [],
              createdAt: nowIso,
              updatedAt: nowIso
            }
          ],
          orgMembers: [
            { userId: "u_self", displayName: "张三" },
            { userId: "u_other", displayName: "李四" }
          ]
        });
      });
      rerender(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );

      const dialogForm = screen.getByTestId("create-group-dialog-form");
      expect(within(dialogForm).queryByText("选择 Bot")).toBeNull();
      expect(within(dialogForm).queryByText("选择成员")).toBeNull();
      const list = within(dialogForm).getByTestId("create-group-candidates-list");
      expect(within(list).getByTestId("create-group-candidate-bot-bot_1")).toBeTruthy();
      expect(within(list).getByTestId("create-group-candidate-user-u_other")).toBeTruthy();
      expect(within(list).queryByTestId("create-group-candidate-user-u_self")).toBeNull();

      // 列表不使用原生复选框，整行点击 Bot 与成员并留空群名提交 (#271/#324)
      expect(list.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
      const botCand = within(list).getByTestId("create-group-candidate-bot-bot_1");
      const userCand = within(list).getByTestId("create-group-candidate-user-u_other");
      fireEvent.click(botCand);
      fireEvent.click(userCand);
      expect(botCand.getAttribute("aria-selected")).toBe("true");
      expect(userCand.getAttribute("aria-selected")).toBe("true");
      fireEvent.click(within(dialogForm).getByTestId("create-group-submit-btn"));

      await waitFor(() => {
        expect(createGroupSpy).toHaveBeenCalledWith({
          title: undefined,
          participantUserIds: ["u_other"],
          participantBotIds: ["bot_1"]
        });
      });
    } finally {
      useHarnessStore.setState({
        createCloudGroupSession: origCreateGroup,
        refreshCloudBotsAndMembers: origRefreshBots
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

  it("drops side-chat follow-up entries from message context and selection menus in bot_dm and group while keeping them in direct sessions (#273)", async () => {
    const nowIso = "2026-12-03T10:00:00.000Z";
    const sendSideChatSpy = vi.fn(async () => {});
    const setModalOpenSpy = vi.fn();
    const origSendSideChat = useHarnessStore.getState().sendSideChat;
    const origSetModalOpen = useHarnessStore.getState().setModalOpen;
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origEnvironment = useHarnessStore.getState().environment;

    const dmSession: SessionSummary = {
      id: "sess_dm_273",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_273",
      title: "协同群",
      kind: "group",
      participants: [
        { type: "user", id: "u_self", name: "张三" },
        { type: "bot", id: "bot_1", name: "周报助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const directSession: SessionSummary = {
      id: "sess_direct_273",
      title: "普通工作台会话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const makeMessages = (prefix: string) => [
      {
        id: `u_${prefix}`,
        role: "user" as const,
        text: "请帮我整理进度",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: nowIso,
        isStreaming: false
      },
      {
        id: `a_${prefix}`,
        role: "assistant" as const,
        text: "本周关键进度已经整理完毕。",
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: nowIso,
        isStreaming: false
      }
    ];

    const selectMessageText = (el: HTMLElement, text: string) => {
      Object.defineProperty(window, "getSelection", {
        configurable: true,
        value: () => ({
          toString: () => text,
          removeAllRanges: () => {},
          anchorNode: el
        })
      });
    };

    const clearSelectionMock = () => {
      Object.defineProperty(window, "getSelection", {
        configurable: true,
        value: () => ({
          toString: () => "",
          removeAllRanges: () => {}
        })
      });
    };

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        sessions: [dmSession, grpSession, directSession],
        activeSessionId: dmSession.id,
        messages: makeMessages("dm"),
        settings: baseSettings,
        init: vi.fn(async () => {}),
        bootstrapControlCenter: vi.fn(async () => {}),
        sendSideChat: sendSideChatSpy,
        setModalOpen: setModalOpenSpy
      });

      const { rerender } = render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      // 1) bot_dm：整条消息右键与划选右键均不出现「在侧边对话中继续追问 / 追问」
      clearSelectionMock();
      const dmAst = document.querySelector('[data-message-id="a_dm"]') as HTMLElement;
      fireEvent.contextMenu(dmAst);
      let menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("复制回复内容")).toBeTruthy();
      expect(within(menu).getByText("引用")).toBeTruthy();
      expect(within(menu).queryByText("在侧边对话中继续追问")).toBeNull();
      expect(within(menu).queryByText("在侧边对话中追问")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      selectMessageText(dmAst, "关键进度");
      fireEvent.contextMenu(dmAst);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("复制选中内容")).toBeTruthy();
      expect(within(menu).getByText("引用")).toBeTruthy();
      expect(within(menu).queryByText("在侧边对话中追问")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // 2) group：整条消息右键与划选右键均不出现「在侧边对话中继续追问 / 追问」
      act(() => {
        useHarnessStore.setState({
          activeSessionId: grpSession.id,
          messages: makeMessages("grp")
        });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );
      clearSelectionMock();
      const grpAst = document.querySelector('[data-message-id="a_grp"]') as HTMLElement;
      fireEvent.contextMenu(grpAst);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("复制回复内容")).toBeTruthy();
      expect(within(menu).getByText("引用")).toBeTruthy();
      expect(within(menu).queryByText("在侧边对话中继续追问")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      selectMessageText(grpAst, "关键进度");
      fireEvent.contextMenu(grpAst);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("复制选中内容")).toBeTruthy();
      expect(within(menu).queryByText("在侧边对话中追问")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      expect(setModalOpenSpy).not.toHaveBeenCalledWith("sideChat", true);
      expect(sendSideChatSpy).not.toHaveBeenCalled();

      // 3) direct 普通会话：保留两个侧边对话入口且点击可送入侧边对话
      act(() => {
        useHarnessStore.setState({
          activeSessionId: directSession.id,
          messages: makeMessages("dir")
        });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );
      clearSelectionMock();
      const dirAst = document.querySelector('[data-message-id="a_dir"]') as HTMLElement;
      fireEvent.contextMenu(dirAst);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(menu).getByText("在侧边对话中继续追问")).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });

      selectMessageText(dirAst, "关键进度");
      fireEvent.contextMenu(dirAst);
      menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      const sideFollowUpBtn = within(menu).getByText("在侧边对话中追问");
      fireEvent.click(sideFollowUpBtn);
      expect(setModalOpenSpy).toHaveBeenCalledWith("sideChat", true);
      expect(sendSideChatSpy).toHaveBeenCalledWith("请结合上下文进一步解释：\n\n关键进度");
    } finally {
      clearSelectionMock();
      useHarnessStore.setState({
        sendSideChat: origSendSideChat,
        setModalOpen: origSetModalOpen,
        bootstrapControlCenter: origBootstrap,
        environment: origEnvironment
      });
    }
  });

  it("renders short inline Chinese bot.notice alerts on both live push and history replay without triggering toasts or desktop takeover chrome (#272)", async () => {
    const dmSession: SessionSummary = {
      id: "sess_bot_notice_dm",
      kind: "bot_dm",
      botId: "bot_watch_ui",
      title: "巡检助手",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:00:00.000Z",
      status: "idle"
    };
    const groupSession: SessionSummary = {
      id: "sess_bot_notice_grp",
      kind: "group",
      title: "发布巡检群",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T08:00:00.000Z",
      updatedAt: "2026-12-03T08:00:00.000Z",
      status: "idle"
    };

    const listeners = new Map<string, (env: HarnessEventEnvelope) => void>();
    const replayEvents: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: groupSession.id,
        runId: "run_grp_1",
        timestamp: "2026-12-03T08:01:00.000Z",
        event: {
          type: "message.user",
          messageId: "u_grp_1",
          content: "@巡检助手 汇报构建结果",
          attachments: [],
          sender: { kind: "user", id: "u_self", name: "张三" }
        }
      },
      {
        seq: 2,
        sessionId: groupSession.id,
        runId: "run_grp_1",
        timestamp: "2026-12-03T08:02:00.000Z",
        event: {
          type: "bot.notice",
          noticeId: "ntc_replay_delivery",
          botId: "bot_watch_ui",
          botName: "巡检助手",
          content: "巡检结果未送达，请稍后再试。",
          reason: "delivery_failed"
        }
      }
    ];

    const dmInitDetail: SessionDetail = {
      session: dmSession,
      events: [
        {
          seq: 1,
          sessionId: dmSession.id,
          runId: "run_dm_1",
          timestamp: "2026-12-03T08:00:10.000Z",
          event: {
            type: "message.user",
            messageId: "u_dm_notice_1",
            content: "清理旧构建缓存",
            attachments: [],
            sender: { kind: "user", id: "u_self", name: "张三" }
          }
        }
      ],
      todos: [],
      diffs: [],
      artifacts: [],
      environment: {
        mode: "sandbox",
        hostLabel: "云端沙箱",
        platform: "linux-container",
        workspaceRoots: [],
        activeRoot: "",
        vncAvailable: false,
        isGitRepo: false
      }
    };

    const grpReplayDetail: SessionDetail = {
      session: groupSession,
      events: replayEvents,
      todos: [],
      diffs: [],
      artifacts: [],
      environment: {
        mode: "sandbox",
        hostLabel: "云端沙箱",
        platform: "linux-container",
        workspaceRoots: [],
        activeRoot: "",
        vncAvailable: false,
        isGitRepo: false
      }
    };

    const origEnvironment = useHarnessStore.getState().environment;
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u_self",
        email: "zhangsan@bot.test",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      sessions: [dmSession, groupSession],
      activeSessionId: null,
      messages: [],
      settings: baseSettings,
      toastMessage: null,
      environment: dmInitDetail.environment,
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      client: {
        call: vi.fn(async (method: string, params?: { sessionId?: string }) => {
          if (method === "session.get") {
            return params?.sessionId === groupSession.id ? grpReplayDetail : dmInitDetail;
          }
          if (method === "session.list") {
            return [dmSession, groupSession];
          }
          return {};
        }),
        subscribe: (sessionId: string, _afterSeq: number, cb: (env: HarnessEventEnvelope) => void) => {
          listeners.set(sessionId, cb);
          return () => {
            listeners.delete(sessionId);
          };
        },
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    try {
      await act(async () => {
        await useHarnessStore.getState().selectSession(dmSession.id);
      });

      render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      const botId = dmSession.botId!;
      act(() => {
        useHarnessStore.setState({
          botRouterStates: [{ botId, botName: dmSession.title, state: "thinking", updatedAt: dmSession.updatedAt, optimistic: true }]
        });
      });
      expect(screen.getByTestId("bot-activity-status-bar")).toBeTruthy();

      // 实时失败提醒替换「思考中」，不弹 Toast、不渲染虚拟电脑入口。
      act(() => {
        const cb = listeners.get(dmSession.id);
        cb?.({
          seq: 2,
          sessionId: dmSession.id,
          runId: "run_dm_1",
          timestamp: "2026-12-03T08:01:00.000Z",
          event: {
            type: "bot.notice",
            noticeId: "ntc_live_timeout",
            botName: "巡检助手",
            content: "「执行清理缓存」仍在等待确认，处理后将继续执行。",
            reason: "system"
          }
        });
        cb?.({
          seq: 3,
          sessionId: dmSession.id,
          runId: "run_dm_2",
          timestamp: "2026-12-03T08:01:30.000Z",
          event: {
            type: "bot.notice",
            noticeId: "ntc_live_fail",
            botId,
            botName: dmSession.title,
            content: "当前尚未配置可用的 Bot 运行模型，请在中控管理台配置供应商与 Bot 运行模型。",
            reason: "run_failed"
          }
        });
      });

      const dmNotices = await screen.findAllByTestId("bot-short-notice");
      expect(dmNotices).toHaveLength(2);
      expect(dmNotices[0]!.textContent).toContain("仍在等待确认");
      expect(dmNotices[1]!.textContent).toContain("尚未配置可用的 Bot 运行模型");
      expect(screen.queryByTestId("bot-activity-status-bar")).toBeNull();
      expect(screen.queryByTestId("workbench-toast")).toBeNull();
      expect(screen.queryByTestId("takeover-card-open-desktop-btn")).toBeNull();
      expect(screen.queryByTestId("desktop-vnc-viewer")).toBeNull();

      // 2) 切换到群聊触发 session.get 历史回放路径：回放的 delivery_failed 短提醒同样只显示 1 条，不弹 Toast
      await act(async () => {
        await useHarnessStore.getState().selectSession(groupSession.id);
      });

      const grpNotices = await screen.findAllByTestId("bot-short-notice");
      expect(grpNotices).toHaveLength(1);
      expect(grpNotices[0]!.textContent).toBe("巡检结果未送达，请稍后再试。");
      expect(screen.queryByTestId("workbench-toast")).toBeNull();
    } finally {
      useHarnessStore.setState({
        activeSessionId: null,
        messages: [],
        toastMessage: null,
        environment: origEnvironment,
        bootstrapControlCenter: origBootstrap
      });
    }
  });

  it.each(["bot_dm", "group", "direct"] as const)("shows workbench cards only in direct sessions (%s)", (kind) => {
    const now = new Date().toISOString();
    const id = "session_cards";
    const previous = useHarnessStore.getState();
    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        activeSessionId: id,
        sessions: [{ id, kind, title: "测试对话", status: "idle", permissionMode: "auto", workspaceRoot: "", lastSeq: 1, createdAt: now, updatedAt: now }],
        messages: [{ id: "msg", role: "user", text: "你好", toolCalls: [], diffs: [], artifacts: [], createdAt: now, isStreaming: false }],
        sessionError: { code: "TEST", message: "执行失败", recoverable: true, timestamp: now },
        mcpWarnings: [{ serverId: "mcp", serverName: "MCP", error: "连接失败" }],
        pendingInterrupt: { kind: "approval", interruptId: "approval", toolName: "execute", args: {}, description: "确认操作" },
        init: vi.fn(async () => {}),
        bootstrapControlCenter: vi.fn(async () => {})
      });
      render(<ContextMenuProvider><WorkbenchLayout platformBridge={defaultBridge} /></ContextMenuProvider>);
      for (const testId of ["session-error-card", "chat-approval-card"]) {
        expect(Boolean(screen.queryByTestId(testId))).toBe(kind === "direct");
      }
      expect(screen.queryByTestId("mcp-runtime-warning-card")).toBeNull();
    } finally {
      cleanup();
      useHarnessStore.setState(previous);
    }
  });

  it("supports optional preset/uploaded avatar in create-bot dialog without turning it into a theme gallery or crop wizard (#281)", async () => {
    const nowIso = "2026-12-03T10:00:00.000Z";
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "bot.create") {
        const idx = callSpy.mock.calls.filter(([m]) => m === "bot.create").length;
        const avatar =
          (params?.avatar as BotDetail["avatar"]) ??
          ({ kind: "preset", presetId: "spark", color: "terracotta" } as const);
        const normalizedAvatar =
          avatar.kind === "upload"
            ? {
                kind: "upload" as const,
                avatarId: avatar.avatarId,
                url: `/api/bot-avatars/${avatar.avatarId}`
              }
            : avatar;
        const dmId = `sess_dm_281_${idx}`;
        const botId = `bot_281_${idx}`;
        const name = String(params?.name ?? "Bot");
        return {
          bot: {
            id: botId,
            name,
            avatar: normalizedAvatar,
            dmSessionId: dmId,
            isOwner: true,
            shareScope: "private",
            sharedUserIds: [],
            instructions: String(params?.instructions ?? ""),
            memoryContent: "",
            createdAt: nowIso,
            updatedAt: nowIso
          },
          session: {
            id: dmId,
            title: name,
            kind: "bot_dm",
            botId,
            participants: [
              { type: "user", id: "u_self", name: "张三" },
              { type: "bot", id: botId, name, avatar: normalizedAvatar }
            ],
            status: "idle",
            permissionMode: "auto",
            workspaceRoot: "",
            lastSeq: 0,
            createdAt: nowIso,
            updatedAt: nowIso
          }
        };
      }
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "sess_dm_281_1");
        const sess = useHarnessStore.getState().sessions.find((s) => s.id === sid);
        return {
          session: sess ?? {
            id: sid,
            title: "默认助手",
            kind: "bot_dm",
            status: "idle",
            permissionMode: "auto",
            workspaceRoot: "",
            lastSeq: 0,
            createdAt: nowIso,
            updatedAt: nowIso
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          environment: {
            hostLabel: "云端沙箱",
            mode: "sandbox",
            platform: "linux-container",
            workspaceRoots: [],
            activeRoot: "",
            isGitRepo: false,
            vncAvailable: false
          }
        };
      }
      return { ok: true };
    });

    const uploadBotAvatarSpy = vi.fn(async () => ({
      avatarId: "avt_uploaded_281",
      url: "/api/bot-avatars/avt_uploaded_281",
      mimeType: "image/png" as const,
      byteSize: 64
    }));

    const origClient = useHarnessStore.getState().client;
    const origCcClient = useHarnessStore.getState().controlCenterClient;
    const origRefreshBots = useHarnessStore.getState().refreshCloudBotsAndMembers;
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      sessions: [],
      bots: [],
      refreshCloudBotsAndMembers: vi.fn(async () => {}),
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"],
      controlCenterClient: {
        ...origCcClient,
        getBaseUrl: () => "http://127.0.0.1:17721",
        uploadBotAvatar: uploadBotAvatarSpy,
        fetchBotAvatarBlob: vi.fn(async () => null)
      } as unknown as ReturnType<typeof useHarnessStore.getState>["controlCenterClient"]
    });

    try {
      render(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );

      // 1) 打开创建弹窗即可设置头像，不含裁剪向导或说明文案
      fireEvent.click(screen.getByTestId("sidebar-bots-section-add-btn"));
      const form1 = screen.getByTestId("create-bot-dialog-form");
      const avatarSettings = within(form1).getByRole("group", { name: "头像" });
      expect(within(avatarSettings).getByRole("group", { name: "预置形象" })).toBeTruthy();
      expect(within(avatarSettings).getByRole("group", { name: "头像颜色" })).toBeTruthy();
      expect(within(avatarSettings).getByRole("button", { name: "上传图片" })).toBeTruthy();
      expect(within(form1).queryByText(/裁剪/)).toBeNull();

      // 不选头像直接创建 -> bot.create 省略 avatar，使用默认预置头像
      fireEvent.change(within(form1).getByTestId("create-bot-name-input"), {
        target: { value: "默认助手" }
      });
      fireEvent.change(within(form1).getByTestId("create-bot-instructions-input"), {
        target: { value: "处理常见值班事务" }
      });
      fireEvent.click(within(form1).getByTestId("create-bot-submit-btn"));

      await waitFor(() => {
        expect(callSpy).toHaveBeenCalledWith("bot.create", {
          name: "默认助手",
          instructions: "处理常见值班事务"
        });
      });

      // 2) 再次打开创建弹窗：直接切换预置形象与颜色，验证非法文件提示，然后上传 PNG 即用
      fireEvent.click(screen.getByTestId("sidebar-bots-section-add-btn"));
      const form2 = screen.getByTestId("create-bot-dialog-form");

      fireEvent.click(within(form2).getByTestId("bot-avatar-preset-compass"));
      fireEvent.click(within(form2).getByTestId("bot-avatar-color-ocean"));
      const preview = within(form2).getByTestId("create-bot-avatar-preview");
      expect(preview.getAttribute("data-bot-avatar-preset")).toBe("compass");
      expect(preview.getAttribute("data-bot-avatar-color")).toBe("ocean");

      // 非法文件（SVG）立即给出简短中文原因
      const fileInput = within(form2).getByTestId("bot-avatar-file-input") as HTMLInputElement;
      const svgFile = new File(["<svg></svg>"], "bad.svg", { type: "image/svg+xml" });
      fireEvent.change(fileInput, { target: { files: [svgFile] } });
      expect(within(form2).getByRole("alert").textContent).toBe("仅支持 PNG、JPG、WebP 或 GIF 图片");

      // 上传合法 PNG 后直接生效并可提交创建
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
      const pngFile = new File([pngBytes], "bot.png", { type: "image/png" });
      fireEvent.change(fileInput, { target: { files: [pngFile] } });

      await waitFor(() => {
        expect(uploadBotAvatarSpy).toHaveBeenCalledTimes(1);
        expect(
          within(form2).getByTestId("create-bot-avatar-preview").getAttribute("data-bot-avatar-kind")
        ).toBe("upload");
      });
      const previewImg = within(form2)
        .getByTestId("create-bot-avatar-preview")
        .querySelector("img");
      expect(previewImg).toBeTruthy();

      fireEvent.change(within(form2).getByTestId("create-bot-name-input"), {
        target: { value: "自传头像助手" }
      });
      fireEvent.click(within(form2).getByTestId("create-bot-submit-btn"));

      await waitFor(() => {
        expect(callSpy).toHaveBeenCalledWith("bot.create", {
          name: "自传头像助手",
          instructions: "",
          avatar: { kind: "upload", avatarId: "avt_uploaded_281" }
        });
      });
    } finally {
      clearBotAvatarCache();
      useHarnessStore.setState({
        client: origClient,
        controlCenterClient: origCcClient,
        refreshCloudBotsAndMembers: origRefreshBots
      });
    }
  });

  it("opens customize only when clicking bot avatar on a chat message for owner, and syncs renamed name and avatar across sidebar, group header/members, and messages (#281)", async () => {
    const nowIso = "2026-12-03T10:30:00.000Z";
    const initialAvatar = { kind: "preset" as const, presetId: "spark" as const, color: "terracotta" as const };
    const updatedAvatar = { kind: "preset" as const, presetId: "feather" as const, color: "ocean" as const };

    let currentOwnedBot: BotDetail = {
      id: "bot_own_281",
      name: "周报助手",
      avatar: initialAvatar,
      dmSessionId: "sess_dm_281",
      isOwner: true,
      shareScope: "private",
      sharedUserIds: [],
      instructions: "汇总每日与每周进展",
      memoryContent: "- 按要点分栏",
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const sharedOtherBot: BotDetail = {
      id: "bot_shared_281",
      name: "组织共用助手",
      avatar: { kind: "preset", presetId: "terminal", color: "sage" },
      dmSessionId: "sess_dm_shared_281",
      isOwner: false,
      instructions: "不可修改定义",
      memoryContent: "",
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "bot.get") {
        return params?.botId === sharedOtherBot.id ? sharedOtherBot : currentOwnedBot;
      }
      if (method === "bot.update") {
        currentOwnedBot = {
          ...currentOwnedBot,
          name: typeof params?.name === "string" ? params.name : currentOwnedBot.name,
          avatar: (params?.avatar as BotDetail["avatar"]) ?? currentOwnedBot.avatar,
          instructions:
            typeof params?.instructions === "string"
              ? params.instructions
              : currentOwnedBot.instructions,
          memoryContent:
            typeof params?.memoryContent === "string"
              ? params.memoryContent
              : currentOwnedBot.memoryContent,
          updatedAt: "2026-12-03T10:35:00.000Z"
        };
        return currentOwnedBot;
      }
      return { ok: true };
    });

    const dmSession: SessionSummary = {
      id: "sess_dm_281",
      title: "周报助手",
      kind: "bot_dm",
      botId: "bot_own_281",
      participants: [
        { type: "user", id: "u_self", name: "张三" },
        { type: "bot", id: "bot_own_281", name: "周报助手", avatar: initialAvatar }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const groupSession: SessionSummary = {
      id: "sess_grp_281",
      title: "版本发布群",
      kind: "group",
      participants: [
        { type: "user", id: "u_self", name: "张三" },
        { type: "bot", id: "bot_own_281", name: "周报助手", avatar: initialAvatar },
        { type: "bot", id: "bot_shared_281", name: "组织共用助手", avatar: sharedOtherBot.avatar }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const callSpyWithSessionGet = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "sess_grp_281");
        const targetSess =
          useHarnessStore.getState().sessions.find((s) => s.id === sid) ?? groupSession;
        return {
          session: targetSess,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          environment: {
            hostLabel: "云端沙箱",
            mode: "sandbox",
            platform: "linux-container",
            workspaceRoots: [],
            activeRoot: "",
            isGitRepo: false,
            vncAvailable: false
          }
        };
      }
      return callSpy(method, params);
    });

    const origClient = useHarnessStore.getState().client;
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origRefreshBots = useHarnessStore.getState().refreshCloudBotsAndMembers;

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "u_self",
        email: "zhangsan@bot.test",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: nowIso
      },
      bots: [currentOwnedBot, sharedOtherBot],
      sessions: [groupSession, dmSession],
      activeSessionId: groupSession.id,
      messages: [
        {
          id: "msg_ast_own_281",
          role: "assistant",
          text: "这是我的群内汇报。",
          sender: {
            kind: "bot",
            id: "bot_own_281",
            name: "周报助手",
            avatar: initialAvatar
          },
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: nowIso,
          isStreaming: false
        },
        {
          id: "msg_ast_shared_281",
          role: "assistant",
          text: "这是被分享 Bot 的群内回复。",
          sender: {
            kind: "bot",
            id: "bot_shared_281",
            name: "组织共用助手",
            avatar: sharedOtherBot.avatar
          },
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: nowIso,
          isStreaming: false
        }
      ],
      settings: baseSettings,
      customizeModalOpen: false,
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      refreshCloudBotsAndMembers: vi.fn(async () => {}),
      client: {
        call: callSpyWithSessionGet,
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

      // 1) 群顶栏头像按钮直接打开右侧「成员」页（无弹出层）、不打开自定义；成员行不挂更换入口也不叠状态徽章
      fireEvent.click(screen.getByTestId("header-group-members-btn"));
      expect(screen.queryByTestId("group-members-popover")).toBeNull();
      const membersPane = await screen.findByTestId("im-right-panel-members");
      expect(useHarnessStore.getState().customizeModalOpen).toBe(false);
      expect(within(membersPane).queryByLabelText(/更换头像/)).toBeNull();
      expect(within(membersPane).queryByText(/运行中|空闲/)).toBeNull();

      // 2) 非创建者被分享的 Bot 消息头像不可点击进入自定义
      expect(screen.queryByTestId("msg-bot-avatar-btn-msg_ast_shared_281")).toBeNull();

      // 3) 仅创建者在对话消息里点击 Bot 头像 -> 打开自定义并自动选中对应 Bot
      fireEvent.click(screen.getByTestId("msg-bot-avatar-btn-msg_ast_own_281"));
      await waitFor(() => {
        expect(useHarnessStore.getState().customizeModalOpen).toBe(true);
        const nameInput = screen.getByTestId("customize-bot-name-input") as HTMLInputElement;
        expect(nameInput.value).toBe("周报助手");
      });

      // 4) 在自定义里修改名字与预置形象/颜色并保存 -> 侧栏、群成员页与消息归属立即同步更新
      fireEvent.change(screen.getByTestId("customize-bot-name-input"), {
        target: { value: "发布官" }
      });
      fireEvent.click(screen.getByTestId("customize-bot-avatar-trigger"));
      fireEvent.click(screen.getByTestId("bot-avatar-preset-feather"));
      fireEvent.click(screen.getByTestId("bot-avatar-color-ocean"));
      fireEvent.click(screen.getByTestId("customize-bot-save-btn"));

      await waitFor(() => {
        expect(screen.getByTestId("customize-bot-feedback").textContent).toBe("已保存");
      });

      // 关掉自定义弹窗，校验全界面立即同步到新名字「发布官」与新头像 feather/ocean
      fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));

      const sidebarRow = document.querySelector('[data-session-id="sess_dm_281"]') as HTMLElement;
      expect(sidebarRow.textContent).toContain("发布官");
      const sidebarAvatar = screen.getByTestId("sidebar-bot-avatar-sess_dm_281");
      expect(sidebarAvatar.getAttribute("data-bot-avatar-preset")).toBe(updatedAvatar.presetId);
      expect(sidebarAvatar.getAttribute("data-bot-avatar-color")).toBe(updatedAvatar.color);

      const groupRow = screen.getByTestId("group-member-row-bot-bot_own_281");
      expect(groupRow.textContent).toContain("发布官");
      const memberAvatar = groupRow.querySelector("[data-bot-avatar-preset]") as HTMLElement;
      expect(memberAvatar.getAttribute("data-bot-avatar-preset")).toBe(updatedAvatar.presetId);
      expect(memberAvatar.getAttribute("data-bot-avatar-color")).toBe(updatedAvatar.color);

      const msgSender = screen.getByTestId("group-msg-sender-msg_ast_own_281");
      expect(msgSender.textContent).toContain("发布官");
      const msgAvatar = msgSender.querySelector("[data-bot-avatar-preset]") as HTMLElement;
      expect(msgAvatar.getAttribute("data-bot-avatar-preset")).toBe(updatedAvatar.presetId);
      expect(msgAvatar.getAttribute("data-bot-avatar-color")).toBe(updatedAvatar.color);

      // 5) 点击侧栏 Bot 头像仅切换至私聊会话，不会打开自定义
      fireEvent.click(sidebarAvatar);
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe("sess_dm_281");
      });
      expect(useHarnessStore.getState().customizeModalOpen).toBe(false);
    } finally {
      clearBotAvatarCache();
      useHarnessStore.setState({
        client: origClient,
        bootstrapControlCenter: origBootstrap,
        refreshCloudBotsAndMembers: origRefreshBots,
        customizeModalOpen: false,
        customizeTargetBotId: null
      });
    }
  });

  it("renders Bot DM details/library and Group details/library/members with strict session isolation and zero memory/status leakage (#287)", async () => {
    const origClient = useHarnessStore.getState().client;
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origRefresh = useHarnessStore.getState().refreshCloudBotsAndMembers;

    const dmSessionA: SessionSummary = {
      id: "sess_dm_a_287",
      title: "研发助理",
      kind: "bot_dm",
      botId: "bot_a_287",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: "2026-12-03T09:05:00.000Z"
    };
    const dmSessionB: SessionSummary = {
      id: "sess_dm_b_287",
      title: "法务顾问",
      kind: "bot_dm",
      botId: "bot_b_287",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: "2026-12-03T09:02:00.000Z"
    };
    const grpSession1: SessionSummary = {
      id: "sess_grp_1_287",
      title: "版本发布群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_me", name: "张三" },
        { type: "bot", id: "bot_a_287", name: "研发助理", canRemove: true }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: "2026-12-03T09:06:00.000Z"
    };
    const grpSession2: SessionSummary = {
      id: "sess_grp_2_287",
      title: "合同评审群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_me", name: "张三" },
        { type: "bot", id: "bot_b_287", name: "法务顾问", canRemove: true }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: "2026-12-03T09:04:00.000Z"
    };

    const detailsMap: Record<string, SessionDetail> = {
      [dmSessionA.id]: {
        session: dmSessionA,
        events: [
          {
            seq: 1,
            sessionId: dmSessionA.id,
            runId: "run_a1",
            timestamp: "2026-12-03T09:01:00.000Z",
            event: {
              type: "message.completed",
              messageId: "msg_a1",
              content: "已生成研发发布看板。"
            }
          },
          {
            seq: 2,
            sessionId: dmSessionA.id,
            runId: "run_a1",
            timestamp: "2026-12-03T09:01:05.000Z",
            event: {
              type: "artifact.emitted",
              artifact: {
                artifactId: "art_dm_a",
                title: "研发发布看板",
                kind: "html",
                content: "<h1>发布看板</h1>",
                version: 1,
                createdAt: "2026-12-03T09:01:05.000Z"
              }
            }
          }
        ],
        todos: [],
        diffs: [],
        artifacts: [
          {
            artifactId: "art_dm_a",
            title: "研发发布看板",
            kind: "html",
            content: "<h1>发布看板</h1>",
            version: 1,
            createdAt: "2026-12-03T09:01:05.000Z"
          }
        ],
        botProfile: {
          id: "bot_a_287",
          name: "研发助理",
          instructions: "负责梳理研发进度与版本风险。"
        },
        libraryFiles: [
          {
            fileId: "file_dm_a",
            path: "/dm-weekly.md",
            name: "dm-weekly.md",
            category: "page",
            botId: "bot_a_287",
            mimeType: "text/markdown",
            sizeBytes: 128,
            createdAt: "2026-12-03T09:02:00.000Z"
          },
          {
            fileId: "file_leaked_mem",
            path: "/.tracking-harness/bots/bot_a_287/MEMORY.md",
            name: "MEMORY.md",
            category: "file",
            botId: "bot_a_287",
            createdAt: "2026-12-03T09:02:00.000Z"
          }
        ]
      },
      [dmSessionB.id]: {
        session: dmSessionB,
        events: [],
        todos: [],
        diffs: [],
        artifacts: [],
        botProfile: {
          id: "bot_b_287",
          name: "法务顾问",
          instructions: "负责审核合作协议与隐私合规条款。"
        },
        libraryFiles: []
      },
      [grpSession1.id]: {
        session: grpSession1,
        events: [],
        todos: [],
        diffs: [],
        artifacts: [],
        libraryFiles: [
          {
            fileId: "file_grp_1",
            path: "/release-checklist.json",
            name: "release-checklist.json",
            category: "file",
            botId: "bot_a_287",
            mimeType: "application/json",
            sizeBytes: 96,
            createdAt: "2026-12-03T09:03:00.000Z"
          }
        ]
      },
      [grpSession2.id]: {
        session: grpSession2,
        events: [],
        todos: [],
        diffs: [],
        artifacts: [],
        libraryFiles: []
      }
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        return detailsMap[String(params?.sessionId ?? "")] ?? detailsMap[dmSessionA.id];
      }
      if (method === "workspace.previewFile") {
        return {
          path: String(params?.path ?? "/dm-weekly.md"),
          name: "dm-weekly.md",
          kind: "text",
          mimeType: "text/markdown",
          sizeBytes: 128,
          textContent: "# 周报正文"
        };
      }
      return {};
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      refreshCloudBotsAndMembers: vi.fn(async () => {}),
      customizeModalOpen: false,
      rightInspectorOpen: true,
      imRightPanelTab: "details",
      currentUser: {
        id: "usr_me",
        email: "zhangsan@test.dev",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      bots: [
        {
          id: "bot_a_287",
          name: "研发助理",
          instructions: "负责梳理研发进度与版本风险。",
          dmSessionId: dmSessionA.id,
          createdAt: "2026-12-03T09:00:00.000Z",
          updatedAt: "2026-12-03T09:05:00.000Z"
        },
        {
          id: "bot_b_287",
          name: "法务顾问",
          instructions: "负责审核合作协议与隐私合规条款。",
          dmSessionId: dmSessionB.id,
          createdAt: "2026-12-03T09:00:00.000Z",
          updatedAt: "2026-12-03T09:02:00.000Z"
        }
      ],
      orgMembers: [{ userId: "usr_lisi", displayName: "李四" }],
      sessions: [dmSessionA, dmSessionB, grpSession1, grpSession2],
      activeSessionId: null,
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1440
    });

    try {
      await act(async () => {
        await useHarnessStore.getState().selectSession(dmSessionA.id, true);
      });
      render(<WorkbenchLayout platformBridge={defaultBridge} />);

      // 1) Bot A 私聊：默认选中「详情」，不自动强弹产物分屏；仅显示头像/名字/职责，无状态/动态/例行任务；点击详情头像不进自定义
      expect(useHarnessStore.getState().activeArtifactId).toBeNull();
      const panelA = screen.getByTestId("im-right-panel");
      expect(within(panelA).getByTestId("im-right-tab-details").getAttribute("aria-selected")).toBe("true");
      expect(within(panelA).queryByTestId("im-right-tab-members")).toBeNull();
      expect(within(panelA).getByTestId("im-detail-name").textContent).toBe("研发助理");
      expect(within(panelA).getByTestId("im-detail-instructions").textContent).toBe("负责梳理研发进度与版本风险。");
      expect(panelA.textContent).not.toMatch(/在线|运行中|记忆|收件箱|动态|例行任务/);
      fireEvent.click(within(panelA).getByTestId("im-detail-bot-avatar"));
      expect(useHarnessStore.getState().customizeModalOpen).toBe(false);

      // 2) 切换到 Bot A「资料库」：包含产物和产出文件，严格剔除 MEMORY.md；点击产物在右侧栏内联预览（不拉起工作台分屏），点击文件打开文件预览弹窗
      fireEvent.click(within(panelA).getByTestId("im-right-tab-library"));
      const libA = within(panelA).getByTestId("im-library-list");
      expect(libA.textContent).toContain("研发发布看板");
      expect(libA.textContent).toContain("dm-weekly.md");
      expect(within(libA).getByText("dm-weekly.md").closest("button")?.querySelector('[data-file-kind="markdown"]')).toBeTruthy();
      expect(libA.textContent).not.toContain("MEMORY.md");

      fireEvent.click(within(libA).getByText("研发发布看板"));
      expect(useHarnessStore.getState().activeArtifactId).toBeNull();
      expect(screen.queryByTestId("artifact-pane-header")).toBeNull();
      expect(within(panelA).getByTestId("im-library-artifact-preview")).toBeTruthy();
      expect(within(panelA).getByTestId("im-library-preview-title").textContent).toBe("研发发布看板");

      fireEvent.click(within(panelA).getByTestId("im-library-preview-back-btn"));
      expect(within(panelA).queryByTestId("im-library-artifact-preview")).toBeNull();

      const libAAfterBack = within(panelA).getByTestId("im-library-list");
      fireEvent.click(within(libAAfterBack).getByText("dm-weekly.md"));
      expect(await within(panelA).findByTestId("im-library-file-preview")).toBeTruthy();
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();
      expect(within(panelA).getByTestId("im-library-preview-title").textContent).toBe("dm-weekly.md");
      fireEvent.click(within(panelA).getByTestId("im-library-preview-back-btn"));
      expect(within(panelA).queryByTestId("im-library-file-preview")).toBeNull();

      const dmDetail = detailsMap[dmSessionA.id]!;
      dmDetail.events.push({
        seq: 3,
        sessionId: dmSessionA.id,
        runId: "run_a1",
        timestamp: "2026-12-03T09:02:00.000Z",
        event: { type: "bot.file.produced", file: dmDetail.libraryFiles![0]! }
      });
      dmDetail.libraryFiles = [];
      fireEvent(window, new Event("focus"));
      await waitFor(() => expect(within(panelA).queryByText("dm-weekly.md")).toBeNull());
      expect(within(panelA).getByText("研发发布看板")).toBeTruthy();

      // 3) 切换到 Bot B 私聊：详情与资料库立即切换且重置回「详情」，不串用 Bot A，且空资料库不出现说明文案
      await act(async () => {
        await useHarnessStore.getState().selectSession(dmSessionB.id, true);
      });
      const panelB = screen.getByTestId("im-right-panel");
      expect(within(panelB).getByTestId("im-right-tab-details").getAttribute("aria-selected")).toBe("true");
      expect(within(panelB).getByTestId("im-detail-name").textContent).toBe("法务顾问");
      expect(within(panelB).getByTestId("im-detail-instructions").textContent).toBe("负责审核合作协议与隐私合规条款。");
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      fireEvent.click(within(panelB).getByTestId("im-right-tab-library"));
      const libB = within(panelB).getByTestId("im-library-list");
      expect(libB.textContent).toBe("");
      expect(panelB.textContent).not.toContain("显示在这里");

      // 4) 切换到群聊 1：详情仅显示群头像和群名称，绝不把 Bot 职责贴到群上；资料库只显示群文件；切到群聊 2 立即切换不串台
      await act(async () => {
        await useHarnessStore.getState().selectSession(grpSession1.id, true);
      });
      const panelG1 = screen.getByTestId("im-right-panel");
      expect(within(panelG1).getByTestId("im-right-tab-details").getAttribute("aria-selected")).toBe("true");
      expect(within(panelG1).getByTestId("im-right-tab-members")).toBeTruthy();
      expect(within(panelG1).getByTestId("im-detail-group-avatar")).toBeTruthy();
      expect(within(panelG1).getByTestId("im-detail-name").textContent).toBe("版本发布群");
      expect(within(panelG1).queryByTestId("im-detail-instructions")).toBeNull();
      expect(panelG1.textContent).not.toContain("负责梳理研发进度");

      fireEvent.click(within(panelG1).getByTestId("im-right-tab-library"));
      expect(within(panelG1).getByTestId("im-library-list").textContent).toContain("release-checklist.json");
      expect(within(panelG1).getByTestId("im-library-list").textContent).not.toContain("dm-weekly.md");

      fireEvent.click(within(panelG1).getByTestId("im-right-tab-members"));
      const membersG1 = within(panelG1).getByTestId("im-right-panel-members");
      expect(within(membersG1).getByTestId("group-member-row-bot-bot_a_287")).toBeTruthy();
      expect(within(membersG1).getByTestId("group-members-add-toggle-btn")).toBeTruthy();

      await act(async () => {
        await useHarnessStore.getState().selectSession(grpSession2.id, true);
      });
      const panelG2 = screen.getByTestId("im-right-panel");
      expect(within(panelG2).getByTestId("im-right-tab-details").getAttribute("aria-selected")).toBe("true");
      expect(within(panelG2).getByTestId("im-detail-name").textContent).toBe("合同评审群");
      expect(within(panelG2).queryByTestId("im-detail-instructions")).toBeNull();
      fireEvent.click(within(panelG2).getByTestId("im-right-tab-library"));
      expect(within(panelG2).getByTestId("im-library-list").textContent).toBe("");
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: origInnerWidth
      });
      useHarnessStore.setState({
        client: origClient,
        bootstrapControlCenter: origBootstrap,
        refreshCloudBotsAndMembers: origRefresh,
        filePreviewTarget: null,
        imLibraryPreviewArtifactId: null
      });
    }
  });

  it("enforces IM dialog full-width layout (#304), clean IM header & side-chat isolation (#305/#309), right-panel visual hierarchy (#306/#310), inline library preview (#307), and empty-welcome avatars (#308)", async () => {
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origRefresh = useHarnessStore.getState().refreshCloudBotsAndMembers;
    const origClient = useHarnessStore.getState().client;
    const origInnerWidth = window.innerWidth;

    const directSession: SessionSummary = {
      id: "sess_direct_304_310",
      title: "普通工作台对话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      createdAt: "2026-12-04T01:00:00.000Z",
      updatedAt: "2026-12-04T01:00:00.000Z"
    };
    const dmSession: SessionSummary = {
      id: "sess_dm_304_310",
      title: "发布助手",
      kind: "bot_dm",
      botId: "bot_304_310",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      createdAt: "2026-12-04T01:01:00.000Z",
      updatedAt: "2026-12-04T01:01:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_304_310",
      title: "核心发布群",
      kind: "group",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      participants: [
        { type: "bot", id: "bot_304_310", name: "发布助手", avatar: { kind: "preset", presetId: "feather", color: "ocean" } },
        { type: "user", id: "usr_me", name: "张三" },
        { type: "user", id: "usr_lisi", name: "李四" }
      ],
      createdAt: "2026-12-04T01:02:00.000Z",
      updatedAt: "2026-12-04T01:02:00.000Z"
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "");
        if (sid === dmSession.id) {
          return {
            session: dmSession,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [
              {
                artifactId: "art_im_307",
                title: "发布汇报页",
                kind: "markdown",
                version: 1,
                content: "# 发布汇报\n\n一切顺利。",
                createdAt: "2026-12-04T01:05:00.000Z"
              }
            ],
            botProfile: {
              id: "bot_304_310",
              name: "发布助手",
              instructions: "负责发布检查与结果汇总。",
              avatar: { kind: "preset", presetId: "feather", color: "ocean" }
            },
            libraryFiles: []
          } satisfies SessionDetail;
        }
        if (sid === grpSession.id) {
          return {
            session: grpSession,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            libraryFiles: []
          } satisfies SessionDetail;
        }
        return {
          session: directSession,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [
            {
              artifactId: "art_direct_307",
              title: "代码设计文档",
              kind: "markdown",
              version: 1,
              content: "# 设计文档",
              createdAt: "2026-12-04T01:00:00.000Z"
            }
          ]
        } satisfies SessionDetail;
      }
      if (method === "session.list") {
        return [directSession, dmSession, grpSession];
      }
      return {};
    });

    // #307 协议可见性断言：disableWorkbenchPanels=true 时 showArtifact 必须为 false
    expect(
      resolveRightPaneVisibility(["files", "diff", "browser", "trace", "terminal"], "art_any", {
        disableWorkbenchPanels: true
      })
    ).toEqual({
      showFiles: false,
      showTerminal: false,
      showArtifact: false,
      showDiff: false,
      showBrowser: false,
      showTrace: false
    });
    expect(resolveRightPaneVisibility([], "art_any").showArtifact).toBe(true);

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      refreshCloudBotsAndMembers: vi.fn(async () => {}),
      rightInspectorOpen: true,
      sideChatOpen: false,
      imRightPanelTab: "details",
      currentUser: {
        id: "usr_me",
        email: "zhangsan@test.dev",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      bots: [
        {
          id: "bot_304_310",
          name: "发布助手",
          instructions: "负责发布检查与结果汇总。",
          avatar: { kind: "preset", presetId: "feather", color: "ocean" },
          dmSessionId: dmSession.id,
          createdAt: "2026-12-04T01:00:00.000Z",
          updatedAt: "2026-12-04T01:00:00.000Z"
        }
      ],
      orgMembers: [{ userId: "usr_lisi", displayName: "李四" }],
      sessions: [directSession, dmSession, grpSession],
      activeSessionId: null,
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1440
    });

    try {
      await act(async () => {
        await useHarnessStore.getState().selectSession(dmSession.id, true);
      });
      const desktopBridge = createBrowserPlatformBridge({
        defaultServerUrl: "http://127.0.0.1:17721",
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        isDesktop: true
      });
      const { rerender } = render(<WorkbenchLayout platformBridge={defaultBridge} />);

      // #304 创建 Bot 与发起群聊弹窗：fullWidth、禁止 textarea resize、无教学占位
      fireEvent.click(screen.getByTestId("sidebar-bots-section-add-btn"));
      const nameInput = screen.getByTestId("create-bot-name-input");
      const instInput = screen.getByTestId("create-bot-instructions-input");
      expect(nameInput.className).toContain("w-full");
      expect(instInput.className).toContain("w-full");
      expect(instInput.className).toContain("resize-none");
      expect(nameInput.getAttribute("placeholder")).toBeNull();
      expect(instInput.getAttribute("placeholder")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      fireEvent.click(screen.getByTestId("sidebar-group-chats-section-add-btn"));
      const groupTitleInput = screen.getByTestId("create-group-title-input");
      expect(groupTitleInput.className).toContain("w-full");
      fireEvent.keyDown(window, { key: "Escape" });

      // #309 Bot 私聊顶栏含 Bot 头像；#305 不含导出/分享/侧边对话；#308 空态用 BotAvatarView 而非首字圆标
      expect(screen.getByTestId("header-im-bot-avatar")).toBeTruthy();
      expect(screen.getByTestId("workbench-header-title").textContent).toBe("发布助手");
      expect(screen.queryByTestId("workbench-export-btn")).toBeNull();
      expect(screen.queryByTestId("header-share-session-btn")).toBeNull();
      expect(screen.queryByTitle("打开侧边对话 (Ctrl+;)")).toBeNull();
      fireEvent.keyDown(window, { key: ";", ctrlKey: true });
      act(() => {
        useHarnessStore.getState().setModalOpen("sideChat", true);
      });
      expect(useHarnessStore.getState().sideChatOpen).toBe(false);
      expect(screen.queryByLabelText("侧边对话抽屉")).toBeNull();

      const emptyImDm = screen.getByTestId("empty-im-session");
      expect(within(emptyImDm).getByTestId("empty-im-bot-avatar")).toBeTruthy();
      expect(emptyImDm.textContent).toBe("发布助手");

      // #306 & #310 Bot 私聊右侧栏：第一层即 tablist，无「收起右侧栏」文案，详情 64px 头像且名字/职责左对齐
      const dmPanel = screen.getByTestId("im-right-panel");
      expect(dmPanel.firstElementChild?.getAttribute("data-testid")).toBe("im-right-panel-header");
      expect(within(dmPanel).queryByLabelText("收起右侧栏")).toBeNull();
      expect(within(dmPanel).queryByTitle("收起右侧栏")).toBeNull();
      expect(within(dmPanel).getByTestId("im-right-panel-collapse-btn").getAttribute("aria-label")).toBe("关闭");
      expect(within(dmPanel).getByTestId("im-detail-bot-avatar").className).toContain("h-16 w-16");
      expect(within(dmPanel).getByTestId("im-detail-name").parentElement?.parentElement?.className).toContain("items-start");

      // #307 即使手动调用 openArtifact 也不打开工作台分屏；点击资料库产物在侧栏内联预览
      act(() => {
        useHarnessStore.getState().openArtifact("art_im_307");
      });
      expect(useHarnessStore.getState().activeArtifactId).toBeNull();
      expect(screen.queryByTestId("artifact-pane-header")).toBeNull();

      fireEvent.click(within(dmPanel).getByTestId("im-right-tab-library"));
      fireEvent.click(within(dmPanel).getByText("发布汇报页"));
      expect(useHarnessStore.getState().activeArtifactId).toBeNull();
      expect(screen.queryByTestId("artifact-pane-header")).toBeNull();
      expect(within(dmPanel).getByTestId("im-library-artifact-preview")).toBeTruthy();

      // 切换到群聊：验证群头像、空态群头像、圆形复合详情头像（64px，非 rounded-2xl）及桌面端窗口控件唯一性
      await act(async () => {
        await useHarnessStore.getState().selectSession(grpSession.id, true);
      });
      rerender(<WorkbenchLayout platformBridge={desktopBridge} />);
      expect(screen.getByTestId("header-im-group-avatar").getAttribute("data-group-avatar-shape")).toBe("circle");
      expect(screen.getByTestId("header-group-members-btn")).toBeTruthy();
      expect(screen.queryByTestId("workbench-export-btn")).toBeNull();
      expect(screen.queryByTestId("header-share-session-btn")).toBeNull();
      expect(screen.queryByTitle("打开侧边对话 (Ctrl+;)")).toBeNull();

      const emptyImGroup = screen.getByTestId("empty-im-session");
      expect(within(emptyImGroup).getByTestId("empty-im-group-avatar").getAttribute("data-group-avatar-shape")).toBe("circle");
      expect(within(emptyImGroup).getByRole("heading", { level: 1 }).textContent).toBe("核心发布群");

      const grpPanel = screen.getByTestId("im-right-panel");
      const grpDetailAvatar = within(grpPanel).getByTestId("im-detail-group-avatar");
      expect(grpDetailAvatar.getAttribute("data-group-avatar-shape")).toBe("circle");
      expect(grpDetailAvatar.className).toContain("h-16 w-16");
      expect(grpDetailAvatar.className).toContain("rounded-full");
      expect(grpDetailAvatar.className).not.toContain("rounded-2xl");
      expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);

      // 切回普通工作台会话：导出 / 分享 / 侧边对话 / ArtifactsPane 全部保持不变
      await act(async () => {
        await useHarnessStore.getState().selectSession(directSession.id, true);
      });
      rerender(<WorkbenchLayout platformBridge={defaultBridge} />);
      expect(screen.queryByTestId("header-im-bot-avatar")).toBeNull();
      expect(screen.queryByTestId("header-im-group-avatar")).toBeNull();
      expect(screen.getByTestId("workbench-export-btn")).toBeTruthy();
      expect(screen.getByTestId("header-share-session-btn")).toBeTruthy();
      expect(screen.getByTitle("打开侧边对话 (Ctrl+;)")).toBeTruthy();
      expect(screen.getByTestId("artifact-pane-header")).toBeTruthy();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: origInnerWidth
      });
      useHarnessStore.setState({
        client: origClient,
        bootstrapControlCenter: origBootstrap,
        refreshCloudBotsAndMembers: origRefresh,
        filePreviewTarget: null,
        imLibraryPreviewArtifactId: null,
        imLibraryPreviewFile: null
      });
    }
  });

  it("covers all IM polish issues (#312, #313, #314, #316, #317, #319, #321, #322, #323, #324, #325)", async () => {
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origRefresh = useHarnessStore.getState().refreshCloudBotsAndMembers;
    const origClient = useHarnessStore.getState().client;
    const origInnerWidth = window.innerWidth;

    const humanAvatar = { kind: "preset", presetId: "compass", color: "sage" } as const;
    const botAvatar = { kind: "preset", presetId: "feather", color: "ocean" } as const;

    const directSession: SessionSummary = {
      id: "sess_direct_batch",
      title: "普通工作台对话",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      createdAt: "2026-12-04T01:00:00.000Z",
      updatedAt: "2026-12-04T01:00:00.000Z"
    };
    const dmSession: SessionSummary = {
      id: "sess_dm_batch",
      title: "旧会话标题",
      kind: "bot_dm",
      botId: "bot_batch",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      createdAt: "2026-12-04T01:01:00.000Z",
      updatedAt: "2026-12-04T01:01:00.000Z"
    };
    const grpSession: SessionSummary = {
      id: "sess_grp_batch",
      title: "研发同步群",
      kind: "group",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      participants: [
        { type: "bot", id: "bot_batch", name: "值班助手", avatar: botAvatar, canRemove: true },
        { type: "user", id: "usr_me", name: "张三" },
        { type: "user", id: "usr_lisi", name: "李四", avatar: humanAvatar, canRemove: true }
      ],
      createdAt: "2026-12-04T01:02:00.000Z",
      updatedAt: "2026-12-04T01:02:00.000Z"
    };
    const emptyGrpSession: SessionSummary = {
      id: "sess_grp_empty_batch",
      title: "空成员群",
      kind: "group",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      participants: [],
      createdAt: "2026-12-04T01:03:00.000Z",
      updatedAt: "2026-12-04T01:03:00.000Z"
    };

    const botDetail: BotDetail = {
      id: "bot_batch",
      name: "值班助手",
      dmSessionId: dmSession.id,
      instructions: "负责巡检与汇报。",
      memoryContent: "",
      avatar: botAvatar,
      isOwner: true,
      shareScope: "private",
      sharedUserIds: [],
      createdAt: "2026-12-04T01:00:00.000Z",
      updatedAt: "2026-12-04T01:00:00.000Z"
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "");
        if (sid === grpSession.id) {
          return {
            session: grpSession,
            events: [
              {
                seq: 1,
                sessionId: grpSession.id,
                runId: "run_u_other",
                timestamp: "2026-12-04T01:05:00.000Z",
                event: {
                  type: "message.user",
                  messageId: "msg_u_lisi",
                  content: "请看发布清单",
                  attachments: [],
                  sender: { kind: "user", id: "usr_lisi", name: "李四", avatar: humanAvatar }
                }
              },
              {
                seq: 2,
                sessionId: grpSession.id,
                runId: "run_bot_1",
                timestamp: "2026-12-04T01:05:05.000Z",
                event: {
                  type: "token.delta",
                  messageId: "msg_ast_batch",
                  delta: "收到，已经整理好发布说明。"
                }
              },
              {
                seq: 3,
                sessionId: grpSession.id,
                runId: "run_bot_1",
                timestamp: "2026-12-04T01:05:06.000Z",
                event: {
                  type: "message.completed",
                  messageId: "msg_ast_batch",
                  content: "收到，已经整理好发布说明。",
                  sender: { kind: "bot", id: "bot_batch", name: "值班助手", avatar: botAvatar }
                }
              }
            ],
            todos: [],
            diffs: [],
            artifacts: [
              {
                artifactId: "art_batch_1",
                title: "发布看板",
                kind: "markdown",
                version: 1,
                content: "# 发布看板",
                createdAt: "2026-12-04T01:05:10.000Z"
              }
            ],
            libraryFiles: [
              {
                fileId: "file_batch_1",
                path: "/notes.md",
                name: "notes.md",
                category: "file",
                mimeType: "text/markdown",
                sizeBytes: 32,
                createdAt: "2026-12-04T01:05:20.000Z"
              }
            ]
          } satisfies SessionDetail;
        }
        if (sid === dmSession.id) {
          return {
            session: dmSession,
            events: [
              {
                seq: 1,
                sessionId: dmSession.id,
                runId: "run_dm_1",
                timestamp: "2026-12-04T01:04:00.000Z",
                event: {
                  type: "token.delta",
                  messageId: "msg_dm_ast_1",
                  delta: "私聊回复内容"
                }
              },
              {
                seq: 2,
                sessionId: dmSession.id,
                runId: "run_dm_1",
                timestamp: "2026-12-04T01:04:01.000Z",
                event: {
                  type: "message.completed",
                  messageId: "msg_dm_ast_1",
                  content: "私聊回复内容",
                  sender: { kind: "bot", id: "bot_batch", name: "值班助手", avatar: botAvatar }
                }
              }
            ],
            todos: [],
            diffs: [],
            artifacts: [],
            botProfile: {
              id: botDetail.id,
              name: botDetail.name,
              instructions: botDetail.instructions,
              avatar: botDetail.avatar
            },
            libraryFiles: []
          } satisfies SessionDetail;
        }
        return {
          session: directSession,
          events: [
            {
              seq: 1,
              sessionId: directSession.id,
              runId: "run_dir_1",
              timestamp: "2026-12-04T01:00:10.000Z",
              event: {
                type: "token.delta",
                messageId: "msg_dir_ast_1",
                delta: "工作台回复内容"
              }
            },
            {
              seq: 2,
              sessionId: directSession.id,
              runId: "run_dir_1",
              timestamp: "2026-12-04T01:00:11.000Z",
              event: {
                type: "message.completed",
                messageId: "msg_dir_ast_1",
                content: "工作台回复内容"
              }
            }
          ],
          todos: [],
          diffs: [],
          artifacts: []
        } satisfies SessionDetail;
      }
      if (method === "workspace.previewFile") {
        return {
          path: String(params?.path ?? "/notes.md"),
          name: "notes.md",
          kind: "text",
          mimeType: "text/markdown",
          sizeBytes: 32,
          textContent: "# 发布笔记\n\n内联预览正文"
        };
      }
      if (method === "session.update") {
        const sid = String(params?.sessionId ?? "");
        const nextTitle = String(params?.title ?? grpSession.title);
        return { ...grpSession, id: sid, title: nextTitle };
      }
      if (method === "session.updateParticipants") {
        return {
          ...grpSession,
          participants: [
            ...(grpSession.participants ?? []),
            { type: "user" as const, id: "usr_wangwu", name: "王五" }
          ]
        };
      }
      if (method === "bot.get") {
        return botDetail;
      }
      if (method === "session.list") {
        return [directSession, dmSession, grpSession, emptyGrpSession];
      }
      return {};
    });

    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1440
    });

    const origShowToast = useHarnessStore.getState().showToast;
    const showToastSpy = vi.fn();
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      refreshCloudBotsAndMembers: vi.fn(async () => {}),
      showToast: showToastSpy,
      rightInspectorOpen: true,
      imRightPanelTab: "details",
      currentUser: {
        id: "usr_me",
        email: "zhangsan@test.dev",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      bots: [
        {
          id: botDetail.id,
          name: botDetail.name,
          instructions: botDetail.instructions,
          avatar: botDetail.avatar,
          dmSessionId: dmSession.id,
          isOwner: true,
          shareScope: "private",
          sharedUserIds: [],
          createdAt: botDetail.createdAt,
          updatedAt: botDetail.updatedAt
        }
      ],
      orgMembers: [
        { userId: "usr_lisi", displayName: "李四", avatar: humanAvatar },
        { userId: "usr_wangwu", displayName: "王五" }
      ],
      sessions: [directSession, dmSession, grpSession, emptyGrpSession],
      activeSessionId: null,
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    try {
      await act(async () => {
        await useHarnessStore.getState().selectSession(grpSession.id, true);
      });
      render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      // #312 侧栏群聊行使用 GroupAvatarView，空群退回通用圆标，添加成员后立即更新
      const grpSidebarAvatar = screen.getByTestId(`sidebar-group-avatar-${grpSession.id}`);
      expect(grpSidebarAvatar.getAttribute("data-group-avatar-shape")).toBe("circle");
      expect(grpSidebarAvatar.querySelectorAll("[data-bot-avatar-preset]")).toHaveLength(2);
      const emptySidebarAvatar = screen.getByTestId(`sidebar-group-avatar-${emptyGrpSession.id}`);
      expect(emptySidebarAvatar.querySelector("svg")).toBeTruthy();

      // #323 携带 avatar 的人类成员在群顶栏成员堆、成员页、添加候选、发言人与 @ 菜单都走 BotAvatarView
      const headerMembersBtn = screen.getByTestId("header-group-members-btn");
      expect(headerMembersBtn.querySelectorAll('[data-bot-avatar-preset="compass"]')).toHaveLength(1);
      const lisiSender = screen.getByTestId("group-msg-sender-msg_u_lisi");
      expect(lisiSender.querySelector('[data-bot-avatar-preset="compass"]')).toBeTruthy();

      // #313 IM 群聊 Bot 回复采用气泡层次，而非工作台通栏 EditorialTextPart
      const botBubble = screen.getByTestId("im-bot-message-bubble");
      expect(within(botBubble).getByTestId("im-message-prose")).toBeTruthy();
      expect(within(botBubble).queryByTestId("editorial-prose-block")).toBeNull();

      // #322 点击群顶栏成员按钮切到成员页，再点顶栏标题/头像打开并切回「详情」
      fireEvent.click(headerMembersBtn);
      const membersPane = await screen.findByTestId("im-right-panel-members");
      const lisiRow = within(membersPane).getByTestId("group-member-row-user-usr_lisi");
      expect(lisiRow.querySelector('[data-bot-avatar-preset="compass"]')).toBeTruthy();
      const meRow = within(membersPane).getByTestId("group-member-row-user-usr_me");
      const meInitial = meRow.querySelector('[data-participant-avatar-kind="initial"]') as HTMLElement;
      expect(meInitial.className).toContain("h-5 w-5");

      // #322 点顶栏触发器切回「详情」，且时间线点 Bot 头像仍打开自定义
      fireEvent.click(screen.getByTestId("header-im-details-trigger"));
      expect(screen.getByTestId("im-right-panel-details")).toBeTruthy();
      expect(useHarnessStore.getState().customizeModalOpen).toBe(false);

      // #325 资料库条目轻量单行，不重复输出「页面 / 文件 / 应用」徽章；#316 点文件留在右侧栏内联预览不弹 Modal
      fireEvent.click(screen.getByTestId("im-right-tab-library"));
      const libList = screen.getByTestId("im-library-list");
      expect(libList.textContent).not.toMatch(/页面|文件|应用/);
      const libItems = within(libList).getAllByTestId("im-library-item");
      expect(libItems[0]!.className).not.toContain("border-subtle");

      fireEvent.click(within(libList).getByText("notes.md"));
      const inlineFilePreview = await screen.findByTestId("im-library-file-preview");
      expect(inlineFilePreview.textContent).toContain("内联预览正文");
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByTestId("im-library-file-preview")).toBeNull();

      // #319 IM 会话中 Ctrl+O 不切密度不弹 Toast，消息右键与兜底右键都不含「切换视图密度」和「新建临时会话」
      const prevDensity = useHarnessStore.getState().viewDensity;
      fireEvent.keyDown(window, { key: "o", ctrlKey: true });
      expect(useHarnessStore.getState().viewDensity).toBe(prevDensity);
      expect(showToastSpy).not.toHaveBeenCalled();

      fireEvent.contextMenu(botBubble.closest('[data-message-role="assistant"]')!);
      const astMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(astMenu).queryByText(/切换视图密度/)).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      fireEvent.contextMenu(screen.getByTestId("main-conversation-column"));
      const fbMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
      expect(within(fbMenu).queryByText("新建临时会话")).toBeNull();
      expect(within(fbMenu).queryByText("切换视图密度")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });

      // #323 @ 菜单同样展示人类成员头像
      const composerInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      fireEvent.change(composerInput, { target: { value: "@" } });
      const mentionMenu = await screen.findByTestId("group-mention-menu");
      expect(
        within(mentionMenu)
          .getByTestId("group-mention-option-李四")
          .querySelector('[data-bot-avatar-preset="compass"]')
      ).toBeTruthy();

      // #317 Bot 私聊按 R 键与 store.renameSession 均不触发重命名；群聊重命名同步更新侧栏/顶栏/详情
      const dmRowBtn = within(
        document.querySelector(`[data-session-id="${dmSession.id}"]`) as HTMLElement
      ).getByRole("button", { name: "值班助手" });
      fireEvent.keyDown(dmRowBtn, { key: "r" });
      expect(screen.queryByLabelText("重命名对话")).toBeNull();
      await act(async () => {
        await useHarnessStore.getState().renameSession(dmSession.id, "不应生效");
      });
      expect(callSpy).not.toHaveBeenCalledWith("session.update", expect.objectContaining({ sessionId: dmSession.id }));

      await act(async () => {
        await useHarnessStore.getState().renameSession(grpSession.id, "新群名称");
      });
      expect(screen.getByTestId("workbench-header-title").textContent).toBe("新群名称");
      fireEvent.click(screen.getByTestId("header-im-details-trigger"));
      expect(screen.getByTestId("im-detail-name").textContent).toBe("新群名称");

      // #312 群成员新增后侧栏群头像立即同步更新
      await act(async () => {
        await useHarnessStore.getState().updateCloudGroupParticipants({
          sessionId: grpSession.id,
          addUserIds: ["usr_wangwu"]
        });
      });
      const updatedGrpSidebarAvatar = screen.getByTestId(`sidebar-group-avatar-${grpSession.id}`);
      expect(updatedGrpSidebarAvatar.querySelectorAll('[data-participant-avatar-kind="initial"]')).toHaveLength(2);

      // #321 自定义改 Bot 表单：items-start 顶对齐、无 title="更换头像"、无「暂无说明 / 暂无记录」占位
      fireEvent.click(screen.getByTestId("msg-bot-avatar-btn-msg_ast_batch"));
      const triggerBtn = await screen.findByTestId("customize-bot-avatar-trigger");
      expect(triggerBtn.getAttribute("aria-label")).toBe("头像");
      expect(triggerBtn.getAttribute("title")).toBeNull();
      expect(triggerBtn.parentElement?.className).toContain("items-start");
      const instEl = screen.getByTestId("customize-bot-instructions-input");
      const memEl = screen.getByTestId("customize-bot-memory-input");
      expect(instEl.getAttribute("placeholder")).toBeNull();
      expect(memEl.getAttribute("placeholder")).toBeNull();
      expect(instEl.className).toContain("w-full");
      expect(memEl.className).toContain("w-full");
      fireEvent.keyDown(window, { key: "Escape" });

      // #313 & #319 切回普通工作台会话：EditorialTextPart、Ctrl+O 与右键切换密度均正常恢复
      await act(async () => {
        await useHarnessStore.getState().selectSession(directSession.id, true);
      });
      expect(screen.getByTestId("editorial-prose-block")).toBeTruthy();
      expect(screen.queryByTestId("im-bot-message-bubble")).toBeNull();
      fireEvent.keyDown(window, { key: "o", ctrlKey: true });
      expect(useHarnessStore.getState().viewDensity).not.toBe(prevDensity);
      expect(showToastSpy).toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: origInnerWidth
      });
      useHarnessStore.setState({
        client: origClient,
        bootstrapControlCenter: origBootstrap,
        refreshCloudBotsAndMembers: origRefresh,
        showToast: origShowToast,
        filePreviewTarget: null,
        imLibraryPreviewArtifactId: null,
        imLibraryPreviewFile: null
      });
    }
  });

  it("renders Super-agent Tasks panel with Chinese state labels, ticket detail drawer, stop/retry actions, and Thread panel replies", async () => {
    const runningCard: BotTicketCard = {
      ticketId: "tkt_run_1",
      botId: "bot_sa",
      botName: "研发助手",
      sessionId: "sess_sa_dm",
      threadRootId: "msg_root_sa",
      title: "排查支付接口超时",
      shortName: "pay-timeout",
      state: "working",
      strength: "explicit",
      canRetry: false,
      preview: "正在拉取慢查询日志",
      createdAt: "2026-12-04T08:00:00.000Z",
      updatedAt: "2026-12-04T08:01:00.000Z"
    };
    const failedCard: BotTicketCard = {
      ticketId: "tkt_fail_2",
      botId: "bot_sa",
      botName: "研发助手",
      sessionId: "sess_sa_dm",
      threadRootId: "msg_root_sa_2",
      title: "同步构建产物",
      shortName: "sync-build",
      state: "person/failed",
      strength: "explicit",
      canRetry: true,
      preview: "网络超时",
      createdAt: "2026-12-04T07:50:00.000Z",
      updatedAt: "2026-12-04T07:55:00.000Z"
    };
    const detailResp: BotTicketDetail = {
      ...runningCard,
      scope: "定位支付接口 99 线延迟抖动根因",
      requestedBy: "张三",
      originTriggerId: "trg_1",
      threads: [{ thread: "chat:sess_sa_dm:msg_root_sa", bound: true }],
      assignments: [
        {
          id: "asg_1",
          state: "running",
          createdAt: "2026-12-04T08:00:05.000Z",
          startedAt: "2026-12-04T08:00:06.000Z",
          report: {
            state: "progress",
            summary: "已收集链路追踪样本",
            at: "2026-12-04T08:01:00.000Z"
          }
        }
      ]
    };
    const rootEnv: HarnessEventEnvelope = {
      seq: 1,
      sessionId: "sess_sa_dm",
      runId: "run_1",
      timestamp: "2026-12-04T08:00:00.000Z",
      event: {
        type: "message.user",
        messageId: "msg_root_sa",
        content: "帮我排查支付接口超时",
        attachments: [],
        sender: { kind: "user", id: "usr_1", name: "张三" },
        threadRootId: "msg_root_sa"
      }
    };
    const replyEnv: HarnessEventEnvelope = {
      seq: 2,
      sessionId: "sess_sa_dm",
      runId: "run_2",
      timestamp: "2026-12-04T08:00:10.000Z",
      event: {
        type: "message.completed",
        messageId: "msg_ack_1",
        content: "收到，我马上排查支付接口超时。",
        sender: { kind: "bot", id: "bot_sa", name: "研发助手" },
        threadRootId: "msg_root_sa",
        ticketId: "tkt_run_1"
      }
    };

    const callSpy = vi.fn(async (method: string) => {
      if (method === "bot.ticket.get") return detailResp;
      if (method === "bot.ticket.stop") {
        return {
          ...runningCard,
          state: "stopped" as const,
          ended: { at: "2026-12-04T08:02:00.000Z", by: "human" as const, outcome: "stopped" as const }
        };
      }
      if (method === "bot.ticket.retry") {
        return { ...failedCard, state: "working/queued" as const, canRetry: false };
      }
      if (method === "session.thread.get") {
        return { rootEvent: rootEnv, events: [rootEnv, replyEnv], tickets: [runningCard] };
      }
      if (method === "session.send") {
        return { runId: "run_reply", accepted: true };
      }
      return {};
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      activeSessionId: "sess_sa_dm",
      sessionTickets: [runningCard, failedCard],
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    render(
      <>
        <BotTasksPanel />
        <ThreadPanel />
      </>
    );

    // 验证中文状态分组与标签（绝不裸露 working/running 或 person/failed）
    const tasksPanel = screen.getByTestId("im-right-panel-tasks");
    expect(within(tasksPanel).getByText("执行中")).toBeTruthy();
    expect(within(tasksPanel).getByText("失败")).toBeTruthy();
    expect(tasksPanel.textContent).not.toContain("working/running");
    expect(tasksPanel.textContent).not.toContain("person/failed");

    // 快捷重试失败工单
    fireEvent.click(screen.getByTestId("bot-ticket-quick-retry-tkt_fail_2"));
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("bot.ticket.retry", {
        botId: "bot_sa",
        ticketId: "tkt_fail_2"
      });
    });

    // 点开任务详情抽屉并点击「打开话题」
    fireEvent.click(within(screen.getByTestId("bot-ticket-card-tkt_run_1")).getByText("排查支付接口超时"));
    const detailView = await screen.findByTestId("bot-ticket-detail-view");
    expect(detailView.textContent).toContain("定位支付接口 99 线延迟抖动根因");
    expect(detailView.textContent).toContain("已收集链路追踪样本");

    // 停止任务
    fireEvent.click(screen.getByTestId("bot-ticket-stop-btn"));
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("bot.ticket.stop", {
        botId: "bot_sa",
        ticketId: "tkt_run_1"
      });
    });

    // 打开话题抽屉并发送带 replyToMessageId 的话题回复
    fireEvent.click(screen.getByTestId("bot-ticket-open-thread-btn"));
    const threadPanel = await screen.findByTestId("im-thread-panel");
    expect(within(threadPanel).getByTestId("im-thread-root-message").textContent).toContain(
      "帮我排查支付接口超时"
    );
    expect(within(threadPanel).getByTestId("im-thread-replies").textContent).toContain(
      "收到，我马上排查支付接口超时。"
    );

    const replyInput = screen.getByTestId("im-thread-reply-input") as HTMLTextAreaElement;
    fireEvent.change(replyInput, { target: { value: "重点看一下华东机房节点" } });
    fireEvent.click(screen.getByTestId("im-thread-reply-send-btn"));
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("session.send", {
        sessionId: "sess_sa_dm",
        content: "重点看一下华东机房节点",
        attachments: [],
        replyToMessageId: "msg_root_sa"
      });
    });
  });

  it("prevents stale bot.ticket.retry HTTP response from overwriting newer SSE completed state", async () => {
    const failedAt = "2026-12-05T08:00:00.000Z";
    const retriedWorkingAt = "2026-12-05T08:01:00.000Z";
    const completedAt = "2026-12-05T08:01:00.000Z";
    const baseTicket: BotTicketCard = {
      ticketId: "tkt_race_1",
      botId: "bot_sa",
      botName: "运维排障助手",
      sessionId: "sess_sa_dm",
      title: "核验发布镜像摘要",
      shortName: "img-digest",
      state: "person/failed",
      strength: "explicit",
      canRetry: true,
      preview: "上次执行失败",
      createdAt: failedAt,
      updatedAt: failedAt
    };

    let resolveRetryRpc!: (card: BotTicketCard) => void;
    const callSpy = vi.fn(async (method: string) => {
      if (method === "bot.ticket.retry") {
        return await new Promise<BotTicketCard>((resolve) => {
          resolveRetryRpc = resolve;
        });
      }
      return {};
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      activeSessionId: "sess_sa_dm",
      lastSeenSeq: 1,
      sessionTickets: [baseTicket],
      selectedTicketDetail: {
        ...baseTicket,
        scope: "核验发布镜像摘要",
        requestedBy: "张三",
        originTriggerId: "trg_race_1",
        assignments: [],
        threads: []
      },
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    const retryPromise = useHarnessStore.getState().retryBotTicket("bot_sa", "tkt_race_1");

    // 模拟 SSE `completed` 事件在同毫秒内先于 HTTP RPC 返回抵达
    useHarnessStore.getState().applyEventEnvelope({
      sessionId: "sess_sa_dm",
      seq: 2,
      runId: "run_sa_race",
      timestamp: completedAt,
      event: {
        type: "bot.ticket.updated",
        ticket: {
          ...baseTicket,
          state: "completed",
          canRetry: false,
          ended: { at: completedAt, by: "executor", outcome: "completed" },
          updatedAt: completedAt
        }
      }
    });

    // 迟到的 RPC 响应携带较早的 working 状态
    resolveRetryRpc({
      ...baseTicket,
      state: "working",
      canRetry: false,
      updatedAt: retriedWorkingAt
    });
    await retryPromise;

    const state = useHarnessStore.getState();
    expect(state.sessionTickets.find((t) => t.ticketId === "tkt_race_1")?.state).toBe("completed");
    expect(state.selectedTicketDetail?.state).toBe("completed");
  });

  it("keeps BotGroupRightPanel 4 tabs single-line with clamped count in both Web and Desktop (#331)", () => {
    const now = "2026-12-03T10:00:00.000Z";
    const groupSession = {
      id: "sess_grp_331",
      title: "发布指挥群",
      kind: "group" as const,
      status: "idle" as const,
      workspaceRoot: "/workspace",
      permissionMode: "auto" as const,
      createdAt: now,
      updatedAt: now,
      lastSeq: 2,
      participants: [
        { type: "bot" as const, id: "bot_1", name: "发布管家" },
        { type: "user" as const, id: "usr_1", name: "张三" }
      ]
    };

    const manyTickets = Array.from({ length: 120 }, (_, i) => ({
      ticketId: `tkt_${i}`,
      botId: "bot_1",
      botName: "发布管家",
      title: `工单 ${i}`,
      shortName: `t-${i}`,
      state: "working" as const,
      createdAt: now,
      updatedAt: now,
      strength: "explicit" as const,
      preview: "处理中",
      canRetry: false
    }));

    useHarnessStore.setState({
      executionMode: "cloud",
      rightInspectorOpen: true,
      activeSessionId: groupSession.id,
      sessions: [groupSession],
      sessionTickets: manyTickets,
      imRightPanelTab: "details"
    });

    const webBridge = createBrowserPlatformBridge({ isDesktop: false });
    const { rerender } = render(
      <ContextMenuProvider>
        <BotGroupRightPanel platformBridge={webBridge} />
      </ContextMenuProvider>
    );

    const webHeader = screen.getByTestId("im-right-panel-header");
    const webTablist = within(webHeader).getByRole("tablist");
    expect(webTablist.className).not.toContain("auto-cols-fr");
    expect(within(webTablist).getByTestId("im-right-tab-tasks-count").textContent).toBe("99+");
    for (const tabId of ["details", "tasks", "library", "members"]) {
      const btn = within(webTablist).getByTestId(`im-right-tab-${tabId}`);
      expect(btn.className).toContain("whitespace-nowrap");
      expect(btn.className).toContain("flex-auto");
    }

    const desktopBridge = createBrowserPlatformBridge({ isDesktop: true });
    rerender(
      <ContextMenuProvider>
        <BotGroupRightPanel platformBridge={desktopBridge} />
      </ContextMenuProvider>
    );
    const desktopHeader = screen.getByTestId("im-right-panel-header");
    // Desktop 端窗口控制区与页签栏分层排布，页签栏独占满宽不被挤压
    expect(desktopHeader.firstElementChild?.querySelector('[data-testid="desktop-window-controls"]')).toBeTruthy();
    expect(within(desktopHeader).getByRole("tablist").className).toContain("w-full");
  });

  it("keeps BotGroupRightPanel mounted alongside ThreadPanel, preserves thread on ticket pill click, and uses IM bubble hierarchy (#330)", async () => {
    const now = "2026-12-03T10:00:00.000Z";
    const groupSession = {
      id: "sess_grp_330",
      title: "值班调度群",
      kind: "group" as const,
      status: "idle" as const,
      workspaceRoot: "/workspace",
      permissionMode: "auto" as const,
      createdAt: now,
      updatedAt: now,
      lastSeq: 5,
      participants: [
        { type: "bot" as const, id: "bot_sa", name: "发布管家" },
        { type: "user" as const, id: "usr_self", name: "张三" }
      ]
    };

    const ticket = {
      ticketId: "tkt_330",
      botId: "bot_sa",
      botName: "发布管家",
      title: "检查线上日志",
      shortName: "check-logs",
      state: "working" as const,
      createdAt: now,
      updatedAt: now,
      threadRootId: "msg_root_330",
      strength: "explicit" as const,
      preview: "排查中",
      canRetry: false
    };

    const rootEnv = {
      seq: 1,
      sessionId: groupSession.id,
      runId: "run_root_330",
      timestamp: now,
      event: {
        type: "message.user" as const,
        messageId: "msg_root_330",
        content: "请查一下发布节点状态",
        attachments: [],
        sender: { kind: "user" as const, id: "usr_self", name: "张三" }
      }
    };
    const botReplyEnv = {
      seq: 2,
      sessionId: groupSession.id,
      runId: "run_bot_330",
      timestamp: now,
      event: {
        type: "message.completed" as const,
        messageId: "msg_bot_330",
        content: "已进入排查队列",
        sender: { kind: "bot" as const, id: "bot_sa", name: "发布管家" },
        threadRootId: "msg_root_330"
      }
    };

    const userFollowUpEnv = {
      seq: 3,
      sessionId: groupSession.id,
      runId: "run_user_330",
      timestamp: now,
      event: {
        type: "message.user" as const,
        messageId: "msg_user_330",
        content: "重点看 502 错误率",
        attachments: [],
        sender: { kind: "user" as const, id: "usr_self", name: "张三" },
        threadRootId: "msg_root_330"
      }
    };

    const callSpy = vi.fn(async (method: string) => {
      if (method === "bot.ticket.get") {
        return {
          ...ticket,
          scope: "排查线上日志",
          requestedBy: "张三",
          originTriggerId: "trg_330",
          threads: [{ thread: `chat:${groupSession.id}:msg_root_330`, bound: true }],
          assignments: [
            {
              id: "asg_330",
              state: "running" as const,
              createdAt: now,
              startedAt: now
            }
          ]
        };
      }
      if (method === "workspace.tree" || method === "session.library") {
        return { files: [], artifacts: [] };
      }
      return {};
    });

    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"],
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "usr_self",
        email: "self@example.com",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      bots: [
        {
          id: "bot_sa",
          name: "发布管家",
          dmSessionId: "sess_bot_sa_dm",
          avatar: { kind: "preset", presetId: "bot", color: "ocean" },
          createdAt: now,
          updatedAt: now
        }
      ],
      orgMembers: [],
      sessions: [groupSession],
      activeSessionId: groupSession.id,
      messages: [],
      sessionTickets: [ticket],
      rightInspectorOpen: true,
      leftSidebarOpen: true,
      activeThreadRootId: "msg_root_330",
      activeThreadRootEvent: rootEnv,
      activeThreadEvents: [rootEnv, botReplyEnv, userFollowUpEnv],
      activeThreadTickets: [ticket],
      activeThreadLoading: false
    });

    const webBridge = createBrowserPlatformBridge({ isDesktop: false });
    render(<WorkbenchLayout platformBridge={webBridge} />);

    // 1. 打开话题抽屉时，右侧栏保持挂载且同时可见
    const threadPanel = screen.getByTestId("im-thread-panel");
    const rightPanel = screen.getByTestId("im-right-panel");
    expect(threadPanel).toBeTruthy();
    expect(rightPanel).toBeTruthy();

    // 2. 消息展示真实 Bot 头像、真实名称（严禁「助手」兜底）、左右气泡层级及运行中状态
    const repliesEl = within(threadPanel).getByTestId("im-thread-replies");
    expect(repliesEl.textContent).toContain("发布管家");
    expect(repliesEl.textContent).not.toContain("助手");
    expect(repliesEl.querySelector('[data-bot-avatar-preset="bot"]')).toBeTruthy();
    const botBubbleWrapper = repliesEl.querySelector('[data-sender-kind="bot"]');
    const userBubbleWrapper = repliesEl.querySelector('[data-sender-kind="user"]');
    expect(botBubbleWrapper?.className).toContain("items-start");
    expect(userBubbleWrapper?.className).toContain("items-end");
    expect(within(threadPanel).getByTestId("im-thread-running-status").textContent).toContain("发布管家");

    // 3. 输入框设置 fullWidth，不渲染占位引导语
    const threadInput = within(threadPanel).getByTestId("im-thread-reply-input") as HTMLTextAreaElement;
    expect(threadInput.className).toContain("w-full");
    expect(threadInput.getAttribute("placeholder")).toBeNull();

    // 4. 点击任务状态胶囊：右侧栏切到「任务」并请求工单详情，话题抽屉保持打开
    fireEvent.click(within(threadPanel).getByTestId("thread-ticket-pill-tkt_330"));
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("bot.ticket.get", {
        botId: "bot_sa",
        ticketId: "tkt_330"
      });
    });
    expect(screen.getByTestId("im-thread-panel")).toBeTruthy();
    expect(useHarnessStore.getState().activeThreadRootId).toBe("msg_root_330");
    expect(useHarnessStore.getState().imRightPanelTab).toBe("tasks");
  });

  it("keeps empty BotTasksPanel quiet without count header or empty box (#333)", () => {
    const prevState = useHarnessStore.getState();
    useHarnessStore.setState({
      executionMode: "cloud",
      sessionTickets: [],
      selectedTicketDetail: null,
      refreshSessionTickets: vi.fn(async () => {})
    });

    try {
      const { container } = render(<BotTasksPanel />);
      expect(screen.getByTestId("im-right-panel-tasks")).toBeTruthy();
      expect(container.textContent).not.toContain("暂无任务记录");
      expect(container.textContent).not.toContain("共 0 项任务");
      expect(screen.getByRole("button", { name: "刷新任务" })).toBeTruthy();
    } finally {
      useHarnessStore.setState({ refreshSessionTickets: prevState.refreshSessionTickets });
    }
  });

  it("hides engine keys, raw IDs, empty assignments, and unknown reasons in BotTasksPanel detail (#333, #334)", async () => {
    const prevState = useHarnessStore.getState();
    const openThreadSpy = vi.fn(async () => {});
    const detail: BotTicketDetail = {
      botId: "bot_1",
      botName: "运维助理",
      ticketId: "tick_334",
      shortName: "check-timeout",
      title: "排查线上接口超时",
      scope: "检查网关超时指标并给出结论",
      strength: "explicit",
      preview: "请检查网关指标",
      originTriggerId: "trg_334",
      state: "person/delivery",
      requestedBy: "usr_raw_123456",
      canRetry: true,
      threadRootId: "msg_root_99",
      deliveryError: {
        error: "CHAT_MESSAGE_FAILED: gateway timeout",
        at: "2026-12-04T10:00:00.000Z"
      },
      threads: [
        {
          thread: "chat:sess_1:msg_root_99",
          label: "网关超时排查",
          threadRootId: "msg_root_99"
        },
        {
          thread: "routine:rt_nightly"
        }
      ],
      assignments: [],
      createdAt: "2026-12-04T09:50:00.000Z",
      updatedAt: "2026-12-04T10:00:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      selectedTicketDetail: detail,
      openThread: openThreadSpy,
      closeTicketDetail: vi.fn(),
      stopBotTicket: vi.fn(async () => {}),
      retryBotTicket: vi.fn(async () => {}),
      unsubscribeBotThread: vi.fn(async () => {})
    });

    try {
      const { container, rerender } = render(<BotTasksPanel />);
      const detailEl = screen.getByTestId("bot-ticket-detail-view");
      expect(detailEl.textContent).toContain("排查线上接口超时");
      expect(detailEl.textContent).toContain("网关超时排查");
      expect(detailEl.textContent).toContain("定时任务");
      expect(detailEl.textContent).not.toContain("chat:sess_1:msg_root_99");
      expect(detailEl.textContent).not.toContain("routine:rt_nightly");
      expect(detailEl.textContent).not.toContain("usr_raw_123456");
      expect(detailEl.textContent).not.toContain("发起人");
      expect(detailEl.textContent).not.toContain("执行记录");
      expect(detailEl.querySelector(".font-code")).toBeNull();

      const openButtons = screen.getAllByRole("button", { name: "打开话题" });
      expect(openButtons.length).toBeGreaterThanOrEqual(2);
      fireEvent.click(openButtons[openButtons.length - 1]!);
      expect(openThreadSpy).toHaveBeenCalledWith("msg_root_99");

      // 验证有姓名和已知/未知结束原因时的呈现
      useHarnessStore.setState({
        selectedTicketDetail: {
          ...detail,
          requestedBy: "张工",
          deliveryError: undefined,
          assignments: [
            {
              id: "asg_1",
              state: "ended",
              endedReason: "humanStop",
              createdAt: "2026-12-04T09:51:00.000Z"
            },
            {
              id: "asg_2",
              state: "ended",
              endedReason: "internalUnknownEngineCode",
              createdAt: "2026-12-04T09:55:00.000Z"
            }
          ]
        }
      });
      rerender(<BotTasksPanel />);
      expect(container.textContent).toContain("发起人：张工");
      expect(container.textContent).toContain("执行记录（2）");
      expect(container.textContent).toContain("结束原因：已由用户停止");
      expect(container.textContent).not.toContain("internalUnknownEngineCode");
    } finally {
      useHarnessStore.setState({
        openThread: prevState.openThread,
        closeTicketDetail: prevState.closeTicketDetail,
        stopBotTicket: prevState.stopBotTicket,
        retryBotTicket: prevState.retryBotTicket,
        unsubscribeBotThread: prevState.unsubscribeBotThread
      });
    }
  });

  it("omits redundant shared isolation explanation in BotGroupRightPanel (#335)", () => {
    const prevState = useHarnessStore.getState();
    const dmSession: SessionSummary = {
      id: "sess_dm_shared",
      title: "团队研发助理",
      kind: "bot_dm",
      botId: "bot_shared_1",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-04T09:00:00.000Z",
      updatedAt: "2026-12-04T09:00:00.000Z"
    };
    const sharedDetail: BotDetail = {
      id: "bot_shared_1",
      name: "团队研发助理",
      dmSessionId: dmSession.id,
      instructions: "简明回答问题",
      memoryContent: "",
      isOwner: false,
      shareScope: "org",
      avatar: { kind: "preset", presetId: "spark", color: "ocean" },
      createdAt: "2026-12-04T09:00:00.000Z",
      updatedAt: "2026-12-04T09:00:00.000Z"
    };

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      rightInspectorOpen: true,
      imRightPanelTab: "details",
      sessions: [dmSession],
      activeSessionId: dmSession.id,
      bots: [sharedDetail],
      activeSessionBotProfile: { ...sharedDetail, sessionId: dmSession.id },
      refreshSessionTickets: vi.fn(async () => {})
    });

    try {
      const { container } = render(<BotGroupRightPanel platformBridge={defaultBridge} />);
      expect(screen.getByTestId("im-right-panel")).toBeTruthy();
      expect(screen.queryByTestId("im-detail-shared-privacy-note")).toBeNull();
      expect(container.textContent).not.toContain("此 Bot 已共享给团队成员");
      expect(container.textContent).not.toContain("各对话历史彼此隔离");
    } finally {
      useHarnessStore.setState({
        refreshSessionTickets: prevState.refreshSessionTickets
      });
    }
  });

  it("shows non-blocking short cards in chat for review, blocked, failed, and delivery tickets (#338)", async () => {
    const openThreadSpy = vi.fn(async () => {});
    const retrySpy = vi.fn(async () => {});
    const stopSpy = vi.fn(async () => {});
    const openTicketDetailSpy = vi.fn(async () => {});
    const prevState = useHarnessStore.getState();
    const dmSession: SessionSummary = {
      id: "sess_dm_338",
      title: "发布助手",
      kind: "bot_dm",
      botId: "bot_338",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-04T09:00:00.000Z",
      updatedAt: "2026-12-04T09:00:00.000Z"
    };
    const tickets: BotTicketCard[] = [
      {
        botId: "bot_338",
        botName: "发布助手",
        ticketId: "tk_review",
        shortName: "weekly-report",
        title: "整理每周变更报告",
        strength: "explicit",
        preview: "请确认格式",
        state: "person/review",
        canRetry: false,
        threadRootId: "msg_r_1",
        createdAt: "2026-12-04T09:01:00.000Z",
        updatedAt: "2026-12-04T09:05:00.000Z"
      },
      {
        botId: "bot_338",
        botName: "发布助手",
        ticketId: "tk_blocked",
        shortName: "fetch-logs",
        title: "拉取生产日志",
        strength: "explicit",
        preview: "缺少网关读取权限",
        state: "person/blocked",
        canRetry: true,
        threadRootId: "msg_r_2",
        createdAt: "2026-12-04T09:02:00.000Z",
        updatedAt: "2026-12-04T09:06:00.000Z"
      },
      {
        botId: "bot_338",
        botName: "发布助手",
        ticketId: "tk_failed",
        shortName: "run-build",
        title: "执行回归编译",
        strength: "explicit",
        preview: "构建命令退出码为 1",
        state: "person/failed",
        canRetry: true,
        createdAt: "2026-12-04T09:03:00.000Z",
        updatedAt: "2026-12-04T09:07:00.000Z"
      },
      {
        botId: "bot_338",
        botName: "发布助手",
        ticketId: "tk_delivery",
        shortName: "send-chart",
        title: "回传图表附件",
        strength: "explicit",
        preview: "CHAT_MESSAGE_FAILED: timeout",
        state: "person/delivery",
        canRetry: true,
        createdAt: "2026-12-04T09:04:00.000Z",
        updatedAt: "2026-12-04T09:08:00.000Z"
      }
    ];

    useHarnessStore.setState({
      executionMode: "cloud",
      sessions: [dmSession],
      activeSessionId: dmSession.id,
      sessionTickets: tickets,
      pendingBotAttentions: [],
      dismissedAttentionIds: {},
      openThread: openThreadSpy,
      retryBotTicket: retrySpy,
      stopBotTicket: stopSpy,
      openTicketDetail: openTicketDetailSpy
    });

    try {
      const { container } = render(<BotAttentionCards />);
      expect(container.textContent).toContain("待验收");
      expect(container.textContent).toContain("受阻");
      expect(container.textContent).toContain("执行回归编译");
      expect(container.textContent).toContain("回传图表附件");
      expect(container.textContent).toContain("整理每周变更报告");
      expect(container.textContent).toContain("拉取生产日志");

      fireEvent.click(screen.getAllByRole("button", { name: "打开话题" })[0]!);
      expect(openThreadSpy).toHaveBeenCalledWith("msg_r_1");

      fireEvent.click(screen.getAllByRole("button", { name: "查看任务" })[0]!);
      expect(openTicketDetailSpy).toHaveBeenCalledWith("bot_338", "tk_review");

      fireEvent.click(screen.getAllByRole("button", { name: "重试" })[0]!);
      await waitFor(() => {
        expect(retrySpy).toHaveBeenCalledWith("bot_338", "tk_blocked");
      });

      // 关闭本地收起仅隐藏该短卡片并显示折叠栏，不调用停止后台接口
      const dismissBtn = screen.getByTestId("bot-ticket-attention-dismiss-tk_review");
      fireEvent.click(dismissBtn);
      expect(stopSpy).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("整理每周变更报告");
      expect(container.textContent).toContain("还有 1 项需要处理");
      fireEvent.click(screen.getByTestId("bot-attention-reopen-btn"));
      expect(container.textContent).toContain("整理每周变更报告");
    } finally {
      useHarnessStore.setState({
        openThread: prevState.openThread,
        retryBotTicket: prevState.retryBotTicket,
        stopBotTicket: prevState.stopBotTicket,
        openTicketDetail: prevState.openTicketDetail
      });
    }
  });

  it("opens selective stop menu in ComposerDock when multiple tasks run and keeps waiting tasks untouched (#339)", async () => {
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.abort") {
        return { aborted: true, abortedBotIds: ["bot_a"] };
      }
      if (method === "bot.ticket.stop") {
        return {
          botId: params?.botId ?? "bot_a",
          botName: "前端助手",
          ticketId: params?.ticketId ?? "tk_run_1",
          title: "修复按钮样式",
          state: "stopped",
          canRetry: false,
          createdAt: "2026-12-04T09:00:00.000Z",
          updatedAt: "2026-12-04T09:02:00.000Z"
        };
      }
      return {};
    });
    const grpSession: SessionSummary = {
      id: "sess_grp_339",
      title: "协同群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_1", name: "张三" },
        { type: "bot", id: "bot_a", name: "前端助手" },
        { type: "bot", id: "bot_b", name: "后端助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-04T09:00:00.000Z",
      updatedAt: "2026-12-04T09:00:00.000Z"
    };
    const tickets: BotTicketCard[] = [
      {
        botId: "bot_a",
        botName: "前端助手",
        ticketId: "tk_run_1",
        shortName: "fix-btn",
        title: "修复按钮样式",
        strength: "explicit",
        preview: "调整按钮语义变量",
        state: "working",
        canRetry: false,
        createdAt: "2026-12-04T09:00:00.000Z",
        updatedAt: "2026-12-04T09:01:00.000Z"
      },
      {
        botId: "bot_b",
        botName: "后端助手",
        ticketId: "tk_run_2",
        shortName: "add-test",
        title: "补充接口单测",
        strength: "explicit",
        preview: "补充 Vitest 集成用例",
        state: "working/queued",
        canRetry: false,
        createdAt: "2026-12-04T09:00:00.000Z",
        updatedAt: "2026-12-04T09:01:00.000Z"
      },
      {
        botId: "bot_a",
        botName: "前端助手",
        ticketId: "tk_wait_3",
        shortName: "review-task",
        title: "已完成的待验收任务",
        strength: "explicit",
        preview: "请确认输出结果",
        state: "person/review",
        canRetry: false,
        createdAt: "2026-12-04T08:50:00.000Z",
        updatedAt: "2026-12-04T08:55:00.000Z"
      }
    ];

    const prevState = useHarnessStore.getState();
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      settings: baseSettings,
      sessions: [grpSession],
      activeSessionId: grpSession.id,
      sessionTickets: tickets,
      botRouterStates: [],
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    try {
      render(<WorkbenchLayout platformBridge={defaultBridge} />);
      const stopBtn = await screen.findByTestId("composer-stop-btn");
      fireEvent.click(stopBtn);

      // 多个运行中任务弹出逐项选择菜单，不列出等待验收的任务
      const menu = await screen.findByTestId("composer-stop-menu");
      expect(callSpy).not.toHaveBeenCalledWith("session.abort", expect.anything());
      expect(menu.textContent).toContain("修复按钮样式");
      expect(menu.textContent).toContain("补充接口单测");
      expect(menu.textContent).not.toContain("已完成的待验收任务");

      // 停止单个任务仅调用 bot.ticket.stop 停该工单，且 tk_run_1 变为已停止、仅剩 tk_run_2 运行中
      fireEvent.click(screen.getByTestId("composer-stop-ticket-tk_run_1"));
      await waitFor(() => {
        expect(callSpy).toHaveBeenCalledWith("bot.ticket.stop", {
          botId: "bot_a",
          ticketId: "tk_run_1"
        });
      });

      // 只剩 1 个运行中任务时，再次点停止直接定向停止 tk_run_2（不弹窗，不动 waiting 任务）
      fireEvent.click(stopBtn);
      await waitFor(() => {
        expect(callSpy).toHaveBeenCalledWith("session.abort", {
          sessionId: grpSession.id,
          botId: "bot_b",
          ticketId: "tk_run_2"
        });
      });
    } finally {
      useHarnessStore.setState({
        bootstrapControlCenter: prevState.bootstrapControlCenter,
        client: prevState.client
      });
    }
  });

  it("edits an owned Bot from its row actions and only allows its creator to edit or delete it (#343)", async () => {
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "bot.update") {
        return { ...ownBot, ...params };
      }
      if (method === "bot.delete") {
        return { deleted: true, botId: params?.botId };
      }
      if (method === "session.delete") {
        return { deleted: true };
      }
      return {};
    });

    const ownBot: BotDetail = {
      id: "bot_own_343",
      name: "我的测试助手",
      dmSessionId: "sess_dm_own_343",
      instructions: "负责测试安排",
      memoryContent: "保留此记忆",
      isOwner: true,
      shareScope: "org",
      avatar: { kind: "preset", presetId: "compass", color: "terracotta" },
      createdAt: "2026-12-04T09:00:00.000Z",
      updatedAt: "2026-12-04T09:00:00.000Z"
    };
    const otherBot: BotDetail = {
      ...ownBot,
      id: "bot_other_343",
      name: "他人共享助手",
      dmSessionId: "sess_dm_other_343",
      isOwner: false,
      shareScope: "org"
    };
    const sessions: SessionSummary[] = [
      {
        id: "sess_dm_own_343",
        title: "我的测试助手",
        kind: "bot_dm",
        botId: ownBot.id,
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "",
        lastSeq: 1,
        createdAt: "2026-12-04T09:00:00.000Z",
        updatedAt: "2026-12-04T09:00:00.000Z"
      },
      {
        id: "sess_dm_other_343",
        title: "他人共享助手",
        kind: "bot_dm",
        botId: otherBot.id,
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "",
        lastSeq: 1,
        createdAt: "2026-12-04T09:00:00.000Z",
        updatedAt: "2026-12-04T09:00:00.000Z"
      },
      {
        id: "sess_grp_343",
        title: "研发同步群",
        kind: "group",
        participants: [
          { type: "user", id: "usr_1", name: "我" },
          { type: "bot", id: ownBot.id, name: ownBot.name },
          { type: "bot", id: otherBot.id, name: otherBot.name }
        ],
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "",
        lastSeq: 1,
        createdAt: "2026-12-04T09:00:00.000Z",
        updatedAt: "2026-12-04T09:00:00.000Z"
      },
      {
        id: "sess_direct_343",
        title: "普通对话",
        kind: "direct",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "",
        lastSeq: 1,
        createdAt: "2026-12-04T09:00:00.000Z",
        updatedAt: "2026-12-04T09:00:00.000Z"
      }
    ];

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      sessions,
      bots: [ownBot, otherBot],
      activeSessionId: "sess_dm_other_343",
      selectSession: vi.fn(async () => {}),
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    // 1. 他人共享 Bot：不显示修改或删除项
    const otherRow = document.querySelector('[data-session-id="sess_dm_other_343"]') as HTMLElement;
    expect(otherRow).toBeTruthy();
    fireEvent.click(within(otherRow).getByRole("button", { name: `对话操作：${otherBot.name}` }));
    const otherMenu = await screen.findByRole("menu", { name: "上下文菜单" });
    expect(within(otherMenu).queryByRole("menuitem", { name: "修改" })).toBeNull();
    expect(within(otherMenu).queryByText("删除 Bot")).toBeNull();
    expect(within(otherMenu).queryByText("删除对话")).toBeNull();
    expect(within(otherMenu).queryByText("删除")).toBeNull();
    expect(within(otherMenu).getByText("归档")).toBeTruthy();

    // 按 Delete 键也不能删除他人 Bot
    fireEvent.keyDown(document, { key: "Delete" });
    expect(screen.queryByText(/确认永久删除 Bot/)).toBeNull();

    // 2. 普通对话保留「删除」
    const directRow = document.querySelector('[data-session-id="sess_direct_343"]') as HTMLElement;
    expect(directRow).toBeTruthy();
    fireEvent.contextMenu(directRow, { clientX: 120, clientY: 260 });
    const directMenu = await screen.findByRole("menu", { name: "上下文菜单" });
    expect(within(directMenu).getByText(/删除/)).toBeTruthy();

    // 3. 自己创建的 Bot：从操作菜单打开修改表单并保存
    const ownRow = document.querySelector('[data-session-id="sess_dm_own_343"]') as HTMLElement;
    expect(ownRow).toBeTruthy();
    fireEvent.click(within(ownRow).getByRole("button", { name: `对话操作：${ownBot.name}` }));
    const ownMenu = await screen.findByRole("menu", { name: "上下文菜单" });
    fireEvent.click(within(ownMenu).getByRole("menuitem", { name: "修改" }));

    const editDialog = screen.getByRole("dialog", { name: "修改 Bot" });
    const nameInput = within(editDialog).getByLabelText<HTMLInputElement>("名字");
    const instructionsInput = within(editDialog).getByLabelText<HTMLTextAreaElement>("职责");
    expect(nameInput.value).toBe(ownBot.name);
    expect(instructionsInput.value).toBe(ownBot.instructions);
    expect(within(editDialog).getByRole("button", { name: "形象：指南" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.change(nameInput, { target: { value: "更新后的助手" } });
    fireEvent.change(instructionsInput, { target: { value: "负责验收" } });
    fireEvent.click(within(editDialog).getByRole("button", { name: "颜色：海蓝" }));
    fireEvent.click(within(editDialog).getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("bot.update", {
        botId: ownBot.id,
        name: "更新后的助手",
        instructions: "负责验收",
        avatar: { kind: "preset", presetId: "compass", color: "ocean" }
      });
      expect(screen.queryByRole("dialog", { name: "修改 Bot" })).toBeNull();
      expect(within(ownRow).getByRole("button", { name: "对话操作：更新后的助手" })).toBeTruthy();
    });

    // 4. 右键仍可永久删除自己的 Bot，并从群聊移除
    fireEvent.contextMenu(ownRow, { clientX: 120, clientY: 180 });
    const deleteMenu = await screen.findByRole("menu", { name: "上下文菜单" });
    fireEvent.click(within(deleteMenu).getByText("删除 Bot"));

    const dialogText = document.body.textContent ?? "";
    expect(dialogText).toContain("永久");
    expect(dialogText).toContain("群聊");

    const confirmBtn = await screen.findByTestId("sidebar-delete-bot-confirm-btn");
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("bot.delete", { botId: ownBot.id });
    });
    expect(callSpy).not.toHaveBeenCalledWith("session.delete", { sessionId: "sess_dm_own_343" });
    const nextState = useHarnessStore.getState();
    expect(nextState.bots.some((b) => b.id === ownBot.id)).toBe(false);
    expect(nextState.sessions.some((s) => s.id === "sess_dm_own_343")).toBe(false);
    const grpAfter = nextState.sessions.find((s) => s.id === "sess_grp_343");
    expect(grpAfter?.participants?.some((p) => p.type === "bot" && p.id === ownBot.id)).toBe(false);
  });

  it("keeps selected bot and saved feedback in CustomizeModal after saving avatar while viewing another bot DM (#340)", async () => {
    const nowIso = "2026-12-04T10:00:00.000Z";
    const bot1: BotDetail = {
      id: "bot_340_1",
      name: "预置头像助手",
      instructions: "职责一",
      memoryContent: "记忆一",
      avatar: { kind: "preset", presetId: "spark", color: "terracotta" },
      dmSessionId: "sess_dm_340_1",
      isOwner: true,
      shareScope: "private",
      sharedUserIds: [],
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const bot2: BotDetail = {
      id: "bot_340_2",
      name: "上传头像助手",
      instructions: "职责二",
      memoryContent: "记忆二",
      avatar: { kind: "upload", avatarId: "avt_340_2", url: "/api/bot-avatars/avt_340_2" },
      dmSessionId: "sess_dm_340_2",
      isOwner: true,
      shareScope: "private",
      sharedUserIds: [],
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const sessions: SessionSummary[] = [
      {
        id: bot1.dmSessionId,
        title: bot1.name,
        kind: "bot_dm",
        botId: bot1.id,
        participants: [
          { type: "user", id: "u_self", name: "我" },
          { type: "bot", id: bot1.id, name: bot1.name, avatar: bot1.avatar }
        ],
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "",
        lastSeq: 1,
        createdAt: nowIso,
        updatedAt: nowIso
      },
      {
        id: bot2.dmSessionId,
        title: bot2.name,
        kind: "bot_dm",
        botId: bot2.id,
        participants: [
          { type: "user", id: "u_self", name: "我" },
          { type: "bot", id: bot2.id, name: bot2.name, avatar: bot2.avatar }
        ],
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "",
        lastSeq: 1,
        createdAt: nowIso,
        updatedAt: nowIso
      }
    ];

    const botStore = new Map<string, BotDetail>([
      [bot1.id, bot1],
      [bot2.id, bot2]
    ]);
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "bot.list") {
        return Array.from(botStore.values());
      }
      if (method === "bot.get") {
        return botStore.get(String(params?.botId))!;
      }
      if (method === "bot.update") {
        const id = String(params?.botId);
        const cur = botStore.get(id)!;
        const avatarRaw = params?.avatar as
          | BotDetail["avatar"]
          | { kind: "upload"; avatarId: string }
          | undefined;
        const nextAvatar: BotDetail["avatar"] = avatarRaw
          ? avatarRaw.kind === "upload"
            ? { kind: "upload", avatarId: avatarRaw.avatarId, url: `/api/bot-avatars/${avatarRaw.avatarId}` }
            : avatarRaw
          : cur.avatar;
        const updated: BotDetail = {
          ...cur,
          name: typeof params?.name === "string" && params.name.trim() ? params.name.trim() : cur.name,
          avatar: nextAvatar,
          updatedAt: "2026-12-04T10:05:00.000Z"
        };
        botStore.set(id, updated);
        return updated;
      }
      if (method === "bot.delete") {
        const id = String(params?.botId);
        botStore.delete(id);
        return { deleted: true };
      }
      return { ok: true };
    });

    const origCcClient = useHarnessStore.getState().controlCenterClient;
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      customizeModalOpen: true,
      customizeTargetBotId: null,
      activeSessionId: bot2.dmSessionId,
      sessions,
      bots: [bot1, bot2],
      selectSession: vi.fn(async () => {}),
      createNewSession: vi.fn(async () => {}),
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"],
      controlCenterClient: {
        ...origCcClient,
        getBaseUrl: () => "http://127.0.0.1:17721",
        listOrgMembers: vi.fn(async () => []),
        fetchBotAvatarBlob: vi.fn(async () => null)
      } as unknown as ReturnType<typeof useHarnessStore.getState>["controlCenterClient"]
    });

    render(<CustomizeModal />);

    // 初始停留在当前私聊 bot2 上
    await waitFor(() => {
      expect((screen.getByTestId("customize-bot-name-input") as HTMLInputElement).value).toBe("上传头像助手");
    });

    // 切换到 bot1 编辑头像，保存后不得被 sessions 变更弹回 bot2，且「已保存」提示持续可见
    fireEvent.click(screen.getByTestId(`customize-select-bot-${bot1.id}`));
    await waitFor(() => {
      expect((screen.getByTestId("customize-bot-name-input") as HTMLInputElement).value).toBe("预置头像助手");
    });

    fireEvent.click(screen.getByTestId("customize-bot-avatar-trigger"));
    fireEvent.click(screen.getByTestId("bot-avatar-preset-feather"));
    fireEvent.click(screen.getByTestId("bot-avatar-color-sage"));
    fireEvent.click(screen.getByTestId("customize-bot-save-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("customize-bot-feedback").textContent).toBe("已保存");
    });
    expect((screen.getByTestId("customize-bot-name-input") as HTMLInputElement).value).toBe("预置头像助手");
    expect(screen.getByTestId("customize-bot-avatar-preview").getAttribute("data-bot-avatar-preset")).toBe("feather");
    expect(screen.getByTestId("customize-bot-avatar-preview").getAttribute("data-bot-avatar-color")).toBe("sage");

    // 此时删除仍作用于当前选中的 bot1，而不是 bot2
    fireEvent.click(screen.getByTestId("customize-bot-delete-btn"));
    fireEvent.click(screen.getByTestId("customize-bot-delete-confirm-btn"));
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("bot.delete", { botId: bot1.id });
    });
    expect(callSpy).not.toHaveBeenCalledWith("bot.delete", { botId: bot2.id });
  });

  it("prevents stale bot.list refreshes from resurrecting deleted bots in group creation and add-member dialogs (#342)", async () => {
    const nowIso = "2026-12-04T10:10:00.000Z";
    const deletedBot: BotDetail = {
      id: "bot_342_del",
      name: "已删除候选助手",
      instructions: "待删除",
      memoryContent: "",
      dmSessionId: "sess_dm_342_del",
      isOwner: true,
      shareScope: "private",
      sharedUserIds: [],
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const keepBot: BotDetail = {
      id: "bot_342_keep",
      name: "保留在线助手",
      instructions: "保留",
      memoryContent: "",
      dmSessionId: "sess_dm_342_keep",
      isOwner: true,
      shareScope: "private",
      sharedUserIds: [],
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const groupSession: SessionSummary = {
      id: "sess_grp_342",
      title: "排障群",
      kind: "group",
      participants: [{ type: "user", id: "usr_1", name: "张三" }],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    let resolveStaleList!: (rows: BotDetail[]) => void;
    const staleListPromise = new Promise<BotDetail[]>((resolve) => {
      resolveStaleList = resolve;
    });
    let listCallCount = 0;
    const callSpy = vi.fn(async (method: string) => {
      if (method === "bot.list") {
        listCallCount += 1;
        if (listCallCount === 1) {
          return staleListPromise;
        }
        // 即使后端或中间层意外仍返回已删记录，前端墓碑也应继续拦截
        return [deletedBot, keepBot];
      }
      if (method === "bot.delete") {
        return { deleted: true };
      }
      return { ok: true };
    });

    const origCcClient = useHarnessStore.getState().controlCenterClient;
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "usr_1",
        email: "zhangsan@example.com",
        displayName: "张三",
        role: "member",
        avatarUrl: null
      } as unknown as ReturnType<typeof useHarnessStore.getState>["currentUser"],
      bots: [deletedBot, keepBot],
      orgMembers: [],
      sessions: [
        {
          id: deletedBot.dmSessionId,
          title: deletedBot.name,
          kind: "bot_dm",
          botId: deletedBot.id,
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "",
          lastSeq: 0,
          createdAt: nowIso,
          updatedAt: nowIso
        },
        groupSession
      ],
      activeSessionId: groupSession.id,
      rightInspectorOpen: true,
      imRightPanelTab: "members",
      selectSession: vi.fn(async () => {}),
      createNewSession: vi.fn(async () => {}),
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"],
      controlCenterClient: {
        ...origCcClient,
        getBaseUrl: () => "http://127.0.0.1:17721",
        listOrgMembers: vi.fn(async () => [])
      } as unknown as ReturnType<typeof useHarnessStore.getState>["controlCenterClient"]
    });

    // 1. 先发起一次慢刷新，再删除 bot_342_del，随后慢刷新才返回旧列表
    const staleRefreshPromise = useHarnessStore.getState().refreshCloudBotsAndMembers();
    await useHarnessStore.getState().deleteCloudBot(deletedBot.id);
    await act(async () => {
      resolveStaleList([deletedBot, keepBot]);
      await staleRefreshPromise;
    });

    expect(useHarnessStore.getState().bots.map((b) => b.id)).toEqual([keepBot.id]);

    // 2. 打开「发起群聊」触发一次刷新后，已删 Bot 仍不得出现在候选中
    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    fireEvent.click(screen.getByTestId("sidebar-group-chats-section-add-btn"));
    const groupDialog = await screen.findByTestId("create-group-dialog-form");
    await waitFor(() => {
      expect(listCallCount).toBeGreaterThanOrEqual(2);
    });
    expect(within(groupDialog).queryByText("已删除候选助手")).toBeNull();
    expect(within(groupDialog).getByText("保留在线助手")).toBeTruthy();
    fireEvent.click(within(groupDialog).getByText("取消"));

    // 3. 现有群聊右侧「成员 -> 添加成员」展开时同样刷新并屏蔽已删 Bot
    cleanup();
    render(<BotGroupRightPanel platformBridge={defaultBridge} />);
    const addToggle = await screen.findByTestId("group-members-add-toggle-btn");
    fireEvent.click(addToggle);
    await waitFor(() => {
      expect(listCallCount).toBeGreaterThanOrEqual(3);
    });
    expect(screen.queryByTestId(`group-add-bot-${deletedBot.id}`)).toBeNull();
    expect(screen.getByTestId(`group-add-bot-${keepBot.id}`)).toBeTruthy();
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

  it("renders unified quiet activity line outside IM bubbles, hides generic thinking bar during live tool calls, and handles fallback parts (#353)", async () => {
    const nowIso = "2026-12-04T12:00:00.000Z";
    const dmSession: SessionSummary = {
      id: "sess_dm_353",
      title: "协议助手",
      kind: "bot_dm",
      botId: "bot_353",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const origSelectSession = useHarnessStore.getState().selectSession;
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      viewDensity: "summary",
      sessions: [dmSession],
      activeSessionId: dmSession.id,
      bots: [
        {
          id: "bot_353",
          name: "协议助手",
          dmSessionId: dmSession.id,
          createdAt: nowIso,
          updatedAt: nowIso
        }
      ],
      botRouterStates: [
        {
          botId: "bot_353",
          botName: "协议助手",
          state: "thinking",
          updatedAt: nowIso
        }
      ],
      messages: [
        {
          id: "usr_353_1",
          role: "user",
          text: "请核对协议并搜索资料",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: nowIso
        },
        {
          id: "ast_353_1",
          role: "assistant",
          text: "",
          sender: { kind: "bot", id: "bot_353", name: "协议助手" },
          toolCalls: [
            {
              toolCallId: "tc_353_1",
              toolName: "read_file",
              args: { file_path: "packages/protocol/events.ts" },
              category: "filesystem",
              status: "running"
            }
          ],
          diffs: [],
          artifacts: [],
          segments: [
            {
              id: "seg_353_0",
              kind: "activity",
              reasoning: "",
              toolCallIds: ["tc_353_1"],
              startedAt: nowIso
            }
          ],
          createdAt: nowIso,
          isStreaming: true
        }
      ],
      selectSession: vi.fn(async () => {})
    });

    try {
      render(<WorkbenchLayout platformBridge={defaultBridge} />);

      // 进行中：有具体工具动作时只保留单行过程，不重复出现「思考中…」状态栏，且过程在气泡外不生成空气泡
      const runningLabel = screen.getByTestId("agent-activity-label");
      expect(runningLabel.textContent).toBe("正在读取 protocol/events.ts");
      expect(screen.queryByTestId("bot-activity-status-bar")).toBeNull();
      expect(screen.queryByTestId("im-bot-message-bubble")).toBeNull();
      expect(screen.queryByTestId("agent-activity-step-count")).toBeNull();

      // 完成后：即使工作台曾处于 summary 密度，IM 会话仍保留这一行淡过程，且位于名称下方、气泡上方
      act(() => {
        useHarnessStore.setState({
          botRouterStates: [],
          messages: [
            useHarnessStore.getState().messages[0]!,
            {
              id: "ast_353_1",
              role: "assistant",
              text: "已经核对完成。",
              sender: { kind: "bot", id: "bot_353", name: "协议助手" },
              toolCalls: [
                {
                  toolCallId: "tc_353_1",
                  toolName: "read_file",
                  args: { file_path: "packages/protocol/events.ts" },
                  category: "filesystem",
                  result: "export const HarnessEventSchema = ...",
                  status: "complete"
                },
                {
                  toolCallId: "tc_353_2",
                  toolName: "web_search",
                  args: { query: "DeepSeek API" },
                  category: "web",
                  result: JSON.stringify({ query: "DeepSeek API", results: [] }),
                  status: "complete"
                }
              ],
              diffs: [],
              artifacts: [],
              segments: [
                {
                  id: "seg_353_0",
                  kind: "activity",
                  reasoning: "",
                  toolCallIds: ["tc_353_1", "tc_353_2"],
                  startedAt: nowIso,
                  completedAt: nowIso
                },
                {
                  id: "seg_353_1",
                  kind: "text",
                  text: "已经核对完成。"
                }
              ],
              createdAt: nowIso,
              isStreaming: false
            }
          ]
        });
      });

      const doneBar = screen.getByTestId("agent-activity-bar");
      const doneToggle = screen.getByTestId("agent-activity-toggle");
      const botBubble = screen.getByTestId("im-bot-message-bubble");
      const senderHeader = screen.getByTestId("bot-msg-sender-ast_353_1");
      expect(doneToggle.className).not.toContain("border");
      expect(doneToggle.className).not.toContain("bg-sidebar");
      expect(screen.getByTestId("agent-activity-label").textContent).toBe(
        "读取了 protocol/events.ts · 搜索了网页"
      );
      expect(within(botBubble).queryByTestId("agent-activity-bar")).toBeNull();
      expect(within(botBubble).queryByText(/read_file|web_search/)).toBeNull();
      // DOM 顺序：senderHeader -> doneBar -> botBubble
      expect(
        senderHeader.compareDocumentPosition(doneBar) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expect(
        doneBar.compareDocumentPosition(botBubble) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();

      // 回退路径（storeMsg 为空，直接通过 MessagePrimitive.Parts 渲染）：工具过程仍放在气泡外，绝不塞进气泡
      cleanup();
      useHarnessStore.setState({
        viewDensity: "normal",
        messages: [
          {
            id: "unrelated_msg_id",
            role: "user",
            text: "占位",
            toolCalls: [],
            diffs: [],
            artifacts: [],
            createdAt: nowIso
          }
        ]
      });
      const FallbackHarness: React.FC = () => {
        const runtime = useExternalStoreRuntime({
          messages: [
            {
              id: "fb_ast_353",
              role: "assistant",
              createdAt: new Date(nowIso),
              status: { type: "complete", reason: "stop" },
              content: [
                {
                  type: "tool-call",
                  toolCallId: "tc_fb_1",
                  toolName: "read_file",
                  args: { file_path: "packages/protocol/events.ts" },
                  result: "ok"
                },
                {
                  type: "text",
                  text: "回退路径回复正文"
                }
              ]
            } satisfies ThreadMessageLike
          ],
          convertMessage: (m) => m,
          onNew: async () => {}
        });
        return (
          <AssistantRuntimeProvider runtime={runtime}>
            <ContextMenuProvider>
              <ChatThread platformBridge={defaultBridge} />
            </ContextMenuProvider>
          </AssistantRuntimeProvider>
        );
      };
      render(<FallbackHarness />);

      const fbBar = screen.getByTestId("agent-activity-bar");
      const fbBubble = screen.getByTestId("im-bot-message-bubble");
      expect(fbBar.textContent).toContain("读取了 protocol/events.ts");
      expect(within(fbBubble).queryByTestId("agent-activity-bar")).toBeNull();
      expect(fbBubble.querySelector("[data-tool-call-id]")).toBeNull();
      expect(fbBubble.textContent).toContain("回退路径回复正文");
    } finally {
      useHarnessStore.setState({
        selectSession: origSelectSession,
        viewDensity: "normal",
        botRouterStates: [],
        messages: []
      });
    }
  });

  it("isolates per-session composer drafts and quote reply targets across sessions (#356)", async () => {
    const origSelectSession = useHarnessStore.getState().selectSession;
    const origSendMessage = useHarnessStore.getState().sendMessage;
    const origClient = useHarnessStore.getState().client;
    const botSession: SessionSummary = {
      id: "sess_356_bot",
      kind: "bot_dm",
      botId: "bot_356",
      title: "研发助手",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T08:00:00.000Z",
      lastMessagePreview: ""
    };
    const groupSession: SessionSummary = {
      id: "sess_356_group",
      kind: "group",
      title: "联调群",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      ownerUserId: "usr_me",
      createdAt: "2026-12-05T08:05:00.000Z",
      updatedAt: "2026-12-05T08:05:00.000Z",
      lastMessagePreview: ""
    };
    const directSession: SessionSummary = {
      id: "sess_356_direct",
      kind: "direct",
      title: "工作台会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:10:00.000Z",
      updatedAt: "2026-12-05T08:10:00.000Z",
      lastMessagePreview: ""
    };

    const sendMock = vi.fn(async (content: string) => {
      if (content === "trigger-fail") {
        throw new Error("发送失败");
      }
      // sendMessage 成功逻辑中清理草稿的行为由真实 store 实现或等效逻辑验证；这里测试真实 store 切换到空 mock send
    });

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        sessions: [botSession, groupSession, directSession],
        activeSessionId: botSession.id,
        messages: [],
        composerText: "",
        composerReplyTarget: null,
        composerDraftEpoch: 0,
        sessionDrafts: {},
        settings: baseSettings,
        selectSession: async (sessionId: string) => {
          const prev = useHarnessStore.getState();
          const drafts = { ...prev.sessionDrafts };
          if (prev.activeSessionId) {
            drafts[prev.activeSessionId] = {
              inlineComments: [...prev.inlineComments],
              pendingAttachments: [...prev.pendingAttachments],
              composerText: prev.composerText,
              replyTarget: prev.composerReplyTarget
            };
          }
          const nextDraft = drafts[sessionId];
          useHarnessStore.setState({
            sessionDrafts: drafts,
            activeSessionId: sessionId,
            messages: [],
            composerText: nextDraft?.composerText ?? "",
            composerReplyTarget: nextDraft?.replyTarget ?? null,
            composerDraftEpoch: prev.composerDraftEpoch + 1,
            inlineComments: [...(nextDraft?.inlineComments ?? [])],
            pendingAttachments: [...(nextDraft?.pendingAttachments ?? [])]
          });
        }
      });

      const Harness: React.FC = () => {
        const runtime = useHarnessRuntime();
        return (
          <AssistantRuntimeProvider runtime={runtime}>
            <ComposerDock platformBridge={defaultBridge} />
          </AssistantRuntimeProvider>
        );
      };
      render(<Harness />);

      const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      expect(input.value).toBe("");

      // 1) 在 Bot 私聊输入草稿并设置引用目标
      fireEvent.change(input, { target: { value: "给 Bot 的未发草稿" } });
      act(() => {
        useHarnessStore.getState().setComposerReplyTarget({
          messageId: "m_bot_1",
          senderName: "研发助手",
          snippet: "请确认方案"
        });
      });
      await waitFor(() => {
        expect(input.value).toBe("给 Bot 的未发草稿");
        expect(screen.getByTestId("composer-reply-bar")).toBeTruthy();
      });

      // 2) 切换到群聊：旧草稿与引用条绝不能串入
      await act(async () => {
        await useHarnessStore.getState().selectSession(groupSession.id);
      });
      await waitFor(() => {
        expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
        expect(screen.queryByTestId("composer-reply-bar")).toBeNull();
      });

      // 3) 在群聊输入独立草稿，切到普通工作台对话，再切回两个会话分别恢复各自草稿
      fireEvent.change(screen.getByTestId("composer-input"), {
        target: { value: "发往联调群的草稿" }
      });
      await waitFor(() => {
        expect(useHarnessStore.getState().composerText).toBe("发往联调群的草稿");
      });

      await act(async () => {
        await useHarnessStore.getState().selectSession(directSession.id);
      });
      await waitFor(() => {
        expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
      });

      await act(async () => {
        await useHarnessStore.getState().selectSession(botSession.id);
      });
      await waitFor(() => {
        expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe(
          "给 Bot 的未发草稿"
        );
        expect(screen.getByTestId("composer-reply-bar").textContent).toContain("请确认方案");
      });

      await act(async () => {
        await useHarnessStore.getState().selectSession(groupSession.id);
      });
      await waitFor(() => {
        expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe(
          "发往联调群的草稿"
        );
        expect(screen.queryByTestId("composer-reply-bar")).toBeNull();
      });

      // 4) 使用真实 sendMessage 验证：发送失败保留草稿，发送成功清空当前会话草稿且不影响群聊草稿
      const fakeClient = {
        call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          if (method === "session.send") {
            await sendMock(String(params?.content ?? ""));
            return { runId: "run_356", messageId: "u_356_ok" };
          }
          return null;
        })
      };
      await act(async () => {
        await useHarnessStore.getState().selectSession(botSession.id);
      });
      useHarnessStore.setState({
        client: fakeClient as never,
        sendMessage: origSendMessage
      });
      let failedOk = true;
      await act(async () => {
        failedOk = await useHarnessStore.getState().sendMessage("trigger-fail");
      });
      expect(failedOk).toBe(false);
      expect(useHarnessStore.getState().composerText).toBe("给 Bot 的未发草稿");
      expect(useHarnessStore.getState().composerReplyTarget?.messageId).toBe("m_bot_1");

      let sentOk = false;
      await act(async () => {
        sentOk = await useHarnessStore.getState().sendMessage("  给 Bot 的未发草稿  ", {
          replyToMessageId: "m_bot_1",
          replyMode: "quote"
        });
      });
      expect(sentOk).toBe(true);
      expect(useHarnessStore.getState().composerText).toBe("");
      expect(useHarnessStore.getState().composerReplyTarget).toBeNull();
      expect(useHarnessStore.getState().sessionDrafts[groupSession.id]?.composerText).toBe(
        "发往联调群的草稿"
      );

      // 5) 真实 selectSession 在 session.get 加载中时用户立即输入，加载完成绝不可覆写清空刚刚输入的草稿
      let resolveDelayedGet!: (val: unknown) => void;
      const delayedGetPromise = new Promise((resolve) => {
        resolveDelayedGet = resolve;
      });
      const asyncSelectClient = {
        call: vi.fn((method: string) => {
          if (method === "session.get") return delayedGetPromise;
          return Promise.resolve(null);
        })
      };
      useHarnessStore.setState({
        client: asyncSelectClient as never,
        selectSession: origSelectSession
      });
      const pendingSelect = useHarnessStore.getState().selectSession(directSession.id, false);
      fireEvent.change(screen.getByTestId("composer-input"), {
        target: { value: "切会话加载途中刚打的字" }
      });
      await waitFor(() => {
        expect(useHarnessStore.getState().composerText).toBe("切会话加载途中刚打的字");
      });
      resolveDelayedGet({
        session: directSession,
        events: [],
        todos: [],
        diffs: [],
        artifacts: []
      });
      await act(async () => {
        await pendingSelect;
      });
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe(
        "切会话加载途中刚打的字"
      );
      expect(useHarnessStore.getState().composerText).toBe("切会话加载途中刚打的字");
    } finally {
      useHarnessStore.setState({
        selectSession: origSelectSession,
        sendMessage: origSendMessage,
        client: origClient,
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        sessions: [],
        activeSessionId: null,
        composerDraftSessionId: null,
        messages: [],
        composerText: "",
        composerReplyTarget: null,
        composerDraftEpoch: 0,
        sessionDrafts: {}
      });
    }
  });

  it("keeps empty thread drawer quiet without placeholder text (#357)", () => {
    const botSession: SessionSummary = {
      id: "sess_357_bot",
      kind: "bot_dm",
      botId: "bot_357",
      title: "测试助手",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T08:00:00.000Z",
      lastMessagePreview: "根消息"
    };

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        sessions: [botSession],
        activeSessionId: botSession.id,
        activeThreadRootId: "msg_root_357",
        activeThreadRootEvent: {
          seq: 1,
          runId: "run_357",
          timestamp: "2026-12-05T08:01:00.000Z",
          sessionId: botSession.id,
          event: {
            type: "message.user",
            messageId: "msg_root_357",
            content: "排查今天构造出来的单测耗时",
            attachments: [],
            threadRootId: "msg_root_357"
          }
        },
        activeThreadEvents: [],
        activeThreadTickets: [],
        activeThreadLoading: false
      });

      render(<ThreadPanel />);
      const panel = screen.getByTestId("im-thread-panel");
      expect(within(panel).getByTestId("im-thread-root-message").textContent).toContain(
        "排查今天构造出来的单测耗时"
      );
      expect(within(panel).queryByText("暂无话题回复")).toBeNull();
      expect(within(panel).getByTestId("im-thread-reply-input")).toBeTruthy();
    } finally {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        sessions: [],
        activeSessionId: null,
        activeThreadRootId: null,
        activeThreadRootEvent: null,
        activeThreadEvents: [],
        activeThreadTickets: [],
        activeThreadLoading: false
      });
    }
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

  it("renders per-message timestamps, day dividers (#359) and preserves IM tool visibility under any viewDensity (#364)", () => {
    const botSession: SessionSummary = {
      id: "sess_359_bot",
      kind: "bot_dm",
      botId: "bot_359",
      title: "值班助手",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-04T02:00:00.000Z",
      updatedAt: "2026-12-05T03:00:00.000Z",
      lastMessagePreview: ""
    };
    const directSession: SessionSummary = {
      id: "sess_359_direct",
      kind: "direct",
      title: "工作台会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-04T02:00:00.000Z",
      updatedAt: "2026-12-05T03:00:00.000Z",
      lastMessagePreview: ""
    };

    const yestIso = new Date(Date.now() - 86_400_000).toISOString();
    const today1Iso = new Date().toISOString();
    const today2Iso = new Date(Date.now() + 1_000).toISOString();

    const imMessages = [
      {
        id: "m_yest_u",
        role: "user" as const,
        text: "昨天的构建怎样？",
        createdAt: yestIso,
        toolCalls: [],
        artifacts: [],
        diffs: []
      },
      {
        id: "m_today_u",
        role: "user" as const,
        text: "今天再跑一遍单测",
        createdAt: today1Iso,
        toolCalls: [],
        artifacts: [],
        diffs: []
      },
      {
        id: "m_today_a",
        role: "assistant" as const,
        text: "已读取配置并执行验证。",
        createdAt: today2Iso,
        sender: { kind: "bot" as const, id: "bot_359", name: "值班助手" },
        toolCalls: [
          {
            toolCallId: "tc_364_1",
            toolName: "read_file",
            category: "file",
            args: { path: "package.json" },
            status: "complete" as const,
            result: "ok",
            isError: false
          }
        ],
        timelineSegments: [
          { kind: "tool_call" as const, id: "seg_tc_364", toolCallId: "tc_364_1" },
          { kind: "text" as const, id: "seg_txt_364", text: "已读取配置并执行验证。" }
        ],
        artifacts: [],
        diffs: []
      }
    ];

    const Harness: React.FC = () => {
      const msgs = useHarnessStore((s) => s.messages);
      const auiMessages = React.useMemo<ThreadMessageLike[]>(
        () =>
          msgs.map((m) => ({
            id: m.id,
            role: m.role,
            createdAt: new Date(m.createdAt),
            content: [{ type: "text", text: m.text }]
          })),
        [msgs]
      );
      const runtime = useExternalStoreRuntime({
        isRunning: false,
        messages: auiMessages,
        convertMessage: (m) => m,
        onNew: async () => {}
      });
      return (
        <AssistantRuntimeProvider runtime={runtime}>
          <ContextMenuProvider>
            <ChatThread platformBridge={defaultBridge} />
          </ContextMenuProvider>
        </AssistantRuntimeProvider>
      );
    };

    try {
      // 设置工作台 viewDensity 为 summary，验证 #364 下 IM 工具过程绝不被隐藏
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        viewDensity: "summary",
        sessions: [botSession, directSession],
        activeSessionId: botSession.id,
        bots: [
          {
            id: "bot_359",
            name: "值班助手",
            instructions: "",
            dmSessionId: botSession.id,
            isOwner: true,
            status: "idle"
          } as never
        ],
        messages: imMessages
      });

      render(<Harness />);

      // #359: 昨天/今天仅各出现一次日期分隔，且每条消息都有时间展示
      const dividers = screen.getAllByTestId("im-timeline-day-divider");
      expect(dividers).toHaveLength(2);
      expect(dividers[0]!.textContent).toBe("昨天");
      expect(dividers[1]!.textContent).toBe("今天");
      expect(screen.getByTestId("im-msg-time-m_yest_u").textContent).toBeTruthy();
      expect(screen.getByTestId("im-msg-time-m_today_u").textContent).toBeTruthy();
      expect(screen.getByTestId("im-msg-time-m_today_a").textContent).toBeTruthy();

      // #364: 即使全局 viewDensity === "summary"，Bot 回复中的过程条及展开后的 ToolCallCapsule 仍正常渲染
      expect(screen.getByTestId("agent-activity-bar")).toBeTruthy();
      fireEvent.click(screen.getByTestId("agent-activity-toggle"));
      const capsule = document.querySelector('[data-tool-call-id="tc_364_1"]') as HTMLElement;
      expect(capsule).toBeTruthy();

      // #364: 切换为 verbose 时，IM ToolCallCapsule 保持默认收起（aria-expanded="false"），不被强制展开
      act(() => {
        useHarnessStore.setState({ viewDensity: "verbose" });
      });
      const toggleBtn = capsule.querySelector("button") as HTMLButtonElement;
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

      // #359 & #364 对比工作台普通会话：切换到 directSession 且 viewDensity 为 summary 时，不出现 IM 时间分隔且工具胶囊被隐藏
      act(() => {
        useHarnessStore.setState({
          activeSessionId: directSession.id,
          viewDensity: "summary"
        });
      });
      expect(screen.queryAllByTestId("im-timeline-day-divider")).toHaveLength(0);
      expect(screen.queryByTestId("im-msg-time-m_yest_u")).toBeNull();
      expect(document.querySelector('[data-tool-call-id="tc_364_1"]')).toBeNull();
    } finally {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        viewDensity: "normal",
        sessions: [],
        activeSessionId: null,
        bots: [],
        messages: []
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
      controlCenterClient: {
        ...origCcClient,
        listOrgMembersPaginated: listOrgMembersPaginatedSpy
      } as unknown as ReturnType<typeof useHarnessStore.getState>["controlCenterClient"],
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

  it("unifies chat artifact/file/attachment cards across workbench/bot/group/user_dm, previews in right pane without modal, and forwards cross-session (#362)", async () => {
    const samplePngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
    const origState = useHarnessStore.getState();
    const origClient = origState.client;
    const origCcClient = origState.controlCenterClient;
    const origOpenShareModal = origState.openShareModal;
    const origSelectSession = origState.selectSession;
    const origRefreshSessions = origState.refreshSessions;

    const botUi: SessionSummary = {
      id: "sess_bot_ui_362",
      title: "研发 Bot",
      kind: "bot_dm",
      botId: "bot_362",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 6,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T10:00:00.000Z"
    };
    const groupSess: SessionSummary = {
      id: "sess_group_362",
      title: "方案评审群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_self_362", name: "丁先生" },
        { type: "bot", id: "bot_362", name: "研发 Bot" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 3,
      createdAt: "2026-12-05T08:30:00.000Z",
      updatedAt: "2026-12-05T09:50:00.000Z"
    };
    const userDmSess: SessionSummary = {
      id: "sess_udm_362",
      title: "余记者",
      kind: "user_dm",
      participants: [
        { type: "user", id: "usr_self_362", name: "丁先生" },
        { type: "user", id: "usr_yu_362", name: "余记者" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: "2026-12-05T09:00:00.000Z",
      updatedAt: "2026-12-05T09:40:00.000Z"
    };
    const directSess: SessionSummary = {
      id: "sess_direct_362",
      title: "架构分析工作台",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 4,
      createdAt: "2026-12-05T07:00:00.000Z",
      updatedAt: "2026-12-05T09:30:00.000Z"
    };
    const newCreatedSess: SessionSummary = {
      id: "sess_new_fwd_362",
      title: "design-brief.md",
      kind: "direct",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 1,
      createdAt: "2026-12-05T10:10:00.000Z",
      updatedAt: "2026-12-05T10:10:00.000Z"
    };

    const userAtt = {
      id: "att_user_img_362",
      kind: "image" as const,
      name: "wireframe.png",
      path: "/chat-attachments/att_user_img_362-wireframe.png",
      mimeType: "image/png",
      sizeBytes: 2048
    };
    const botAtt = {
      id: "att_bot_doc_362",
      kind: "file" as const,
      name: "bot-summary.md",
      path: "/work/bot-summary.md",
      mimeType: "text/markdown",
      sizeBytes: 1536
    };
    const artifact1 = {
      artifactId: "art_362_1",
      title: "架构设计",
      kind: "markdown" as const,
      content: "# 架构设计 v1\n正文内容",
      version: 1,
      createdAt: "2026-12-05T10:00:00.000Z",
      filePath: "/work/arch.md"
    };
    const artifact2 = {
      artifactId: "art_362_2",
      title: "接口清单",
      kind: "markdown" as const,
      content: "# 接口清单",
      version: 1,
      createdAt: "2026-12-05T10:00:01.000Z",
      filePath: "/work/apis.md"
    };
    const artifact3 = {
      artifactId: "art_362_3",
      title: "风险评估",
      kind: "markdown" as const,
      content: "# 风险评估",
      version: 1,
      createdAt: "2026-12-05T10:00:02.000Z",
      filePath: "/work/risks.md"
    };
    const directFileAtt = {
      id: "att_direct_md_362",
      kind: "file" as const,
      name: "direct-spec.md",
      path: "/docs/direct-spec.md",
      mimeType: "text/markdown",
      sizeBytes: 1024
    };

    const botProducedFiles = [
      {
        fileId: "file_362_report",
        path: "/work/report.md",
        name: "report.md",
        category: "file" as const,
        mimeType: "text/markdown",
        sizeBytes: 1200,
        createdAt: "2026-12-05T10:00:01.000Z"
      },
      {
        fileId: "file_362_bot_att",
        path: botAtt.path,
        name: botAtt.name,
        category: "file" as const,
        mimeType: "text/markdown",
        sizeBytes: 1536,
        createdAt: "2026-12-05T10:00:02.000Z"
      },
      {
        fileId: "file_362_user_att",
        path: userAtt.path,
        name: userAtt.name,
        category: "file" as const,
        mimeType: "image/png",
        sizeBytes: 2048,
        createdAt: "2026-12-05T09:59:00.000Z"
      }
    ];

    const sentRecords: Array<{ sessionId: string; attachments: unknown[] }> = [];
    const openShareModalSpy = vi.fn();

    const makeBotMessages = () => [
      {
        id: "msg_user_362",
        role: "user" as const,
        text: "请帮我基于线框图输出 3 份文档",
        attachments: [userAtt],
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-05T09:59:00.000Z",
        isStreaming: false
      },
      {
        id: "msg_bot_362",
        role: "assistant" as const,
        text: "已输出全部文档和报告：",
        attachments: [botAtt],
        producedFiles: [botProducedFiles[0]!],
        artifacts: [artifact1, artifact2, artifact3],
        toolCalls: [
          {
            toolCallId: "tc_362",
            toolName: "write_file",
            category: "file" as const,
            args: { path: "/work/report.md" },
            status: "complete" as const,
            result: "ok",
            startedAt: "2026-12-05T10:00:00.000Z"
          }
        ],
        diffs: [
          {
            diffId: "diff_hidden_in_im",
            filePath: "/work/report.md",
            patch: "@@ -0,0 +1,1 @@\n+ hello",
            additions: 1,
            deletions: 0,
            timestamp: "2026-12-05T10:00:01.000Z"
          }
        ],
        createdAt: "2026-12-05T10:00:03.000Z",
        isStreaming: false
      }
    ];

    const makeDirectMessages = () => [
      {
        id: "msg_direct_user_362",
        role: "user" as const,
        text: "核对文档",
        attachments: [directFileAtt],
        toolCalls: [],
        diffs: [],
        artifacts: [],
        createdAt: "2026-12-05T09:29:00.000Z",
        isStreaming: false
      },
      {
        id: "msg_direct_ast_362",
        role: "assistant" as const,
        text: "完成输出",
        artifacts: [artifact1, artifact2, artifact3],
        toolCalls: [
          {
            toolCallId: "tc_direct_write_362",
            toolName: "write_file",
            category: "file" as const,
            args: { file_path: "/work/written-by-tool.md", delivery_role: "final" },
            status: "complete" as const,
            result: "wrote /work/written-by-tool.md",
            startedAt: "2026-12-05T09:29:30.000Z"
          }
        ],
        diffs: [],
        createdAt: "2026-12-05T09:30:00.000Z",
        isStreaming: false
      }
    ];

    let targetDirectMessages: ReturnType<typeof makeDirectMessages> = [];

    const clientMock = {
      call: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
        if (method === "session.list") {
          return [botUi, groupSess, userDmSess, directSess];
        }
        if (method === "workspace.previewFile") {
          const p = String(params.path ?? "");
          if (p.endsWith(".png")) {
            return {
              path: p,
              name: "wireframe.png",
              kind: "image",
              mimeType: "image/png",
              sizeBytes: 2048,
              contentBase64: samplePngBase64
            };
          }
          return {
            path: p,
            name: p.split("/").pop() || "doc.md",
            kind: "text",
            mimeType: "text/markdown",
            sizeBytes: 1200,
            textContent: `# 预览文件 ${p}\n详细正文`
          };
        }
        if (method === "workspace.readFile") {
          return {
            path: String(params.path ?? ""),
            content: Buffer.from("# forwarded content", "utf8").toString("base64"),
            contentBase64: Buffer.from("# forwarded content", "utf8").toString("base64"),
            mimeType: "text/markdown",
            encoding: "base64"
          };
        }
        if (method === "session.create") {
          if (params.kind === "user_dm") {
            return userDmSess;
          }
          if (params.kind === "bot_dm") {
            return botUi;
          }
          return newCreatedSess;
        }
        if (method === "session.send") {
          const sid = String(params.sessionId ?? "");
          const atts = (params.attachments as Array<Record<string, unknown>>) ?? [];
          sentRecords.push({ sessionId: sid, attachments: atts });
          if (sid === newCreatedSess.id && atts.length > 0) {
            targetDirectMessages = [
              {
                id: "msg_forwarded_new_362",
                role: "user",
                text: "",
                attachments: atts as never,
                toolCalls: [],
                diffs: [],
                artifacts: [],
                createdAt: "2026-12-05T10:10:01.000Z",
                isStreaming: false
              }
            ];
          }
          return { accepted: true };
        }
        return {};
      }),
      readWorkspaceFileBinary: vi.fn(async (input: { path: string }) => ({
        path: input.path,
        name: input.path.split("/").pop() || "file.md",
        contentBase64:
          input.path.endsWith(".png")
            ? samplePngBase64
            : Buffer.from("# binary file", "utf8").toString("base64"),
        mimeType: input.path.endsWith(".png") ? "image/png" : "text/markdown",
        sizeBytes: 1200
      })),
      uploadFile: vi.fn(async (input: { name: string; mimeType?: string }) => ({
        id: `att_fwd_${Date.now()}_${Math.random()}`,
        kind: input.mimeType?.startsWith("image/") ? ("image" as const) : ("file" as const),
        name: input.name,
        path: `/chat-attachments/fwd-${input.name}`,
        mimeType: input.mimeType ?? "text/markdown",
        sizeBytes: 512
      }))
    };

    const listOrgMembersPaginatedSpy = vi.fn(async () => ({
      items: [{ userId: "usr_yu_362", displayName: "余记者" }],
      total: 1
    }));

    const selectSessionMock = vi.fn(async (sessionId: string) => {
      if (sessionId === botUi.id) {
        useHarnessStore.setState({
          activeSessionId: botUi.id,
          messages: makeBotMessages(),
          artifacts: [artifact1, artifact2, artifact3],
          sessionLibraryFiles: botProducedFiles,
          sessionLibrarySessionId: botUi.id,
          imLibraryPreviewFile: null,
          imLibraryPreviewArtifactId: null,
          activeArtifactId: null,
          activeArtifactFile: null
        });
      } else if (sessionId === directSess.id) {
        useHarnessStore.setState({
          activeSessionId: directSess.id,
          messages: makeDirectMessages(),
          artifacts: [artifact1, artifact2, artifact3],
          activeArtifactId: null,
          activeArtifactFile: null
        });
      } else if (sessionId === newCreatedSess.id) {
        useHarnessStore.setState({
          activeSessionId: newCreatedSess.id,
          messages: targetDirectMessages,
          artifacts: [],
          activeArtifactId: null,
          activeArtifactFile: null
        });
      } else {
        useHarnessStore.setState({
          activeSessionId: sessionId,
          messages: makeBotMessages(),
          artifacts: [artifact1, artifact2, artifact3],
          sessionLibraryFiles: botProducedFiles,
          sessionLibrarySessionId: sessionId,
          imLibraryPreviewFile: null,
          imLibraryPreviewArtifactId: null
        });
      }
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      currentUser: {
        id: "usr_self_362",
        email: "ding@test.local",
        displayName: "丁先生",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      client: clientMock as unknown as typeof origClient,
      controlCenterClient: {
        ...origCcClient,
        listOrgMembersPaginated: listOrgMembersPaginatedSpy
      } as unknown as typeof origCcClient,
      sessions: [botUi, groupSess, userDmSess, directSess],
      activeSessionId: botUi.id,
      rightInspectorOpen: false,
      imRightPanelTab: "details",
      messages: makeBotMessages(),
      artifacts: [artifact1, artifact2, artifact3],
      sessionLibraryFiles: botProducedFiles,
      sessionLibrarySessionId: botUi.id,
      imLibraryPreviewFile: null,
      imLibraryPreviewArtifactId: null,
      activeArtifactId: null,
      activeArtifactFile: null,
      bots: [
        {
          id: "bot_362",
          name: "研发 Bot",
          dmSessionId: botUi.id,
          isOwner: true,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z"
        }
      ],
      orgMembers: [
        { userId: "usr_self_362", displayName: "丁先生" },
        { userId: "usr_yu_362", displayName: "余记者" }
      ],
      settings: baseSettings,
      openShareModal: openShareModalSpy,
      selectSession: selectSessionMock,
      refreshSessions: vi.fn(async () => {})
    });

    try {
      render(<WorkbenchLayout platformBridge={defaultBridge} />);

      // 1. bot_dm 会话：用户附件、Bot 附件、全部 3 个 emit_artifact（无截断、无 (vN)）与产出文件均渲染为统一卡片；工具行保留极简浅灰且 Diff 不出现
      await waitFor(() => {
        expect(screen.getAllByTestId("chat-artifact-card").length).toBeGreaterThanOrEqual(6);
      });
      const titles = screen.getAllByTestId("chat-artifact-card-title").map((el) => el.textContent);
      expect(titles).toContain("wireframe.png");
      expect(titles).toContain("bot-summary.md");
      expect(titles).toContain("report.md");
      expect(titles).toContain("架构设计");
      expect(titles).toContain("接口清单");
      expect(titles).toContain("风险评估");
      expect(titles.some((t) => /\(v\d+\)/.test(t ?? ""))).toBe(false);
      await waitFor(() => {
        expect(screen.getByTestId("chat-image-thumbnail")).toBeTruthy();
      });
      expect(screen.queryByTestId("right-inspector")).toBeNull();
      expect(document.querySelector('[data-pill-kind="diff"]')).toBeNull();
      expect(screen.getByTestId("agent-activity-bar")).toBeTruthy();

      // 2. 右侧栏折叠时点击卡片 -> 自动展开 BotGroupRightPanel 资料库预览，绝不弹 FilePreviewModal
      const archBtn = screen.getByRole("button", { name: "预览 架构设计" });
      fireEvent.click(archBtn);
      await waitFor(() => {
        expect(useHarnessStore.getState().rightInspectorOpen).toBe(true);
        expect(screen.getByTestId("im-right-panel")).toBeTruthy();
        expect(screen.getByTestId("im-library-artifact-preview")).toBeTruthy();
      });
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      // 3. 从 IM 预览顶部转发至群聊 & 从资料库列表转发至通讯录成员（保持当前会话并提示 Toast，不触发 OrgShareModal）
      fireEvent.click(screen.getByTestId("im-library-preview-forward-btn"));
      const pop1 = await screen.findByTestId("forward-artifact-popover");
      fireEvent.click(within(pop1).getByTestId(`forward-target-group-${groupSess.id}`));
      await waitFor(() => {
        expect(sentRecords.some((r) => r.sessionId === groupSess.id)).toBe(true);
        expect(useHarnessStore.getState().toastMessage?.text).toBe("已转发至 方案评审群");
      });
      expect(useHarnessStore.getState().activeSessionId).toBe(botUi.id);

      // 切回资料库列表并点击单个资料的转发图标 -> 转发给余记者 (user_dm)
      fireEvent.click(screen.getByTestId("im-library-preview-back-btn"));
      const libFwdBtns = await screen.findAllByTestId("im-library-item-forward-btn");
      fireEvent.click(libFwdBtns[0]!);
      const pop2 = await screen.findByTestId("forward-artifact-popover");
      await waitFor(() => {
        expect(within(pop2).getByTestId("forward-target-user-usr_yu_362")).toBeTruthy();
      });
      fireEvent.click(within(pop2).getByTestId("forward-target-user-usr_yu_362"));
      await waitFor(() => {
        expect(sentRecords.some((r) => r.sessionId === userDmSess.id)).toBe(true);
        expect(useHarnessStore.getState().toastMessage?.text).toBe("已转发至 余记者");
      });

      // 4. 切换到 group 与 user_dm 会话并点击卡片 -> 同样右侧预览且不弹 Modal
      await act(async () => {
        useHarnessStore.setState({ rightInspectorOpen: false });
        await useHarnessStore.getState().selectSession(groupSess.id, false);
      });
      fireEvent.click(screen.getAllByRole("button", { name: "预览 接口清单" })[0]!);
      await waitFor(() => {
        expect(useHarnessStore.getState().rightInspectorOpen).toBe(true);
        expect(screen.getByTestId("im-library-artifact-preview")).toBeTruthy();
      });
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      await act(async () => {
        useHarnessStore.setState({ rightInspectorOpen: false });
        await useHarnessStore.getState().selectSession(userDmSess.id, false);
      });
      fireEvent.click(screen.getAllByRole("button", { name: "预览图片 wireframe.png" })[0]!);
      await waitFor(() => {
        expect(useHarnessStore.getState().rightInspectorOpen).toBe(true);
        expect(screen.getByTestId("im-library-file-preview")).toBeTruthy();
      });
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      // 5. 切换到工作台 direct 会话：write_file 写出文件与用户附件及 3 个 emit_artifact 均渲染为卡片；点击卡片在右侧 ArtifactsPane 预览且不弹 Modal
      await act(async () => {
        useHarnessStore.setState({ rightInspectorOpen: false });
        await useHarnessStore.getState().selectSession(directSess.id, false);
      });
      const directTitles = screen.getAllByTestId("chat-artifact-card-title").map((el) => el.textContent);
      expect(directTitles).toContain("direct-spec.md");
      expect(directTitles).toContain("written-by-tool.md");
      expect(directTitles).toContain("架构设计");
      expect(directTitles).toContain("接口清单");
      expect(directTitles).toContain("风险评估");

      fireEvent.click(screen.getByRole("button", { name: "预览 架构设计" }));
      await waitFor(() => {
        expect(screen.getByTestId("artifacts-preview-body")).toBeTruthy();
      });
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      // 也支持在工作台打开普通附件卡片到右侧 ArtifactsPane，再转发到已有对话与「新对话」
      fireEvent.click(screen.getByRole("button", { name: "预览附件 direct-spec.md" }));
      await waitFor(() => {
        expect(screen.getByTestId("artifacts-file-pane")).toBeTruthy();
      });
      expect(screen.queryByTestId("file-preview-modal")).toBeNull();

      // 从 ArtifactsPane 顶部先转发至已有对话（保留当前会话并弹出克制 Toast），再转发至「新对话」（自动切入新建对话）
      fireEvent.click(screen.getByTestId("artifact-forward-btn"));
      const popExisting = await screen.findByTestId("forward-artifact-popover");
      fireEvent.click(within(popExisting).getByTestId(`forward-target-session-${directSess.id}`));
      await waitFor(() => {
        expect(sentRecords.some((r) => r.sessionId === directSess.id)).toBe(true);
        expect(useHarnessStore.getState().toastMessage?.text).toBe("已转发至 架构分析工作台");
      });
      expect(useHarnessStore.getState().activeSessionId).toBe(directSess.id);

      fireEvent.click(screen.getByTestId("artifact-forward-btn"));
      const pop3 = await screen.findByTestId("forward-artifact-popover");
      fireEvent.click(within(pop3).getByTestId("forward-target-new-chat"));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(newCreatedSess.id);
        expect(screen.getByTestId("chat-artifact-card-title").textContent).toBe("direct-spec.md");
      });

      // 从对话卡片的转发图标直接转发至 Bot
      fireEvent.click(screen.getAllByTestId("artifact-card-forward-btn")[0]!);
      const pop4 = await screen.findByTestId("forward-artifact-popover");
      fireEvent.click(within(pop4).getByTestId("forward-target-bot-bot_362"));
      await waitFor(() => {
        expect(sentRecords.some((r) => r.sessionId === botUi.id)).toBe(true);
        expect(useHarnessStore.getState().toastMessage?.text).toBe("已转发至 研发 Bot");
      });

      expect(openShareModalSpy).not.toHaveBeenCalled();
    } finally {
      useHarnessStore.setState({
        client: origClient,
        controlCenterClient: origCcClient,
        openShareModal: origOpenShareModal,
        selectSession: origSelectSession,
        refreshSessions: origRefreshSessions,
        messages: [],
        activeArtifactId: null,
        activeArtifactFile: null,
        imLibraryPreviewFile: null,
        imLibraryPreviewArtifactId: null,
        artifacts: [],
        sessionLibraryFiles: [],
        sessionLibrarySessionId: null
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

  it("uses structured reply quote bar and clickable message quote card in Bot/Group while keeping blockquote insertion in workbench (#361)", async () => {
    const origSendMessage = useHarnessStore.getState().sendMessage;
    const botSession: SessionSummary = {
      id: "sess_361_bot",
      kind: "bot_dm",
      botId: "bot_361",
      title: "架构助手",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T08:00:00.000Z",
      lastMessagePreview: ""
    };
    const directSession: SessionSummary = {
      id: "sess_361_direct",
      kind: "direct",
      title: "工作台会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-05T08:00:00.000Z",
      updatedAt: "2026-12-05T08:00:00.000Z",
      lastMessagePreview: ""
    };

    const sendSpy = vi.fn(async (_content: string, _opts?: Record<string, unknown>) => {});
    const scrollIntoViewMock = vi.fn();

    const Harness: React.FC = () => {
      const runtime = useHarnessRuntime();
      return (
        <AssistantRuntimeProvider runtime={runtime}>
          <ContextMenuProvider>
            <ChatThread platformBridge={defaultBridge} />
            <ComposerDock platformBridge={defaultBridge} />
          </ContextMenuProvider>
        </AssistantRuntimeProvider>
      );
    };

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        settings: baseSettings,
        sessions: [botSession, directSession],
        activeSessionId: botSession.id,
        bots: [
          {
            id: "bot_361",
            name: "架构助手",
            instructions: "",
            dmSessionId: botSession.id,
            isOwner: true,
            status: "idle"
          } as never
        ],
        messages: [
          {
            id: "ast_361_1",
            role: "assistant",
            text: "推荐采用蓝绿双槽发布方案，切换前检查健康探针。",
            createdAt: "2026-12-05T08:01:00.000Z",
            sender: { kind: "bot", id: "bot_361", name: "架构助手" },
            toolCalls: [],
            artifacts: [],
            diffs: []
          },
          {
            id: "usr_361_q",
            role: "user",
            text: "收到，那就先准备探针脚本。",
            createdAt: "2026-12-05T08:02:00.000Z",
            replyToMessageId: "ast_361_1",
            replyMode: "quote",
            replyPreview: {
              messageId: "ast_361_1",
              senderName: "架构助手",
              snippet: "推荐采用蓝绿双槽发布方案，切换前检查健康探针。"
            },
            toolCalls: [],
            artifacts: [],
            diffs: []
          }
        ],
        composerText: "",
        composerReplyTarget: null,
        sendMessage: sendSpy as never
      });

      render(<Harness />);

      // 1) 点击悬停「引用」按钮：展示输入栏上方引用条，不往输入框注入 `> `
      fireEvent.click(screen.getByTestId("msg-action-quote-ast_361_1"));
      const replyBar = await screen.findByTestId("composer-reply-bar");
      expect(replyBar.textContent).toContain("架构助手");
      expect(replyBar.textContent).toContain("推荐采用蓝绿双槽发布方案");
      const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      expect(input.value).toBe("");

      // 点击取消按钮可撤销引用
      fireEvent.click(screen.getByTestId("composer-reply-cancel-btn"));
      expect(screen.queryByTestId("composer-reply-bar")).toBeNull();

      // 再次通过引用条发送消息，核对结构化参数传递而不带 `> ` 前缀
      fireEvent.click(screen.getByTestId("msg-action-quote-ast_361_1"));
      await screen.findByTestId("composer-reply-bar");
      fireEvent.change(input, { target: { value: "请先输出探针命令" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await waitFor(() => {
        expect(sendSpy).toHaveBeenCalled();
      });
      const [sentText, sentOpts] = sendSpy.mock.calls[0]!;
      expect(sentText).toBe("请先输出探针命令");
      expect(sentText.startsWith(">")).toBe(false);
      expect(sentOpts).toMatchObject({
        replyToMessageId: "ast_361_1",
        replyMode: "quote",
        replyPreview: {
          senderName: "架构助手",
          snippet: expect.stringContaining("推荐采用蓝绿双槽发布方案")
        }
      });

      // 2) 时间线已发引用消息展示结构化引用条，点击可跳转并高亮原消息
      const origAstRow = document.querySelector('[data-message-id="ast_361_1"]') as HTMLElement;
      origAstRow.scrollIntoView = scrollIntoViewMock;
      const quoteRefBtn = screen.getByTestId("msg-reply-ref-usr_361_q");
      expect(quoteRefBtn.textContent).toContain("架构助手");
      expect(quoteRefBtn.textContent).toContain("推荐采用蓝绿双槽发布方案");
      fireEvent.click(quoteRefBtn);
      expect(scrollIntoViewMock).toHaveBeenCalled();
      expect(useHarnessStore.getState().highlightedMessageId).toBe("ast_361_1");

      // 3) 切回普通工作台会话：划选后右键菜单仍保留「引用到输入框」并插入 `> ` 文本引用
      act(() => {
        useHarnessStore.setState({
          activeSessionId: directSession.id,
          composerReplyTarget: null,
          composerText: ""
        });
      });
      const selSpy = vi
        .spyOn(window, "getSelection")
        .mockReturnValue({ toString: () => "蓝绿双槽发布方案" } as never);
      try {
        const directAstRow = document.querySelector('[data-message-id="ast_361_1"]') as HTMLElement;
        fireEvent.contextMenu(directAstRow);
        const ctxMenu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
        fireEvent.click(within(ctxMenu).getByText("引用到输入框"));
        expect(useHarnessStore.getState().composerText).toContain("> 蓝绿双槽发布方案");
      } finally {
        selSpy.mockRestore();
      }
    } finally {
      useHarnessStore.setState({
        sendMessage: origSendMessage,
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        sessions: [],
        activeSessionId: null,
        bots: [],
        messages: [],
        composerText: "",
        composerReplyTarget: null,
        highlightedMessageId: null
      });
    }
  });

  it("adds user-uploaded attachments in group and bot_dm sessions into right library panel on live message.user (#386)", async () => {
    const groupSess: SessionSummary = {
      id: "sess_grp_386",
      title: "资料库实时群",
      kind: "group",
      participants: [
        { type: "user", id: "u_self", name: "测试用户" },
        { type: "bot", id: "bot_386", name: "辅助助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-06T08:00:00.000Z",
      updatedAt: "2026-12-06T08:00:00.000Z"
    };
    const botDmSess: SessionSummary = {
      id: "sess_bot_386",
      title: "辅助助手",
      kind: "bot_dm",
      botId: "bot_386",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: "2026-12-06T08:00:00.000Z",
      updatedAt: "2026-12-06T08:00:00.000Z"
    };

    const callMock = vi.fn(async (method: string) => {
      if (method === "session.get") {
        return {
          session: groupSess,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          tickets: [],
          pendingAttentions: [],
          libraryFiles: [],
          hasMoreEvents: false
        };
      }
      if (method === "workspace.previewFile") {
        return {
          path: "/chat-attachments/att_grp_386/plan.md",
          name: "plan.md",
          kind: "text",
          mimeType: "text/markdown",
          sizeBytes: 32,
          textContent: "# 群附件内容"
        };
      }
      return {};
    });

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        client: { call: callMock } as never,
        sessions: [groupSess, botDmSess],
        activeSessionId: groupSess.id,
        lastSeenSeq: 0,
        rightInspectorOpen: true,
        imRightPanelTab: "library",
        sessionLibraryFiles: [],
        sessionLibrarySessionId: groupSess.id,
        messages: [],
        artifacts: [],
        bots: [
          {
            id: "bot_386",
            name: "辅助助手",
            instructions: "",
            dmSessionId: botDmSess.id,
            isOwner: true,
            status: "idle"
          } as never
        ]
      });

      render(<BotGroupRightPanel platformBridge={defaultBridge} />);

      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          seq: 2,
          sessionId: groupSess.id,
          runId: "run_grp_386",
          timestamp: "2026-12-06T08:01:00.000Z",
          event: {
            type: "message.user",
            messageId: "msg_grp_386",
            content: "上传群附件",
            attachments: [
              {
                id: "att_grp_386",
                kind: "file",
                name: "plan.md",
                path: "/chat-attachments/att_grp_386/plan.md",
                mimeType: "text/markdown",
                sizeBytes: 32
              }
            ]
          }
        });
      });

      const libPanel = await screen.findByTestId("im-library-list");
      expect(libPanel.textContent).toContain("plan.md");
      expect(libPanel.textContent).not.toContain("/chat-attachments/");

      fireEvent.click(within(libPanel).getByText("plan.md"));
      expect(await screen.findByTestId("im-library-file-preview")).toBeTruthy();

      act(() => {
        useHarnessStore.setState({
          activeSessionId: botDmSess.id,
          lastSeenSeq: 0,
          sessionLibraryFiles: [],
          sessionLibrarySessionId: botDmSess.id,
          imLibraryPreviewFile: null
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 2,
          sessionId: botDmSess.id,
          runId: "run_bot_386",
          timestamp: "2026-12-06T08:02:00.000Z",
          event: {
            type: "message.user",
            messageId: "msg_bot_386",
            content: "上传私聊附件",
            attachments: [
              {
                id: "att_bot_386",
                kind: "file",
                name: "brief.txt",
                path: "/.tracking-harness/uploads/173000_brief.txt",
                mimeType: "text/plain",
                sizeBytes: 18
              }
            ]
          }
        });
      });

      const dmLibPanel = await screen.findByTestId("im-library-list");
      expect(dmLibPanel.textContent).toContain("brief.txt");
      expect(dmLibPanel.textContent).not.toContain(".tracking-harness/uploads");
    } finally {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        client: undefined,
        sessions: [],
        activeSessionId: null,
        lastSeenSeq: 0,
        rightInspectorOpen: false,
        sessionLibraryFiles: [],
        sessionLibrarySessionId: null,
        imLibraryPreviewFile: null,
        messages: [],
        artifacts: [],
        bots: []
      });
    }
  });

  it("surfaces only final deliverables without draft flicker or extra toggles across workbench, bot_dm, and group (#388)", async () => {
    const origClient = useHarnessStore.getState().client;
    const directSess: SessionSummary = {
      id: "sess_wb_388",
      title: "工作台终稿测试",
      kind: "direct",
      status: "running",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-06T09:00:00.000Z",
      updatedAt: "2026-12-06T09:00:00.000Z"
    };
    const botDmSess: SessionSummary = {
      id: "sess_bot_388",
      title: "终稿助手",
      kind: "bot_dm",
      botId: "bot_388",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-06T09:00:00.000Z",
      updatedAt: "2026-12-06T09:00:00.000Z"
    };
    const groupSess: SessionSummary = {
      id: "sess_grp_388",
      title: "终稿协同群",
      kind: "group",
      botId: "bot_388",
      participants: [
        { type: "user", id: "usr_self_388", name: "丁先生" },
        { type: "bot", id: "bot_388", name: "终稿助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-06T09:00:00.000Z",
      updatedAt: "2026-12-06T09:00:00.000Z"
    };

    const userAtt = {
      id: "att_user_388",
      kind: "file" as const,
      name: "draft-user-upload.md",
      path: "/.tracking-harness/uploads/draft-user-upload.md",
      mimeType: "text/markdown",
      sizeBytes: 120
    };

    const clientMock = {
      call: vi.fn(async () => ({}))
    };

    const defaultBridge = createBrowserPlatformBridge();

    const assertNoForbiddenCopy = () => {
      const bodyText = document.body.textContent ?? "";
      for (const forbidden of [
        "中间产物",
        "中间文件",
        "中间稿",
        "已隐藏中间稿",
        "可在资料库查看",
        "显示中间产物"
      ]) {
        expect(bodyText).not.toContain(forbidden);
      }
    };

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        currentUser: {
          id: "usr_self_388",
          email: "ding@test.local",
          displayName: "丁先生",
          platformRole: "user",
          status: "active",
          createdAt: "2026-12-06T00:00:00.000Z"
        },
        client: clientMock as unknown as typeof origClient,
        sessions: [directSess, botDmSess, groupSess],
        activeSessionId: directSess.id,
        activeSessionStatus: "running",
        rightInspectorOpen: false,
        activeArtifactId: null,
        activeArtifactFile: null,
        openPanels: [],
        artifacts: [],
        sessionLibraryFiles: [],
        sessionLibrarySessionId: null,
        bots: [
          {
            id: "bot_388",
            name: "终稿助手",
            dmSessionId: botDmSess.id,
            isOwner: true,
            createdAt: "2026-12-06T00:00:00.000Z",
            updatedAt: "2026-12-06T00:00:00.000Z"
          }
        ],
        messages: [
          {
            id: "msg_u_wb_388",
            role: "user",
            text: "请输出正式交付报告和看板",
            attachments: [userAtt],
            toolCalls: [],
            diffs: [],
            artifacts: [],
            createdAt: "2026-12-06T09:00:00.000Z",
            isStreaming: false,
            seq: 1
          },
          {
            id: "msg_a_wb_388",
            role: "assistant",
            text: "",
            toolCalls: [],
            diffs: [],
            artifacts: [],
            createdAt: "2026-12-06T09:00:01.000Z",
            isStreaming: true,
            seq: 2
          }
        ],
        lastSeenSeq: 2
      });

      render(<WorkbenchLayout platformBridge={defaultBridge} />);

      // 1. 工作台回合进行中收到名为 final-lookalike.md 的 intermediate 文件与 intermediate artifact：零闪烁，不弹右侧预览
      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          seq: 3,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:02.000Z",
          event: {
            type: "file.produced",
            file: {
              fileId: "f_wb_scratch",
              path: "/final-lookalike.md",
              name: "final-lookalike.md",
              category: "page",
              deliveryRole: "intermediate",
              deliverableId: "deliv_wb_scratch",
              source: "bot_produced",
              createdAt: "2026-12-06T09:00:02.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 4,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:03.000Z",
          event: {
            type: "artifact.emitted",
            artifact: {
              artifactId: "art_wb_scratch",
              title: "final-artifact-scratch",
              kind: "markdown",
              content: "scratch",
              version: 1,
              deliveryRole: "intermediate",
              deliverableId: "deliv_wb_scratch_art",
              createdAt: "2026-12-06T09:00:03.000Z"
            }
          }
        });
      });

      // 用户附件原样展示，中间文件绝不闪出卡片，也不弹 ArtifactsPane
      expect(screen.queryByRole("button", { name: /final-lookalike\.md/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /final-artifact-scratch/ })).toBeNull();
      expect(screen.queryByTestId("artifact-pane-header")).toBeNull();
      expect(screen.getByText("draft-user-upload.md")).toBeTruthy();

      // 2. 同回合产出两份不同 deliverableId 终稿，随后修订同 deliverableId（改名+改标题），原 DOM 节点就地更新
      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          seq: 5,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:04.000Z",
          event: {
            type: "file.produced",
            file: {
              fileId: "f_wb_v1",
              path: "/tmp-draft-name.md",
              name: "tmp-draft-name.md",
              category: "page",
              deliveryRole: "final",
              deliverableId: "deliv_wb_report",
              source: "bot_produced",
              createdAt: "2026-12-06T09:00:04.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 6,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:05.000Z",
          event: {
            type: "artifact.emitted",
            artifact: {
              artifactId: "art_wb_v1",
              title: "看板 v1",
              kind: "html",
              content: "<h1>v1</h1>",
              version: 1,
              deliveryRole: "final",
              deliverableId: "deliv_wb_board",
              createdAt: "2026-12-06T09:00:05.000Z"
            }
          }
        });
      });

      const timelineArtifacts = screen.getByTestId("assistant-message-artifacts");
      const fileCardBefore = within(timelineArtifacts)
        .getByText("tmp-draft-name.md")
        .closest('[data-testid="chat-artifact-card"]');
      const boardCardBefore = within(timelineArtifacts)
        .getByText("看板 v1")
        .closest('[data-testid="chat-artifact-card"]');
      expect(fileCardBefore).toBeTruthy();
      expect(boardCardBefore).toBeTruthy();

      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          seq: 7,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:06.000Z",
          event: {
            type: "file.produced",
            file: {
              fileId: "f_wb_v2",
              path: "/q4-final-report.md",
              name: "q4-final-report.md",
              category: "page",
              deliveryRole: "final",
              deliverableId: "deliv_wb_report",
              source: "bot_produced",
              createdAt: "2026-12-06T09:00:06.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 8,
          sessionId: directSess.id,
          runId: "run_wb_388",
          timestamp: "2026-12-06T09:00:07.000Z",
          event: {
            type: "artifact.emitted",
            artifact: {
              artifactId: "art_wb_v2",
              title: "项目终稿看板",
              kind: "html",
              content: "<h1>final</h1>",
              version: 2,
              deliveryRole: "final",
              deliverableId: "deliv_wb_board",
              createdAt: "2026-12-06T09:00:07.000Z"
            }
          }
        });
      });

      const timelineAfter = screen.getByTestId("assistant-message-artifacts");
      const fileCardAfter = within(timelineAfter)
        .getByText("q4-final-report.md")
        .closest('[data-testid="chat-artifact-card"]');
      const boardCardAfter = within(timelineAfter)
        .getByText("项目终稿看板")
        .closest('[data-testid="chat-artifact-card"]');
      expect(fileCardAfter).toBe(fileCardBefore);
      expect(boardCardAfter).toBe(boardCardBefore);
      expect(within(timelineAfter).queryByText("tmp-draft-name.md")).toBeNull();
      expect(within(timelineAfter).queryByText("看板 v1")).toBeNull();
      expect(within(timelineAfter).queryByText("final-lookalike.md")).toBeNull();
      assertNoForbiddenCopy();

      // 3. 验证 Bot 私聊路径与资料库默认列表
      act(() => {
        useHarnessStore.setState({
          activeSessionId: botDmSess.id,
          lastSeenSeq: 1,
          rightInspectorOpen: true,
          imRightPanelTab: "library",
          artifacts: [],
          sessionLibraryFiles: [],
          sessionLibrarySessionId: botDmSess.id,
          imLibraryPreviewArtifactId: null,
          imLibraryPreviewFile: null,
          messages: [
            {
              id: "msg_u_bot_388",
              role: "user",
              text: "整理报告",
              attachments: [userAtt],
              toolCalls: [],
              diffs: [],
              artifacts: [],
              createdAt: "2026-12-06T09:01:00.000Z",
              isStreaming: false,
              seq: 1
            },
            {
              id: "msg_a_bot_388",
              role: "assistant",
              text: "已完成：",
              sender: { kind: "bot", id: "bot_388", name: "终稿助手" },
              toolCalls: [],
              diffs: [],
              artifacts: [],
              createdAt: "2026-12-06T09:01:01.000Z",
              isStreaming: false,
              seq: 2
            }
          ]
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 2,
          sessionId: botDmSess.id,
          runId: "run_bot_388",
          timestamp: "2026-12-06T09:01:02.000Z",
          event: {
            type: "bot.file.produced",
            file: {
              fileId: "f_bot_scratch",
              path: "/work/t1/final-note.md",
              name: "final-note.md",
              category: "page",
              botId: "bot_388",
              deliveryRole: "intermediate",
              deliverableId: "deliv_bot_scratch",
              source: "bot_produced",
              createdAt: "2026-12-06T09:01:02.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 3,
          sessionId: botDmSess.id,
          runId: "run_bot_388",
          timestamp: "2026-12-06T09:01:03.000Z",
          event: {
            type: "bot.file.produced",
            file: {
              fileId: "f_bot_v1",
              path: "/work/t1/tmp-bot-v1.md",
              name: "tmp-bot-v1.md",
              category: "page",
              botId: "bot_388",
              deliveryRole: "final",
              deliverableId: "deliv_bot_doc",
              source: "bot_produced",
              createdAt: "2026-12-06T09:01:03.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 4,
          sessionId: botDmSess.id,
          runId: "run_bot_388",
          timestamp: "2026-12-06T09:01:04.000Z",
          event: {
            type: "bot.file.produced",
            file: {
              fileId: "f_bot_v2",
              path: "/work/t1/bot-deliverable.md",
              name: "bot-deliverable.md",
              category: "page",
              botId: "bot_388",
              deliveryRole: "final",
              deliverableId: "deliv_bot_doc",
              source: "bot_produced",
              createdAt: "2026-12-06T09:01:04.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 5,
          sessionId: botDmSess.id,
          runId: "run_bot_388",
          timestamp: "2026-12-06T09:01:05.000Z",
          event: {
            type: "artifact.emitted",
            artifact: {
              artifactId: "art_bot_final",
              title: "Bot 交付看板",
              kind: "html",
              content: "<h1>bot</h1>",
              version: 1,
              deliveryRole: "final",
              deliverableId: "deliv_bot_board",
              createdAt: "2026-12-06T09:01:05.000Z"
            }
          }
        });
      });

      const botLib = await screen.findByTestId("im-library-list");
      expect(botLib.textContent).toContain("bot-deliverable.md");
      expect(botLib.textContent).toContain("Bot 交付看板");
      expect(botLib.textContent).not.toContain("final-note.md");
      expect(botLib.textContent).not.toContain("tmp-bot-v1.md");
      assertNoForbiddenCopy();

      // 4. 验证群聊路径：中间稿与多版收敛同样生效
      act(() => {
        useHarnessStore.setState({
          activeSessionId: groupSess.id,
          lastSeenSeq: 1,
          rightInspectorOpen: true,
          imRightPanelTab: "library",
          artifacts: [],
          sessionLibraryFiles: [],
          sessionLibrarySessionId: groupSess.id,
          imLibraryPreviewArtifactId: null,
          imLibraryPreviewFile: null,
          messages: [
            {
              id: "msg_u_grp_388",
              role: "user",
              text: "@终稿助手 请整理群方案",
              attachments: [userAtt],
              toolCalls: [],
              diffs: [],
              artifacts: [],
              createdAt: "2026-12-06T09:02:00.000Z",
              isStreaming: false,
              seq: 1
            },
            {
              id: "msg_a_grp_388",
              role: "assistant",
              text: "群方案如下：",
              sender: { kind: "bot", id: "bot_388", name: "终稿助手" },
              ticketId: "tkt_grp_388",
              toolCalls: [],
              diffs: [],
              artifacts: [],
              createdAt: "2026-12-06T09:02:01.000Z",
              isStreaming: false,
              seq: 2
            }
          ]
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 2,
          sessionId: groupSess.id,
          runId: "run_grp_388",
          timestamp: "2026-12-06T09:02:02.000Z",
          event: {
            type: "bot.file.produced",
            ticketId: "tkt_grp_388",
            file: {
              fileId: "f_grp_scratch",
              path: "/work/t2/final-scratch.md",
              name: "final-scratch.md",
              category: "page",
              botId: "bot_388",
              ticketId: "tkt_grp_388",
              deliveryRole: "intermediate",
              source: "bot_produced",
              createdAt: "2026-12-06T09:02:02.000Z"
            }
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 3,
          sessionId: groupSess.id,
          runId: "run_grp_388",
          timestamp: "2026-12-06T09:02:03.000Z",
          event: {
            type: "bot.file.produced",
            ticketId: "tkt_grp_388",
            file: {
              fileId: "f_grp_final",
              path: "/work/t2/group-tmp-name.csv",
              name: "group-tmp-name.csv",
              category: "file",
              botId: "bot_388",
              ticketId: "tkt_grp_388",
              deliveryRole: "final",
              deliverableId: "deliv_grp_csv",
              source: "bot_produced",
              createdAt: "2026-12-06T09:02:03.000Z"
            }
          }
        });
      });

      const grpLib = await screen.findByTestId("im-library-list");
      expect(grpLib.textContent).toContain("group-tmp-name.csv");
      expect(grpLib.textContent).not.toContain("final-scratch.md");
      expect(screen.getByText("draft-user-upload.md")).toBeTruthy();
      assertNoForbiddenCopy();
    } finally {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        client: origClient,
        sessions: [],
        activeSessionId: null,
        lastSeenSeq: 0,
        rightInspectorOpen: false,
        sessionLibraryFiles: [],
        sessionLibrarySessionId: null,
        imLibraryPreviewFile: null,
        messages: [],
        artifacts: [],
        bots: []
      });
    }
  });
});
