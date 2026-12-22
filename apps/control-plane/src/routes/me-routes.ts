import type { FastifyInstance } from "fastify";
import {
  type ActiveCloudSessionItem,
  ChangeMyPasswordInputSchema,
  LlmProviderIdSchema,
  ModelCatalogListQuerySchema,
  type ManagedRuntimeContext,
  type ModelModality,
  type ModelModalityFilter,
  ModelModalitySchema,
  UpdateCloudPreferencesInputSchema,
  UpdateMyProfileInputSchema
} from "@tracking-harness/protocol";
import { extractClientIp, extractRequestProto, requireAuth } from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import type { AuthRateLimiter } from "../auth/rate-limiter.js";
import { hasPaginatedQuery, parsePaginationParams } from "../db/pagination.js";
import { HttpError } from "../errors.js";
import type { AuditService } from "../services/audit-service.js";
import type { CloudConnectionService } from "../services/cloud-connection-service.js";
import type { CloudSessionSpaceService } from "../services/cloud-session-space-service.js";
import type { ModelCatalogService } from "../services/model-catalog-service.js";
import type { OrgMcpCatalogService } from "../services/org-mcp-catalog-service.js";
import type { OrgUserService } from "../services/org-user-service.js";
import type { ProviderModelService } from "../services/provider-model-service.js";
import type { QuotaUsageService } from "../services/quota-usage-service.js";
import type { WebToolsService } from "../services/web-tools-service.js";
import type { WorkspaceService } from "../services/workspace-service.js";

export interface MeRoutesDeps {
  authService: AuthService;
  orgUserService?: OrgUserService;
  workspaceService: WorkspaceService;
  cloudSessionSpaceService: CloudSessionSpaceService;
  providerModelService: ProviderModelService;
  modelCatalogService: ModelCatalogService;
  orgMcpCatalogService: OrgMcpCatalogService;
  webToolsService: WebToolsService;
  quotaUsageService: QuotaUsageService;
  auditService?: AuditService;
  rateLimiter?: AuthRateLimiter;
  cloudConnectionService?: CloudConnectionService;
  resolvePublicLlmGatewayUrl: (reqHost?: string, proto?: string) => string;
  resolvePublicWebToolsGatewayUrl: (reqHost?: string, proto?: string) => string;
  resolvePublicMcpOAuthGatewayUrl?: (reqHost?: string, proto?: string) => string;
}

const PERSONAL_PROVIDERS_DISABLED_MSG =
  "Custom providers are disabled on Control Center. Web uses organization-managed models only; configure custom providers locally on Desktop.";

/**
 * 注册工作台登录用户的个人空间路由（跨设备会话偏好、活跃云端会话、组织有效模型目录、Desktop 本地同步上下文、个人用量）。
 * @author ding.shichen
 */
