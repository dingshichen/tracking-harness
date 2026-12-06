// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatNotificationEvent, SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { AppearancePreferencesSection } from "../components/AppearancePreferencesSection.js";
import { BotGroupRightPanel } from "../components/BotGroupRightPanel.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { buildChatNotificationPayload, shouldDispatchChatNotification } from "../utils/preferences.js";
import { baseSettings, defaultBridge } from "./helpers/cloud-bot-workbench-helpers.js";

describe("chat notifications and per-conversation mute (#402)", () => {
  const realNotification = window.Notification;
  let browserNotifications: Array<{ title: string; body?: string; tag?: string }>;
  let hasFocusSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    browserNotifications = [];
    class MockNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = vi.fn(async () => "granted" as NotificationPermission);
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, options?: NotificationOptions) {
        browserNotifications.push({ title, body: options?.body, tag: options?.tag });
      }
    }
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: MockNotification
    });
    hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      executionMode: "cloud",
      authStatus: "authenticated",
      connected: true,
      notificationsEnabled: true,
      platformBridge: createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
      currentUser: {
        id: "usr_me",
        email: "me@example.com",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-06T00:00:00.000Z"
      },
      settings: baseSettings,
      sessions: [],
      sessionGroups: [],
      bots: [],
      orgMembers: [],
      activeSessionId: null,
      activeEphemeralSession: null,
      rightInspectorOpen: true,
      imRightPanelTab: "details",
      leftSidebarOpen: true
    });
  });

  afterEach(() => {
    hasFocusSpy?.mockRestore();
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: realNotification
    });
    cleanup();
  });

  it("formats concise chat notifications without task wording or message body", () => {
    const groupMsg = buildChatNotificationPayload({
      kind: "group_message",
      sessionId: "sess_g1",
      sessionKind: "group",
      sessionTitle: "产品研发群",
      senderName: "李四",
      seq: 10
    });
    expect(groupMsg.title).toBe("产品研发群");
    expect(groupMsg.body).toBe("李四 发来新消息");
    expect(groupMsg.body).not.toMatch(/任务完成|等待确认/);

    const groupMention = buildChatNotificationPayload({
      kind: "group_mention",
      sessionId: "sess_g1",
      sessionKind: "group",
      sessionTitle: "产品研发群",
      senderName: "李四",
      seq: 11
    });
    expect(groupMention.title).toBe("产品研发群");
    expect(groupMention.body).toBe("李四 提到了你");

    const userDm = buildChatNotificationPayload({
      kind: "user_dm_message",
      sessionId: "sess_u1",
      sessionKind: "user_dm",
      sessionTitle: "李四",
      senderName: "李四",
      seq: 12
    });
    expect(userDm.title).toBe("李四");
    expect(userDm.body).toBe("在私聊中发来新消息");

    const botResult = buildChatNotificationPayload({
      kind: "bot_result",
      sessionId: "sess_b1",
      sessionKind: "bot_dm",
      sessionTitle: "巡检助手",
      senderName: "巡检助手",
      seq: 13
    });
    expect(botResult.title).toBe("巡检助手");
    expect(botResult.body).toBe("在私聊中送回了跟进结果");
    expect(botResult.title + botResult.body).not.toMatch(/任务完成|等待确认/);

    expect(
      shouldDispatchChatNotification({
        notificationsEnabled: true,
        isMuted: false,
        isSelfSender: false,
        windowFocused: true,
        isViewingConversation: true
      })
    ).toBe(false);
    expect(
      shouldDispatchChatNotification({
        notificationsEnabled: true,
        isMuted: false,
        isSelfSender: false,
        windowFocused: false,
        isViewingConversation: false
      })
    ).toBe(true);
  });

  it("notifies only when window is not focused, dedupes SSE + active stream, keeps unread when muted, and preserves workbench task rules", async () => {
    const ts = "2026-12-06T12:00:00.000Z";
    const groupSess: SessionSummary = {
      id: "sess_grp_notify",
      title: "核心协作群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_me", name: "张三" },
        { type: "user", id: "usr_bob", name: "李四" },
        { type: "bot", id: "bot_1", name: "巡检助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      isUnread: false,
      isMuted: false,
      createdAt: ts,
      updatedAt: ts
    };
    const dmSess: SessionSummary = {
      id: "sess_dm_notify",
      title: "李四",
      kind: "user_dm",
      participants: [
        { type: "user", id: "usr_me", name: "张三" },
        { type: "user", id: "usr_bob", name: "李四" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      isUnread: false,
      isMuted: false,
      createdAt: ts,
      updatedAt: ts
    };
    const botDmSess: SessionSummary = {
      id: "sess_bot_notify",
      title: "巡检助手",
      kind: "bot_dm",
      botId: "bot_1",
      participants: [
        { type: "user", id: "usr_me", name: "张三" },
        { type: "bot", id: "bot_1", name: "巡检助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 0,
      isUnread: false,
      isMuted: false,
      createdAt: ts,
      updatedAt: ts
    };

    useHarnessStore.setState({
      sessions: [groupSess, dmSess, botDmSess],
      activeSessionId: groupSess.id,
      activeEvents: [],
      messages: [],
      lastSeenSeq: 0
    });

    // 1. 窗口在前台且正在看该群聊：不弹通知；即使后台收到其他会话事件时，在前台看其他对话也不弹，但未读仍变 true
    hasFocusSpy.mockReturnValue(true);
    const activeEvt: ChatNotificationEvent = {
      id: `${groupSess.id}:1`,
      sessionId: groupSess.id,
      sessionKind: "group",
      sessionTitle: groupSess.title,
      seq: 1,
      kind: "group_message",
      senderKind: "user",
      senderId: "usr_bob",
      senderName: "李四",
      mentioned: false,
      isMuted: false,
      timestamp: ts
    };
    act(() => {
      useHarnessStore.getState().handleChatNotificationEvent(activeEvt);
    });
    expect(browserNotifications).toHaveLength(0);
    expect(useHarnessStore.getState().sessions.find((s) => s.id === groupSess.id)?.isUnread).toBe(false);

    // 窗口在前台看群聊时，一对一来了消息：不弹通知，但未读标记实时置为 true
    act(() => {
      useHarnessStore.getState().handleChatNotificationEvent({
        id: `${dmSess.id}:1`,
        sessionId: dmSess.id,
        sessionKind: "user_dm",
        sessionTitle: "李四",
        seq: 1,
        kind: "user_dm_message",
        senderKind: "user",
        senderId: "usr_bob",
        senderName: "李四",
        mentioned: false,
        isMuted: false,
        timestamp: ts
      });
    });
    expect(browserNotifications).toHaveLength(0);
    expect(useHarnessStore.getState().sessions.find((s) => s.id === dmSess.id)?.isUnread).toBe(true);

    // 2. 窗口不在前台：群聊新消息、@点名、一对一新消息、Bot 结果送回原对话均触发，且与 applyEventEnvelope 去重
    hasFocusSpy.mockReturnValue(false);
    act(() => {
      useHarnessStore.getState().handleChatNotificationEvent({
        id: `${groupSess.id}:2`,
        sessionId: groupSess.id,
        sessionKind: "group",
        sessionTitle: groupSess.title,
        seq: 2,
        kind: "group_mention",
        senderKind: "user",
        senderId: "usr_bob",
        senderName: "李四",
        mentioned: true,
        isMuted: false,
        timestamp: ts
      });
      // 同一会话 seq=2 经活跃会话流到达时不得重复弹出
      useHarnessStore.getState().applyEventEnvelope({
        seq: 2,
        sessionId: groupSess.id,
        runId: "r_g2",
        timestamp: ts,
        event: {
          type: "message.user",
          messageId: "m_g2",
          content: "@张三 这段超长正文绝不能出现在系统通知里",
          attachments: [],
          sender: { kind: "user", id: "usr_bob", name: "李四" }
        }
      });
      // Bot 送回结果（经活跃会话流到达，先切入 botDmSess）
      useHarnessStore.setState({ activeSessionId: botDmSess.id, lastSeenSeq: 0 });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 3,
        sessionId: botDmSess.id,
        runId: "r_b3",
        timestamp: ts,
        event: {
          type: "message.completed",
          messageId: "m_b3",
          content: "SECRET_BOT_REPORT_CONTENT 完整长文报告",
          sender: { kind: "bot", id: "bot_1", name: "巡检助手" },
          ticketId: "tkt_1"
        }
      });
      // 一对一新消息
      useHarnessStore.getState().handleChatNotificationEvent({
        id: `${dmSess.id}:2`,
        sessionId: dmSess.id,
        sessionKind: "user_dm",
        sessionTitle: "李四",
        seq: 2,
        kind: "user_dm_message",
        senderKind: "user",
        senderId: "usr_bob",
        senderName: "李四",
        mentioned: false,
        isMuted: false,
        timestamp: ts
      });
    });

    expect(browserNotifications).toHaveLength(3);
    expect(browserNotifications[0]).toMatchObject({ title: "核心协作群", body: "李四 提到了你" });
    expect(browserNotifications[1]).toMatchObject({ title: "巡检助手", body: "在私聊中送回了跟进结果" });
    expect(browserNotifications[2]).toMatchObject({ title: "李四", body: "在私聊中发来新消息" });
    expect(JSON.stringify(browserNotifications)).not.toContain("超长正文");
    expect(JSON.stringify(browserNotifications)).not.toContain("SECRET_BOT_REPORT_CONTENT");

    // 3. 单场免打扰：静音一对一后不再弹通知，但未读仍会置为 true；关闭免打扰后恢复提醒
    useHarnessStore.setState((s) => ({
      sessions: s.sessions.map((item) =>
        item.id === dmSess.id ? { ...item, isMuted: true, isUnread: false } : item
      )
    }));
    act(() => {
      useHarnessStore.getState().handleChatNotificationEvent({
        id: `${dmSess.id}:3`,
        sessionId: dmSess.id,
        sessionKind: "user_dm",
        sessionTitle: "李四",
        seq: 3,
        kind: "user_dm_message",
        senderKind: "user",
        senderId: "usr_bob",
        senderName: "李四",
        mentioned: false,
        isMuted: true,
        timestamp: ts
      });
    });
    expect(browserNotifications).toHaveLength(3);
    expect(useHarnessStore.getState().sessions.find((s) => s.id === dmSess.id)?.isUnread).toBe(true);

    // 解除免打扰后通过 Desktop bridge 正常触发
    const desktopNotifySpy = vi.fn(async () => {});
    useHarnessStore.setState((s) => ({
      platformBridge: createBrowserPlatformBridge({
        isDesktop: true,
        platform: "windows",
        sendNotification: desktopNotifySpy
      }),
      sessions: s.sessions.map((item) =>
        item.id === dmSess.id ? { ...item, isMuted: false } : item
      )
    }));
    act(() => {
      useHarnessStore.getState().handleChatNotificationEvent({
        id: `${dmSess.id}:4`,
        sessionId: dmSess.id,
        sessionKind: "user_dm",
        sessionTitle: "李四",
        seq: 4,
        kind: "user_dm_message",
        senderKind: "user",
        senderId: "usr_bob",
        senderName: "李四",
        mentioned: false,
        isMuted: false,
        timestamp: ts
      });
    });
    expect(desktopNotifySpy).toHaveBeenCalledTimes(1);
    expect(desktopNotifySpy).toHaveBeenCalledWith({
      title: "李四",
      body: "在私聊中发来新消息",
      tag: `th-chat-${dmSess.id}-4`
    });
  });

  it("renders sidebar mute indicator/context action, details panel mute switch, and updated settings copy", async () => {
    const ts = "2026-12-06T12:00:00.000Z";
    const groupSess: SessionSummary = {
      id: "sess_grp_ui",
      title: "运营群",
      kind: "group",
      participants: [
        { type: "user", id: "usr_me", name: "张三" },
        { type: "user", id: "usr_bob", name: "李四" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      isUnread: true,
      isMuted: false,
      createdAt: ts,
      updatedAt: ts
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.update") {
        const current = useHarnessStore.getState().sessions.find((s) => s.id === params?.sessionId)!;
        return {
          ...current,
          ...(typeof params?.isMuted === "boolean" ? { isMuted: params.isMuted } : {})
        };
      }
      return null;
    });

    useHarnessStore.setState({
      client: { call: callSpy } as never,
      sessions: [groupSess],
      activeSessionId: groupSess.id,
      rightInspectorOpen: true,
      imRightPanelTab: "details"
    });

    render(
      <ContextMenuProvider>
        <div className="flex">
          <LeftSidebar />
          <BotGroupRightPanel platformBridge={defaultBridge} />
          <AppearancePreferencesSection />
        </div>
      </ContextMenuProvider>
    );

    // 设置页标题与文案更新
    expect(screen.getByText("系统通知")).toBeTruthy();
    expect(screen.queryByText("任务状态通知")).toBeNull();

    // 右侧详情区有免打扰开关
    const detailSwitch = screen.getByTestId("im-detail-mute-toggle");
    expect(detailSwitch.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      fireEvent.click(detailSwitch);
    });

    expect(callSpy).toHaveBeenCalledWith("session.update", {
      sessionId: groupSess.id,
      isMuted: true
    });
    expect(screen.getByTestId(`im-session-muted-${groupSess.id}`)).toBeTruthy();
    // 未读圆点与免打扰图标并存
    const sidebarRow = document.querySelector(`[data-session-id="${groupSess.id}"]`) as HTMLElement;
    expect(within(sidebarRow).getByLabelText("未读")).toBeTruthy();
    expect(within(sidebarRow).getByLabelText("已免打扰")).toBeTruthy();

    // 侧栏右键菜单显示「取消免打扰」并可点击还原
    fireEvent.contextMenu(within(sidebarRow).getByRole("button", { name: "运营群" }));
    const menu = document.querySelector('[data-context-menu-portal="true"]') as HTMLElement;
    const unmuteItem = within(menu).getByText("取消免打扰");
    await act(async () => {
      fireEvent.click(unmuteItem);
    });
    expect(callSpy).toHaveBeenLastCalledWith("session.update", {
      sessionId: groupSess.id,
      isMuted: false
    });
    expect(screen.queryByTestId(`im-session-muted-${groupSess.id}`)).toBeNull();
  });
});
