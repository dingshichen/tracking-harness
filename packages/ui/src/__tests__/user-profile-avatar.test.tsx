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
import type {
  AuthUser,
  SessionDetail,
  SessionSummary,
  UpdateMyProfileInput
} from "@tracking-harness/protocol";
import { clearBotAvatarCache } from "../utils/bot-avatar-cache.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  baseSettings,
  defaultBridge,
  registerCloudBotWorkbenchHooks
} from "./helpers/cloud-bot-workbench-helpers.js";

/**
 * 成员个人资料头像设置与全端一致性展示前端回归测试：
 * - 未设置头像时退回首字圆标；
 * - 设置预置/上传头像并保存后同步到个人资料、侧栏、通讯录、一对一、群成员名单、群复合头像及消息旁；
 * - 恢复默认后全端退回首字圆标；
 * - 对话顶栏、群顶栏与右侧详情头像不作为修改个人头像的入口。
 *
 * @author ding.shichen
 */

registerCloudBotWorkbenchHooks();

describe("member profile avatar settings and cross-view sync (#404)", () => {
  it("edits preset/upload/default avatar in settings profile, syncs everywhere, and keeps headers/details read-only", async () => {
    clearBotAvatarCache();

    const origClient = useHarnessStore.getState().client;
    const origCcClient = useHarnessStore.getState().controlCenterClient;
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origRefreshBots = useHarnessStore.getState().refreshCloudBotsAndMembers;
    const nowIso = "2026-12-06T10:00:00.000Z";

    let serverUser: AuthUser = {
      id: "usr_me_404",
      email: "me404@test.local",
      displayName: "林清和",
      platformRole: "user",
      status: "active",
      createdAt: nowIso
    };

    const peerMember = {
      userId: "usr_peer_404",
      displayName: "余记者",
      avatar: { kind: "preset" as const, presetId: "feather" as const, color: "sage" as const }
    };

    const userDmSession: SessionSummary = {
      id: "sess_dm_404",
      title: "余记者",
      kind: "user_dm",
      participants: [
        { type: "user", id: "usr_me_404", name: "林清和" },
        { type: "user", id: "usr_peer_404", name: "余记者", avatar: peerMember.avatar }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const groupSession: SessionSummary = {
      id: "sess_grp_404",
      title: "协同设计群",
      kind: "group",
      ownerUserId: "usr_me_404",
      participants: [
        { type: "user", id: "usr_me_404", name: "林清和" },
        { type: "user", id: "usr_peer_404", name: "余记者", avatar: peerMember.avatar, canRemove: true }
      ],
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "",
      lastSeq: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const uploadedAvatarMeta = {
      avatarId: "uavt_404_custom",
      url: "/api/user-avatars/uavt_404_custom",
      mimeType: "image/png" as const,
      byteSize: 32
    };

    const updateMyProfileSpy = vi.fn(async (input: UpdateMyProfileInput) => {
      if (input.displayName !== undefined) {
        serverUser = { ...serverUser, displayName: input.displayName };
      }
      if (input.avatar === null) {
        const { avatar: _removed, ...rest } = serverUser;
        serverUser = rest;
      } else if (input.avatar?.kind === "preset") {
        serverUser = {
          ...serverUser,
          avatar: {
            kind: "preset",
            presetId: input.avatar.presetId,
            color: input.avatar.color
          }
        };
      } else if (input.avatar?.kind === "upload") {
        serverUser = {
          ...serverUser,
          avatar: {
            kind: "upload",
            avatarId: input.avatar.avatarId,
            url: `/api/user-avatars/${input.avatar.avatarId}`
          }
        };
      }
      return serverUser;
    });

    const uploadUserAvatarSpy = vi.fn(async () => uploadedAvatarMeta);

    const listOrgMembersPaginatedSpy = vi.fn(async () => ({
      items: [
        {
          userId: serverUser.id,
          displayName: serverUser.displayName,
          ...(serverUser.avatar ? { avatar: serverUser.avatar } : {})
        },
        peerMember
      ],
      total: 2
    }));

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "");
        const currentSess = useHarnessStore.getState().sessions.find((s) => s.id === sid);
        if (sid === groupSession.id) {
          const detail: SessionDetail = {
            session: currentSess ?? groupSession,
            events: [
              {
                seq: 1,
                sessionId: groupSession.id,
                runId: "run_grp_404",
                timestamp: nowIso,
                event: {
                  type: "message.user",
                  messageId: "msg_me_grp_404",
                  content: "我先同步设计稿",
                  attachments: [],
                  sender: {
                    kind: "user",
                    id: serverUser.id,
                    name: serverUser.displayName,
                    ...(serverUser.avatar ? { avatar: serverUser.avatar } : {})
                  }
                }
              }
            ],
            todos: [],
            diffs: [],
            artifacts: []
          };
          return detail;
        }
        return {
          session: currentSess ?? userDmSession,
          events: [],
          todos: [],
          diffs: [],
          artifacts: []
        } satisfies SessionDetail;
      }
      return { ok: true };
    });

    useHarnessStore.setState({
      executionMode: "cloud",
      authStatus: "authenticated",
      bootstrapControlCenter: vi.fn(async () => {}),
      currentUser: serverUser,
      activeOrg: {
        id: "org_404",
        slug: "org-404",
        name: "设计研发组织",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["manual", "accept_edits", "plan", "auto"],
        maxRunningSessionSpaces: 3,
        maxRetainedSessionSpaces: 20,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "tracking-harness/sandbox:latest",
        systemInstructionsPrefix: "",
        createdAt: nowIso,
        updatedAt: nowIso
      },
      orgRole: "member",
      organizations: [
        { orgId: "org_404", orgSlug: "org-404", orgName: "设计研发组织", role: "member" }
      ],
      settings: baseSettings,
      sessions: [groupSession, userDmSession],
      activeSessionId: null,
      orgMembers: [
        { userId: serverUser.id, displayName: serverUser.displayName },
        peerMember
      ],
      refreshCloudBotsAndMembers: vi.fn(async () => {}),
      client: {
        call: callSpy,
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"],
      controlCenterClient: Object.assign(
        Object.create(Object.getPrototypeOf(origCcClient)),
        origCcClient,
        {
          getBaseUrl: () => "http://127.0.0.1:17721",
          getMe: vi.fn(async () => ({
            user: serverUser,
            activeOrg: useHarnessStore.getState().activeOrg!,
            orgRole: "member" as const,
            organizations: useHarnessStore.getState().organizations
          })),
          getMyUsage: vi.fn(async () => ({
            dashboard: {
              totals: {
                requests: 0,
                okRequests: 0,
                quotaRejectedRequests: 0,
                failedRequests: 0,
                inputTokens: 0,
                outputTokens: 0,
                cachedInputTokens: 0,
                reasoningTokens: 0,
                totalTokens: 0,
                totalCostUsd: 0
              },
              byDay: [],
              byModel: [],
              byUser: []
            },
            logs: []
          })),
          getMyQuotas: vi.fn(async () => []),
          listMySessions: vi.fn(async () => ({ items: [], total: 0 })),
          listOrgMembersPaginated: listOrgMembersPaginatedSpy,
          updateMyProfile: updateMyProfileSpy,
          uploadUserAvatar: uploadUserAvatarSpy,
          fetchBotAvatarBlob: vi.fn(async () => null)
        }
      ) as ReturnType<typeof useHarnessStore.getState>["controlCenterClient"]
    });

    try {
      await act(async () => {
        await useHarnessStore.getState().selectSession(groupSession.id, true);
      });

      render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={defaultBridge} />
        </ContextMenuProvider>
      );

      // 1) 未设置头像前：个人资料、侧栏账户触发器、群消息旁均显示首字圆标，且顶栏/群头像不是头像编辑器
      expect(
        screen.getByTestId("sidebar-account-avatar").getAttribute("data-participant-avatar-kind")
      ).toBe("initial");
      expect(
        screen
          .getByTestId("group-msg-sender-msg_me_grp_404")
          .querySelector('[data-participant-avatar-kind="initial"]')
      ).toBeTruthy();

      fireEvent.click(screen.getByTestId("header-group-members-btn"));
      expect(screen.queryByTestId("account-avatar-editor")).toBeNull();
      expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();
      expect(screen.getByTestId("im-right-panel-members")).toBeTruthy();

      // 2) 进入设置 -> 账户与安全，设置预置头像并保存
      fireEvent.click(screen.getByRole("button", { name: "设置" }));
      const dialog = await screen.findByRole("dialog", { name: "设置" });
      fireEvent.click(within(dialog).getByTestId("settings-nav-account"));

      const profileAvatar = await within(dialog).findByTestId("account-profile-avatar");
      expect(profileAvatar.getAttribute("data-participant-avatar-kind")).toBe("initial");

      const editBtn = within(dialog).getByTestId("account-edit-avatar-btn");
      expect(editBtn.textContent).toBe("设置头像");
      fireEvent.click(editBtn);

      const editor = within(dialog).getByTestId("account-avatar-editor");
      expect(within(editor).getByRole("group", { name: "预置形象" })).toBeTruthy();
      expect(within(editor).getByRole("group", { name: "头像颜色" })).toBeTruthy();
      expect(within(editor).queryByText(/同步到/)).toBeNull();

      fireEvent.click(within(editor).getByTestId("profile-avatar-preset-compass"));
      fireEvent.click(within(editor).getByTestId("profile-avatar-color-ocean"));
      expect(within(dialog).getByTestId("account-profile-avatar").getAttribute("data-bot-avatar-preset")).toBe("compass");
      expect(within(dialog).getByTestId("account-profile-avatar").getAttribute("data-bot-avatar-color")).toBe("ocean");

      fireEvent.click(within(editor).getByTestId("profile-avatar-save-btn"));
      await waitFor(() => {
        expect(updateMyProfileSpy).toHaveBeenCalledWith({
          avatar: { kind: "preset", presetId: "compass", color: "ocean" }
        });
        expect(within(dialog).queryByTestId("account-avatar-editor")).toBeNull();
      });
      expect(within(dialog).getByTestId("account-edit-avatar-btn").textContent).toBe("更换头像");

      // 校验侧栏账户、侧栏群复合头像、群顶栏成员堆、群成员列表、群消息旁全部同步更新
      expect(screen.getByTestId("sidebar-account-avatar").getAttribute("data-bot-avatar-preset")).toBe("compass");
      expect(
        screen
          .getByTestId(`sidebar-group-avatar-${groupSession.id}`)
          .querySelector('[data-bot-avatar-preset="compass"]')
      ).toBeTruthy();
      expect(
        screen
          .getByTestId("header-group-members-btn")
          .querySelector('[data-bot-avatar-preset="compass"]')
      ).toBeTruthy();
      expect(
        screen
          .getByTestId("group-member-row-user-usr_me_404")
          .querySelector('[data-bot-avatar-preset="compass"]')
      ).toBeTruthy();
      expect(
        screen
          .getByTestId("group-msg-sender-msg_me_grp_404")
          .querySelector('[data-bot-avatar-preset="compass"]')
      ).toBeTruthy();

      // 3) 上传自定义图片：先测非法类型校验，再传合法 PNG 并保存
      fireEvent.click(within(dialog).getByTestId("account-edit-avatar-btn"));
      const editor2 = within(dialog).getByTestId("account-avatar-editor");
      const fileInput = within(editor2).getByTestId("profile-avatar-file-input") as HTMLInputElement;
      const svgFile = new File(["<svg></svg>"], "bad.svg", { type: "image/svg+xml" });
      fireEvent.change(fileInput, { target: { files: [svgFile] } });
      expect(within(editor2).getByRole("alert").textContent).toBe("仅支持 PNG、JPG、WebP 或 GIF 图片");

      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
      const pngFile = new File([pngBytes], "me.png", { type: "image/png" });
      fireEvent.change(fileInput, { target: { files: [pngFile] } });
      await waitFor(() => {
        expect(uploadUserAvatarSpy).toHaveBeenCalledTimes(1);
        expect(
          within(dialog).getByTestId("account-profile-avatar").getAttribute("data-bot-avatar-kind")
        ).toBe("upload");
        expect(within(dialog).getByTestId("account-profile-avatar").querySelector("img")).toBeTruthy();
      });

      fireEvent.click(within(editor2).getByTestId("profile-avatar-save-btn"));
      await waitFor(() => {
        expect(updateMyProfileSpy).toHaveBeenCalledWith({
          avatar: { kind: "upload", avatarId: "uavt_404_custom" }
        });
      });

      // 4) 关闭设置并打开通讯录、一对一与群聊，验证多视图复用设置头像且顶栏/详情只读
      // 首次 Esc 优先收起头像编辑子表单，再次 Esc 关闭设置弹窗 (#639)
      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();
      });

      expect(
        screen.getByTestId("sidebar-account-avatar").getAttribute("data-bot-avatar-id")
      ).toBe("uavt_404_custom");
      expect(
        screen
          .getByTestId("group-msg-sender-msg_me_grp_404")
          .querySelector('[data-bot-avatar-id="uavt_404_custom"] img')
      ).toBeTruthy();

      fireEvent.click(screen.getByTestId("sidebar-contacts-btn"));
      const contactsPopover = await screen.findByTestId("contacts-popover");
      await waitFor(() => {
        const peerEntry = within(contactsPopover).getByTestId("contacts-member-item-usr_peer_404");
        expect(peerEntry.querySelector('[data-bot-avatar-preset="feather"]')).toBeTruthy();
      });
      fireEvent.keyDown(window, { key: "Escape" });

      // 切到一对一会话校验顶栏、侧栏、详情头像且点击不打开编辑器
      fireEvent.click(screen.getByTestId(`sidebar-user-avatar-${userDmSession.id}`).closest("button")!);
      await waitFor(() => {
        expect(screen.getByTestId("header-im-user-avatar").getAttribute("data-bot-avatar-preset")).toBe("feather");
        expect(screen.getByTestId("im-detail-user-avatar").getAttribute("data-bot-avatar-preset")).toBe("feather");
      });
      fireEvent.click(screen.getByTestId("header-im-user-avatar"));
      fireEvent.click(screen.getByTestId("im-detail-user-avatar"));
      expect(screen.queryByTestId("account-avatar-editor")).toBeNull();
      expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();

      // 切回群聊继续后续恢复默认测试
      fireEvent.click(screen.getByTestId(`sidebar-group-avatar-${groupSession.id}`).closest("button")!);
      await waitFor(() => {
        expect(screen.getByTestId("group-msg-sender-msg_me_grp_404")).toBeTruthy();
      });

      // 5) 恢复默认头像并保存 -> 全端退回首字圆标
      fireEvent.click(screen.getByRole("button", { name: "设置" }));
      const dialog2 = await screen.findByRole("dialog", { name: "设置" });
      fireEvent.click(within(dialog2).getByTestId("settings-nav-account"));
      fireEvent.click(within(dialog2).getByTestId("account-edit-avatar-btn"));
      const editor3 = within(dialog2).getByTestId("account-avatar-editor");
      fireEvent.click(within(editor3).getByTestId("profile-avatar-clear-btn"));
      expect(
        within(dialog2).getByTestId("account-profile-avatar").getAttribute("data-participant-avatar-kind")
      ).toBe("initial");
      fireEvent.click(within(editor3).getByTestId("profile-avatar-save-btn"));

      await waitFor(() => {
        expect(updateMyProfileSpy).toHaveBeenCalledWith({ avatar: null });
        expect(within(dialog2).queryByTestId("account-avatar-editor")).toBeNull();
      });
      expect(
        screen.getByTestId("sidebar-account-avatar").getAttribute("data-participant-avatar-kind")
      ).toBe("initial");
      expect(
        screen
          .getByTestId("group-msg-sender-msg_me_grp_404")
          .querySelector('[data-participant-avatar-kind="initial"]')
      ).toBeTruthy();
    } finally {
      clearBotAvatarCache();
      useHarnessStore.setState({
        client: origClient,
        controlCenterClient: origCcClient,
        bootstrapControlCenter: origBootstrap,
        refreshCloudBotsAndMembers: origRefreshBots
      });
    }
  });
});
