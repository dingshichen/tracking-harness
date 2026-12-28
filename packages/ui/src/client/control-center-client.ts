import type {
  ActiveCloudSessionItem,
  AuthBootstrapRequest,
  AuthLoginRequest,
  AuthMeResponse,
  AuthSessionSummary,
  AuthStatusResponse,
  AuthTokensResponse,
  AuthUser,
  BotAvatarUploadResponse,
  BotBrowserTakeoverResolveInput,
  BrowserProfileSummary,
  ChatNotificationEvent,
  CloudConnectionProviderId,
  CloudConnectionSummary,
  CloudPreferences,
  CloudSessionResolveResponse,
  CompleteCloudConnectionOAuthInput,
  CompleteMcpOAuthCallbackInput,
  CreateOrgShareInput,
  EffectiveCatalogResponse,
  LlmProviderId,
  ManagedRuntimeContext,
  McpOAuthConnectionSummary,
  ModelCatalogListQuery,
  ModelCatalogMatchResult,
  ModelCatalogResponse,
  MyQuotaStatusItem,
  OrgDirectoryMember,
  OrgDirectoryMembersPage,
  OrgShareDetail,
  OrgShareSummary,
  SsoExchangeRequest,
  StartCloudConnectionOAuthInput,
  StartCloudConnectionOAuthResponse,
  StartMcpOAuthInput,
  StartMcpOAuthResponse,
  UpdateCloudPreferencesInput,
  UpdateMyProfileInput,
  UpdateWorkspacePreferencesInput,
  UsageDashboardStats,
  UsageHeatmapResponse,
  UsageLogRecord,
  WorkspaceSummary,
  WsTicketPurpose,
  WsTicketResponse
} from "@tracking-harness/protocol";

export interface ControlCenterApiError extends Error {
  status?: number;
  code?: string;
}

export interface ControlCenterSessionExpiredReason {
  status?: number;
  code?: string;
  message?: string;
}

export interface ControlCenterClientHooks {
  onTokensUpdated?: (tokens: AuthTokensResponse) => void | Promise<void>;
  onSessionExpired?: (reason?: ControlCenterSessionExpiredReason) => void | Promise<void>;
  loadLatestRefreshToken?: () => string | null | Promise<string | null>;
}

/**
 * 尝试从 JWT Payload 解析 exp 过期时间戳（毫秒），解析失败时返回 null（兼容测试桩非 JWT 令牌）。
 * @author ding.shichen
 */
function decodeJwtExpMs(token: string | null): number | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const jsonStr = typeof atob === "function" ? atob(padded) : "";
    if (!jsonStr) return null;
    const payload = JSON.parse(jsonStr) as { exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504]);
const IDEMPOTENT_POST_PATHS = new Set(["/api/auth/refresh", "/api/auth/ws-ticket"]);

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}

/**
 * 在中控蓝绿切流或瞬时重启窗口内，仅对幂等请求与 502/503/504/网络瞬断执行短暂退避重试，
 * 避免发版瞬间报错或误登出。
 * @author ding.shichen
 */
async function fetchWithTransientRetry(
  url: string,
  init: RequestInit,
  allowRetry: boolean,
  maxRetries = 3
): Promise<Response> {
  const delays = [250, 600, 1200];
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetch(url, init);
    if (
      !allowRetry ||
      !TRANSIENT_GATEWAY_STATUSES.has(res.status) ||
      attempt >= maxRetries
    ) {
      return res;
    }
    await res.body?.cancel?.().catch(() => {});
    await sleepMs(delays[Math.min(attempt, delays.length - 1)]!);
  }
}

/**
 * 中控 REST API 客户端，负责账号登录、Token 自动刷新、工作区与个人 BYOK 供应商管理。
 * @author ding.shichen
 */
export class ControlCenterClient {
  private baseUrl: string;
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private accessTokenExpiresAtMs: number | null = null;
  private inflightRefresh: Promise<AuthTokensResponse | null> | null = null;
  private inflightRefreshToken: string | null = null;
  private inflightRefreshOrgId: string | undefined = undefined;
  private hooks: ControlCenterClientHooks = {};
  private lastRefreshAuthRejected = false;
  private lastSessionExpiredReason: ControlCenterSessionExpiredReason | null = null;
  private sessionExpiredNotified = false;

