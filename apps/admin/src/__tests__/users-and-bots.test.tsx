// @vitest-environment happy-dom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { type AdminBotProfile, type AuthSessionSummary, type OrgMemberSummary } from "@tracking-harness/protocol";
import {
  AdminControlCenterClient,
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "../api/admin-client.js";
import { App } from "../App.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { formatPaginatedTitle } from "../components/AdminPrimitives.js";
import { BotsView } from "../components/BotsView.js";
import { UsersView } from "../components/UsersView.js";
import {
  selectCustomSelectOption,
  now,
  makeTokens,
  makeMockAdminClient,
  createDeferred,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

describe("apps/admin users, bots management & destructive confirmations", () => {
  it("enforces two-step inline confirm, busy lock against double-click, and role='alert' error feedback across admin destructive actions", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-123"
    });

    const userSessions: AuthSessionSummary[] = [
      {
        id: "sess-u-1",
        userId: "u-member",
        activeOrgId: "org-1",
        deviceLabel: "Desktop (macOS)",
        ipAddress: "10.0.0.12",
        createdAt: now,
        lastSeenAt: now,
        expiresAt: now
      }
    ];

    let wsDef: ReturnType<typeof createDeferred<{ deleted: boolean }>> | null = null;
    const deleteSessionSpaceSpy = vi.fn(async () => {
      if (wsDef) return wsDef.promise;
      return { deleted: true };
    });

    let provDef: ReturnType<typeof createDeferred<{ deleted: boolean }>> | null = null;
    const deleteProviderSpy = vi.fn(async () => {
      if (provDef) return provDef.promise;
      return { deleted: true };
    });

    let modDef: ReturnType<typeof createDeferred<{ deleted: boolean }>> | null = null;
    const deleteModelSpy = vi.fn(async () => {
      if (modDef) return modDef.promise;
      return { deleted: true };
    });

    let quotaDef: ReturnType<typeof createDeferred<{ deleted: boolean }>> | null = null;
    const deleteQuotaSpy = vi.fn(async () => {
      if (quotaDef) return quotaDef.promise;
      return { deleted: true };
    });

    let memberDef: ReturnType<typeof createDeferred<OrgMemberSummary>> | null = null;
    const updateMemberSpy = vi.fn(async () => {
      if (memberDef) return memberDef.promise;
      return {
        id: "mem-2",
        orgId: "org-1",
        userId: "u-member",
        email: "member@acme.dev",
        displayName: "Carl Member",
        platformRole: "user" as const,
        orgRole: "member" as const,
        userStatus: "disabled" as const,
        memberStatus: "active" as const,
        createdAt: now
      };
    });

    let revokeDef: ReturnType<typeof createDeferred<{ revoked: boolean }>> | null = null;
    const revokeSessionSpy = vi.fn(async () => {
      if (revokeDef) return revokeDef.promise;
      return { revoked: true };
    });

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      deleteSessionSpace: deleteSessionSpaceSpy,
      deleteProvider: deleteProviderSpy,
      deleteModel: deleteModelSpy,
      deleteQuota: deleteQuotaSpy,
      updateMember: updateMemberSpy,
      listUserSessions: vi.fn(async () => ({
        items: userSessions,
        total: userSessions.length
      })) as unknown as AdminControlCenterClient["listUserSessions"],
      revokeSession: revokeSessionSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    const nav = screen.getByLabelText("中控台导航");

    // 1) WorkspacesView: 运维操作收纳进「更多」菜单，删除会话空间两步确认、取消复位、挂起期间按钮禁用防双击、失败显 alert、成功执行 (#563)
    fireEvent.click(within(nav).getByText("会话空间"));
    const wsRow = await screen.findByTestId("admin-workspace-row-sess-space-1");
    fireEvent.click(within(wsRow).getByTestId("admin-workspace-more-sess-space-1"));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除会话空间 Default Cloud Session" }));
    expect(deleteSessionSpaceSpy).not.toHaveBeenCalled();
    expect(within(wsRow).getByTestId("workspace-delete-confirm-sess-space-1")).toBeTruthy();

    fireEvent.click(within(wsRow).getByRole("button", { name: "取消" }));
    expect(within(wsRow).queryByTestId("workspace-delete-confirm-sess-space-1")).toBeNull();
    expect(deleteSessionSpaceSpy).not.toHaveBeenCalled();

    fireEvent.click(within(wsRow).getByTestId("admin-workspace-more-sess-space-1"));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除会话空间 Default Cloud Session" }));
    wsDef = createDeferred<{ deleted: boolean }>();
    const wsConfirmBtn = within(wsRow).getByRole("button", { name: "确认删除会话空间 Default Cloud Session" }) as HTMLButtonElement;
    const wsCancelBtn = within(wsRow).getByRole("button", { name: "取消" }) as HTMLButtonElement;
    fireEvent.click(wsConfirmBtn);
    fireEvent.click(wsConfirmBtn);
    expect(deleteSessionSpaceSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(wsConfirmBtn.disabled).toBe(true);
      expect(wsCancelBtn.disabled).toBe(true);
    });
    wsDef.reject(new Error("Workspace volume busy"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Workspace volume busy");
      expect(wsConfirmBtn.disabled).toBe(false);
    });
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "关闭通知" }));
    wsDef = null;
    fireEvent.click(wsConfirmBtn);
    await waitFor(() => {
      expect(deleteSessionSpaceSpy).toHaveBeenCalledTimes(2);
      expect(deleteSessionSpaceSpy).toHaveBeenLastCalledWith("sess-space-1");
    });

    // 2) ProvidersModelsView: 移除模型 & 删除供应商两步确认、防双击、失败显 alert
    fireEvent.click(within(nav).getByText("供应商与模型"));
    const modelRow = await screen.findByTestId("admin-model-row-m-1");
    fireEvent.click(within(modelRow).getByTestId("admin-model-more-m-1"));
    fireEvent.click(screen.getByTestId("admin-model-delete-btn-m-1"));
    expect(deleteModelSpy).not.toHaveBeenCalled();
    expect(within(modelRow).getByTestId("model-delete-confirm-m-1")).toBeTruthy();
    fireEvent.click(within(modelRow).getByRole("button", { name: "取消" }));
    expect(within(modelRow).queryByTestId("model-delete-confirm-m-1")).toBeNull();

    fireEvent.click(within(modelRow).getByTestId("admin-model-more-m-1"));
    fireEvent.click(screen.getByTestId("admin-model-delete-btn-m-1"));
    modDef = createDeferred<{ deleted: boolean }>();
    const modConfirmBtn = within(modelRow).getByRole("button", { name: "确认删除模型 GPT-4o Enterprise" }) as HTMLButtonElement;
    fireEvent.click(modConfirmBtn);
    fireEvent.click(modConfirmBtn);
    expect(deleteModelSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(modConfirmBtn.disabled).toBe(true);
    });
    modDef.reject(new Error("Model delete denied"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Model delete denied");
      expect(modConfirmBtn.disabled).toBe(false);
    });
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "关闭通知" }));
    modDef = null;
    fireEvent.click(modConfirmBtn);
    await waitFor(() => {
      expect(deleteModelSpy).toHaveBeenCalledTimes(2);
      expect(deleteModelSpy).toHaveBeenLastCalledWith("m-1");
    });

    const provCard = screen.getByTestId("admin-provider-card-prov-org-1");
    fireEvent.click(within(provCard).getByTestId("admin-provider-more-prov-org-1"));
    fireEvent.click(screen.getByTestId("admin-provider-delete-btn-prov-org-1"));
    expect(deleteProviderSpy).not.toHaveBeenCalled();
    expect(within(provCard).getByTestId("provider-delete-confirm-prov-org-1")).toBeTruthy();
    fireEvent.click(within(provCard).getByRole("button", { name: "取消" }));
    expect(within(provCard).queryByTestId("provider-delete-confirm-prov-org-1")).toBeNull();

    fireEvent.click(within(provCard).getByTestId("admin-provider-more-prov-org-1"));
    fireEvent.click(screen.getByTestId("admin-provider-delete-btn-prov-org-1"));
    provDef = createDeferred<{ deleted: boolean }>();
    const provConfirmBtn = within(provCard).getByRole("button", { name: "确认删除供应商 Enterprise OpenAI" }) as HTMLButtonElement;
    fireEvent.click(provConfirmBtn);
    fireEvent.click(provConfirmBtn);
    expect(deleteProviderSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(provConfirmBtn.disabled).toBe(true);
      expect((within(provCard).getByRole("button", { name: "取消" }) as HTMLButtonElement).disabled).toBe(true);
    });
    provDef.reject(new Error("Provider still has active models"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Provider still has active models");
      expect(provConfirmBtn.disabled).toBe(false);
    });
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "关闭通知" }));
    provDef = null;
    fireEvent.click(provConfirmBtn);
    await waitFor(() => {
      expect(deleteProviderSpy).toHaveBeenCalledTimes(2);
      expect(deleteProviderSpy).toHaveBeenLastCalledWith("prov-org-1");
    });

    // 3) QuotasUsageView: 删除配额规则两步确认、防双击、失败显 alert
    fireEvent.click(within(nav).getByText("配额与用量"));
    const quotaRow = await screen.findByTestId("admin-quota-row-q-1");
    fireEvent.click(within(quotaRow).getByRole("button", { name: "删除配额规则 Acme Corp（每月）" }));
    expect(deleteQuotaSpy).not.toHaveBeenCalled();
    expect(within(quotaRow).getByTestId("quota-delete-confirm-q-1")).toBeTruthy();
    fireEvent.click(within(quotaRow).getByRole("button", { name: "取消" }));
    expect(within(quotaRow).queryByTestId("quota-delete-confirm-q-1")).toBeNull();

    fireEvent.click(within(quotaRow).getByRole("button", { name: "删除配额规则 Acme Corp（每月）" }));
    quotaDef = createDeferred<{ deleted: boolean }>();
    const quotaConfirmBtn = within(quotaRow).getByRole("button", { name: "确认删除配额规则 Acme Corp（每月）" }) as HTMLButtonElement;
    fireEvent.click(quotaConfirmBtn);
    fireEvent.click(quotaConfirmBtn);
    expect(deleteQuotaSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(quotaConfirmBtn.disabled).toBe(true);
    });
    quotaDef.reject(new Error("Quota rule delete failed"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Quota rule delete failed");
      expect(quotaConfirmBtn.disabled).toBe(false);
    });
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "关闭通知" }));
    quotaDef = null;
    fireEvent.click(quotaConfirmBtn);
    await waitFor(() => {
      expect(deleteQuotaSpy).toHaveBeenCalledTimes(2);
      expect(deleteQuotaSpy).toHaveBeenLastCalledWith("q-1");
    });

    // 4) UsersView: 禁用成员 & 强踢吊销在线会话两步确认、防双击、失败显 alert
    fireEvent.click(within(nav).getByText("用户与角色"));
    const userRow = await screen.findByTestId("admin-user-row-u-member");
    fireEvent.click(within(userRow).getByTestId("admin-user-more-u-member"));
    fireEvent.click(screen.getByTestId("admin-user-disable-u-member"));
    expect(updateMemberSpy).not.toHaveBeenCalled();
    const firstDisableConfirm = screen.getByTestId("user-disable-confirm-u-member");
    expect(firstDisableConfirm.textContent).toContain("Carl Member");
    expect(firstDisableConfirm.textContent).toContain("其名下 2 只 Bot 将一并停用");
    fireEvent.click(within(firstDisableConfirm).getByRole("button", { name: "取消" }));
    expect(screen.queryByTestId("user-disable-confirm-u-member")).toBeNull();

    fireEvent.click(within(userRow).getByTestId("admin-user-more-u-member"));
    fireEvent.click(screen.getByTestId("admin-user-disable-u-member"));
    memberDef = createDeferred<OrgMemberSummary>();
    const disableConfirmBar = screen.getByTestId("user-disable-confirm-u-member");
    const disableConfirmBtn = within(disableConfirmBar).getByRole("button", { name: "确认禁用成员 Carl Member" }) as HTMLButtonElement;
    fireEvent.click(disableConfirmBtn);
    fireEvent.click(disableConfirmBtn);
    expect(updateMemberSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(disableConfirmBtn.disabled).toBe(true);
      expect((within(userRow).getByLabelText("member@acme.dev 组织角色") as HTMLSelectElement).disabled).toBe(true);
    });
    memberDef.reject(new Error("Cannot disable member right now"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Cannot disable member right now");
      expect(disableConfirmBtn.disabled).toBe(false);
    });
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "关闭通知" }));
    memberDef = null;
    fireEvent.click(disableConfirmBtn);
    await waitFor(() => {
      expect(updateMemberSpy).toHaveBeenCalledTimes(2);
      expect(updateMemberSpy).toHaveBeenLastCalledWith("u-member", { status: "disabled" });
    });

    // 强踢吊销在线会话
    fireEvent.click(within(userRow).getByRole("button", { name: "在线会话" }));
    const sessionRow = await screen.findByTestId("admin-user-session-row-sess-u-1");
    fireEvent.click(within(sessionRow).getByRole("button", { name: "强踢吊销会话 Desktop (macOS)" }));
    expect(revokeSessionSpy).not.toHaveBeenCalled();
    expect(within(sessionRow).getByTestId("session-revoke-confirm-sess-u-1")).toBeTruthy();
    fireEvent.click(within(sessionRow).getByRole("button", { name: "取消" }));
    expect(within(sessionRow).queryByTestId("session-revoke-confirm-sess-u-1")).toBeNull();

    fireEvent.click(within(sessionRow).getByRole("button", { name: "强踢吊销会话 Desktop (macOS)" }));
    revokeDef = createDeferred<{ revoked: boolean }>();
    const revokeConfirmBtn = within(sessionRow).getByRole("button", { name: "确认吊销会话 Desktop (macOS)" }) as HTMLButtonElement;
    fireEvent.click(revokeConfirmBtn);
    fireEvent.click(revokeConfirmBtn);
    expect(revokeSessionSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(revokeConfirmBtn.disabled).toBe(true);
    });
    revokeDef.reject(new Error("Session revoke upstream timeout"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Session revoke upstream timeout");
      expect(revokeConfirmBtn.disabled).toBe(false);
    });
    revokeDef = null;
    fireEvent.click(revokeConfirmBtn);
    await waitFor(() => {
      expect(revokeSessionSpy).toHaveBeenCalledTimes(2);
      expect(revokeSessionSpy).toHaveBeenLastCalledWith("sess-u-1");
    });
  });

  it("supports org-wide Bots tab, UsersView bot count drill-down, read-only profile, inline disable/delete confirm, immediate enable, and auditor/member RBAC (#373)", async () => {
    const botStore: AdminBotProfile[] = [
      {
        id: "bot-1",
        orgId: "org-1",
        name: "巡检官",
        avatar: { kind: "preset", presetId: "spark", color: "ocean" },
        ownerUserId: "u-member",
        ownerDisplayName: "Carl Member",
        ownerEmail: "member@acme.dev",
        ownerBotCount: 2,
        status: "active",
        healthIssue: null,
        instructions: "负责核对发布清单与变更记录。",
        disabledAt: null,
        createdAt: now,
        updatedAt: now
      },
      {
        id: "bot-2",
        orgId: "org-1",
        name: "值班助手",
        avatar: { kind: "preset", presetId: "bot", color: "slate" },
        ownerUserId: "u-member",
        ownerDisplayName: "Carl Member",
        ownerEmail: "member@acme.dev",
        ownerBotCount: 2,
        status: "active",
        healthIssue: "offline",
        instructions: "值班告警分诊。",
        disabledAt: null,
        createdAt: now,
        updatedAt: now
      },
      {
        id: "bot-3",
        orgId: "org-1",
        name: "归档机器人",
        avatar: { kind: "preset", presetId: "feather", color: "plum" },
        ownerUserId: "u-org_admin",
        ownerDisplayName: "Alice Admin",
        ownerEmail: "org_admin@acme.dev",
        ownerBotCount: 1,
        status: "disabled",
        healthIssue: null,
        instructions: "整理历史周报。",
        disabledAt: now,
        createdAt: now,
        updatedAt: now
      }
    ];

    const listBotsSpy = vi.fn(async (params?: {
      query?: string;
      ownerUserId?: string;
      status?: "active" | "disabled";
      limit?: number;
      offset?: number;
    }) => {
      let filtered = [...botStore];
      if (params?.query?.trim()) {
        const q = params.query.trim().toLowerCase();
        filtered = filtered.filter((b) => b.name.toLowerCase().includes(q));
      }
      if (params?.ownerUserId) {
        filtered = filtered.filter((b) => b.ownerUserId === params.ownerUserId);
      }
      if (params?.status) {
        filtered = filtered.filter((b) => b.status === params.status);
      }
      const offset = params?.offset ?? 0;
      const limit = params?.limit ?? 20;
      return {
        items: filtered.slice(offset, offset + limit).map(({ instructions: _i, disabledAt: _d, ...summary }) => summary),
        total: filtered.length
      };
    });
    const getBotProfileSpy = vi.fn(async (botId: string) => {
      const found = botStore.find((b) => b.id === botId);
      if (!found) throw new Error("未找到对应的 Bot。");
      return { ...found };
    });
    const disableBotSpy = vi.fn(async (botId: string) => {
      const found = botStore.find((b) => b.id === botId)!;
      found.status = "disabled";
      found.disabledAt = now;
      return { ...found };
    });
    const enableBotSpy = vi.fn(async (botId: string) => {
      const found = botStore.find((b) => b.id === botId)!;
      found.status = "active";
      found.disabledAt = null;
      return { ...found };
    });
    const deleteBotSpy = vi.fn(async (botId: string) => {
      const idx = botStore.findIndex((b) => b.id === botId);
      if (idx >= 0) botStore.splice(idx, 1);
      return { deleted: true };
    });

    // 1) 普通成员仍只见个人中心，看不到「Bot」与「用户与角色」
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "refresh-member"
    });
    const memberApp = render(
      <App
        initialClient={makeMockAdminClient({
          refreshWithToken: vi.fn(async () => makeTokens("member")),
          listBots: listBotsSpy as AdminControlCenterClient["listBots"]
        })}
      />
    );
    await screen.findByTestId("portal-my-usage-view");
    const memberNav = screen.getByRole("navigation", { name: "中控台导航" });
    expect(within(memberNav).queryByRole("button", { name: "Bot" })).toBeNull();
    expect(within(memberNav).queryByRole("button", { name: "用户与角色" })).toBeNull();
    memberApp.unmount();

    // 2) 组织管理员：在「用户与角色」看到 Bot 数量并点击跳转「Bot」且带上该所属人筛选
    const getBotRuntimeDetailSpy = vi.fn(async (botId: string) => {
      const profile = await getBotProfileSpy(botId);
      return {
        profile,
        memoryContent: "",
        runtimeSpaceId: `bot_rt_${botId}`,
        dmSessionId: `sess_dm_${botId}`,
        allowOwnerConnections: true,
        runtimeConfig: {
          routerSessionId: "sa-router",
          policyVersion: "v1",
          paused: false,
          maxWorkers: 3,
          routerModelId: "gpt-4o-mini",
          workerModelId: "gpt-4o",
          updatedAt: now
        },
        runtime: {
          sandboxStatus: "stopped" as const,
          isWorking: false,
          routerRunning: false,
          activeTicketCount: 0,
          workingTicketCount: 0,
          queuedTicketCount: 0,
          attentionTicketCount: 0,
          errorTicketCount: 0,
          failedEffectCount: 0,
          pendingEffectCount: 0,
          droppedOutboxCount: 0,
          activeRoutineCount: 0,
          lastError: null,
          lastErrorAt: null,
          lastActivityAt: null
        },
        tickets: [],
        effects: [],
        outbox: [],
        decisions: [],
        routines: [],
        llmLogs: [],
        sandboxDiagnostics: {
          reachable: false,
          sandboxStatus: "stopped" as const,
          checkedAt: now,
          routers: [],
          workers: [],
          backgroundJobs: [],
          recentEvents: []
        }
      };
    });

    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "refresh-admin"
    });
    const adminApp = render(
      <App
        initialClient={makeMockAdminClient({
          refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
          listBots: listBotsSpy as AdminControlCenterClient["listBots"],
          getBotProfile: getBotProfileSpy,
          getBotRuntimeDetail: getBotRuntimeDetailSpy,
          disableBot: disableBotSpy,
          enableBot: enableBotSpy,
          deleteBot: deleteBotSpy
        })}
      />
    );
    const adminNav = await screen.findByRole("navigation", { name: "中控台导航" });
    expect(within(adminNav).getByRole("button", { name: "Bot" })).toBeTruthy();

    fireEvent.click(within(adminNav).getByRole("button", { name: "用户与角色" }));
    const memberRow = await screen.findByTestId("admin-user-row-u-member");
    const botCountBtn = within(memberRow).getByTestId("user-bot-count-u-member");
    expect(botCountBtn.textContent).toBe("2");
    fireEvent.click(botCountBtn);

    await screen.findByTestId("admin-bots-view");
    await waitFor(() => {
      expect(listBotsSpy).toHaveBeenLastCalledWith({
        query: undefined,
        ownerUserId: "u-member",
        status: undefined,
        limit: 20,
        offset: 0
      });
    });

    // 重置所属人筛选为全部所属人，验证全部状态展示：健康安静（无「空闲」/「正在执行」）、掉线标记、已停用低调标签
    selectCustomSelectOption(screen.getByLabelText("按所属人筛选 Bot"), "");
    await screen.findByTestId("admin-bot-row-bot-3");
    const bot1Row = screen.getByTestId("admin-bot-row-bot-1");
    expect(within(bot1Row).queryByText("空闲")).toBeNull();
    expect(within(bot1Row).queryByText("正在执行")).toBeNull();
    expect(within(bot1Row).queryByText("正常")).toBeNull();
    expect(within(screen.getByTestId("admin-bot-row-bot-2")).getByText("掉线")).toBeTruthy();
    const disabledBadge = within(screen.getByTestId("admin-bot-row-bot-3")).getByText("已停用");
    expect(disabledBadge.getAttribute("data-status-tone")).toBe("neutral");

    // 筛选「已停用」与按名称搜索
    selectCustomSelectOption(screen.getByLabelText("按状态筛选 Bot"), "disabled");
    await waitFor(() => {
      expect(screen.queryByTestId("admin-bot-row-bot-1")).toBeNull();
      expect(screen.getByTestId("admin-bot-row-bot-3")).toBeTruthy();
    });
    selectCustomSelectOption(screen.getByLabelText("按状态筛选 Bot"), "");
    await screen.findByTestId("admin-bot-row-bot-1");

    // 查看宽屏二级详情页：切换至「档案与配置」展示职责且无编辑框，返回列表后继续操作
    fireEvent.click(within(screen.getByTestId("admin-bot-row-bot-1")).getByRole("button", { name: "详情" }));
    const detailView = await screen.findByTestId("admin-bot-detail-view");
    fireEvent.click(within(detailView).getByTestId("bot-detail-tab-profile"));
    const profilePanel = await screen.findByTestId("admin-bot-profile-panel");
    expect(within(profilePanel).getByText("负责核对发布清单与变更记录。")).toBeTruthy();
    expect(within(profilePanel).queryByText(/可见范围|分享|全组织|指定成员/)).toBeNull();
    expect(within(profilePanel).queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "返回 Bot 列表" }));
    await screen.findByTestId("admin-bot-row-bot-1");

    // 切回紧凑列表视图测试行内停用/启用/删除两步确认，同时也验证工位与列表视图切换
    fireEvent.click(screen.getByTestId("bots-layout-table"));
    await screen.findByTestId("admin-bots-table-view");

    // 行内停用确认（点明名称和所属人，支持 Esc 取消，确认后停用）
    fireEvent.click(within(screen.getByTestId("admin-bot-row-bot-1")).getByRole("button", { name: "停用 Bot 巡检官" }));
    const disableConfirm = screen.getByTestId("bot-disable-confirm-bot-1");
    expect(disableConfirm.textContent).toContain("巡检官");
    expect(disableConfirm.textContent).toContain("Carl Member");
    expect(disableConfirm.textContent).toContain("创建者不能自行解除停用");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("bot-disable-confirm-bot-1")).toBeNull();

    fireEvent.click(within(screen.getByTestId("admin-bot-row-bot-1")).getByRole("button", { name: "停用 Bot 巡检官" }));
    fireEvent.click(within(screen.getByTestId("bot-disable-confirm-bot-1")).getByRole("button", { name: "确认停用 Bot 巡检官" }));
    await waitFor(() => {
      expect(disableBotSpy).toHaveBeenCalledWith("bot-1");
    });

    // 启用直接生效，无需二次确认
    await waitFor(() => {
      expect(within(screen.getByTestId("admin-bot-row-bot-1")).getByRole("button", { name: "启用 Bot 巡检官" })).toBeTruthy();
    });
    fireEvent.click(within(screen.getByTestId("admin-bot-row-bot-1")).getByRole("button", { name: "启用 Bot 巡检官" }));
    await waitFor(() => {
      expect(enableBotSpy).toHaveBeenCalledWith("bot-1");
    });

    // 删除行内确认：写明「删除 Bot」、名称、所属人及删定义
    fireEvent.click(within(screen.getByTestId("admin-bot-row-bot-2")).getByRole("button", { name: "删除 Bot 值班助手" }));
    const deleteConfirm = screen.getByTestId("bot-delete-confirm-bot-2");
    expect(deleteConfirm.textContent).toContain("删除 Bot「值班助手」");
    expect(deleteConfirm.textContent).toContain("Carl Member");
    expect(deleteConfirm.textContent).toContain("定义");
    fireEvent.click(within(deleteConfirm).getByRole("button", { name: "确认删除 Bot 值班助手" }));
    await waitFor(() => {
      expect(deleteBotSpy).toHaveBeenCalledWith("bot-2");
    });

    // 搜索无结果使用统一筛选空态「没有匹配的结果」附「重置筛选」，标题不写「共 0 条」(#576 #729)
    const searchInput = screen.getByLabelText("按名称搜索 Bot") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "不存在的名字" } });
    fireEvent.submit(searchInput.closest("form")!);
    const emptyState = await screen.findByTestId("bots-empty-state");
    expect(emptyState.textContent).toContain("没有匹配的结果");
    expect(within(emptyState).getByTestId("bots-empty-state-reset")).toBeTruthy();
    expect(screen.queryByText(/暂无 Bot|共 0 条/)).toBeNull();
    adminApp.unmount();

    // 3) 审计员（只读）：可进「Bot」名单并查看资料，但不可见停用/启用/删除按钮
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "refresh-auditor"
    });
    const auditorApp = render(
      <App
        initialClient={makeMockAdminClient({
          refreshWithToken: vi.fn(async () => makeTokens("auditor")),
          listBots: listBotsSpy as AdminControlCenterClient["listBots"],
          getBotProfile: getBotProfileSpy,
          getBotRuntimeDetail: getBotRuntimeDetailSpy
        })}
      />
    );
    const auditorNav = await screen.findByRole("navigation", { name: "中控台导航" });
    fireEvent.click(within(auditorNav).getByRole("button", { name: "Bot" }));
    await screen.findByTestId("admin-bot-row-bot-1");
    expect(screen.queryByRole("button", { name: /停用 Bot/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /启用 Bot/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /删除 Bot/ })).toBeNull();
    fireEvent.click(within(screen.getByTestId("admin-bot-row-bot-1")).getByRole("button", { name: "详情" }));
    const auditorDetailView = await screen.findByTestId("admin-bot-detail-view");
    fireEvent.click(within(auditorDetailView).getByTestId("bot-detail-tab-profile"));
    const auditorProfile = await screen.findByTestId("admin-bot-profile-panel");
    await within(auditorProfile).findByText("负责核对发布清单与变更记录。");
    expect(within(auditorProfile).queryByRole("button", { name: /在资料页|停止沙箱|重启沙箱|中止 Router/ })).toBeNull();
    auditorApp.unmount();
  });

  it("keeps BotsView empty list, filtered empty state, title count, and blank instructions quiet (#376)", async () => {
    expect(formatPaginatedTitle("Bot 名单", 0)).toBe("Bot 名单");
    expect(formatPaginatedTitle("Bot 名单", null)).toBe("Bot 名单");
    expect(formatPaginatedTitle("Bot 名单", 3)).toBe("Bot 名单 · 共 3 条");

    const now = "2026-12-06T00:00:00.000Z";
    const emptyListBots = vi.fn(async () => ({ items: [], total: 0 }));
    const emptyView = render(
      <AdminToastProvider>
        <BotsView
          client={makeMockAdminClient({
            listBots: emptyListBots as AdminControlCenterClient["listBots"]
          })}
          canWrite={true}
        />
      </AdminToastProvider>
    );

    const emptyBox = await screen.findByTestId("bots-empty-state");
    expect(emptyBox.textContent).toBe("暂无 Bot");
    expect(screen.getByText("Bot 名单")).toBeTruthy();
    expect(screen.queryByText(/共 0 条/)).toBeNull();
    emptyView.unmount();

    const botWithoutInstructions: AdminBotProfile = {
      id: "bot-quiet-376",
      orgId: "org-1",
      name: "安静助手",
      avatar: { kind: "preset", presetId: "bot", color: "slate" },
      ownerUserId: "u-1",
      ownerDisplayName: "Alice Admin",
      ownerEmail: "admin@acme.dev",
      ownerBotCount: 1,
      status: "active",
      healthIssue: null,
      instructions: "   ",
      disabledAt: null,
      createdAt: now,
      updatedAt: now
    };
    const populatedView = render(
      <AdminToastProvider>
        <BotsView
          client={makeMockAdminClient({
            listBots: vi.fn(async () => ({
              items: [
                {
                  id: botWithoutInstructions.id,
                  orgId: botWithoutInstructions.orgId,
                  name: botWithoutInstructions.name,
                  avatar: botWithoutInstructions.avatar,
                  ownerUserId: botWithoutInstructions.ownerUserId,
                  ownerDisplayName: botWithoutInstructions.ownerDisplayName,
                  ownerEmail: botWithoutInstructions.ownerEmail,
                  ownerBotCount: botWithoutInstructions.ownerBotCount,
                  status: botWithoutInstructions.status,
                  healthIssue: botWithoutInstructions.healthIssue,
                  createdAt: botWithoutInstructions.createdAt,
                  updatedAt: botWithoutInstructions.updatedAt
                }
              ],
              total: 1
            })) as AdminControlCenterClient["listBots"],
            getBotProfile: vi.fn(async () => ({ ...botWithoutInstructions })),
            getBotRuntimeDetail: vi.fn(async () => ({
              profile: { ...botWithoutInstructions },
              memoryContent: "   ",
              runtimeSpaceId: "bot_rt_quiet",
              dmSessionId: "sess_dm_quiet",
              allowOwnerConnections: true,
              runtimeConfig: {
                routerSessionId: "sa-router",
                policyVersion: "v1",
                paused: false,
                maxWorkers: 3,
                routerModelId: null,
                workerModelId: null,
                updatedAt: now
              },
              runtime: {
                sandboxStatus: "stopped" as const,
                isWorking: false,
                routerRunning: false,
                activeTicketCount: 0,
                workingTicketCount: 0,
                queuedTicketCount: 0,
                attentionTicketCount: 0,
                errorTicketCount: 0,
                failedEffectCount: 0,
                pendingEffectCount: 0,
                droppedOutboxCount: 0,
                activeRoutineCount: 0,
                lastError: null,
                lastErrorAt: null,
                lastActivityAt: null
              },
              tickets: [],
              effects: [],
              outbox: [],
              decisions: [],
              routines: [],
              llmLogs: [],
              sandboxDiagnostics: {
                reachable: false,
                sandboxStatus: "stopped" as const,
                checkedAt: now,
                routers: [],
                workers: [],
                backgroundJobs: [],
                recentEvents: []
              }
            }))
          })}
          canWrite={false}
        />
      </AdminToastProvider>
    );

    await screen.findByText("Bot 名单 · 共 1 条");
    fireEvent.click(
      within(screen.getByTestId("admin-bot-row-bot-quiet-376")).getByRole("button", {
        name: "详情"
      })
    );
    const quietDetailView = await screen.findByTestId("admin-bot-detail-view");
    fireEvent.click(within(quietDetailView).getByTestId("bot-detail-tab-profile"));
    const profilePanel = await screen.findByTestId("admin-bot-profile-panel");
    expect(within(profilePanel).queryByTestId("admin-bot-profile-instructions")).toBeNull();
    expect(within(profilePanel).queryByTestId("admin-bot-profile-memory")).toBeNull();
    expect(within(profilePanel).queryByText("未填写")).toBeNull();
    expect(within(profilePanel).queryByText("职责")).toBeNull();
    populatedView.unmount();
  });

  it("shows concise active-bot warning only when disabling members with active bots and keeps re-enable immediate (#380)", async () => {
    const now = "2026-12-06T00:00:00.000Z";
    const memberStore: OrgMemberSummary[] = [
      {
        id: "mem-with-bots",
        orgId: "org-1",
        userId: "u-with-bots",
        email: "zhang@acme.dev",
        displayName: "张三",
        platformRole: "user",
        orgRole: "member",
        userStatus: "active",
        memberStatus: "active",
        botCount: 3,
        activeBotCount: 2,
        createdAt: now
      },
      {
        id: "mem-no-bots",
        orgId: "org-1",
        userId: "u-no-bots",
        email: "li@acme.dev",
        displayName: "李四",
        platformRole: "user",
        orgRole: "member",
        userStatus: "active",
        memberStatus: "active",
        botCount: 0,
        activeBotCount: 0,
        createdAt: now
      },
      {
        id: "mem-only-disabled-bots",
        orgId: "org-1",
        userId: "u-only-disabled-bots",
        email: "wang@acme.dev",
        displayName: "王五",
        platformRole: "user",
        orgRole: "member",
        userStatus: "active",
        memberStatus: "active",
        botCount: 2,
        activeBotCount: 0,
        createdAt: now
      },
      {
        id: "mem-disabled",
        orgId: "org-1",
        userId: "u-disabled",
        email: "zhao@acme.dev",
        displayName: "赵六",
        platformRole: "user",
        orgRole: "member",
        userStatus: "disabled",
        memberStatus: "disabled",
        botCount: 2,
        activeBotCount: 0,
        createdAt: now
      }
    ];

    const listUsersSpy = vi.fn(async () => ({
      items: memberStore.map((m) => ({ ...m })),
      total: memberStore.length
    }));
    const updateMemberSpy = vi.fn(
      async (userId: string, patch: { status?: "active" | "disabled" }) => {
        const target = memberStore.find((m) => m.userId === userId)!;
        if (patch.status) {
          target.userStatus = patch.status;
          target.memberStatus = patch.status;
          if (patch.status === "disabled") {
            target.activeBotCount = 0;
          }
        }
        return { ...target };
      }
    );

    const view = render(
      <AdminToastProvider>
        <UsersView
          client={makeMockAdminClient({
            listUsers: listUsersSpy as unknown as AdminControlCenterClient["listUsers"],
            updateMember: updateMemberSpy as AdminControlCenterClient["updateMember"]
          })}
          canWrite={true}
        />
      </AdminToastProvider>
    );

    // 1) 名下有 2 只活跃 Bot（共 3 只）：确认条点明成员与 2 只 Bot，支持 Esc 取消，确认后调用禁用
    const rowWithBots = await screen.findByTestId("admin-user-row-u-with-bots");
    fireEvent.click(within(rowWithBots).getByTestId("admin-user-more-u-with-bots"));
    fireEvent.click(screen.getByTestId("admin-user-disable-u-with-bots"));
    const confirmWithBots = screen.getByTestId("user-disable-confirm-u-with-bots");
    expect(confirmWithBots.textContent).toContain("确认禁用成员「张三」？其名下 2 只 Bot 将一并停用。");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("user-disable-confirm-u-with-bots")).toBeNull();

    fireEvent.click(within(rowWithBots).getByTestId("admin-user-more-u-with-bots"));
    fireEvent.click(screen.getByTestId("admin-user-disable-u-with-bots"));
    fireEvent.click(
      within(screen.getByTestId("user-disable-confirm-u-with-bots")).getByRole("button", {
        name: "确认禁用成员 张三"
      })
    );
    await waitFor(() => {
      expect(updateMemberSpy).toHaveBeenCalledWith("u-with-bots", { status: "disabled" });
    });

    // 2) 名下无 Bot（botCount=0）：点明成员且不提 Bot
    const rowNoBots = screen.getByTestId("admin-user-row-u-no-bots");
    fireEvent.click(within(rowNoBots).getByTestId("admin-user-more-u-no-bots"));
    fireEvent.click(screen.getByTestId("admin-user-disable-u-no-bots"));
    const confirmNoBots = screen.getByTestId("user-disable-confirm-u-no-bots");
    expect(confirmNoBots.textContent).toContain("确认禁用成员「李四」？");
    expect(confirmNoBots.textContent).not.toContain("Bot");
    fireEvent.click(within(confirmNoBots).getByRole("button", { name: "取消" }));

    // 3) 名下 2 只 Bot 已全部停用（activeBotCount=0）：同样不提 Bot
    const rowDisabledBots = screen.getByTestId("admin-user-row-u-only-disabled-bots");
    fireEvent.click(within(rowDisabledBots).getByTestId("admin-user-more-u-only-disabled-bots"));
    fireEvent.click(screen.getByTestId("admin-user-disable-u-only-disabled-bots"));
    const confirmDisabledBots = screen.getByTestId("user-disable-confirm-u-only-disabled-bots");
    expect(confirmDisabledBots.textContent).toContain("确认禁用成员「王五」？");
    expect(confirmDisabledBots.textContent).not.toContain("Bot");
    fireEvent.click(within(confirmDisabledBots).getByRole("button", { name: "取消" }));

    // 4) 重新启用已禁用成员直接生效，不弹确认也不提「其 Bot 仍停用」
    const rowDisabled = screen.getByTestId("admin-user-row-u-disabled");
    fireEvent.click(within(rowDisabled).getByTestId("admin-user-more-u-disabled"));
    fireEvent.click(screen.getByTestId("admin-user-enable-u-disabled"));
    await waitFor(() => {
      expect(updateMemberSpy).toHaveBeenCalledWith("u-disabled", { status: "active" });
    });
    expect(screen.queryByText(/仍停用/)).toBeNull();
    view.unmount();
  });
});