export function registerMeRoutes(app: FastifyInstance, deps: MeRoutesDeps): void {
  app.get("/api/me/cloud-preferences", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    return deps.cloudSessionSpaceService.getCloudPreferences(ctx.activeOrg.id, ctx.user.id);
  });

  app.patch("/api/me/cloud-preferences", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = UpdateCloudPreferencesInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "无效的云端偏好配置参数。", parsed.error.flatten());
    }
    return deps.cloudSessionSpaceService.updateCloudPreferences(
      ctx.activeOrg.id,
      ctx.user.id,
      parsed.data.lastActiveSessionId
    );
  });

  app.get("/api/me/workspaces", async (req) => {
    await requireAuth(req, deps.authService);
    return [];
  });

  app.post("/api/me/workspaces", async (req) => {
    await requireAuth(req, deps.authService);
    throw new HttpError(410, "WORKSPACES_REMOVED", "云端已按会话自动隔离空间，无需创建工作区。");
  });

  app.get("/api/me/active-sessions", async (req): Promise<ActiveCloudSessionItem[]> => {
    const ctx = await requireAuth(req, deps.authService);
    return deps.cloudSessionSpaceService.listActiveCloudSessions(ctx.activeOrg.id, ctx.user.id);
  });

  app.get("/api/me/org-members", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const q = (req.query ?? {}) as {
      query?: string;
      limit?: string;
      offset?: string;
      paginated?: string;
      excludeSelf?: string;
    };
    const excludeSelf = q.excludeSelf === "1" || q.excludeSelf === "true";
    const isPaginated = hasPaginatedQuery(q, ["query", "limit", "offset", "excludeSelf"]);
    if (!deps.orgUserService) {
      const selfOnly = excludeSelf
        ? []
        : [
            {
              userId: ctx.user.id,
              displayName: ctx.user.displayName,
              ...(ctx.user.avatar ? { avatar: ctx.user.avatar } : {})
            }
          ];
      if (isPaginated) {
        const filtered = q.query?.trim()
          ? selfOnly.filter((m) =>
              m.displayName.toLowerCase().includes(q.query!.trim().toLowerCase())
            )
          : selfOnly;
        const { limit, offset } = parsePaginationParams(q, { limit: 30, maxLimit: 100 });
        return {
          items: filtered.slice(offset, offset + limit),
          total: filtered.length
        };
      }
      return selfOnly;
    }
    if (isPaginated) {
      const { limit, offset } = parsePaginationParams(q, { limit: 30, maxLimit: 100 });
      return deps.orgUserService.listDirectoryMembersPaginated(ctx.activeOrg.id, {
        query: q.query,
        excludeUserId: excludeSelf ? ctx.user.id : undefined,
        limit,
        offset
      });
    }
    return deps.orgUserService.listDirectoryMembers(ctx.activeOrg.id);
  });

  app.get("/api/me/cloud-sessions/resolve", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const q = (req.query ?? {}) as { sessionId?: string };
    return deps.cloudSessionSpaceService.resolveCloudSession(
      ctx.activeOrg.id,
      ctx.user.id,
      q.sessionId ?? "",
      { email: ctx.user.email, sourceIp: ctx.sourceIp }
    );
  });

  const parseStrictModalitiesQuery = (
    raw: string | string[] | undefined,
    fieldName: string
  ): ModelModality[] | undefined => {
    if (raw === undefined) return undefined;
    const rawList = Array.isArray(raw) ? raw : [raw];
    const tokens = rawList
      .flatMap((part) => part.split(","))
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0) return undefined;
    const parsed: ModelModality[] = [];
    for (const token of tokens) {
      const check = ModelModalitySchema.safeParse(token);
      if (!check.success) {
        throw new HttpError(
          400,
          "VALIDATION_ERROR",
          `Invalid ${fieldName} value: "${token}". Allowed values: text, image, audio, video.`
        );
      }
      if (!parsed.includes(check.data)) {
        parsed.push(check.data);
      }
    }
    return parsed;
  };

  const parseModelModalityFilterFromQuery = (
    q: Record<string, string | string[] | undefined>
  ): ModelModalityFilter | undefined => {
    const inputModalities = parseStrictModalitiesQuery(q.inputModalities, "inputModalities");
    const outputModalities = parseStrictModalitiesQuery(q.outputModalities, "outputModalities");
    const rawReasoning = Array.isArray(q.supportsReasoning)
      ? q.supportsReasoning[0]
      : (q.supportsReasoning ?? (Array.isArray(q.reasoningOnly) ? q.reasoningOnly[0] : q.reasoningOnly));
    const supportsReasoning =
      rawReasoning === "true" ? true : rawReasoning === "false" ? false : undefined;
    if (!inputModalities && !outputModalities && supportsReasoning === undefined) {
      return undefined;
    }
    return {
      ...(inputModalities ? { inputModalities } : {}),
      ...(outputModalities ? { outputModalities } : {}),
      ...(supportsReasoning !== undefined ? { supportsReasoning } : {})
    };
  };

  app.get("/api/me/catalog", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const q = (req.query ?? {}) as Record<string, string | string[] | undefined>;
    const modalityFilter = parseModelModalityFilterFromQuery(q);
    const webToolsUrl = deps.resolvePublicWebToolsGatewayUrl(
      req.headers.host,
      extractRequestProto(req)
    );
    const [catalog, mcpCatalog, webTools] = await Promise.all([
      deps.providerModelService.getEffectiveCatalog(ctx.activeOrg.id, ctx.user.id, modalityFilter),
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
    const q = (req.query ?? {}) as Record<string, string | string[] | undefined>;
    const single = (v: string | string[] | undefined): string | undefined =>
      Array.isArray(v) ? v[0] : v;
    const inputModalities = parseStrictModalitiesQuery(q.inputModalities, "inputModalities");
    const outputModalities = parseStrictModalitiesQuery(q.outputModalities, "outputModalities");
    const parsed = ModelCatalogListQuerySchema.safeParse({
      query: single(q.query),
      vendor: single(q.vendor),
      providerType: single(q.providerType),
      inputModalities,
      outputModalities,
      visionOnly: single(q.visionOnly) === "true" ? true : undefined,
      reasoningOnly: single(q.reasoningOnly) === "true" ? true : undefined,
      limit: single(q.limit) !== undefined ? Number(single(q.limit)) : undefined,
      offset: single(q.offset) !== undefined ? Number(single(q.offset)) : undefined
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
    const requestedWorkspaceId = typeof query.workspaceId === "string" ? query.workspaceId.trim() : "";
    let workspaceId = "local-desktop";
    if (requestedWorkspaceId && requestedWorkspaceId !== "local-desktop") {
      if (requestedWorkspaceId.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(requestedWorkspaceId)) {
        throw new HttpError(400, "INVALID_WORKSPACE_ID", "Invalid workspaceId.");
      }
      let authorized = false;
      try {
        await deps.cloudSessionSpaceService.assertSessionAccess(requestedWorkspaceId, {
          userId: ctx.user.id,
          orgId: ctx.activeOrg.id,
          allowAdminInOrg: false,
          isAdmin: false
        });
        authorized = true;
      } catch (err) {
        if (err instanceof HttpError && err.code === "SESSION_NOT_FOUND") {
          try {
            await deps.workspaceService.assertWorkspaceAccess(requestedWorkspaceId, {
              userId: ctx.user.id,
              orgId: ctx.activeOrg.id,
              allowAdminInOrg: false,
              isAdmin: false
            });
            authorized = true;
          } catch {
            authorized = false;
          }
        }
      }
      if (!authorized) {
        throw new HttpError(
          403,
          "WORKSPACE_ACCESS_DENIED",
          "Target workspaceId is not accessible for the current user."
        );
      }
      workspaceId = requestedWorkspaceId;
    }
    const ttlSec = 900;
    const proto = extractRequestProto(req);
    const [catalog, mcpCatalog, webTools, cloudConnections] = await Promise.all([
      deps.providerModelService.getEffectiveCatalog(ctx.activeOrg.id, ctx.user.id),
      deps.orgMcpCatalogService.listCatalog(ctx.activeOrg.id, { enabledOnly: true }),
      deps.webToolsService.getManagedRuntimeConfig(
        ctx.activeOrg.id,
        deps.resolvePublicWebToolsGatewayUrl(req.headers.host, proto)
      ),
      deps.cloudConnectionService
        ? deps.cloudSessionSpaceService
            .resolveEffectiveCloudMcpServers(ctx.activeOrg.id, ctx.user.id)
            .then((list) => list.filter((srv) => srv.enabled))
        : Promise.resolve([])
    ]);
    const llmToken = await deps.authService.issueLlmExecutionToken(
      {
        orgId: ctx.activeOrg.id,
        userId: ctx.user.id,
        workspaceId,
        authSessionId: ctx.sessionId,
        allowCloudConnections: true
      },
      ttlSec
    );
    const allowedEndpoints = deps.cloudConnectionService?.getAllowedEndpointsMap();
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
      ...(catalog.autoPermissionClassifierModelId !== undefined
        ? { autoPermissionClassifierModelId: catalog.autoPermissionClassifierModelId }
        : {}),
      ...(catalog.defaultImageModelId !== undefined
        ? { defaultImageModelId: catalog.defaultImageModelId }
        : {}),
      ...(catalog.defaultVideoModelId !== undefined
        ? { defaultVideoModelId: catalog.defaultVideoModelId }
        : {}),
      ...(catalog.systemModels && catalog.systemModels.length > 0
        ? { systemModels: catalog.systemModels }
        : {}),
      policy: catalog.policy,
      mcpCatalog,
      webTools,
      ...(cloudConnections.length > 0 ? { cloudConnections } : {}),
      ...(allowedEndpoints ? { cloudOneClickEndpoints: allowedEndpoints } : {})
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
    const query = (req.query ?? {}) as {
      range?: "today" | "7d" | "30d" | "custom";
      from?: string;
      to?: string;
      tz?: string;
      limit?: string;
      offset?: string;
    };
    const range: "today" | "7d" | "30d" | "custom" =
      query.range === "today" || query.range === "7d" || query.range === "30d" || query.range === "custom"
        ? query.range
        : "30d";
    const { limit, offset } = parsePaginationParams(query, { limit: 50, maxLimit: 200 });
    const [dashboard, logs] = await Promise.all([
      deps.quotaUsageService.getUsageDashboard(ctx.activeOrg.id, {
        range,
        from: query.from,
        to: query.to,
        timezone: query.tz,
        userId: ctx.user.id
      }),
      deps.quotaUsageService.listUsageLogs({
        orgId: ctx.activeOrg.id,
        userId: ctx.user.id,
        range,
        from: query.from,
        to: query.to,
        timezone: query.tz,
        limit,
        offset
      })
    ]);
    return { dashboard, logs: logs.items, logsTotal: logs.total };
  });

  app.get("/api/me/usage/heatmap", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const query = (req.query ?? {}) as { tz?: string };
    return deps.quotaUsageService.getUserUsageHeatmap(ctx.activeOrg.id, ctx.user.id, {
      timezone: query.tz
    });
  });

  app.get("/api/me/usage/logs", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const query = (req.query ?? {}) as { date?: string; tz?: string; limit?: string; offset?: string };
    const { limit, offset } = parsePaginationParams(query, { limit: 100, maxLimit: 200 });
    return deps.quotaUsageService.listUsageLogs({
      orgId: ctx.activeOrg.id,
      userId: ctx.user.id,
      date: query.date,
      timezone: query.tz,
      limit,
      offset
    });
  });

  app.get("/api/me/quotas", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    return deps.quotaUsageService.getUserQuotaStatuses(ctx.activeOrg.id, ctx.user.id);
  });

  app.post("/api/user-avatars", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    const body = (req.body ?? {}) as { contentBase64?: unknown; mimeType?: unknown };
    const uploaded = await deps.authService.uploadUserAvatar(ctx, {
      contentBase64: typeof body.contentBase64 === "string" ? body.contentBase64 : "",
      mimeType: typeof body.mimeType === "string" ? body.mimeType : undefined
    });
    return reply.status(200).send(uploaded);
  });

  app.get("/api/user-avatars/:avatarId", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    const { avatarId } = req.params as { avatarId: string };
    const asset = await deps.authService.getUserAvatarAsset(ctx, avatarId);
    reply.header("Content-Type", asset.mimeType);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
    reply.header("Cache-Control", "private, no-store");
    return reply.status(200).send(asset.buffer);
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
    const sourceIp = ctx.sourceIp ?? extractClientIp(req) ?? "unknown";
    const failKey = `pwd:${ctx.user.id}`;
    if (deps.rateLimiter) {
      try {
        deps.rateLimiter.consumeWindow(
          `pwd:ip:${sourceIp}`,
          deps.rateLimiter.policies.passwordChange,
          "修改密码请求过于频繁，请稍后重试。"
        );
        deps.rateLimiter.consumeWindow(
          `pwd:user:${ctx.user.id}`,
          deps.rateLimiter.policies.passwordChange,
          "修改密码请求过于频繁，请稍后重试。"
        );
        deps.rateLimiter.assertNotLocked(failKey, "密码验证失败次数过多，请稍后重试。");
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 429) {
          await deps.auditService
            ?.record({
              orgId: ctx.activeOrg.id,
              actorUserId: ctx.user.id,
              actorEmail: ctx.user.email,
              action: "user.password.change",
              targetType: "user",
              targetId: ctx.user.id,
              sourceIp,
              result: "denied",
              detail: { reason: "rate_limited", ...(err.details as Record<string, unknown> | undefined) }
            })
            .catch(() => {});
        }
        throw err;
      }
    }
    const parsed = ChangeMyPasswordInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid password change payload.", parsed.error.flatten());
    }
    try {
      const result = await deps.authService.changeMyPassword(ctx, parsed.data);
      deps.rateLimiter?.clearFailure(failKey);
      return result;
    } catch (err) {
      if (err instanceof HttpError && err.code === "INVALID_CURRENT_PASSWORD") {
        deps.rateLimiter?.recordFailure(failKey, deps.rateLimiter.policies.passwordChangeFailure);
      }
      throw err;
    }
  });
}
