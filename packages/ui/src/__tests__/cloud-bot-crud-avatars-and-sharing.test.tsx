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
import { type BotDetail, type SessionSummary } from "@tracking-harness/protocol";
import { clearBotAvatarCache } from "../utils/bot-avatar-cache.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { CustomizeModal } from "../components/Modals.js";
import { BotGroupRightPanel } from "../components/BotGroupRightPanel.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { defaultBridge, baseSettings, registerCloudBotWorkbenchHooks } from "./helpers/cloud-bot-workbench-helpers.js";

registerCloudBotWorkbenchHooks();

describe("cloud bot CRUD, avatars, sharing & group membership UI", () => {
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

  it("removes bot sharing UI in CustomizeModal and quietly exits revoked bot_dm sessions without toast or error wall (#423)", async () => {
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "bot.list") {
        return [
          {
            id: "bot_own",
            name: "我的助理",
            dmSessionId: "sess_own",
            isOwner: true,
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          }
        ];
      }
      if (method === "bot.get") {
        return {
          id: "bot_own",
          name: "我的助理",
          dmSessionId: "sess_own",
          isOwner: true,
          instructions: "个人职责",
          memoryContent: "",
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z"
        };
      }
      if (method === "bot.update") {
        return {
          id: "bot_own",
          name: typeof params?.name === "string" ? params.name : "我的助理",
          dmSessionId: "sess_own",
          isOwner: true,
          instructions: typeof params?.instructions === "string" ? params.instructions : "个人职责",
          memoryContent: typeof params?.memoryContent === "string" ? params.memoryContent : "",
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:10:00.000Z"
        };
      }
      if (method === "session.get") {
        if (params?.sessionId === "sess_revoked_bot_dm") {
          const err = new Error("无权访问该私聊对话。") as Error & { status?: number; code?: string };
          err.status = 403;
          err.code = "FORBIDDEN";
          throw err;
        }
        return {
          session: {
            id: "sess_own",
            title: "我的助理",
            kind: "bot_dm",
            botId: "bot_own",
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
          environment: {
            hostLabel: "云端沙箱",
            mode: "sandbox",
            platform: "linux",
            workspaceRoots: [],
            activeRoot: "",
            vncAvailable: false
          }
        };
      }
      if (method === "session.send") {
        const err = new Error("无权访问该私聊对话。") as Error & { status?: number; code?: string };
        err.status = 403;
        err.code = "FORBIDDEN";
        throw err;
      }
      if (method === "skills.list" || method === "memories.list") {
        return [];
      }
      return {};
    });

    const showToastSpy = vi.fn();
    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "unauthenticated",
      customizeModalOpen: true,
      showToast: showToastSpy,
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
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z"
        }
      ],
      sessions: [
        {
          id: "sess_own",
          title: "我的助理",
          kind: "bot_dm",
          botId: "bot_own",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "",
          lastSeq: 0,
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z"
        },
        {
          id: "sess_revoked_bot_dm",
          title: "同事助理",
          kind: "bot_dm",
          botId: "bot_other",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "",
          lastSeq: 0,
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

    await waitFor(() => {
      expect((screen.getByTestId("customize-bot-name-input") as HTMLInputElement).value).toBe(
        "我的助理"
      );
    });
    // 不再存在分享范围或指定成员设置，也不保留灰掉的分享项
    expect(screen.queryByTestId("customize-bot-share-section")).toBeNull();
    expect(screen.queryByText(/分享范围|指定的人|当前组织|分享已关闭/)).toBeNull();

    fireEvent.click(screen.getByTestId("customize-bot-save-btn"));
    await waitFor(() => {
      const updateCall = callSpy.mock.calls.find(([m]) => m === "bot.update");
      expect(updateCall?.[1]).toBeTruthy();
      expect(updateCall?.[1]).not.toHaveProperty("shareScope");
      expect(updateCall?.[1]).not.toHaveProperty("sharedUserIds");
    });

    // 尝试打开已收回的旧 bot_dm：安静退出到下一个可用会话，不弹 Toast，不设错误墙
    await act(async () => {
      await useHarnessStore.getState().selectSession("sess_revoked_bot_dm", true);
    });
    expect(useHarnessStore.getState().sessions.some((s) => s.id === "sess_revoked_bot_dm")).toBe(false);
    expect(useHarnessStore.getState().activeSessionId).toBe("sess_own");
    expect(useHarnessStore.getState().sessionLoadError).toBeNull();
    expect(useHarnessStore.getState().deepLinkError).toBeNull();
    expect(showToastSpy).not.toHaveBeenCalled();

    // 若仍停留在已收回的旧 bot_dm 上尝试发消息：安静移除并切走，不弹 Toast、不设 sessionError
    act(() => {
      useHarnessStore.setState((s) => ({
        sessions: [
          ...s.sessions,
          {
            id: "sess_revoked_bot_dm",
            title: "同事助理",
            kind: "bot_dm",
            botId: "bot_other",
            status: "idle",
            permissionMode: "auto",
            workspaceRoot: "",
            lastSeq: 0,
            createdAt: "2026-12-02T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z"
          }
        ],
        activeSessionId: "sess_revoked_bot_dm"
      }));
    });
    await act(async () => {
      await useHarnessStore.getState().sendMessage("你好");
    });
    expect(useHarnessStore.getState().sessions.some((s) => s.id === "sess_revoked_bot_dm")).toBe(false);
    expect(useHarnessStore.getState().activeSessionId).toBe("sess_own");
    expect(useHarnessStore.getState().sessionError).toBeNull();
    expect(showToastSpy).not.toHaveBeenCalled();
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
            id: "bot_own_keep",
            name: "保留助理",
            dmSessionId: "sess_dm_keep",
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
          id: "bot_own_keep",
          name: "保留助理",
          dmSessionId: "sess_dm_keep",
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

    // 非创建者的 Bot 不再出现在自定义列表中
    expect(screen.queryByTestId("customize-select-bot-bot_other")).toBeNull();

    // 自己的 Bot：加载后支持行内短确认 -> 取消 -> 再确认删除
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
    expect(useHarnessStore.getState().bots.some((b) => b.id === "bot_own_keep")).toBe(true);
    expect(useHarnessStore.getState().bots.some((b) => b.id === "bot_other")).toBe(false);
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
      avatar: { kind: "preset", presetId: "compass", color: "terracotta" },
      createdAt: "2026-12-04T09:00:00.000Z",
      updatedAt: "2026-12-04T09:00:00.000Z"
    };
    const otherBot: BotDetail = {
      ...ownBot,
      id: "bot_other_343",
      name: "他人共享助手",
      dmSessionId: "sess_dm_other_343",
      isOwner: false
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
});