  constructor(baseUrl = "http://127.0.0.1:17721") {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  setHooks(hooks: ControlCenterClientHooks): void {
    this.hooks = hooks;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  setBaseUrl(nextUrl: string): void {
    this.baseUrl = nextUrl.trim().replace(/\/+$/, "");
  }

  getAccessToken(): string | null {
    return this.accessToken;
  }

  getRefreshToken(): string | null {
    return this.refreshToken;
  }

  getAccessTokenExpiresAt(): number | null {
    return this.accessTokenExpiresAtMs;
  }

  wasLastRefreshAuthRejected(): boolean {
    return this.lastRefreshAuthRejected;
  }

  getLastSessionExpiredReason(): ControlCenterSessionExpiredReason | null {
    return this.lastSessionExpiredReason;
  }

  setTokens(
    accessToken: string | null,
    refreshToken: string | null,
    expiresInSec?: number
  ): void {
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
    if (accessToken) {
      if (typeof expiresInSec === "number" && Number.isFinite(expiresInSec) && expiresInSec > 0) {
        this.accessTokenExpiresAtMs = Date.now() + expiresInSec * 1000;
      } else {
        this.accessTokenExpiresAtMs = decodeJwtExpMs(accessToken);
      }
    } else {
      this.accessTokenExpiresAtMs = null;
    }
    if (accessToken && refreshToken) {
      this.lastRefreshAuthRejected = false;
      this.lastSessionExpiredReason = null;
      this.sessionExpiredNotified = false;
    }
  }

  /**
   * 仅同步来自其他标签页轮换后的最新 Refresh Token，不中断当前 Access Token。
   * @author ding.shichen
   */
  syncRefreshToken(refreshToken: string | null): void {
    if (refreshToken && refreshToken !== this.refreshToken) {
      this.refreshToken = refreshToken;
      this.lastRefreshAuthRejected = false;
      this.sessionExpiredNotified = false;
    }
  }

  clearTokens(): void {
    this.accessToken = null;
    this.refreshToken = null;
    this.accessTokenExpiresAtMs = null;
  }

  /**
   * 判断当前 Access Token 是否已过期或将在指定缓冲窗口内过期。
   * @author ding.shichen
   */
  isAccessTokenExpiringSoon(bufferMs = 120_000): boolean {
    if (!this.accessToken) {
      return Boolean(this.refreshToken);
    }
    if (this.accessTokenExpiresAtMs === null) {
      return false;
    }
    return this.accessTokenExpiresAtMs - Date.now() <= bufferMs;
  }

  /**
   * 在 Access Token 临期或已过期时自动静默续期；未临期则立即返回 true。
   * @author ding.shichen
   */
  async ensureFreshAccessToken(bufferMs = 120_000): Promise<boolean> {
    if (this.accessToken && !this.isAccessTokenExpiringSoon(bufferMs)) {
      return true;
    }
    if (!this.refreshToken && this.hooks.loadLatestRefreshToken) {
      const latest = await Promise.resolve(this.hooks.loadLatestRefreshToken()).catch(() => null);
      if (latest) {
        this.refreshToken = latest;
      }
    }
    if (!this.refreshToken) {
      return Boolean(this.accessToken && !this.isAccessTokenExpiringSoon(0));
    }
    return this.tryRefresh();
  }

  private async notifySessionExpiredOnce(reason: ControlCenterSessionExpiredReason): Promise<void> {
    this.lastSessionExpiredReason = reason;
    if (this.sessionExpiredNotified) return;
    this.sessionExpiredNotified = true;
    await this.hooks.onSessionExpired?.(reason);
  }

  private async executeRefresh(
    explicitRefreshToken?: string,
    orgId?: string,
    options: { throwOnError?: boolean; notifyOnAuthReject?: boolean } = {}
  ): Promise<AuthTokensResponse | null> {
    let tokenToUse = explicitRefreshToken?.trim() || this.refreshToken;
    if (!explicitRefreshToken && this.hooks.loadLatestRefreshToken) {
      const latest = await Promise.resolve(this.hooks.loadLatestRefreshToken()).catch(() => null);
      if (latest && latest.trim() && latest.trim() !== tokenToUse) {
        tokenToUse = latest.trim();
        this.refreshToken = tokenToUse;
      }
    }
    if (!tokenToUse) {
      this.lastRefreshAuthRejected = true;
      const reason: ControlCenterSessionExpiredReason = {
        status: 401,
        code: "SESSION_REVOKED",
        message: "登录会话已失效，请重新登录。"
      };
      if (options.notifyOnAuthReject !== false) {
        await this.notifySessionExpiredOnce(reason);
      }
      if (options.throwOnError) {
        const err: ControlCenterApiError = new Error(reason.message);
        err.status = 401;
        err.code = reason.code;
        throw err;
      }
      return null;
    }

    // 统一单飞锁：同一时刻合并并发续期请求，避免同一 refreshToken 并发触发后端 CAS 吊销
    if (
      this.inflightRefresh &&
      (!explicitRefreshToken || this.inflightRefreshToken === tokenToUse) &&
      this.inflightRefreshOrgId === orgId
    ) {
      const shared = await this.inflightRefresh;
      if (!shared && options.throwOnError) {
        const reason = this.lastSessionExpiredReason;
        const err: ControlCenterApiError = new Error(reason?.message || "刷新登录会话失败。");
        err.status = reason?.status ?? 401;
        err.code = reason?.code;
        throw err;
      }
      return shared;
    }

    // 若当前已有另一笔在途续期且切换了参数/令牌，等待其完成后再评估，避免并发撞锁
    if (this.inflightRefresh) {
      const prevResult = await this.inflightRefresh.catch(() => null);
      if (prevResult && !orgId && (!explicitRefreshToken || explicitRefreshToken === this.inflightRefreshToken)) {
        return prevResult;
      }
      if (!explicitRefreshToken && this.refreshToken) {
        tokenToUse = this.refreshToken;
      }
    }

    this.inflightRefreshToken = tokenToUse;
    this.inflightRefreshOrgId = orgId;
    let thrownError: ControlCenterApiError | null = null;
    let run!: Promise<AuthTokensResponse | null>;
    run = (async (): Promise<AuthTokensResponse | null> => {
      try {
        const res = await fetchWithTransientRetry(
          `${this.baseUrl}/api/auth/refresh`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refreshToken: tokenToUse, ...(orgId ? { orgId } : {}) })
          },
          true
        );
        if (!res.ok) {
          let message = `HTTP ${res.status}`;
          let code: string | undefined;
          try {
            const json = (await res.json()) as { error?: string; message?: string; code?: string };
            message = json.error || json.message || message;
            code = json.code;
          } catch {
            // 忽略非 JSON 响应体
          }
          const err: ControlCenterApiError = new Error(message);
          err.status = res.status;
          err.code = code;
          thrownError = err;

          if (res.status === 401 || res.status === 403) {
            this.lastRefreshAuthRejected = true;
            this.clearTokens();
            const reason: ControlCenterSessionExpiredReason = {
              status: res.status,
              code,
              message
            };
            if (options.notifyOnAuthReject !== false) {
              await this.notifySessionExpiredOnce(reason);
            } else {
              this.lastSessionExpiredReason = reason;
            }
          } else {
            this.lastRefreshAuthRejected = false;
          }
          return null;
        }
        const tokens = (await res.json()) as AuthTokensResponse;
        this.lastRefreshAuthRejected = false;
        this.lastSessionExpiredReason = null;
        this.sessionExpiredNotified = false;
        this.setTokens(tokens.accessToken, tokens.refreshToken, tokens.expiresInSec);
        await this.hooks.onTokensUpdated?.(tokens);
        return tokens;
      } catch (err) {
        this.lastRefreshAuthRejected = false;
        thrownError = err instanceof Error ? (err as ControlCenterApiError) : new Error(String(err));
        return null;
      } finally {
        if (this.inflightRefresh === run) {
          this.inflightRefresh = null;
          this.inflightRefreshToken = null;
          this.inflightRefreshOrgId = undefined;
        }
      }
    })();

