// @vitest-environment happy-dom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MCP_SECURITY_POLICY,
  type AdminOverviewStats,
  type AuditLogRecord,
  type AuthTokensResponse,
  type ControlModelSummary,
  type ControlProviderSummary,
  type ModelCatalogEntry,
  type ModelCatalogResponse,
  type OrgMcpCatalogItem,
  type OrganizationSummary,
  type OrgMemberSummary,
  type QuotaRule,
  type UsageDashboardStats,
  type UsageLogRecord,
  type WorkspaceRuntimeDetail,
  type WorkspaceSummary
} from "@tracking-harness/protocol";
import {
  AdminControlCenterClient,
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "../api/admin-client.js";
import { App } from "../App.js";

const now = "2026-11-23T08:00:00.000Z";

function makeOrg(): OrganizationSummary {
  return {
    id: "org-1",
    slug: "acme",
    name: "Acme Corp",
    status: "active",
    defaultPermissionMode: "auto",
    allowedPermissionModes: ["ask", "auto", "plan"],
    maxSandboxes: 20,
    maxRunningSandboxes: 10,
    sandboxImage: "tracking-harness-sandbox:latest",
    systemInstructionsPrefix: "Follow corporate policy.",
    createdAt: now,
    updatedAt: now
  };
}

function makeTokens(orgRole: "org_admin" | "auditor" | "member"): AuthTokensResponse {
  return {
    accessToken: `access-${orgRole}`,
    refreshToken: `refresh-${orgRole}`,
    expiresInSec: 900,
    user: {
      id: `u-${orgRole}`,
      email: `${orgRole}@acme.dev`,
      displayName: orgRole === "org_admin" ? "Alice Admin" : orgRole === "auditor" ? "Bob Auditor" : "Carl Member",
      platformRole: "user",
      status: "active",
      createdAt: now
    },
    activeOrg: makeOrg(),
    orgRole,
    organizations: [
      {
        orgId: "org-1",
        orgSlug: "acme",
        orgName: "Acme Corp",
        role: orgRole
      }
    ]
  };
}

function makeMockAdminClient(overrides: Partial<AdminControlCenterClient> = {}): AdminControlCenterClient {
  const client = new AdminControlCenterClient("http://127.0.0.1:17721");
  const overview: AdminOverviewStats = {
    activeUsers: 5,
    totalUsers: 6,
    activeLoginSessions: 4,
    totalWorkspaces: 8,
    runningSandboxes: 3,
    errorSandboxes: 0,
    todayUsage: {
      requests: 18,
      inputTokens: 12000,
      outputTokens: 3000,
      totalTokens: 15000,
      costUsd: 0.42,
      orgCostUsd: 0.35,
      personalByokCostUsd: 0.07,
      orgTokens: 12000,
      personalByokTokens: 3000
    },
    monthUsage: {
      requests: 220,
      inputTokens: 150000,
      outputTokens: 50000,
      totalTokens: 200000,
      costUsd: 6.5,
      orgCostUsd: 5.5,
      personalByokCostUsd: 1.0,
      orgTokens: 170000,
      personalByokTokens: 30000
    },
    modelHealth: [
      {
        modelId: "m-1",
        label: "GPT-4o Enterprise",
        providerType: "openai",
        requests: 18,
        errorCount: 0,
        successRate: 1,
        avgLatencyMs: 620
      }
    ],
    quotaWarnings: [
      {
        quotaId: "q-1",
        targetType: "org",
        targetId: "org-1",
        targetLabel: "Acme Corp",
        period: "monthly",
        usedCostUsd: 85,
        maxCostUsd: 100,
        usedTokens: 170000,
        maxTotalTokens: null,
        utilizationRatio: 0.85
      }
    ]
  };

  const members: OrgMemberSummary[] = [
    {
      id: "mem-1",
      orgId: "org-1",
      userId: "u-org_admin",
      email: "org_admin@acme.dev",
      displayName: "Alice Admin",
      platformRole: "platform_admin",
      orgRole: "org_admin",
      userStatus: "active",
      memberStatus: "active",
      createdAt: now
    },
    {
      id: "mem-2",
      orgId: "org-1",
      userId: "u-member",
      email: "member@acme.dev",
      displayName: "Carl Member",
      platformRole: "user",
      orgRole: "member",
      userStatus: "active",
      memberStatus: "active",
      createdAt: now
    }
  ];

  const workspaces: WorkspaceSummary[] = [
    {
      id: "ws-1",
      orgId: "org-1",
      ownerUserId: "u-member",
      ownerEmail: "member@acme.dev",
      ownerDisplayName: "Carl Member",
      name: "Default Workspace",
      status: "active",
      sandboxStatus: "running",
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now
    }
  ];

  const providers: ControlProviderSummary[] = [
    {
      id: "prov-org-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      name: "Enterprise OpenAI",
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKeyMasked: "sk-****org1",
      hasApiKey: true,
      enabled: true,
      createdAt: now,
      updatedAt: now
    }
  ];

  const models: ControlModelSummary[] = [
    {
      id: "m-1",
      providerId: "prov-org-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      providerType: "openai",
      providerName: "Enterprise OpenAI",
      modelKey: "gpt-4o",
      label: "GPT-4o Enterprise",
      enabled: true,
      reasoningEffort: "high",
      contextWindowTokens: 128000,
      maxOutputTokens: 16384,
      temperature: 0.2,
      fallbackModelIds: [],
      inputPricePerMtok: 2.5,
      outputPricePerMtok: 10,
      currency: "USD",
      visibility: "org_all",
      createdAt: now,
      updatedAt: now
    }
  ];

  const quotas: QuotaRule[] = [
    {
      id: "q-1",
      orgId: "org-1",
      targetType: "org",
      targetId: "org-1",
      period: "monthly",
      maxCostUsd: 100,
      maxTotalTokens: null,
      enabled: true,
      createdAt: now,
      updatedAt: now
    }
  ];

  const dashboard: UsageDashboardStats = {
    range: "7d",
    from: now,
    to: now,
    totals: overview.monthUsage,
    byUser: [],
    byModel: [],
    byWorkspace: [],
    byDay: []
  };

  const usageLogs: UsageLogRecord[] = [
    {
      id: "ul-1",
      requestId: "req-1",
      orgId: "org-1",
      userId: "u-member",
      userEmail: "member@acme.dev",
      workspaceId: "ws-1",
      providerId: "prov-org-1",
      modelId: "m-1",
      providerType: "openai",
      modelKey: "gpt-4o",
      billingSource: "org",
      callSource: "interactive",
      inputTokens: 1000,
      outputTokens: 500,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 1500,
      costUsd: 0.0075,
      latencyMs: 520,
      httpStatus: 200,
      status: "ok",
      createdAt: now
    }
  ];

  const runtimeDetail: WorkspaceRuntimeDetail = {
    workspace: workspaces[0]!,
    health: { ok: true, mode: "sandbox", vncAvailable: true },
    sessions: [
      {
        id: "sess-1",
        title: "Investigate Auth",
        status: "idle",
        workbenchMode: "cowork",
        permissionMode: "auto",
        workspaceRoot: "/workspace",
        lastSeq: 6,
        createdAt: now,
        updatedAt: now
      }
    ],
    routines: [],
    storageStats: {
      workspaceBytes: 1048576,
      dataBytes: 2097152,
      dbBytes: 524288,
      browserProfileBytes: 0,
      memoriesBytes: 4096,
      skillsBytes: 2048,
      fileCount: 12,
      collectedAt: now
    }
  };

  const auditLogs: AuditLogRecord[] = [
    {
      id: "aud-1",
      orgId: "org-1",
      actorUserId: "u-org_admin",
      actorEmail: "org_admin@acme.dev",
      action: "provider.create",
      targetType: "provider",
      targetId: "prov-org-1",
      sourceIp: "127.0.0.1",
      result: "success",
      detailJson: { scope: "org" },
      createdAt: now
    }
  ];

  const catalogEntries: ModelCatalogEntry[] = [
    {
      id: "anthropic/claude-sonnet-4-5",
      vendor: "anthropic",
      vendorName: "Anthropic",
      modelKey: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      aliases: [],
      suggestedProviderTypes: ["anthropic", "openai"],
      supportsVision: true,
      inputModalities: ["text", "image"],
      contextWindowTokens: 200_000,
      maxOutputTokens: 64_000,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "high",
      inputPricePerMtok: 3,
      outputPricePerMtok: 15,
      source: "builtin",
      updatedAt: now
    }
  ];

  const catalogResponse: ModelCatalogResponse = {
    items: catalogEntries,
    total: catalogEntries.length,
    vendors: [{ id: "anthropic", name: "Anthropic", count: 1 }],
    syncStatus: {
      lastSyncedAt: null,
      status: "idle",
      totalModels: 1,
      sources: []
    }
  };

  Object.assign(client, {
    getAuthStatus: vi.fn(async () => ({
      initialized: true,
      oidcEnabled: false,
      registrationAllowed: false
    })),
    getOverview: vi.fn(async () => overview),
    getOrganization: vi.fn(async () => makeOrg()),
    listUsers: vi.fn(async () => members),
    listWorkspaces: vi.fn(async () => workspaces),
    listProviders: vi.fn(async () => providers),
    listModels: vi.fn(async () => models),
    listModelCatalog: vi.fn(async () => catalogResponse),
    syncModelCatalog: vi.fn(async () => ({
      syncStatus: {
        lastSyncedAt: now,
        status: "ok" as const,
        totalModels: 1,
        sources: []
      },
      total: 1
    })),
    createProvider: vi.fn(async (input) => ({
      id: "prov-org-new",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org" as const,
      name: input.name,
      type: input.type,
      baseUrl: input.baseUrl ?? null,
      apiKeyMasked: "sk-****new1",
      hasApiKey: true,
      enabled: true,
      createdAt: now,
      updatedAt: now
    })),
    checkProvider: vi.fn(async () => ({ ok: true, latencyMs: 112 })),
    updateOrganization: vi.fn(async (patch) => ({
      ...makeOrg(),
      ...patch,
      mcpPolicy: patch.mcpPolicy ?? DEFAULT_MCP_SECURITY_POLICY
    })),
    listOrgMcpCatalog: vi.fn(async () => [] as OrgMcpCatalogItem[]),
    upsertOrgMcpCatalogItem: vi.fn(async (input) => ({
      id: input.id ?? "org_mcp_new",
      orgId: "org-1",
      name: input.name,
      description: input.description ?? "",
      category: input.category ?? "custom",
      transport: input.transport,
      command: input.command ?? null,
      args: input.args ?? [],
      env: input.env ?? {},
      secretEnvKeys: input.secretEnvKeys ?? [],
      url: input.url ?? null,
      headers: input.headers ?? {},
      secretHeaderKeys: input.secretHeaderKeys ?? [],
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now
    })),
    deleteOrgMcpCatalogItem: vi.fn(async () => ({ deleted: true })),
    listQuotas: vi.fn(async () => quotas),
    getUsageDashboard: vi.fn(async () => dashboard),
    listUsageLogs: vi.fn(async () => ({ items: usageLogs, total: usageLogs.length })),
    getWorkspaceRuntimeDetail: vi.fn(async () => runtimeDetail),
    listAuditLogs: vi.fn(async () => ({ items: auditLogs, total: auditLogs.length })),
    logout: vi.fn(async () => ({ ok: true })),
    ...overrides
  });

  return client;
}

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  delete (window as unknown as { __CONTROL_CENTER_URL__?: string }).__CONTROL_CENTER_URL__;
  window.history.replaceState({}, "", "/");
  window.localStorage.removeItem("tracking-harness:admin-theme");
  document.documentElement.classList.remove("dark");
  savePersistedAdminSession(null);
});

