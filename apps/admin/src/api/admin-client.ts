import type {
  AdminBotDeliverableDownloadResult,
  AdminBotEffectKind,
  AdminBotOption,
  AdminBotProfile,
  AdminBotRuntimeDetail,
  AdminBotsOverview,
  AdminBotStatus,
  AdminBotSummary,
  AdminBotTicketDetail,
  AdminBotTicketItem,
  AdminOverviewStats,
  AuditLogRecord,
  AuthBootstrapRequest,
  AuthLoginRequest,
  AuthMeResponse,
  AuthSessionSummary,
  AuthStatusResponse,
  AuthTokensResponse,
  BillingSource,
  BrowserPoolStatusSummary,
  ChangeMyPasswordInput,
  CloudSessionSpaceRuntimeDetail,
  CloudSessionSpaceSummary,
  ControlModelSummary,
  ControlModelUpsertInput,
  ControlPlaneLifecycleStatus,
  ControlProviderSummary,
  ControlProviderUpsertInput,
  CreateOrgUserInput,
  DiscoveredModel,
  EffectiveCatalogResponse,
  LlmProviderId,
  McpSecurityPolicy,
  ModelCatalogListQuery,
  ModelCatalogMatchResult,
  ModelCatalogResponse,
  ModelCatalogSyncStatus,
  ModelModalityFilter,
  MyQuotaStatusItem,
  OrganizationSummary,
  OrgMcpCatalogItem,
  OrgMcpCatalogUpsertInput,
  OrgMemberSummary,
  OrgRole,
  OrgWebToolsSettings,
  OrgWebToolsSettingsPatch,
  PermissionMode,
  ProviderCheckResult,
  QuotaRule,
  QuotaRuleUpsertInput,
  ReasoningEffort,
  SandboxRolloutSummary,
  SessionDetail,
  SingleSpaceUpgradeResult,
  SsoAuthorizeRequest,
  SsoAuthorizeResponse,
  UpdateMyProfileInput,
  UpdateOrgMemberInput,
  UsageDashboardStats,
  UsageLogRecord,
  AuthUser,
  UserStatus,
  WorkspaceFilePreviewResult,
  WebToolLogStatus,
  WebToolName,
  WebToolProviderCheckResult,
  WebToolProviderSummary,
  WebToolProviderUpsertInput,
  WebToolUsageLogRecord,
  WebToolUsageStats,
  WorkspaceRuntimeDetail,
  WorkspaceSummary
} from "@tracking-harness/protocol";

export interface PaginatedListResponse<T> {
  items: T[];
  total: number;
}

export interface PersistedAdminSession {
  controlCenterUrl: string;
  refreshToken: string;
}

const ADMIN_SESSION_STORAGE_KEY = "tracking-harness:admin-cc-session";

function resolveBrowserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && tz.trim()) return tz.trim();
  } catch {
    // 回退 UTC
  }
  return "UTC";
}

export class AdminApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "AdminApiError";
    this.status = status;
    this.code = code;
  }
}

declare const __STARTUP_CONTROL_CENTER_URL__: string | undefined;

export function resolveDefaultAdminControlCenterUrl(): string {
  const fromWindow =
    typeof window !== "undefined"
      ? (window as unknown as { __CONTROL_CENTER_URL__?: string }).__CONTROL_CENTER_URL__?.trim()
      : undefined;
  const fromEnv = import.meta.env.VITE_CONTROL_CENTER_URL?.trim();
  const fromStartupDefine =
    typeof __STARTUP_CONTROL_CENTER_URL__ === "string"
      ? __STARTUP_CONTROL_CENTER_URL__.trim()
      : "";
  const resolved = fromWindow || fromEnv || fromStartupDefine;
  if (resolved) return resolved.replace(/\/+$/, "");
  if (typeof window !== "undefined" && window.location?.protocol?.startsWith("http")) {
    return `${window.location.protocol}//${window.location.hostname}:17721`;
  }
  return "http://127.0.0.1:17721";
}

