import type {
  AuthBootstrapRequest,
  AuthLoginRequest,
  AuthMeResponse,
  AuthStatusResponse,
  AuthTokensResponse,
  ControlModelSummary,
  ControlModelUpsertInput,
  ControlProviderSummary,
  ControlProviderUpsertInput,
  DiscoveredModel,
  EffectiveCatalogResponse,
  LlmProviderId,
  ManagedRuntimeContext,
  ProviderCheckResult,
  UsageDashboardStats,
  UsageLogRecord,
  WorkspaceSummary,
  WsTicketPurpose,
  WsTicketResponse
} from "@tracking-harness/protocol";

export interface ControlCenterApiError extends Error {
  status?: number;
  code?: string;
}

export interface ControlCenterClientHooks {
  onTokensUpdated?: (tokens: AuthTokensResponse) => void | Promise<void>;
  onSessionExpired?: () => void | Promise<void>;
}

/**
 * 中控 REST API 客户端，负责账号登录、Token 自动刷新、工作区与个人 BYOK 供应商管理。
 * @author ding.shichen
 */
export class ControlCenterClient {
  private baseUrl: string;
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private inflightRefresh: Promise<boolean> | null = null;
  private inflightRefreshWithToken = new Map<string, Promise<AuthTokensResponse>>();
  private hooks: ControlCenterClientHooks = {};

  constructor(baseUrl = "http://127.0.0.1:14400") {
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

  setTokens(accessToken: string | null, refreshToken: string | null): void {
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
  }

  clearTokens(): void {
    this.accessToken = null;
    this.refreshToken = null;
  }

  private async request<T>(
    path: string,
    options: RequestInit & { auth?: boolean; retryOn401?: boolean } = {}
  ): Promise<T> {
    const authRequired = options.auth !== false;
    const retryOn401 = options.retryOn401 !== false;
    const headers = new Headers(options.headers);
    if (options.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (authRequired && this.accessToken) {
      headers.set("Authorization", `Bearer ${this.accessToken}`);
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...options,
      headers
    });

    if (res.status === 401 && authRequired && retryOn401 && this.refreshToken) {
      const refreshed = await this.tryRefresh();
      if (refreshed) {
        return this.request<T>(path, { ...options, retryOn401: false });
      }
      await this.hooks.onSessionExpired?.();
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
    if (!this.refreshToken) return false;
    if (this.inflightRefresh) {
      return this.inflightRefresh;
    }
    const tokenToUse = this.refreshToken;
    this.inflightRefresh = (async () => {
      try {
        const res = await fetch(`${this.baseUrl}/api/auth/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refreshToken: tokenToUse, ...(orgId ? { orgId } : {}) })
        });
        if (!res.ok) {
          this.clearTokens();
          return false;
        }
        const tokens = (await res.json()) as AuthTokensResponse;
        this.setTokens(tokens.accessToken, tokens.refreshToken);
        await this.hooks.onTokensUpdated?.(tokens);
        return true;
      } catch {
        return false;
      } finally {
        this.inflightRefresh = null;
      }
    })();
    return this.inflightRefresh;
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
    this.setTokens(tokens.accessToken, tokens.refreshToken);
    await this.hooks.onTokensUpdated?.(tokens);
    return tokens;
  }

  async login(input: AuthLoginRequest): Promise<AuthTokensResponse> {
    const tokens = await this.request<AuthTokensResponse>("/api/auth/login", {
      method: "POST",
      auth: false,
      body: JSON.stringify(input)
    });
    this.setTokens(tokens.accessToken, tokens.refreshToken);
    await this.hooks.onTokensUpdated?.(tokens);
    return tokens;
  }

  async refreshWithToken(refreshToken: string, orgId?: string): Promise<AuthTokensResponse> {
    const cacheKey = `${this.baseUrl}::${refreshToken}::${orgId ?? ""}`;
    const existing = this.inflightRefreshWithToken.get(cacheKey);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      const tokens = await this.request<AuthTokensResponse>("/api/auth/refresh", {
        method: "POST",
        auth: false,
        body: JSON.stringify({ refreshToken, ...(orgId ? { orgId } : {}) })
      });
      this.setTokens(tokens.accessToken, tokens.refreshToken);
      await this.hooks.onTokensUpdated?.(tokens);
      return tokens;
    })().finally(() => {
      this.inflightRefreshWithToken.delete(cacheKey);
    });

    this.inflightRefreshWithToken.set(cacheKey, promise);
    return promise;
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
    workspaceId: string,
    sessionId?: string
  ): Promise<WsTicketResponse> {
    return this.request<WsTicketResponse>("/api/auth/ws-ticket", {
      method: "POST",
      body: JSON.stringify({ purpose, workspaceId, sessionId })
    });
  }

  // 工作区
  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    return this.request<WorkspaceSummary[]>("/api/me/workspaces");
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

  // 有效目录与运行时上下文
  async getEffectiveCatalog(): Promise<EffectiveCatalogResponse> {
    return this.request<EffectiveCatalogResponse>("/api/me/catalog");
  }

  async getRuntimeContext(workspaceId?: string): Promise<ManagedRuntimeContext> {
    const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    return this.request<ManagedRuntimeContext>(`/api/me/runtime-context${qs}`);
  }

  // 个人供应商（BYOK）
  async listMyProviders(): Promise<ControlProviderSummary[]> {
    return this.request<ControlProviderSummary[]>("/api/me/providers");
  }

  async createMyProvider(input: ControlProviderUpsertInput): Promise<ControlProviderSummary> {
    return this.request<ControlProviderSummary>("/api/me/providers", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  async updateMyProvider(
    providerId: string,
    patch: Partial<ControlProviderUpsertInput>
  ): Promise<ControlProviderSummary> {
    return this.request<ControlProviderSummary>(
      `/api/me/providers/${encodeURIComponent(providerId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch)
      }
    );
  }

  async deleteMyProvider(providerId: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(
      `/api/me/providers/${encodeURIComponent(providerId)}`,
      { method: "DELETE" }
    );
  }

  async checkMyProvider(providerId: string): Promise<ProviderCheckResult> {
    return this.request<ProviderCheckResult>(
      `/api/me/providers/${encodeURIComponent(providerId)}/check`,
      { method: "POST" }
    );
  }

  async fetchMyProviderModels(input: {
    providerId?: string;
    type?: LlmProviderId;
    baseUrl?: string;
    apiKey?: string;
  }): Promise<DiscoveredModel[]> {
    const res = await this.request<{ models: DiscoveredModel[] }>("/api/me/providers/fetch-models", {
      method: "POST",
      body: JSON.stringify(input)
    });
    return res.models;
  }

  async listMyModels(): Promise<ControlModelSummary[]> {
    return this.request<ControlModelSummary[]>("/api/me/models");
  }

  async upsertMyModel(input: ControlModelUpsertInput): Promise<ControlModelSummary> {
    return this.request<ControlModelSummary>("/api/me/models", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  async deleteMyModel(modelId: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(`/api/me/models/${encodeURIComponent(modelId)}`, {
      method: "DELETE"
    });
  }

  async getMyUsage(
    range: "today" | "7d" | "30d" = "30d"
  ): Promise<{ dashboard: UsageDashboardStats; logs: UsageLogRecord[] }> {
    return this.request(`/api/me/usage?range=${range}`);
  }
}