describe("apps/admin Control Center Console", () => {
  it("hides Control Center URL field and role subtitle on login view and reads frontend config", async () => {
    expect(resolveDefaultAdminControlCenterUrl()).toMatch(/^https?:\/\/[^/]+:17721$/);

    vi.stubEnv("VITE_CONTROL_CENTER_URL", "http://127.0.0.1:14491");
    expect(resolveDefaultAdminControlCenterUrl()).toBe("http://127.0.0.1:14491");

    (window as unknown as { __CONTROL_CENTER_URL__?: string }).__CONTROL_CENTER_URL__ =
      "http://127.0.0.1:14492/";
    expect(resolveDefaultAdminControlCenterUrl()).toBe("http://127.0.0.1:14492");

    const mockClient = makeMockAdminClient();
    const setBaseUrlSpy = vi.spyOn(mockClient, "setBaseUrl");

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-login-view")).toBeTruthy();
      expect(screen.getByText("Tracking Harness 中控中心")).toBeTruthy();
    });

    expect(screen.queryByLabelText("Control Center URL")).toBeNull();
    expect(screen.queryByText("中控服务地址 (Control Center URL)")).toBeNull();
    expect(screen.queryByText("仅限组织管理员或只读审计员登录治理。")).toBeNull();
    expect(setBaseUrlSpy).toHaveBeenCalledWith("http://127.0.0.1:14492");
  });

  it("clears stale session when persisted controlCenterUrl differs from frontend config", async () => {
    vi.stubEnv("VITE_CONTROL_CENTER_URL", "http://127.0.0.1:14495");
    savePersistedAdminSession({
      controlCenterUrl: "http://127.0.0.1:19999",
      refreshToken: "rt-stale"
    });
    const refreshSpy = vi.fn(async () => makeTokens("org_admin"));
    const mockClient = makeMockAdminClient({
      refreshWithToken: refreshSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-login-view")).toBeTruthy();
    });
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it("shows retry button when auth status probe fails", async () => {
    const getAuthStatusSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error("Control Center unreachable"))
      .mockResolvedValueOnce({
        initialized: true,
        oidcEnabled: false,
        registrationAllowed: false
      });
    const mockClient = makeMockAdminClient({
      getAuthStatus: getAuthStatusSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Control Center unreachable");
    });

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(getAuthStatusSpy).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("allows member role to access personal portal (usage, profile, workspaces) without calling admin APIs", async () => {
    const getOverviewSpy = vi.fn(async () => ({}) as AdminOverviewStats);
    const updateProfileSpy = vi.fn(async ({ displayName }: { displayName: string }) => ({
      ...makeTokens("member").user,
      displayName
    }));
    const revokeMySessionSpy = vi.fn(async () => ({ revoked: true }));
    const listMySessionsSpy = vi.fn(async () => [
      {
        id: "sess-portal",
        userId: "u-member",
        activeOrgId: "org-1",
        deviceLabel: "Control Center Portal",
        ipAddress: "127.0.0.1",
        createdAt: now,
        lastSeenAt: now,
        expiresAt: now
      },
      {
        id: "sess-desktop",
        userId: "u-member",
        activeOrgId: "org-1",
        deviceLabel: "Desktop (windows)",
        ipAddress: "127.0.0.1",
        createdAt: now,
        lastSeenAt: now,
        expiresAt: now
      }
    ]);

    const mockClient = makeMockAdminClient({
      getAuthStatus: vi.fn(async () => ({
        initialized: true,
        oidcEnabled: false,
        registrationAllowed: false
      })),
      login: vi.fn(async () => makeTokens("member")),
      getMe: vi.fn(async () => ({
        user: makeTokens("member").user,
        activeOrg: makeOrg(),
        orgRole: "member" as const,
        organizations: makeTokens("member").organizations,
        currentSessionId: "sess-portal"
      })),
      getOverview: getOverviewSpy,
      getMyUsage: vi.fn(async () => ({
        dashboard: {
          range: "30d" as const,
          from: now,
          to: now,
          totals: {
            requests: 12,
            inputTokens: 8000,
            outputTokens: 2000,
            totalTokens: 10000,
            costUsd: 0.25,
            orgCostUsd: 0.25,
            personalByokCostUsd: 0,
            orgTokens: 10000,
            personalByokTokens: 0
          },
          byUser: [],
          byModel: [{ key: "m-1", label: "gpt-4o", requests: 12, totalTokens: 10000, costUsd: 0.25 }],
          byWorkspace: [{ key: "ws-1", label: "Default Workspace", requests: 12, totalTokens: 10000, costUsd: 0.25 }],
          byDay: []
        },
        logs: []
      })),
      getMyQuotas: vi.fn(async () => [
        {
          quotaId: "q-user-1",
          targetType: "user" as const,
          targetId: "u-member",
          period: "monthly" as const,
          usedCostUsd: 5,
          maxCostUsd: 25,
          usedTokens: 10000,
          maxTotalTokens: 100000,
          utilizationRatio: 0.2
        }
      ]),
      listMySessions: listMySessionsSpy,
      revokeMySession: revokeMySessionSpy,
      updateMyProfile: updateProfileSpy,
      listMyWorkspaces: vi.fn(async () => [
        {
          id: "ws-1",
          orgId: "org-1",
          ownerUserId: "u-member",
          name: "My Cloud Space",
          status: "active" as const,
          sandboxStatus: "running" as const,
          lastActiveAt: now,
          createdAt: now,
          updatedAt: now
        }
      ]),
      getMyCatalog: vi.fn(async () => ({
        models: [
          {
            id: "m-1",
            providerId: "prov-org-1",
            providerName: "Enterprise OpenAI",
            providerType: "openai" as const,
            scope: "org" as const,
            modelKey: "gpt-4o",
            label: "GPT-4o Enterprise",
            enabled: true,
            reasoningEffort: "high" as const,
            contextWindowTokens: 128000,
            maxOutputTokens: 16384,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["ask", "auto", "plan"] as ("ask" | "auto" | "plan")[],
          systemInstructionsPrefix: "Follow policy."
        }
      }))
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByText("Tracking Harness 中控中心")).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "member@acme.dev" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "Str0ngPass!" } });
    fireEvent.click(screen.getByRole("button", { name: "登录中控中心" }));

    await waitFor(() => {
      expect(screen.getByTestId("portal-my-usage-view")).toBeTruthy();
    });
    expect(screen.queryByTestId("admin-forbidden-view")).toBeNull();
    expect(screen.getByText("member (普通成员)")).toBeTruthy();
    expect(getOverviewSpy).not.toHaveBeenCalled();

    const nav = screen.getByLabelText("Control Center Sections");
    expect(within(nav).queryByText("组织管理")).toBeNull();
    expect(within(nav).queryByText("总览 Overview")).toBeNull();
    expect(within(nav).getByText("我的用量")).toBeTruthy();
    expect(within(nav).getByText("个人资料与安全")).toBeTruthy();
    expect(within(nav).getByText("我的工作区与模型")).toBeTruthy();

    // 切换至个人资料与安全，修改显示名并下线桌面设备
    fireEvent.click(within(nav).getByText("个人资料与安全"));
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-profile-view")).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText("个人显示名称"), { target: { value: "Carl Updated" } });
    fireEvent.click(screen.getByRole("button", { name: "保存资料" }));
    await waitFor(() => {
      expect(updateProfileSpy).toHaveBeenCalledWith({ displayName: "Carl Updated" });
    });

    const desktopSessionRow = await screen.findByTestId("my-session-row-sess-desktop");
    fireEvent.click(within(desktopSessionRow).getByRole("button", { name: "下线" }));
    await waitFor(() => {
      expect(revokeMySessionSpy).toHaveBeenCalledWith("sess-desktop");
    });

    // 切换至我的工作区与模型
    fireEvent.click(within(nav).getByText("我的工作区与模型"));
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-resources-view")).toBeTruthy();
      expect(screen.getByText("My Cloud Space")).toBeTruthy();
      expect(screen.getByText("GPT-4o Enterprise")).toBeTruthy();
    });
  });

  it("handles /sso/authorize confirm page when already logged in and auto-authorizes on interactive login", async () => {
    const challenge = "c".repeat(43);
    window.history.replaceState(
      {},
      "",
      `/sso/authorize?client=desktop&redirect_uri=${encodeURIComponent("http://127.0.0.1:54321/auth/callback")}&code_challenge=${challenge}&code_challenge_method=S256&state=state-sso-1234`
    );

    // 1. 已登录态进入 /sso/authorize：展示一键确认页，点击确认后回跳 redirect_uri?code=...&state=...
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-member-sso"
    });
    const authorizeSsoSpy = vi.fn(async () => ({
      code: "sso_" + "9".repeat(32),
      state: "state-sso-1234",
      redirectUri: "http://127.0.0.1:54321/auth/callback",
      expiresInSec: 120
    }));
    const redirectSpy = vi.fn();

    const mockClient1 = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("member")),
      authorizeSso: authorizeSsoSpy
    });

    render(<App initialClient={mockClient1} onSsoRedirect={redirectSpy} />);
    await waitFor(() => {
      expect(screen.getByTestId("sso-authorize-confirm")).toBeTruthy();
      expect(screen.getByText("以 Carl Member 继续并授权")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("sso-confirm-authorize-btn"));
    await waitFor(() => {
      expect(authorizeSsoSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          clientType: "desktop",
          redirectUri: "http://127.0.0.1:54321/auth/callback",
          state: "state-sso-1234"
        })
      );
      expect(redirectSpy).toHaveBeenCalledWith(
        `http://127.0.0.1:54321/auth/callback?code=${"sso_" + "9".repeat(32)}&state=state-sso-1234`
      );
    });

    cleanup();
    savePersistedAdminSession(null);

    // 2. 未登录态进入 /sso/authorize：显示授权来源提示横幅，登录成功后自动签发授权码并回跳
    const autoRedirectSpy = vi.fn();
    const mockClient2 = makeMockAdminClient({
      login: vi.fn(async () => makeTokens("member")),
      authorizeSso: authorizeSsoSpy
    });

    render(<App initialClient={mockClient2} onSsoRedirect={autoRedirectSpy} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-login-sso-banner")).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "member@acme.dev" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "Str0ngPass!" } });
    fireEvent.click(screen.getByRole("button", { name: "登录并授权返回" }));

    await waitFor(() => {
      expect(autoRedirectSpy).toHaveBeenCalledWith(
        `http://127.0.0.1:54321/auth/callback?code=${"sso_" + "9".repeat(32)}&state=state-sso-1234`
      );
    });
  });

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

    const nav = screen.getByLabelText("Control Center Sections");
    expect(within(nav).queryByText("安全策略")).toBeNull();
    expect(screen.getByText("auditor (只读)")).toBeTruthy();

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

    const nav = screen.getByLabelText("Control Center Sections");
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

    // 审计日志视图
    fireEvent.click(within(nav).getByText("审计日志"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-audit-logs-view")).toBeTruthy();
    });
    expect(await screen.findByText("provider.create")).toBeTruthy();
  });

  it("displays local-process DB path, enforces webhook rotation guardrails, hides redundant archive and confirms delete (#91)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-91"
    });

    const sessionActionSpy = vi.fn(async () => ({ ok: true }));
    const rotateRoutineSecretSpy = vi.fn(async () => ({ webhookSecret: "whs_rotated_91_secret" }));

    const wsLocal: WorkspaceSummary = {
      id: "ws-local-1",
      orgId: "org-1",
      ownerUserId: "u-member",
      ownerEmail: "member@acme.dev",
      ownerDisplayName: "Carl Member",
      name: "Local Process Workspace",
      status: "active",
      sandboxStatus: "running",
      sandboxImage: "local-process",
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now
    };

    const runtimeLocal: WorkspaceRuntimeDetail = {
      workspace: wsLocal,
      health: { ok: true, mode: "local", vncAvailable: false },
      sessions: [
        {
          id: "sess-active-1",
          title: "Active Work",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/tmp/ws-local-1",
          lastSeq: 12,
          isArchived: false,
          createdAt: now,
          updatedAt: now
        },
        {
          id: "sess-archived-2",
          title: "Archived Work",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/tmp/ws-local-1",
          lastSeq: 4,
          isArchived: true,
          createdAt: now,
          updatedAt: now
        }
      ],
      routines: [
        {
          id: "rtn-morning",
          name: "E2E Morning Check",
          prompt: "Check repository health",
          webhookEnabled: false,
          enabled: true,
          workspaceId: "ws-local-1",
          lastStatus: "idle"
        },
        {
          id: "rtn-webhook",
          name: "E2E Webhook Triggered",
          prompt: "Trigger CI check",
          webhookEnabled: true,
          enabled: true,
          workspaceId: "ws-local-1",
          lastStatus: "idle"
        }
      ],
      storageStats: {
        workspaceBytes: 128000,
        dataBytes: 98304,
        dbBytes: 65536,
        browserProfileBytes: 0,
        memoriesBytes: 512,
        skillsBytes: 1024,
        fileCount: 7,
        dbPath: ".tracking-harness/harness.db",
        collectedAt: now
      }
    };

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listWorkspaces: vi.fn(async () => [wsLocal]),
      getWorkspaceRuntimeDetail: vi.fn(async () => runtimeLocal),
      sessionAction: sessionActionSpy,
      rotateRoutineSecret: rotateRoutineSecretSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("Control Center Sections");
    fireEvent.click(within(nav).getByText("运行数据巡检"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-runtime-view")).toBeTruthy();
    });

    // 1) local-process 模式路径与非零存储指标
    expect(await screen.findByTestId("runtime-db-path")).toBeTruthy();
    expect(screen.getByTestId("runtime-db-path").textContent).toBe(".tracking-harness/harness.db");
    expect(screen.getByTestId("runtime-db-bytes").textContent).toBe("64.0 KB");
    expect(screen.getByTestId("runtime-counts").textContent).toBe("2 / 2 / 7");

    // 2) Routines Webhook 状态徽章区分与轮换按钮隐藏
    const morningRow = screen.getByTestId("admin-routine-item-rtn-morning");
    expect(within(morningRow).getByText("Webhook 未启用")).toBeTruthy();
    expect(within(morningRow).queryByRole("button", { name: "轮换 Webhook Secret" })).toBeNull();
    expect(within(morningRow).getByText("未启用 Webhook（不可轮换密钥）")).toBeTruthy();

    const webhookRow = screen.getByTestId("admin-routine-item-rtn-webhook");
    expect(within(webhookRow).getByText("Webhook 已启用")).toBeTruthy();
    fireEvent.click(within(webhookRow).getByRole("button", { name: "轮换 Webhook Secret" }));
    expect(await screen.findByText("whs_rotated_91_secret")).toBeTruthy();
    expect(rotateRoutineSecretSpy).toHaveBeenCalledWith("ws-local-1", "rtn-webhook");

    // 3) 已归档会话不再重复显示「归档」按钮
    const activeRow = screen.getByText("Active Work").closest("div.flex.flex-wrap.items-center.justify-between") as HTMLElement;
    const archivedRow = screen.getByText("Archived Work").closest("div.flex.flex-wrap.items-center.justify-between") as HTMLElement;
    expect(within(activeRow).getByRole("button", { name: /归档/ })).toBeTruthy();
    expect(within(archivedRow).queryByRole("button", { name: /归档/ })).toBeNull();

    // 4) 删除会话必须经过内联二次确认
    fireEvent.click(within(activeRow).getByRole("button", { name: "删除会话 Active Work" }));
    expect(sessionActionSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("delete-confirm-sess-active-1")).toBeTruthy();

    // 取消后退回普通态，不执行删除
    fireEvent.click(within(activeRow).getByRole("button", { name: "取消" }));
    expect(screen.queryByTestId("delete-confirm-sess-active-1")).toBeNull();
    expect(sessionActionSpy).not.toHaveBeenCalled();

    // 再次点击删除并点击确认删除，才发起删除请求
    fireEvent.click(within(activeRow).getByRole("button", { name: "删除会话 Active Work" }));
    fireEvent.click(within(activeRow).getByRole("button", { name: "确认删除会话 Active Work" }));
    await waitFor(() => {
      expect(sessionActionSpy).toHaveBeenCalledWith("ws-local-1", "sess-active-1", "delete");
    });
  });

  it("syncs model catalog, auto-fills capabilities by linking known model, and allows manual overrides", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-catalog"
    });
    const upsertModelSpy = vi.fn(async (input) => ({
      id: "mdl-new-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org" as const,
      providerType: "openai" as const,
      providerName: "Enterprise OpenAI",
      createdAt: now,
      updatedAt: now,
      ...input,
      enabled: input.enabled ?? true,
      visibility: input.visibility ?? ("org_all" as const),
      fallbackModelIds: input.fallbackModelIds ?? [],
      inputPricePerMtok: input.inputPricePerMtok ?? 0,
      outputPricePerMtok: input.outputPricePerMtok ?? 0,
      currency: input.currency ?? "USD"
    }));
    const syncSpy = vi.fn(async () => ({
      syncStatus: {
        lastSyncedAt: now,
        status: "ok" as const,
        totalModels: 52,
        sources: []
      },
      total: 52
    }));

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      upsertModel: upsertModelSpy,
      syncModelCatalog: syncSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("Control Center Sections");
    fireEvent.click(within(nav).getByText("供应商与模型"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-providers-view")).toBeTruthy();
    });

    // 1. 触发同步知名模型库
    fireEvent.click(screen.getByRole("button", { name: "同步模型库" }));
    await waitFor(() => {
      expect(syncSpy).toHaveBeenCalledTimes(1);
    });

    // 2. 输入自定义模型 ID 并选择关联知名模型，自动带出读图、上下文与推理参数
    const addForm = screen.getByTestId("admin-add-model-form-prov-org-1");
    fireEvent.change(within(addForm).getByLabelText("Model ID for prov-org-1"), {
      target: { value: "my-proxy/claude-custom" }
    });
    fireEvent.change(within(addForm).getByLabelText("选择关联知名模型"), {
      target: { value: "anthropic/claude-sonnet-4-5" }
    });

    const visionCheckbox = within(addForm).getByLabelText("支持读图 (Vision)") as HTMLInputElement;
    const ctxInput = within(addForm).getByLabelText("最大上下文长度") as HTMLInputElement;
    expect(visionCheckbox.checked).toBe(true);
    expect(ctxInput.value).toBe("200000");

    // 3. 手动覆写最大上下文长度为 300000 后提交
    fireEvent.change(ctxInput, { target: { value: "300000" } });
    fireEvent.click(within(addForm).getByRole("button", { name: "添加模型" }));

    await waitFor(() => {
      expect(upsertModelSpy).toHaveBeenCalledTimes(1);
    });
    expect(upsertModelSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "prov-org-1",
        modelKey: "my-proxy/claude-custom",
        catalogModelId: "anthropic/claude-sonnet-4-5",
        supportsVision: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
        contextWindowTokens: 300_000
      })
    );
  });

  it("persists dark theme preference, expands audit detail JSON, and renders quota labels with USD unit and target selectors (#92)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-92"
    });
    const upsertQuotaSpy = vi.fn(async (input) => ({
      id: "q-new-92",
      orgId: "org-1",
      targetType: input.targetType,
      targetId: input.targetId,
      period: input.period,
      maxCostUsd: input.maxCostUsd ?? null,
      maxTotalTokens: input.maxTotalTokens ?? null,
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now
    }));
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      upsertQuota: upsertQuotaSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    // 1) 状态徽章与 StatCard 使用语义 CSS 变量而非硬编码浅色深字
    const roleBadge = screen.getByText("org_admin").closest("[data-status-tone]") as HTMLElement;
    expect(roleBadge.style.color).toBe("var(--status-accent-fg)");
    expect(roleBadge.style.backgroundColor).toBe("var(--status-accent-bg)");

    // 2) 切换深色主题并刷新（重挂载）校验持久化
    fireEvent.click(screen.getByRole("button", { name: "深色" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(window.localStorage.getItem("tracking-harness:admin-theme")).toBe("dark");

    cleanup();
    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(screen.getByRole("button", { name: "浅色" })).toBeTruthy();

    // 3) 配额与用量：验证全部字段可见 label、USD 单位与目标对象选择器
    const nav = screen.getByLabelText("Control Center Sections");
    fireEvent.click(within(nav).getByText("配额与用量"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-quotas-usage-view")).toBeTruthy();
    });

    const quotaForm = screen.getByTestId("quota-create-form");
    const targetTypeSelect = within(quotaForm).getByLabelText("目标维度") as HTMLSelectElement;
    const targetIdSelect = within(quotaForm).getByLabelText("目标对象") as HTMLSelectElement;
    expect(within(quotaForm).getByLabelText("周期")).toBeTruthy();
    expect(within(quotaForm).getByLabelText("费用上限 (USD)")).toBeTruthy();
    expect(within(quotaForm).getByLabelText("Token 上限")).toBeTruthy();
    expect(within(quotaForm).getByText("USD")).toBeTruthy();
    expect(targetIdSelect.options[0]?.textContent).toContain("Acme Corp");
    expect(within(screen.getByTestId("admin-quotas-usage-view")).getByText("Acme Corp")).toBeTruthy();

    // 切换为 user 与 model 维度时自动提供可读下拉选项并提交正确 ID
    fireEvent.change(targetTypeSelect, { target: { value: "user" } });
    const userTargetSelect = within(quotaForm).getByLabelText("目标对象") as HTMLSelectElement;
    expect(Array.from(userTargetSelect.options).some((o) => o.textContent?.includes("Alice Admin"))).toBe(true);

    fireEvent.change(targetTypeSelect, { target: { value: "model" } });
    const modelTargetSelect = within(quotaForm).getByLabelText("目标对象") as HTMLSelectElement;
    expect(Array.from(modelTargetSelect.options).some((o) => o.textContent?.includes("GPT-4o Enterprise"))).toBe(true);
    fireEvent.change(modelTargetSelect, { target: { value: "m-1" } });
    fireEvent.click(within(quotaForm).getByRole("button", { name: "新增配额" }));

    await waitFor(() => {
      expect(upsertQuotaSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          targetType: "model",
          targetId: "m-1",
          period: "monthly",
          maxCostUsd: 100
        })
      );
    });

    // 4) 审计日志：使用 .slim-scroll 容器、单元格完整 title 与点击展开格式化 JSON
    fireEvent.click(within(nav).getByText("审计日志"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-audit-logs-view")).toBeTruthy();
    });

    const tableContainer = await screen.findByTestId("audit-logs-table-container");
    expect(tableContainer.classList.contains("slim-scroll")).toBe(true);

    const detailToggle = screen.getByTestId("audit-detail-toggle-aud-1");
    expect(detailToggle.getAttribute("title")).toBe('{"scope":"org"}');
    expect(detailToggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(detailToggle);
    expect(detailToggle.getAttribute("aria-expanded")).toBe("true");
    const expandedRow = screen.getByTestId("audit-detail-row-aud-1");
    expect(expandedRow.textContent).toContain('"scope": "org"');
    const pre = expandedRow.querySelector("pre");
    expect(pre?.classList.contains("slim-scroll")).toBe(true);

    fireEvent.click(detailToggle);
    expect(screen.queryByTestId("audit-detail-row-aud-1")).toBeNull();
  });

  it("#103 manages org deniedTools policy in PolicyView, propagates to MyResourcesView, and allows reasoningEffort='off' in ModelMetadataEditor", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-103"
    });
    const currentOrg: OrganizationSummary = {
      ...makeOrg(),
      deniedTools: ["delete"]
    };
    const updateOrgSpy = vi.fn(async (patch: Partial<OrganizationSummary>) => ({
      ...currentOrg,
      ...patch,
      deniedTools: patch.deniedTools ?? currentOrg.deniedTools
    }));
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listMyWorkspaces: vi.fn(async () => []),
      getOrganization: vi.fn(async () => currentOrg),
      updateOrganization: updateOrgSpy as AdminControlCenterClient["updateOrganization"],
      getMyCatalog: vi.fn(async () => ({
        models: [],
        defaultModelId: undefined,
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["ask", "auto", "plan"] as OrganizationSummary["allowedPermissionModes"],
          deniedTools: ["delete", "execute"],
          systemInstructionsPrefix: "Follow corporate policy."
        }
      }))
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("Control Center Sections");
    fireEvent.click(within(nav).getByText("安全策略"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-policy-view")).toBeTruthy();
    });

    // 初始展示已有规则并允许添加自定义/通配符规则后提交
    const list = await screen.findByTestId("policy-denied-tools-list");
    expect(within(list).getByText("delete")).toBeTruthy();

    fireEvent.change(screen.getByTestId("policy-denied-tools-input"), {
      target: { value: "execute, mcp__danger_*" }
    });
    fireEvent.click(screen.getByTestId("policy-denied-tools-add-btn"));
    expect(within(screen.getByTestId("policy-denied-tools-list")).getByText("execute")).toBeTruthy();
    expect(within(screen.getByTestId("policy-denied-tools-list")).getByText("mcp__danger_*")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "保存组织策略" }));
    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          deniedTools: ["delete", "execute", "mcp__danger_*"]
        })
      );
    });

    // 我的工作区与模型视图展示组织强制禁用工具
    fireEvent.click(within(nav).getByText("我的工作区与模型"));
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-resources-view")).toBeTruthy();
    });
    const myDenied = await screen.findByTestId("my-resources-denied-tools");
    expect(within(myDenied).getByText("execute")).toBeTruthy();

    // 供应商与模型编辑区支持将默认推理强度设为 off（快速模式）
    fireEvent.click(within(nav).getByText("供应商与模型"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-providers-view")).toBeTruthy();
    });
    const addForm = await screen.findByTestId("admin-add-model-form-prov-org-1");
    const reasoningToggle = within(addForm).getByLabelText("支持推理 (Reasoning)") as HTMLInputElement;
    if (!reasoningToggle.checked) {
      fireEvent.click(reasoningToggle);
    }
    const effortSelect = within(addForm).getByLabelText("默认推理强度") as HTMLSelectElement;
    expect(Array.from(effortSelect.options).some((o) => o.value === "off")).toBe(true);
  });
});