export function loadPersistedAdminSession(): PersistedAdminSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedAdminSession>;
    if (typeof parsed.controlCenterUrl === "string" && typeof parsed.refreshToken === "string") {
      return {
        controlCenterUrl: parsed.controlCenterUrl,
        refreshToken: parsed.refreshToken
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function savePersistedAdminSession(session: PersistedAdminSession | null): void {
  if (typeof window === "undefined") return;
  try {
    if (!session) {
      window.localStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
    } else {
      window.localStorage.setItem(ADMIN_SESSION_STORAGE_KEY, JSON.stringify(session));
    }
  } catch {
    // 忽略受限存储异常
  }
}

const ADMIN_TRANSIENT_STATUSES = new Set([502, 503, 504]);

function sleepAdminRetry(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}

async function fetchAdminWithTransientRetry(
  url: string,
  init: RequestInit,
  allowRetry: boolean
): Promise<Response> {
  const delays = [250, 600, 1200];
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetch(url, init);
    if (!allowRetry || !ADMIN_TRANSIENT_STATUSES.has(res.status) || attempt >= delays.length) {
      return res;
    }
    await res.body?.cancel?.().catch(() => {});
    await sleepAdminRetry(delays[attempt]!);
  }
}

/**
 * 中控管理控制台 HTTP 客户端，支持 Access Token 自动注入、401 并发刷新锁与发版切流瞬断防误登出。
 * @author ding.shichen
 */
export class AdminControlCenterClient {
  private baseUrl: string;
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private refreshPromise: Promise<AuthTokensResponse> | null = null;
  private inflightRefreshWithToken = new Map<string, Promise<AuthTokensResponse>>();
  private onTokensUpdated?: (tokens: AuthTokensResponse) => void;
  private onAuthExpired?: () => void;

  constructor(
    baseUrl: string,
    callbacks?: {
      onTokensUpdated?: (tokens: AuthTokensResponse) => void;
      onAuthExpired?: () => void;
    }
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.onTokensUpdated = callbacks?.onTokensUpdated;
    this.onAuthExpired = callbacks?.onAuthExpired;
  }

  setBaseUrl(url: string): void {
    this.baseUrl = url.replace(/\/+$/, "");
  }

  setTokens(accessToken: string | null, refreshToken: string | null): void {
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
  }

  getRefreshToken(): string | null {
    return this.refreshToken;
  }

  private async rawRequest<T>(path: string, init: RequestInit = {}, auth = true): Promise<T> {
    const method = (init.method ?? "GET").toUpperCase();
    const allowTransientRetry = method === "GET" || method === "HEAD";
    const headers = new Headers(init.headers ?? {});
    if (init.body !== undefined && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (auth && this.accessToken) {
      headers.set("Authorization", `Bearer ${this.accessToken}`);
    }

    const res = await fetchAdminWithTransientRetry(
      `${this.baseUrl}${path}`,
      {
        ...init,
        headers
      },
      allowTransientRetry
    );

    if (res.status === 401 && auth && this.refreshToken) {
      const refreshed = await this.performRefresh();
      const retryHeaders = new Headers(init.headers ?? {});
      if (init.body !== undefined && !retryHeaders.has("Content-Type")) {
        retryHeaders.set("Content-Type", "application/json");
      }
      retryHeaders.set("Authorization", `Bearer ${refreshed.accessToken}`);
      const retryRes = await fetchAdminWithTransientRetry(
        `${this.baseUrl}${path}`,
        {
          ...init,
          headers: retryHeaders
        },
        allowTransientRetry
      );
      return this.parseResponse<T>(retryRes);
    }

    return this.parseResponse<T>(res);
  }

  private async performRefresh(): Promise<AuthTokensResponse> {
    if (this.refreshPromise) return this.refreshPromise;
    const rt = this.refreshToken;
    if (!rt) {
      this.onAuthExpired?.();
      throw new AdminApiError("请先登录中控中心", 401, "UNAUTHORIZED");
    }

    this.refreshPromise = (async () => {
      try {
        const res = await fetchAdminWithTransientRetry(
          `${this.baseUrl}/api/auth/refresh`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refreshToken: rt })
          },
          true
        );
        const tokens = await this.parseResponse<AuthTokensResponse>(res);
        this.accessToken = tokens.accessToken;
        this.refreshToken = tokens.refreshToken;
        this.onTokensUpdated?.(tokens);
        return tokens;
      } catch (err) {
        // 仅当服务端明确返回 401/403 拒绝令牌时登出；发版切换 502/503/断网期间保留会话凭据
        const status = err instanceof AdminApiError ? err.status : 0;
        if (status === 401 || status === 403) {
          this.accessToken = null;
          this.refreshToken = null;
          this.onAuthExpired?.();
        }
        throw err;
      } finally {
        this.refreshPromise = null;
      }
    })();

    return this.refreshPromise;
  }

  private async parseResponse<T>(res: Response): Promise<T> {
    const text = await res.text();
    const json = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    if (!res.ok) {
      const rawError = json?.error;
      const errObj =
        typeof rawError === "object" && rawError !== null
          ? (rawError as { message?: string; code?: string })
          : undefined;
      const msg =
        (typeof rawError === "string" ? rawError : errObj?.message) ||
        (typeof json?.message === "string" ? json.message : undefined) ||
        res.statusText ||
        `HTTP ${res.status}`;
      const code =
        typeof json?.code === "string"
          ? json.code
          : errObj?.code;
      throw new AdminApiError(msg, res.status, code);
    }
    return json as T;
  }

  // --- 认证与身份 ---
  getAuthStatus(): Promise<AuthStatusResponse> {
    return this.rawRequest<AuthStatusResponse>("/api/auth/status", { method: "GET" }, false);
  }

  bootstrapAdmin(input: AuthBootstrapRequest): Promise<AuthTokensResponse> {
    return this.rawRequest<AuthTokensResponse>(
      "/api/auth/bootstrap",
      { method: "POST", body: JSON.stringify(input) },
      false
    );
  }

  login(input: AuthLoginRequest): Promise<AuthTokensResponse> {
    return this.rawRequest<AuthTokensResponse>(
      "/api/auth/login",
      { method: "POST", body: JSON.stringify(input) },
      false
    );
  }

  async refreshWithToken(refreshToken: string, orgId?: string): Promise<AuthTokensResponse> {
    const cacheKey = `${this.baseUrl}::${refreshToken}::${orgId ?? ""}`;
    const existing = this.inflightRefreshWithToken.get(cacheKey);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      this.refreshToken = refreshToken;
      const res = await fetch(`${this.baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken, ...(orgId ? { orgId } : {}) })
      });
      const tokens = await this.parseResponse<AuthTokensResponse>(res);
      this.accessToken = tokens.accessToken;
      this.refreshToken = tokens.refreshToken;
      this.onTokensUpdated?.(tokens);
      return tokens;
    })().finally(() => {
      this.inflightRefreshWithToken.delete(cacheKey);
    });

    this.inflightRefreshWithToken.set(cacheKey, promise);
    return promise;
  }

  logout(): Promise<{ ok: boolean }> {
    return this.rawRequest<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
  }

  getMe(): Promise<AuthMeResponse> {
    return this.rawRequest<AuthMeResponse>("/api/auth/me", { method: "GET" });
  }

  authorizeSso(input: SsoAuthorizeRequest): Promise<SsoAuthorizeResponse> {
    return this.rawRequest<SsoAuthorizeResponse>("/api/auth/sso/authorize", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  // --- 个人中心（全员可用） ---
  listMySessions(): Promise<AuthSessionSummary[]>;
  listMySessions(params: {
    query?: string;
    status?: "active" | "revoked";
    limit?: number;
    offset?: number;
  }): Promise<PaginatedListResponse<AuthSessionSummary>>;
  listMySessions(params?: {
    query?: string;
    status?: "active" | "revoked";
    limit?: number;
    offset?: number;
  }): Promise<AuthSessionSummary[] | PaginatedListResponse<AuthSessionSummary>> {
    if (!params) {
      return this.rawRequest<AuthSessionSummary[]>("/api/auth/sessions", { method: "GET" });
    }
    const qs = new URLSearchParams({ paginated: "1" });
    if (params.query?.trim()) qs.set("query", params.query.trim());
    if (params.status) qs.set("status", params.status);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    return this.rawRequest<PaginatedListResponse<AuthSessionSummary>>(
      `/api/auth/sessions?${qs.toString()}`,
      { method: "GET" }
    );
  }

  revokeMySession(sessionId: string): Promise<{ revoked: boolean }> {
    return this.rawRequest<{ revoked: boolean }>(
      `/api/auth/sessions/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" }
    );
  }

  updateMyProfile(input: UpdateMyProfileInput): Promise<AuthUser> {
    return this.rawRequest<AuthUser>("/api/me/profile", {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  changeMyPassword(input: ChangeMyPasswordInput): Promise<{ ok: boolean; revokedSessions?: number }> {
    return this.rawRequest<{ ok: boolean; revokedSessions?: number }>("/api/me/password", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  getMyUsage(
    range: "today" | "7d" | "30d" = "30d",
    optionsOrTz?: string | { tz?: string; limit?: number; offset?: number }
  ): Promise<{ dashboard: UsageDashboardStats; logs: UsageLogRecord[]; logsTotal?: number }> {
    const qs = new URLSearchParams({ range });
    const opts = typeof optionsOrTz === "string" ? { tz: optionsOrTz } : optionsOrTz ?? {};
    const resolvedTz = opts.tz?.trim() || resolveBrowserTimeZone();
    if (resolvedTz) qs.set("tz", resolvedTz);
    if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
    if (opts.offset !== undefined) qs.set("offset", String(opts.offset));
    return this.rawRequest<{
      dashboard: UsageDashboardStats;
      logs: UsageLogRecord[];
      logsTotal?: number;
    }>(`/api/me/usage?${qs.toString()}`, { method: "GET" });
  }

  getMyQuotas(): Promise<MyQuotaStatusItem[]> {
    return this.rawRequest<MyQuotaStatusItem[]>("/api/me/quotas", { method: "GET" });
  }

  listMyWorkspaces(): Promise<WorkspaceSummary[]> {
    return this.rawRequest<WorkspaceSummary[]>("/api/me/workspaces", { method: "GET" });
  }

  createMyWorkspace(name: string): Promise<WorkspaceSummary> {
    return this.rawRequest<WorkspaceSummary>("/api/me/workspaces", {
      method: "POST",
      body: JSON.stringify({ name })
    });
  }

  renameMyWorkspace(workspaceId: string, name: string): Promise<WorkspaceSummary> {
    return this.rawRequest<WorkspaceSummary>(`/api/me/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ name })
    });
  }

  wakeMyWorkspace(workspaceId: string): Promise<{ sandboxId: string; workspaceId: string; status: string }> {
    return this.rawRequest(`/api/me/workspaces/${encodeURIComponent(workspaceId)}/wake`, {
      method: "POST"
    });
  }

  stopMyWorkspace(workspaceId: string): Promise<{ stopped: boolean }> {
    return this.rawRequest(`/api/me/workspaces/${encodeURIComponent(workspaceId)}/stop`, {
      method: "POST"
    });
  }

  deleteMyWorkspace(workspaceId: string): Promise<{ deleted: boolean }> {
    return this.rawRequest<{ deleted: boolean }>(
      `/api/me/workspaces/${encodeURIComponent(workspaceId)}`,
      { method: "DELETE" }
    );
  }

  getMyCatalog(filter?: ModelModalityFilter): Promise<EffectiveCatalogResponse> {
    const qs = new URLSearchParams();
    if (filter?.inputModalities?.length) qs.set("inputModalities", filter.inputModalities.join(","));
    if (filter?.outputModalities?.length) qs.set("outputModalities", filter.outputModalities.join(","));
    if (filter?.supportsReasoning !== undefined) {
      qs.set("supportsReasoning", filter.supportsReasoning ? "true" : "false");
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.rawRequest<EffectiveCatalogResponse>(`/api/me/catalog${suffix}`, { method: "GET" });
  }

  // --- 概览与组织策略 ---
  getOverview(tz?: string): Promise<AdminOverviewStats> {
    const resolvedTz = tz?.trim() || resolveBrowserTimeZone();
    const qs = resolvedTz ? `?tz=${encodeURIComponent(resolvedTz)}` : "";
    return this.rawRequest<AdminOverviewStats>(`/api/admin/overview${qs}`, { method: "GET" });
  }

  getOrganization(): Promise<OrganizationSummary> {
    return this.rawRequest<OrganizationSummary>("/api/admin/organization", { method: "GET" });
  }

  updateOrganization(patch: {
    name?: string;
    defaultPermissionMode?: PermissionMode;
    allowedPermissionModes?: PermissionMode[];
    confirmBypassPermissions?: boolean;
    deniedTools?: string[];
    maxSandboxes?: number;
    maxRunningSandboxes?: number;
    maxRunningSessionSpaces?: number;
    maxRetainedSessionSpaces?: number;
    sessionSpaceRetentionDays?: number;
    sessionSpaceIdleTimeoutMinutes?: number;
    sandboxImage?: string;
    systemInstructionsPrefix?: string;
    botModelId?: string | null;
    botReasoningEffort?: ReasoningEffort | null;
    botRouterModelId?: string | null;
    botRouterReasoningEffort?: ReasoningEffort | null;
    botMaxWorkers?: number;
    autoPermissionClassifierModelId?: string | null;
    defaultImageModelId?: string | null;
    defaultVideoModelId?: string | null;
    maxBrowserSlots?: number;
    browserLeaseIdleTimeoutSec?: number;
    browserTakeoverTimeoutSec?: number;
    mcpPolicy?: McpSecurityPolicy;
  }): Promise<OrganizationSummary> {
    return this.rawRequest<OrganizationSummary>("/api/admin/organization", {
      method: "PATCH",
      body: JSON.stringify(patch)
    });
  }

  // --- 组织推荐 MCP 目录 ---
  listOrgMcpCatalog(): Promise<OrgMcpCatalogItem[]> {
    return this.rawRequest<OrgMcpCatalogItem[]>("/api/admin/mcp-catalog", { method: "GET" });
  }

  upsertOrgMcpCatalogItem(input: OrgMcpCatalogUpsertInput): Promise<OrgMcpCatalogItem> {
    return this.rawRequest<OrgMcpCatalogItem>("/api/admin/mcp-catalog", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  deleteOrgMcpCatalogItem(itemId: string): Promise<{ deleted: boolean }> {
    return this.rawRequest<{ deleted: boolean }>(
      `/api/admin/mcp-catalog/${encodeURIComponent(itemId)}`,
      { method: "DELETE" }
    );
  }

  // --- 用户与会话 ---
  listUsers(): Promise<OrgMemberSummary[]>;
  listUsers(params: {
    query?: string;
    role?: OrgRole;
    status?: UserStatus;
    limit?: number;
    offset?: number;
  }): Promise<PaginatedListResponse<OrgMemberSummary>>;
  listUsers(params?: {
    query?: string;
    role?: OrgRole;
    status?: UserStatus;
    limit?: number;
    offset?: number;
  }): Promise<OrgMemberSummary[] | PaginatedListResponse<OrgMemberSummary>> {
    if (!params) {
      return this.rawRequest<OrgMemberSummary[]>("/api/admin/users", { method: "GET" });
    }
    const qs = new URLSearchParams({ paginated: "1" });
    if (params.query?.trim()) qs.set("query", params.query.trim());
    if (params.role) qs.set("role", params.role);
    if (params.status) qs.set("status", params.status);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    return this.rawRequest<PaginatedListResponse<OrgMemberSummary>>(
      `/api/admin/users?${qs.toString()}`,
      { method: "GET" }
    );
  }

  createUser(input: CreateOrgUserInput): Promise<OrgMemberSummary> {
    return this.rawRequest<OrgMemberSummary>("/api/admin/users", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  updateMember(userId: string, patch: UpdateOrgMemberInput): Promise<OrgMemberSummary> {
    return this.rawRequest<OrgMemberSummary>(`/api/admin/users/${encodeURIComponent(userId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    });
  }

  listUserSessions(userId: string): Promise<AuthSessionSummary[]>;
  listUserSessions(
    userId: string,
    params: {
      query?: string;
      status?: "active" | "revoked";
      limit?: number;
      offset?: number;
    }
  ): Promise<PaginatedListResponse<AuthSessionSummary>>;
  listUserSessions(
    userId: string,
    params?: {
      query?: string;
      status?: "active" | "revoked";
      limit?: number;
      offset?: number;
    }
  ): Promise<AuthSessionSummary[] | PaginatedListResponse<AuthSessionSummary>> {
    const base = `/api/admin/users/${encodeURIComponent(userId)}/sessions`;
    if (!params) {
      return this.rawRequest<AuthSessionSummary[]>(base, { method: "GET" });
    }
    const qs = new URLSearchParams({ paginated: "1" });
    if (params.query?.trim()) qs.set("query", params.query.trim());
    if (params.status) qs.set("status", params.status);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    return this.rawRequest<PaginatedListResponse<AuthSessionSummary>>(`${base}?${qs.toString()}`, {
      method: "GET"
    });
  }

  revokeSession(sessionId: string): Promise<{ revoked: boolean }> {
    return this.rawRequest<{ revoked: boolean }>(
      `/api/admin/sessions/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" }
    );
  }

  // --- 组织内 Bot 名单、运行态观测与处置 ---
  getBotsOverview(): Promise<AdminBotsOverview> {
    return this.rawRequest<AdminBotsOverview>("/api/admin/bots/overview", {
      method: "GET"
    });
  }

  listBotOptions(): Promise<AdminBotOption[]> {
    return this.rawRequest<AdminBotOption[]>("/api/admin/bots/options", {
      method: "GET"
    });
  }

  listBots(params?: {
    query?: string;
    ownerUserId?: string;
    status?: AdminBotStatus;
    runtimeFilter?: "all" | "working" | "error";
    limit?: number;
    offset?: number;
  }): Promise<PaginatedListResponse<AdminBotSummary>> {
    const qs = new URLSearchParams();
    if (params?.query?.trim()) qs.set("query", params.query.trim());
    if (params?.ownerUserId?.trim()) qs.set("ownerUserId", params.ownerUserId.trim());
    if (params?.status) qs.set("status", params.status);
    if (params?.runtimeFilter && params.runtimeFilter !== "all") {
      qs.set("runtimeFilter", params.runtimeFilter);
    }
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.rawRequest<PaginatedListResponse<AdminBotSummary>>(
      `/api/admin/bots${suffix}`,
      { method: "GET" }
    );
  }

  getBotProfile(botId: string): Promise<AdminBotProfile> {
    return this.rawRequest<AdminBotProfile>(
      `/api/admin/bots/${encodeURIComponent(botId)}`,
      { method: "GET" }
    );
  }

  getBotRuntimeDetail(
    botId: string,
    options?: { refresh?: boolean }
  ): Promise<AdminBotRuntimeDetail> {
    const suffix = options?.refresh ? "?refresh=1" : "";
    return this.rawRequest<AdminBotRuntimeDetail>(
      `/api/admin/bots/${encodeURIComponent(botId)}/runtime${suffix}`,
      { method: "GET" }
    );
  }

  previewBotDeliverableFile(botId: string, path: string): Promise<WorkspaceFilePreviewResult> {
    const qs = new URLSearchParams({ path });
    return this.rawRequest<WorkspaceFilePreviewResult>(
      `/api/admin/bots/${encodeURIComponent(botId)}/deliverables/preview?${qs.toString()}`,
      { method: "GET" }
    );
  }

  downloadBotDeliverableFile(
    botId: string,
    path: string
  ): Promise<AdminBotDeliverableDownloadResult> {
    const qs = new URLSearchParams({ path });
    return this.rawRequest<AdminBotDeliverableDownloadResult>(
      `/api/admin/bots/${encodeURIComponent(botId)}/deliverables/download?${qs.toString()}`,
      { method: "GET" }
    );
  }

  listBotTickets(params?: {
    botId?: string;
    stateGroup?: "all" | "active" | "attention" | "error" | "ended";
    query?: string;
    limit?: number;
    offset?: number;
  }): Promise<PaginatedListResponse<AdminBotTicketItem>> {
    const qs = new URLSearchParams();
    if (params?.botId?.trim()) qs.set("botId", params.botId.trim());
    if (params?.stateGroup && params.stateGroup !== "all") {
      qs.set("stateGroup", params.stateGroup);
    }
    if (params?.query?.trim()) qs.set("query", params.query.trim());
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.rawRequest<PaginatedListResponse<AdminBotTicketItem>>(
      `/api/admin/bots/tickets${suffix}`,
      { method: "GET" }
    );
  }

  getBotTicketDetail(botId: string, ticketId: string): Promise<AdminBotTicketDetail> {
    return this.rawRequest<AdminBotTicketDetail>(
      `/api/admin/bots/${encodeURIComponent(botId)}/tickets/${encodeURIComponent(ticketId)}`,
      { method: "GET" }
    );
  }

  stopBotTicket(botId: string, ticketId: string, reason?: string): Promise<AdminBotTicketItem> {
    return this.rawRequest<AdminBotTicketItem>(
      `/api/admin/bots/${encodeURIComponent(botId)}/tickets/${encodeURIComponent(ticketId)}/stop`,
      { method: "POST", body: JSON.stringify(reason ? { reason } : {}) }
    );
  }

  retryBotTicket(botId: string, ticketId: string): Promise<AdminBotTicketItem> {
    return this.rawRequest<AdminBotTicketItem>(
      `/api/admin/bots/${encodeURIComponent(botId)}/tickets/${encodeURIComponent(ticketId)}/retry`,
      { method: "POST", body: JSON.stringify({}) }
    );
  }

  retryBotEffect(
    botId: string,
    kind: AdminBotEffectKind,
    key: string
  ): Promise<{ retried: boolean }> {
    return this.rawRequest<{ retried: boolean }>(
      `/api/admin/bots/${encodeURIComponent(botId)}/effects/retry`,
      { method: "POST", body: JSON.stringify({ kind, key }) }
    );
  }

  discardBotEffect(
    botId: string,
    kind: AdminBotEffectKind,
    key: string
  ): Promise<{ discarded: boolean }> {
    return this.rawRequest<{ discarded: boolean }>(
      `/api/admin/bots/${encodeURIComponent(botId)}/effects/discard`,
      { method: "POST", body: JSON.stringify({ kind, key }) }
    );
  }

  stopBotSandbox(botId: string): Promise<{ stopped: boolean }> {
    return this.rawRequest<{ stopped: boolean }>(
      `/api/admin/bots/${encodeURIComponent(botId)}/sandbox/stop`,
      { method: "POST", body: JSON.stringify({}) }
    );
  }

  restartBotSandbox(botId: string): Promise<{ restarted: boolean; sandboxStatus: string }> {
    return this.rawRequest<{ restarted: boolean; sandboxStatus: string }>(
      `/api/admin/bots/${encodeURIComponent(botId)}/sandbox/restart`,
      { method: "POST", body: JSON.stringify({}) }
    );
  }

  stopBotRouter(botId: string, reason?: string): Promise<{ stopped: boolean }> {
    return this.rawRequest<{ stopped: boolean }>(
      `/api/admin/bots/${encodeURIComponent(botId)}/router/stop`,
      { method: "POST", body: JSON.stringify(reason ? { reason } : {}) }
    );
  }

  disableBot(botId: string): Promise<AdminBotProfile> {
    return this.rawRequest<AdminBotProfile>(
      `/api/admin/bots/${encodeURIComponent(botId)}/disable`,
      { method: "POST" }
    );
  }

  enableBot(botId: string): Promise<AdminBotProfile> {
    return this.rawRequest<AdminBotProfile>(
      `/api/admin/bots/${encodeURIComponent(botId)}/enable`,
      { method: "POST" }
    );
  }

  deleteBot(botId: string): Promise<{ deleted: boolean }> {
    return this.rawRequest<{ deleted: boolean }>(
      `/api/admin/bots/${encodeURIComponent(botId)}`,
      { method: "DELETE" }
    );
  }

  // --- 会话空间与运行实例 ---
  listSessionSpaces(): Promise<CloudSessionSpaceSummary[]> {
    return this.rawRequest<CloudSessionSpaceSummary[]>("/api/admin/session-spaces", {
      method: "GET"
    });
  }

  listSessionSpacesPage(params: {
    query?: string;
    spaceStatus?: "running" | "stopped" | "starting" | "error";
    upgradeState?: "current" | "pending" | "upgrading" | "failed";
    limit?: number;
    offset?: number;
  }): Promise<PaginatedListResponse<CloudSessionSpaceSummary>> {
    const qs = new URLSearchParams({ paginated: "1" });
    if (params.query?.trim()) qs.set("query", params.query.trim());
    if (params.spaceStatus) qs.set("spaceStatus", params.spaceStatus);
    if (params.upgradeState) qs.set("upgradeState", params.upgradeState);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    return this.rawRequest<PaginatedListResponse<CloudSessionSpaceSummary>>(
      `/api/admin/session-spaces?${qs.toString()}`,
      { method: "GET" }
    );
  }

  wakeSessionSpace(
    sessionId: string
  ): Promise<{ sandboxId: string; sessionId: string; status: string }> {
    return this.rawRequest(`/api/admin/session-spaces/${encodeURIComponent(sessionId)}/wake`, {
      method: "POST"
    });
  }

  getSandboxRolloutStatus(): Promise<{
    rollout: SandboxRolloutSummary | null;
    controlPlane: ControlPlaneLifecycleStatus | null;
  }> {
    return this.rawRequest("/api/admin/session-spaces/rollout-status", { method: "GET" });
  }

  triggerSandboxRollout(): Promise<SandboxRolloutSummary> {
    return this.rawRequest<SandboxRolloutSummary>("/api/admin/session-spaces/rollout", {
      method: "POST"
    });
  }

  upgradeSessionSpace(sessionId: string): Promise<SingleSpaceUpgradeResult> {
    return this.rawRequest<SingleSpaceUpgradeResult>(
      `/api/admin/session-spaces/${encodeURIComponent(sessionId)}/upgrade`,
      { method: "POST" }
    );
  }

  stopSessionSpace(sessionId: string): Promise<{ stopped: boolean }> {
    return this.rawRequest(`/api/admin/session-spaces/${encodeURIComponent(sessionId)}/stop`, {
      method: "POST"
    });
  }

  restartSessionSpace(
    sessionId: string
  ): Promise<{ sandboxId: string; sessionId: string; status: string }> {
    return this.rawRequest(`/api/admin/session-spaces/${encodeURIComponent(sessionId)}/restart`, {
      method: "POST"
    });
  }

  deleteSessionSpace(sessionId: string): Promise<{ deleted: boolean }> {
    return this.rawRequest(`/api/admin/session-spaces/${encodeURIComponent(sessionId)}`, {
      method: "DELETE"
    });
  }

  getSessionSpaceRuntimeDetail(sessionId: string): Promise<CloudSessionSpaceRuntimeDetail> {
    return this.rawRequest<CloudSessionSpaceRuntimeDetail>(
      `/api/admin/runtime/session-spaces/${encodeURIComponent(sessionId)}`,
      { method: "GET" }
    );
  }

  inspectCloudSessionDetail(sessionId: string): Promise<SessionDetail> {
    return this.rawRequest<SessionDetail>(
      `/api/admin/runtime/session-spaces/${encodeURIComponent(sessionId)}/detail`,
      { method: "GET" }
    );
  }

  cloudSessionAction(
    sessionId: string,
    action: "abort" | "archive" | "delete"
  ): Promise<unknown> {
    return this.rawRequest(
      `/api/admin/runtime/session-spaces/${encodeURIComponent(sessionId)}/action`,
      {
        method: "POST",
        body: JSON.stringify({ action })
      }
    );
  }

  // --- 工作区与沙箱 ---
  listWorkspaces(): Promise<WorkspaceSummary[]> {
    return this.rawRequest<WorkspaceSummary[]>("/api/admin/workspaces", { method: "GET" });
  }

  wakeWorkspace(workspaceId: string): Promise<{ sandboxId: string; workspaceId: string; status: string }> {
    return this.rawRequest(`/api/admin/workspaces/${encodeURIComponent(workspaceId)}/wake`, {
      method: "POST"
    });
  }

  stopWorkspace(workspaceId: string): Promise<{ stopped: boolean }> {
    return this.rawRequest(`/api/admin/workspaces/${encodeURIComponent(workspaceId)}/stop`, {
      method: "POST"
    });
  }

  restartWorkspace(workspaceId: string): Promise<{ sandboxId: string; workspaceId: string; status: string }> {
    return this.rawRequest(`/api/admin/workspaces/${encodeURIComponent(workspaceId)}/restart`, {
      method: "POST"
    });
  }

  deleteWorkspace(workspaceId: string): Promise<{ deleted: boolean }> {
    return this.rawRequest(`/api/admin/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: "DELETE"
    });
  }

  // --- 组织级供应商与模型目录 ---
  listProviders(): Promise<ControlProviderSummary[]> {
    return this.rawRequest<ControlProviderSummary[]>("/api/admin/providers", { method: "GET" });
  }

  createProvider(input: ControlProviderUpsertInput): Promise<ControlProviderSummary> {
    return this.rawRequest<ControlProviderSummary>("/api/admin/providers", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  updateProvider(
    providerId: string,
    patch: Partial<ControlProviderUpsertInput>
  ): Promise<ControlProviderSummary> {
    return this.rawRequest<ControlProviderSummary>(
      `/api/admin/providers/${encodeURIComponent(providerId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch)
      }
    );
  }

  deleteProvider(providerId: string): Promise<{ deleted: boolean }> {
    return this.rawRequest<{ deleted: boolean }>(
      `/api/admin/providers/${encodeURIComponent(providerId)}`,
      { method: "DELETE" }
    );
  }

  checkProvider(providerId: string): Promise<ProviderCheckResult> {
    return this.rawRequest<ProviderCheckResult>(
      `/api/admin/providers/${encodeURIComponent(providerId)}/check`,
      { method: "POST" }
    );
  }

  fetchProviderModels(input: {
    providerId?: string;
    type?: LlmProviderId;
    baseUrl?: string;
    apiKey?: string;
    apiKeyEnv?: string;
  }): Promise<{ models: DiscoveredModel[] }> {
    return this.rawRequest<{ models: DiscoveredModel[] }>("/api/admin/providers/fetch-models", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  listModels(filter?: ModelModalityFilter): Promise<ControlModelSummary[]> {
    const qs = new URLSearchParams();
    if (filter?.inputModalities?.length) qs.set("inputModalities", filter.inputModalities.join(","));
    if (filter?.outputModalities?.length) qs.set("outputModalities", filter.outputModalities.join(","));
    if (filter?.supportsReasoning !== undefined) {
      qs.set("supportsReasoning", filter.supportsReasoning ? "true" : "false");
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.rawRequest<ControlModelSummary[]>(`/api/admin/models${suffix}`, { method: "GET" });
  }

  upsertModel(input: ControlModelUpsertInput): Promise<ControlModelSummary> {
    return this.rawRequest<ControlModelSummary>("/api/admin/models", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  deleteModel(modelId: string): Promise<{ deleted: boolean }> {
    return this.rawRequest<{ deleted: boolean }>(
      `/api/admin/models/${encodeURIComponent(modelId)}`,
      { method: "DELETE" }
    );
  }

  // --- 知名大模型元数据目录 ---
  listModelCatalog(params?: ModelCatalogListQuery): Promise<ModelCatalogResponse> {
    const qs = new URLSearchParams();
    if (params?.query) qs.set("query", params.query);
    if (params?.vendor) qs.set("vendor", params.vendor);
    if (params?.providerType) qs.set("providerType", params.providerType);
    if (params?.inputModalities?.length) qs.set("inputModalities", params.inputModalities.join(","));
    if (params?.outputModalities?.length) qs.set("outputModalities", params.outputModalities.join(","));
    if (params?.visionOnly) qs.set("visionOnly", "true");
    if (params?.reasoningOnly) qs.set("reasoningOnly", "true");
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.rawRequest<ModelCatalogResponse>(`/api/model-catalog${suffix}`, { method: "GET" });
  }

  matchModelCatalog(params: {
    modelKey: string;
    providerType?: LlmProviderId;
    limit?: number;
  }): Promise<{ matches: ModelCatalogMatchResult[] }> {
    const qs = new URLSearchParams({ modelKey: params.modelKey });
    if (params.providerType) qs.set("providerType", params.providerType);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    return this.rawRequest<{ matches: ModelCatalogMatchResult[] }>(
      `/api/model-catalog/match?${qs.toString()}`,
      { method: "GET" }
    );
  }

  syncModelCatalog(): Promise<{ syncStatus: ModelCatalogSyncStatus; total: number }> {
    return this.rawRequest<{ syncStatus: ModelCatalogSyncStatus; total: number }>(
      "/api/admin/model-catalog/sync",
      { method: "POST" }
    );
  }

  // --- 配额与用量 ---
  listQuotas(): Promise<QuotaRule[]> {
    return this.rawRequest<QuotaRule[]>("/api/admin/quotas", { method: "GET" });
  }

  upsertQuota(input: QuotaRuleUpsertInput): Promise<QuotaRule> {
    return this.rawRequest<QuotaRule>("/api/admin/quotas", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  deleteQuota(quotaId: string): Promise<{ deleted: boolean }> {
    return this.rawRequest<{ deleted: boolean }>(
      `/api/admin/quotas/${encodeURIComponent(quotaId)}`,
      { method: "DELETE" }
    );
  }

  getUsageDashboard(params?: {
    range?: "today" | "7d" | "30d" | "custom";
    from?: string;
    to?: string;
    tz?: string;
    userId?: string;
    workspaceId?: string;
  }): Promise<UsageDashboardStats> {
    const qs = new URLSearchParams();
    if (params?.range) qs.set("range", params.range);
    if (params?.from) qs.set("from", params.from);
    if (params?.to) qs.set("to", params.to);
    const resolvedTz = params?.tz?.trim() || resolveBrowserTimeZone();
    if (resolvedTz) qs.set("tz", resolvedTz);
    if (params?.userId) qs.set("userId", params.userId);
    if (params?.workspaceId) qs.set("workspaceId", params.workspaceId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.rawRequest<UsageDashboardStats>(`/api/admin/usage/dashboard${suffix}`, {
      method: "GET"
    });
  }

  listUsageLogs(params?: {
    userId?: string;
    workspaceId?: string;
    billingSource?: BillingSource;
    status?: "ok" | "error" | "quota_rejected";
    query?: string;
    range?: "today" | "7d" | "30d" | "custom";
    from?: string;
    to?: string;
    tz?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: UsageLogRecord[]; total: number }> {
    const qs = new URLSearchParams();
    if (params?.userId) qs.set("userId", params.userId);
    if (params?.workspaceId) qs.set("workspaceId", params.workspaceId);
    if (params?.billingSource) qs.set("billingSource", params.billingSource);
    if (params?.status) qs.set("status", params.status);
    if (params?.query?.trim()) qs.set("query", params.query.trim());
    if (params?.range) {
      qs.set("range", params.range);
      const resolvedTz = params.tz?.trim() || resolveBrowserTimeZone();
      if (resolvedTz) qs.set("tz", resolvedTz);
    } else if (params?.tz?.trim()) {
      qs.set("tz", params.tz.trim());
    }
    if (params?.from) qs.set("from", params.from);
    if (params?.to) qs.set("to", params.to);
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.rawRequest<{ items: UsageLogRecord[]; total: number }>(
      `/api/admin/usage/logs${suffix}`,
      {
        method: "GET"
      }
    );
  }

  // --- 运行数据管理（网关代理沙箱 RPC） ---
  getWorkspaceRuntimeDetail(workspaceId: string): Promise<WorkspaceRuntimeDetail> {
    return this.rawRequest<WorkspaceRuntimeDetail>(
      `/api/admin/runtime/workspaces/${encodeURIComponent(workspaceId)}`,
      { method: "GET" }
    );
  }

  inspectSessionDetail(workspaceId: string, sessionId: string): Promise<SessionDetail> {
    return this.rawRequest<SessionDetail>(
      `/api/admin/runtime/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`,
      { method: "GET" }
    );
  }

  sessionAction(
    workspaceId: string,
    sessionId: string,
    action: "abort" | "archive" | "delete"
  ): Promise<unknown> {
    return this.rawRequest(
      `/api/admin/runtime/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/action`,
      {
        method: "POST",
        body: JSON.stringify({ action })
      }
    );
  }

  rotateRoutineSecret(workspaceId: string, routineId: string): Promise<{ webhookSecret: string }> {
    return this.rawRequest<{ webhookSecret: string }>(
      `/api/admin/runtime/workspaces/${encodeURIComponent(workspaceId)}/routines/${encodeURIComponent(routineId)}/rotate-secret`,
      { method: "POST" }
    );
  }

  rotateCloudRoutineSecret(routineId: string): Promise<{ webhookSecret: string }> {
    return this.rawRequest<{ webhookSecret: string }>(
      `/api/admin/routines/${encodeURIComponent(routineId)}/rotate-secret`,
      { method: "POST" }
    );
  }

  // --- 审计日志 ---
  listAuditLogs(params?: {
    actorUserId?: string;
    action?: string;
    actions?: string[];
    actionPrefixes?: string[];
    query?: string;
    targetType?: string;
    result?: "success" | "denied" | "failed";
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: AuditLogRecord[]; total: number }> {
    const qs = new URLSearchParams();
    if (params?.actorUserId) qs.set("actorUserId", params.actorUserId);
    if (params?.action) qs.set("action", params.action);
    if (params?.actions && params.actions.length > 0) {
      qs.set("actions", params.actions.join(","));
    }
    if (params?.actionPrefixes && params.actionPrefixes.length > 0) {
      qs.set("actionPrefixes", params.actionPrefixes.join(","));
    }
    if (params?.query?.trim()) qs.set("query", params.query.trim());
    if (params?.targetType) qs.set("targetType", params.targetType);
    if (params?.result) qs.set("result", params.result);
    if (params?.from) qs.set("from", params.from);
    if (params?.to) qs.set("to", params.to);
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.rawRequest<{ items: AuditLogRecord[]; total: number }>(
      `/api/admin/audit-logs${suffix}`,
      {
        method: "GET"
      }
    );
  }

  // --- 联网工具治理 ---
  getWebToolsConfig(): Promise<OrgWebToolsSettings> {
    return this.rawRequest<OrgWebToolsSettings>("/api/admin/web-tools/config", { method: "GET" });
  }

  updateWebToolsConfig(patch: OrgWebToolsSettingsPatch): Promise<OrgWebToolsSettings> {
    return this.rawRequest<OrgWebToolsSettings>("/api/admin/web-tools/config", {
      method: "PATCH",
      body: JSON.stringify(patch)
    });
  }

  listWebToolProviders(): Promise<WebToolProviderSummary[]> {
    return this.rawRequest<WebToolProviderSummary[]>("/api/admin/web-tools/providers", {
      method: "GET"
    });
  }

  createWebToolProvider(input: WebToolProviderUpsertInput): Promise<WebToolProviderSummary> {
    return this.rawRequest<WebToolProviderSummary>("/api/admin/web-tools/providers", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  updateWebToolProvider(
    providerId: string,
    patch: Partial<WebToolProviderUpsertInput>
  ): Promise<WebToolProviderSummary> {
    return this.rawRequest<WebToolProviderSummary>(
      `/api/admin/web-tools/providers/${encodeURIComponent(providerId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch)
      }
    );
  }

  deleteWebToolProvider(providerId: string): Promise<{ deleted: boolean }> {
    return this.rawRequest<{ deleted: boolean }>(
      `/api/admin/web-tools/providers/${encodeURIComponent(providerId)}`,
      { method: "DELETE" }
    );
  }

  checkWebToolProvider(providerId: string): Promise<WebToolProviderCheckResult> {
    return this.rawRequest<WebToolProviderCheckResult>(
      `/api/admin/web-tools/providers/${encodeURIComponent(providerId)}/check`,
      { method: "POST" }
    );
  }

  getWebToolUsage(params?: {
    range?: "today" | "7d" | "30d";
    query?: string;
    toolName?: WebToolName;
    status?: WebToolLogStatus;
    limit?: number;
    offset?: number;
  }): Promise<{ stats: WebToolUsageStats; logs: WebToolUsageLogRecord[]; total?: number }> {
    const qs = new URLSearchParams();
    if (params?.range) qs.set("range", params.range);
    if (params?.query?.trim()) qs.set("query", params.query.trim());
    if (params?.toolName) qs.set("toolName", params.toolName);
    if (params?.status) qs.set("status", params.status);
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.rawRequest<{ stats: WebToolUsageStats; logs: WebToolUsageLogRecord[]; total?: number }>(
      `/api/admin/web-tools/usage${suffix}`,
      { method: "GET" }
    );
  }

  getBrowserPoolStatus(): Promise<BrowserPoolStatusSummary> {
    return this.rawRequest<BrowserPoolStatusSummary>("/api/admin/browser-pool", {
      method: "GET"
    });
  }

  releaseBrowserPoolSlot(slotId: string): Promise<{ released: boolean; destroyed: boolean }> {
    return this.rawRequest<{ released: boolean; destroyed: boolean }>(
      `/api/admin/browser-pool/slots/${encodeURIComponent(slotId)}/release`,
      { method: "POST" }
    );
  }

  reapBrowserPool(): Promise<{ reaped: number }> {
    return this.rawRequest<{ reaped: number }>("/api/admin/browser-pool/reap", {
      method: "POST"
    });
  }
}
