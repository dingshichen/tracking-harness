import type { FastifyInstance } from "fastify";
import {
  type ActiveCloudSessionItem,
  ChangeMyPasswordInputSchema,
  type CloudSessionResolveResponse,
  CreateWorkspaceInputSchema,
  type JsonRpcResponse,
  LlmProviderIdSchema,
  ModelCatalogListQuerySchema,
  type ManagedRuntimeContext,
  type SessionSummary,
  UpdateMyProfileInputSchema,
  UpdateWorkspacePreferencesInputSchema,
  type WorkspaceSummary
} from "@tracking-harness/protocol";
import { requireAuth } from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import { HttpError } from "../errors.js";
import type { AuditService } from "../services/audit-service.js";
import type { ModelCatalogService } from "../services/model-catalog-service.js";
import type { OrgMcpCatalogService } from "../services/org-mcp-catalog-service.js";
import type { ProviderModelService } from "../services/provider-model-service.js";
import type { QuotaUsageService } from "../services/quota-usage-service.js";
import type { WebToolsService } from "../services/web-tools-service.js";
import {
  assertValidCloudSessionId,
  type WorkspaceService
} from "../services/workspace-service.js";

export interface MeRoutesDeps {
  authService: AuthService;
  workspaceService: WorkspaceService;
  providerModelService: ProviderModelService;
  modelCatalogService: ModelCatalogService;
  orgMcpCatalogService: OrgMcpCatalogService;
  webToolsService: WebToolsService;
  quotaUsageService: QuotaUsageService;
  auditService?: AuditService;
  resolvePublicLlmGatewayUrl: (reqHost?: string, proto?: string) => string;
  resolvePublicWebToolsGatewayUrl: (reqHost?: string, proto?: string) => string;
  resolvePublicMcpOAuthGatewayUrl?: (reqHost?: string, proto?: string) => string;
}

const CLOUD_SESSION_UNAVAILABLE_MSG = "会话不存在或当前账号无权访问。";

