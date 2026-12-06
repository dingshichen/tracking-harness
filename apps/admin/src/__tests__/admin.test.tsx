// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MCP_SECURITY_POLICY,
  type AdminBotProfile,
  type AdminBotSummary,
  type AdminOverviewStats,
  type AuditLogRecord,
  type AuthSessionSummary,
  type AuthTokensResponse,
  type CloudSessionSpaceRuntimeDetail,
  type CloudSessionSpaceSummary,
  type ControlModelSummary,
  type ControlModelUpsertInput,
  type ControlProviderSummary,
  type ModelCatalogEntry,
  type ModelCatalogResponse,
  type OrgMcpCatalogItem,
  type OrganizationSummary,
  type OrgMemberSummary,
  type QuotaRule,
  type UsageDashboardStats,
  type UsageLogRecord,
  type WebToolProviderSummary
} from "@tracking-harness/protocol";
import {
  AdminControlCenterClient,
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "../api/admin-client.js";
import { App } from "../App.js";
import { AdminToastProvider, useAdminToast } from "../components/AdminToast.js";
import { formatPaginatedTitle } from "../components/AdminPrimitives.js";
import { AuditLogsView } from "../components/AuditLogsView.js";
import { BotsView } from "../components/BotsView.js";
import { McpCatalogView } from "../components/McpCatalogView.js";
import { OverviewView } from "../components/OverviewView.js";
import { MyProfileView } from "../components/MyProfileView.js";
import { MyUsageView } from "../components/MyUsageView.js";
import { QuotasUsageView } from "../components/QuotasUsageView.js";
import { RuntimeView } from "../components/RuntimeView.js";
import { UsersView } from "../components/UsersView.js";
import { WebToolsView } from "../components/WebToolsView.js";

function getCustomSelectListbox(trigger: HTMLElement): HTMLElement {
  const listboxId = trigger.getAttribute("aria-controls");
  const listbox = listboxId ? document.getElementById(listboxId) : screen.getByRole("listbox");
  if (!listbox) {
    throw new Error(`未找到自定义下拉列表: ${trigger.getAttribute("aria-label") ?? ""}`);
  }
  return listbox;
}

function selectCustomSelectOption(trigger: HTMLElement, value: string): void {
  if (trigger.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(trigger);
  }
  const listbox = getCustomSelectListbox(trigger);
  const option = Array.from(listbox.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
    (el) => el.dataset.value === value
  );
  if (!option) {
    throw new Error(`未找到下拉选项 data-value="${value}"`);
  }
  fireEvent.click(option);
}

function readCustomSelectOptions(
  trigger: HTMLElement
): Array<{ value: string; text: string; disabled: boolean }> {
  const wasOpen = trigger.getAttribute("aria-expanded") === "true";
  if (!wasOpen) {
    fireEvent.click(trigger);
  }
  const listbox = getCustomSelectListbox(trigger);
  const items = Array.from(listbox.querySelectorAll<HTMLButtonElement>('[role="option"]')).map(
    (el) => ({
      value: el.dataset.value ?? "",
      text: el.textContent?.trim() ?? "",
      disabled: el.disabled
    })
  );
  if (!wasOpen) {
    fireEvent.click(trigger);
  }
  return items;
}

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
    maxRunningSessionSpaces: 10,
    maxRetainedSessionSpaces: 20,
    sessionSpaceRetentionDays: 30,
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
    runningSessionSpaces: 3,
    retainedSessionSpaces: 8,
    errorSessionSpaces: 0,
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
      botCount: 1,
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
      botCount: 2,
      createdAt: now
    }
  ];

  const sessionSpaces: CloudSessionSpaceSummary[] = [
    {
      sessionId: "sess-space-1",
      orgId: "org-1",
      ownerUserId: "u-member",
      ownerEmail: "member@acme.dev",
      ownerDisplayName: "Carl Member",
      title: "Default Cloud Session",
      sessionStatus: "idle",
      spaceId: "csp_sess-space-1",
      spaceStatus: "running",
      sandboxImage: "tracking-harness-sandbox:latest",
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

  const runtimeDetail: CloudSessionSpaceRuntimeDetail = {
    space: sessionSpaces[0]!,
    health: { ok: true, mode: "sandbox", vncAvailable: true },
    sessions: [
      {
        id: "sess-1",
        title: "Investigate Auth",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/workspace",
        lastSeq: 6,
        createdAt: now,
        updatedAt: now
      }
    ],
    storageStats: {
      workspaceBytes: 1048576,
      dataBytes: 2097152,
      dbBytes: 524288,
      browserProfileBytes: 0,
      memoriesBytes: 4096,
      skillsBytes: 2048,
      fileCount: 12,
      collectedAt: now
    },
    routines: []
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
    listUsers: vi.fn(async (params?: Record<string, unknown>) =>
      params ? { items: members, total: members.length } : members
    ),
    listSessionSpaces: vi.fn(async () => sessionSpaces),
    getSandboxRolloutStatus: vi.fn(async () => ({
      rollout: {
        targetImage: "tracking-harness-sandbox:latest",
        targetImageId: "sha256:test-current",
        totalSpaces: sessionSpaces.length,
        currentCount: sessionSpaces.length,
        upgradedCount: 0,
        pendingBusyCount: 0,
        upgradingCount: 0,
        stoppedOutdatedCount: 0,
        failedCount: 0,
        botSpacesOutdatedCount: 0,
        lastScanAt: now
      },
      controlPlane: {
        instanceId: "cp-test",
        slot: "single" as const,
        state: "ready" as const,
        version: "0.1.0",
        startedAt: now,
        uptimeSec: 10,
        isRoutineSchedulerLeader: true,
        isSandboxUpgraderLeader: true,
        inFlightHttpRequests: 0,
        inFlightLlmStreams: 0,
        inFlightWebToolsCalls: 0,
        inFlightBotTasks: 0,
        inFlightRoutineRuns: 0,
        activeWsConnections: 0,
        activeSseConnections: 0,
        activeTerminalConnections: 0,
        activeVncConnections: 0,
        canStopSafely: true
      }
    })),
    stopSessionSpace: vi.fn(async () => sessionSpaces[0]!),
    restartSessionSpace: vi.fn(async () => sessionSpaces[0]!),
    deleteSessionSpace: vi.fn(async () => ({ deleted: true })),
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
    getSessionSpaceRuntimeDetail: vi.fn(async () => runtimeDetail),
    listAuditLogs: vi.fn(async () => ({ items: auditLogs, total: auditLogs.length })),
    getWebToolsConfig: vi.fn(async () => ({
      enabled: false,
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
    })),
    updateWebToolsConfig: vi.fn(async (patch) => ({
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
      denyDomainPatterns: [],
      ...patch
    })),
    listWebToolProviders: vi.fn(async () => [] as WebToolProviderSummary[]),
    createWebToolProvider: vi.fn(async (input) => ({
      id: "wtp-new",
      orgId: "org-1",
      name: input.name,
      type: input.type,
      baseUrl: input.baseUrl ?? null,
      credentialSource: input.credentialSource ?? "direct",
      linkedLlmProviderId: input.linkedLlmProviderId ?? null,
      linkedLlmProviderName: null,
      apiKeyMasked: "sk-****new1",
      apiKeyEnv: input.apiKeyEnv ?? null,
      hasApiKey: true,
      extraConfig: {},
      enabled: input.enabled ?? true,
      remark: input.remark ?? null,
      lastCheckedAt: null,
      lastCheckStatus: null,
      lastCheckLatencyMs: null,
      createdAt: now,
      updatedAt: now
    })),
    updateWebToolProvider: vi.fn(async (id, patch) => ({
      id,
      orgId: "org-1",
      name: patch.name ?? "DeepSeek 联网",
      type: patch.type ?? "deepseek",
      baseUrl: patch.baseUrl ?? "https://api.deepseek.com",
      credentialSource: patch.credentialSource ?? "direct",
      linkedLlmProviderId: patch.linkedLlmProviderId ?? null,
      linkedLlmProviderName: null,
      apiKeyMasked: "sk-****new1",
      apiKeyEnv: patch.apiKeyEnv ?? null,
      hasApiKey: true,
      extraConfig: {},
      enabled: patch.enabled ?? true,
      remark: patch.remark ?? null,
      lastCheckedAt: null,
      lastCheckStatus: null,
      lastCheckLatencyMs: null,
      createdAt: now,
      updatedAt: now
    })),
    deleteWebToolProvider: vi.fn(async () => ({ deleted: true })),
    checkWebToolProvider: vi.fn(async () => ({ ok: true, latencyMs: 88, searchOk: true, fetchOk: true })),
    getWebToolUsage: vi.fn(async () => ({
      stats: {
        range: "30d" as const,
        totalRequests: 0,
        searchRequests: 0,
        fetchRequests: 0,
        successCount: 0,
        notFoundCount: 0,
        deniedCount: 0,
        errorCount: 0,
        successRate: 0,
        avgLatencyMs: 0,
        estimatedCostUsd: 0
      },
      logs: [],
      total: 0
    })),
    listBots: vi.fn(async () => ({ items: [] as AdminBotSummary[], total: 0 })),
    getBotProfile: vi.fn(async (botId: string): Promise<AdminBotProfile> => ({
      id: botId,
      orgId: "org-1",
      name: "Mock Bot",
      ownerUserId: "u-member",
      ownerDisplayName: "Carl Member",
      ownerEmail: "member@acme.dev",
      ownerBotCount: 1,
      status: "active",
      healthIssue: null,
      instructions: "",
      shareScope: "private",
      disabledAt: null,
      createdAt: now,
      updatedAt: now
    })),
    disableBot: vi.fn(async (botId: string): Promise<AdminBotProfile> => ({
      id: botId,
      orgId: "org-1",
      name: "Mock Bot",
      ownerUserId: "u-member",
      ownerDisplayName: "Carl Member",
      ownerEmail: "member@acme.dev",
      ownerBotCount: 1,
      status: "disabled",
      healthIssue: null,
      instructions: "",
      shareScope: "private",
      disabledAt: now,
      createdAt: now,
      updatedAt: now
    })),
    enableBot: vi.fn(async (botId: string): Promise<AdminBotProfile> => ({
      id: botId,
      orgId: "org-1",
      name: "Mock Bot",
      ownerUserId: "u-member",
      ownerDisplayName: "Carl Member",
      ownerEmail: "member@acme.dev",
      ownerBotCount: 1,
      status: "active",
      healthIssue: null,
      instructions: "",
      shareScope: "private",
      disabledAt: null,
      createdAt: now,
      updatedAt: now
    })),
    deleteBot: vi.fn(async () => ({ deleted: true })),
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
      expect(screen.getByText("中控中心")).toBeTruthy();
    });

    expect(screen.queryByLabelText("Control Center URL")).toBeNull();
    expect(screen.queryByText("中控服务地址 (Control Center URL)")).toBeNull();
    expect(screen.queryByText("仅限组织管理员或只读审计员登录治理。")).toBeNull();
    expect(screen.queryByText(/登录以管理个人用量/)).toBeNull();
    expect(setBaseUrlSpy).toHaveBeenCalledWith("http://127.0.0.1:14492");
  });

  it.each([
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "windows.exe"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)", null],
    ["Mozilla/5.0 (X11; Linux x86_64)", null]
  ])("shows a supported desktop download on the login page for %s", async (userAgent, file) => {
    const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    try {
      render(<App initialClient={makeMockAdminClient()} />);
      await screen.findByTestId("admin-login-view");
      const link = screen.queryByTestId("desktop-download-link");
      if (file) {
        expect(link?.getAttribute("href")).toBe(`/downloads/desktop/latest/tracking-harness-${file}`);
      } else {
        expect(link).toBeNull();
      }
    } finally {
      ua.mockRestore();
    }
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

  it("allows member role to access personal portal (usage, profile, models) without calling admin APIs", async () => {
    const getOverviewSpy = vi.fn(async () => ({}) as AdminOverviewStats);
    const updateProfileSpy = vi.fn(async ({ displayName }: { displayName: string }) => ({
      ...makeTokens("member").user,
      displayName
    }));
    const revokeMySessionSpy = vi.fn(async () => ({ revoked: true }));
    const listMySessionsSpy = vi.fn(async () => ({
      items: [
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
      ],
      total: 2
    })) as unknown as AdminControlCenterClient["listMySessions"];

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
          byWorkspace: [],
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
      expect(screen.getByText("中控中心")).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "member@acme.dev" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "Str0ngPass!" } });
    fireEvent.click(screen.getByRole("button", { name: "登录中控中心" }));

    await waitFor(() => {
      expect(screen.getByTestId("portal-my-usage-view")).toBeTruthy();
    });
    expect(screen.queryByTestId("admin-forbidden-view")).toBeNull();
    // #345: 侧栏左下角收起角色徽章，通过账户菜单显示用户邮箱、组织名与退出登录
    expect(screen.queryByText("普通成员")).toBeNull();
    const accountTrigger = screen.getByTestId("sidebar-account-trigger");
    expect(accountTrigger.textContent).toContain("Carl Member");
    fireEvent.click(accountTrigger);
    expect(document.body.textContent).toContain("member@acme.dev");
    expect(document.body.textContent).toContain("退出登录");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(getOverviewSpy).not.toHaveBeenCalled();

    const nav = screen.getByLabelText("中控台导航");
    expect(within(nav).queryByText("组织管理")).toBeNull();
    expect(within(nav).queryByText("总览")).toBeNull();
    expect(within(nav).getByText("我的用量")).toBeTruthy();
    expect(within(nav).getByText("个人资料与安全")).toBeTruthy();
    expect(within(nav).getByText("我的模型与策略")).toBeTruthy();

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

    // 切换至我的模型与策略
    fireEvent.click(within(nav).getByText("我的模型与策略"));
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-resources-view")).toBeTruthy();
      expect(screen.getByText("GPT-4o Enterprise")).toBeTruthy();
    });
    expect(screen.queryByPlaceholderText(/工作区名称/)).toBeNull();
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
    expect(screen.queryByText("回调目标")).toBeNull();
    expect(screen.queryByText(/授权后将为您签发独立设备会话/)).toBeNull();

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
    const ssoBanner = screen.getByTestId("admin-login-sso-banner");
    expect(ssoBanner.textContent).toContain("桌面端");
    expect(ssoBanner.textContent).not.toContain("回调地址");
    expect(ssoBanner.textContent).not.toContain("自动授权");
    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "member@acme.dev" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "Str0ngPass!" } });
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

    const nav = screen.getByLabelText("中控台导航");
    expect(within(nav).queryByText("安全策略")).toBeNull();
    expect(screen.queryByText("审计员（只读）")).toBeNull();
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

    // 审计日志视图
    fireEvent.click(within(nav).getByText("审计日志"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-audit-logs-view")).toBeTruthy();
    });
    expect(await screen.findByText("provider.create")).toBeTruthy();
  });

  it("displays local-process DB path, hides redundant archive and confirms delete (#246)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-91"
    });

    const cloudSessionActionSpy = vi.fn(async () => ({ ok: true }));

    const spLocal: CloudSessionSpaceSummary = {
      sessionId: "sess-space-local-1",
      orgId: "org-1",
      ownerUserId: "u-member",
      ownerEmail: "member@acme.dev",
      ownerDisplayName: "Carl Member",
      title: "Local Process Session Space",
      sessionStatus: "idle",
      spaceId: "csp_sess-space-local-1",
      spaceStatus: "running",
      sandboxImage: "local-process",
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now
    };

    const runtimeLocal: CloudSessionSpaceRuntimeDetail = {
      space: spLocal,
      health: { ok: true, mode: "local", vncAvailable: false },
      sessions: [
        {
          id: "sess-active-1",
          title: "Active Work",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/tmp/sp-local-1",
          lastSeq: 12,
          isArchived: false,
          createdAt: now,
          updatedAt: now
        },
        {
          id: "sess-archived-2",
          title: "Archived Work",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/tmp/sp-local-1",
          lastSeq: 4,
          isArchived: true,
          createdAt: now,
          updatedAt: now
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
      },
      routines: []
    };

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listSessionSpaces: vi.fn(async () => [spLocal]),
      getSessionSpaceRuntimeDetail: vi.fn(async () => runtimeLocal),
      cloudSessionAction: cloudSessionActionSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("运行数据巡检"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-runtime-view")).toBeTruthy();
    });

    // 1) local-process 模式路径与非零存储指标
    expect(await screen.findByTestId("runtime-db-path")).toBeTruthy();
    expect(screen.getByTestId("runtime-db-path").textContent).toBe(".tracking-harness/harness.db");
    expect(screen.getByTestId("runtime-db-bytes").textContent).toBe("64.0 KB");
    expect(screen.getByTestId("runtime-counts").textContent).toBe("2 / 7");

    // 2) 已归档会话不再重复显示「归档」按钮
    const activeRow = screen.getByText("Active Work").closest("div.flex.flex-wrap.items-center.justify-between") as HTMLElement;
    const archivedRow = screen.getByText("Archived Work").closest("div.flex.flex-wrap.items-center.justify-between") as HTMLElement;
    expect(within(activeRow).getByRole("button", { name: /归档/ })).toBeTruthy();
    expect(within(archivedRow).queryByRole("button", { name: /归档/ })).toBeNull();

    // 3) 删除会话必须经过内联二次确认
    fireEvent.click(within(activeRow).getByRole("button", { name: "删除会话 Active Work" }));
    expect(cloudSessionActionSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("delete-confirm-sess-active-1")).toBeTruthy();

    // 取消后退回普通态，不执行删除
    fireEvent.click(within(activeRow).getByRole("button", { name: "取消" }));
    expect(screen.queryByTestId("delete-confirm-sess-active-1")).toBeNull();
    expect(cloudSessionActionSpy).not.toHaveBeenCalled();

    // 再次点击删除并点击确认删除，才发起删除请求
    fireEvent.click(within(activeRow).getByRole("button", { name: "删除会话 Active Work" }));
    fireEvent.click(within(activeRow).getByRole("button", { name: "确认删除会话 Active Work" }));
    await waitFor(() => {
      expect(cloudSessionActionSpy).toHaveBeenCalledWith("sess-space-local-1", "delete");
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

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("供应商与模型"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-providers-view")).toBeTruthy();
    });

    // 1. 触发同步知名模型库
    fireEvent.click(screen.getByRole("button", { name: "同步模型库" }));
    await waitFor(() => {
      expect(syncSpy).toHaveBeenCalledTimes(1);
    });
    expect((await screen.findByTestId("admin-toast-viewport")).textContent).toContain("已同步 52 个知名大模型元数据");

    // 2. 展开供应商详情默认不渲染内联空白表单；点击「新增模型」弹出浮动模态框并支持下拉搜索过滤
    expect(screen.queryByTestId("admin-add-model-form-prov-org-1")).toBeNull();
    fireEvent.click(screen.getByTestId("admin-provider-add-model-btn-prov-org-1"));
    const modal = await screen.findByTestId("admin-model-editor-modal");
    expect(modal.getAttribute("role")).toBe("dialog");

    const addForm = within(modal).getByTestId("admin-add-model-form-prov-org-1");
    expect(within(addForm).queryByLabelText("搜索知名模型")).toBeNull();
    expect(within(addForm).queryByLabelText("筛选知名模型厂商")).toBeNull();

    fireEvent.change(within(addForm).getByLabelText("为 prov-org-1 添加模型 ID"), {
      target: { value: "my-proxy/claude-custom" }
    });

    // 通过下拉列表内建本地搜索框过滤并选择关联已知大模型
    const catalogSelect = within(addForm).getByLabelText("选择关联知名模型");
    fireEvent.click(catalogSelect);
    const catalogListbox = getCustomSelectListbox(catalogSelect);
    const searchInput = within(catalogListbox).getByLabelText("过滤关联已知大模型") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "sonnet" } });
    fireEvent.click(
      Array.from(catalogListbox.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
        (el) => el.dataset.value === "anthropic/claude-sonnet-4-5"
      )!
    );

    const visionSwitch = within(addForm).getByLabelText("支持读图");
    const ctxInput = within(addForm).getByLabelText("最大上下文长度") as HTMLInputElement;
    expect(visionSwitch.getAttribute("aria-checked")).toBe("true");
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
    await waitFor(() => {
      expect(screen.queryByTestId("admin-model-editor-modal")).toBeNull();
    });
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

    // 1) 左下账户入口替代常驻用户卡与角色徽章 (#345)，审计页状态徽章使用语义类而非内联样式
    expect(screen.queryByTestId("sidebar-user-card")).toBeNull();
    expect(screen.queryByText("组织管理员")).toBeNull();
    const overviewBtn = within(screen.getByLabelText("中控台导航")).getByText("配额与用量");
    fireEvent.click(overviewBtn);
    await waitFor(() => {
      expect(screen.getByTestId("admin-quotas-usage-view")).toBeTruthy();
    });
    const statusBadge = document.querySelector("[data-status-tone]") as HTMLElement | null;
    if (statusBadge) {
      expect(statusBadge.style.backgroundColor).toBe("");
    }

    // 2) 切换深色主题并刷新（重挂载）校验持久化（#345 位于左下账户菜单内）
    fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
    fireEvent.click(screen.getByRole("button", { name: "深色" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(window.localStorage.getItem("tracking-harness:admin-theme")).toBe("dark");

    cleanup();
    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
    expect(screen.getByRole("button", { name: "浅色" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("sidebar-account-trigger"));

    // 3) 配额与用量：验证全部字段可见 label、USD 单位与目标对象选择器
    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("配额与用量"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-quotas-usage-view")).toBeTruthy();
    });

    const quotaForm = screen.getByTestId("quota-create-form");
    const targetTypeSelect = within(quotaForm).getByLabelText("目标维度") as HTMLButtonElement;
    const targetIdSelect = within(quotaForm).getByLabelText("目标对象") as HTMLButtonElement;
    expect(within(quotaForm).getByLabelText("周期")).toBeTruthy();
    expect(within(quotaForm).getByLabelText("费用上限 (USD)")).toBeTruthy();
    expect(within(quotaForm).getByLabelText("Token 上限")).toBeTruthy();
    expect(within(quotaForm).getByText("USD")).toBeTruthy();
    expect(readCustomSelectOptions(targetIdSelect)[0]?.text).toContain("Acme Corp");
    expect(within(screen.getByTestId("admin-quotas-usage-view")).getByText("Acme Corp")).toBeTruthy();

    // 切换为 user 与 model 维度时自动提供可读下拉选项并提交正确 ID
    selectCustomSelectOption(targetTypeSelect, "user");
    const userTargetSelect = within(quotaForm).getByLabelText("目标对象") as HTMLButtonElement;
    expect(readCustomSelectOptions(userTargetSelect).some((o) => o.text.includes("Alice Admin"))).toBe(true);

    selectCustomSelectOption(targetTypeSelect, "model");
    const modelTargetSelect = within(quotaForm).getByLabelText("目标对象") as HTMLButtonElement;
    expect(readCustomSelectOptions(modelTargetSelect).some((o) => o.text.includes("GPT-4o Enterprise"))).toBe(true);
    selectCustomSelectOption(modelTargetSelect, "m-1");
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

    const nav = screen.getByLabelText("中控台导航");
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

    // 我的模型与策略视图展示组织强制禁用工具
    fireEvent.click(within(nav).getByText("我的模型与策略"));
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-resources-view")).toBeTruthy();
    });
    const myDenied = await screen.findByTestId("my-resources-denied-tools");
    expect(within(myDenied).getByText("execute")).toBeTruthy();

    // 供应商与模型编辑区弹出模态框后支持将默认推理强度设为 off（快速模式）与 max（「最高」）
    fireEvent.click(within(nav).getByText("供应商与模型"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-providers-view")).toBeTruthy();
    });
    fireEvent.click(await screen.findByTestId("admin-provider-add-model-btn-prov-org-1"));
    const modal = await screen.findByTestId("admin-model-editor-modal");
    const addForm = within(modal).getByTestId("admin-add-model-form-prov-org-1");
    const reasoningToggle = within(addForm).getByLabelText("支持深度推理");
    if (reasoningToggle.getAttribute("aria-checked") !== "true") {
      fireEvent.click(reasoningToggle);
    }
    const maxEffortBtn = within(addForm).getByRole("button", { name: "最高" });
    fireEvent.click(maxEffortBtn);
    const effortSelect = within(addForm).getByLabelText("默认推理强度") as HTMLButtonElement;
    const effortOpts = readCustomSelectOptions(effortSelect);
    expect(effortOpts.some((o) => o.value === "off")).toBe(true);
    expect(effortOpts.some((o) => o.value === "max" && o.text === "最高")).toBe(true);
  });
});

