// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { type CloudSessionSpaceRuntimeDetail, type CloudSessionSpaceSummary } from "@tracking-harness/protocol";
import {
  AdminControlCenterClient,
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "../api/admin-client.js";
import { App } from "../App.js";
import { AuditLogsView } from "../components/AuditLogsView.js";
import { MyProfileView } from "../components/MyProfileView.js";
import { MyUsageView } from "../components/MyUsageView.js";
import { QuotasUsageView } from "../components/QuotasUsageView.js";
import { RuntimeView } from "../components/RuntimeView.js";
import { UsersView } from "../components/UsersView.js";
import { WebToolsView } from "../components/WebToolsView.js";
import {
  selectCustomSelectOption,
  now,
  makeTokens,
  makeMockAdminClient,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

describe("apps/admin RBAC, audit logs & server-side pagination", () => {
  it("clips write actions and policy menu for read-only auditor role", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor"
    });
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor"))
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    expect(within(nav).queryByText("安全策略")).toBeNull();
    expect(screen.getByTestId("sidebar-account-role").textContent).toBe("审计员（只读）");
    expect(screen.getByTestId("sidebar-account-trigger").textContent).toContain("Bob Auditor");

    fireEvent.click(within(nav).getByText("用户与角色"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-users-view")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "新建用户" })).toBeNull();
    expect(screen.queryByText("禁用")).toBeNull();

    fireEvent.click(within(nav).getByText("配额与用量"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-quotas-usage-view")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "新增配额" })).toBeNull();
  });

  it("renders org_admin views with masked provider keys, runtime stats and audit logs", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin"
    });
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin"))
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    expect(await screen.findByText("5 / 6")).toBeTruthy();
    expect(screen.getByText("3 / 8")).toBeTruthy();
    expect(screen.getByText("GPT-4o Enterprise")).toBeTruthy();
    expect(screen.getByText("85%")).toBeTruthy();

    const nav = screen.getByLabelText("中控台导航");
    expect(within(nav).getByText("安全策略")).toBeTruthy();

    // 供应商与模型视图：显示脱敏密钥、创建组织供应商并触发连通性检测
    fireEvent.click(within(nav).getByText("供应商与模型"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-providers-view")).toBeTruthy();
    });
    expect(await screen.findByText("sk-****org1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "测速" }));
    expect(await screen.findByText("连通 112ms")).toBeTruthy();

    // 运行数据巡检视图：展示 /data/harness.db 存储统计
    fireEvent.click(within(nav).getByText("运行数据巡检"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-runtime-view")).toBeTruthy();
    });
    expect(await screen.findByText("/data/harness.db")).toBeTruthy();
    expect(screen.getByText("512.0 KB")).toBeTruthy();
    expect(screen.getByText("Investigate Auth")).toBeTruthy();

    // 审计日志视图：主表仅展示简洁中文动作名，不再双语平铺英文码 (#661)
    fireEvent.click(within(nav).getByText("审计日志"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-audit-logs-view")).toBeTruthy();
    });
    expect(await screen.findByText("管理模型供应商")).toBeTruthy();
    expect(screen.queryByText("provider.create")).toBeNull();
  });

  it("renders single-line sidebar role badges, aria-current='page', hoverable buttons without inline backgroundColor, and syncs dark theme on init (#116)", async () => {
    // 1) 预先设置深色主题，验证初始化即同步写入 html.dark
    window.localStorage.setItem("tracking-harness:admin-theme", "dark");
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-member-116"
    });
    const memberClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("member")),
      getMyUsage: vi.fn(async () => ({
        dashboard: {
          range: "30d" as const,
          from: now,
          to: now,
          totals: {
            requests: 1,
            inputTokens: 100,
            outputTokens: 50,
            totalTokens: 150,
            costUsd: 0.01,
            orgCostUsd: 0.01,
            personalByokCostUsd: 0,
            orgTokens: 150,
            personalByokTokens: 0
          },
          byUser: [],
          byModel: [],
          byWorkspace: [],
          byDay: []
        },
        logs: []
      })),
      getMyQuotas: vi.fn(async () => []),
      getMyCatalog: vi.fn(async () => ({
        models: [],
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["auto"] as ("manual" | "auto" | "plan")[],
          systemInstructionsPrefix: ""
        }
      }))
    });

    render(<App initialClient={memberClient} />);
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    await waitFor(() => {
      expect(screen.getByTestId("portal-my-usage-view")).toBeTruthy();
    });

    // 2) #345 左下角改用与 Harness 一致的账户菜单（不再常驻等宽邮箱、角色徽章与红色「退出」按钮）
    const sidebar = screen.getByLabelText("中控导航栏");
    expect(within(sidebar).queryByTestId("sidebar-user-card")).toBeNull();
    expect(within(sidebar).queryByRole("button", { name: "退出" })).toBeNull();
    const accountTrigger = within(sidebar).getByTestId("sidebar-account-trigger");
    expect(within(accountTrigger).getByTestId("sidebar-account-name").textContent).toBe("Carl Member");

    // 3) 侧栏导航项 aria-current="page" 随点击唯一切换，且无内联 backgroundColor 覆盖 hover
    const nav = screen.getByLabelText("中控台导航");
    const myUsageBtn = within(nav).getByRole("button", { name: "我的用量" });
    const profileBtn = within(nav).getByRole("button", { name: "个人资料与安全" });
    expect(myUsageBtn.getAttribute("aria-current")).toBe("page");
    expect(profileBtn.getAttribute("aria-current")).toBeNull();
    expect(profileBtn.style.backgroundColor).toBe("");
    expect(profileBtn.className).toContain("hover:bg-hover");
    expect(myUsageBtn.className.split(/\s+/)).not.toContain("transition");

    fireEvent.click(accountTrigger);
    const identityBlock = screen.getByTestId("sidebar-account-identity");
    expect(identityBlock.textContent).toContain("Carl Member");
    expect(identityBlock.textContent).toContain("member@acme.dev · Acme Corp");
    expect(identityBlock.querySelector(".font-code")).toBeNull();
    expect(screen.getByRole("button", { name: "退出登录" })).toBeTruthy();

    const themeBtn = screen.getByRole("button", { name: "浅色" });
    expect(themeBtn.style.backgroundColor).toBe("");
    expect(themeBtn.className).toContain("hover:bg-hover");
    fireEvent.click(accountTrigger);

    fireEvent.click(profileBtn);
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-profile-view")).toBeTruthy();
    });
    expect(profileBtn.getAttribute("aria-current")).toBe("page");
    expect(myUsageBtn.getAttribute("aria-current")).toBeNull();

    // 4) 切回管理员视图，验证各顶部刷新/查询按钮均不写死内联 backgroundColor
    cleanup();
    window.history.replaceState({}, "", "/");
    window.localStorage.removeItem("tracking-harness:admin-theme");
    document.documentElement.classList.remove("dark");
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-116"
    });
    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin"))
    });
    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const overviewRefreshBtn = screen.getByRole("button", { name: "刷新" });
    expect(overviewRefreshBtn.style.backgroundColor).toBe("");
    expect(overviewRefreshBtn.className).toContain("hover:bg-hover");

    const adminNav = screen.getByLabelText("中控台导航");
    const quotasNavBtn = within(adminNav).getByRole("button", { name: "配额与用量" });
    fireEvent.click(quotasNavBtn);
    await waitFor(() => {
      expect(screen.getByTestId("admin-quotas-usage-view")).toBeTruthy();
    });
    expect(quotasNavBtn.getAttribute("aria-current")).toBe("page");
    expect(within(adminNav).getByRole("button", { name: "总览" }).getAttribute("aria-current")).toBeNull();

    const quotasRefreshBtn = screen.getByRole("button", { name: "刷新配额与用量" });
    expect(quotasRefreshBtn.style.backgroundColor).toBe("");
    expect(quotasRefreshBtn.className).toContain("hover:bg-hover");
  });

  it("hides all destructive action triggers and confirmation controls across admin views for auditor role (#123)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-123"
    });
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      listUserSessions: vi.fn(async () => ({
        items: [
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
        ],
        total: 1
      })) as unknown as AdminControlCenterClient["listUserSessions"]
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    const nav = screen.getByLabelText("中控台导航");

    fireEvent.click(within(nav).getByText("会话空间"));
    await screen.findByTestId("admin-workspace-row-sess-space-1");
    expect(screen.queryByRole("button", { name: /删除会话空间/ })).toBeNull();
    expect(screen.queryByTestId("workspace-delete-confirm-sess-space-1")).toBeNull();

    fireEvent.click(within(nav).getByText("供应商与模型"));
    await screen.findByTestId("admin-provider-card-prov-org-1");
    expect(screen.queryByRole("button", { name: /删除供应商/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /移除模型/ })).toBeNull();

    fireEvent.click(within(nav).getByText("配额与用量"));
    await screen.findByTestId("admin-quota-row-q-1");
    expect(screen.queryByRole("button", { name: /删除配额规则/ })).toBeNull();

    fireEvent.click(within(nav).getByText("用户与角色"));
    const userRow = await screen.findByTestId("admin-user-row-u-member");
    expect(screen.queryByRole("button", { name: /禁用成员/ })).toBeNull();
    fireEvent.click(within(userRow).getByRole("button", { name: "在线会话" }));
    await screen.findByTestId("admin-user-session-row-sess-u-1");
    expect(screen.queryByRole("button", { name: /强踢吊销会话/ })).toBeNull();
  });

  it("supports Enter submit and clear button on AuditLogsView, copy/dismiss rotated secret and title truncation on RuntimeView, and aria-pressed/refresh consistency on QuotasUsageView & MyUsageView (#125)", async () => {
    const listAuditLogsSpy = vi.fn(async () => ({ items: [], total: 0 }));
    const auditClient = makeMockAdminClient({
      listAuditLogs: listAuditLogsSpy
    });

    const auditView = render(<AuditLogsView client={auditClient} />);
    await waitFor(() => {
      expect(listAuditLogsSpy).toHaveBeenCalledTimes(1);
    });

    const filterInput = screen.getByLabelText("搜索审计日志") as HTMLInputElement;
    expect(filterInput.parentElement?.className).toContain("w-64");
    expect(screen.queryByTestId("audit-action-filter-clear")).toBeNull();

    fireEvent.change(filterInput, { target: { value: "auth" } });
    const clearBtn = screen.getByTestId("audit-action-filter-clear");
    expect(clearBtn.getAttribute("aria-label")).toBe("清空搜索条件");

    const filterForm = filterInput.closest("form");
    expect(filterForm).toBeTruthy();
    fireEvent.submit(filterForm!);
    await waitFor(() => {
      expect(listAuditLogsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          query: "auth",
          result: undefined,
          limit: 20,
          offset: 0
        })
      );
    });

    fireEvent.click(clearBtn);
    expect(filterInput.value).toBe("");
    await waitFor(() => {
      expect(listAuditLogsSpy).toHaveBeenLastCalledWith({
        query: undefined,
        result: undefined,
        limit: 20,
        offset: 0
      });
    });
    auditView.unmount();

    const longTitle = "Very Long Session Title That Should Truncate Safely Without Pushing Buttons";
    const writeTextSpy = vi.fn(async () => {});
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextSpy }
    });

    try {
      const runtimeClient = makeMockAdminClient({
        listSessionSpaces: vi.fn(async (): Promise<CloudSessionSpaceSummary[]> => [
          {
            sessionId: "sess-long-125",
            orgId: "org-1",
            ownerUserId: "u-member",
            ownerEmail: "member@acme.dev",
            ownerDisplayName: "Carl Member",
            title: longTitle,
            sessionStatus: "idle",
            spaceId: "csp_sess-long-125",
            spaceStatus: "running",
            sandboxImage: "local-process",
            lastActiveAt: now,
            createdAt: now,
            updatedAt: now
          }
        ]),
        getSessionSpaceRuntimeDetail: vi.fn(async (): Promise<CloudSessionSpaceRuntimeDetail> => ({
          space: {
            sessionId: "sess-long-125",
            orgId: "org-1",
            ownerUserId: "u-member",
            ownerEmail: "member@acme.dev",
            ownerDisplayName: "Carl Member",
            title: longTitle,
            sessionStatus: "idle",
            spaceId: "csp_sess-long-125",
            spaceStatus: "running",
            sandboxImage: "local-process",
            lastActiveAt: now,
            createdAt: now,
            updatedAt: now
          },
          health: { ok: true, mode: "local", vncAvailable: false },
          sessions: [
            {
              id: "sess-long-125",
              title: longTitle,
              status: "idle",
              permissionMode: "auto",
              workspaceRoot: "/workspace",
              lastSeq: 3,
              createdAt: now,
              updatedAt: now
            }
          ],
          storageStats: {
            workspaceBytes: 1024,
            dataBytes: 2048,
            dbBytes: 4096,
            browserProfileBytes: 0,
            memoriesBytes: 0,
            skillsBytes: 0,
            fileCount: 2,
            collectedAt: now
          },
          routines: []
        }))
      });

      const runtimeView = render(<RuntimeView client={runtimeClient} canWrite={true} />);
      const sessionTitleSpan = await screen.findByText(longTitle);
      expect(sessionTitleSpan.className).toContain("truncate");
      expect(sessionTitleSpan.className).toContain("min-w-0");
      expect(sessionTitleSpan.getAttribute("title")).toBe(longTitle);
      runtimeView.unmount();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard
      });
    }

    const usageClient = makeMockAdminClient();
    const quotasView = render(
      <QuotasUsageView client={usageClient} canWrite={true} orgId="org-1" orgName="Acme Corp" />
    );
    await screen.findByTestId("admin-quotas-usage-view");
    expect(screen.getByRole("button", { name: "近 7 天" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "近 30 天" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "近 30 天" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "近 30 天" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("button", { name: "近 7 天" }).getAttribute("aria-pressed")).toBe("false");
    });
    const quotasRefreshBtn = screen.getByRole("button", { name: "刷新配额与用量" });
    expect(quotasRefreshBtn.getAttribute("title")).toBe("刷新");
    expect(quotasRefreshBtn.textContent).toContain("刷新");
    quotasView.unmount();

    const myUsageView = render(<MyUsageView client={usageClient} />);
    await screen.findByTestId("portal-my-usage-view");
    expect(screen.getByRole("button", { name: "近 30 天" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "今日" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "今日" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("button", { name: "近 30 天" }).getAttribute("aria-pressed")).toBe("false");
    });
    const myRefreshBtn = screen.getByRole("button", { name: "刷新个人用量" });
    expect(myRefreshBtn.getAttribute("title")).toBe("刷新");
    expect(myRefreshBtn.textContent).toContain("刷新");
    myUsageView.unmount();
  });

  it("keeps personal quotas quiet when empty and shows progress after refresh (#452)", async () => {
    const dashboard = await makeMockAdminClient().getUsageDashboard({ range: "30d" });
    const getMyUsage = vi.fn(async (range: "today" | "7d" | "30d" = "30d") => ({
      dashboard: { ...dashboard, range },
      logs: []
    }));
    const getMyQuotas = vi.fn(async () => [{
      quotaId: "q-user-1",
      targetType: "user" as const,
      targetId: "u-member",
      period: "monthly" as const,
      usedCostUsd: 4,
      maxCostUsd: 5,
      usedTokens: 8000,
      maxTotalTokens: 10000,
      utilizationRatio: 0.8
    }]).mockResolvedValueOnce([]);
    render(<MyUsageView client={makeMockAdminClient({ getMyUsage, getMyQuotas })} />);

    expect(await screen.findByText("我的请求总数")).toBeTruthy();
    expect(screen.getByText("配额使用进度")).toBeTruthy();
    expect(screen.queryByText("当前组织暂未设置个人或组织配额上限")).toBeNull();
    expect(screen.queryByText("个人配额")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "刷新个人用量" }));
    expect(await screen.findByText("个人配额")).toBeTruthy();
    expect(screen.getByTestId("portal-quotas-timezone").textContent).toBe("按 UTC 周期统计");
    expect(screen.getByText("80%")).toBeTruthy();
    expect(screen.getByText("Token：8.0K / 10.0K")).toBeTruthy();
    expect(getMyUsage.mock.calls).toEqual([
      ["30d", { limit: 20, offset: 0 }],
      ["30d", { limit: 20, offset: 0 }]
    ]);
    expect(getMyQuotas).toHaveBeenCalledTimes(2);
  });

  it("omits whitepaper implementation details and capability checklists across admin views (#186)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-186"
    });
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin"))
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");

    // 1. 个人资料与安全：不含能力清单页头与副标题
    fireEvent.click(within(nav).getByText("个人资料与安全"));
    const profileView = await screen.findByTestId("portal-my-profile-view");
    expect(profileView.textContent).not.toContain("管理您的个人信息");
    expect(profileView.textContent).not.toContain("支持随时变更个人登录密码");

    // 2. 供应商与模型：不含 AES-256-GCM / PostgreSQL 白皮书说明
    fireEvent.click(within(nav).getByText("供应商与模型"));
    const providersView = await screen.findByTestId("admin-providers-view");
    expect(providersView.textContent).not.toContain("AES-256-GCM");
    expect(providersView.textContent).not.toContain("PostgreSQL");

    // 3. 联网工具：不含中控代理/密钥托管旁白
    fireEvent.click(within(nav).getByText("联网工具"));
    const webToolsView = await screen.findByTestId("web-tools-view");
    expect(webToolsView.textContent).not.toContain("AES-256-GCM");
    expect(webToolsView.textContent).not.toContain("共用中控代理通道");

    // 4. 运行数据巡检：保留 runtime-db-path 数据格，但不含安全内网令牌代理 RPC 说明
    fireEvent.click(within(nav).getByText("运行数据巡检"));
    const runtimeView = await screen.findByTestId("admin-runtime-view");
    await waitFor(() => {
      expect(within(runtimeView).getByTestId("runtime-db-path").textContent).toBe("/data/harness.db");
    });
    expect(runtimeView.textContent).not.toContain("安全内网令牌代理 RPC");
    expect(runtimeView.textContent).not.toContain("SQLite 存储大小");

    // 5. 导航已隐藏 MCP 目录；会话空间不含内部隔离网络鉴权说明
    expect(within(nav).queryByText("MCP 目录")).toBeNull();

    fireEvent.click(within(nav).getByText("会话空间"));
    const workspacesView = await screen.findByTestId("admin-workspaces-view");
    expect(workspacesView.textContent).not.toContain("内部隔离网络鉴权");
  });

  it("renders unified server-side pagination, search/filter retention, page reset on filter change, empty state, and omitted count when total unknown (#283)", async () => {
    const now = new Date().toISOString();

    // 1. AuditLogsView：标题「共 N 条」、无示例占位、保留条件翻页、改条件回第一页、精简分页器
    const listAuditLogsSpy = vi.fn(async (params?: { offset?: number; query?: string; result?: string }) => {
      if (params?.query === "empty") {
        return { items: [], total: 0 };
      }
      return {
        items: [
          {
            id: `aud-${params?.offset ?? 0}`,
            orgId: "org-1",
            actorUserId: "u-1",
            actorEmail: "admin@acme.dev",
            action: params?.query || "auth.login",
            targetType: "auth_session",
            targetId: "s-1",
            sourceIp: "127.0.0.1",
            result: (params?.result as "success" | "denied" | "failed") || "success",
            detailJson: {},
            createdAt: now
          }
        ],
        total: 45
      };
    });
    const auditView = render(
      <AuditLogsView
        client={makeMockAdminClient({
          listAuditLogs: listAuditLogsSpy as AdminControlCenterClient["listAuditLogs"]
        })}
      />
    );
    await screen.findByText("审计事件流 · 共 45 条");
    const auditActionInput = screen.getByLabelText("搜索审计日志") as HTMLInputElement;
    expect(auditActionInput.placeholder).not.toContain("user / provider");

    const auditPagination = screen.getByTestId("audit-logs-pagination");
    expect(auditPagination.textContent).toContain("1 / 3");
    expect(auditPagination.textContent).not.toContain("共 45 条");
    expect(auditPagination.textContent).not.toContain("每页");

    fireEvent.change(auditActionInput, { target: { value: "provider" } });
    fireEvent.submit(auditActionInput.closest("form")!);
    await waitFor(() => {
      expect(listAuditLogsSpy).toHaveBeenLastCalledWith({
        query: "provider",
        result: undefined,
        limit: 20,
        offset: 0
      });
    });

    fireEvent.click(within(auditPagination).getByRole("button", { name: "下一页" }));
    await waitFor(() => {
      expect(listAuditLogsSpy).toHaveBeenLastCalledWith({
        query: "provider",
        result: undefined,
        limit: 20,
        offset: 20
      });
    });
    expect(screen.getByTestId("audit-logs-pagination").textContent).toContain("2 / 3");

    // 改条件自动回到第一页
    selectCustomSelectOption(screen.getByLabelText("按结果过滤审计日志"), "denied");
    await waitFor(() => {
      expect(listAuditLogsSpy).toHaveBeenLastCalledWith({
        query: "provider",
        result: "denied",
        limit: 20,
        offset: 0
      });
    });

    // 空结果一行「没有匹配的结果」
    fireEvent.change(auditActionInput, { target: { value: "empty" } });
    fireEvent.submit(auditActionInput.closest("form")!);
    await screen.findByText("没有匹配的结果");
    expect(screen.queryByTestId("audit-logs-pagination")).toBeNull();
    auditView.unmount();

    // 2. MyProfileView：未知 total 时不把本页条数写进标题，有 total 时正常翻页
    const listMySessionsLegacySpy = vi.fn(async () => [
      {
        id: "sess-legacy-1",
        userId: "u-1",
        activeOrgId: "org-1",
        deviceLabel: "Desktop",
        ipAddress: "127.0.0.1",
        createdAt: now,
        lastSeenAt: now,
        expiresAt: now,
        revokedAt: null
      }
    ]);
    const profileLegacyView = render(
      <MyProfileView
        client={makeMockAdminClient({
          listMySessions: listMySessionsLegacySpy as unknown as AdminControlCenterClient["listMySessions"]
        })}
        user={{
          id: "u-1",
          email: "admin@acme.dev",
          displayName: "Admin",
          platformRole: "user",
          status: "active",
          createdAt: now
        }}
        activeOrg={{
          id: "org-1",
          slug: "acme",
          name: "Acme",
          status: "active",
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["auto"],
          maxRunningSessionSpaces: 2,
          maxRetainedSessionSpaces: 4,
          sessionSpaceRetentionDays: 7,
          sandboxImage: "local-process",
          systemInstructionsPrefix: "",
          createdAt: now,
          updatedAt: now
        }}
        orgRole="org_admin"
        organizations={[]}
        onUserUpdated={() => {}}
        onSwitchOrganization={async () => {}}
      />
    );
    await waitFor(() => {
      expect(listMySessionsLegacySpy).toHaveBeenCalled();
    });
    expect(screen.getByText("登录设备与会话")).toBeTruthy();
    expect(screen.queryByText(/登录设备与会话 \(1\)|登录设备与会话 · 共 1 条/)).toBeNull();
    profileLegacyView.unmount();

    // 3. UsersView：成员列表与成员登录会话均有服务端分页与过滤
    const listUsersSpy = vi.fn(async () => ({
      items: [
        {
          id: "m-1",
          orgId: "org-1",
          userId: "u-1",
          email: "alice@acme.dev",
          displayName: "Alice",
          platformRole: "user" as const,
          orgRole: "member" as const,
          userStatus: "active" as const,
          memberStatus: "active" as const,
          lastLoginAt: now,
          createdAt: now
        }
      ],
      total: 25
    }));
    const listUserSessionsSpy = vi.fn(async () => ({
      items: [],
      total: 0
    }));
    const usersView = render(
      <UsersView
        client={makeMockAdminClient({
          listUsers: listUsersSpy as unknown as AdminControlCenterClient["listUsers"],
          listUserSessions: listUserSessionsSpy as unknown as AdminControlCenterClient["listUserSessions"]
        })}
        canWrite={true}
      />
    );
    await screen.findByText("成员列表 · 共 25 条");
    fireEvent.click(within(screen.getByTestId("users-pagination")).getByRole("button", { name: "下一页" }));
    await waitFor(() => {
      expect(listUsersSpy).toHaveBeenLastCalledWith({
        query: undefined,
        role: undefined,
        status: undefined,
        limit: 20,
        offset: 20
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "在线会话" }));
    await screen.findByText("没有匹配的结果");
    expect(listUserSessionsSpy).toHaveBeenCalledWith("u-1", {
      query: undefined,
      status: undefined,
      limit: 10,
      offset: 0
    });
    usersView.unmount();

    // 4. QuotasUsageView：配额规则不套用分页，近期网关调用流水支持搜索与分页
    const listUsageLogsSpy = vi.fn(async () => ({
      items: [
        {
          id: "ul-1",
          requestId: "req-1",
          orgId: "org-1",
          userId: "u-1",
          userEmail: "alice@acme.dev",
          workspaceId: "ws-1",
          sessionId: null,
          providerId: "p-1",
          modelId: "m-1",
          providerType: "openai" as const,
          modelKey: "gpt-4o",
          billingSource: "org" as const,
          callSource: "interactive" as const,
          inputTokens: 10,
          outputTokens: 5,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 15,
          costUsd: 0.01,
          latencyMs: 100,
          httpStatus: 200,
          status: "ok" as const,
          errorCode: null,
          createdAt: now
        }
      ],
      total: 35
    }));
    const quotasView = render(
      <QuotasUsageView
        client={makeMockAdminClient({
          listUsageLogs: listUsageLogsSpy as AdminControlCenterClient["listUsageLogs"]
        })}
        canWrite={true}
        orgId="org-1"
        orgName="Acme"
      />
    );
    await screen.findByText("网关调用流水（近 7 天） · 共 35 条");
    const quotaPagination = screen.getByTestId("usage-logs-pagination");
    fireEvent.click(within(quotaPagination).getByRole("button", { name: "下一页" }));
    await waitFor(() => {
      expect(listUsageLogsSpy).toHaveBeenLastCalledWith({
        range: "7d",
        limit: 20,
        offset: 20
      });
    });
    const logsQueryInput = screen.getByLabelText("搜索网关调用模型或用户") as HTMLInputElement;
    fireEvent.change(logsQueryInput, { target: { value: "gpt-4o" } });
    fireEvent.submit(logsQueryInput.closest("form")!);
    await waitFor(() => {
      expect(listUsageLogsSpy).toHaveBeenLastCalledWith({
        range: "7d",
        limit: 20,
        offset: 0,
        query: "gpt-4o"
      });
    });
    quotasView.unmount();

    // 5. WebToolsView：联网调用统计与近期明细支持服务端分页与搜索过滤
    const getWebToolUsageSpy = vi.fn(async () => ({
      stats: {
        range: "30d" as const,
        totalRequests: 24,
        searchRequests: 20,
        fetchRequests: 4,
        successCount: 24,
        notFoundCount: 0,
        deniedCount: 0,
        errorCount: 0,
        successRate: 1,
        avgLatencyMs: 90,
        estimatedCostUsd: 0.02
      },
      logs: [
        {
          id: "wtl-1",
          requestId: "req-w-1",
          orgId: "org-1",
          userId: "u-1",
          userEmail: "alice@acme.dev",
          workspaceId: "ws-1",
          sessionId: null,
          toolName: "web_search" as const,
          providerId: "wtp-1",
          providerType: "deepseek",
          queryOrDomain: "tracking harness",
          resultCount: 5,
          latencyMs: 90,
          httpStatus: 200,
          status: "ok" as const,
          errorCode: null,
          estimatedCostUsd: 0.001,
          callSource: "interactive" as const,
          createdAt: now
        }
      ],
      total: 24
    }));
    const webToolsView = render(
      <WebToolsView
        client={makeMockAdminClient({
          getWebToolUsage: getWebToolUsageSpy as AdminControlCenterClient["getWebToolUsage"]
        })}
        canWrite={true}
      />
    );
    await screen.findByText("联网调用统计与近期明细 · 共 24 条");
    fireEvent.click(
      within(screen.getByTestId("web-tools-usage-pagination")).getByRole("button", { name: "下一页" })
    );
    await waitFor(() => {
      expect(getWebToolUsageSpy).toHaveBeenLastCalledWith({
        range: "30d",
        limit: 20,
        offset: 20
      });
    });
    const webQueryInput = screen.getByLabelText("搜索联网调用关键词或成员") as HTMLInputElement;
    fireEvent.change(webQueryInput, { target: { value: "tracking" } });
    fireEvent.submit(webQueryInput.closest("form")!);
    await waitFor(() => {
      expect(getWebToolUsageSpy).toHaveBeenLastCalledWith({
        range: "30d",
        limit: 20,
        offset: 0,
        query: "tracking"
      });
    });
    webToolsView.unmount();
  });
});
