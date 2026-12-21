// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  type BotTicketAttention,
  type BotTicketCard,
  type HarnessEventEnvelope,
  type SessionDetail,
  type SessionSummary
} from "@tracking-harness/protocol";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { BotAttentionCards } from "../components/AttentionCard.js";
import { ThreadPanel } from "../components/ThreadPanel.js";
import { BotActivityStatusBar } from "../components/ChatThread.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { defaultBridge, baseSettings, registerCloudBotWorkbenchHooks } from "./helpers/cloud-bot-workbench-helpers.js";

registerCloudBotWorkbenchHooks();

describe("cloud bot attention cards, notices, selective stop & thread drawer UI", () => {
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
    expect(attInput.getAttribute("placeholder")).toBe("输入补充回复…");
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
});