    this.inflightRefresh = run;
    const result = await run;
    if (!result && options.throwOnError) {
      throw thrownError ?? new Error("刷新登录会话失败。");
    }
    return result;
  }

  private async request<T>(
    path: string,
    options: RequestInit & { auth?: boolean; retryOn401?: boolean } = {}
  ): Promise<T> {
    const authRequired = options.auth !== false;
    const retryOn401 = options.retryOn401 !== false;
    if (authRequired && retryOn401 && this.refreshToken && this.isAccessTokenExpiringSoon(30_000)) {
      await this.tryRefresh();
    }
    const method = (options.method ?? "GET").toUpperCase();
    const allowTransientRetry =
      method === "GET" || method === "HEAD" || IDEMPOTENT_POST_PATHS.has(path.split("?")[0] ?? "");
    const headers = new Headers(options.headers);
    if (options.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (authRequired && this.accessToken) {
      headers.set("Authorization", `Bearer ${this.accessToken}`);
    }

    const res = await fetchWithTransientRetry(
      `${this.baseUrl}${path}`,
      {
        ...options,
        headers
      },
      allowTransientRetry
    );

    if (res.status === 401 && authRequired && retryOn401 && (this.refreshToken || this.hooks.loadLatestRefreshToken)) {
      const refreshed = await this.tryRefresh();
      if (refreshed) {
        return this.request<T>(path, { ...options, retryOn401: false });
      }
      // tryRefresh 内部已在 401/403 明确拒绝时去重触发 onSessionExpired；502/503/断网期间保留登录态
    }

    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      let code: string | undefined;
      try {
        const json = (await res.json()) as { error?: string; message?: string; code?: string };
        message = json.error || json.message || message;
        code = json.code;
      } catch {
        // 忽略非 JSON 响应体
      }
      const err: ControlCenterApiError = new Error(message);
      err.status = res.status;
      err.code = code;
      throw err;
    }

    return (await res.json()) as T;
  }

  async tryRefresh(orgId?: string): Promise<boolean> {
    const tokens = await this.executeRefresh(undefined, orgId, {
      throwOnError: false,
      notifyOnAuthReject: true
    });
    return tokens !== null;
  }

  async getAuthStatus(): Promise<AuthStatusResponse> {
    return this.request<AuthStatusResponse>("/api/auth/status", { auth: false });
  }

  async bootstrapAdmin(input: AuthBootstrapRequest): Promise<AuthTokensResponse> {
    const tokens = await this.request<AuthTokensResponse>("/api/auth/bootstrap", {
      method: "POST",
      auth: false,
      body: JSON.stringify(input)
    });
    this.setTokens(tokens.accessToken, tokens.refreshToken, tokens.expiresInSec);
    await this.hooks.onTokensUpdated?.(tokens);
    return tokens;
  }

  async login(input: AuthLoginRequest): Promise<AuthTokensResponse> {
    const tokens = await this.request<AuthTokensResponse>("/api/auth/login", {
      method: "POST",
      auth: false,
      body: JSON.stringify(input)
    });
    this.setTokens(tokens.accessToken, tokens.refreshToken, tokens.expiresInSec);
    await this.hooks.onTokensUpdated?.(tokens);
    return tokens;
  }

  /**
   * 使用浏览器 SSO 一次性授权码与 PKCE verifier 换取独立客户端/Web 会话令牌。
   * @author ding.shichen
   */
  async exchangeSsoCode(input: SsoExchangeRequest): Promise<AuthTokensResponse> {
    const tokens = await this.request<AuthTokensResponse>("/api/auth/sso/exchange", {
      method: "POST",
      auth: false,
      body: JSON.stringify(input)
    });
    this.setTokens(tokens.accessToken, tokens.refreshToken, tokens.expiresInSec);
    await this.hooks.onTokensUpdated?.(tokens);
    return tokens;
  }

  async refreshWithToken(refreshToken: string, orgId?: string): Promise<AuthTokensResponse> {
    const tokens = await this.executeRefresh(refreshToken, orgId, {
      throwOnError: true,
      notifyOnAuthReject: false
    });
    if (!tokens) {
      throw new Error("刷新登录会话失败。");
    }
    return tokens;
  }

  async logout(): Promise<void> {
    try {
      if (this.accessToken) {
        await this.request("/api/auth/logout", { method: "POST", retryOn401: false });
      }
    } catch {
      // 忽略网络错误，始终清理本地会话
    } finally {
      this.clearTokens();
    }
  }

  async getMe(): Promise<AuthMeResponse> {
    return this.request<AuthMeResponse>("/api/auth/me");
  }

  async createWsTicket(
    purpose: WsTicketPurpose,
    workspaceId?: string | null,
    sessionId?: string | null,
    terminalId?: string | null
  ): Promise<WsTicketResponse> {
    const cleanWs = typeof workspaceId === "string" && workspaceId.trim() ? workspaceId.trim() : undefined;
    const cleanSess = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : undefined;
    const cleanTerm = typeof terminalId === "string" && terminalId.trim() ? terminalId.trim() : undefined;
    return this.request<WsTicketResponse>("/api/auth/ws-ticket", {
      method: "POST",
      body: JSON.stringify({
        purpose,
        ...(cleanWs ? { workspaceId: cleanWs } : {}),
        ...(cleanSess ? { sessionId: cleanSess } : {}),
        ...(cleanTerm ? { terminalId: cleanTerm } : {})
      })
    });
  }

  // 云端账号级会话偏好（最近活跃会话 ID，跨设备恢复）
  async getCloudPreferences(): Promise<CloudPreferences> {
    return this.request<CloudPreferences>("/api/me/cloud-preferences");
  }

  async updateCloudPreferences(input: UpdateCloudPreferencesInput): Promise<CloudPreferences> {
    return this.request<CloudPreferences>("/api/me/cloud-preferences", {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  // 工作区
  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    return this.request<WorkspaceSummary[]>("/api/me/workspaces");
  }

  async listActiveSessions(workspaceId?: string): Promise<ActiveCloudSessionItem[]> {
    const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    return this.request<ActiveCloudSessionItem[]>(`/api/me/active-sessions${qs}`);
  }

  async createWorkspace(name: string): Promise<WorkspaceSummary> {
    return this.request<WorkspaceSummary>("/api/me/workspaces", {
      method: "POST",
      body: JSON.stringify({ name })
    });
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceSummary> {
    return this.request<WorkspaceSummary>(`/api/me/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ name })
    });
  }

  async deleteWorkspace(workspaceId: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(
      `/api/me/workspaces/${encodeURIComponent(workspaceId)}`,
      { method: "DELETE" }
    );
  }

  /**
   * 持久化指定云端工作区的最近活跃会话 ID，用于跨设备登录恢复。
   * @author ding.shichen
   */
  async updateWorkspacePreferences(
    workspaceId: string,
    input: UpdateWorkspacePreferencesInput
  ): Promise<WorkspaceSummary> {
    return this.request<WorkspaceSummary>(
      `/api/me/workspaces/${encodeURIComponent(workspaceId)}/preferences`,
      {
        method: "PATCH",
        body: JSON.stringify(input)
      }
    );
  }

  /**
   * 校验当前登录用户对指定云端会话深链的访问权限。
   * @author ding.shichen
   */
  async resolveCloudSession(
    sessionId: string,
    _workspaceId?: string
  ): Promise<CloudSessionResolveResponse> {
    const qs = new URLSearchParams({ sessionId });
    return this.request<CloudSessionResolveResponse>(
      `/api/me/cloud-sessions/resolve?${qs.toString()}`
    );
  }

  // 有效目录与运行时上下文
  async getEffectiveCatalog(): Promise<EffectiveCatalogResponse> {
    return this.request<EffectiveCatalogResponse>("/api/me/catalog");
  }

  async getRuntimeContext(workspaceId?: string): Promise<ManagedRuntimeContext> {
    const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    return this.request<ManagedRuntimeContext>(`/api/me/runtime-context${qs}`);
  }

  async getMyUsage(
    range: "today" | "7d" | "30d" = "30d",
    tz?: string
  ): Promise<{ dashboard: UsageDashboardStats; logs: UsageLogRecord[] }> {
    const qs = new URLSearchParams({ range });
    if (tz) qs.set("tz", tz);
    return this.request(`/api/me/usage?${qs.toString()}`);
  }

  async getMyUsageHeatmap(tz?: string): Promise<UsageHeatmapResponse> {
    const qs = tz ? `?tz=${encodeURIComponent(tz)}` : "";
    return this.request<UsageHeatmapResponse>(`/api/me/usage/heatmap${qs}`);
  }

  async getMyUsageLogsByDate(
    date: string,
    tz?: string,
    limit = 100
  ): Promise<{ items: UsageLogRecord[]; total: number }> {
    const qs = new URLSearchParams({ date, limit: String(limit) });
    if (tz) qs.set("tz", tz);
    return this.request<{ items: UsageLogRecord[]; total: number }>(`/api/me/usage/logs?${qs.toString()}`);
  }

  async getMyQuotas(): Promise<MyQuotaStatusItem[]> {
    return this.request<MyQuotaStatusItem[]>("/api/me/quotas");
  }

  async listMySessions(): Promise<AuthSessionSummary[]> {
    return this.request<AuthSessionSummary[]>("/api/auth/sessions");
  }

  async revokeMySession(sessionId: string): Promise<{ revoked: boolean }> {
    return this.request<{ revoked: boolean }>(
      `/api/auth/sessions/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" }
    );
  }

  async updateMyProfile(input: UpdateMyProfileInput): Promise<AuthUser> {
    return this.request<AuthUser>("/api/me/profile", {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  async listModelCatalog(params?: ModelCatalogListQuery): Promise<ModelCatalogResponse> {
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
    return this.request<ModelCatalogResponse>(`/api/model-catalog${suffix}`);
  }

  async matchModelCatalog(params: {
    modelKey: string;
    providerType?: LlmProviderId;
    limit?: number;
  }): Promise<{ matches: ModelCatalogMatchResult[] }> {
    const qs = new URLSearchParams({ modelKey: params.modelKey });
    if (params.providerType) qs.set("providerType", params.providerType);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    return this.request<{ matches: ModelCatalogMatchResult[] }>(
      `/api/model-catalog/match?${qs.toString()}`
    );
  }

  // 组织内受控只读分享
  async createOrgShare(input: CreateOrgShareInput): Promise<OrgShareSummary> {
    return this.request<OrgShareSummary>("/api/shares", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  async listOrgShares(scope: "mine" | "org" = "mine"): Promise<OrgShareSummary[]> {
    return this.request<OrgShareSummary[]>(`/api/shares?scope=${scope}`);
  }

  async getOrgShare(shareId: string): Promise<OrgShareDetail> {
    return this.request<OrgShareDetail>(`/api/shares/${encodeURIComponent(shareId)}`);
  }

  async revokeOrgShare(shareId: string): Promise<OrgShareSummary> {
    return this.request<OrgShareSummary>(`/api/shares/${encodeURIComponent(shareId)}/revoke`, {
      method: "POST"
    });
  }

  // 远程 MCP OAuth 2.0 认证与托管令牌
  async listMcpOAuthConnections(): Promise<McpOAuthConnectionSummary[]> {
    return this.request<McpOAuthConnectionSummary[]>("/api/me/mcp-oauth/connections");
  }

  async startMcpOAuth(input: StartMcpOAuthInput): Promise<StartMcpOAuthResponse> {
    return this.request<StartMcpOAuthResponse>("/api/me/mcp-oauth/start", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  async completeMcpOAuthCallback(
    input: CompleteMcpOAuthCallbackInput
  ): Promise<McpOAuthConnectionSummary> {
    return this.request<McpOAuthConnectionSummary>("/api/me/mcp-oauth/callback", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  async refreshMcpOAuthConnection(mcpServerId: string): Promise<McpOAuthConnectionSummary> {
    return this.request<McpOAuthConnectionSummary>(
      `/api/me/mcp-oauth/${encodeURIComponent(mcpServerId)}/refresh`,
      { method: "POST" }
    );
  }

  async revokeMcpOAuthConnection(mcpServerId: string): Promise<{ revoked: boolean }> {
    return this.request<{ revoked: boolean }>(
      `/api/me/mcp-oauth/${encodeURIComponent(mcpServerId)}`,
      { method: "DELETE" }
    );
  }

  // 云端受控一键连接（GitHub OAuth / 个人访问令牌退路）
  async listCloudConnections(): Promise<CloudConnectionSummary[]> {
    return this.request<CloudConnectionSummary[]>("/api/me/cloud-connections");
  }

  async startCloudConnectionOAuth(
    providerId: CloudConnectionProviderId,
    input: StartCloudConnectionOAuthInput = { clientType: "web" }
  ): Promise<StartCloudConnectionOAuthResponse> {
    return this.request<StartCloudConnectionOAuthResponse>(
      `/api/me/cloud-connections/${encodeURIComponent(providerId)}/oauth/start`,
      {
        method: "POST",
        body: JSON.stringify(input)
      }
    );
  }

  async completeCloudConnectionOAuth(
    providerId: CloudConnectionProviderId,
    input: CompleteCloudConnectionOAuthInput
  ): Promise<CloudConnectionSummary> {
    return this.request<CloudConnectionSummary>(
      `/api/me/cloud-connections/${encodeURIComponent(providerId)}/oauth/callback`,
      {
        method: "POST",
        body: JSON.stringify(input)
      }
    );
  }

  async connectCloudConnectionPat(
    providerId: CloudConnectionProviderId,
    token: string
  ): Promise<CloudConnectionSummary> {
    return this.request<CloudConnectionSummary>(
      `/api/me/cloud-connections/${encodeURIComponent(providerId)}/pat`,
      {
        method: "POST",
        body: JSON.stringify({ token })
      }
    );
  }

  async disconnectCloudConnection(
    providerId: CloudConnectionProviderId
  ): Promise<CloudConnectionSummary> {
    return this.request<CloudConnectionSummary>(
      `/api/me/cloud-connections/${encodeURIComponent(providerId)}`,
      { method: "DELETE" }
    );
  }

  async listOrgMembers(): Promise<OrgDirectoryMember[]> {
    return this.request<OrgDirectoryMember[]>("/api/me/org-members");
  }

  /**
   * 服务端分页检索当前组织的活跃成员目录（供云端通讯录使用）。
   * @author ding.shichen
   */
  async listOrgMembersPaginated(params?: {
    query?: string;
    limit?: number;
    offset?: number;
    excludeSelf?: boolean;
  }): Promise<OrgDirectoryMembersPage> {
    const qs = new URLSearchParams({ paginated: "1" });
    if (params?.query?.trim()) {
      qs.set("query", params.query.trim());
    }
    if (params?.limit !== undefined) {
      qs.set("limit", String(params.limit));
    }
    if (params?.offset !== undefined) {
      qs.set("offset", String(params.offset));
    }
    if (params?.excludeSelf !== false) {
      qs.set("excludeSelf", "1");
    }
    return this.request<OrgDirectoryMembersPage>(`/api/me/org-members?${qs.toString()}`);
  }

  /**
   * 上传云端 Bot 自定义头像图片。
   * @author ding.shichen
   */
  async uploadBotAvatar(input: {
    contentBase64: string;
    mimeType?: string;
  }): Promise<BotAvatarUploadResponse> {
    return this.request<BotAvatarUploadResponse>("/api/bot-avatars", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /**
   * 上传当前登录成员的个人自定义头像图片。
   * @author ding.shichen
   */
  async uploadUserAvatar(input: {
    contentBase64: string;
    mimeType?: string;
  }): Promise<BotAvatarUploadResponse> {
    return this.request<BotAvatarUploadResponse>("/api/user-avatars", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /**
   * 携带认证凭据拉取已持久化于中控的 Bot 或成员上传头像二进制内容（仅允许同源相对路径，不向外部域暴露 Token）。
   * @author ding.shichen
   */
  async fetchBotAvatarBlob(avatarPath: string, retryOn401 = true): Promise<Blob | null> {
    if (
      !avatarPath.startsWith("/api/bot-avatars/") &&
      !avatarPath.startsWith("/api/user-avatars/")
    ) {
      return null;
    }
    const headers = new Headers();
    if (this.accessToken) {
      headers.set("Authorization", `Bearer ${this.accessToken}`);
    }
    const res = await fetchWithTransientRetry(
      `${this.baseUrl}${avatarPath}`,
      { method: "GET", headers },
      true
    );
    if (res.status === 401 && retryOn401 && this.refreshToken) {
      const refreshed = await this.tryRefresh();
      if (refreshed) {
        return this.fetchBotAvatarBlob(avatarPath, false);
      }
    }
    if (!res.ok) {
      return null;
    }
    return res.blob();
  }

  /**
   * 订阅组织内当前登录用户的跨会话实时聊天通知流（SSE）。
   * 遇到未登录/无权限/未实现接口时静默停止，瞬时断线采用指数退避重连。
   * @author ding.shichen
   */
  subscribeChatNotifications(onEvent: (event: ChatNotificationEvent) => void): () => void {
    if (typeof fetch !== "function" || !this.accessToken) {
      return () => {};
    }
    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let abortController: AbortController | null = null;
    let retryAttempt = 0;
    const retryDelaysMs = [1500, 3000, 6000, 15000];

    const scheduleReconnect = () => {
      if (disposed) return;
      const delay = retryDelaysMs[Math.min(retryAttempt, retryDelaysMs.length - 1)]!;
      retryAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connect();
      }, delay);
      (reconnectTimer as { unref?: () => void }).unref?.();
    };

    const connect = async (allowRefreshRetry = true): Promise<void> => {
      if (disposed || !this.accessToken) return;
      abortController?.abort();
      const controller = new AbortController();
      abortController = controller;
      let shouldStop = false;

      try {
        const res = await fetch(`${this.baseUrl}/api/me/chat-notifications/stream`, {
          method: "GET",
          headers: {
            Accept: "text/event-stream",
            Authorization: `Bearer ${this.accessToken}`
          },
          signal: controller.signal
        });

        if (res.status === 401 && allowRefreshRetry && (this.refreshToken || this.hooks.loadLatestRefreshToken)) {
          const refreshed = await this.tryRefresh();
          if (disposed) return;
          if (refreshed) {
            await connect(false);
            return;
          }
          // 仅在会话明确被 401/403 吊销时停止重连；瞬时 502/503/断网保持退避重连
          if (this.lastRefreshAuthRejected) {
            shouldStop = true;
          }
          return;
        }

        if (
          res.status === 401 ||
          res.status === 403 ||
          res.status === 404 ||
          res.status === 405 ||
          res.status === 501
        ) {
          shouldStop = true;
          return;
        }

        if (!res.ok || !res.body) {
          return;
        }

        retryAttempt = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (!disposed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
          let boundaryIdx = buffer.indexOf("\n\n");
          while (boundaryIdx >= 0) {
            const rawFrame = buffer.slice(0, boundaryIdx);
            buffer = buffer.slice(boundaryIdx + 2);
            boundaryIdx = buffer.indexOf("\n\n");
            const dataLines = rawFrame
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim());
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join("\n")) as ChatNotificationEvent;
              if (parsed && typeof parsed.id === "string" && typeof parsed.sessionId === "string") {
                onEvent(parsed);
              }
            } catch {
              // 忽略心跳或非 JSON 数据帧
            }
          }
        }
      } catch {
        // 连接被中止或网络中断时按退避重连
      } finally {
        if (!disposed && !controller.signal.aborted && !shouldStop) {
          scheduleReconnect();
        }
      }
    };

    void connect();

    return () => {
      disposed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (abortController) {
        abortController.abort();
        abortController = null;
      }
    };
  }

  /**
   * 为独立弹性浏览器池的活跃接管租约签发一次性短时 noVNC 票据与完整连接地址。
   * @author ding.shichen
   */
  async requestBrowserLeaseVncTicket(leaseId: string): Promise<{
    ticket: string;
    expiresAt: string;
    leaseId: string;
    vncUrl: string;
  }> {
    return this.request(`/api/browser/leases/${encodeURIComponent(leaseId)}/vnc-ticket`, {
      method: "POST",
      body: JSON.stringify({})
    });
  }

  /**
   * 按当前登录用户权限拉取加密暂存的人工接管截图预览（严禁从群聊明文事件广播）。
   * @author ding.shichen
   */
  async getBrowserLeaseTakeoverPreview(leaseId: string): Promise<{ dataUrl: string }> {
    return this.request<{ dataUrl: string }>(
      `/api/browser/leases/${encodeURIComponent(leaseId)}/takeover-preview`
    );
  }

  /**
   * 人类完成或放弃 Bot 浏览器人工接管后通知中控保存登录态并唤醒挂起的 Worker。
   * @author ding.shichen
   */
  async resolveBotBrowserTakeover(
    botId: string,
    ticketId: string,
    input: BotBrowserTakeoverResolveInput
  ): Promise<{ ok: boolean; workerResumed: boolean; profileSaved: boolean }> {
    return this.request(
      `/api/bots/${encodeURIComponent(botId)}/tickets/${encodeURIComponent(ticketId)}/takeover/resolve`,
      {
        method: "POST",
        body: JSON.stringify(input)
      }
    );
  }

  /**
   * 查询 Bot 持久化加密浏览器登录态的只读元数据摘要（不含明文 Cookie）。
   * @author ding.shichen
   */
  async getBotBrowserProfile(botId: string): Promise<BrowserProfileSummary> {
    return this.request<BrowserProfileSummary>(
      `/api/bots/${encodeURIComponent(botId)}/browser-profile`
    );
  }

  /**
   * 清除 Bot 持久化的加密浏览器登录态。
   * @author ding.shichen
   */
  async clearBotBrowserProfile(botId: string): Promise<{ cleared: boolean }> {
    return this.request<{ cleared: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/browser-profile`,
      { method: "DELETE" }
    );
  }
}
