// @vitest-environment happy-dom
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AuditLogRecord,
  AuthSessionSummary,
  BrowserPoolStatusSummary,
  CloudSessionSpaceRuntimeDetail,
  CloudSessionSpaceSummary,
  ControlProviderSummary,
  OrganizationSummary,
  OrgMemberSummary,
  UsageDashboardStats
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { AdminToastProvider, useAdminToast } from "../components/AdminToast.js";
import { AuditLogsView } from "../components/AuditLogsView.js";
import { MyProfileView } from "../components/MyProfileView.js";
import { MyUsageView } from "../components/MyUsageView.js";
import { PolicyView } from "../components/PolicyView.js";
import { ProvidersModelsView } from "../components/ProvidersModelsView.js";
import { QuotasUsageView } from "../components/QuotasUsageView.js";
import { RuntimeView } from "../components/RuntimeView.js";
import { UsersView } from "../components/UsersView.js";
import { WebToolsView } from "../components/WebToolsView.js";
import { WorkspacesView } from "../components/WorkspacesView.js";
import { formatAuditDetailKeyLabel, formatAuditDetailValue } from "../utils/labels.js";
import {
  makeMockAdminClient,
  now,
  readCustomSelectOptions,
  registerAdminCleanup,
  selectCustomSelectOption
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

afterEach(() => {
  cleanup();
});

/**
 * 中控管理台 UX 专项回归测试：覆盖 #598、#599、#600、#601、#602、#606、#613、#614、#617。
 * @author ding.shichen
 */
describe("apps/admin UX issues #598-#617", () => {
  it("removes redundant unsaved notice and empty denied-tools chrome in PolicyView (#598)", async () => {
    const org: OrganizationSummary = {
      id: "org-1",
      slug: "acme",
      name: "Acme Corp",
      status: "active",
      defaultPermissionMode: "auto",
      allowedPermissionModes: ["auto", "manual", "plan"],
      deniedTools: [],
      maxSandboxes: 20,
      maxRunningSandboxes: 10,
      maxRunningSessionSpaces: 10,
      maxRetainedSessionSpaces: 20,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "tracking-harness/sandbox:v2",
      systemInstructionsPrefix: "",
      createdAt: now,
      updatedAt: now
    };
    const updateOrgSpy = vi.fn(async (patch: Partial<OrganizationSummary>) => ({
      ...org,
      ...patch
    }));
    const client = makeMockAdminClient({
      getOrganization: vi.fn(async () => org),
      updateOrganization: updateOrgSpy
    });

    render(
      <AdminToastProvider>
        <PolicyView client={client} canWrite />
      </AdminToastProvider>
    );

    const view = await screen.findByTestId("admin-policy-view");
    const saveBar = await within(view).findByTestId("policy-save-bar");

    // 禁用工具黑名单为空时，无标题旁常驻说明、无占位灰底空态条，但保留输入框与快捷添加
    expect(view.textContent).not.toContain("优先级最高");
    expect(view.textContent).not.toContain("不可被个人放行");
    expect(view.textContent).not.toContain("当前未配置组织级禁用工具规则");
    expect(within(view).getByTestId("policy-denied-tools-input")).toBeTruthy();

    // 修改配置后：保存栏仅保留徽章与按钮，不再出现长旁白
    fireEvent.click(within(view).getByRole("button", { name: "+ execute" }));
    expect(within(saveBar).getByText("存在未保存变更")).toBeTruthy();
    expect(saveBar.textContent).not.toContain("策略草稿尚未保存");
    expect(within(saveBar).queryByTestId("policy-unsaved-notice")).toBeNull();
    expect(within(saveBar).getByTestId("policy-discard-btn")).toBeTruthy();

    // 保存后恢复干净态
    fireEvent.click(within(saveBar).getByRole("button", { name: "保存组织策略" }));
    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith(
        expect.objectContaining({ deniedTools: ["execute"] })
      );
    });
  });

  it("removes replay click hint and internal offline wake lecture in RuntimeView (#599)", async () => {
    const stoppedSpace: CloudSessionSpaceSummary = {
      sessionId: "sess-stopped-599",
      orgId: "org-1",
      ownerUserId: "u-1",
      ownerEmail: "alice@acme.dev",
      ownerDisplayName: "Alice",
      title: "离线空间",
      sessionStatus: "idle",
      spaceId: "csp-599",
      spaceStatus: "stopped",
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now
    };
    const runtimeDetail: CloudSessionSpaceRuntimeDetail = {
      space: stoppedSpace,
      health: { ok: false, status: "stopped", mode: "sandbox", vncAvailable: false },
      sessions: [
        {
          id: "sess-599-child",
          title: "回放测试会话",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/work",
          lastSeq: 1,
          isArchived: false,
          createdAt: now,
          updatedAt: now
        }
      ],
      routines: []
    };
    const client = makeMockAdminClient({
      listSessionSpaces: vi.fn(async () => [stoppedSpace]),
      getSessionSpaceRuntimeDetail: vi.fn(async () => runtimeDetail),
      inspectCloudSessionDetail: vi.fn(async () => ({
        session: runtimeDetail.sessions[0]!,
        events: [
          {
            seq: 1,
            sessionId: "sess-599-child",
            timestamp: now,
            event: { type: "message", role: "user", content: "检查日志" }
          }
        ],
        todos: [],
        diffs: [],
        artifacts: []
      })) as unknown as AdminControlCenterClient["inspectCloudSessionDetail"]
    });

    render(
      <AdminToastProvider>
        <RuntimeView client={client} canWrite />
      </AdminToastProvider>
    );

    const view = await screen.findByTestId("admin-runtime-view");
    await screen.findByTestId("runtime-wake-space-btn");
    expect(view.textContent).not.toContain("只读巡检不会自动唤醒容器");
    expect(within(view).queryByTestId("runtime-offline-notice")).toBeNull();

    // 打开回放弹窗：无「点击任意条目展开完整负载」旁白，但仍可点击展开事件负载
    fireEvent.click(within(view).getByRole("button", { name: /查看消息/ }));
    const modal = await screen.findByTestId("runtime-session-replay-modal");
    expect(modal.textContent).not.toContain("点击任意条目展开完整负载");

    const eventCard = within(modal).getByTestId("runtime-replay-event-1");
    fireEvent.click(within(eventCard).getByRole("button"));
    expect(within(modal).getByTestId("runtime-replay-event-payload-1").textContent).toContain("检查日志");
  });

  it("quiets zero-active browser pool badges and removes slot/warm-pool jargon (#600)", async () => {
    const emptyPool: BrowserPoolStatusSummary = {
      enabled: true,
      mode: "docker",
      warmTarget: 1,
      maxSlots: 5,
      orgMaxSlots: 5,
      totalSlots: 0,
      idleSlots: 0,
      leasedSlots: 0,
      takeoverSlots: 0,
      errorSlots: 0,
      slots: []
    };
    const emptyClient = makeMockAdminClient({
      listSessionSpacesPage: vi.fn(async () => ({ items: [], total: 0 })),
      getBrowserPoolStatus: vi.fn(async () => emptyPool)
    });

    const firstRender = render(
      <AdminToastProvider>
        <WorkspacesView client={emptyClient} canWrite onInspectRuntime={() => {}} />
      </AdminToastProvider>
    );

    const emptyPoolCard = await screen.findByTestId("admin-browser-pool-card");
    expect(emptyPoolCard.textContent).toContain("弹性浏览器池 (0/5)");
    expect(emptyPoolCard.textContent).not.toContain("使用中 0");
    expect(emptyPoolCard.textContent).not.toContain("槽位");
    expect(emptyPoolCard.textContent).not.toContain("暖池");
    expect(emptyPoolCard.textContent).toContain("暂无活跃浏览器实例");
    expect(within(emptyPoolCard).queryByTestId("browser-pool-counts")).toBeNull();
    firstRender.unmount();

    const activePool: BrowserPoolStatusSummary = {
      enabled: true,
      mode: "docker",
      warmTarget: 2,
      maxSlots: 5,
      orgMaxSlots: 5,
      totalSlots: 4,
      idleSlots: 2,
      leasedSlots: 1,
      takeoverSlots: 1,
      errorSlots: 0,
      slots: [
        {
          slotId: "br-inst-001",
          status: "leased",
          takeoverActive: false,
          scopeKind: "session_space",
          scopeId: "sess_1234567890",
          sessionsServed: 3,
          createdAt: now,
          expiresAt: now
        }
      ]
    };
    const activeClient = makeMockAdminClient({
      listSessionSpacesPage: vi.fn(async () => ({ items: [], total: 0 })),
      getBrowserPoolStatus: vi.fn(async () => activePool)
    });

    render(
      <AdminToastProvider>
        <WorkspacesView client={activeClient} canWrite onInspectRuntime={() => {}} />
      </AdminToastProvider>
    );

    const activePoolCard = await screen.findByTestId("admin-browser-pool-card");
    expect(activePoolCard.textContent).toContain("弹性浏览器池 (2/5)");
    expect(within(activePoolCard).getByTestId("browser-pool-counts").textContent).toBe("使用中 1 · 空闲 2");
    expect(activePoolCard.textContent).toContain("人工接管中 1");
    expect(activePoolCard.textContent).toContain("实例 ID");
    expect(activePoolCard.textContent).not.toContain("槽位");
    expect(activePoolCard.textContent).not.toContain("暖池");
    expect(within(activePoolCard).getByRole("button", { name: "强制回收浏览器实例 br-inst-001" })).toBeTruthy();
  });

  it("simplifies unbound default web-tool route option label to '未绑定' (#601)", async () => {
    const client = makeMockAdminClient({
      getWebToolsConfig: vi.fn(async () => ({
        enabled: true,
        searchEnabled: true,
        fetchEnabled: true,
        defaultSearchProviderId: null,
        defaultFetchProviderId: null,
        fallbackSearchProviderIds: [],
        fallbackFetchProviderIds: [],
        defaultSearchCount: 10,
        defaultLocalization: "",
        maxFetchContentChars: 40000,
        timeoutMs: 20000,
        allowDomainPatterns: [],
        denyDomainPatterns: []
      }))
    });
    render(
      <AdminToastProvider>
        <WebToolsView client={client} canWrite />
      </AdminToastProvider>
    );

    const view = await screen.findByTestId("web-tools-view");
    const searchSelect = within(view).getByLabelText("默认搜索供应商");
    await waitFor(() => {
      expect((searchSelect as HTMLButtonElement).disabled).toBe(false);
    });
    const fetchSelect = within(view).getByLabelText("默认抓取供应商");

    const searchOptions = readCustomSelectOptions(searchSelect);
    const fetchOptions = readCustomSelectOptions(fetchSelect);
    expect(searchOptions[0]).toMatchObject({ value: "", text: "未绑定" });
    expect(fetchOptions[0]).toMatchObject({ value: "", text: "未绑定" });
    expect(searchOptions.some((o) => o.text.includes("请先添加并启用供应商"))).toBe(false);
    expect(fetchOptions.some((o) => o.text.includes("请先添加并启用供应商"))).toBe(false);
  });

  it("hides zero BYOK card, empty quota count suffix, empty timezone, and redundant '暂无调用' hint (#602)", async () => {
    const zeroDashboard: UsageDashboardStats = {
      range: "7d",
      from: now,
      to: now,
      totals: {
        requests: 0,
        totalRequests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        orgCostUsd: 0,
        personalByokCostUsd: 0,
        orgTokens: 0,
        personalByokTokens: 0
      },
      byUser: [],
      byModel: [],
      byWorkspace: [],
      byDay: []
    };

    const zeroClient = makeMockAdminClient({
      listQuotas: vi.fn(async () => []),
      getUsageDashboard: vi.fn(async () => zeroDashboard),
      listUsageLogs: vi.fn(async () => ({ items: [], total: 0 })),
      getMyUsage: vi.fn(async () => ({ dashboard: zeroDashboard, logs: [] })),
      getMyQuotas: vi.fn(async () => [])
    });

    const quotasRender = render(
      <AdminToastProvider>
        <QuotasUsageView client={zeroClient} canWrite orgId="org-1" orgName="Acme" />
      </AdminToastProvider>
    );
    const quotasView = await screen.findByTestId("admin-quotas-usage-view");
    expect(quotasView.textContent).not.toContain("历史 BYOK 统计");
    expect(quotasView.textContent).not.toContain("配额规则 (0)");
    expect(within(quotasView).getByText("配额规则")).toBeTruthy();
    expect(within(quotasView).getByTestId("quotas-usage-stats-grid").className).toContain("sm:grid-cols-3");
    quotasRender.unmount();

    // 有历史 BYOK 数据时保留第 4 张卡
    const byokDashboard: UsageDashboardStats = {
      ...zeroDashboard,
      totals: {
        ...zeroDashboard.totals,
        requests: 3,
        totalTokens: 5000,
        personalByokTokens: 1200,
        personalByokCostUsd: 0.25
      }
    };
    const byokClient = makeMockAdminClient({
      getUsageDashboard: vi.fn(async () => byokDashboard),
      listUsageLogs: vi.fn(async () => ({ items: [], total: 0 }))
    });
    const byokRender = render(
      <AdminToastProvider>
        <QuotasUsageView client={byokClient} canWrite orgId="org-1" orgName="Acme" />
      </AdminToastProvider>
    );
    const byokView = await screen.findByTestId("admin-quotas-usage-view");
    expect(byokView.textContent).toContain("历史 BYOK 统计");
    expect(within(byokView).getByTestId("quotas-usage-stats-grid").className).toContain("lg:grid-cols-4");
    byokRender.unmount();

    // MyUsageView：无配额隐藏按 UTC 周期统计，无调用时个人估算费用卡片隐藏「暂无调用」副行（#602 #732）
    render(<MyUsageView client={zeroClient} />);
    const myView = await screen.findByTestId("portal-my-usage-view");
    expect(within(myView).queryByTestId("portal-quotas-timezone")).toBeNull();
    expect(myView.textContent).not.toContain("按 UTC 周期统计");
    const orgSpendCard = within(myView).getByText("个人估算费用（组织模型）").parentElement!;
    expect(orgSpendCard.textContent).not.toContain("暂无调用");
  });

  it("isolates search draft from filter, pagination, and refresh across all 6 paginated admin views (#606)", async () => {
    const member: OrgMemberSummary = {
      id: "mem-1",
      orgId: "org-1",
      userId: "u-1",
      email: "alice@acme.dev",
      displayName: "Alice",
      platformRole: "user",
      orgRole: "member",
      userStatus: "active",
      memberStatus: "active",
      lastLoginAt: now,
      createdAt: now
    };
    const sessionRow: AuthSessionSummary = {
      id: "as-1",
      userId: "u-1",
      activeOrgId: "org-1",
      deviceLabel: "Chrome Mac",
      ipAddress: "10.0.0.1",
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now,
      revokedAt: null
    };

    // 1. UsersView（成员列表 + 登录会话弹窗）
    const listUsersSpy = vi.fn(async (_params?: Record<string, unknown>) => ({ items: [member], total: 40 }));
    const listUserSessionsSpy = vi.fn(async (_userId: string, _params?: Record<string, unknown>) => ({
      items: [sessionRow],
      total: 25
    }));
    const usersRender = render(
      <AdminToastProvider>
        <UsersView
          client={makeMockAdminClient({
            listUsers: listUsersSpy as unknown as AdminControlCenterClient["listUsers"],
            listUserSessions: listUserSessionsSpy as unknown as AdminControlCenterClient["listUserSessions"]
          })}
          canWrite
        />
      </AdminToastProvider>
    );
    await screen.findByTestId("admin-user-row-u-1");
    fireEvent.change(screen.getByLabelText("搜索成员邮箱或名称"), { target: { value: "unsubmitted-user" } });
    selectCustomSelectOption(screen.getByLabelText("按组织角色筛选成员"), "org_admin");
    await waitFor(() => {
      expect(listUsersSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: undefined, role: "org_admin", offset: 0 })
      );
    });
    fireEvent.click(within(screen.getByTestId("users-pagination")).getByRole("button", { name: "下一页" }));
    await waitFor(() => {
      expect(listUsersSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: undefined, offset: 20 })
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      expect(listUsersSpy).toHaveBeenLastCalledWith(expect.objectContaining({ query: undefined }));
    });
    // 点击查询后生效
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await waitFor(() => {
      expect(listUsersSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: "unsubmitted-user", offset: 0 })
      );
    });
    // 登录会话弹窗同样隔离草稿
    fireEvent.click(screen.getByRole("button", { name: "在线会话" }));
    const sessionsModal = await screen.findByTestId("admin-user-sessions-modal");
    fireEvent.change(within(sessionsModal).getByLabelText("搜索成员登录设备或 IP"), {
      target: { value: "draft-ip" }
    });
    selectCustomSelectOption(within(sessionsModal).getByLabelText("按成员会话状态筛选"), "active");
    await waitFor(() => {
      expect(listUserSessionsSpy).toHaveBeenLastCalledWith(
        "u-1",
        expect.objectContaining({ query: undefined, status: "active", offset: 0 })
      );
    });
    usersRender.unmount();

    // 2. WorkspacesView
    const listSpacesPageSpy = vi.fn(async (_params?: Record<string, unknown>) => ({ items: [], total: 40 }));
    const wsRender = render(
      <AdminToastProvider>
        <WorkspacesView
          client={makeMockAdminClient({ listSessionSpacesPage: listSpacesPageSpy })}
          canWrite
          onInspectRuntime={() => {}}
        />
      </AdminToastProvider>
    );
    await waitFor(() => expect(listSpacesPageSpy).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("搜索会话空间标题或成员"), { target: { value: "draft-space" } });
    selectCustomSelectOption(screen.getByLabelText("按空间状态筛选"), "running");
    await waitFor(() => {
      const lastArg = listSpacesPageSpy.mock.calls.at(-1)?.[0] ?? {};
      expect(lastArg.query).toBeUndefined();
      expect(lastArg.spaceStatus).toBe("running");
    });
    wsRender.unmount();

    // 3. QuotasUsageView
    const listUsageLogsSpy = vi.fn(async (_params?: Record<string, unknown>) => ({ items: [], total: 40 }));
    const quotaRender = render(
      <AdminToastProvider>
        <QuotasUsageView
          client={makeMockAdminClient({ listUsageLogs: listUsageLogsSpy })}
          canWrite
          orgId="org-1"
          orgName="Acme"
        />
      </AdminToastProvider>
    );
    await waitFor(() => expect(listUsageLogsSpy).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("搜索网关调用模型或用户"), { target: { value: "draft-gpt" } });
    selectCustomSelectOption(screen.getByLabelText("按计费来源筛选"), "org");
    await waitFor(() => {
      const lastArg = listUsageLogsSpy.mock.calls.at(-1)?.[0] ?? {};
      expect(lastArg.query).toBeUndefined();
      expect(lastArg.billingSource).toBe("org");
    });
    quotaRender.unmount();

    // 4. AuditLogsView
    const listAuditLogsSpy = vi.fn(async (_params?: Record<string, unknown>) => ({ items: [], total: 40 }));
    const auditRender = render(
      <AdminToastProvider>
        <AuditLogsView client={makeMockAdminClient({ listAuditLogs: listAuditLogsSpy })} />
      </AdminToastProvider>
    );
    await waitFor(() => expect(listAuditLogsSpy).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("搜索审计日志"), { target: { value: "draft.action" } });
    selectCustomSelectOption(screen.getByLabelText("按动作分类过滤审计日志"), "quotas");
    await waitFor(() => {
      const lastArg = listAuditLogsSpy.mock.calls.at(-1)?.[0] ?? {};
      expect(lastArg.query).toBeUndefined();
    });
    auditRender.unmount();

    // 5. WebToolsView
    const getWebToolUsageSpy = vi.fn(async (_params?: Record<string, unknown>) => ({
      stats: {
        range: "30d" as const,
        totalRequests: 0,
        searchRequests: 0,
        fetchRequests: 0,
        successCount: 0,
        notFoundCount: 0,
        successRate: 1,
        deniedCount: 0,
        errorCount: 0,
        avgLatencyMs: 0,
        estimatedCostUsd: 0
      },
      logs: [],
      total: 40
    }));
    const webToolsRender = render(
      <AdminToastProvider>
        <WebToolsView
          client={makeMockAdminClient({ getWebToolUsage: getWebToolUsageSpy })}
          canWrite
        />
      </AdminToastProvider>
    );
    await waitFor(() => expect(getWebToolUsageSpy).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("搜索联网调用关键词或成员"), { target: { value: "draft-domain" } });
    selectCustomSelectOption(screen.getByLabelText("按联网工具筛选"), "web_search");
    await waitFor(() => {
      const lastArg = getWebToolUsageSpy.mock.calls.at(-1)?.[0] ?? {};
      expect(lastArg.query).toBeUndefined();
      expect(lastArg.toolName).toBe("web_search");
    });
    webToolsRender.unmount();

    // 6. MyProfileView
    const listMySessionsSpy = vi.fn(async (_params?: Record<string, unknown>) => ({
      items: [sessionRow],
      total: 25
    }));
    render(
      <AdminToastProvider>
        <MyProfileView
          client={makeMockAdminClient({
            listMySessions: listMySessionsSpy as unknown as AdminControlCenterClient["listMySessions"]
          })}
          user={{
            id: "u-1",
            email: "alice@acme.dev",
            displayName: "Alice",
            platformRole: "user",
            status: "active",
            createdAt: now,
            lastLoginAt: now
          }}
          activeOrg={{
            id: "org-1",
            slug: "acme",
            name: "Acme",
            status: "active",
            defaultPermissionMode: "auto",
            allowedPermissionModes: ["auto"],
            deniedTools: [],
            maxSandboxes: 10,
            maxRunningSandboxes: 5,
            maxRunningSessionSpaces: 5,
            maxRetainedSessionSpaces: 10,
            sessionSpaceRetentionDays: 30,
            sandboxImage: "img",
            systemInstructionsPrefix: "",
            createdAt: now,
            updatedAt: now
          }}
          orgRole="member"
          organizations={[{ orgId: "org-1", orgSlug: "acme", orgName: "Acme", role: "member" }]}
          onUserUpdated={() => {}}
          onSwitchOrganization={async () => {}}
        />
      </AdminToastProvider>
    );
    await waitFor(() => expect(listMySessionsSpy).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("搜索登录设备或 IP"), { target: { value: "draft-device" } });
    selectCustomSelectOption(screen.getByLabelText("按会话状态筛选"), "active");
    await waitFor(() => {
      const lastArg = listMySessionsSpy.mock.calls.at(-1)?.[0] ?? {};
      expect(lastArg.query).toBeUndefined();
      expect(lastArg.status).toBe("active");
    });
  });

  it("positions AdminToast viewport at bottom-right so header action bars stay unobstructed (#613)", () => {
    const Trigger: React.FC = () => {
      const toast = useAdminToast();
      return (
        <button
          type="button"
          onClick={() => {
            toast.success("已保存组织供应商");
            toast.info("同步完成");
          }}
        >
          弹出双通知
        </button>
      );
    };
    render(
      <AdminToastProvider>
        <Trigger />
      </AdminToastProvider>
    );

    fireEvent.click(screen.getByRole("button", { name: "弹出双通知" }));
    const viewport = screen.getByTestId("admin-toast-viewport");
    expect(viewport.className).toContain("fixed");
    expect(viewport.className).toContain("bottom-4");
    expect(viewport.className).toContain("right-4");
    expect(viewport.className).not.toContain("top-4");
    expect(screen.getAllByTestId("admin-toast-item")).toHaveLength(2);
  });

  it("moves create-provider form into AdminModal and collapses provider header actions into primary + more menu (#614)", async () => {
    const provider: ControlProviderSummary = {
      id: "prov-614",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      name: "OpenAI 主线路",
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKeyMasked: "sk-...1234",
      apiKeyEnv: null,
      hasApiKey: true,
      enabled: true,
      remark: null,
      lastCheckedAt: null,
      lastCheckStatus: null,
      lastCheckLatencyMs: null,
      createdAt: now,
      updatedAt: now
    };
    const fetchModelsSpy = vi.fn(async () => ({ models: [] }));
    const client = makeMockAdminClient({
      listProviders: vi.fn(async () => [provider]),
      listModels: vi.fn(async () => []),
      fetchProviderModels: fetchModelsSpy
    });

    render(
      <AdminToastProvider>
        <ProvidersModelsView client={client} canWrite />
      </AdminToastProvider>
    );

    const card = await screen.findByTestId("admin-provider-card-prov-614");
    // 卡片头部右侧仅保留主操作「测速」和「更多」下拉触发器（不再平铺 5 个按钮）
    expect(within(card).getByRole("button", { name: "测速" })).toBeTruthy();
    expect(within(card).getByTestId("admin-provider-more-prov-614")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "拉取模型" })).toBeNull();
    expect(within(card).queryByTestId("admin-provider-edit-btn-prov-614")).toBeNull();
    expect(within(card).queryByTestId("admin-provider-toggle-btn-prov-614")).toBeNull();

    // 打开「更多」菜单可访问拉取模型、编辑、停用与删除供应商
    fireEvent.click(within(card).getByTestId("admin-provider-more-prov-614"));
    const menu = screen.getByTestId("admin-provider-more-menu-prov-614");
    expect(within(menu).getByTestId("admin-provider-fetch-btn-prov-614")).toBeTruthy();
    expect(within(menu).getByTestId("admin-provider-edit-btn-prov-614")).toBeTruthy();
    expect(within(menu).getByTestId("admin-provider-toggle-btn-prov-614")).toBeTruthy();
    expect(within(menu).getByTestId("admin-provider-delete-btn-prov-614")).toBeTruthy();
    fireEvent.click(within(menu).getByTestId("admin-provider-fetch-btn-prov-614"));
    await waitFor(() => {
      expect(fetchModelsSpy).toHaveBeenCalledWith({ providerId: "prov-614" });
    });

    // 点击「新增组织供应商」在 AdminModal 居中弹窗呈现，支持 Escape 关闭
    fireEvent.click(screen.getByTestId("admin-providers-add-btn"));
    const createModal = await screen.findByTestId("admin-create-provider-modal");
    expect(createModal.getAttribute("role")).toBe("dialog");
    expect(within(createModal).getByLabelText("组织供应商名称")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("admin-create-provider-modal")).toBeNull();
    });
  });

  it("maps audit detail keys and enum values to Chinese labels in AuditLogsView (#617)", async () => {
    expect(formatAuditDetailKeyLabel("enabled")).toBe("是否启用");
    expect(formatAuditDetailKeyLabel("maxTotalTokens")).toBe("Token 上限");
    expect(formatAuditDetailValue("period", "monthly", "quota.upsert")).toBe("每月");
    expect(formatAuditDetailValue("targetType", "org", "quota.upsert")).toBe("组织");
    expect(formatAuditDetailValue("orgRole", "org_admin", "user.update")).toBe("组织管理员");
    expect(formatAuditDetailValue("status", "disabled", "user.update")).toBe("已禁用");
    expect(formatAuditDetailValue("type", "openai-responses", "provider.org.update")).toBe(
      "OpenAI Responses 协议"
    );

    const auditItems: AuditLogRecord[] = [
      {
        id: "aud-quota-617",
        orgId: "org-1",
        actorUserId: "u-admin",
        actorEmail: "admin@acme.dev",
        action: "quota.upsert",
        targetType: "quota",
        targetId: "q-1",
        result: "success",
        sourceIp: "127.0.0.1",
        detailJson: {
          enabled: true,
          period: "monthly",
          targetType: "org",
          targetId: "org-1",
          maxCostUsd: 100,
          maxTotalTokens: 500000
        },
        createdAt: now
      },
      {
        id: "aud-user-617",
        orgId: "org-1",
        actorUserId: "u-admin",
        actorEmail: "admin@acme.dev",
        action: "user.update",
        targetType: "user",
        targetId: "u-2",
        result: "success",
        sourceIp: "127.0.0.1",
        detailJson: {
          orgRole: "auditor",
          status: "disabled"
        },
        createdAt: now
      }
    ];

    render(
      <AdminToastProvider>
        <AuditLogsView
          client={makeMockAdminClient({
            listAuditLogs: vi.fn(async () => ({ items: auditItems, total: auditItems.length }))
          })}
        />
      </AdminToastProvider>
    );

    const quotaToggle = await screen.findByTestId("audit-detail-toggle-aud-quota-617");
    fireEvent.click(quotaToggle);
    const quotaKv = await screen.findByTestId("audit-detail-kv-aud-quota-617");
    expect(quotaKv.textContent).toContain("是否启用");
    expect(quotaKv.textContent).toContain("Token 上限");
    expect(quotaKv.textContent).toContain("每月");
    expect(quotaKv.textContent).toContain("组织");
    expect(quotaKv.textContent).not.toContain("enabled");
    expect(quotaKv.textContent).not.toContain("maxTotalTokens");
    expect(quotaKv.textContent).not.toContain("monthly");

    // 原始 JSON 仍可核对
    fireEvent.click(screen.getByTestId("audit-detail-raw-toggle-aud-quota-617"));
    const detailRow = screen.getByTestId("audit-detail-row-aud-quota-617");
    expect(detailRow.textContent).toContain('"maxTotalTokens": 500000');

    // 成员变更审计详情映射
    fireEvent.click(screen.getByTestId("audit-detail-toggle-aud-user-617"));
    const userKv = await screen.findByTestId("audit-detail-kv-aud-user-617");
    expect(userKv.textContent).toContain("组织角色");
    expect(userKv.textContent).toContain("审计员（只读）");
    expect(userKv.textContent).toContain("已禁用");
    expect(userKv.textContent).not.toContain("auditor");
    expect(userKv.textContent).not.toContain("disabled");
  });
});