describe("apps/admin 收起云沙箱 MCP 策略与旧目录入口 (#375 / #102)", () => {
  afterEach(() => {
    cleanup();
    savePersistedAdminSession(null);
  });

  it("hides MCP catalog navigation and removes cloud sandbox MCP policy card from PolicyView (#375)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin"
    });
    const updateOrgSpy = vi.fn(async (patch) => ({
      ...makeOrg(),
      ...patch
    }));

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      updateOrganization: updateOrgSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    expect(within(nav).queryByText("MCP 目录")).toBeNull();

    // 切换到安全策略，确认不渲染云端沙箱自定义 MCP 策略卡片与开关，且保存时不再传 mcpPolicy (@author ding.shichen)
    fireEvent.click(within(nav).getByText("安全策略"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-policy-view")).toBeTruthy();
    });
    expect(screen.queryByTestId("admin-mcp-policy-card")).toBeNull();
    expect(screen.queryByLabelText("允许成员在云端沙箱使用目录外自定义 MCP")).toBeNull();
    expect(screen.queryByText(/允许自定义|仅限组织目录/)).toBeNull();

    const prefixInput = screen.getByLabelText("组织强制前置系统提示词约束");
    fireEvent.change(prefixInput, { target: { value: "严格遵守组织安全基线" } });
    fireEvent.click(screen.getByRole("button", { name: "保存组织策略" }));

    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledTimes(1);
    });
    const payload = updateOrgSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.systemInstructionsPrefix).toBe("严格遵守组织安全基线");
    expect(payload.mcpPolicy).toBeUndefined();
  });

  it("renders read-only McpCatalogView component without write buttons when mounted directly (#102)", async () => {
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
      listOrgMcpCatalog: vi.fn(async () => [existingItem])
    });

    render(
      <AdminToastProvider>
        <McpCatalogView client={mockClient} canWrite={false} />
      </AdminToastProvider>
    );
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
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("apps/admin 高危破坏性操作二次确认、行级并发锁定与错误反馈 (#123)", () => {
  afterEach(() => {
    cleanup();
    savePersistedAdminSession(null);
  });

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

    // 1) WorkspacesView: 删除会话空间两步确认、取消复位、挂起期间按钮禁用防双击、失败显 alert、成功执行
    fireEvent.click(within(nav).getByText("会话空间"));
    const wsRow = await screen.findByTestId("admin-workspace-row-sess-space-1");
    fireEvent.click(within(wsRow).getByRole("button", { name: "删除会话空间 Default Cloud Session" }));
    expect(deleteSessionSpaceSpy).not.toHaveBeenCalled();
    expect(within(wsRow).getByTestId("workspace-delete-confirm-sess-space-1")).toBeTruthy();

    fireEvent.click(within(wsRow).getByRole("button", { name: "取消" }));
    expect(within(wsRow).queryByTestId("workspace-delete-confirm-sess-space-1")).toBeNull();
    expect(deleteSessionSpaceSpy).not.toHaveBeenCalled();

    fireEvent.click(within(wsRow).getByRole("button", { name: "删除会话空间 Default Cloud Session" }));
    wsDef = createDeferred<{ deleted: boolean }>();
    const wsConfirmBtn = within(wsRow).getByRole("button", { name: "确认删除会话空间 Default Cloud Session" }) as HTMLButtonElement;
    const wsCancelBtn = within(wsRow).getByRole("button", { name: "取消" }) as HTMLButtonElement;
    const wsStopBtn = within(wsRow).getByRole("button", { name: "停止" }) as HTMLButtonElement;
    fireEvent.click(wsConfirmBtn);
    fireEvent.click(wsConfirmBtn);
    expect(deleteSessionSpaceSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(wsConfirmBtn.disabled).toBe(true);
      expect(wsCancelBtn.disabled).toBe(true);
      expect(wsStopBtn.disabled).toBe(true);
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
    fireEvent.click(within(modelRow).getByRole("button", { name: "移除模型 GPT-4o Enterprise" }));
    expect(deleteModelSpy).not.toHaveBeenCalled();
    expect(within(modelRow).getByTestId("model-delete-confirm-m-1")).toBeTruthy();
    fireEvent.click(within(modelRow).getByRole("button", { name: "取消" }));
    expect(within(modelRow).queryByTestId("model-delete-confirm-m-1")).toBeNull();

    fireEvent.click(within(modelRow).getByRole("button", { name: "移除模型 GPT-4o Enterprise" }));
    modDef = createDeferred<{ deleted: boolean }>();
    const modConfirmBtn = within(modelRow).getByRole("button", { name: "确认删除模型 GPT-4o Enterprise" }) as HTMLButtonElement;
    fireEvent.click(modConfirmBtn);
    fireEvent.click(modConfirmBtn);
    expect(deleteModelSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(modConfirmBtn.disabled).toBe(true);
      expect((within(modelRow).getByRole("button", { name: "停用" }) as HTMLButtonElement).disabled).toBe(true);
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
    fireEvent.click(within(provCard).getByRole("button", { name: "删除供应商 Enterprise OpenAI" }));
    expect(deleteProviderSpy).not.toHaveBeenCalled();
    expect(within(provCard).getByTestId("provider-delete-confirm-prov-org-1")).toBeTruthy();
    fireEvent.click(within(provCard).getByRole("button", { name: "取消" }));
    expect(within(provCard).queryByTestId("provider-delete-confirm-prov-org-1")).toBeNull();

    fireEvent.click(within(provCard).getByRole("button", { name: "删除供应商 Enterprise OpenAI" }));
    provDef = createDeferred<{ deleted: boolean }>();
    const provConfirmBtn = within(provCard).getByRole("button", { name: "确认删除供应商 Enterprise OpenAI" }) as HTMLButtonElement;
    fireEvent.click(provConfirmBtn);
    fireEvent.click(provConfirmBtn);
    expect(deleteProviderSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(provConfirmBtn.disabled).toBe(true);
      expect((within(provCard).getByRole("button", { name: "测速" }) as HTMLButtonElement).disabled).toBe(true);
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
    fireEvent.click(within(userRow).getByRole("button", { name: "禁用成员 Carl Member" }));
    expect(updateMemberSpy).not.toHaveBeenCalled();
    const firstDisableConfirm = screen.getByTestId("user-disable-confirm-u-member");
    expect(firstDisableConfirm.textContent).toContain("Carl Member");
    expect(firstDisableConfirm.textContent).toContain("其名下 2 只 Bot 将一并停用");
    fireEvent.click(within(firstDisableConfirm).getByRole("button", { name: "取消" }));
    expect(screen.queryByTestId("user-disable-confirm-u-member")).toBeNull();

    fireEvent.click(within(userRow).getByRole("button", { name: "禁用成员 Carl Member" }));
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

  it("handles errors via role='alert' and prevents duplicate clicks on MyProfileView session revoke and org switch (#123)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-member-123"
    });

    const multiOrgTokens: AuthTokensResponse = {
      ...makeTokens("member"),
      organizations: [
        { orgId: "org-1", orgSlug: "acme", orgName: "Acme Corp", role: "member" },
        { orgId: "org-2", orgSlug: "beta", orgName: "Beta Lab", role: "member" }
      ]
    };

    const switchDef = createDeferred<AuthTokensResponse>();
    const refreshWithTokenSpy = vi
      .fn()
      .mockResolvedValueOnce(multiOrgTokens)
      .mockImplementationOnce(async () => switchDef.promise);

    const revokeDef = createDeferred<{ revoked: boolean }>();
    const revokeMySessionSpy = vi.fn(async () => revokeDef.promise);

    const mockClient = makeMockAdminClient({
      refreshWithToken: refreshWithTokenSpy as AdminControlCenterClient["refreshWithToken"],
      getMe: vi.fn(async () => ({
        user: multiOrgTokens.user,
        activeOrg: multiOrgTokens.activeOrg,
        orgRole: "member" as const,
        organizations: multiOrgTokens.organizations,
        currentSessionId: "sess-portal"
      })),
      getMyUsage: vi.fn(async () => ({
        dashboard: {
          range: "30d" as const,
          from: now,
          to: now,
          totals: {
            requests: 0,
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
        },
        logs: []
      })),
      getMyQuotas: vi.fn(async () => []),
      listMySessions: vi.fn(async () => ({
        items: [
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
            deviceLabel: "Desktop (Windows)",
            ipAddress: "127.0.0.1",
            createdAt: now,
            lastSeenAt: now,
            expiresAt: now
          }
        ],
        total: 2
      })) as unknown as AdminControlCenterClient["listMySessions"],
      revokeMySession: revokeMySessionSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-usage-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("个人资料与安全"));
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-profile-view")).toBeTruthy();
    });

    // 组织切换挂起锁定与报错显示 role="alert"
    const orgSelect = screen.getByLabelText("当前激活组织") as HTMLButtonElement;
    selectCustomSelectOption(orgSelect, "org-2");
    expect(refreshWithTokenSpy).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(orgSelect.disabled).toBe(true);
    });
    // 挂起期间再次点击触发器不会重复提交
    fireEvent.click(orgSelect);
    expect(refreshWithTokenSpy).toHaveBeenCalledTimes(2);
    switchDef.reject(new Error("Switch organization forbidden"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Switch organization forbidden");
      expect(orgSelect.disabled).toBe(false);
    });
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "关闭通知" }));

    // 远程下线会话挂起锁定与报错显示 role="alert"
    const desktopRow = screen.getByTestId("my-session-row-sess-desktop");
    const revokeBtn = within(desktopRow).getByRole("button", { name: "下线" }) as HTMLButtonElement;
    fireEvent.click(revokeBtn);
    fireEvent.click(revokeBtn);
    expect(revokeMySessionSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(revokeBtn.disabled).toBe(true);
    });
    revokeDef.reject(new Error("Remote session revoke error"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Remote session revoke error");
      expect(revokeBtn.disabled).toBe(false);
    });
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
});

