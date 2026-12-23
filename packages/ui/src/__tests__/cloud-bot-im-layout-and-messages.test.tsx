// @vitest-environment happy-dom
import React from "react";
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
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { type BotDetail, type SessionDetail, type SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ChatThread } from "../components/ChatThread.js";
import { ComposerDock } from "../components/ComposerDock.js";
import { ImMessageTextPart } from "../components/chat-thread/MessagePrimitives.js";
import { formatReplySnippet, sanitizeImBotDisplayText } from "../components/chat-thread/chat-thread-helpers.js";
import { resolveRightPaneVisibility, useHarnessStore } from "../store/useHarnessStore.js";
import { useHarnessRuntime } from "../runtime/useHarnessRuntime.js";
import { defaultBridge, baseSettings, registerCloudBotWorkbenchHooks } from "./helpers/cloud-bot-workbench-helpers.js";
import {
  getComposerInputValue,
  getComposerPlaceholder,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerCloudBotWorkbenchHooks();

describe("cloud bot IM layout, activity line, timestamps & structured quote replies UI", () => {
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
      resolveRightPaneVisibility(
        ["files", "diff", "browser", "trace", "subagent", "background", "plan", "terminal"],
        "art_any",
        {
          disableWorkbenchPanels: true
        }
      )
    ).toEqual({
      showFiles: false,
      showTerminal: false,
      showArtifact: false,
      showDiff: false,
      showBrowser: false,
      showTrace: false,
      showSubagent: false,
      showBackground: false,
      showPlan: false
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
      expect(screen.queryByTitle("侧边对话")).toBeNull();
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
      expect(screen.queryByTitle("侧边对话")).toBeNull();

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
      expect(screen.getByTitle("侧边对话")).toBeTruthy();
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
      await waitFor(() => {
        expect(inlineFilePreview.textContent).toContain("内联预览正文");
      });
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
      const composerInput = screen.getByTestId("composer-input");
      setComposerInputValue(composerInput, "@");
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
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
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
      const input = screen.getByTestId("composer-input");
      expect(getComposerInputValue(input)).toBe("");

      // 点击取消按钮可撤销引用
      fireEvent.click(screen.getByTestId("composer-reply-cancel-btn"));
      expect(screen.queryByTestId("composer-reply-bar")).toBeNull();

      // 再次通过引用条发送消息，核对结构化参数传递而不带 `> ` 前缀
      fireEvent.click(screen.getByTestId("msg-action-quote-ast_361_1"));
      await screen.findByTestId("composer-reply-bar");
      setComposerInputValue(input, "请先输出探针命令");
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

  it("refreshes group members to hide disabled bots/members and keeps read-only user_dm history without extra copy (#381)", async () => {
    const origState = useHarnessStore.getState();
    const origClient = origState.client;
    const origCcClient = origState.controlCenterClient;
    const origBootstrap = origState.bootstrapControlCenter;
    const origRefresh = origState.refreshCloudBotsAndMembers;
    const origShowToast = origState.showToast;
    const nowIso = "2026-12-06T10:00:00.000Z";

    const grpSession: SessionSummary = {
      id: "sess_grp_381",
      title: "成员剔除测试群",
      kind: "group",
      ownerUserId: "usr_me",
      participants: [
        { type: "user", id: "usr_me", name: "张三" },
        { type: "user", id: "usr_active_381", name: "陈同事" },
        { type: "user", id: "usr_disabled_381", name: "已禁用同事" },
        { type: "bot", id: "bot_active_381", name: "值班助手" },
        { type: "bot", id: "bot_disabled_381", name: "下线助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const readOnlyUserDm: SessionSummary = {
      id: "sess_dm_ro_381",
      title: "已禁用同事",
      kind: "user_dm",
      participants: [{ type: "user", id: "usr_me", name: "张三" }],
      readOnly: true,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 2,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const filteredGroupSession: SessionSummary = {
      ...grpSession,
      participants: [
        { type: "user", id: "usr_me", name: "张三" },
        { type: "user", id: "usr_active_381", name: "陈同事", canRemove: true },
        { type: "bot", id: "bot_active_381", name: "值班助手", canRemove: true }
      ]
    };

    const callSpy = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "session.list") {
        return [filteredGroupSession, readOnlyUserDm];
      }
      if (method === "bot.list") {
        return [
          {
            id: "bot_active_381",
            name: "值班助手",
            instructions: "负责巡检",
            dmSessionId: "sess_bot_active_381",
            isOwner: true,
            createdAt: nowIso,
            updatedAt: nowIso
          },
          {
            id: "bot_candidate_381",
            name: "新入群助手",
            instructions: "可添加",
            dmSessionId: "sess_bot_candidate_381",
            isOwner: true,
            createdAt: nowIso,
            updatedAt: nowIso
          }
        ];
      }
      if (method === "session.get") {
        if (params.sessionId === grpSession.id) {
          return {
            session: filteredGroupSession,
            events: [
              {
                seq: 1,
                sessionId: grpSession.id,
                runId: "run_1",
                timestamp: nowIso,
                event: {
                  type: "message.user",
                  messageId: "msg_grp_u_1",
                  content: "已禁用同事历史发言",
                  attachments: [],
                  sender: { kind: "user", id: "usr_disabled_381", name: "已禁用同事" }
                }
              },
              {
                seq: 2,
                sessionId: grpSession.id,
                runId: "run_2",
                timestamp: nowIso,
                event: {
                  type: "message.completed",
                  messageId: "msg_grp_b_1",
                  content: "下线助手历史产出",
                  sender: { kind: "bot", id: "bot_disabled_381", name: "下线助手" }
                }
              }
            ],
            todos: [],
            diffs: [],
            artifacts: [],
            tickets: [],
            pendingAttentions: [],
            libraryFiles: [],
            hasMoreEvents: false
          } satisfies SessionDetail;
        }
        return {
          session: readOnlyUserDm,
          events: [
            {
              seq: 1,
              sessionId: readOnlyUserDm.id,
              runId: "run_dm_1",
              timestamp: nowIso,
              event: {
                type: "message.user",
                messageId: "msg_dm_u_1",
                content: "上次周报发你了",
                attachments: [],
                sender: { kind: "user", id: "usr_disabled_381", name: "已禁用同事" }
              }
            },
            {
              seq: 2,
              sessionId: readOnlyUserDm.id,
              runId: "run_dm_2",
              timestamp: nowIso,
              event: {
                type: "message.user",
                messageId: "msg_dm_u_2",
                content: "收到，谢谢",
                attachments: [],
                sender: { kind: "user", id: "usr_me", name: "张三" }
              }
            }
          ],
          todos: [],
          diffs: [],
          artifacts: [],
          tickets: [],
          pendingAttentions: [],
          libraryFiles: [],
          hasMoreEvents: false
        } satisfies SessionDetail;
      }
      if (method === "session.thread.get") {
        return {
          rootEvent: {
            seq: 1,
            sessionId: readOnlyUserDm.id,
            runId: "run_dm_1",
            timestamp: nowIso,
            event: {
              type: "message.user",
              messageId: "msg_dm_u_1",
              content: "上次周报发你了",
              attachments: [],
              sender: { kind: "user", id: "usr_disabled_381", name: "已禁用同事" }
            }
          },
          events: [],
          tickets: []
        };
      }
      return {};
    });

    const listOrgMembersSpy = vi.fn(async () => [
      { userId: "usr_active_381", displayName: "陈同事" },
      { userId: "usr_candidate_381", displayName: "新同事" }
    ]);

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      connected: true,
      rightInspectorOpen: true,
      imRightPanelTab: "details",
      settings: baseSettings,
      currentUser: {
        id: "usr_me",
        email: "zhangsan@test.dev",
        displayName: "张三",
        platformRole: "user",
        status: "active",
        createdAt: nowIso
      },
      sessions: [grpSession, readOnlyUserDm],
      activeSessionId: null,
      bots: [],
      orgMembers: [],
      bootstrapControlCenter: vi.fn(async () => {}),
      showToast: vi.fn(),
      controlCenterClient: Object.assign(
        Object.create(Object.getPrototypeOf(origCcClient)),
        origCcClient,
        {
          listOrgMembers: listOrgMembersSpy,
          getBaseUrl: () => "http://127.0.0.1:17721"
        }
      ) as never,
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as never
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

      // 1) 群聊切到「成员」页：自动刷新群成员与组织目录，移除已停用 Bot 和禁用成员且不留状态标签，历史消息照常保留
      fireEvent.click(screen.getByTestId("im-right-tab-members"));
      const membersPane = await screen.findByTestId("im-right-panel-members");
      await waitFor(() => {
        expect(within(membersPane).queryByTestId("group-member-row-bot-bot_disabled_381")).toBeNull();
        expect(within(membersPane).queryByTestId("group-member-row-user-usr_disabled_381")).toBeNull();
      });
      expect(within(membersPane).getByTestId("group-member-row-user-usr_active_381")).toBeTruthy();
      expect(within(membersPane).getByTestId("group-member-row-bot-bot_active_381")).toBeTruthy();
      expect(membersPane.textContent).not.toMatch(/已停用|已禁用/);
      expect(screen.getByText("已禁用同事历史发言")).toBeTruthy();
      expect(screen.getByText("下线助手历史产出")).toBeTruthy();

      // 2) 添加成员列表与 @ 点名均不含已停用 Bot / 禁用成员
      fireEvent.click(screen.getByTestId("group-members-add-toggle-btn"));
      const addList = await screen.findByTestId("group-members-add-list");
      expect(within(addList).getByTestId("group-add-bot-bot_candidate_381")).toBeTruthy();
      expect(within(addList).getByTestId("group-add-user-usr_candidate_381")).toBeTruthy();
      expect(within(addList).queryByTestId("group-add-bot-bot_disabled_381")).toBeNull();
      expect(within(addList).queryByTestId("group-add-user-usr_disabled_381")).toBeNull();

      const composerInput = screen.getByTestId("composer-input");
      setComposerInputValue(composerInput, "@");
      const mentionMenu = await screen.findByTestId("group-mention-menu");
      expect(within(mentionMenu).getByTestId("group-mention-option-陈同事")).toBeTruthy();
      expect(within(mentionMenu).getByTestId("group-mention-option-值班助手")).toBeTruthy();
      expect(within(mentionMenu).queryByTestId("group-mention-option-已禁用同事")).toBeNull();
      expect(within(mentionMenu).queryByTestId("group-mention-option-下线助手")).toBeNull();
      setComposerInputValue(composerInput, "");

      // 3) 打开与已禁用成员的现有一对一：保留侧栏和历史记录，顶栏/侧栏/详情显示低对比「已停用」徽章，底部由只读提示条替代死空输入框，且详情隐藏免打扰开关 (#381, #709)
      await act(async () => {
        await useHarnessStore.getState().selectSession(readOnlyUserDm.id, true);
      });
      const sidebar = document.querySelector('aside[aria-label="左侧导航栏"]') as HTMLElement;
      expect(within(sidebar).getByText("已禁用同事")).toBeTruthy();
      expect(within(sidebar).getByTestId(`sidebar-user-disabled-badge-${readOnlyUserDm.id}`).textContent).toBe("已停用");
      expect(screen.getByTestId("workbench-header-title").textContent).toBe("已禁用同事");
      expect(screen.getByTestId("header-im-disabled-badge").textContent).toBe("已停用");
      expect(screen.getByText("上次周报发你了")).toBeTruthy();
      expect(screen.getByText("收到，谢谢")).toBeTruthy();

      const readonlyNotice = screen.getByTestId("composer-readonly-notice");
      expect(readonlyNotice.textContent).toContain("该成员已停用，当前为只读历史记录");
      expect(screen.queryByTestId("composer-input")).toBeNull();
      expect(document.querySelector('[data-readonly="true"]')).toBeTruthy();
      expect(screen.getByTestId("im-detail-disabled-badge").textContent).toBe("已停用");
      expect(screen.queryByTestId("im-detail-mute-toggle")).toBeNull();

      // 悬停动作隐藏引用但保留话题查看；打开话题抽屉后回复输入框同样不可用
      expect(screen.queryByTestId("msg-action-quote-msg_dm_u_1")).toBeNull();
      fireEvent.click(screen.getByTestId("msg-action-thread-msg_dm_u_1"));
      const threadReplyInput = (await screen.findByTestId("im-thread-reply-input")) as HTMLTextAreaElement;
      const threadReplyBtn = screen.getByTestId("im-thread-reply-send-btn") as HTMLButtonElement;
      expect(threadReplyInput.disabled).toBe(true);
      expect(threadReplyBtn.disabled).toBe(true);

      const sendCallsBefore = callSpy.mock.calls.filter(([m]) => m === "session.send").length;
      const sentMain = await useHarnessStore.getState().sendMessage("不应发送");
      const sentThread = await useHarnessStore.getState().sendThreadReply("msg_dm_u_1", "不应回复");
      expect(sentMain).toBe(false);
      expect(sentThread).toBe(false);
      expect(callSpy.mock.calls.filter(([m]) => m === "session.send")).toHaveLength(sendCallsBefore);
    } finally {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        connected: false,
        client: origClient,
        controlCenterClient: origCcClient,
        bootstrapControlCenter: origBootstrap,
        refreshCloudBotsAndMembers: origRefresh,
        showToast: origShowToast,
        sessions: [],
        activeSessionId: null,
        bots: [],
        orgMembers: [],
        messages: [],
        activeThreadRootId: null,
        activeThreadRootEvent: null,
        activeThreadEvents: [],
        composerText: "",
        composerReplyTarget: null
      });
    }
  });

  it("清洗云端 Bot 气泡与引用条中的内部工具名、截断 JSON 与重复前缀 (#538)", () => {
    const rawArtifact =
      '已完成：已完成操作（emit_artifact）：{"artifactId":"art_1f2f4b89-1234","title":"周报看板","kind":"ht';
    const rawWrite =
      "已完成：已完成操作（write_file）：Successfully wrote to '/work/task-221791/weekly-brief.md'";
    const rawUnknown = '已完成：已完成操作（execute）：{"exitCode":0,"stdout":"ok';

    expect(sanitizeImBotDisplayText(rawArtifact)).toBe("已生成「周报看板」");
    expect(sanitizeImBotDisplayText(rawWrite)).toBe("已写入 weekly-brief.md");
    expect(sanitizeImBotDisplayText(rawUnknown)).toBe("已处理完成");

    // 引用条与气泡复用同一清洗摘要，不出现内部工具名、截断 JSON 与重复前缀
    expect(formatReplySnippet(rawArtifact)).toBe("已生成「周报看板」");
    expect(formatReplySnippet(rawWrite)).toBe("已写入 weekly-brief.md");
    expect(formatReplySnippet(rawUnknown)).toBe("已处理完成");

    render(
      <div>
        <ImMessageTextPart text={rawArtifact} />
        <ImMessageTextPart text={rawWrite} />
      </div>
    );
    const proseBlocks = screen.getAllByTestId("im-message-prose");
    expect(proseBlocks[0]!.textContent).toBe("已生成「周报看板」");
    expect(proseBlocks[1]!.textContent).toBe("已写入 weekly-brief.md");
    expect(document.body.textContent).not.toMatch(/emit_artifact|write_file|artifactId|已完成：已完成操作/);
  });

  it("群聊 @ 补全菜单首位展示「所有人」并支持 @all / @所 过滤与回车插入，单人空群不展示", async () => {
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const now = "2026-12-14T10:00:00.000Z";
    const groupSession: SessionSummary = {
      id: "sess_grp_at_all_ui",
      title: "协同测试群",
      kind: "group",
      ownerUserId: "usr_me",
      participants: [
        { type: "user", id: "usr_me", name: "张三" },
        { type: "user", id: "usr_peer", name: "李四" },
        { type: "bot", id: "bot_duty", name: "值班助手" }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now
    };
    const soloGroupSession: SessionSummary = {
      id: "sess_grp_solo_ui",
      title: "单人群",
      kind: "group",
      ownerUserId: "usr_me",
      participants: [{ type: "user", id: "usr_me", name: "张三" }],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now
    };

    try {
      useHarnessStore.setState({
        executionMode: "cloud",
        authStatus: "authenticated",
        connected: true,
        currentUser: {
          id: "usr_me",
          email: "me@test.local",
          displayName: "张三",
          platformRole: "user",
          status: "active",
          createdAt: now
        },
        settings: baseSettings,
        sessions: [groupSession, soloGroupSession],
        activeSessionId: groupSession.id,
        bots: [
          {
            id: "bot_duty",
            name: "值班助手",
            dmSessionId: "sess_dm_duty",
            createdAt: now,
            updatedAt: now
          }
        ],
        orgMembers: [
          { userId: "usr_me", displayName: "张三" },
          { userId: "usr_peer", displayName: "李四" }
        ],
        messages: [],
        composerText: "",
        bootstrapControlCenter: vi.fn(async () => {})
      });

      const { rerender } = render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      const composerInput = screen.getByTestId("composer-input");

      // 1. 输入 @ -> 首位展示「所有人」，随后展示其他成员与 Bot
      setComposerInputValue(composerInput, "@");
      const mentionMenu = await screen.findByTestId("group-mention-menu");
      const optionButtons = within(mentionMenu).getAllByRole("button");
      expect(optionButtons[0]?.getAttribute("data-testid")).toBe("group-mention-option-所有人");
      expect(within(mentionMenu).getByTestId("group-mention-option-李四")).toBeTruthy();
      expect(within(mentionMenu).getByTestId("group-mention-option-值班助手")).toBeTruthy();

      // 2. 输入 @all -> 精准过滤出「所有人」，按 Enter 插入 "@所有人 "
      setComposerInputValue(composerInput, "请看下 @all");
      const filteredByAll = await screen.findByTestId("group-mention-menu");
      expect(within(filteredByAll).getAllByRole("button")).toHaveLength(1);
      expect(within(filteredByAll).getByTestId("group-mention-option-所有人")).toBeTruthy();

      fireEvent.keyDown(composerInput, { key: "Enter" });
      await waitFor(() => {
        expect(getComposerInputValue(composerInput)).toBe("请看下 @所有人 ");
      });

      // 3. 输入 @所 -> 点击选中同样插入 "@所有人 "
      setComposerInputValue(composerInput, "@所");
      const filteredByCn = await screen.findByTestId("group-mention-menu");
      fireEvent.click(within(filteredByCn).getByTestId("group-mention-option-所有人"));
      await waitFor(() => {
        expect(getComposerInputValue(composerInput)).toBe("@所有人 ");
      });

      // 4. 单人空群（仅有自己）输入 @ 不展示「所有人」菜单
      act(() => {
        useHarnessStore.setState({ activeSessionId: soloGroupSession.id, composerText: "" });
      });
      rerender(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );
      const soloInput = screen.getByTestId("composer-input");
      setComposerInputValue(soloInput, "@");
      expect(screen.queryByTestId("group-mention-menu")).toBeNull();
    } finally {
      useHarnessStore.setState({
        bootstrapControlCenter: origBootstrap,
        sessions: [],
        activeSessionId: null,
        composerText: ""
      });
    }
  });
});
