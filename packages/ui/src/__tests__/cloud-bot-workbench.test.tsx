// @vitest-environment happy-dom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotDecisionCard, SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { RightInspector } from "../components/RightInspector.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { CustomizeModal, SettingsModal } from "../components/Modals.js";
import { BotDecisionShortCards, InlineBotDraftCard } from "../components/ChatThread.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

/**
 * 云端工作台 Bot 创建、原位短稿、会话列表净化、拍板短卡片非阻塞收起及自定义说明/记忆测试。
 * @author ding.shichen
 */

const defaultBridge = createBrowserPlatformBridge({
  defaultServerUrl: "http://127.0.0.1:17721",
  defaultControlCenterUrl: "http://127.0.0.1:17721"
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
      inlineBotDraft: null,
      pendingBotDecisions: [],
      dismissedDecisionIds: {},
      pendingInterrupt: null
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("hides all bot and group entry points in local-daemon mode, and shows sidebar create entry only in cloud mode", () => {
    const { rerender } = render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    // 本机模式下不出现创建 Bot / 建群入口
    expect(screen.queryByTestId("sidebar-cloud-im-create-btn")).toBeNull();

    // 切换至云端模式后，新建对话旁出现创建/建群入口，且设置弹窗内不重复堆放创建入口
    useHarnessStore.setState({
      executionMode: "cloud",
      settingsModalOpen: true
    });
    rerender(
      <ContextMenuProvider>
        <LeftSidebar />
        <SettingsModal />
      </ContextMenuProvider>
    );

    expect(screen.getByTestId("sidebar-cloud-im-create-btn")).toBeTruthy();
    expect(screen.queryByText("创建 Bot")).toBeNull();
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

  it("supports inline editable bot draft confirmation and non-blocking dismissible decision short cards", async () => {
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
      activeSessionId: "sess_src",
      sessions: [
        {
          id: "sess_src",
          title: "原对话",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "",
          lastSeq: 2,
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z"
        }
      ],
      inlineBotDraft: {
        sessionId: "sess_src",
        name: "巡检助手初稿",
        instructions: "每天跟进构建",
        loading: false,
        submitting: false
      }
    });

    const { rerender } = render(
      <>
        <InlineBotDraftCard />
        <BotDecisionShortCards />
      </>
    );

    const nameInput = screen.getByTestId("inline-bot-draft-name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "巡检搭档" } });
    fireEvent.click(screen.getByTestId("inline-bot-draft-confirm-btn"));

    await waitFor(() => {
      expect(useHarnessStore.getState().activeSessionId).toBe("sess_new_dm");
    });

    // 注入一张待决拍板短卡片，验证关掉卡片不等于答复，且不会设置阻塞输入栏的 pendingInterrupt
    useHarnessStore.setState({
      pendingBotDecisions: [card]
    });
    rerender(
      <>
        <InlineBotDraftCard />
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

      // 按需打开成员名单：仅显示名字与头像，不展示创建者/运行状态徽章
      fireEvent.click(screen.getByTestId("header-group-members-btn"));
      const popover = await screen.findByTestId("group-members-popover");
      expect(within(popover).getByTestId("group-member-row-user-usr_zhangsan")).toBeTruthy();
      expect(within(popover).getByTestId("group-member-row-bot-bot_1")).toBeTruthy();
      expect(within(popover).queryByText("群主")).toBeNull();
      expect(within(popover).queryByText("运行中")).toBeNull();

      // 请出 Bot 后名单同步移除，且不弹 Toast
      fireEvent.click(within(popover).getByTestId("group-remove-member-bot-bot_1"));
      await waitFor(() => {
        expect(
          useHarnessStore
            .getState()
            .sessions.find((s) => s.id === grpSession.id)
            ?.participants?.some((p) => p.id === "bot_1")
        ).toBe(false);
      });
      expect(showToastSpy).not.toHaveBeenCalled();

      // 退出群聊后，该群从会话列表消失并切走，且不弹 Toast
      fireEvent.click(within(popover).getByTestId("group-leave-btn"));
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
    expect(confirmBox.textContent).toContain("确认删除「待删助理」？");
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

});