async function probeWorkspaceCloudSession(
  workspaceService: WorkspaceService,
  workspace: WorkspaceSummary,
  sessionId: string
): Promise<CloudSessionResolveResponse | null> {
  try {
    const endpoint = await workspaceService.ensureWorkspaceSandboxRunning(workspace.id);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    const res = await fetch(`${endpoint.serverUrl}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "resolve_cloud_session",
        method: "session.get",
        params: { sessionId }
      })
    });
    if (!res.ok) return null;
    const parsed = (await res.json()) as {
      result?: {
        session?: {
          id?: string;
          title?: string;
          status?: string;
          isEphemeral?: boolean;
        };
      };
      error?: unknown;
    };
    const session = parsed.result?.session;
    if (!session || session.id !== sessionId || session.isEphemeral) {
      return null;
    }
    return {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      sessionId: session.id,
      title: session.title || "新对话",
      status: session.status || "idle"
    };
  } catch {
    return null;
  }
}

const PERSONAL_PROVIDERS_DISABLED_MSG =
  "Custom providers are disabled on Control Center. Web uses organization-managed models only; configure custom providers locally on Desktop.";

/**
 * 注册工作台登录用户的个人空间路由（工作区、组织有效模型目录、Desktop 本地同步上下文、个人用量）。
 * @author ding.shichen
 */
export function registerMeRoutes(app: FastifyInstance, deps: MeRoutesDeps): void {
  app.get("/api/me/workspaces", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    return deps.workspaceService.listUserWorkspaces(ctx.activeOrg.id, ctx.user.id);
  });

  app.post("/api/me/workspaces", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = CreateWorkspaceInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid workspace payload.", parsed.error.flatten());
    }
    const created = await deps.workspaceService.createWorkspace(
      ctx.activeOrg.id,
      ctx.user.id,
      parsed.data.name,
      { userId: ctx.user.id, email: ctx.user.email, sourceIp: ctx.sourceIp }
    );
    return reply.status(201).send(created);
  });

  app.patch("/api/me/workspaces/:workspaceId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { workspaceId } = req.params as { workspaceId: string };
    const body = (req.body ?? {}) as { name?: string };
    return deps.workspaceService.renameWorkspace(workspaceId, body.name ?? "", {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      sourceIp: ctx.sourceIp
    });
  });

  app.delete("/api/me/workspaces/:workspaceId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { workspaceId } = req.params as { workspaceId: string };
    const deleted = await deps.workspaceService.deleteWorkspace(workspaceId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      sourceIp: ctx.sourceIp
    });
    return { deleted };
  });

  app.post("/api/me/workspaces/:workspaceId/wake", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { workspaceId } = req.params as { workspaceId: string };
    await deps.workspaceService.assertWorkspaceAccess(workspaceId, {
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id
    });
    const endpoint = await deps.workspaceService.ensureWorkspaceSandboxRunning(workspaceId);
    return {
      sandboxId: endpoint.sandboxId,
      workspaceId: endpoint.workspaceId,
      status: endpoint.status,
      createdAt: endpoint.createdAt
    };
  });

  app.post("/api/me/workspaces/:workspaceId/stop", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { workspaceId } = req.params as { workspaceId: string };
    await deps.workspaceService.assertWorkspaceAccess(workspaceId, {
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id
    });
    const stopped = await deps.workspaceService.stopWorkspaceSandbox(workspaceId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      sourceIp: ctx.sourceIp
    });
    return { stopped };
  });

  app.get("/api/me/active-sessions", async (req): Promise<ActiveCloudSessionItem[]> => {
    const ctx = await requireAuth(req, deps.authService);
    const query = (req.query ?? {}) as { workspaceId?: string };
    const requestedWorkspaceId = query.workspaceId?.trim();
    const targetWorkspaces = requestedWorkspaceId
      ? [
          await deps.workspaceService.assertWorkspaceAccess(requestedWorkspaceId, {
            userId: ctx.user.id,
            orgId: ctx.activeOrg.id
          })
        ]
      : await deps.workspaceService.listUserWorkspaces(ctx.activeOrg.id, ctx.user.id);

    const activeStatuses = new Set([
      "running",
      "awaiting_approval",
      "awaiting_clarification",
      "awaiting_takeover"
    ]);
    const collected: ActiveCloudSessionItem[] = [];

    await Promise.all(
      targetWorkspaces.map(async (ws) => {
        if (ws.sandboxStatus !== "running") return;
        try {
          const endpoint = await deps.workspaceService.getRunningSandboxEndpoint(ws.id);
          if (!endpoint) return;
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (endpoint.internalToken) {
            headers["x-harness-internal-token"] = endpoint.internalToken;
          }
          const res = await fetch(`${endpoint.serverUrl}/rpc`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: `active_${ws.id}_${Date.now()}`,
              method: "session.list",
              params: {}
            }),
            signal: AbortSignal.timeout(3000)
          });
          if (!res.ok) return;
          const rpc = (await res.json()) as JsonRpcResponse;
          if (rpc.error || !Array.isArray(rpc.result)) return;
          for (const item of rpc.result as SessionSummary[]) {
            if (!item.isEphemeral && activeStatuses.has(item.status)) {
              collected.push({
                workspaceId: ws.id,
                workspaceName: ws.name,
                session: item
              });
            }
          }
        } catch {
          // 单个沙箱不可达时不阻塞其余工作区活跃会话发现
        }
      })
    );

    collected.sort((a, b) => {
      const ta = Date.parse(b.session.updatedAt || b.session.createdAt || "") || 0;
      const tb = Date.parse(a.session.updatedAt || a.session.createdAt || "") || 0;
      return ta - tb;
    });
    return collected;
  });

  app.patch("/api/me/workspaces/:workspaceId/preferences", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { workspaceId } = req.params as { workspaceId: string };
    const parsed = UpdateWorkspacePreferencesInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "无效的工作区偏好配置参数。", parsed.error.flatten());
    }
    return deps.workspaceService.updateWorkspacePreferences(
      workspaceId,
      parsed.data,
      { userId: ctx.user.id, orgId: ctx.activeOrg.id }
    );
  });

  app.get("/api/me/cloud-sessions/resolve", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const q = (req.query ?? {}) as { sessionId?: string; workspaceId?: string };
    const sessionId = assertValidCloudSessionId(q.sessionId ?? "");
    const requestedWorkspaceId = q.workspaceId?.trim();

    if (requestedWorkspaceId) {
      if (
        requestedWorkspaceId === "." ||
        requestedWorkspaceId === ".." ||
        requestedWorkspaceId.length > 128 ||
        !/^[a-zA-Z0-9._-]+$/.test(requestedWorkspaceId)
      ) {
        throw new HttpError(404, "CLOUD_SESSION_UNAVAILABLE", CLOUD_SESSION_UNAVAILABLE_MSG);
      }
      let targetWs: WorkspaceSummary;
      try {
        targetWs = await deps.workspaceService.assertWorkspaceAccess(requestedWorkspaceId, {
          userId: ctx.user.id,
          orgId: ctx.activeOrg.id
        });
      } catch (err) {
        const statusCode = err instanceof HttpError ? err.statusCode : 404;
        if (statusCode === 403) {
          await deps.auditService?.record({
            orgId: ctx.activeOrg.id,
            actorUserId: ctx.user.id,
            actorEmail: ctx.user.email,
            action: "cloud_session.deeplink.denied",
            targetType: "workspace",
            targetId: requestedWorkspaceId,
            sourceIp: ctx.sourceIp,
            result: "denied",
            detail: { sessionId }
          });
        }
        throw new HttpError(
          statusCode === 403 ? 403 : 404,
          "CLOUD_SESSION_UNAVAILABLE",
          CLOUD_SESSION_UNAVAILABLE_MSG
        );
      }

      const resolved = await probeWorkspaceCloudSession(deps.workspaceService, targetWs, sessionId);
      if (!resolved) {
        throw new HttpError(404, "CLOUD_SESSION_NOT_FOUND", CLOUD_SESSION_UNAVAILABLE_MSG);
      }
      return resolved;
    }

    const userWorkspaces = await deps.workspaceService.listUserWorkspaces(ctx.activeOrg.id, ctx.user.id);
    const prioritized = [...userWorkspaces].sort((a, b) => {
      const aMatch = a.lastActiveSessionId === sessionId ? 2 : a.sandboxStatus === "running" ? 1 : 0;
      const bMatch = b.lastActiveSessionId === sessionId ? 2 : b.sandboxStatus === "running" ? 1 : 0;
      return bMatch - aMatch;
    });
    for (const ws of prioritized) {
      const resolved = await probeWorkspaceCloudSession(deps.workspaceService, ws, sessionId);
      if (resolved) {
        return resolved;
      }
    }

    throw new HttpError(404, "CLOUD_SESSION_NOT_FOUND", CLOUD_SESSION_UNAVAILABLE_MSG);
  });

  app.get("/api/me/catalog", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const webToolsUrl = deps.resolvePublicWebToolsGatewayUrl(
      req.headers.host,
      typeof req.headers["x-forwarded-proto"] === "string"
        ? req.headers["x-forwarded-proto"]
        : "http"
    );
    const [catalog, mcpCatalog, webTools] = await Promise.all([
      deps.providerModelService.getEffectiveCatalog(ctx.activeOrg.id, ctx.user.id),
      deps.orgMcpCatalogService.listCatalog(ctx.activeOrg.id, { enabledOnly: true }),
      deps.webToolsService.getManagedRuntimeConfig(ctx.activeOrg.id, webToolsUrl)
    ]);
    return {
      ...catalog,
      mcpCatalog,
      webTools
    };
  });

  app.get("/api/model-catalog", async (req) => {
    await requireAuth(req, deps.authService);
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const parsed = ModelCatalogListQuerySchema.safeParse({
      query: q.query,
      vendor: q.vendor,
      providerType: q.providerType,
      visionOnly: q.visionOnly === "true" ? true : undefined,
      reasoningOnly: q.reasoningOnly === "true" ? true : undefined,
      limit: q.limit ? Number(q.limit) : undefined
    });
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid model-catalog query.", parsed.error.flatten());
    }
    return deps.modelCatalogService.listCatalog(parsed.data);
  });

  app.get("/api/model-catalog/match", async (req) => {
    await requireAuth(req, deps.authService);
    const q = (req.query ?? {}) as { modelKey?: string; providerType?: string; limit?: string };
    const modelKey = q.modelKey?.trim();
    if (!modelKey) {
      throw new HttpError(400, "VALIDATION_ERROR", "Query parameter modelKey is required.");
    }
    const providerTypeParsed = q.providerType ? LlmProviderIdSchema.safeParse(q.providerType) : undefined;
    if (providerTypeParsed && !providerTypeParsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid providerType.");
    }
    const limit = q.limit ? Math.min(20, Math.max(1, Number(q.limit) || 5)) : 5;
    const matches = await deps.modelCatalogService.matchCatalog(
      modelKey,
      providerTypeParsed?.success ? providerTypeParsed.data : undefined,
      limit
    );
    return { matches };
  });

  /**
   * 供 Desktop 本地守护进程同步中控托管上下文与短时 LLM 网关凭证。
   * Desktop 允许本地直连自定义供应商，同时通过外部可达网关地址代理组织托管模型。
   */
  app.get("/api/me/runtime-context", async (req): Promise<ManagedRuntimeContext> => {
    const ctx = await requireAuth(req, deps.authService);
    const query = (req.query ?? {}) as { workspaceId?: string };
    const workspaceId = query.workspaceId?.trim() || "local-desktop";
    const ttlSec = 900;
    const proto =
      typeof req.headers["x-forwarded-proto"] === "string"
        ? req.headers["x-forwarded-proto"]
        : "http";
    const [catalog, mcpCatalog, webTools] = await Promise.all([
      deps.providerModelService.getEffectiveCatalog(ctx.activeOrg.id, ctx.user.id),
      deps.orgMcpCatalogService.listCatalog(ctx.activeOrg.id, { enabledOnly: true }),
      deps.webToolsService.getManagedRuntimeConfig(
        ctx.activeOrg.id,
        deps.resolvePublicWebToolsGatewayUrl(req.headers.host, proto)
      )
    ]);
    const llmToken = await deps.authService.issueLlmExecutionToken(
      {
        orgId: ctx.activeOrg.id,
        userId: ctx.user.id,
        workspaceId
      },
      ttlSec
    );
    return {
      managed: true,
      allowLocalCustomProviders: true,
      llmGatewayBaseUrl: deps.resolvePublicLlmGatewayUrl(req.headers.host, proto),
      mcpOAuthGatewayBaseUrl:
        deps.resolvePublicMcpOAuthGatewayUrl?.(req.headers.host, proto) ??
        deps.resolvePublicLlmGatewayUrl(req.headers.host, proto).replace(/\/llm$/, "/mcp-oauth"),
      llmToken,
      tokenExpiresAt: new Date(Date.now() + ttlSec * 1000).toISOString(),
      models: catalog.models,
      defaultModelId: catalog.defaultModelId,
      policy: catalog.policy,
      mcpCatalog,
      webTools
    };
  });

  // --- 已下线中控个人 BYOK 接口：Web 禁止自定义供应商，Desktop 本地自定义供应商不经过中控 ---

  const rejectPersonalProviders = async (req: Parameters<typeof requireAuth>[0]) => {
    await requireAuth(req, deps.authService);
    throw new HttpError(403, "PERSONAL_PROVIDERS_DISABLED", PERSONAL_PROVIDERS_DISABLED_MSG);
  };

  app.get("/api/me/providers", rejectPersonalProviders);
  app.post("/api/me/providers", rejectPersonalProviders);
  app.patch("/api/me/providers/:providerId", rejectPersonalProviders);
  app.delete("/api/me/providers/:providerId", rejectPersonalProviders);
  app.post("/api/me/providers/:providerId/check", rejectPersonalProviders);
  app.post("/api/me/providers/fetch-models", rejectPersonalProviders);
  app.get("/api/me/models", rejectPersonalProviders);
  app.post("/api/me/models", rejectPersonalProviders);
  app.delete("/api/me/models/:modelId", rejectPersonalProviders);

  app.get("/api/me/usage", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const query = (req.query ?? {}) as { range?: "today" | "7d" | "30d" | "custom"; from?: string; to?: string };
    const [dashboard, logs] = await Promise.all([
      deps.quotaUsageService.getUsageDashboard(ctx.activeOrg.id, {
        range: query.range ?? "30d",
        from: query.from,
        to: query.to,
        userId: ctx.user.id
      }),
      deps.quotaUsageService.listUsageLogs({
        orgId: ctx.activeOrg.id,
        userId: ctx.user.id,
        limit: 50
      })
    ]);
    return { dashboard, logs: logs.items };
  });

  app.get("/api/me/quotas", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    return deps.quotaUsageService.getUserQuotaStatuses(ctx.activeOrg.id, ctx.user.id);
  });

  app.patch("/api/me/profile", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = UpdateMyProfileInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid profile payload.", parsed.error.flatten());
    }
    return deps.authService.updateMyProfile(ctx, parsed.data);
  });

  app.post("/api/me/password", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = ChangeMyPasswordInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid password change payload.", parsed.error.flatten());
    }
    return deps.authService.changeMyPassword(ctx, parsed.data);
  });
}
