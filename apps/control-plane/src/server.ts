import crypto from "node:crypto";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type {
  ControlPlaneLifecycleStatus,
  ManagedRuntimeContext
} from "@tracking-harness/protocol";
import {
  registerServerTrustProxy,
  requireAuth,
  type TrustProxySetting
} from "./auth/auth-middleware.js";
import { AuthService } from "./auth/auth-service.js";
import { AuthRateLimiter, type AuthRateLimiterOptions } from "./auth/rate-limiter.js";
import {
  createConfiguredControlPlaneDatabase,
  runControlPlaneMigrations,
  type ControlPlaneDatabase
} from "./db/client.js";
import { HttpError } from "./errors.js";
import { ControlPlaneLifecycleController } from "./lifecycle-controller.js";
import { registerLlmProxyRoutes } from "./llm-gateway/llm-proxy.js";
import { registerAdminRoutes } from "./routes/admin-routes.js";
import { registerAuthRoutes } from "./routes/auth-routes.js";
import { registerBrowserPoolRoutes } from "./routes/browser-pool-routes.js";
import { registerDesktopUpdatesRoutes } from "./routes/desktop-updates-routes.js";
import {
  createConnectionRegistry,
  registerGatewayProxyRoutes,
  WS_CLOSE_CODE_SPACE_IDLE_STOPPED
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
import {
  BrowserPoolService,
  DisabledBrowserPoolManager,
  DockerBrowserPoolManager,
  RemoteSlotAgentBrowserPoolManager,
  type IBrowserPoolManager
} from "./services/browser-pool-manager.js";
import {
  CloudConnectionService,
  type GitHubCloudConnectionConfig
} from "./services/cloud-connection-service.js";
import { CloudSessionSpaceService } from "./services/cloud-session-space-service.js";
import { BotAdminRuntimeService } from "./superagent/bot-admin-runtime-service.js";
import { registerSuperagentCallbackRoutes } from "./superagent/callback-routes.js";
import {
  deriveSuperagentCallbackSecret,
  SuperagentOrchestrator
} from "./superagent/orchestrator.js";
import { McpOAuthService } from "./services/mcp-oauth-service.js";
import { ModelCatalogService } from "./services/model-catalog-service.js";
import { OrgMcpCatalogService } from "./services/org-mcp-catalog-service.js";
import { OrgShareService } from "./services/org-share-service.js";
import { OrgUserService } from "./services/org-user-service.js";
import { ProviderModelService } from "./services/provider-model-service.js";
import { QuotaUsageService } from "./services/quota-usage-service.js";
import { RuntimeDataService } from "./services/runtime-data-service.js";
import { SandboxUpgradeService } from "./services/sandbox-upgrade-service.js";
import { SessionSpaceIdleReaper } from "./services/session-space-idle-reaper.js";
import { WebToolsService } from "./services/web-tools-service.js";
import { WorkspaceService } from "./services/workspace-service.js";

export interface ControlPlaneOptions {
  db?: ControlPlaneDatabase;
  postgresUrl?: string;
  pgliteDir?: string;
  sandboxManager?: ISandboxLifecycleManager;
  browserPoolManager?: IBrowserPoolManager;
  browserPoolEnabled?: boolean;
  jwtSecret?: string;
  encryptionKey?: string;
  portalUrl?: string;
  allowedRedirectOrigins?: string[];
  nodeEnv?: string;
  trustProxy?: TrustProxySetting;
  rateLimit?: AuthRateLimiterOptions;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
  bootstrapSessionTtlSec?: number;
  wsTicketTtlSec?: number;
  envLookup?: (key: string) => string | undefined;
  fetchImpl?: typeof fetch;
  autoSyncModelCatalog?: boolean;
  /** 实例唯一标识（蓝绿双槽或集群区分）。 */
  instanceId?: string;
  /** 蓝绿槽位名称（blue / green / single）。 */
  slot?: string;
  /** 内部运维接口鉴权密钥（用于 deploy.sh 调用 /internal/ops/*）。 */
  opsToken?: string;
  /** 分布式租约 TTL 毫秒数。 */
  leaseTtlMs?: number;
  /** 分布式租约心跳毫秒数。 */
  leaseHeartbeatMs?: number;
  /** 是否开启后台沙箱自动巡检升级循环。 */
  autoSandboxUpgradeLoop?: boolean;
  /** 忙碌沙箱空闲后自动升级前的静默观察期毫秒数。 */
  sandboxUpgradeIdleGraceMs?: number;
  /** 沙箱滚动升级最大并发数。 */
  sandboxUpgradeConcurrency?: number;
  /** 是否开启后台云端会话空间闲置自动停机巡检循环（默认非测试环境开启）。 */
  autoSandboxIdleReapLoop?: boolean;
  /** 覆盖全部组织的云端会话空间闲置超时毫秒数（测试或运维强制覆写用）。 */
  sandboxIdleTimeoutMs?: number;
  /** 闲置容器巡检周期毫秒数（默认 60000）。 */
  sandboxIdleScanIntervalMs?: number;
  /** 闲置容器并发停机上限（默认 4）。 */
  sandboxIdleReapConcurrency?: number;
  /** Super-agent 回调签名密钥。 */
  superagentCallbackSecret?: string;
  /** Super-agent Passes 推进循环周期毫秒数。 */
  superagentPassIntervalMs?: number;
  /** Super-agent Effects 轮询间隔毫秒数。 */
  superagentEffectPollIntervalMs?: number;
  /** Bot 沙箱空闲休眠毫秒数。 */
  botIdleSleepMs?: number;
  /** Bot「待你回答」超时提醒阈值毫秒数。 */
  botDecisionReminderAfterMs?: number;
  /** 桌面客户端安装包发布目录（只读，供自动更新端点读取）。 */
  desktopReleaseDir?: string;
  /** 云端 GitHub 一键连接服务端授权配置（可选，默认读取进程环境变量）。 */
  githubConnection?: GitHubCloudConnectionConfig;
  /** 可选例行任务调度器时钟函数（默认 Date.now），用于超长 one-shot 回归门禁注入。 */
  schedulerNow?: () => number;
  /** 可选例行任务一次性定时器单段上限毫秒数（默认 MAX_ONE_SHOT_TIMER_DELAY_MS），用于测试分段续订。 */
  schedulerMaxTimerDelayMs?: number;
}

export interface ControlPlaneInstance {
  app: FastifyInstance;
  db: ControlPlaneDatabase;
  lifecycle: ControlPlaneLifecycleController;
  sandboxManager: ISandboxLifecycleManager;
  browserPoolService: BrowserPoolService;
  sandboxUpgradeService: SandboxUpgradeService;
  sessionSpaceIdleReaper: SessionSpaceIdleReaper;
  scheduler: RoutineScheduler;
  authService: AuthService;
  orgUserService: OrgUserService;
  workspaceService: WorkspaceService;
  cloudSessionSpaceService: CloudSessionSpaceService;
  superagentOrchestrator: SuperagentOrchestrator;
  providerModelService: ProviderModelService;
  modelCatalogService: ModelCatalogService;
  orgMcpCatalogService: OrgMcpCatalogService;
  webToolsService: WebToolsService;
  quotaUsageService: QuotaUsageService;
  auditService: AuditService;
  runtimeDataService: RuntimeDataService;
  orgShareService: OrgShareService;
  mcpOAuthService: McpOAuthService;
  cloudConnectionService: CloudConnectionService;
  listen: (port?: number, host?: string) => Promise<string>;
  drain: (options?: { timeoutMs?: number }) => Promise<{
    drained: boolean;
    status: ControlPlaneLifecycleStatus;
  }>;
  gracefulShutdown: (options?: { drainTimeoutMs?: number }) => Promise<void>;
  close: () => Promise<void>;
}

function timingSafeTokenEquals(provided: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * 构建并启动统一中控 + 多协议模型网关 + 沙箱编排执行网关服务，
 * 支持蓝绿双槽无缝切流、分布式租约交接、优雅排空与云端沙箱零打断滚动升级。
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

  const lifecycle = new ControlPlaneLifecycleController({
    instanceId: options.instanceId,
    slot: options.slot
  });

  const auditService = new AuditService(db);
  const externalSlotAgentUrl = process.env.BROWSER_SLOT_AGENT_URL?.trim();
  const browserPoolManager: IBrowserPoolManager =
    options.browserPoolManager ??
    (process.env.SANDBOX_RUNTIME === "docker"
      ? new DockerBrowserPoolManager({ fetchImpl: options.fetchImpl })
      : externalSlotAgentUrl
        ? new RemoteSlotAgentBrowserPoolManager({
            endpoints: [
              {
                slotId: process.env.BROWSER_SLOT_AGENT_ID?.trim() || "ext_slot_1",
                url: externalSlotAgentUrl,
                token: process.env.BROWSER_SLOT_INTERNAL_TOKEN?.trim() || ""
              }
            ],
            fetchImpl: options.fetchImpl
          })
        : new DisabledBrowserPoolManager());
  const browserPoolService = new BrowserPoolService(db, browserPoolManager, auditService, {
    enabled: options.browserPoolEnabled,
    encryptionKey: options.encryptionKey,
    instanceId: lifecycle.instanceId,
    leaseTtlMs: options.leaseTtlMs,
    leaseHeartbeatMs: options.leaseHeartbeatMs
  });

  const configuredBrowserPoolControlUrl =
    process.env.BROWSER_POOL_CONTROL_URL?.trim() ||
    process.env.CONTROL_PLANE_INTERNAL_URL?.trim() ||
    undefined;

  const sandboxManager =
    options.sandboxManager ??
    (process.env.SANDBOX_RUNTIME === "docker"
      ? new DockerSandboxLifecycleManager({
          browserPoolEnabled: browserPoolService.enabled,
          browserPoolControlUrl: configuredBrowserPoolControlUrl
        })
      : new LocalProcessSandboxLifecycleManager());
  const connections = createConnectionRegistry();
  lifecycle.setConnectionsProvider(connections);

  const authService = new AuthService(db, auditService, {
    jwtSecret: options.jwtSecret,
    accessTokenTtlSec: options.accessTokenTtlSec,
    refreshTokenTtlSec: options.refreshTokenTtlSec,
    bootstrapSessionTtlSec: options.bootstrapSessionTtlSec,
    portalUrl: options.portalUrl,
    allowedRedirectOrigins: options.allowedRedirectOrigins,
    nodeEnv: options.nodeEnv,
    wsTicketTtlSec: options.wsTicketTtlSec
  });
  const rateLimiter = new AuthRateLimiter(options.rateLimit);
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
  const sandboxUpgradeService = new SandboxUpgradeService(db, sandboxManager, auditService, {
    instanceId: lifecycle.instanceId,
    encryptionKey: options.encryptionKey,
    lifecycle,
    concurrency: options.sandboxUpgradeConcurrency,
    idleGraceMs: options.sandboxUpgradeIdleGraceMs,
    leaseTtlMs: options.leaseTtlMs,
    leaseHeartbeatMs: options.leaseHeartbeatMs
  });
  cloudSessionSpaceService.setSpaceUpgradeWaiter((spaceId) =>
    sandboxUpgradeService.waitForSpaceUpgrade(spaceId)
  );

  const notifySessionSpaceIdleStopped = async (sessionId: string): Promise<void> => {
    connections.disconnectSession?.(sessionId, {
      code: WS_CLOSE_CODE_SPACE_IDLE_STOPPED,
      reason: "Space idle stopped"
    });
    await db
      .publishChannel?.(
        "th_cp_events",
        JSON.stringify({ type: "session_space_idle_stopped", sessionId })
      )
      .catch(() => {});
  };

  const sessionSpaceIdleReaper = new SessionSpaceIdleReaper(db, sandboxManager, auditService, {
    instanceId: lifecycle.instanceId,
    encryptionKey: options.encryptionKey,
    lifecycle,
    connections,
    overrideIdleTimeoutMs: options.sandboxIdleTimeoutMs,
    botIdleTimeoutMs: options.botIdleSleepMs,
    scanIntervalMs: options.sandboxIdleScanIntervalMs,
    concurrency: options.sandboxIdleReapConcurrency,
    leaseTtlMs: options.leaseTtlMs,
    leaseHeartbeatMs: options.leaseHeartbeatMs,
    isSpaceUpgrading: (spaceId) => sandboxUpgradeService.isSpaceUpgrading(spaceId),
    purgeExpiredSpaces: (orgId) => cloudSessionSpaceService.purgeExpiredSpaces(orgId),
    onSessionSpaceIdleStopped: notifySessionSpaceIdleStopped,
    onBeforeIdleStopSessionSpace: async (sessionId, endpoint, internalToken) => {
      await cloudSessionSpaceService.captureSessionDetailSnapshotFromEndpoint(
        sessionId,
        endpoint,
        internalToken,
        { preserveLastActiveAt: true }
      );
    }
  });
  cloudSessionSpaceService.setSpaceTransitionWaiter((spaceId) =>
    sessionSpaceIdleReaper.waitForSpaceStop(spaceId)
  );
  cloudSessionSpaceService.setIdleReclaimer((orgId, reclaimOpts) =>
    sessionSpaceIdleReaper.reclaimIdleSpacesForOrg(orgId, reclaimOpts)
  );
  cloudSessionSpaceService.setOnSpaceStopped(notifySessionSpaceIdleStopped);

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
    fetchImpl: options.fetchImpl,
    orgUserService
  });
  const cloudConnectionService = new CloudConnectionService(db, auditService, {
    encryptionKey: options.encryptionKey,
    fetchImpl: options.fetchImpl,
    github: options.githubConnection
  });
  cloudSessionSpaceService.setCloudConnectionProviders({
    getValidationOptions: () => cloudConnectionService.getValidationOptions(),
    getActiveConnections: (orgId, userId) =>
      cloudConnectionService.getActiveCloudMcpServersForUser(orgId, userId)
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

  const llmTokenTtlSec = 900;

  const issueManagedLlmTokenWithExpiry = async (payload: {
    orgId: string;
    userId: string;
    workspaceId: string;
    sessionId?: string;
    authSessionId?: string;
    allowCloudConnections?: boolean;
    cloudConnectionUserId?: string;
    rootIat?: number;
  }): Promise<{ llmToken: string; tokenExpiresAt: string }> => {
    const llmToken = await authService.issueLlmExecutionToken(payload, llmTokenTtlSec);
    return {
      llmToken,
      tokenExpiresAt: new Date(Date.now() + llmTokenTtlSec * 1000).toISOString()
    };
  };

  const buildRuntimeContextHeader = async (
    orgId: string,
    userId: string,
    workspaceId: string,
    ctxOptions?: {
      requiredModelId?: string;
      allowCloudConnections?: boolean;
      cloudConnectionUserId?: string;
    }
  ): Promise<string> => {
    const allowCloudConnections = ctxOptions?.allowCloudConnections !== false;
    const effectiveCloudConnectionUserId = allowCloudConnections
      ? ctxOptions?.cloudConnectionUserId?.trim() || userId
      : undefined;
    const [catalog, webTools, issuedToken, effectiveCloudConnections] = await Promise.all([
      providerModelService.getEffectiveCatalog(orgId, userId),
      webToolsService.getManagedRuntimeConfig(orgId, resolveInternalWebToolsGatewayUrl()),
      issueManagedLlmTokenWithExpiry({
        orgId,
        userId,
        workspaceId,
        allowCloudConnections,
        ...(effectiveCloudConnectionUserId && effectiveCloudConnectionUserId !== userId
          ? { cloudConnectionUserId: effectiveCloudConnectionUserId }
          : {})
      }),
      allowCloudConnections && effectiveCloudConnectionUserId
        ? cloudSessionSpaceService.resolveEffectiveCloudMcpServers(
            orgId,
            effectiveCloudConnectionUserId
          )
        : Promise.resolve([])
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
    const enabledCloudConnections = effectiveCloudConnections.filter((srv) => srv.enabled);
    const allowedEndpoints = cloudConnectionService.getAllowedEndpointsMap();
    const ctx: ManagedRuntimeContext = {
      managed: true,
      allowLocalCustomProviders: false,
      llmGatewayBaseUrl: resolveInternalLlmGatewayUrl(),
      mcpOAuthGatewayBaseUrl: resolveInternalMcpOAuthGatewayUrl(),
      llmToken: issuedToken.llmToken,
      tokenExpiresAt: issuedToken.tokenExpiresAt,
      models,
      defaultModelId,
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
      mcpCatalog: [],
      webTools,
      ...(allowCloudConnections && enabledCloudConnections.length > 0
        ? { cloudConnections: enabledCloudConnections }
        : {}),
      ...(allowedEndpoints ? { cloudOneClickEndpoints: allowedEndpoints } : {})
    };
    return Buffer.from(JSON.stringify(ctx), "utf8").toString("base64url");
  };

  let superagentOrchestratorRef: SuperagentOrchestrator | undefined;

  const scheduler = new RoutineScheduler(sandboxManager, {
    db,
    instanceId: lifecycle.instanceId,
    lifecycle,
    leaseTtlMs: options.leaseTtlMs,
    leaseHeartbeatMs: options.leaseHeartbeatMs,
    ensureSandbox: (workspaceId, userId) =>
      workspaceId.startsWith("rtn_") || workspaceId.startsWith("csp_")
        ? sandboxManager.ensureSandbox(userId || "system", workspaceId)
        : workspaceService.ensureWorkspaceSandboxRunning(workspaceId),
    onRoutineTriggered: (info) => cloudSessionSpaceService.registerRoutineSession(info),
    onBotRoutineDue: async (info) => {
      if (!superagentOrchestratorRef) {
        throw new Error("SuperagentOrchestrator is not initialized.");
      }
      return superagentOrchestratorRef.enqueueRoutineDue({
        ...info,
        oneShot: Boolean(info.oneShot)
      });
    },
    buildRuntimeContextHeader,
    now: options.schedulerNow,
    maxTimerDelayMs: options.schedulerMaxTimerDelayMs
  });

  const superagentCallbackSecret =
    options.superagentCallbackSecret?.trim() ||
    deriveSuperagentCallbackSecret(options.encryptionKey ?? options.jwtSecret);

  const envReminderMs = Number(process.env.CONTROL_PLANE_BOT_DECISION_REMINDER_MS ?? "");
  const attentionReminderAfterMs =
    options.botDecisionReminderAfterMs ??
    (Number.isFinite(envReminderMs) && envReminderMs > 0 ? envReminderMs : undefined);

  const superagentOrchestrator = new SuperagentOrchestrator(
    db,
    sandboxManager,
    cloudSessionSpaceService,
    auditService,
    {
      instanceId: lifecycle.instanceId,
      lifecycle,
      browserPoolService,
      callbackSecret: superagentCallbackSecret,
      resolveControlPlaneCallbackUrl: () =>
        (process.env.CONTROL_PLANE_INTERNAL_URL?.trim() || listeningAddress).replace(/\/+$/, ""),
      waitForSpaceUpgrade: (spaceId) => sandboxUpgradeService.waitForSpaceUpgrade(spaceId),
      buildRuntimeContextHeader,
      issueBotExecutionToken: async (input) => {
        await authService.assertUserAndOrgActive(input.orgId, input.userId);
        if (input.cloudConnectionUserId && input.cloudConnectionUserId !== input.userId) {
          await authService.assertUserAndOrgActive(input.orgId, input.cloudConnectionUserId);
        }
        return issueManagedLlmTokenWithExpiry(input);
      },
      resolveUserCloudConnections: (orgId, userId) =>
        cloudSessionSpaceService.resolveEffectiveCloudMcpServers(orgId, userId),
      resolveOwnerCloudConnectionHints: async (orgId, userId) => {
        const [effective, summaries] = await Promise.all([
          cloudSessionSpaceService.resolveEffectiveCloudMcpServers(orgId, userId),
          cloudConnectionService.listConnections(orgId, userId)
        ]);
        const summaryById = new Map<string, (typeof summaries)[number]>(
          summaries.map((item) => [item.id, item])
        );
        return effective
          .filter((srv) => srv.enabled)
          .map((srv) => {
            const summary = summaryById.get(srv.id);
            return {
              id: srv.id,
              name: srv.name,
              ...(summary?.accountLabel ? { accountLabel: summary.accountLabel } : {})
            };
          });
      },
      resolveBotRoleModels: (orgId) => providerModelService.resolveOrgBotRoleModels(orgId),
      passIntervalMs: options.superagentPassIntervalMs,
      effectPollIntervalMs: options.superagentEffectPollIntervalMs,
      idleSleepMs: options.botIdleSleepMs,
      attentionReminderAfterMs,
      onRoutineCreated: async (orgId, ownerUserId, routine) => {
        scheduler.registerRoutine(ownerUserId, routine, orgId);
      },
      onRoutinesDisabled: (routineIds) => {
        for (const id of routineIds) {
          scheduler.removeRoutine(id);
        }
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
      }
    }
  );
  superagentOrchestratorRef = superagentOrchestrator;
  browserPoolService.setTakeoverExpiredHandler((lease) =>
    superagentOrchestrator.handleExpiredBrowserTakeoverLease(lease)
  );

  // 停用用户或吊销会话时，即时断开 WS / PTY / SSE / VNC 长连接并停止该用户沙箱
  authService.setSessionRevokedHandler(async (userId, sessionId) => {
    connections.disconnectUser(userId, sessionId);
  });
  orgUserService.setUserDisabledHandler(async (userId, context) => {
    const targetOrgId = context.scope === "org" ? context.orgId : undefined;
    if (context.scope !== "org") {
      connections.disconnectUser(userId);
    }
    await browserPoolService.releaseLeasesByUser(context.orgId, userId).catch(() => {});
    await superagentOrchestrator.botDirectory.disableActiveBotsByOwnerAsAdmin(
      context.orgId,
      userId,
      context.actor
    );
    await cloudSessionSpaceService.stopAllUserSpaces(userId, targetOrgId);
    await workspaceService.stopAllUserSandboxes(userId, targetOrgId);
  });
  cloudSessionSpaceService.setSessionDeletedHandler(async ({ orgId, sessionId }) => {
    await browserPoolService
      .releaseLeasesByScope(orgId, "session_space", sessionId, { purgeProfile: true })
      .catch(() => {});
  });

  // 订阅跨实例吊销与闲置停机广播，确保蓝绿双槽并存期间长连接立即在所有槽位生效
  const unsubGlobalEvents =
    db.subscribeChannel?.("th_cp_events", (raw) => {
      try {
        const parsed = JSON.parse(raw) as { type?: string; userId?: string; sessionId?: string };
        if (parsed.type === "session_revoked" && typeof parsed.userId === "string" && parsed.userId) {
          const targetAuthSessionId =
            typeof parsed.sessionId === "string" && parsed.sessionId ? parsed.sessionId : undefined;
          connections.disconnectUser(parsed.userId, targetAuthSessionId);
        } else if (
          parsed.type === "session_space_idle_stopped" &&
          typeof parsed.sessionId === "string" &&
          parsed.sessionId
        ) {
          connections.disconnectSession?.(parsed.sessionId, {
            code: WS_CLOSE_CODE_SPACE_IDLE_STOPPED,
            reason: "Space idle stopped"
          });
        }
      } catch {
        // 忽略无关消息
      }
    }) ?? (() => {});

  await authService.ensureBootstrapFromEnv();
  await modelCatalogService.ensureSeeded();
  await scheduler.bootstrapFromDb();
  await superagentOrchestrator.bootstrapRecovery();

  const shouldAutoSyncCatalog =
    options.autoSyncModelCatalog === true ||
    (options.autoSyncModelCatalog !== false &&
      process.env.MODEL_CATALOG_AUTO_SYNC === "true" &&
      !process.env.VITEST);
  if (shouldAutoSyncCatalog) {
    modelCatalogService.startPeriodicSync();
  }

  const shouldAutoUpgradeLoop =
    options.autoSandboxUpgradeLoop === true ||
    (options.autoSandboxUpgradeLoop !== false &&
      !process.env.VITEST &&
      process.env.SANDBOX_RUNTIME === "docker");
  if (shouldAutoUpgradeLoop) {
    await sandboxUpgradeService.startAutoUpgradeLoop();
  }

  const shouldAutoIdleReapLoop =
    options.autoSandboxIdleReapLoop === true ||
    (options.autoSandboxIdleReapLoop !== false && !process.env.VITEST);
  if (shouldAutoIdleReapLoop) {
    await sessionSpaceIdleReaper.start();
  }

  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });
  registerServerTrustProxy(app, options.trustProxy);
  await app.register(cors, {
    origin: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
  });
  await app.register(websocket);

  // 追踪普通在途 HTTP 请求并在 draining 期间附加 Connection: close 加速反代切流
  const releaseByReq = new WeakMap<FastifyRequest, () => void>();
  app.addHook("onRequest", async (req) => {
    const urlPath = req.url.split("?")[0] ?? "";
    const skipHttpCount =
      urlPath.startsWith("/health") ||
      urlPath.startsWith("/internal/ops/") ||
      urlPath.startsWith("/events/") ||
      urlPath === "/api/me/chat-notifications/stream" ||
      urlPath === "/ws" ||
      urlPath.startsWith("/ws/") ||
      urlPath.startsWith("/vnc/") ||
      (urlPath.startsWith("/internal/browser/leases/") && urlPath.endsWith("/cdp"));
    if (!skipHttpCount) {
      releaseByReq.set(req, lifecycle.trackHttpRequest());
    }
  });
  app.addHook("onSend", async (_req, reply, payload) => {
    if (lifecycle.isDrainingOrStopping()) {
      reply.header("Connection", "close");
    }
    return payload;
  });
  app.addHook("onResponse", async (req) => {
    const release = releaseByReq.get(req);
    if (release) {
      releaseByReq.delete(req);
      release();
    }
  });
  app.addHook("onRequestAbort", async (req) => {
    const release = releaseByReq.get(req);
    if (release) {
      releaseByReq.delete(req);
      release();
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      if (err.statusCode === 429) {
        const retryAfterSec = Number(
          (err.details as { retryAfterSec?: unknown } | undefined)?.retryAfterSec
        );
        if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
          reply.header("Retry-After", String(Math.ceil(retryAfterSec)));
        }
      }
      return reply.status(err.statusCode).send({
        error: err.message,
        code: err.code,
        ...(err.details !== undefined ? { details: err.details } : {})
      });
    }
    const errCode = (err as { code?: string }).code;
    const urlPath = req.url.split("?")[0] ?? "";
    if (errCode === "FST_ERR_CTP_BODY_TOO_LARGE" && urlPath === "/upload") {
      return reply.status(413).send({
        error: "文件体积超过 100 MB 上限。",
        code: "ATTACHMENT_TOO_LARGE"
      });
    }
    if (errCode === "FST_ERR_CTP_BODY_TOO_LARGE" && urlPath === "/rpc") {
      return reply.status(413).send({
        error: "请求体体积超过上限，请确保导入技能目录不超过 50 MB。",
        code: "RPC_BODY_TOO_LARGE"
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

  // 标准健康与就绪探针（同时兼容单机蓝绿脚本与 Kubernetes）
  app.get("/health", async () => ({
    ok: true,
    service: "tracking-harness-control-plane",
    state: lifecycle.getState(),
    instanceId: lifecycle.instanceId,
    slot: lifecycle.slot
  }));

  app.get("/health/live", async () => ({
    ok: true,
    service: "tracking-harness-control-plane",
    instanceId: lifecycle.instanceId,
    slot: lifecycle.slot
  }));

  app.get("/health/ready", async (_req, reply) => {
    if (!lifecycle.isReady()) {
      return reply.status(503).send({
        ok: false,
        service: "tracking-harness-control-plane",
        state: lifecycle.getState(),
        instanceId: lifecycle.instanceId,
        slot: lifecycle.slot
      });
    }
    try {
      await db.query("SELECT 1");
      return {
        ok: true,
        service: "tracking-harness-control-plane",
        state: lifecycle.getState(),
        instanceId: lifecycle.instanceId,
        slot: lifecycle.slot
      };
    } catch {
      return reply.status(503).send({
        ok: false,
        service: "tracking-harness-control-plane",
        state: "db_unavailable",
        instanceId: lifecycle.instanceId,
        slot: lifecycle.slot
      });
    }
  });

  const configuredOpsToken =
    options.opsToken?.trim() || process.env.CONTROL_PLANE_OPS_TOKEN?.trim() || "";

  const assertOpsAuthorized = async (req: FastifyRequest): Promise<void> => {
    const opsHeader = req.headers["x-control-plane-ops-token"];
    if (
      configuredOpsToken &&
      typeof opsHeader === "string" &&
      opsHeader.trim() &&
      timingSafeTokenEquals(opsHeader.trim(), configuredOpsToken)
    ) {
      return;
    }
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.trim()) {
      const ctx = await requireAuth(req, authService);
      if (ctx.user.platformRole !== "platform_admin") {
        await auditService
          .record({
            orgId: ctx.activeOrg.id,
            actorUserId: ctx.user.id,
            actorEmail: ctx.user.email,
            action: "ops.access",
            targetType: "control_plane_ops",
            targetId: req.url.split("?")[0] ?? req.url,
            sourceIp: ctx.sourceIp,
            result: "denied",
            detail: {
              reason: "platform_admin_required",
              method: req.method,
              orgRole: ctx.orgRole,
              platformRole: ctx.user.platformRole
            }
          })
          .catch(() => {});
        throw new HttpError(
          403,
          "PLATFORM_ADMIN_REQUIRED",
          "仅平台管理员或有效运维密钥可访问全局运维接口。"
        );
      }
      return;
    }
    throw new HttpError(401, "OPS_UNAUTHORIZED", "Unauthorized: valid ops token or admin credential required.");
  };

  let drainPromise: Promise<{ drained: boolean; status: ControlPlaneLifecycleStatus }> | null = null;
  const drain = async (
    drainOpts: { timeoutMs?: number } = {}
  ): Promise<{ drained: boolean; status: ControlPlaneLifecycleStatus }> => {
    if (drainPromise) {
      return drainPromise;
    }
    const timeoutMs = Math.max(0, drainOpts.timeoutMs ?? 600_000);
    drainPromise = (async () => {
      lifecycle.markDraining();
      modelCatalogService.stopPeriodicSync();
      const [botDrained] = await Promise.all([
        superagentOrchestrator.drain(timeoutMs),
        scheduler.beginDrain(),
        sandboxUpgradeService.stopAutoUpgradeLoop(),
        sessionSpaceIdleReaper.stop(),
        browserPoolService.stopBackgroundLoop()
      ]);
      const criticalDrained = await lifecycle.waitForCriticalWorkToDrain(timeoutMs);
      return {
        drained: botDrained && criticalDrained,
        status: lifecycle.getStatus()
      };
    })();
    return drainPromise;
  };

  // 受保护的内部运维端点（供 deploy.sh 蓝绿切流、在途观测与沙箱滚动升级使用）
  app.get("/internal/ops/status", async (req) => {
    await assertOpsAuthorized(req);
    const rollout = await sandboxUpgradeService.getRolloutSummary().catch(() => null);
    return {
      ...lifecycle.getStatus(),
      sandboxRollout: rollout,
      idleReaper: sessionSpaceIdleReaper.getStatus()
    };
  });

  app.post("/internal/ops/drain", async (req) => {
    await assertOpsAuthorized(req);
    const body = (req.body ?? {}) as { wait?: boolean; timeoutMs?: number };
    const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : 600_000;
    if (body.wait === true) {
      return drain({ timeoutMs });
    }
    // 立即进入排空并后台等待收尾，避免阻塞调用方 HTTP 请求
    void drain({ timeoutMs }).catch(() => {});
    return {
      drained: lifecycle.getStatus().canStopSafely,
      status: lifecycle.getStatus()
    };
  });

  app.post("/internal/ops/sandbox-rollout", async (req) => {
    await assertOpsAuthorized(req);
    const body = (req.body ?? {}) as { orgId?: string };
    return sandboxUpgradeService.triggerRollout({
      orgId: typeof body.orgId === "string" && body.orgId.trim() ? body.orgId.trim() : undefined
    });
  });

  const resolvePublicBaseUrl = (reqHost?: string, proto = "http"): string =>
    resolvePublicLlmGatewayUrl(reqHost, proto).replace(/\/llm$/, "");

  const desktopReleaseDir =
    options.desktopReleaseDir?.trim() ||
    process.env.DESKTOP_RELEASE_DIR?.trim() ||
    "/var/lib/th-desktop-releases";

  registerDesktopUpdatesRoutes(app, {
    desktopReleaseDir,
    resolvePublicBaseUrl
  });

  registerAuthRoutes(app, {
    authService,
    workspaceService,
    cloudSessionSpaceService,
    auditService,
    rateLimiter
  });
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
    rateLimiter,
    cloudConnectionService,
    resolvePublicLlmGatewayUrl,
    resolvePublicWebToolsGatewayUrl,
    resolvePublicMcpOAuthGatewayUrl
  });
  registerOrgShareMcpOAuthRoutes(app, {
    authService,
    orgShareService,
    mcpOAuthService,
    cloudConnectionService,
    resolvePublicBaseUrl
  });
  const botAdminRuntimeService = new BotAdminRuntimeService(
    db,
    sandboxManager,
    auditService,
    superagentOrchestrator,
    quotaUsageService
  );

  registerAdminRoutes(app, {
    authService,
    orgUserService,
    workspaceService,
    cloudSessionSpaceService,
    botDirectoryService: superagentOrchestrator.botDirectory,
    botAdminRuntimeService,
    sandboxUpgradeService,
    lifecycle,
    providerModelService,
    modelCatalogService,
    orgMcpCatalogService,
    webToolsService,
    quotaUsageService,
    runtimeDataService,
    auditService,
    browserPoolService
  });
  registerBrowserPoolRoutes(app, {
    db,
    authService,
    auditService,
    browserPoolService,
    superagentOrchestrator,
    connections,
    encryptionKey: options.encryptionKey,
    resolveInternalControlPlaneUrl: (req) => {
      const configured =
        process.env.BROWSER_POOL_CONTROL_URL?.trim() ||
        process.env.CONTROL_PLANE_INTERNAL_URL?.trim();
      if (configured) return configured.replace(/\/+$/, "");
      const host = req.headers.host?.trim();
      if (host && host !== "localhost:80") {
        return `http://${host}`;
      }
      return listeningAddress.replace(/\/+$/, "");
    },
    resolvePublicControlPlaneUrl: (req) => {
      const configured = process.env.CONTROL_PLANE_PUBLIC_URL?.trim();
      if (configured) return configured.replace(/\/+$/, "");
      const proto =
        (typeof req.headers["x-forwarded-proto"] === "string"
          ? req.headers["x-forwarded-proto"].split(",")[0]?.trim()
          : undefined) || req.protocol || "http";
      const host =
        (typeof req.headers["x-forwarded-host"] === "string"
          ? req.headers["x-forwarded-host"].split(",")[0]?.trim()
          : undefined) ||
        req.headers.host ||
        "127.0.0.1:17721";
      return `${proto}://${host}`;
    }
  });
  registerLlmProxyRoutes(app, {
    authService,
    providerModelService,
    quotaUsageService,
    auditService,
    lifecycle,
    fetchImpl: options.fetchImpl
  });
  registerWebToolsProxyRoutes(app, {
    authService,
    webToolsService,
    lifecycle
  });
  registerSuperagentCallbackRoutes(app, superagentOrchestrator);

  // 云端沙箱长回合安全续期接口：仅允许持有对应运行中沙箱 internalToken 的容器原作用域换发新短期令牌
  app.post("/internal/sandbox/token/refresh", async (req) => {
    const providedToken =
      typeof req.headers["x-harness-internal-token"] === "string"
        ? req.headers["x-harness-internal-token"].trim()
        : "";
    if (!providedToken) {
      throw new HttpError(401, "MISSING_INTERNAL_TOKEN", "Missing sandbox internal token.");
    }
    const body = (req.body ?? {}) as { currentLlmToken?: unknown };
    const currentLlmToken =
      typeof body.currentLlmToken === "string" ? body.currentLlmToken.trim() : "";
    if (!currentLlmToken) {
      throw new HttpError(400, "MISSING_LLM_TOKEN", "currentLlmToken is required.");
    }
    const claims = await authService.verifyLlmExecutionTokenForRefresh(currentLlmToken);
    if (claims.workspaceId.startsWith("bot_rt_")) {
      throw new HttpError(
        403,
        "BOT_TOKEN_REFRESH_USE_SUPERAGENT_ENDPOINT",
        "Bot sandboxes must refresh execution tokens via /internal/superagent/:botId/token/refresh."
      );
    }
    const sandbox = await sandboxManager.getSandbox(claims.workspaceId);
    if (!sandbox || sandbox.status !== "running" || !sandbox.internalToken) {
      throw new HttpError(403, "SANDBOX_NOT_RUNNING", "Target sandbox is not running.");
    }
    const expectedDigest = crypto.createHash("sha256").update(sandbox.internalToken).digest();
    const providedDigest = crypto.createHash("sha256").update(providedToken).digest();
    if (!crypto.timingSafeEqual(expectedDigest, providedDigest)) {
      throw new HttpError(401, "INVALID_INTERNAL_TOKEN", "Invalid sandbox internal token.");
    }
    void cloudSessionSpaceService.touchSessionActivityBySpaceId(claims.workspaceId);
    return issueManagedLlmTokenWithExpiry(claims);
  });

  registerGatewayProxyRoutes(app, {
    authService,
    workspaceService,
    cloudSessionSpaceService,
    superagentOrchestrator,
    browserPoolService,
    sandboxManager,
    providerModelService,
    orgMcpCatalogService,
    webToolsService,
    runtimeDataService,
    auditService,
    rateLimiter,
    cloudConnectionService,
    mcpOAuthService,
    scheduler,
    connections,
    waitForSpaceUpgrade: (spaceId) => sandboxUpgradeService.waitForSpaceUpgrade(spaceId),
    waitForSpaceTransition: (spaceId) => sessionSpaceIdleReaper.waitForSpaceStop(spaceId),
    resolveLlmGatewayUrl: resolveInternalLlmGatewayUrl,
    resolveWebToolsGatewayUrl: resolveInternalWebToolsGatewayUrl,
    resolveMcpOAuthGatewayUrl: resolveInternalMcpOAuthGatewayUrl
  });

  lifecycle.markReady();
  if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
    browserPoolService.startBackgroundLoop();
  }

  let shutdownPromise: Promise<void> | null = null;

  const gracefulShutdown = async (shutdownOpts: { drainTimeoutMs?: number } = {}): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      await drain({ timeoutMs: shutdownOpts.drainTimeoutMs ?? 600_000 });
      lifecycle.markStopping();
      unsubGlobalEvents();
      superagentOrchestrator.stop();
      await browserPoolService.stop().catch(() => {});
      // 发送 1012 Service Restart，通知前端工作台/终端/noVNC 静默快连新槽位
      connections.closeAllForRestart();
      await app.close();
      await sandboxManager.close();
      if (ownsDb) {
        await db.close();
      }
    })();
    return shutdownPromise;
  };

  return {
    app,
    db,
    lifecycle,
    sandboxManager,
    browserPoolService,
    sandboxUpgradeService,
    sessionSpaceIdleReaper,
    scheduler,
    authService,
    orgUserService,
    workspaceService,
    cloudSessionSpaceService,
    superagentOrchestrator,
    providerModelService,
    modelCatalogService,
    orgMcpCatalogService,
    webToolsService,
    quotaUsageService,
    auditService,
    runtimeDataService,
    orgShareService,
    mcpOAuthService,
    cloudConnectionService,
    listen: async (port = 17721, host = "0.0.0.0") => {
      const addr = await app.listen({ port, host });
      listeningAddress = addr.replace("0.0.0.0", "127.0.0.1");
      return addr;
    },
    drain,
    gracefulShutdown,
    close: async () => {
      if (shutdownPromise) {
        return shutdownPromise;
      }
      shutdownPromise = (async () => {
        lifecycle.markStopping();
        unsubGlobalEvents();
        modelCatalogService.stopPeriodicSync();
        await sandboxUpgradeService.stopAutoUpgradeLoop().catch(() => {});
        await sessionSpaceIdleReaper.stop().catch(() => {});
        await browserPoolService.stop().catch(() => {});
        superagentOrchestrator.stop();
        await scheduler.beginDrain().catch(() => {
          scheduler.stopAll();
        });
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
      })();
      return shutdownPromise;
    }
  };
}
