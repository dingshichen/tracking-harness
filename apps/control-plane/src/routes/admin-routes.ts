import type { FastifyInstance } from "fastify";
import {
  AdminBotEffectKindSchema,
  ControlModelUpsertInputSchema,
  ControlProviderUpsertInputSchema,
  CreateOrgUserInputSchema,
  LlmProviderIdSchema,
  McpSecurityPolicySchema,
  type ModelModality,
  type ModelModalityFilter,
  ModelModalitySchema,
  OrgMcpCatalogUpsertInputSchema,
  OrgWebToolsSettingsPatchSchema,
  PermissionModeSchema,
  QuotaRuleUpsertInputSchema,
  ReasoningEffortSchema,
  UpdateOrgMemberInputSchema,
  WebToolProviderUpsertInputSchema
} from "@tracking-harness/protocol";
import { z } from "zod";
import { assertOrgRole, requireAuth } from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import { hasPaginatedQuery, parsePaginationParams } from "../db/pagination.js";
import { HttpError } from "../errors.js";
import type { BotDirectoryService } from "../chat/bot-directory-service.js";
import type {
  BotAdminRuntimeService,
  BotRuntimeFilter,
  BotTicketStateGroup
} from "../superagent/bot-admin-runtime-service.js";
import type { ControlPlaneLifecycleController } from "../lifecycle-controller.js";
import type { AuditService } from "../services/audit-service.js";
import type { BrowserPoolService } from "../services/browser-pool-manager.js";
import type { CloudSessionSpaceService } from "../services/cloud-session-space-service.js";
import type { ModelCatalogService } from "../services/model-catalog-service.js";
import type { OrgMcpCatalogService } from "../services/org-mcp-catalog-service.js";
import { validateSandboxImage, type OrgUserService } from "../services/org-user-service.js";
import type { ProviderModelService } from "../services/provider-model-service.js";
import type { QuotaUsageService } from "../services/quota-usage-service.js";
import type { RuntimeDataService } from "../services/runtime-data-service.js";
import type { SandboxUpgradeService } from "../services/sandbox-upgrade-service.js";
import type { WebToolsService } from "../services/web-tools-service.js";
import type { WorkspaceService } from "../services/workspace-service.js";

export interface AdminRoutesDeps {
  authService: AuthService;
  orgUserService: OrgUserService;
  workspaceService: WorkspaceService;
  cloudSessionSpaceService: CloudSessionSpaceService;
  botDirectoryService?: BotDirectoryService;
  botAdminRuntimeService?: BotAdminRuntimeService;
  sandboxUpgradeService?: SandboxUpgradeService;
  lifecycle?: ControlPlaneLifecycleController;
  providerModelService: ProviderModelService;
  modelCatalogService: ModelCatalogService;
  orgMcpCatalogService: OrgMcpCatalogService;
  webToolsService: WebToolsService;
  quotaUsageService: QuotaUsageService;
  runtimeDataService: RuntimeDataService;
  auditService: AuditService;
  browserPoolService?: BrowserPoolService;
}

const UpdateOrgSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  defaultPermissionMode: PermissionModeSchema.optional(),
  allowedPermissionModes: z.array(PermissionModeSchema).min(1).optional(),
  confirmBypassPermissions: z.boolean().optional(),
  deniedTools: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
  maxSandboxes: z.number().int().positive().optional(),
  maxRunningSandboxes: z.number().int().positive().optional(),
  maxRunningSessionSpaces: z.number().int().positive().optional(),
  maxRetainedSessionSpaces: z.number().int().positive().optional(),
  sessionSpaceRetentionDays: z.number().int().positive().optional(),
  sessionSpaceIdleTimeoutMinutes: z.number().int().min(5).max(10080).optional(),
  sandboxImage: z.string().trim().min(1).optional(),
  systemInstructionsPrefix: z.string().max(8000).optional(),
  botModelId: z.string().trim().min(1).nullable().optional(),
  botReasoningEffort: ReasoningEffortSchema.nullable().optional(),
  botRouterModelId: z.string().trim().min(1).nullable().optional(),
  botRouterReasoningEffort: ReasoningEffortSchema.nullable().optional(),
  botMaxWorkers: z.number().int().min(1).max(16).optional(),
  autoPermissionClassifierModelId: z.string().trim().min(1).nullable().optional(),
  defaultImageModelId: z.string().trim().min(1).nullable().optional(),
  defaultVideoModelId: z.string().trim().min(1).nullable().optional(),
  maxBrowserSlots: z.number().int().min(0).max(100).optional(),
  browserLeaseIdleTimeoutSec: z.number().int().min(30).max(3600).optional(),
  browserTakeoverTimeoutSec: z.number().int().min(60).max(3600).optional(),
  mcpPolicy: McpSecurityPolicySchema.optional()
});

const FetchModelsBodySchema = z.object({
  providerId: z.string().optional(),
  type: LlmProviderIdSchema.optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().optional()
});

const SessionActionSchema = z.object({
  action: z.enum(["abort", "archive", "delete"])
});

const AdminBotEffectActionSchema = z.object({
  kind: AdminBotEffectKindSchema,
  key: z.string().trim().min(1).max(300)
});

const AdminBotStopReasonSchema = z.object({
  reason: z.string().trim().max(300).optional()
});

