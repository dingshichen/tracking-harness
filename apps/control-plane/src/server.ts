import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import type { ManagedRuntimeContext } from "@tracking-harness/protocol";
import { AuthService } from "./auth/auth-service.js";
import {
  createConfiguredControlPlaneDatabase,
  runControlPlaneMigrations,
  type ControlPlaneDatabase
} from "./db/client.js";
import { HttpError } from "./errors.js";
import { registerLlmProxyRoutes } from "./llm-gateway/llm-proxy.js";
import { registerAdminRoutes } from "./routes/admin-routes.js";
import { registerAuthRoutes } from "./routes/auth-routes.js";
import {
  createConnectionRegistry,
  registerGatewayProxyRoutes
} from "./routes/gateway-proxy-routes.js";
import { registerMeRoutes } from "./routes/me-routes.js";
import { registerOrgShareMcpOAuthRoutes } from "./routes/org-share-mcp-oauth-routes.js";
import { registerWebToolsProxyRoutes } from "./routes/web-tools-proxy-routes.js";
import {
  DockerSandboxLifecycleManager,
  LocalProcessSandboxLifecycleManager,
  type ISandboxLifecycleManager
} from "./sandbox-manager.js";
import { RoutineScheduler } from "./scheduler.js";
import { AuditService } from "./services/audit-service.js";
import { CloudBotService } from "./services/cloud-bot-service.js";
import { CloudSessionSpaceService } from "./services/cloud-session-space-service.js";
import { McpOAuthService } from "./services/mcp-oauth-service.js";
import { ModelCatalogService } from "./services/model-catalog-service.js";
import { OrgMcpCatalogService } from "./services/org-mcp-catalog-service.js";
import { OrgShareService } from "./services/org-share-service.js";
import { OrgUserService } from "./services/org-user-service.js";
import { ProviderModelService } from "./services/provider-model-service.js";
import { QuotaUsageService } from "./services/quota-usage-service.js";
import { RuntimeDataService } from "./services/runtime-data-service.js";
import { WebToolsService } from "./services/web-tools-service.js";
import { WorkspaceService } from "./services/workspace-service.js";

export interface ControlPlaneOptions {
  db?: ControlPlaneDatabase;
  postgresUrl?: string;
  pgliteDir?: string;
  sandboxManager?: ISandboxLifecycleManager;
  jwtSecret?: string;
  encryptionKey?: string;
  portalUrl?: string;
  allowedRedirectOrigins?: string[];
  wsTicketTtlSec?: number;
  envLookup?: (key: string) => string | undefined;
  fetchImpl?: typeof fetch;
  autoSyncModelCatalog?: boolean;
}

export interface ControlPlaneInstance {
  app: FastifyInstance;
  db: ControlPlaneDatabase;
  sandboxManager: ISandboxLifecycleManager;
  scheduler: RoutineScheduler;
  authService: AuthService;
  orgUserService: OrgUserService;
  workspaceService: WorkspaceService;
  cloudSessionSpaceService: CloudSessionSpaceService;
  cloudBotService: CloudBotService;
  providerModelService: ProviderModelService;
  modelCatalogService: ModelCatalogService;
  orgMcpCatalogService: OrgMcpCatalogService;
  webToolsService: WebToolsService;
  quotaUsageService: QuotaUsageService;
  auditService: AuditService;
  runtimeDataService: RuntimeDataService;
  orgShareService: OrgShareService;
  mcpOAuthService: McpOAuthService;
  listen: (port?: number, host?: string) => Promise<string>;
  close: () => Promise<void>;
}

/**
 * 构建并启动统一中控 + 多协议模型网关 + 沙箱编排执行网关服务。
 * @author ding.shichen
 */
