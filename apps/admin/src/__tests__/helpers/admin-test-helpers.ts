import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import {
  DEFAULT_MCP_SECURITY_POLICY,
  type AdminBotProfile,
  type AdminBotRuntimeDetail,
  type AdminBotsOverview,
  type AdminBotSummary,
  type AdminBotTicketDetail,
  type AdminBotTicketItem,
  type AdminOverviewStats,
  type AuditLogRecord,
  type AuthTokensResponse,
  type CloudSessionSpaceRuntimeDetail,
  type CloudSessionSpaceSummary,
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
  type WebToolProviderSummary
} from "@tracking-harness/protocol";
import { AdminControlCenterClient, savePersistedAdminSession } from "../../api/admin-client.js";

export function getCustomSelectListbox(trigger: HTMLElement): HTMLElement {
  const listboxId = trigger.getAttribute("aria-controls");
  const listbox = listboxId ? document.getElementById(listboxId) : screen.getByRole("listbox");
  if (!listbox) {
    throw new Error(`未找到自定义下拉列表: ${trigger.getAttribute("aria-label") ?? ""}`);
  }
  return listbox;
}

export function selectCustomSelectOption(trigger: HTMLElement, value: string): void {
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

export function readCustomSelectOptions(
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

export const now = "2026-11-23T08:00:00.000Z";

export function makeOrg(): OrganizationSummary {
  return {
    id: "org-1",
    slug: "acme",
    name: "Acme Corp",
    status: "active",
    defaultPermissionMode: "auto",
    allowedPermissionModes: ["manual", "auto", "plan"],
    maxSandboxes: 20,
    maxRunningSandboxes: 10,
    maxRunningSessionSpaces: 10,
    maxRetainedSessionSpaces: 20,
    sessionSpaceRetentionDays: 30,
    sessionSpaceIdleTimeoutMinutes: 30,
    sandboxImage: "tracking-harness-sandbox:latest",
    systemInstructionsPrefix: "Follow corporate policy.",
    createdAt: now,
    updatedAt: now
  };
}

export function makeTokens(orgRole: "org_admin" | "auditor" | "member"): AuthTokensResponse {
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

export function makeMockAdminClient(overrides: Partial<AdminControlCenterClient> = {}): AdminControlCenterClient {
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
      outputModalities: ["text"],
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
    listSessionSpacesPage: undefined,
    wakeSessionSpace: vi.fn(async (sessionId: string) => ({
      sandboxId: `sbx-${sessionId}`,
      sessionId,
      status: "running"
    })),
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
    getBotsOverview: vi.fn(async (): Promise<AdminBotsOverview> => ({
      totalBots: 0,
      activeBots: 0,
      disabledBots: 0,
      workingBots: 0,
      errorBots: 0,
      offlineBots: 0,
      runningTickets: 0,
      queuedTickets: 0,
      attentionTickets: 0,
      errorTickets: 0,
      failedEffects: 0,
      pendingEffects: 0
    })),
    listBotOptions: vi.fn(async () => []),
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
      disabledAt: null,
      createdAt: now,
      updatedAt: now
    })),
    getBotRuntimeDetail: vi.fn(async (botId: string): Promise<AdminBotRuntimeDetail> => ({
      profile: {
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
        disabledAt: null,
        createdAt: now,
        updatedAt: now
      },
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
        sandboxStatus: "stopped",
        isWorking: false,
        routerRunning: false,
        activeTicketCount: 0,
        workingTicketCount: 0,
        queuedTicketCount: 0,
        attentionTicketCount: 0,
        errorTicketCount: 0,
        completedTicketCount: 0,
        deliverableCount: 0,
        currentTaskTitle: null,
        currentTaskState: null,
        failedEffectCount: 0,
        pendingEffectCount: 0,
        droppedOutboxCount: 0,
        activeRoutineCount: 0,
        lastError: null,
        lastErrorAt: null,
        lastActivityAt: null
      },
      tickets: [],
      deliverables: [],
      effects: [],
      outbox: [],
      decisions: [],
      routines: [],
      llmLogs: [],
      sandboxDiagnostics: {
        reachable: false,
        sandboxStatus: "stopped",
        checkedAt: now,
        routers: [],
        workers: [],
        backgroundJobs: [],
        recentEvents: []
      }
    })),
    previewBotDeliverableFile: vi.fn(async (_botId: string, path: string) => ({
      path,
      name: path.split("/").pop() || "file.txt",
      kind: "text" as const,
      mimeType: "text/plain",
      sizeBytes: 12,
      textContent: "sample text"
    })),
    downloadBotDeliverableFile: vi.fn(async (_botId: string, path: string) => ({
      path,
      name: path.split("/").pop() || "file.txt",
      content: "c2FtcGxl",
      encoding: "base64" as const,
      mimeType: "text/plain",
      sizeBytes: 6
    })),
    listBotTickets: vi.fn(async () => ({ items: [] as AdminBotTicketItem[], total: 0 })),
    getBotTicketDetail: vi.fn(async (botId: string, ticketId: string): Promise<AdminBotTicketDetail> => ({
      ticketId,
      botId,
      botName: "Mock Bot",
      botOwnerDisplayName: "Carl Member",
      botOwnerEmail: "member@acme.dev",
      botStatus: "active",
      title: "Mock Task",
      shortName: "mock-task",
      state: "working",
      strength: "explicit",
      canRetry: false,
      preview: "",
      scope: "Mock scope",
      requestedBy: "Carl Member",
      originTriggerId: "trg-1",
      originText: "请帮我检查构建状态",
      threads: [],
      assignments: [],
      undeliveredCount: 0,
      relatedEffects: [],
      relatedOutbox: [],
      createdAt: now,
      updatedAt: now
    })),
    stopBotTicket: vi.fn(async (botId: string, ticketId: string): Promise<AdminBotTicketItem> => ({
      ticketId,
      botId,
      botName: "Mock Bot",
      botOwnerDisplayName: "Carl Member",
      botOwnerEmail: "member@acme.dev",
      botStatus: "active",
      title: "Mock Task",
      shortName: "mock-task",
      state: "stopped",
      strength: "explicit",
      canRetry: true,
      preview: "",
      assignmentCount: 1,
      undeliveredCount: 0,
      createdAt: now,
      updatedAt: now
    })),
    retryBotTicket: vi.fn(async (botId: string, ticketId: string): Promise<AdminBotTicketItem> => ({
      ticketId,
      botId,
      botName: "Mock Bot",
      botOwnerDisplayName: "Carl Member",
      botOwnerEmail: "member@acme.dev",
      botStatus: "active",
      title: "Mock Task",
      shortName: "mock-task",
      state: "working/queued",
      strength: "explicit",
      canRetry: false,
      preview: "",
      assignmentCount: 2,
      undeliveredCount: 0,
      createdAt: now,
      updatedAt: now
    })),
    retryBotEffect: vi.fn(async () => ({ retried: true })),
    discardBotEffect: vi.fn(async () => ({ discarded: true })),
    stopBotSandbox: vi.fn(async () => ({ stopped: true })),
    restartBotSandbox: vi.fn(async () => ({ restarted: true, sandboxStatus: "running" })),
    stopBotRouter: vi.fn(async () => ({ stopped: true })),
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

export function registerAdminCleanup(): void {
  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    delete (window as unknown as { __CONTROL_CENTER_URL__?: string }).__CONTROL_CENTER_URL__;
    window.history.replaceState({}, "", "/");
    window.localStorage.removeItem("tracking-harness:admin-theme");
    document.documentElement.classList.remove("dark");
    savePersistedAdminSession(null);
  });
}

export function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