export function registerAdminRoutes(app: FastifyInstance, deps: AdminRoutesDeps): void {
  // --- 总览 ---
  app.get("/api/admin/overview", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const q = (req.query ?? {}) as { tz?: string };
    const [overview, botsSummary] = await Promise.all([
      deps.quotaUsageService.getAdminOverview(ctx.activeOrg.id, { timezone: q.tz }),
      deps.botAdminRuntimeService
        ? deps.botAdminRuntimeService.getBotsOverview(ctx.activeOrg.id).catch(() => undefined)
        : Promise.resolve(undefined)
    ]);
    return {
      ...overview,
      ...(botsSummary ? { botsSummary } : {})
    };
  });

  // --- 组织与策略 ---
  app.get("/api/admin/organization", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    return deps.orgUserService.getOrganization(ctx.activeOrg.id);
  });

  app.patch("/api/admin/organization", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const parsed = UpdateOrgSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid organization update.", parsed.error.flatten());
    }
    if (parsed.data.sandboxImage !== undefined) {
      validateSandboxImage(parsed.data.sandboxImage);
    }

    // 共享宿主机安全与资源边界字段：普通组织管理员禁止修改 sandboxImage，且不可调高宿主机容器/会话空间/Bot/浏览器槽位配额
    if (ctx.user.platformRole !== "platform_admin") {
      const touchesPrivilegedFields =
        parsed.data.sandboxImage !== undefined ||
        parsed.data.maxBrowserSlots !== undefined ||
        parsed.data.maxRunningSessionSpaces !== undefined ||
        parsed.data.maxRetainedSessionSpaces !== undefined ||
        parsed.data.maxSandboxes !== undefined ||
        parsed.data.maxRunningSandboxes !== undefined ||
        parsed.data.botMaxWorkers !== undefined;

      if (touchesPrivilegedFields) {
        const currentOrg = await deps.orgUserService.getOrganization(ctx.activeOrg.id);
        const deniedFields: Record<string, { current: unknown; requested: unknown }> = {};

        if (
          parsed.data.sandboxImage !== undefined &&
          parsed.data.sandboxImage.trim() !== currentOrg.sandboxImage
        ) {
          deniedFields.sandboxImage = {
            current: currentOrg.sandboxImage,
            requested: parsed.data.sandboxImage.trim()
          };
        }

        const currentMaxBrowserSlots = currentOrg.maxBrowserSlots ?? 5;
        if (
          parsed.data.maxBrowserSlots !== undefined &&
          parsed.data.maxBrowserSlots > currentMaxBrowserSlots
        ) {
          deniedFields.maxBrowserSlots = {
            current: currentMaxBrowserSlots,
            requested: parsed.data.maxBrowserSlots
          };
        }

        if (
          parsed.data.maxRunningSessionSpaces !== undefined &&
          parsed.data.maxRunningSessionSpaces > currentOrg.maxRunningSessionSpaces
        ) {
          deniedFields.maxRunningSessionSpaces = {
            current: currentOrg.maxRunningSessionSpaces,
            requested: parsed.data.maxRunningSessionSpaces
          };
        }

        if (
          parsed.data.maxRetainedSessionSpaces !== undefined &&
          parsed.data.maxRetainedSessionSpaces > currentOrg.maxRetainedSessionSpaces
        ) {
          deniedFields.maxRetainedSessionSpaces = {
            current: currentOrg.maxRetainedSessionSpaces,
            requested: parsed.data.maxRetainedSessionSpaces
          };
        }

        const currentMaxSandboxes =
          currentOrg.maxSandboxes ?? currentOrg.maxRetainedSessionSpaces;
        if (
          parsed.data.maxSandboxes !== undefined &&
          parsed.data.maxSandboxes > currentMaxSandboxes
        ) {
          deniedFields.maxSandboxes = {
            current: currentMaxSandboxes,
            requested: parsed.data.maxSandboxes
          };
        }

        const currentMaxRunningSandboxes =
          currentOrg.maxRunningSandboxes ?? currentOrg.maxRunningSessionSpaces;
        if (
          parsed.data.maxRunningSandboxes !== undefined &&
          parsed.data.maxRunningSandboxes > currentMaxRunningSandboxes
        ) {
          deniedFields.maxRunningSandboxes = {
            current: currentMaxRunningSandboxes,
            requested: parsed.data.maxRunningSandboxes
          };
        }

        const currentBotMaxWorkers = currentOrg.botMaxWorkers ?? 3;
        if (
          parsed.data.botMaxWorkers !== undefined &&
          parsed.data.botMaxWorkers > currentBotMaxWorkers
        ) {
          deniedFields.botMaxWorkers = {
            current: currentBotMaxWorkers,
            requested: parsed.data.botMaxWorkers
          };
        }

        if (Object.keys(deniedFields).length > 0) {
          await deps.auditService.record({
            orgId: ctx.activeOrg.id,
            actorUserId: ctx.user.id,
            actorEmail: ctx.user.email,
            action: "org.update",
            targetType: "organization",
            targetId: ctx.activeOrg.id,
            result: "denied",
            sourceIp: ctx.sourceIp,
            detail: {
              reason: "platform_admin_required_for_host_resources_or_image",
              deniedFields
            }
          });
          throw new HttpError(
            403,
            "PLATFORM_ADMIN_REQUIRED",
            "仅平台管理员可修改沙箱镜像或调高组织宿主机容器与并发配额。"
          );
        }
      }
    }
    return deps.orgUserService.updateOrganization(ctx.activeOrg.id, parsed.data, {
      userId: ctx.user.id,
      email: ctx.user.email,
      sourceIp: ctx.sourceIp
    });
  });

  // --- 用户与登录会话 ---
  app.get("/api/admin/users", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const q = (req.query ?? {}) as {
      query?: string;
      role?: string;
      status?: string;
      limit?: string;
      offset?: string;
      paginated?: string;
    };
    if (hasPaginatedQuery(q, ["query", "role", "status", "limit", "offset"])) {
      const role =
        q.role === "org_admin" || q.role === "auditor" || q.role === "member" ? q.role : undefined;
      const status = q.status === "active" || q.status === "disabled" ? q.status : undefined;
      const { limit, offset } = parsePaginationParams(q, { limit: 20, maxLimit: 100 });
      return deps.orgUserService.listMembersPaginated(ctx.activeOrg.id, {
        query: q.query,
        role,
        status,
        limit,
        offset
      });
    }
    return deps.orgUserService.listMembers(ctx.activeOrg.id);
  });

  app.post("/api/admin/users", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const parsed = CreateOrgUserInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid user creation payload.", parsed.error.flatten());
    }
    const created = await deps.orgUserService.createUser(ctx.activeOrg.id, parsed.data, {
      userId: ctx.user.id,
      email: ctx.user.email,
      platformRole: ctx.user.platformRole,
      sourceIp: ctx.sourceIp
    });
    return reply.status(201).send(created);
  });

  app.patch("/api/admin/users/:userId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { userId } = req.params as { userId: string };
    const parsed = UpdateOrgMemberInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid member update payload.", parsed.error.flatten());
    }
    return deps.orgUserService.updateMember(ctx.activeOrg.id, userId, parsed.data, {
      userId: ctx.user.id,
      email: ctx.user.email,
      platformRole: ctx.user.platformRole,
      sourceIp: ctx.sourceIp
    });
  });

  app.get("/api/admin/users/:userId/sessions", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const { userId } = req.params as { userId: string };
    const targetPlatformRole = await deps.orgUserService.getMemberPlatformRole(
      ctx.activeOrg.id,
      userId
    );
    if (!targetPlatformRole) {
      throw new HttpError(404, "MEMBER_NOT_FOUND", "该用户不属于当前组织。");
    }
    const isPlatformAdmin = ctx.user.platformRole === "platform_admin";
    const activeOrgId = isPlatformAdmin ? undefined : ctx.activeOrg.id;
    const canRevokeSession = (item: { activeOrgId: string; revokedAt?: string | null }) =>
      Boolean(
        ctx.orgRole === "org_admin" &&
          !item.revokedAt &&
          (isPlatformAdmin ||
            (targetPlatformRole !== "platform_admin" && item.activeOrgId === ctx.activeOrg.id))
      );
    const q = (req.query ?? {}) as {
      query?: string;
      status?: string;
      limit?: string;
      offset?: string;
      paginated?: string;
    };
    if (hasPaginatedQuery(q, ["query", "status", "limit", "offset"])) {
      const status = q.status === "active" || q.status === "revoked" ? q.status : undefined;
      const { limit, offset } = parsePaginationParams(q, { limit: 20, maxLimit: 100 });
      const res = await deps.authService.listUserSessionsPaginated(userId, {
        activeOrgId,
        query: q.query,
        status,
        limit,
        offset
      });
      return {
        ...res,
        items: res.items.map((item) => ({
          ...item,
          canRevoke: canRevokeSession(item)
        }))
      };
    }
    const items = await deps.authService.listUserSessions(userId, { activeOrgId });
    return items.map((item) => ({
      ...item,
      canRevoke: canRevokeSession(item)
    }));
  });

  app.delete("/api/admin/sessions/:sessionId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { sessionId } = req.params as { sessionId: string };
    const target = await deps.authService.getSessionTargetInfo(sessionId);
    if (!target) {
      throw new HttpError(404, "SESSION_NOT_FOUND", "登录会话不存在。");
    }
    if (ctx.user.platformRole !== "platform_admin") {
      const isMember = await deps.orgUserService.hasMember(ctx.activeOrg.id, target.userId);
      if (!isMember) {
        await deps.auditService.record({
          orgId: ctx.activeOrg.id,
          actorUserId: ctx.user.id,
          actorEmail: ctx.user.email,
          action: "auth.session.revoke",
          targetType: "auth_session",
          targetId: sessionId,
          sourceIp: ctx.sourceIp,
          result: "denied",
          detail: { reason: "cross_org_session_forbidden", targetUserId: target.userId }
        });
        throw new HttpError(404, "SESSION_NOT_FOUND", "登录会话不存在。");
      }
      if (target.platformRole === "platform_admin") {
        await deps.auditService.record({
          orgId: ctx.activeOrg.id,
          actorUserId: ctx.user.id,
          actorEmail: ctx.user.email,
          action: "auth.session.revoke",
          targetType: "auth_session",
          targetId: sessionId,
          sourceIp: ctx.sourceIp,
          result: "denied",
          detail: { reason: "platform_admin_session_protected", targetUserId: target.userId }
        });
        throw new HttpError(403, "PLATFORM_ADMIN_PROTECTED", "仅平台管理员可吊销平台管理员的登录会话。");
      }
      if (target.activeOrgId !== ctx.activeOrg.id) {
        await deps.auditService.record({
          orgId: ctx.activeOrg.id,
          actorUserId: ctx.user.id,
          actorEmail: ctx.user.email,
          action: "auth.session.revoke",
          targetType: "auth_session",
          targetId: sessionId,
          sourceIp: ctx.sourceIp,
          result: "denied",
          detail: {
            reason: "session_belongs_to_other_org",
            targetUserId: target.userId,
            targetOrgId: target.activeOrgId
          }
        });
        throw new HttpError(404, "SESSION_NOT_FOUND", "登录会话不存在。");
      }
    }
    const revoked = await deps.authService.revokeSession(sessionId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      sourceIp: ctx.sourceIp
    });
    return { revoked };
  });

  // --- 组织内 Bot 名单、运行态观测、任务管理与管理员处置 ---
  app.get("/api/admin/bots/overview", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    if (!deps.botAdminRuntimeService) {
      return {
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
      };
    }
    return deps.botAdminRuntimeService.getBotsOverview(ctx.activeOrg.id);
  });

  app.get("/api/admin/bots/options", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    if (deps.botAdminRuntimeService) {
      return deps.botAdminRuntimeService.listOrgBotOptions(ctx.activeOrg.id);
    }
    if (!deps.botDirectoryService) {
      return [];
    }
    const res = await deps.botDirectoryService.listOrgBotsPaginated(ctx.activeOrg.id, {
      limit: 100,
      offset: 0
    });
    return res.items.map((b) => ({
      id: b.id,
      name: b.name,
      ownerUserId: b.ownerUserId,
      ownerDisplayName: b.ownerDisplayName,
      ownerEmail: b.ownerEmail,
      status: b.status
    }));
  });

  app.get("/api/admin/bots/tickets", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    if (!deps.botAdminRuntimeService) {
      return { items: [], total: 0 };
    }
    const q = (req.query ?? {}) as {
      botId?: string;
      stateGroup?: string;
      query?: string;
      limit?: string;
      offset?: string;
    };
    const stateGroup: BotTicketStateGroup =
      q.stateGroup === "active" ||
      q.stateGroup === "attention" ||
      q.stateGroup === "error" ||
      q.stateGroup === "ended"
        ? q.stateGroup
        : "all";
    const { limit, offset } = parsePaginationParams(q, { limit: 20, maxLimit: 100 });
    return deps.botAdminRuntimeService.listOrgTickets(ctx.activeOrg.id, {
      botId: q.botId,
      stateGroup,
      query: q.query,
      limit,
      offset
    });
  });

  app.get("/api/admin/bots", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const q = (req.query ?? {}) as {
      query?: string;
      ownerUserId?: string;
      status?: string;
      runtimeFilter?: string;
      limit?: string;
      offset?: string;
    };
    const status = q.status === "active" || q.status === "disabled" ? q.status : undefined;
    const runtimeFilter: BotRuntimeFilter =
      q.runtimeFilter === "working" || q.runtimeFilter === "error" ? q.runtimeFilter : "all";
    const { limit, offset } = parsePaginationParams(q, { limit: 20, maxLimit: 100 });
    if (deps.botAdminRuntimeService) {
      return deps.botAdminRuntimeService.listOrgBotsWithRuntime(ctx.activeOrg.id, {
        query: q.query,
        ownerUserId: q.ownerUserId,
        status,
        runtimeFilter,
        limit,
        offset
      });
    }
    if (!deps.botDirectoryService) {
      return { items: [], total: 0 };
    }
    return deps.botDirectoryService.listOrgBotsPaginated(ctx.activeOrg.id, {
      query: q.query,
      ownerUserId: q.ownerUserId,
      status,
      limit,
      offset
    });
  });

  app.get("/api/admin/bots/:botId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    if (!deps.botDirectoryService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    return deps.botDirectoryService.getOrgBotProfile(ctx.activeOrg.id, botId);
  });

  app.get("/api/admin/bots/:botId/runtime", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    if (!deps.botAdminRuntimeService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 运行态服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    const q = (req.query ?? {}) as { refresh?: string };
    const isRefresh = q.refresh === "1" || q.refresh === "true";
    return deps.botAdminRuntimeService.getBotRuntimeDetail(
      ctx.activeOrg.id,
      botId,
      {
        userId: ctx.user.id,
        email: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      { isRefresh }
    );
  });

  app.get("/api/admin/bots/:botId/deliverables/preview", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    if (!deps.botAdminRuntimeService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 运行态服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    const q = (req.query ?? {}) as { path?: string };
    const filePath = typeof q.path === "string" ? q.path.trim() : "";
    if (!filePath) {
      throw new HttpError(400, "INVALID_INPUT", "缺少产物文件路径参数。");
    }
    return deps.botAdminRuntimeService.previewBotDeliverableFile(ctx.activeOrg.id, botId, filePath, {
      userId: ctx.user.id,
      email: ctx.user.email,
      sourceIp: ctx.sourceIp
    });
  });

  app.get("/api/admin/bots/:botId/deliverables/download", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    if (!deps.botAdminRuntimeService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 运行态服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    const q = (req.query ?? {}) as { path?: string };
    const filePath = typeof q.path === "string" ? q.path.trim() : "";
    if (!filePath) {
      throw new HttpError(400, "INVALID_INPUT", "缺少产物文件路径参数。");
    }
    return deps.botAdminRuntimeService.downloadBotDeliverableFile(
      ctx.activeOrg.id,
      botId,
      filePath,
      {
        userId: ctx.user.id,
        email: ctx.user.email,
        sourceIp: ctx.sourceIp
      }
    );
  });

  app.get("/api/admin/bots/:botId/tickets/:ticketId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    if (!deps.botAdminRuntimeService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 运行态服务不可用。");
    }
    const { botId, ticketId } = req.params as { botId: string; ticketId: string };
    return deps.botAdminRuntimeService.getOrgTicketDetail(ctx.activeOrg.id, botId, ticketId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      sourceIp: ctx.sourceIp
    });
  });

  app.post("/api/admin/bots/:botId/tickets/:ticketId/stop", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.botAdminRuntimeService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 运行态服务不可用。");
    }
    const { botId, ticketId } = req.params as { botId: string; ticketId: string };
    const parsed = AdminBotStopReasonSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_INPUT", "停止原因参数无效。", parsed.error.flatten());
    }
    return deps.botAdminRuntimeService.stopTicket(
      ctx.activeOrg.id,
      botId,
      ticketId,
      { userId: ctx.user.id, email: ctx.user.email, sourceIp: ctx.sourceIp },
      parsed.data.reason
    );
  });

  app.post("/api/admin/bots/:botId/tickets/:ticketId/retry", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.botAdminRuntimeService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 运行态服务不可用。");
    }
    const { botId, ticketId } = req.params as { botId: string; ticketId: string };
    return deps.botAdminRuntimeService.retryTicket(ctx.activeOrg.id, botId, ticketId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      sourceIp: ctx.sourceIp
    });
  });

  app.post("/api/admin/bots/:botId/effects/retry", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.botAdminRuntimeService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 运行态服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    const parsed = AdminBotEffectActionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_INPUT", "副作用队列重试参数无效。", parsed.error.flatten());
    }
    return deps.botAdminRuntimeService.retryEffect(
      ctx.activeOrg.id,
      botId,
      parsed.data.kind,
      parsed.data.key,
      { userId: ctx.user.id, email: ctx.user.email, sourceIp: ctx.sourceIp }
    );
  });

  app.post("/api/admin/bots/:botId/effects/discard", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.botAdminRuntimeService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 运行态服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    const parsed = AdminBotEffectActionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_INPUT", "副作用队列丢弃参数无效。", parsed.error.flatten());
    }
    return deps.botAdminRuntimeService.discardEffect(
      ctx.activeOrg.id,
      botId,
      parsed.data.kind,
      parsed.data.key,
      { userId: ctx.user.id, email: ctx.user.email, sourceIp: ctx.sourceIp }
    );
  });

  app.post("/api/admin/bots/:botId/sandbox/stop", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.botAdminRuntimeService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 运行态服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    return deps.botAdminRuntimeService.stopBotSandbox(ctx.activeOrg.id, botId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      sourceIp: ctx.sourceIp
    });
  });

  app.post("/api/admin/bots/:botId/sandbox/restart", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.botAdminRuntimeService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 运行态服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    return deps.botAdminRuntimeService.restartBotSandbox(ctx.activeOrg.id, botId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      sourceIp: ctx.sourceIp
    });
  });

  app.post("/api/admin/bots/:botId/router/stop", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.botAdminRuntimeService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 运行态服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    const parsed = AdminBotStopReasonSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_INPUT", "中止原因参数无效。", parsed.error.flatten());
    }
    return deps.botAdminRuntimeService.stopBotRouter(
      ctx.activeOrg.id,
      botId,
      { userId: ctx.user.id, email: ctx.user.email, sourceIp: ctx.sourceIp },
      parsed.data.reason
    );
  });

  app.post("/api/admin/bots/:botId/disable", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.botDirectoryService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    return deps.botDirectoryService.setBotStatusAsAdmin(
      ctx.activeOrg.id,
      {
        userId: ctx.user.id,
        email: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      botId,
      "disabled"
    );
  });

  app.post("/api/admin/bots/:botId/enable", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.botDirectoryService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    return deps.botDirectoryService.setBotStatusAsAdmin(
      ctx.activeOrg.id,
      {
        userId: ctx.user.id,
        email: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      botId,
      "active"
    );
  });

  app.delete("/api/admin/bots/:botId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.botDirectoryService) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 服务不可用。");
    }
    const { botId } = req.params as { botId: string };
    return deps.botDirectoryService.deleteBotAsAdmin(
      ctx.activeOrg.id,
      {
        userId: ctx.user.id,
        email: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      botId
    );
  });

  // --- 会话空间与实例治理 ---
  app.get("/api/admin/session-spaces", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const q = (req.query ?? {}) as {
      paginated?: string | boolean;
      query?: string;
      spaceStatus?: string;
      upgradeState?: string;
      limit?: string;
      offset?: string;
    };
    const validSpaceStatuses = new Set(["running", "stopped", "starting", "error"]);
    const spaceStatus =
      q.spaceStatus && validSpaceStatuses.has(q.spaceStatus) ? q.spaceStatus : undefined;
    const validUpgradeStates = new Set(["current", "pending", "upgrading", "failed"]);
    const upgradeState =
      q.upgradeState && validUpgradeStates.has(q.upgradeState) ? q.upgradeState : undefined;
    const query = q.query?.trim() || undefined;
    const isPaginated = hasPaginatedQuery(q, [
      "query",
      "spaceStatus",
      "upgradeState",
      "limit",
      "offset"
    ]);

    if (!isPaginated) {
      const spaces = await deps.cloudSessionSpaceService.listOrgSessionSpaces(ctx.activeOrg.id, {
        query,
        spaceStatus
      });
      return deps.sandboxUpgradeService
        ? deps.sandboxUpgradeService.enrichSpaceSummaries(ctx.activeOrg.id, spaces)
        : spaces;
    }

    const { limit, offset } = parsePaginationParams(
      { limit: q.limit, offset: q.offset },
      { limit: 20, maxLimit: 200 }
    );

    if (upgradeState) {
      const rawSpaces = await deps.cloudSessionSpaceService.listOrgSessionSpaces(ctx.activeOrg.id, {
        query,
        spaceStatus
      });
      const enriched = deps.sandboxUpgradeService
        ? await deps.sandboxUpgradeService.enrichSpaceSummaries(ctx.activeOrg.id, rawSpaces)
        : rawSpaces;
      const matched = enriched.filter((sp) => (sp.upgradeState ?? "current") === upgradeState);
      return {
        items: matched.slice(offset, offset + limit),
        total: matched.length
      };
    }

    const page = await deps.cloudSessionSpaceService.listOrgSessionSpacesPage(ctx.activeOrg.id, {
      query,
      spaceStatus,
      limit,
      offset
    });
    const items = deps.sandboxUpgradeService
      ? await deps.sandboxUpgradeService.enrichSpaceSummaries(ctx.activeOrg.id, page.items)
      : page.items;
    return {
      items,
      total: page.total
    };
  });

  app.get("/api/admin/session-spaces/rollout-status", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const rollout = deps.sandboxUpgradeService
      ? await deps.sandboxUpgradeService.getRolloutSummary(ctx.activeOrg.id)
      : null;
    const controlPlane = deps.lifecycle ? deps.lifecycle.getStatus() : null;
    return { rollout, controlPlane };
  });

  app.post("/api/admin/session-spaces/rollout", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.sandboxUpgradeService) {
      throw new HttpError(501, "SANDBOX_UPGRADE_UNAVAILABLE", "当前模式未启用沙箱平滑滚动升级。");
    }
    const body = (req.body ?? {}) as { scope?: string };
    const globalRollout = body.scope === "all";
    if (globalRollout && ctx.user.platformRole !== "platform_admin") {
      throw new HttpError(403, "PLATFORM_ADMIN_REQUIRED", "仅平台管理员允许触发跨组织全局沙箱滚动升级。");
    }
    return deps.sandboxUpgradeService.triggerRollout({
      orgId: globalRollout ? undefined : ctx.activeOrg.id,
      actor: {
        userId: ctx.user.id,
        email: ctx.user.email,
        sourceIp: ctx.sourceIp
      }
    });
  });

  app.post("/api/admin/session-spaces/:sessionId/upgrade", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.sandboxUpgradeService) {
      throw new HttpError(501, "SANDBOX_UPGRADE_UNAVAILABLE", "当前模式未启用沙箱平滑升级。");
    }
    const { sessionId } = req.params as { sessionId: string };
    await deps.cloudSessionSpaceService.assertSessionAccess(sessionId, {
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id,
      allowAdminInOrg: true,
      isAdmin: true
    });
    return deps.sandboxUpgradeService.upgradeSingleSessionSpace(ctx.activeOrg.id, sessionId, {
      actor: {
        userId: ctx.user.id,
        email: ctx.user.email,
        sourceIp: ctx.sourceIp
      }
    });
  });

  app.post("/api/admin/session-spaces/:sessionId/wake", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { sessionId } = req.params as { sessionId: string };
    await deps.cloudSessionSpaceService.assertSessionAccess(sessionId, {
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id,
      allowAdminInOrg: true,
      isAdmin: true
    });
    const endpoint = await deps.cloudSessionSpaceService.ensureSessionSpaceRunning(sessionId);
    await deps.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "session_space.wake",
      targetType: "session_space",
      targetId: sessionId,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: { sandboxId: endpoint.sandboxId, status: endpoint.status }
    });
    return {
      sandboxId: endpoint.sandboxId,
      sessionId,
      status: endpoint.status
    };
  });

  app.post("/api/admin/session-spaces/:sessionId/stop", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { sessionId } = req.params as { sessionId: string };
    await deps.cloudSessionSpaceService.assertSessionAccess(sessionId, {
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id,
      allowAdminInOrg: true,
      isAdmin: true
    });
    const stopped = await deps.cloudSessionSpaceService.stopSessionSpace(sessionId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      sourceIp: ctx.sourceIp
    });
    return { stopped };
  });

  app.post("/api/admin/session-spaces/:sessionId/restart", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { sessionId } = req.params as { sessionId: string };
    await deps.cloudSessionSpaceService.assertSessionAccess(sessionId, {
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id,
      allowAdminInOrg: true,
      isAdmin: true
    });
    const endpoint = await deps.cloudSessionSpaceService.restartSessionSpace(sessionId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      sourceIp: ctx.sourceIp
    });
    return {
      sandboxId: endpoint.sandboxId,
      sessionId,
      status: endpoint.status
    };
  });

  app.delete("/api/admin/session-spaces/:sessionId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { sessionId } = req.params as { sessionId: string };
    const res = await deps.cloudSessionSpaceService.deleteCloudSession(sessionId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      isAdmin: true,
      sourceIp: ctx.sourceIp
    });
    return { deleted: res.deleted };
  });

  // --- 工作区与沙箱（历史兼容） ---
  app.get("/api/admin/workspaces", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    return deps.workspaceService.listOrgWorkspaces(ctx.activeOrg.id);
  });

  app.post("/api/admin/workspaces/:workspaceId/wake", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { workspaceId } = req.params as { workspaceId: string };
    await deps.workspaceService.assertWorkspaceAccess(workspaceId, {
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id,
      allowAdminInOrg: true,
      isAdmin: true
    });
    const endpoint = await deps.workspaceService.ensureWorkspaceSandboxRunning(workspaceId);
    return {
      sandboxId: endpoint.sandboxId,
      workspaceId: endpoint.workspaceId,
      status: endpoint.status,
      createdAt: endpoint.createdAt
    };
  });

  app.post("/api/admin/workspaces/:workspaceId/stop", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { workspaceId } = req.params as { workspaceId: string };
    await deps.workspaceService.assertWorkspaceAccess(workspaceId, {
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id,
      allowAdminInOrg: true,
      isAdmin: true
    });
    const stopped = await deps.workspaceService.stopWorkspaceSandbox(workspaceId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      sourceIp: ctx.sourceIp
    });
    return { stopped };
  });

  app.post("/api/admin/workspaces/:workspaceId/restart", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { workspaceId } = req.params as { workspaceId: string };
    await deps.workspaceService.assertWorkspaceAccess(workspaceId, {
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id,
      allowAdminInOrg: true,
      isAdmin: true
    });
    const endpoint = await deps.workspaceService.restartWorkspaceSandbox(workspaceId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      sourceIp: ctx.sourceIp
    });
    return {
      sandboxId: endpoint.sandboxId,
      workspaceId: endpoint.workspaceId,
      status: endpoint.status
    };
  });

  app.delete("/api/admin/workspaces/:workspaceId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { workspaceId } = req.params as { workspaceId: string };
    const deleted = await deps.workspaceService.deleteWorkspace(workspaceId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      isAdmin: true,
      sourceIp: ctx.sourceIp
    });
    return { deleted };
  });

  // --- 组织级供应商与模型目录 ---
  app.get("/api/admin/providers", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    return deps.providerModelService.listProviders({ orgId: ctx.activeOrg.id, scope: "org" });
  });

  app.post("/api/admin/providers", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const parsed = ControlProviderUpsertInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid provider payload.", parsed.error.flatten());
    }
    const created = await deps.providerModelService.createProvider(
      {
        orgId: ctx.activeOrg.id,
        scope: "org",
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorPlatformRole: ctx.user.platformRole,
        sourceIp: ctx.sourceIp
      },
      parsed.data
    );
    return reply.status(201).send(created);
  });

  app.patch("/api/admin/providers/:providerId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { providerId } = req.params as { providerId: string };
    const parsed = ControlProviderUpsertInputSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid provider patch.", parsed.error.flatten());
    }
    return deps.providerModelService.updateProvider(
      {
        orgId: ctx.activeOrg.id,
        scope: "org",
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorPlatformRole: ctx.user.platformRole,
        sourceIp: ctx.sourceIp
      },
      providerId,
      parsed.data
    );
  });

  app.delete("/api/admin/providers/:providerId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { providerId } = req.params as { providerId: string };
    const deleted = await deps.providerModelService.deleteProvider(
      {
        orgId: ctx.activeOrg.id,
        scope: "org",
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      providerId
    );
    return { deleted };
  });

  app.post("/api/admin/providers/:providerId/check", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { providerId } = req.params as { providerId: string };
    return deps.providerModelService.checkProviderConnectivity(
      { orgId: ctx.activeOrg.id, scope: "org", actorPlatformRole: ctx.user.platformRole },
      providerId
    );
  });

  app.post("/api/admin/providers/fetch-models", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const parsed = FetchModelsBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid fetch-models payload.", parsed.error.flatten());
    }
    const models = await deps.providerModelService.fetchModelsForProvider(
      { orgId: ctx.activeOrg.id, scope: "org", actorPlatformRole: ctx.user.platformRole },
      parsed.data
    );
    return { models };
  });

  app.post("/api/admin/model-catalog/sync", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    return deps.modelCatalogService.syncCatalog({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      sourceIp: ctx.sourceIp
    });
  });

  app.get("/api/admin/models", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const q = (req.query ?? {}) as Record<string, string | string[] | undefined>;
    const parseModalities = (
      raw: string | string[] | undefined,
      fieldName: string
    ): ModelModality[] | undefined => {
      if (raw === undefined) return undefined;
      const list = (Array.isArray(raw) ? raw : [raw])
        .flatMap((part) => part.split(","))
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);
      if (list.length === 0) return undefined;
      const out: ModelModality[] = [];
      for (const token of list) {
        const parsed = ModelModalitySchema.safeParse(token);
        if (!parsed.success) {
          throw new HttpError(
            400,
            "VALIDATION_ERROR",
            `Invalid ${fieldName} value: "${token}". Allowed values: text, image, audio, video.`
          );
        }
        if (!out.includes(parsed.data)) out.push(parsed.data);
      }
      return out;
    };
    const inputModalities = parseModalities(q.inputModalities, "inputModalities");
    const outputModalities = parseModalities(q.outputModalities, "outputModalities");
    const rawReasoning = Array.isArray(q.supportsReasoning)
      ? q.supportsReasoning[0]
      : (q.supportsReasoning ?? (Array.isArray(q.reasoningOnly) ? q.reasoningOnly[0] : q.reasoningOnly));
    const supportsReasoning =
      rawReasoning === "true" ? true : rawReasoning === "false" ? false : undefined;
    const filter: ModelModalityFilter | undefined =
      inputModalities || outputModalities || supportsReasoning !== undefined
        ? {
            ...(inputModalities ? { inputModalities } : {}),
            ...(outputModalities ? { outputModalities } : {}),
            ...(supportsReasoning !== undefined ? { supportsReasoning } : {})
          }
        : undefined;
    return deps.providerModelService.listModels({
      orgId: ctx.activeOrg.id,
      scope: "org",
      filter
    });
  });

  app.post("/api/admin/models", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const parsed = ControlModelUpsertInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid model payload.", parsed.error.flatten());
    }
    return deps.providerModelService.upsertModel(
      {
        orgId: ctx.activeOrg.id,
        scope: "org",
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      parsed.data
    );
  });

  app.delete("/api/admin/models/:modelId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { modelId } = req.params as { modelId: string };
    const deleted = await deps.providerModelService.deleteModel(
      {
        orgId: ctx.activeOrg.id,
        scope: "org",
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      modelId
    );
    return { deleted };
  });

  // --- 配额与用量看板 ---
  app.get("/api/admin/quotas", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    return deps.quotaUsageService.listQuotas(ctx.activeOrg.id);
  });

  app.post("/api/admin/quotas", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const parsed = QuotaRuleUpsertInputSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstMsg = parsed.error.issues[0]?.message || "配额规则参数无效。";
      throw new HttpError(400, "VALIDATION_ERROR", firstMsg, parsed.error.flatten());
    }
    return deps.quotaUsageService.upsertQuota(ctx.activeOrg.id, parsed.data, {
      userId: ctx.user.id,
      email: ctx.user.email,
      sourceIp: ctx.sourceIp
    });
  });

  app.delete("/api/admin/quotas/:quotaId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { quotaId } = req.params as { quotaId: string };
    const deleted = await deps.quotaUsageService.deleteQuota(ctx.activeOrg.id, quotaId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      sourceIp: ctx.sourceIp
    });
    return { deleted };
  });

  app.get("/api/admin/usage/dashboard", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const q = (req.query ?? {}) as {
      range?: "today" | "7d" | "30d" | "custom";
      from?: string;
      to?: string;
      tz?: string;
      userId?: string;
      workspaceId?: string;
    };
    return deps.quotaUsageService.getUsageDashboard(ctx.activeOrg.id, {
      range: q.range,
      from: q.from,
      to: q.to,
      timezone: q.tz,
      userId: q.userId,
      workspaceId: q.workspaceId
    });
  });

  app.get("/api/admin/usage/logs", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const q = (req.query ?? {}) as {
      userId?: string;
      workspaceId?: string;
      billingSource?: string;
      status?: string;
      query?: string;
      range?: string;
      from?: string;
      to?: string;
      tz?: string;
      limit?: string;
      offset?: string;
    };
    const billingSource =
      q.billingSource === "org" || q.billingSource === "personal_byok" ? q.billingSource : undefined;
    const status =
      q.status === "ok" || q.status === "error" || q.status === "quota_rejected" ? q.status : undefined;
    const range =
      q.range === "today" || q.range === "7d" || q.range === "30d" || q.range === "custom"
        ? q.range
        : undefined;
    return deps.quotaUsageService.listUsageLogs({
      orgId: ctx.activeOrg.id,
      userId: q.userId,
      workspaceId: q.workspaceId,
      billingSource,
      status,
      query: q.query,
      range,
      from: q.from,
      to: q.to,
      timezone: q.tz,
      limit: q.limit !== undefined ? Number(q.limit) : undefined,
      offset: q.offset !== undefined ? Number(q.offset) : undefined
    });
  });

  // --- 会话空间运行数据管理 ---
  app.get("/api/admin/runtime/session-spaces/:sessionId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const { sessionId } = req.params as { sessionId: string };
    return deps.runtimeDataService.getSessionSpaceRuntimeDetail(ctx.activeOrg.id, sessionId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      isAdmin: true,
      sourceIp: ctx.sourceIp
    });
  });

  app.get("/api/admin/runtime/session-spaces/:sessionId/detail", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const { sessionId } = req.params as { sessionId: string };
    return deps.runtimeDataService.inspectCloudSessionDetail(ctx.activeOrg.id, sessionId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      isAdmin: true,
      sourceIp: ctx.sourceIp
    });
  });

  app.post("/api/admin/runtime/session-spaces/:sessionId/action", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { sessionId } = req.params as { sessionId: string };
    const parsed = SessionActionSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid session action.", parsed.error.flatten());
    }
    return deps.runtimeDataService.abortOrDeleteCloudSession(
      ctx.activeOrg.id,
      sessionId,
      parsed.data.action,
      {
        userId: ctx.user.id,
        email: ctx.user.email,
        isAdmin: true,
        sourceIp: ctx.sourceIp
      }
    );
  });

  // --- 运行数据管理（经执行网关内部 RPC 从工作区沙箱拉取） ---
  app.get("/api/admin/runtime/workspaces/:workspaceId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const { workspaceId } = req.params as { workspaceId: string };
    return deps.runtimeDataService.getWorkspaceRuntimeDetail(ctx.activeOrg.id, workspaceId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      isAdmin: true,
      sourceIp: ctx.sourceIp
    });
  });

  app.get("/api/admin/runtime/workspaces/:workspaceId/sessions/:sessionId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const { workspaceId, sessionId } = req.params as { workspaceId: string; sessionId: string };
    return deps.runtimeDataService.inspectSessionDetail(ctx.activeOrg.id, workspaceId, sessionId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      isAdmin: true,
      sourceIp: ctx.sourceIp
    });
  });

  app.post("/api/admin/runtime/workspaces/:workspaceId/sessions/:sessionId/action", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { workspaceId, sessionId } = req.params as { workspaceId: string; sessionId: string };
    const parsed = SessionActionSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid session action.", parsed.error.flatten());
    }
    return deps.runtimeDataService.abortOrDeleteSession(
      ctx.activeOrg.id,
      workspaceId,
      sessionId,
      parsed.data.action,
      {
        userId: ctx.user.id,
        email: ctx.user.email,
        isAdmin: true,
        sourceIp: ctx.sourceIp
      }
    );
  });

  app.post("/api/admin/routines/:routineId/rotate-secret", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { routineId } = req.params as { routineId: string };
    return deps.runtimeDataService.rotateCloudRoutineWebhookSecret(ctx.activeOrg.id, routineId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      isAdmin: true,
      sourceIp: ctx.sourceIp
    });
  });

  app.post("/api/admin/runtime/workspaces/:workspaceId/routines/:routineId/rotate-secret", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { workspaceId, routineId } = req.params as { workspaceId: string; routineId: string };
    return deps.runtimeDataService.rotateRoutineWebhookSecret(
      ctx.activeOrg.id,
      workspaceId,
      routineId,
      {
        userId: ctx.user.id,
        email: ctx.user.email,
        isAdmin: true,
        sourceIp: ctx.sourceIp
      }
    );
  });

  // --- 审计日志（只读检索，不可删除） ---
  app.get("/api/admin/audit-logs", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const q = (req.query ?? {}) as {
      actorUserId?: string;
      action?: string;
      actions?: string;
      actionPrefixes?: string;
      query?: string;
      targetType?: string;
      result?: string;
      from?: string;
      to?: string;
      limit?: string;
      offset?: string;
    };
    const actions = q.actions
      ? q.actions
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined;
    const actionPrefixes = q.actionPrefixes
      ? q.actionPrefixes
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined;
    const result =
      q.result === "success" || q.result === "denied" || q.result === "failed"
        ? q.result
        : undefined;
    const from = q.from?.trim() || undefined;
    const to = q.to?.trim() || undefined;
    if (from && Number.isNaN(Date.parse(from))) {
      throw new HttpError(400, "INVALID_TIME_RANGE", "开始时间格式无效。");
    }
    if (to && Number.isNaN(Date.parse(to))) {
      throw new HttpError(400, "INVALID_TIME_RANGE", "结束时间格式无效。");
    }
    return deps.auditService.list({
      orgId: ctx.activeOrg.id,
      actorUserId: q.actorUserId,
      action: q.action,
      actions,
      actionPrefixes,
      query: q.query,
      targetType: q.targetType,
      result,
      from,
      to,
      limit: q.limit ? Number(q.limit) : undefined,
      offset: q.offset ? Number(q.offset) : undefined
    });
  });

  // --- 组织推荐 MCP 连接器目录 ---
  app.get("/api/admin/mcp-catalog", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    return deps.orgMcpCatalogService.listCatalog(ctx.activeOrg.id);
  });

  app.post("/api/admin/mcp-catalog", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const parsed = OrgMcpCatalogUpsertInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid MCP catalog payload.", parsed.error.flatten());
    }
    const saved = await deps.orgMcpCatalogService.upsertCatalogItem(
      {
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      parsed.data
    );
    return reply.status(parsed.data.id ? 200 : 201).send(saved);
  });

  app.delete("/api/admin/mcp-catalog/:itemId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { itemId } = req.params as { itemId: string };
    const deleted = await deps.orgMcpCatalogService.deleteCatalogItem(
      {
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      itemId
    );
    return { deleted };
  });

  // --- 组织级联网工具治理（配置、多供应商、连通性检测与调用统计） ---
  app.get("/api/admin/web-tools/config", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    return deps.webToolsService.getConfig(ctx.activeOrg.id);
  });

  app.patch("/api/admin/web-tools/config", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const parsed = OrgWebToolsSettingsPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid web tools config patch.", parsed.error.flatten());
    }
    return deps.webToolsService.updateConfig(ctx.activeOrg.id, parsed.data, {
      userId: ctx.user.id,
      email: ctx.user.email,
      sourceIp: ctx.sourceIp
    });
  });

  app.get("/api/admin/web-tools/providers", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    return deps.webToolsService.listProviders(ctx.activeOrg.id);
  });

  app.post("/api/admin/web-tools/providers", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const parsed = WebToolProviderUpsertInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid web tool provider payload.", parsed.error.flatten());
    }
    const created = await deps.webToolsService.createProvider(
      {
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorPlatformRole: ctx.user.platformRole,
        sourceIp: ctx.sourceIp
      },
      parsed.data
    );
    return reply.status(201).send(created);
  });

  app.patch("/api/admin/web-tools/providers/:providerId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { providerId } = req.params as { providerId: string };
    const parsed = WebToolProviderUpsertInputSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid web tool provider patch.", parsed.error.flatten());
    }
    return deps.webToolsService.updateProvider(
      {
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorPlatformRole: ctx.user.platformRole,
        sourceIp: ctx.sourceIp
      },
      providerId,
      parsed.data
    );
  });

  app.delete("/api/admin/web-tools/providers/:providerId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { providerId } = req.params as { providerId: string };
    const deleted = await deps.webToolsService.deleteProvider(
      {
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      providerId
    );
    return { deleted };
  });

  app.post("/api/admin/web-tools/providers/:providerId/check", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    const { providerId } = req.params as { providerId: string };
    return deps.webToolsService.checkProvider(
      {
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorPlatformRole: ctx.user.platformRole,
        sourceIp: ctx.sourceIp
      },
      providerId
    );
  });

  app.get("/api/admin/web-tools/usage", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    const q = (req.query ?? {}) as {
      range?: "today" | "7d" | "30d";
      query?: string;
      toolName?: string;
      status?: string;
      limit?: string;
      offset?: string;
    };
    const range = q.range === "today" || q.range === "7d" || q.range === "30d" ? q.range : "30d";
    const toolName =
      q.toolName === "web_search" || q.toolName === "web_fetch" ? q.toolName : undefined;
    const status =
      q.status === "ok" || q.status === "not_found" || q.status === "denied" || q.status === "error"
        ? q.status
        : undefined;
    return deps.webToolsService.getUsageSummary(ctx.activeOrg.id, {
      range,
      query: q.query,
      toolName,
      status,
      limit: q.limit !== undefined ? Number(q.limit) : 50,
      offset: q.offset !== undefined ? Number(q.offset) : 0
    });
  });

  // --- 独立弹性浏览器池运维与监控 ---
  app.get("/api/admin/browser-pool", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin", "auditor"]);
    if (!deps.browserPoolService) {
      return {
        enabled: false,
        mode: "disabled" as const,
        warmTarget: 0,
        maxSlots: 0,
        orgMaxSlots: ctx.activeOrg.maxBrowserSlots ?? 5,
        totalSlots: 0,
        idleSlots: 0,
        leasedSlots: 0,
        takeoverSlots: 0,
        errorSlots: 0,
        slots: []
      };
    }
    return deps.browserPoolService.getStatusSummary(ctx.activeOrg.id, {
      isPlatformAdmin: ctx.user.platformRole === "platform_admin"
    });
  });

  app.post("/api/admin/browser-pool/slots/:slotId/release", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.browserPoolService) {
      throw new HttpError(503, "BROWSER_POOL_DISABLED", "浏览器池未启用。");
    }
    const { slotId } = req.params as { slotId: string };
    return deps.browserPoolService.forceReleaseSlot(ctx.activeOrg.id, slotId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      sourceIp: ctx.sourceIp,
      isPlatformAdmin: ctx.user.platformRole === "platform_admin"
    });
  });

  app.post("/api/admin/browser-pool/reap", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    assertOrgRole(ctx, ["org_admin"]);
    if (!deps.browserPoolService) {
      return { reaped: 0 };
    }
    const reaped = await deps.browserPoolService.reapExpiredLeases(ctx.activeOrg.id);
    await deps.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "browser.pool.reap",
      targetType: "browser_pool",
      targetId: ctx.activeOrg.id,
      result: "success",
      sourceIp: ctx.sourceIp,
      detail: { reaped }
    });
    return { reaped };
  });
}