describe("apps/admin MCP 目录管理、RBAC 裁剪与云端沙箱安全策略 (#102)", () => {
  afterEach(() => {
    cleanup();
    savePersistedAdminSession(null);
  });

  it("allows org_admin to publish recommended MCP catalog from built-in templates and saves cloud sandbox MCP policy", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin"
    });
    const catalogStore: OrgMcpCatalogItem[] = [];
    const upsertSpy = vi.fn(async (input) => {
      const saved: OrgMcpCatalogItem = {
        id: input.id ?? "org_mcp_github",
        orgId: "org-1",
        name: input.name,
        description: input.description ?? "",
        category: input.category ?? "developer",
        transport: input.transport,
        command: input.command ?? null,
        args: input.args ?? [],
        env: input.env ? { ...input.env, ...(input.env.GITHUB_PERSONAL_ACCESS_TOKEN ? { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_••••abcd" } : {}) } : {},
        secretEnvKeys: input.secretEnvKeys ?? [],
        url: input.url ?? null,
        headers: input.headers ?? {},
        secretHeaderKeys: input.secretHeaderKeys ?? [],
        enabled: input.enabled ?? true,
        createdAt: now,
        updatedAt: now
      };
      catalogStore.push(saved);
      return saved;
    });
    const updateOrgSpy = vi.fn(async (patch) => ({
      ...makeOrg(),
      ...patch
    }));

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listOrgMcpCatalog: vi.fn(async () => [...catalogStore]),
      upsertOrgMcpCatalogItem: upsertSpy,
      updateOrganization: updateOrgSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("Control Center Sections");
    fireEvent.click(within(nav).getByText("MCP 目录"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-mcp-catalog-view")).toBeTruthy();
    });

    // 从内置模板预填 GitHub 并发布 (@author ding.shichen)
    fireEvent.click(screen.getByRole("button", { name: "发布推荐 MCP" }));
    fireEvent.click(screen.getByRole("button", { name: "GitHub" }));
    expect((screen.getByLabelText("MCP 目录名称") as HTMLInputElement).value).toBe("GitHub");
    expect((screen.getByLabelText("键名 1") as HTMLInputElement).value).toBe("GITHUB_PERSONAL_ACCESS_TOKEN");
    fireEvent.change(screen.getByLabelText("键值 1"), { target: { value: "ghp_plaintext_secret_abcd" } });
    fireEvent.click(screen.getByRole("button", { name: "发布目录项" }));

    await waitFor(() => {
      expect(upsertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "GitHub",
          transport: "stdio",
          command: "npx",
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_plaintext_secret_abcd" },
          secretEnvKeys: ["GITHUB_PERSONAL_ACCESS_TOKEN"]
        })
      );
      expect(screen.getByTestId("admin-mcp-catalog-item-org_mcp_github")).toBeTruthy();
    });

    // 切换到安全策略配置云端沙箱 MCP 安全策略 (@author ding.shichen)
    fireEvent.click(within(nav).getByText("安全策略"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-mcp-policy-card")).toBeTruthy();
    });
    const customToggle = screen.getByLabelText("允许成员在云端沙箱使用目录外自定义 MCP") as HTMLInputElement;
    expect(customToggle.checked).toBe(true);
    fireEvent.click(customToggle);
    fireEvent.change(screen.getByLabelText("Stdio 允许命令白名单"), {
      target: { value: "npx, uvx" }
    });
    fireEvent.change(screen.getByLabelText("远程主机白名单"), {
      target: { value: "mcp.internal.corp, *.trusted.dev" }
    });
    fireEvent.click(screen.getByRole("button", { name: "保存组织策略" }));

    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          mcpPolicy: expect.objectContaining({
            allowCustomMcpInSandbox: false,
            allowedStdioCommands: ["npx", "uvx"],
            allowedRemoteHostPatterns: ["mcp.internal.corp", "*.trusted.dev"]
          })
        })
      );
    });
  });

  it("renders read-only MCP catalog for auditor role without write buttons", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor"
    });
    const existingItem: OrgMcpCatalogItem = {
      id: "org_mcp_docs",
      orgId: "org-1",
      name: "Docs Readonly",
      description: "Readonly catalog entry",
      category: "docs",
      transport: "streamable_http",
      command: null,
      args: [],
      env: {},
      secretEnvKeys: [],
      url: "https://docs.example.com/mcp",
      headers: { Authorization: "Bearer ••••1234" },
      secretHeaderKeys: ["Authorization"],
      enabled: true,
      createdAt: now,
      updatedAt: now
    };

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      listOrgMcpCatalog: vi.fn(async () => [existingItem])
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("Control Center Sections");
    fireEvent.click(within(nav).getByText("MCP 目录"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-mcp-catalog-item-org_mcp_docs")).toBeTruthy();
    });

    expect(screen.queryByRole("button", { name: "发布推荐 MCP" })).toBeNull();
    expect(screen.queryByRole("button", { name: "编辑 MCP Docs Readonly" })).toBeNull();
    expect(screen.queryByRole("button", { name: "删除 MCP Docs Readonly" })).toBeNull();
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
      listMyWorkspaces: vi.fn(async () => []),
      getMyCatalog: vi.fn(async () => ({
        models: [],
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["auto"] as ("ask" | "auto" | "plan")[],
          systemInstructionsPrefix: ""
        }
      }))
    });

    render(<App initialClient={memberClient} />);
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    await waitFor(() => {
      expect(screen.getByTestId("portal-my-usage-view")).toBeTruthy();
    });

    // 2) member 角色徽章与用户名卡片具备防挤压单行样式
    const userCard = screen.getByTestId("sidebar-user-card");
    const memberBadge = within(userCard).getByText("member (普通成员)").closest("[data-status-tone]") as HTMLElement;
    expect(memberBadge.className).toContain("shrink-0");
    expect(memberBadge.className).toContain("whitespace-nowrap");
    const memberName = within(userCard).getByText("Carl Member");
    expect(memberName.className).toContain("min-w-0");
    expect(memberName.className).toContain("truncate");

    // 3) 侧栏导航项 aria-current="page" 随点击唯一切换，且无内联 backgroundColor 覆盖 hover
    const nav = screen.getByLabelText("Control Center Sections");
    const myUsageBtn = within(nav).getByRole("button", { name: "我的用量" });
    const profileBtn = within(nav).getByRole("button", { name: "个人资料与安全" });
    expect(myUsageBtn.getAttribute("aria-current")).toBe("page");
    expect(profileBtn.getAttribute("aria-current")).toBeNull();
    expect(profileBtn.style.backgroundColor).toBe("");
    expect(profileBtn.className).toContain("hover:bg-[var(--bg-hover)]");
    expect(myUsageBtn.className.split(/\s+/)).not.toContain("transition");

    const themeBtn = screen.getByRole("button", { name: "浅色" });
    expect(themeBtn.style.backgroundColor).toBe("");
    expect(themeBtn.className).toContain("hover:bg-[var(--bg-hover)]");

    fireEvent.click(profileBtn);
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-profile-view")).toBeTruthy();
    });
    expect(profileBtn.getAttribute("aria-current")).toBe("page");
    expect(myUsageBtn.getAttribute("aria-current")).toBeNull();

    // 4) 切回管理员视图，验证各顶部刷新/查询按钮均不写死内联 backgroundColor
    cleanup();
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
    expect(overviewRefreshBtn.className).toContain("hover:bg-[var(--bg-hover)]");

    const adminNav = screen.getByLabelText("Control Center Sections");
    const quotasNavBtn = within(adminNav).getByRole("button", { name: "配额与用量" });
    fireEvent.click(quotasNavBtn);
    await waitFor(() => {
      expect(screen.getByTestId("admin-quotas-usage-view")).toBeTruthy();
    });
    expect(quotasNavBtn.getAttribute("aria-current")).toBe("page");
    expect(within(adminNav).getByRole("button", { name: "总览 Overview" }).getAttribute("aria-current")).toBeNull();

    const quotasRefreshBtn = screen.getByRole("button", { name: "刷新配额与用量" });
    expect(quotasRefreshBtn.style.backgroundColor).toBe("");
    expect(quotasRefreshBtn.className).toContain("hover:bg-[var(--bg-hover)]");
  });
});