export async function createControlPlaneServer(
  options: ControlPlaneOptions = {}
): Promise<ControlPlaneInstance> {
  const ownsDb = !options.db;
  const db =
    options.db ??
    (await createConfiguredControlPlaneDatabase({
      postgresUrl: options.postgresUrl,
      pgliteDir: options.pgliteDir
    }));
  if (options.db) {
    await runControlPlaneMigrations(db);
  }

  const sandboxManager =
    options.sandboxManager ??
    (process.env.SANDBOX_RUNTIME === "docker"
      ? new DockerSandboxLifecycleManager()
      : new LocalProcessSandboxLifecycleManager());

  const auditService = new AuditService(db);
  const connections = createConnectionRegistry();

  const authService = new AuthService(db, auditService, {
    jwtSecret: options.jwtSecret,
    portalUrl: options.portalUrl,
    allowedRedirectOrigins: options.allowedRedirectOrigins,
    wsTicketTtlSec: options.wsTicketTtlSec
  });
  const orgUserService = new OrgUserService(db, auditService, authService);
  const workspaceService = new WorkspaceService(
    db,
    sandboxManager,
    auditService,
    options.encryptionKey
  );
  const cloudSessionSpaceService = new CloudSessionSpaceService(
    db,
    sandboxManager,
    auditService,
    options.encryptionKey
  );
  const modelCatalogService = new ModelCatalogService(db, auditService, {
    fetchImpl: options.fetchImpl
  });
  const providerModelService = new ProviderModelService(db, auditService, orgUserService, {
    encryptionKey: options.encryptionKey,
    envLookup: options.envLookup,
    fetchImpl: options.fetchImpl,
    modelCatalogService
  });
  const orgMcpCatalogService = new OrgMcpCatalogService(db, auditService, options.encryptionKey);
  const webToolsService = new WebToolsService(db, auditService, orgUserService, {
    encryptionKey: options.encryptionKey,
    envLookup: options.envLookup,
    fetchImpl: options.fetchImpl
  });
  const quotaUsageService = new QuotaUsageService(db, auditService);
  const runtimeDataService = new RuntimeDataService(
    db,
    workspaceService,
    auditService,
    cloudSessionSpaceService,
    sandboxManager
  );
  const orgShareService = new OrgShareService(db, auditService);
  const mcpOAuthService = new McpOAuthService(db, auditService, {
    encryptionKey: options.encryptionKey,
    fetchImpl: options.fetchImpl
  });

  let listeningAddress = "http://127.0.0.1:17721";
  const resolveInternalLlmGatewayUrl = (reqHost?: string, proto = "http"): string => {
    const internalOverride = process.env.CONTROL_PLANE_INTERNAL_URL?.trim();
    if (internalOverride) {
      return `${internalOverride.replace(/\/+$/, "")}/llm`;
    }
    if (reqHost) {
      const normalizedProto = proto === "https" ? "https" : "http";
      return `${normalizedProto}://${reqHost}/llm`;
    }
    return `${listeningAddress.replace(/\/+$/, "")}/llm`;
  };

  const resolvePublicLlmGatewayUrl = (reqHost?: string, proto = "http"): string => {
    const publicOverride = process.env.CONTROL_PLANE_PUBLIC_URL?.trim();
    if (publicOverride) {
      return `${publicOverride.replace(/\/+$/, "")}/llm`;
    }
    if (reqHost) {
      const normalizedProto = proto === "https" ? "https" : "http";
      return `${normalizedProto}://${reqHost}/llm`;
    }
    return `${listeningAddress.replace(/\/+$/, "")}/llm`;
  };

  const resolveInternalWebToolsGatewayUrl = (reqHost?: string, proto = "http"): string =>
    resolveInternalLlmGatewayUrl(reqHost, proto).replace(/\/llm$/, "/web-tools");

  const resolvePublicWebToolsGatewayUrl = (reqHost?: string, proto = "http"): string =>
    resolvePublicLlmGatewayUrl(reqHost, proto).replace(/\/llm$/, "/web-tools");

  const resolveInternalMcpOAuthGatewayUrl = (reqHost?: string, proto = "http"): string =>
    resolveInternalLlmGatewayUrl(reqHost, proto).replace(/\/llm$/, "/mcp-oauth");

  const resolvePublicMcpOAuthGatewayUrl = (reqHost?: string, proto = "http"): string =>
    resolvePublicLlmGatewayUrl(reqHost, proto).replace(/\/llm$/, "/mcp-oauth");

  const buildRuntimeContextHeader = async (
    orgId: string,
    userId: string,
    workspaceId: string,
    ctxOptions?: { requiredModelId?: string }
  ): Promise<string> => {
    const [catalog, mcpCatalog, webTools, llmToken] = await Promise.all([
      providerModelService.getEffectiveCatalog(orgId, userId),
      orgMcpCatalogService.listCatalog(orgId, { enabledOnly: true }),
      webToolsService.getManagedRuntimeConfig(orgId, resolveInternalWebToolsGatewayUrl()),
      authService.issueLlmExecutionToken({ orgId, userId, workspaceId })
    ]);
    let models = catalog.models;
    let defaultModelId = catalog.defaultModelId;
    if (ctxOptions?.requiredModelId) {
      if (!models.some((m) => m.id === ctxOptions.requiredModelId)) {
        const requiredModel = await providerModelService.getEffectiveModelById(
          orgId,
          ctxOptions.requiredModelId
        );
        if (requiredModel) {
          models = [...models, requiredModel];
        }
      }
      defaultModelId = ctxOptions.requiredModelId;
    }
    const ctx: ManagedRuntimeContext = {
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: resolveInternalLlmGatewayUrl(),
      mcpOAuthGatewayBaseUrl: resolveInternalMcpOAuthGatewayUrl(),
      llmToken,
      models,
      defaultModelId,
      policy: catalog.policy,
      mcpCatalog,
      webTools
    };
    return Buffer.from(JSON.stringify(ctx), "utf8").toString("base64url");
  };

  let cloudBotServiceRef: CloudBotService | undefined;

  const scheduler = new RoutineScheduler(sandboxManager, {
    db,
    ensureSandbox: (workspaceId, userId) =>
      workspaceId.startsWith("rtn_") || workspaceId.startsWith("csp_")
        ? sandboxManager.ensureSandbox(userId || "system", workspaceId)
        : workspaceService.ensureWorkspaceSandboxRunning(workspaceId),
    onRoutineTriggered: (info) => cloudSessionSpaceService.registerRoutineSession(info),
    onBotRoutineDue: async (info) => {
      if (!cloudBotServiceRef) {
        throw new Error("CloudBotService is not initialized.");
      }
      return cloudBotServiceRef.enqueueRoutineDue(info);
    },
    buildRuntimeContextHeader
  });

  const cloudBotService = new CloudBotService(
    db,
    sandboxManager,
    cloudSessionSpaceService,
    auditService,
    {
      buildRuntimeContextHeader,
      resolveBotModelId: (orgId) => providerModelService.resolveOrgBotModelId(orgId),
      onRoutineCreated: async (orgId, ownerUserId, routine) => {
        scheduler.registerRoutine(ownerUserId, routine, orgId);
      },
      onRoutinesDeleted: (routineIds) => {
        for (const id of routineIds) {
          scheduler.removeRoutine(id);
        }
      },
      onSessionsDeleted: (sessionIds) => {
        for (const id of sessionIds) {
          connections.disconnectSession?.(id);
        }
      },
      onBotAccessRevoked: (sessionIds) => {
        for (const sid of sessionIds) {
          connections.disconnectSession?.(sid);
        }
      }
    }
  );
  cloudBotServiceRef = cloudBotService;

  // 停用用户或吊销会话时，即时断开 WS / PTY / SSE / VNC 长连接并停止该用户沙箱
  authService.setSessionRevokedHandler(async (userId) => {
    connections.disconnectUser(userId);
  });
  orgUserService.setUserDisabledHandler(async (userId) => {
    connections.disconnectUser(userId);
    await cloudSessionSpaceService.stopAllUserSpaces(userId);
    await workspaceService.stopAllUserSandboxes(userId);
  });

  await authService.ensureBootstrapFromEnv();
  await modelCatalogService.ensureSeeded();
  await scheduler.bootstrapFromDb();
  await cloudBotService.bootstrapRecovery();

  const shouldAutoSyncCatalog =
    options.autoSyncModelCatalog === true ||
    (options.autoSyncModelCatalog !== false &&
      process.env.MODEL_CATALOG_AUTO_SYNC === "true" &&
      !process.env.VITEST);
  if (shouldAutoSyncCatalog) {
    modelCatalogService.startPeriodicSync();
  }

  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });
  await app.register(cors, {
    origin: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
  });
  await app.register(websocket);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({
        error: err.message,
        code: err.code,
        ...(err.details !== undefined ? { details: err.details } : {})
      });
    }
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message = err instanceof Error ? err.message : String(err);
    return reply.status(statusCode).send({
      error: message,
      code: statusCode >= 500 ? "INTERNAL_ERROR" : "BAD_REQUEST"
    });
  });

  app.get("/health", async () => ({
    ok: true,
    service: "tracking-harness-control-plane"
  }));

  registerAuthRoutes(app, { authService, workspaceService, cloudSessionSpaceService });
  registerMeRoutes(app, {
    authService,
    orgUserService,
    workspaceService,
    cloudSessionSpaceService,
    providerModelService,
    modelCatalogService,
    orgMcpCatalogService,
    webToolsService,
    quotaUsageService,
    auditService,
    resolvePublicLlmGatewayUrl,
    resolvePublicWebToolsGatewayUrl,
    resolvePublicMcpOAuthGatewayUrl
  });
  registerOrgShareMcpOAuthRoutes(app, {
    authService,
    orgShareService,
    mcpOAuthService
  });
  registerAdminRoutes(app, {
    authService,
    orgUserService,
    workspaceService,
    cloudSessionSpaceService,
    providerModelService,
    modelCatalogService,
    orgMcpCatalogService,
    webToolsService,
    quotaUsageService,
    runtimeDataService,
    auditService
  });
  registerLlmProxyRoutes(app, {
    authService,
    providerModelService,
    quotaUsageService,
    auditService,
    fetchImpl: options.fetchImpl
  });
  registerWebToolsProxyRoutes(app, {
    authService,
    webToolsService
  });
  registerGatewayProxyRoutes(app, {
    authService,
    workspaceService,
    cloudSessionSpaceService,
    cloudBotService,
    sandboxManager,
    providerModelService,
    orgMcpCatalogService,
    webToolsService,
    runtimeDataService,
    auditService,
    scheduler,
    connections,
    resolveLlmGatewayUrl: resolveInternalLlmGatewayUrl,
    resolveWebToolsGatewayUrl: resolveInternalWebToolsGatewayUrl,
    resolveMcpOAuthGatewayUrl: resolveInternalMcpOAuthGatewayUrl
  });

  return {
    app,
    db,
    sandboxManager,
    scheduler,
    authService,
    orgUserService,
    workspaceService,
    cloudSessionSpaceService,
    cloudBotService,
    providerModelService,
    modelCatalogService,
    orgMcpCatalogService,
    webToolsService,
    quotaUsageService,
    auditService,
    runtimeDataService,
    orgShareService,
    mcpOAuthService,
    listen: async (port = 17721, host = "0.0.0.0") => {
      const addr = await app.listen({ port, host });
      listeningAddress = addr.replace("0.0.0.0", "127.0.0.1");
      return addr;
    },
    close: async () => {
      modelCatalogService.stopPeriodicSync();
      cloudBotService.stop();
      scheduler.stopAll();
      connections.closeAll();
      app.server.closeIdleConnections?.();
      const forceCloseTimer = setTimeout(() => {
        app.server.closeAllConnections?.();
      }, 300);
      forceCloseTimer.unref?.();
      try {
        await app.close();
      } finally {
        clearTimeout(forceCloseTimer);
      }
      await sandboxManager.close();
      if (ownsDb) {
        await db.close();
      }
    }
  };
}
