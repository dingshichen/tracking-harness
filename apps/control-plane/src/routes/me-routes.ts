import type { FastifyInstance } from "fastify";
import {
  ControlModelUpsertInputSchema,
  ControlProviderUpsertInputSchema,
  CreateWorkspaceInputSchema,
  LlmProviderIdSchema,
  type ManagedRuntimeContext
} from "@tracking-harness/protocol";
import { z } from "zod";
import { requireAuth } from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import { HttpError } from "../errors.js";
import type { ProviderModelService } from "../services/provider-model-service.js";
import type { QuotaUsageService } from "../services/quota-usage-service.js";
import type { WorkspaceService } from "../services/workspace-service.js";

export interface MeRoutesDeps {
  authService: AuthService;
  workspaceService: WorkspaceService;
  providerModelService: ProviderModelService;
  quotaUsageService: QuotaUsageService;
  resolveLlmGatewayUrl: (reqHost?: string, proto?: string) => string;
}

const FetchModelsBodySchema = z.object({
  providerId: z.string().optional(),
  type: LlmProviderIdSchema.optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional()
});

/**
 * 注册工作台登录用户的个人空间路由（工作区、有效模型目录、个人 BYOK 供应商、本地模式同步上下文、个人用量）。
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

  app.get("/api/me/catalog", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    return deps.providerModelService.getEffectiveCatalog(ctx.activeOrg.id, ctx.user.id);
  });

  /**
   * 供 Desktop 本地守护进程同步中控托管上下文与短时 LLM 网关凭证。
   */
  app.get("/api/me/runtime-context", async (req): Promise<ManagedRuntimeContext> => {
    const ctx = await requireAuth(req, deps.authService);
    const query = (req.query ?? {}) as { workspaceId?: string };
    const workspaceId = query.workspaceId?.trim() || "local-desktop";
    const catalog = await deps.providerModelService.getEffectiveCatalog(
      ctx.activeOrg.id,
      ctx.user.id
    );
    const llmToken = await deps.authService.issueLlmExecutionToken({
      orgId: ctx.activeOrg.id,
      userId: ctx.user.id,
      workspaceId
    });
    return {
      managed: true,
      llmGatewayBaseUrl: deps.resolveLlmGatewayUrl(
        req.headers.host,
        typeof req.headers["x-forwarded-proto"] === "string"
          ? req.headers["x-forwarded-proto"]
          : "http"
      ),
      llmToken,
      models: catalog.models,
      defaultModelId: catalog.defaultModelId,
      policy: catalog.policy
    };
  });

  // --- 用户自建个人供应商（BYOK，密钥加密托管于中控 PG，经中控 LLM 网关转发） ---

  app.get("/api/me/providers", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    return deps.providerModelService.listProviders({
      orgId: ctx.activeOrg.id,
      scope: "personal",
      ownerUserId: ctx.user.id
    });
  });

  app.post("/api/me/providers", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = ControlProviderUpsertInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid provider payload.", parsed.error.flatten());
    }
    const created = await deps.providerModelService.createProvider(
      {
        orgId: ctx.activeOrg.id,
        scope: "personal",
        ownerUserId: ctx.user.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      parsed.data
    );
    return reply.status(201).send(created);
  });

  app.patch("/api/me/providers/:providerId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { providerId } = req.params as { providerId: string };
    const parsed = ControlProviderUpsertInputSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid provider patch.", parsed.error.flatten());
    }
    return deps.providerModelService.updateProvider(
      {
        orgId: ctx.activeOrg.id,
        scope: "personal",
        ownerUserId: ctx.user.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      providerId,
      parsed.data
    );
  });

  app.delete("/api/me/providers/:providerId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { providerId } = req.params as { providerId: string };
    const deleted = await deps.providerModelService.deleteProvider(
      {
        orgId: ctx.activeOrg.id,
        scope: "personal",
        ownerUserId: ctx.user.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      providerId
    );
    return { deleted };
  });

  app.post("/api/me/providers/:providerId/check", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { providerId } = req.params as { providerId: string };
    return deps.providerModelService.checkProviderConnectivity(
      { orgId: ctx.activeOrg.id, scope: "personal", ownerUserId: ctx.user.id },
      providerId
    );
  });

  app.post("/api/me/providers/fetch-models", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = FetchModelsBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid fetch-models payload.", parsed.error.flatten());
    }
    const models = await deps.providerModelService.fetchModelsForProvider(
      { orgId: ctx.activeOrg.id, scope: "personal", ownerUserId: ctx.user.id },
      parsed.data
    );
    return { models };
  });

  app.get("/api/me/models", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    return deps.providerModelService.listModels({
      orgId: ctx.activeOrg.id,
      scope: "personal",
      ownerUserId: ctx.user.id
    });
  });

  app.post("/api/me/models", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = ControlModelUpsertInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid model payload.", parsed.error.flatten());
    }
    return deps.providerModelService.upsertModel(
      {
        orgId: ctx.activeOrg.id,
        scope: "personal",
        ownerUserId: ctx.user.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      parsed.data
    );
  });

  app.delete("/api/me/models/:modelId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { modelId } = req.params as { modelId: string };
    const deleted = await deps.providerModelService.deleteModel(
      {
        orgId: ctx.activeOrg.id,
        scope: "personal",
        ownerUserId: ctx.user.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        sourceIp: ctx.sourceIp
      },
      modelId
    );
    return { deleted };
  });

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
}