describe("apps/admin 安全策略粘性保存栏、状态重置与 MCP 目录高危操作二次确认 (#135)", () => {
  afterEach(() => {
    cleanup();
    savePersistedAdminSession(null);
  });

  it("tracks PolicyView dirty state, discards changes, clears savedNotice on subsequent edits, and links default mode with allowed modes", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-135-policy"
    });

    const initialOrg: OrganizationSummary = {
      ...makeOrg(),
      defaultPermissionMode: "auto",
      allowedPermissionModes: ["ask", "plan", "auto"],
      deniedTools: ["delete"],
      mcpPolicy: { ...DEFAULT_MCP_SECURITY_POLICY }
    };
    const updateOrgSpy = vi.fn(async (patch: Partial<OrganizationSummary>) => ({
      ...initialOrg,
      ...patch,
      deniedTools: patch.deniedTools ?? initialOrg.deniedTools,
      mcpPolicy: patch.mcpPolicy ?? initialOrg.mcpPolicy
    }));

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      getOrganization: vi.fn(async () => initialOrg),
      updateOrganization: updateOrgSpy as AdminControlCenterClient["updateOrganization"]
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("安全策略"));
    const policyView = await screen.findByTestId("admin-policy-view");
    const saveBar = await within(policyView).findByTestId("policy-save-bar");
    const saveBtn = within(saveBar).getByRole("button", { name: "保存组织策略" }) as HTMLButtonElement;

    // 1. 初始干净态：保存栏位于表单上方，无未保存提示、无放弃按钮、保存按钮禁用
    expect(saveBtn.disabled).toBe(true);
    expect(within(saveBar).queryByTestId("policy-unsaved-notice")).toBeNull();
    expect(within(saveBar).queryByTestId("policy-discard-btn")).toBeNull();
    expect(within(saveBar).queryByTestId("policy-saved-notice")).toBeNull();

    // 2. 点击快捷添加禁用工具后：立即进入未保存变更态并可放弃修改回滚
    fireEvent.click(within(policyView).getByRole("button", { name: "+ execute" }));
    expect(within(saveBar).getByTestId("policy-unsaved-notice")).toBeTruthy();
    expect(saveBtn.disabled).toBe(false);
    const discardBtn = within(saveBar).getByTestId("policy-discard-btn");
    fireEvent.click(discardBtn);
    expect(within(saveBar).queryByTestId("policy-unsaved-notice")).toBeNull();
    expect(within(within(policyView).getByTestId("policy-denied-tools-list")).queryByText("execute")).toBeNull();
    expect(saveBtn.disabled).toBe(true);

    // 3. 取消勾选当前默认模式 auto，验证默认权限模式下拉框仅剩允许项并自动联动切换
    const defaultSelect = within(policyView).getByLabelText("默认权限模式") as HTMLButtonElement;
    expect(readCustomSelectOptions(defaultSelect).map((o) => o.value)).toEqual(["ask", "plan", "auto"]);
    expect(defaultSelect.getAttribute("data-value")).toBe("auto");

    fireEvent.click(within(policyView).getByRole("button", { name: "✓ 自动" }));
    expect(readCustomSelectOptions(defaultSelect).map((o) => o.value)).toEqual(["ask", "plan"]);
    expect(defaultSelect.getAttribute("data-value")).toBe("ask");

    // 4. 修改系统前置提示词并保存，验证右上角通知弹出且脏态归零
    fireEvent.change(within(policyView).getByLabelText("组织强制前置系统提示词约束"), {
      target: { value: "严格遵守组织安全红线" }
    });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultPermissionMode: "ask",
          allowedPermissionModes: ["ask", "plan"],
          systemInstructionsPrefix: "严格遵守组织安全红线"
        })
      );
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("已保存组织安全策略");
    });
    expect(within(saveBar).queryByTestId("policy-unsaved-notice")).toBeNull();
    expect(saveBtn.disabled).toBe(true);

    // 5. 保存后发生任何二次修改，重新展示未保存提示
    fireEvent.click(within(policyView).getByRole("button", { name: "+ browser_*" }));
    expect(within(saveBar).getByTestId("policy-unsaved-notice")).toBeTruthy();
    expect(saveBtn.disabled).toBe(false);
  });

  it("enforces inline two-step confirm, Escape cancellation, busy lock, and auditor isolation on McpCatalogView and InlineConfirmAction (#135)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-135-mcp"
    });

    const catalogItems: OrgMcpCatalogItem[] = [
      {
        id: "org_mcp_ctx7",
        orgId: "org-1",
        name: "Context7 Docs",
        description: "Documentation retrieval MCP",
        category: "docs",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: {},
        secretEnvKeys: [],
        url: null,
        headers: {},
        secretHeaderKeys: [],
        enabled: true,
        createdAt: now,
        updatedAt: now
      }
    ];
    let delDef: ReturnType<typeof createDeferred<{ deleted: boolean }>> | null = null;
    const deleteMcpSpy = vi.fn(async () => {
      if (delDef) return delDef.promise;
      catalogItems.splice(0, catalogItems.length);
      return { deleted: true };
    });

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listOrgMcpCatalog: vi.fn(async () => [...catalogItems]),
      deleteOrgMcpCatalogItem: deleteMcpSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    const nav = screen.getByLabelText("中控台导航");

    // 先验证 WorkspacesView 的 Escape 取消确认态
    fireEvent.click(within(nav).getByText("会话空间"));
    const wsRow = await screen.findByTestId("admin-workspace-row-sess-space-1");
    fireEvent.click(within(wsRow).getByRole("button", { name: "删除会话空间 Default Cloud Session" }));
    expect(within(wsRow).getByTestId("workspace-delete-confirm-sess-space-1")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(wsRow).queryByTestId("workspace-delete-confirm-sess-space-1")).toBeNull();

    // 验证 McpCatalogView 两步确认、Escape 取消、按钮取消、并发锁与错误重试（直接挂载组件）
    cleanup();
    render(
      <AdminToastProvider>
        <McpCatalogView client={mockClient} canWrite={true} />
      </AdminToastProvider>
    );
    const mcpCard = await screen.findByTestId("admin-mcp-catalog-item-org_mcp_ctx7");
    fireEvent.click(within(mcpCard).getByRole("button", { name: "删除 MCP Context7 Docs" }));
    expect(deleteMcpSpy).not.toHaveBeenCalled();
    expect(within(mcpCard).getByTestId("mcp-delete-confirm-org_mcp_ctx7")).toBeTruthy();

    // 按 Escape 取消确认态
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(mcpCard).queryByTestId("mcp-delete-confirm-org_mcp_ctx7")).toBeNull();
    expect(deleteMcpSpy).not.toHaveBeenCalled();

    // 再次进入确认态后点击「取消」
    fireEvent.click(within(mcpCard).getByRole("button", { name: "删除 MCP Context7 Docs" }));
    fireEvent.click(within(mcpCard).getByRole("button", { name: "取消" }));
    expect(within(mcpCard).queryByTestId("mcp-delete-confirm-org_mcp_ctx7")).toBeNull();

    // 再次进入确认态并执行删除（挂起期间防双击 + 禁止 Escape 提前取消 + 失败显示 alert）
    fireEvent.click(within(mcpCard).getByRole("button", { name: "删除 MCP Context7 Docs" }));
    delDef = createDeferred<{ deleted: boolean }>();
    const confirmBtn = within(mcpCard).getByRole("button", { name: "确认删除 MCP Context7 Docs" }) as HTMLButtonElement;
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(deleteMcpSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(confirmBtn.disabled).toBe(true);
      expect((within(mcpCard).getByRole("button", { name: "停用" }) as HTMLButtonElement).disabled).toBe(true);
    });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(mcpCard).getByTestId("mcp-delete-confirm-org_mcp_ctx7")).toBeTruthy();

    delDef.reject(new Error("MCP catalog item delete failed"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("MCP catalog item delete failed");
      expect(confirmBtn.disabled).toBe(false);
    });

    delDef = null;
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(deleteMcpSpy).toHaveBeenCalledTimes(2);
      expect(deleteMcpSpy).toHaveBeenLastCalledWith("org_mcp_ctx7");
      expect(screen.queryByTestId("admin-mcp-catalog-item-org_mcp_ctx7")).toBeNull();
    });

    // 验证 auditor 只读角色下 MCP 目录删除触发与确认控件隐藏
    cleanup();
    const auditorMcpItems: OrgMcpCatalogItem[] = [
      {
        id: "org_mcp_ctx7",
        orgId: "org-1",
        name: "Context7 Docs",
        description: "Documentation retrieval MCP",
        category: "docs",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: {},
        secretEnvKeys: [],
        url: null,
        headers: {},
        secretHeaderKeys: [],
        enabled: true,
        createdAt: now,
        updatedAt: now
      }
    ];
    const auditorClient = makeMockAdminClient({
      listOrgMcpCatalog: vi.fn(async () => auditorMcpItems)
    });
    render(
      <AdminToastProvider>
        <McpCatalogView client={auditorClient} canWrite={false} />
      </AdminToastProvider>
    );
    await screen.findByTestId("admin-mcp-catalog-item-org_mcp_ctx7");
    expect(screen.queryByRole("button", { name: /删除 MCP / })).toBeNull();
    expect(screen.queryByTestId("mcp-delete-confirm-org_mcp_ctx7")).toBeNull();
  });

  it("renders WebToolsView for org_admin and hides write actions for auditor", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-web-tools"
    });
    const wtpItem: WebToolProviderSummary = {
      id: "wtp-ds-1",
      orgId: "org-1",
      name: "DeepSeek 官方联网搜索",
      type: "deepseek",
      baseUrl: "https://api.deepseek.com",
      credentialSource: "direct",
      linkedLlmProviderId: null,
      linkedLlmProviderName: null,
      apiKeyMasked: "sk-d...9999",
      apiKeyEnv: null,
      hasApiKey: true,
      extraConfig: {},
      enabled: true,
      remark: null,
      lastCheckedAt: now,
      lastCheckStatus: "ok",
      lastCheckLatencyMs: 95,
      createdAt: now,
      updatedAt: now
    };
    const updateCfgSpy = vi.fn(async (patch) => ({
      enabled: true,
      searchEnabled: true,
      fetchEnabled: true,
      defaultSearchProviderId: "wtp-ds-1",
      defaultFetchProviderId: "wtp-ds-1",
      fallbackSearchProviderIds: [],
      fallbackFetchProviderIds: [],
      defaultSearchCount: 10,
      defaultLocalization: "",
      maxFetchContentChars: 40000,
      timeoutMs: 20000,
      allowDomainPatterns: [],
      denyDomainPatterns: [],
      ...patch
    }));

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listWebToolProviders: vi.fn(async () => [wtpItem]),
      updateWebToolsConfig: updateCfgSpy
    });
    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    await screen.findByTestId("web-tools-view");
    expect(screen.getByText("DeepSeek 官方联网搜索")).toBeTruthy();
    expect(screen.getByTestId("add-web-tool-provider-btn")).toBeTruthy();

    // 勾选总开关并保存
    const enableCheckbox = screen.getByLabelText(/启用组织联网工具/);
    fireEvent.click(enableCheckbox);
    fireEvent.click(screen.getByTestId("save-web-tools-config-btn"));
    await waitFor(() => {
      expect(updateCfgSpy).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
    });

    // 切换为 auditor：导航可见，但所有写按钮隐藏
    cleanup();
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-web-tools"
    });
    const auditorClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      listWebToolProviders: vi.fn(async () => [wtpItem])
    });
    render(<App initialClient={auditorClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    await screen.findByTestId("web-tools-view");
    expect(screen.queryByTestId("add-web-tool-provider-btn")).toBeNull();
    expect(screen.queryByTestId("save-web-tools-config-btn")).toBeNull();
  });

  it("renders ProvidersModelsView loading/empty guide cards, supports Escape close with aria-expanded and success notice, enforces auditor isolation, and keeps sidebar brand readable (#146)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-146-providers"
    });

    const providerList: ControlProviderSummary[] = [];
    const createProviderSpy = vi.fn(async (input) => {
      const created: ControlProviderSummary = {
        id: "prov-new-146",
        orgId: "org-1",
        ownerUserId: null,
        scope: "org",
        name: input.name,
        type: input.type,
        baseUrl: input.baseUrl ?? null,
        apiKeyMasked: "sk-****1460",
        hasApiKey: true,
        enabled: true,
        createdAt: now,
        updatedAt: now
      };
      providerList.push(created);
      return created;
    });

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listProviders: vi.fn(async () => [...providerList]),
      listModels: vi.fn(async () => []),
      createProvider: createProviderSpy
    });

    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const brand = screen.getByTestId("admin-sidebar-brand");
    expect(brand.getAttribute("title")).toBe("Acme Corp");
    expect(within(brand).getByText("Acme Corp")).toBeTruthy();
    expect(within(brand).queryByText("Tracking Harness")).toBeNull();
    expect(within(brand).queryByText("中控中心")).toBeNull();

    // 切换到「供应商与模型」验证空态引导卡片
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    const emptyCard = await screen.findByTestId("admin-providers-empty");
    expect(within(emptyCard).getByText("尚未配置任何组织供应商")).toBeTruthy();

    const headerAddBtn = screen.getByTestId("admin-providers-add-btn");
    expect(headerAddBtn.getAttribute("aria-expanded")).toBe("false");

    // 点击空态内联新增按钮展开表单，再按 Escape 收起
    fireEvent.click(within(emptyCard).getByTestId("admin-providers-empty-add-btn"));
    expect(headerAddBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("添加组织级模型供应商")).toBeTruthy();
    expect(screen.queryByTestId("admin-providers-empty")).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByText("添加组织级模型供应商")).toBeNull();
      expect(headerAddBtn.getAttribute("aria-expanded")).toBe("false");
    });

    // 再次展开表单并创建供应商，验证成功提示条
    fireEvent.click(headerAddBtn);
    fireEvent.change(screen.getByLabelText("组织供应商名称"), {
      target: { value: "企业 OpenAI 主线路" }
    });
    fireEvent.click(screen.getByRole("button", { name: "保存供应商" }));

    await waitFor(() => {
      expect(createProviderSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
        "已添加组织供应商「企业 OpenAI 主线路」"
      );
      expect(screen.getByTestId("admin-provider-card-prov-new-146")).toBeTruthy();
    });

    // 验证只读审计员在空态下仅见只读提示且不渲染任何写操作按钮
    cleanup();
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-146-providers"
    });
    const auditorClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      listProviders: vi.fn(async () => []),
      listModels: vi.fn(async () => [])
    });
    render(<App initialClient={auditorClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    const auditorEmpty = await screen.findByTestId("admin-providers-empty");
    expect(within(auditorEmpty).getByText(/请联系组织管理员添加并发布可用模型/)).toBeTruthy();
    expect(screen.queryByTestId("admin-providers-add-btn")).toBeNull();
    expect(screen.queryByTestId("admin-providers-empty-add-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: /新增组织供应商/ })).toBeNull();
  });

  it("uses defined surface tokens, supports Escape/IME form closing with title, and sets default cursor on WebToolsView for auditor (#154)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-154-web-tools"
    });

    const primaryProvider: WebToolProviderSummary = {
      id: "wtp-ds-1",
      orgId: "org-1",
      name: "DeepSeek 官方联网搜索",
      type: "deepseek",
      baseUrl: "https://api.deepseek.com",
      credentialSource: "direct",
      linkedLlmProviderId: null,
      linkedLlmProviderName: null,
      apiKeyMasked: "sk-d...1111",
      apiKeyEnv: null,
      hasApiKey: true,
      extraConfig: {},
      enabled: true,
      remark: null,
      lastCheckedAt: now,
      lastCheckStatus: "ok",
      lastCheckLatencyMs: 90,
      createdAt: now,
      updatedAt: now
    };
    const backupProvider: WebToolProviderSummary = {
      ...primaryProvider,
      id: "wtp-ds-2",
      name: "DeepSeek 备用节点",
      apiKeyMasked: "sk-d...2222"
    };

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      getWebToolsConfig: vi.fn(async () => ({
        enabled: true,
        searchEnabled: true,
        fetchEnabled: true,
        defaultSearchProviderId: "wtp-ds-1",
        defaultFetchProviderId: "wtp-ds-1",
        fallbackSearchProviderIds: [],
        fallbackFetchProviderIds: [],
        defaultSearchCount: 10,
        defaultLocalization: "",
        maxFetchContentChars: 40000,
        timeoutMs: 20000,
        allowDomainPatterns: [],
        denyDomainPatterns: []
      })),
      listWebToolProviders: vi.fn(async () => [primaryProvider, backupProvider])
    });

    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    const view = await screen.findByTestId("web-tools-view");
    await screen.findByTestId("web-tool-provider-row-wtp-ds-1");

    // 1. 全视图不得残留未定义的 --bg-surface，且各控件绑定正确表面令牌
    expect(view.innerHTML).not.toContain("--bg-surface");

    const defaultSearchSelect = within(view).getByLabelText("默认搜索供应商") as HTMLSelectElement;
    const defaultFetchSelect = within(view).getByLabelText("默认抓取供应商") as HTMLSelectElement;
    expect(defaultSearchSelect.classList).toContain("bg-composer");
    expect(defaultFetchSelect.classList).toContain("bg-composer");
    expect(defaultSearchSelect.style.backgroundColor).toBe("");
    expect(defaultFetchSelect.style.backgroundColor).toBe("");

    const fallbackChips = within(view)
      .getAllByText("DeepSeek 备用节点")
      .map((el) => el.closest("label"))
      .filter((el): el is HTMLLabelElement => Boolean(el));
    expect(fallbackChips).toHaveLength(2);
    for (const chip of fallbackChips) {
      expect(chip.classList).toContain("bg-composer");
      expect(chip.style.backgroundColor).toBe("");
      expect(chip.className).toContain("cursor-pointer");
    }

    for (const labelRe of [
      /默认返回条数/,
      /默认本地化地区\/IP/,
      /单页最大返回字符数/,
      /请求超时（毫秒）/,
      /允许抓取域名白名单/,
      /禁止抓取域名黑名单/
    ]) {
      const inputEl = within(view).getByLabelText(labelRe) as HTMLInputElement;
      expect(inputEl.classList).toContain("bg-composer");
      expect(inputEl.style.backgroundColor).toBe("");
    }

    const rowEl = within(view).getByTestId("web-tool-provider-row-wtp-ds-1");
    expect(rowEl.classList).toContain("bg-sidebar");
    expect(rowEl.style.backgroundColor).toBe("");
    const todayBtn = within(view).getByRole("button", { name: "今日" });
    expect(todayBtn.classList).toContain("bg-composer");
    expect(todayBtn.style.backgroundColor).toBe("");
    const sevenDaysBtn = within(view).getByRole("button", { name: "近 7 天" });
    expect(sevenDaysBtn.classList).toContain("bg-composer");
    expect(sevenDaysBtn.style.backgroundColor).toBe("");

    // 2. 新增与编辑表单表面令牌、关闭按钮 title、IME 保护与 Escape 收起
    const addBtn = within(view).getByTestId("add-web-tool-provider-btn");
    expect(addBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(addBtn);

    const providerForm = within(view).getByTestId("web-tool-provider-form");
    expect(addBtn.getAttribute("aria-expanded")).toBe("true");
    expect(providerForm.classList).toContain("bg-sidebar");
    expect(providerForm.style.backgroundColor).toBe("");
    const closeBtn = within(providerForm).getByRole("button", { name: "关闭表单" });
    expect(closeBtn.getAttribute("title")).toBe("关闭表单");

    // IME 组字期间按 Escape 不得关闭表单
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(within(view).queryByTestId("web-tool-provider-form")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(within(view).queryByTestId("web-tool-provider-form")).toBeNull();
      expect(addBtn.getAttribute("aria-expanded")).toBe("false");
    });

    // 进入编辑态后按 Escape 收起并重置编辑上下文
    const editBtn = within(view).getByRole("button", { name: "编辑 DeepSeek 官方联网搜索" });
    expect(editBtn.getAttribute("title")).toBe("编辑 DeepSeek 官方联网搜索");
    fireEvent.click(editBtn);
    expect(within(view).getByText("编辑联网供应商")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(within(view).queryByTestId("web-tool-provider-form")).toBeNull();
    });
    fireEvent.click(addBtn);
    expect(within(view).getByText("添加联网供应商")).toBeTruthy();

    // 管理员态 3 个策略开关保持 cursor-pointer
    for (const labelRe of [/启用组织联网工具/, /开放网页搜索/, /开放网页抓取/]) {
      const checkbox = within(view).getByLabelText(labelRe) as HTMLInputElement;
      const labelEl = checkbox.closest("label");
      expect(labelEl?.className).toContain("cursor-pointer");
      expect(labelEl?.className).not.toContain("cursor-default");
      expect(labelEl?.className).not.toContain("opacity-75");
    }

    // 3. auditor 只读模式下 3 个开关与回退芯片切换为 cursor-default opacity-75 且写操作不可见
    cleanup();
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-154-web-tools"
    });
    const auditorClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      getWebToolsConfig: vi.fn(async () => ({
        enabled: true,
        searchEnabled: true,
        fetchEnabled: true,
        defaultSearchProviderId: "wtp-ds-1",
        defaultFetchProviderId: "wtp-ds-1",
        fallbackSearchProviderIds: [],
        fallbackFetchProviderIds: [],
        defaultSearchCount: 10,
        defaultLocalization: "",
        maxFetchContentChars: 40000,
        timeoutMs: 20000,
        allowDomainPatterns: [],
        denyDomainPatterns: []
      })),
      listWebToolProviders: vi.fn(async () => [primaryProvider, backupProvider])
    });

    render(<App initialClient={auditorClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    const auditorView = await screen.findByTestId("web-tools-view");
    await screen.findByTestId("web-tool-provider-row-wtp-ds-1");
    expect(auditorView.innerHTML).not.toContain("--bg-surface");

    for (const labelRe of [/启用组织联网工具/, /开放网页搜索/, /开放网页抓取/]) {
      const checkbox = within(auditorView).getByLabelText(labelRe) as HTMLInputElement;
      const labelEl = checkbox.closest("label");
      expect(checkbox.disabled).toBe(true);
      expect(labelEl?.className).toContain("cursor-default");
      expect(labelEl?.className).toContain("opacity-75");
      expect(labelEl?.className).not.toContain("cursor-pointer");
    }

    const auditorFallbackChips = within(auditorView)
      .getAllByText("DeepSeek 备用节点")
      .map((el) => el.closest("label"))
      .filter((el): el is HTMLLabelElement => Boolean(el));
    expect(auditorFallbackChips).toHaveLength(2);
    for (const chip of auditorFallbackChips) {
      expect(chip.className).toContain("cursor-default");
      expect(chip.className).toContain("opacity-75");
      expect(chip.className).not.toContain("cursor-pointer");
    }

    expect(within(auditorView).queryByTestId("add-web-tool-provider-btn")).toBeNull();
    expect(within(auditorView).queryByTestId("save-web-tools-config-btn")).toBeNull();
  });

  it("supports system theme preference with matchMedia dark detection and aria-pressed state", async () => {
    const originalMatchMedia = window.matchMedia;
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-system-theme"
    });
    window.localStorage.removeItem("tracking-harness:admin-theme");

    window.matchMedia = vi.fn(() => ({
      matches: true,
      media: "(prefers-color-scheme: dark)",
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    })) as unknown as typeof window.matchMedia;

    try {
      const mockClient = makeMockAdminClient({
        refreshWithToken: vi.fn(async () => makeTokens("org_admin"))
      });

      render(<App initialClient={mockClient} />);
      await waitFor(() => {
        expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
      const systemBtn = screen.getByRole("button", { name: "跟随系统" });
      fireEvent.click(systemBtn);

      expect(window.localStorage.getItem("tracking-harness:admin-theme")).toBe("system");
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(systemBtn.getAttribute("aria-pressed")).toBe("true");
    } finally {
      window.localStorage.removeItem("tracking-harness:admin-theme");
      document.documentElement.classList.remove("dark");
      window.matchMedia = originalMatchMedia;
    }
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

    const filterInput = screen.getByLabelText("按动作过滤审计日志") as HTMLInputElement;
    expect(filterInput.parentElement?.className).toContain("w-72");
    expect(filterInput.parentElement?.className).toContain("sm:w-80");
    expect(screen.queryByTestId("audit-action-filter-clear")).toBeNull();

    fireEvent.change(filterInput, { target: { value: "auth" } });
    const clearBtn = screen.getByTestId("audit-action-filter-clear");
    expect(clearBtn.getAttribute("aria-label")).toBe("清空动作过滤条件");

    const filterForm = filterInput.closest("form");
    expect(filterForm).toBeTruthy();
    fireEvent.submit(filterForm!);
    await waitFor(() => {
      expect(listAuditLogsSpy).toHaveBeenLastCalledWith({
        action: "auth",
        result: undefined,
        limit: 20,
        offset: 0
      });
    });

    fireEvent.click(clearBtn);
    expect(filterInput.value).toBe("");
    await waitFor(() => {
      expect(listAuditLogsSpy).toHaveBeenLastCalledWith({
        action: undefined,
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

  it("handles WebToolsView disabled sub-toggles, policy status bar, credential labels, collapse button guard, action notices and auditor empty state (#161)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-161-web-tools"
    });

    const deepseekLlmProvider: ControlProviderSummary = {
      id: "prov-ds-llm-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      name: "组织 DeepSeek 主线路",
      type: "deepseek",
      baseUrl: "https://api.deepseek.com",
      apiKeyMasked: "sk-ds****8899",
      hasApiKey: true,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };

    const webToolStore: WebToolProviderSummary[] = [];
    let currentConfig = {
      enabled: false,
      searchEnabled: true,
      fetchEnabled: true,
      defaultSearchProviderId: null as string | null,
      defaultFetchProviderId: null as string | null,
      fallbackSearchProviderIds: [] as string[],
      fallbackFetchProviderIds: [] as string[],
      defaultSearchCount: 10,
      defaultLocalization: "",
      maxFetchContentChars: 40000,
      timeoutMs: 20000,
      allowDomainPatterns: [] as string[],
      denyDomainPatterns: [] as string[]
    };

    const updateCfgSpy = vi.fn(async (patch) => {
      currentConfig = { ...currentConfig, ...patch };
      return { ...currentConfig };
    });

    const createWebToolSpy = vi.fn(async (input) => {
      const created: WebToolProviderSummary = {
        id: "wtp-161",
        orgId: "org-1",
        name: input.name,
        type: input.type,
        baseUrl: input.baseUrl ?? "https://api.deepseek.com",
        credentialSource: input.credentialSource ?? "direct",
        linkedLlmProviderId: input.linkedLlmProviderId ?? null,
        linkedLlmProviderName:
          input.credentialSource === "linked_llm_provider" ? "组织 DeepSeek 主线路" : null,
        apiKeyMasked: input.credentialSource === "direct" ? "sk-wt****1610" : null,
        apiKeyEnv: input.apiKeyEnv ?? null,
        hasApiKey: true,
        extraConfig: {},
        enabled: input.enabled ?? true,
        remark: input.remark ?? null,
        lastCheckedAt: null,
        lastCheckStatus: null,
        lastCheckLatencyMs: null,
        createdAt: now,
        updatedAt: now
      };
      webToolStore.push(created);
      return created;
    });

    const updateWebToolSpy = vi.fn(async (id, patch) => {
      const idx = webToolStore.findIndex((item) => item.id === id);
      const updated: WebToolProviderSummary = {
        ...webToolStore[idx]!,
        ...patch,
        name: patch.name ?? webToolStore[idx]!.name,
        enabled: patch.enabled ?? webToolStore[idx]!.enabled,
        updatedAt: now
      };
      webToolStore[idx] = updated;
      return updated;
    });

    const deleteWebToolSpy = vi.fn(async (id) => {
      const idx = webToolStore.findIndex((item) => item.id === id);
      if (idx >= 0) webToolStore.splice(idx, 1);
      return { deleted: true };
    });

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listProviders: vi.fn(async () => [deepseekLlmProvider]),
      getWebToolsConfig: vi.fn(async () => ({ ...currentConfig })),
      updateWebToolsConfig: updateCfgSpy,
      listWebToolProviders: vi.fn(async () => [...webToolStore]),
      createWebToolProvider: createWebToolSpy,
      updateWebToolProvider: updateWebToolSpy,
      deleteWebToolProvider: deleteWebToolSpy
    });

    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    const view = await screen.findByTestId("web-tools-view");

    // 1. 总开关关闭时：两个子开关具备禁用视觉降阶（opacity-60 + cursor-not-allowed）与提示
    const searchToggleCard = await within(view).findByTestId("web-tools-search-toggle");
    const fetchToggleCard = within(view).getByTestId("web-tools-fetch-toggle");
    const searchCheckbox = within(searchToggleCard).getByRole("checkbox") as HTMLInputElement;
    const fetchCheckbox = within(fetchToggleCard).getByRole("checkbox") as HTMLInputElement;
    expect(searchCheckbox.disabled).toBe(true);
    expect(fetchCheckbox.disabled).toBe(true);
    expect(searchToggleCard.className).toContain("opacity-60");
    expect(searchToggleCard.className).toContain("cursor-not-allowed");
    expect(fetchToggleCard.className).toContain("opacity-60");
    expect(fetchToggleCard.className).toContain("cursor-not-allowed");
    expect(searchToggleCard.textContent).toContain("需先启用组织联网工具");
    expect(fetchToggleCard.textContent).toContain("需先启用组织联网工具");

    // 策略状态栏初始显示「已同步」，勾选总开关后切为「存在未保存变更」，支持放弃更改与保存反馈
    const statusBar = within(view).getByTestId("web-tools-policy-status-bar");
    expect(within(statusBar).getByText("已同步")).toBeTruthy();
    const saveCfgBtn = within(statusBar).getByTestId("save-web-tools-config-btn") as HTMLButtonElement;
    expect(saveCfgBtn.disabled).toBe(true);

    const enableCheckbox = within(view).getByLabelText(/启用组织联网工具/) as HTMLInputElement;
    fireEvent.click(enableCheckbox);
    expect(searchCheckbox.disabled).toBe(false);
    expect(fetchCheckbox.disabled).toBe(false);
    expect(searchToggleCard.className).toContain("cursor-pointer");
    expect(searchToggleCard.className).not.toContain("opacity-60");
    expect(searchToggleCard.textContent).not.toContain("需先启用组织联网工具");
    expect(within(statusBar).getByTestId("web-tools-config-unsaved-notice")).toBeTruthy();
    expect(saveCfgBtn.disabled).toBe(false);

    fireEvent.click(within(statusBar).getByTestId("discard-web-tools-config-btn"));
    expect(within(statusBar).queryByTestId("web-tools-config-unsaved-notice")).toBeNull();
    expect(within(statusBar).getByText("已同步")).toBeTruthy();
    expect(searchCheckbox.disabled).toBe(true);

    fireEvent.click(enableCheckbox);
    fireEvent.click(saveCfgBtn);
    await waitFor(() => {
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("已保存并同步");
      expect(within(statusBar).getByText("已同步")).toBeTruthy();
    });

    // 2. 管理员空态中文化且不含 Search & Fetch；展开表单后右上角切换为「收起表单」
    const emptyBox = within(view).getByTestId("web-tool-providers-empty");
    expect(emptyBox.textContent).toContain("新增联网供应商");
    expect(emptyBox.textContent).not.toContain("Search & Fetch");

    const toggleFormBtn = within(view).getByTestId("add-web-tool-provider-btn");
    expect(toggleFormBtn.textContent).toContain("新增联网供应商");
    fireEvent.click(toggleFormBtn);

    const form = within(view).getByTestId("web-tool-provider-form");
    expect(toggleFormBtn.getAttribute("aria-expanded")).toBe("true");
    expect(toggleFormBtn.textContent).toContain("收起表单");
    expect(form.textContent).not.toContain("Search & Fetch");

    // 3. 三种凭据来源均具可见 <label> 与 aria-label，独立密钥保持 password 且不含白皮书式加密长文
    const linkedSelect = within(form).getByLabelText("关联组织模型供应商") as HTMLButtonElement;
    expect(linkedSelect.getAttribute("data-select-trigger")).toBe("true");
    expect(linkedSelect.getAttribute("aria-haspopup")).toBe("listbox");

    fireEvent.click(within(form).getByRole("button", { name: "服务端环境变量" }));
    const envInput = within(form).getByLabelText("服务端环境变量名") as HTMLInputElement;
    expect(envInput.type).toBe("text");

    fireEvent.click(within(form).getByRole("button", { name: "独立托管密钥" }));
    const apiKeyInput = within(form).getByLabelText(/独立 API Key/) as HTMLInputElement;
    expect(apiKeyInput.type).toBe("password");
    expect(form.textContent).not.toContain("AES-256-GCM");

    fireEvent.change(apiKeyInput, { target: { value: "sk-secret-web-161" } });
    fireEvent.click(within(form).getByRole("button", { name: "确认添加" }));

    await waitFor(() => {
      const viewport = screen.getByTestId("admin-toast-viewport");
      expect(viewport.textContent).toContain("已添加联网供应商「DeepSeek 官方联网搜索」");
    });

    // 关闭操作成功提示条
    for (const closeBtn of screen.getAllByRole("button", { name: "关闭通知" })) {
      fireEvent.click(closeBtn);
    }
    expect(screen.queryByTestId("admin-toast-viewport")).toBeNull();

    // 4. 编辑态下右上角切换为「收起表单」，防止误触覆盖；编辑/启停/删除均从右上角弹出通知
    fireEvent.click(within(view).getByRole("button", { name: "编辑 DeepSeek 官方联网搜索" }));
    const editForm = within(view).getByTestId("web-tool-provider-form");
    expect(within(editForm).getByText("编辑联网供应商")).toBeTruthy();
    expect(toggleFormBtn.textContent).toContain("收起表单");

    const nameInput = within(editForm).getByLabelText("展示名称") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "DeepSeek 主线路" } });
    fireEvent.click(within(editForm).getByRole("button", { name: "保存修改" }));

    await waitFor(() => {
      expect(updateWebToolSpy).toHaveBeenCalled();
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
        "已更新联网供应商「DeepSeek 主线路」"
      );
    });

    const row = await within(view).findByTestId("web-tool-provider-row-wtp-161");
    fireEvent.click(within(row).getByRole("button", { name: "停用" }));
    await waitFor(() => {
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
        "已停用联网供应商「DeepSeek 主线路」"
      );
    });

    fireEvent.click(within(row).getByRole("button", { name: "删除 DeepSeek 主线路" }));
    fireEvent.click(within(row).getByRole("button", { name: "确认删除 DeepSeek 主线路" }));
    await waitFor(() => {
      expect(deleteWebToolSpy).toHaveBeenCalledWith("wtp-161");
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
        "已删除联网供应商「DeepSeek 主线路」"
      );
    });

    // 5. auditor 只读角色在列表为空时仅见只读引导文案，不含操作按钮与 Search & Fetch
    cleanup();
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-161-web-tools"
    });
    const auditorClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      getWebToolsConfig: vi.fn(async () => ({
        ...currentConfig,
        enabled: false
      })),
      listWebToolProviders: vi.fn(async () => [])
    });

    render(<App initialClient={auditorClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    const auditorView = await screen.findByTestId("web-tools-view");

    const auditorEmpty = await within(auditorView).findByTestId("web-tool-providers-empty");
    expect(auditorEmpty.textContent).toContain("当前组织暂未配置联网工具供应商，请联系组织管理员添加");
    expect(auditorEmpty.textContent).not.toContain("新增联网供应商");
    expect(auditorEmpty.textContent).not.toContain("Search & Fetch");
    expect(within(auditorView).queryByTestId("add-web-tool-provider-btn")).toBeNull();
    expect(within(auditorView).queryByTestId("save-web-tools-config-btn")).toBeNull();
    expect(within(within(auditorView).getByTestId("web-tools-policy-status-bar")).getByText("已同步")).toBeTruthy();

    for (const labelRe of [/启用组织联网工具/, /开放网页搜索/, /开放网页抓取/]) {
      const checkbox = within(auditorView).getByLabelText(labelRe) as HTMLInputElement;
      const labelEl = checkbox.closest("label");
      expect(checkbox.disabled).toBe(true);
      expect(labelEl?.className).toContain("cursor-default");
    }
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

  it("supports multi-select granted users via DropdownButton without closing on pick", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-dropdown"
    });
    let currentModels: ControlModelSummary[] = [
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
        grantedUserIds: [],
        createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-01T00:00:00.000Z"
      }
    ];
    const upsertModelSpy = vi.fn(async (input: { visibility?: "org_all" | "selected_users"; grantedUserIds?: string[] }) => {
      currentModels = [
        {
          ...currentModels[0]!,
          visibility: input.visibility ?? currentModels[0]!.visibility,
          grantedUserIds: input.grantedUserIds ?? currentModels[0]!.grantedUserIds ?? []
        }
      ];
      return currentModels[0]!;
    });

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listModels: vi.fn(async () => currentModels),
      upsertModel: upsertModelSpy as AdminControlCenterClient["upsertModel"]
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("供应商与模型"));
    const providersView = await screen.findByTestId("admin-providers-view");

    const visibilitySelect = within(providersView).getByLabelText("gpt-4o 可见范围");
    selectCustomSelectOption(visibilitySelect, "selected_users");

    const membersTrigger = await within(providersView).findByRole("button", {
      name: "gpt-4o 授权成员"
    });
    expect(membersTrigger.textContent).toContain("选择授权成员");

    fireEvent.click(membersTrigger);
    const membersMenu = screen.getByRole("menu", { name: "gpt-4o 授权成员列表" });
    fireEvent.click(within(membersMenu).getByRole("menuitemcheckbox", { name: "org_admin@acme.dev" }));

    await waitFor(() => {
      expect(upsertModelSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          visibility: "selected_users",
          grantedUserIds: ["u-org_admin"]
        })
      );
      expect(membersTrigger.textContent).toContain("已授权 1 人");
    });

    // 多选模式下菜单保持展开，可连续勾选第二位成员
    const openMenu = screen.getByRole("menu", { name: "gpt-4o 授权成员列表" });
    fireEvent.click(within(openMenu).getByRole("menuitemcheckbox", { name: "member@acme.dev" }));

    await waitFor(() => {
      expect(upsertModelSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          visibility: "selected_users",
          grantedUserIds: ["u-org_admin", "u-member"]
        })
      );
      expect(membersTrigger.textContent).toContain("已授权 2 人");
    });
  });

  it("enforces cloud session-space limits in PolicyView, hides workspace quota targets, and removes workspaces from MyResourcesView (#246)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-246"
    });
    const updateOrgSpy = vi.fn(async (patch: Partial<OrganizationSummary>) => ({
      ...makeOrg(),
      ...patch
    }));
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      updateOrganization: updateOrgSpy as AdminControlCenterClient["updateOrganization"]
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    expect(await screen.findByText("运行中 / 保留会话空间")).toBeTruthy();
    expect(screen.queryByText(/最大工作区总数/)).toBeNull();

    const nav = screen.getByLabelText("中控台导航");
    expect(within(nav).queryByText("工作区与沙箱")).toBeNull();
    expect(within(nav).queryByText("我的工作区与模型")).toBeNull();
    expect(within(nav).getByText("会话空间")).toBeTruthy();
    expect(within(nav).getByText("我的模型与策略")).toBeTruthy();

    // 1. PolicyView: 三项会话空间限额且不含 "最大工作区总数"
    fireEvent.click(within(nav).getByText("安全策略"));
    const policyView = await screen.findByTestId("admin-policy-view");
    expect(policyView.textContent).not.toContain("最大工作区总数");
    expect(within(policyView).getByLabelText("最大同时运行会话空间数")).toBeTruthy();
    expect(within(policyView).getByLabelText("最大保留会话空间数")).toBeTruthy();
    expect(within(policyView).getByLabelText("会话空间保留天数")).toBeTruthy();

    fireEvent.change(within(policyView).getByLabelText("最大同时运行会话空间数"), {
      target: { value: "6" }
    });
    fireEvent.change(within(policyView).getByLabelText("最大保留会话空间数"), {
      target: { value: "15" }
    });
    fireEvent.change(within(policyView).getByLabelText("会话空间保留天数"), {
      target: { value: "14" }
    });
    fireEvent.click(within(policyView).getByRole("button", { name: "保存组织策略" }));
    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          maxRunningSessionSpaces: 6,
          maxRetainedSessionSpaces: 15,
          sessionSpaceRetentionDays: 14
        })
      );
    });

    // 2. QuotasUsageView: 目标维度仅包含 组织 / 成员 / 模型，不含 工作区
    fireEvent.click(within(nav).getByText("配额与用量"));
    const quotasView = await screen.findByTestId("admin-quotas-usage-view");
    const targetTypeTrigger = within(quotasView).getByLabelText("目标维度");
    const targetTypeOpts = readCustomSelectOptions(targetTypeTrigger);
    expect(targetTypeOpts.map((o) => o.value)).toEqual(["org", "user", "model"]);
    expect(targetTypeOpts.some((o) => o.text.includes("工作区"))).toBe(false);

    // 3. MyResourcesView: 不包含工作区列表与创建表单
    fireEvent.click(within(nav).getByText("我的模型与策略"));
    const myRes = await screen.findByTestId("portal-my-resources-view");
    expect(myRes.textContent).not.toContain("新建工作区");
    expect(within(myRes).queryByPlaceholderText(/工作区/)).toBeNull();
  });

  it("configures organization-wide Bot running model in ProvidersModelsView and enforces auditor read-only isolation", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-bot-model"
    });

    const prov: ControlProviderSummary = {
      id: "prov-bot-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      name: "OpenAI 主线路",
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKeyMasked: "sk-****8888",
      hasApiKey: true,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    const modelA: ControlModelSummary = {
      id: "mod-bot-a",
      providerId: prov.id,
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      providerType: "openai",
      providerName: prov.name,
      modelKey: "gpt-5.2",
      label: "GPT-5.2",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      reasoningEffort: "high",
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModelIds: [],
      inputPricePerMtok: 0,
      outputPricePerMtok: 0,
      currency: "USD",
      visibility: "org_all",
      createdAt: now,
      updatedAt: now
    };
    let currentOrg = makeOrg();
    const updateOrgSpy = vi.fn(
      async (patch: {
        botModelId?: string | null;
        botReasoningEffort?: string | null;
        botRouterModelId?: string | null;
        botRouterReasoningEffort?: string | null;
        botMaxWorkers?: number;
      }) => {
        currentOrg = {
          ...currentOrg,
          botModelId: patch.botModelId ?? null,
          botReasoningEffort: (patch.botReasoningEffort ?? null) as OrganizationSummary["botReasoningEffort"],
          botRouterModelId: patch.botRouterModelId ?? null,
          botRouterReasoningEffort: (patch.botRouterReasoningEffort ??
            null) as OrganizationSummary["botRouterReasoningEffort"],
          botMaxWorkers: patch.botMaxWorkers ?? currentOrg.botMaxWorkers ?? 3
        };
        return currentOrg;
      }
    );

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listProviders: vi.fn(async () => [prov]),
      listModels: vi.fn(async () => [modelA]),
      getOrganization: vi.fn(async () => currentOrg),
      updateOrganization: updateOrgSpy as AdminControlCenterClient["updateOrganization"]
    });

    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    const botModelCard = await screen.findByTestId("admin-bot-model-card");
    const selectTrigger = within(botModelCard).getByTestId("admin-bot-model-select");
    const opts = readCustomSelectOptions(selectTrigger);
    expect(opts.some((o) => o.value === "mod-bot-a" && o.text.includes("GPT-5.2"))).toBe(true);

    // 选择执行模型、推理强度（「最高」）、调度模型与并行上限并保存
    fireEvent.click(selectTrigger);
    const listbox = getCustomSelectListbox(selectTrigger);
    const targetOpt = Array.from(listbox.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (el) => el.dataset.value === "mod-bot-a"
    )!;
    fireEvent.click(targetOpt);

    const botEffortSelect = within(botModelCard).getByTestId("admin-bot-reasoning-effort-select");
    expect(readCustomSelectOptions(botEffortSelect).some((o) => o.value === "max" && o.text === "最高")).toBe(true);
    selectCustomSelectOption(botEffortSelect, "max");

    const routerSelect = within(botModelCard).getByTestId("admin-bot-router-model-select");
    selectCustomSelectOption(routerSelect, "mod-bot-a");
    const routerEffortSelect = within(botModelCard).getByTestId("admin-bot-router-reasoning-effort-select");
    selectCustomSelectOption(routerEffortSelect, "low");

    const maxWorkersInput = within(botModelCard).getByTestId("admin-bot-max-workers-input") as HTMLInputElement;
    fireEvent.change(maxWorkersInput, { target: { value: "6" } });

    fireEvent.click(within(botModelCard).getByTestId("admin-bot-model-save-btn"));

    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith({
        botModelId: "mod-bot-a",
        botReasoningEffort: "max",
        botRouterModelId: "mod-bot-a",
        botRouterReasoningEffort: "low",
        botMaxWorkers: 6
      });
      expect(within(screen.getByTestId("admin-model-row-mod-bot-a")).getByText("Bot 运行模型")).toBeTruthy();
      expect(within(screen.getByTestId("admin-model-row-mod-bot-a")).getByText("Bot 调度模型")).toBeTruthy();
      expect(within(botModelCard).getByText("推理：最高")).toBeTruthy();
      expect(within(botModelCard).getByText("并发上限：6")).toBeTruthy();
    });

    // 审计员仅只读查看，不可保存
    cleanup();
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-bot-model"
    });
    const auditorClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      listProviders: vi.fn(async () => [prov]),
      listModels: vi.fn(async () => [modelA]),
      getOrganization: vi.fn(async () => currentOrg)
    });
    render(<App initialClient={auditorClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    const auditorCard = await screen.findByTestId("admin-bot-model-card");
    expect((within(auditorCard).getByTestId("admin-bot-model-select") as HTMLButtonElement).disabled).toBe(true);
    expect((within(auditorCard).getByTestId("admin-bot-reasoning-effort-select") as HTMLButtonElement).disabled).toBe(true);
    expect((within(auditorCard).getByTestId("admin-bot-router-model-select") as HTMLButtonElement).disabled).toBe(true);
    expect((within(auditorCard).getByTestId("admin-bot-max-workers-input") as HTMLInputElement).disabled).toBe(true);
    expect(within(auditorCard).queryByTestId("admin-bot-model-save-btn")).toBeNull();
  });

  it("validates top-right auto-dismissing AdminToast (manual close, timer dismiss, hover pause), single-row provider header, modal-based add/edit, and image/video gen params", async () => {
    vi.useFakeTimers();
    try {
      const ToastProbe: React.FC = () => {
        const toast = useAdminToast();
        return (
          <div>
            <button type="button" onClick={() => toast.success("保存成功")}>
              触发成功通知
            </button>
            <button type="button" onClick={() => toast.error("操作失败")}>
              触发错误通知
            </button>
          </div>
        );
      };
      render(
        <AdminToastProvider>
          <ToastProbe />
        </AdminToastProvider>
      );

      // 1. 弹出右上角通知，验证固定右上角容器与手动关闭按钮
      fireEvent.click(screen.getByRole("button", { name: "触发成功通知" }));
      const viewport = screen.getByTestId("admin-toast-viewport");
      expect(viewport.className).toContain("fixed");
      expect(viewport.className).toContain("right-4");
      expect(viewport.className).toContain("top-4");

      const firstItem = screen.getByTestId("admin-toast-item");
      expect(firstItem.textContent).toContain("保存成功");

      // 悬停暂停自动消失，即使经过 5 秒也不消失
      fireEvent.mouseEnter(firstItem);
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.getByTestId("admin-toast-item")).toBeTruthy();

      // 移开鼠标后经过剩余时间自动消失
      fireEvent.mouseLeave(firstItem);
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.queryByTestId("admin-toast-item")).toBeNull();

      // 点击关闭按钮立即移除错误通知
      fireEvent.click(screen.getByRole("button", { name: "触发错误通知" }));
      const errItem = screen.getByTestId("admin-toast-item");
      expect(errItem.getAttribute("role")).toBe("alert");
      fireEvent.click(within(errItem).getByRole("button", { name: "关闭通知" }));
      expect(screen.queryByTestId("admin-toast-item")).toBeNull();
    } finally {
      vi.useRealTimers();
    }

    cleanup();

    // 2. 验证供应商列表头部与按钮处于同一行、展开不显示内联空白表单、点击新增模型弹窗配置生图与生视频参数
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-media-gen"
    });
    const upsertModelSpy = vi.fn(async (input: ControlModelUpsertInput) => ({
      id: "mod-media-1",
      providerId: input.providerId,
      orgId: "org-1",
      ownerUserId: null,
      scope: "org" as const,
      providerType: "openai" as const,
      providerName: "主供应商",
      modelKey: input.modelKey,
      label: input.label,
      enabled: true,
      catalogModelId: input.catalogModelId ?? null,
      supportsVision: Boolean(input.supportsVision),
      supportsImageGeneration: Boolean(input.supportsImageGeneration),
      imageGenerationConfig: input.imageGenerationConfig ?? null,
      supportsVideoGeneration: Boolean(input.supportsVideoGeneration),
      videoGenerationConfig: input.videoGenerationConfig ?? null,
      supportsReasoning: Boolean(input.supportsReasoning),
      supportedReasoningEfforts: input.supportedReasoningEfforts ?? [],
      reasoningEffort: input.reasoningEffort,
      contextWindowTokens: input.contextWindowTokens ?? 128_000,
      maxOutputTokens: input.maxOutputTokens ?? 16_384,
      temperature: 0.2,
      fallbackModelIds: [],
      inputPricePerMtok: input.inputPricePerMtok ?? 0,
      outputPricePerMtok: input.outputPricePerMtok ?? 0,
      currency: "USD",
      visibility: "org_all" as const,
      createdAt: now,
      updatedAt: now
    }));

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      upsertModel: upsertModelSpy
    });

    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));

    const provCard = await screen.findByTestId("admin-provider-card-prov-org-1");
    const provHeader = within(provCard).getByTestId("admin-provider-header-prov-org-1");
    const checkBtn = within(provCard).getByRole("button", { name: /测速/ });
    // 供应商标题与操作按钮位于同一 header 行内
    expect(provHeader.parentElement?.parentElement).toBe(checkBtn.parentElement?.parentElement?.parentElement);

    // 展开态下没有空白的新增模型表单
    expect(within(provCard).queryByTestId("admin-add-model-form-prov-org-1")).toBeNull();

    // 点击「新增模型」弹出浮动模态框并开启生图、生视频与最高推理参数
    fireEvent.click(within(provCard).getByTestId("admin-provider-add-model-btn-prov-org-1"));
    const modal = await screen.findByTestId("admin-model-editor-modal");
    const form = within(modal).getByTestId("admin-add-model-form-prov-org-1");

    fireEvent.change(within(form).getByLabelText("为 prov-org-1 添加模型 ID"), {
      target: { value: "omni-studio-v1" }
    });
    fireEvent.click(within(form).getByLabelText("支持生图"));
    selectCustomSelectOption(within(form).getByLabelText("生图默认分辨率"), "1024x1024");
    selectCustomSelectOption(within(form).getByLabelText("生图默认宽高比"), "1:1");
    selectCustomSelectOption(within(form).getByLabelText("生图默认画质"), "hd");
    fireEvent.change(within(form).getByLabelText("单次最大生图张数"), { target: { value: "4" } });

    fireEvent.click(within(form).getByLabelText("支持生视频"));
    selectCustomSelectOption(within(form).getByLabelText("生视频默认分辨率"), "1080p");
    selectCustomSelectOption(within(form).getByLabelText("生视频默认宽高比"), "16:9");
    fireEvent.change(within(form).getByLabelText("生视频默认时长"), { target: { value: "10" } });
    fireEvent.change(within(form).getByLabelText("生视频默认帧率"), { target: { value: "30" } });

    fireEvent.click(within(form).getByRole("button", { name: "添加模型" }));

    await waitFor(() => {
      expect(upsertModelSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          modelKey: "omni-studio-v1",
          supportsImageGeneration: true,
          imageGenerationConfig: {
            defaultResolution: "1024x1024",
            defaultAspectRatio: "1:1",
            defaultQuality: "hd",
            maxCount: 4
          },
          supportsVideoGeneration: true,
          videoGenerationConfig: {
            defaultResolution: "1080p",
            defaultAspectRatio: "16:9",
            defaultDurationSeconds: 10,
            defaultFps: 30
          }
        })
      );
    });
  });

  it("renders unified server-side pagination, search/filter retention, page reset on filter change, empty state, and omitted count when total unknown (#283)", async () => {
    const now = new Date().toISOString();

    // 1. AuditLogsView：标题「共 N 条」、无示例占位、保留条件翻页、改条件回第一页、精简分页器
    const listAuditLogsSpy = vi.fn(async (params?: { offset?: number; action?: string; result?: string }) => {
      if (params?.action === "empty") {
        return { items: [], total: 0 };
      }
      return {
        items: [
          {
            id: `aud-${params?.offset ?? 0}`,
            orgId: "org-1",
            actorUserId: "u-1",
            actorEmail: "admin@acme.dev",
            action: params?.action || "auth.login",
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
    const auditActionInput = screen.getByLabelText("按动作过滤审计日志") as HTMLInputElement;
    expect(auditActionInput.placeholder).not.toContain("user / provider");

    const auditPagination = screen.getByTestId("audit-logs-pagination");
    expect(auditPagination.textContent).toContain("1 / 3");
    expect(auditPagination.textContent).not.toContain("共 45 条");
    expect(auditPagination.textContent).not.toContain("每页");

    fireEvent.change(auditActionInput, { target: { value: "provider" } });
    fireEvent.submit(auditActionInput.closest("form")!);
    await waitFor(() => {
      expect(listAuditLogsSpy).toHaveBeenLastCalledWith({
        action: "provider",
        result: undefined,
        limit: 20,
        offset: 0
      });
    });

    fireEvent.click(within(auditPagination).getByRole("button", { name: "下一页" }));
    await waitFor(() => {
      expect(listAuditLogsSpy).toHaveBeenLastCalledWith({
        action: "provider",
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
        action: "provider",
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
    await screen.findByText("近期网关调用流水 · 共 35 条");
    const quotaPagination = screen.getByTestId("usage-logs-pagination");
    fireEvent.click(within(quotaPagination).getByRole("button", { name: "下一页" }));
    await waitFor(() => {
      expect(listUsageLogsSpy).toHaveBeenLastCalledWith({
        limit: 20,
        offset: 20
      });
    });
    const logsQueryInput = screen.getByLabelText("搜索网关调用模型或用户") as HTMLInputElement;
    fireEvent.change(logsQueryInput, { target: { value: "gpt-4o" } });
    fireEvent.submit(logsQueryInput.closest("form")!);
    await waitFor(() => {
      expect(listUsageLogsSpy).toHaveBeenLastCalledWith({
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
        shareScope: "org",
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
        shareScope: "users",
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
        shareScope: "private",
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
        items: filtered.slice(offset, offset + limit).map(({ instructions: _i, shareScope: _s, disabledAt: _d, ...summary }) => summary),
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

    // 查看只读资料：不含「长期记忆」「运行空间」「模型」与编辑框
    fireEvent.click(within(screen.getByTestId("admin-bot-row-bot-1")).getByRole("button", { name: "查看资料" }));
    const profilePanel = await screen.findByTestId("admin-bot-profile-panel");
    expect(within(profilePanel).getByText("负责核对发布清单与变更记录。")).toBeTruthy();
    expect(within(profilePanel).queryByText(/长期记忆/)).toBeNull();
    expect(within(profilePanel).queryByText(/运行空间/)).toBeNull();
    expect(within(profilePanel).queryByRole("textbox")).toBeNull();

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

    // 搜索无结果保持安静空态（无「暂无 Bot」「没有匹配的结果」「共 0 条」）(#376)
    const searchInput = screen.getByLabelText("按名称搜索 Bot") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "不存在的名字" } });
    fireEvent.submit(searchInput.closest("form")!);
    const emptyState = await screen.findByTestId("bots-empty-state");
    expect(emptyState.textContent).toBe("");
    expect(screen.queryByText(/暂无 Bot|没有匹配的结果|共 0 条/)).toBeNull();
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
          getBotProfile: getBotProfileSpy
        })}
      />
    );
    const auditorNav = await screen.findByRole("navigation", { name: "中控台导航" });
    fireEvent.click(within(auditorNav).getByRole("button", { name: "Bot" }));
    await screen.findByTestId("admin-bot-row-bot-1");
    expect(screen.queryByRole("button", { name: /停用 Bot/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /启用 Bot/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /删除 Bot/ })).toBeNull();
    fireEvent.click(within(screen.getByTestId("admin-bot-row-bot-1")).getByRole("button", { name: "查看资料" }));
    const auditorProfile = await screen.findByTestId("admin-bot-profile-panel");
    await within(auditorProfile).findByText("负责核对发布清单与变更记录。");
    expect(within(auditorProfile).queryByRole("button", { name: /在资料页/ })).toBeNull();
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
    expect(emptyBox.textContent).toBe("");
    expect(screen.getByText("Bot 名单")).toBeTruthy();
    expect(screen.queryByText(/暂无 Bot|没有匹配的结果|共 0 条/)).toBeNull();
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
      shareScope: "private",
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
            getBotProfile: vi.fn(async () => ({ ...botWithoutInstructions }))
          })}
          canWrite={false}
        />
      </AdminToastProvider>
    );

    await screen.findByText("Bot 名单 · 共 1 条");
    fireEvent.click(
      within(screen.getByTestId("admin-bot-row-bot-quiet-376")).getByRole("button", {
        name: "查看资料"
      })
    );
    const profilePanel = await screen.findByTestId("admin-bot-profile-panel");
    expect(within(profilePanel).queryByTestId("admin-bot-profile-instructions")).toBeNull();
    expect(within(profilePanel).queryByText("未填写")).toBeNull();
    expect(within(profilePanel).queryByText("职责")).toBeNull();
    populatedView.unmount();
  });

  it("hides zero error counts and empty model health boilerplate on OverviewView (#394)", async () => {
    const now = new Date().toISOString();
    const healthyOverview: AdminOverviewStats = {
      activeUsers: 2,
      totalUsers: 2,
      activeLoginSessions: 1,
      totalWorkspaces: 2,
      runningSandboxes: 1,
      errorSandboxes: 0,
      runningSessionSpaces: 1,
      retainedSessionSpaces: 2,
      errorSessionSpaces: 0,
      todayUsage: {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        orgCostUsd: 0,
        personalByokCostUsd: 0,
        orgTokens: 0,
        personalByokTokens: 0
      },
      monthUsage: {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        orgCostUsd: 0,
        personalByokCostUsd: 0,
        orgTokens: 0,
        personalByokTokens: 0
      },
      modelHealth: [],
      quotaWarnings: []
    };

    const healthyClient = makeMockAdminClient({
      getOverview: vi.fn(async () => healthyOverview)
    });
    const healthyRender = render(
      <AdminToastProvider>
        <OverviewView client={healthyClient} />
      </AdminToastProvider>
    );
    await waitFor(() => expect(screen.getByTestId("admin-overview-view")).toBeTruthy());
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(screen.queryByText(/异常空间:\s*0/)).toBeNull();
    expect(screen.queryByText("暂无模型调用记录")).toBeNull();
    expect(screen.queryByText(/仅展示调用过组织托管模型/)).toBeNull();
    expect(screen.getByTestId("admin-overview-model-health-empty")).toBeTruthy();
    healthyRender.unmount();

    const errorClient = makeMockAdminClient({
      getOverview: vi.fn(async () => ({
        ...healthyOverview,
        errorSessionSpaces: 2,
        errorSandboxes: 2
      }))
    });
    const errorRender = render(
      <AdminToastProvider>
        <OverviewView client={errorClient} />
      </AdminToastProvider>
    );
    await waitFor(() => expect(screen.getByTestId("admin-overview-view")).toBeTruthy());
    expect(screen.getByText("异常空间: 2")).toBeTruthy();
    errorRender.unmount();
    void now;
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
    fireEvent.click(within(rowWithBots).getByRole("button", { name: "禁用成员 张三" }));
    const confirmWithBots = screen.getByTestId("user-disable-confirm-u-with-bots");
    expect(confirmWithBots.textContent).toContain("确认禁用成员「张三」？其名下 2 只 Bot 将一并停用。");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("user-disable-confirm-u-with-bots")).toBeNull();

    fireEvent.click(within(rowWithBots).getByRole("button", { name: "禁用成员 张三" }));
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
    fireEvent.click(within(rowNoBots).getByRole("button", { name: "禁用成员 李四" }));
    const confirmNoBots = screen.getByTestId("user-disable-confirm-u-no-bots");
    expect(confirmNoBots.textContent).toContain("确认禁用成员「李四」？");
    expect(confirmNoBots.textContent).not.toContain("Bot");
    fireEvent.click(within(confirmNoBots).getByRole("button", { name: "取消" }));

    // 3) 名下 2 只 Bot 已全部停用（activeBotCount=0）：同样不提 Bot
    const rowDisabledBots = screen.getByTestId("admin-user-row-u-only-disabled-bots");
    fireEvent.click(within(rowDisabledBots).getByRole("button", { name: "禁用成员 王五" }));
    const confirmDisabledBots = screen.getByTestId("user-disable-confirm-u-only-disabled-bots");
    expect(confirmDisabledBots.textContent).toContain("确认禁用成员「王五」？");
    expect(confirmDisabledBots.textContent).not.toContain("Bot");
    fireEvent.click(within(confirmDisabledBots).getByRole("button", { name: "取消" }));

    // 4) 重新启用已禁用成员直接生效，不弹确认也不提「其 Bot 仍停用」
    const rowDisabled = screen.getByTestId("admin-user-row-u-disabled");
    fireEvent.click(within(rowDisabled).getByRole("button", { name: "启用成员 赵六" }));
    await waitFor(() => {
      expect(updateMemberSpy).toHaveBeenCalledWith("u-disabled", { status: "active" });
    });
    expect(screen.queryByText(/仍停用/)).toBeNull();
    view.unmount();
  });
});
