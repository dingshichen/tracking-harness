import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { buildContextSnapshot, HarnessMcpManager } from "@tracking-harness/harness-core";
import {
  CLOUD_CUSTOM_MCP_DISABLED_REASON,
  filterCloudAllowedMcpServers,
  formatSessionExport,
  getPermissionModeLabel,
  hasDisallowedCloudMcpServers,
  isCloudOneClickMcpServer,
  MAX_RPC_BODY_LIMIT_BYTES,
  normalizeAllowedPermissionModes,
  normalizePermissionMode,
  redactMcpServerConfig,
  resolveConversationSortTimestamp,
  resolveRoutineTimezone,
  RoutineDefinitionSchema,
  RpcMethodSchemas,
  TerminalIdSchema,
  type AttachmentRef,
  type HarnessEventEnvelope,
  type HarnessSettings,
  type HarnessSettingsPatch,
  type ManagedRuntimeContext,
  type McpServerConfig,
  type ModelConfig,
  type PermissionMode,
  type ProviderConfig,
  type ReasoningEffort,
  type RoutineDefinition,
  type SessionDetail,
  type SessionExportFormat,
  type SessionGroupReference,
  type SessionSearchParams,
  type SessionSummary
} from "@tracking-harness/protocol";
import WebSocket from "ws";
import {
  extractBearerToken,
  extractClientIp,
  extractRequestProto,
  requireAuth
} from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import type { AuthRateLimiter } from "../auth/rate-limiter.js";
import { isBotDisabled } from "../chat/types.js";
import { verifySha256Hex } from "../db/crypto.js";
import { HttpError } from "../errors.js";
import type { ISandboxLifecycleManager, SandboxEndpointInfo } from "../sandbox-manager.js";
import type { RoutineScheduler } from "../scheduler.js";
import type { AuditService } from "../services/audit-service.js";
import type { BrowserPoolService } from "../services/browser-pool-manager.js";
import type { CloudConnectionService } from "../services/cloud-connection-service.js";
import {
  buildDormantCloudEnvironment,
  type CloudSessionSpaceService
} from "../services/cloud-session-space-service.js";
import type { McpOAuthService } from "../services/mcp-oauth-service.js";
import type { OrgMcpCatalogService } from "../services/org-mcp-catalog-service.js";
import type { ProviderModelService } from "../services/provider-model-service.js";
import type { RuntimeDataService } from "../services/runtime-data-service.js";
import type { WebToolsService } from "../services/web-tools-service.js";
import type { WorkspaceService } from "../services/workspace-service.js";
import type { SuperagentOrchestrator } from "../superagent/orchestrator.js";

const MAX_UPLOAD_ATTACHMENT_BYTES = 100 * 1024 * 1024;
/** 单文件 100 MB 经 Base64 编码后约 133.3 MB，加上 JSON 包装后控制在 140 MB 请求体上限内。 */
const MAX_UPLOAD_BODY_LIMIT_BYTES = 140 * 1024 * 1024;

/** 专用 WebSocket 关闭码：云端会话空间已因闲置或管理员操作停止，前端应静默待机、切勿自动重连唤醒容器。 */
export const WS_CLOSE_CODE_SPACE_IDLE_STOPPED = 4408;

export type ConnectionKind = "ws" | "sse" | "terminal" | "vnc";

export interface SessionDisconnectOptions {
  code?: number;
  reason?: string;
}

export interface TrackConnectionOptions {
  kind?: ConnectionKind;
  /** 关联的登录会话 ID（cc_auth_sessions.id），用于按会话精准踢线而不误断操作者自身连接。 */
  authSessionId?: string;
  /** 服务端平滑重启/切换槽位时优先调用（例如向 WS 发送 1012 Service Restart 通知客户端静默快连）。 */
  onRestart?: () => void;
}

export interface ActiveConnectionRegistry {
  track(userId: string, cleanup: () => void, options?: TrackConnectionOptions): () => void;
  trackSession?(
    sessionId: string,
    cleanup: (options?: SessionDisconnectOptions) => void,
    options?: { kind?: ConnectionKind }
  ): () => void;
  disconnectUser(userId: string, authSessionId?: string): void;
  disconnectSession?(sessionId: string, options?: SessionDisconnectOptions): void;
  hasActiveSessionConnection?(sessionId: string, kinds?: ConnectionKind[]): boolean;
  getCounts(): { ws: number; sse: number; terminal: number; vnc: number };
  closeAllForRestart(): void;
  closeAll(): void;
}

interface TrackedConnectionEntry {
  cleanup: () => void;
  onRestart?: () => void;
  kind?: ConnectionKind;
  authSessionId?: string;
}

interface TrackedSessionEntry {
  cleanup: (options?: SessionDisconnectOptions) => void;
  kind?: ConnectionKind;
}

export function createConnectionRegistry(): ActiveConnectionRegistry {
  const byUser = new Map<string, Set<TrackedConnectionEntry>>();
  const bySession = new Map<string, Set<TrackedSessionEntry>>();
  const allEntries = new Set<TrackedConnectionEntry>();
  return {
    track(userId, cleanup, options) {
      let set = byUser.get(userId);
      if (!set) {
        set = new Set();
        byUser.set(userId, set);
      }
      const entry: TrackedConnectionEntry = {
        cleanup,
        onRestart: options?.onRestart,
        kind: options?.kind,
        authSessionId: options?.authSessionId
      };
      set.add(entry);
      allEntries.add(entry);
      return () => {
        set?.delete(entry);
        allEntries.delete(entry);
        if (set && set.size === 0) {
          byUser.delete(userId);
        }
      };
    },
    trackSession(sessionId, cleanup, options) {
      let set = bySession.get(sessionId);
      if (!set) {
        set = new Set();
        bySession.set(sessionId, set);
      }
      const entry: TrackedSessionEntry = { cleanup, kind: options?.kind };
      set.add(entry);
      return () => {
        set?.delete(entry);
        if (set && set.size === 0) {
          bySession.delete(sessionId);
        }
      };
    },
    disconnectUser(userId, authSessionId) {
      const set = byUser.get(userId);
      if (!set) return;
      for (const entry of Array.from(set)) {
        if (authSessionId && entry.authSessionId && entry.authSessionId !== authSessionId) {
          continue;
        }
        set.delete(entry);
        allEntries.delete(entry);
        try {
          entry.cleanup();
        } catch {
          // ignore
        }
      }
      if (set.size === 0) {
        byUser.delete(userId);
      }
    },
    disconnectSession(sessionId, options) {
      const set = bySession.get(sessionId);
      if (!set) return;
      for (const entry of Array.from(set)) {
        try {
          entry.cleanup(options);
        } catch {
          // ignore
        }
      }
      bySession.delete(sessionId);
    },
    hasActiveSessionConnection(sessionId, kinds) {
      const set = bySession.get(sessionId);
      if (!set || set.size === 0) return false;
      if (!kinds || kinds.length === 0) return true;
      for (const entry of set) {
        if (entry.kind && kinds.includes(entry.kind)) {
          return true;
        }
      }
      return false;
    },
    getCounts() {
      let ws = 0;
      let sse = 0;
      let terminal = 0;
      let vnc = 0;
      for (const entry of allEntries) {
        if (entry.kind === "ws") ws += 1;
        else if (entry.kind === "sse") sse += 1;
        else if (entry.kind === "terminal") terminal += 1;
        else if (entry.kind === "vnc") vnc += 1;
      }
      return { ws, sse, terminal, vnc };
    },
    closeAllForRestart() {
      for (const entry of Array.from(allEntries)) {
        allEntries.delete(entry);
        try {
          if (entry.onRestart) {
            entry.onRestart();
          } else {
            entry.cleanup();
          }
        } catch {
          // ignore
        }
      }
      byUser.clear();
      bySession.clear();
    },
    closeAll() {
      for (const entry of Array.from(allEntries)) {
        allEntries.delete(entry);
        try {
          entry.cleanup();
        } catch {
          // ignore
        }
      }
      byUser.clear();
      bySession.clear();
    }
  };
}

export interface GatewayProxyDeps {
  authService: AuthService;
  workspaceService: WorkspaceService;
  cloudSessionSpaceService: CloudSessionSpaceService;
  superagentOrchestrator?: SuperagentOrchestrator;
  browserPoolService?: BrowserPoolService;
  sandboxManager: ISandboxLifecycleManager;
  providerModelService: ProviderModelService;
  orgMcpCatalogService: OrgMcpCatalogService;
  webToolsService: WebToolsService;
  runtimeDataService: RuntimeDataService;
  auditService: AuditService;
  rateLimiter?: AuthRateLimiter;
  cloudConnectionService?: CloudConnectionService;
  mcpOAuthService?: McpOAuthService;
  scheduler: RoutineScheduler;
  connections: ActiveConnectionRegistry;
  waitForSpaceUpgrade?: (spaceId: string) => Promise<void>;
  waitForSpaceTransition?: (spaceId: string) => Promise<void>;
  resolveLlmGatewayUrl: (reqHost?: string, proto?: string) => string;
  resolveWebToolsGatewayUrl: (reqHost?: string, proto?: string) => string;
  resolveMcpOAuthGatewayUrl?: (reqHost?: string, proto?: string) => string;
}

const KNOWN_SANDBOX_VNC_BASES = [
  "ws://127.0.0.1:6080",
  "ws://localhost:6080",
  "ws://0.0.0.0:6080",
  "ws://[::1]:6080",
  "wss://127.0.0.1:6080",
  "wss://localhost:6080"
] as const;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeVncOriginBase(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

/**
 * 将沙箱内网或容器侧 VNC WebSocket 地址统一重写为受中控一次性 ticket 保护的外部代理端点，
 * 并清理可能附带的 /websockify 子路径或旧查询参数，避免泄露内网地址或可复用票据。
 * @author ding.shichen
 */
export function rewriteVncUrls(
  payload: string,
  req: Pick<FastifyRequest, "headers">,
  workspaceId: string,
  internalVncWsUrl?: string
): string {
  const host = req.headers.host ?? "127.0.0.1:17721";
  const rawForwardedProto = req.headers["x-forwarded-proto"];
  const firstProto =
    (Array.isArray(rawForwardedProto) ? rawForwardedProto[0] : rawForwardedProto)
      ?.split(",")[0]
      ?.trim()
      .toLowerCase() ?? "";
  const proto = firstProto === "https" ? "wss" : "ws";
  const proxiedVnc = `${proto}://${host}/vnc/${encodeURIComponent(workspaceId)}`;

  const internalBases = new Set<string>(KNOWN_SANDBOX_VNC_BASES);
  if (internalVncWsUrl) {
    const trimmed = internalVncWsUrl.trim().replace(/\/+$/, "");
    if (trimmed) internalBases.add(trimmed);
    const originBase = normalizeVncOriginBase(trimmed);
    if (originBase) internalBases.add(originBase);
  }

  let rewritten = payload;
  for (const base of internalBases) {
    const pattern = new RegExp(`${escapeRegExp(base)}(?:/[^\\s"'\\\\]*)?`, "gi");
    rewritten = rewritten.replace(pattern, proxiedVnc);
  }

  // 兜底重写 JSON 载荷中任意 vncUrl / vncEndpoint 的 ws(s):// 值（含带旧 ticket 或容器 IP 的地址）
  rewritten = rewritten.replace(
    /("(?:vncUrl|vncEndpoint)"\s*:\s*")wss?:\/\/[^"]+(")/gi,
    `$1${proxiedVnc}$2`
  );
  return rewritten;
}

function sendJsonRpcResult(reply: FastifyReply, id: unknown, result: unknown) {
  return reply.status(200).type("application/json").send({
    jsonrpc: "2.0",
    id: id ?? null,
    result
  });
}

function sendJsonRpcError(
  reply: FastifyReply,
  id: unknown,
  code: number,
  message: string,
  statusCode = 200,
  data?: Record<string, unknown>
) {
  return reply.status(statusCode).type("application/json").send({
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code,
      message,
      ...(data ? { data } : {})
    }
  });
}

function sendRpcException(reply: FastifyReply, id: unknown, err: unknown) {
  if (err instanceof HttpError) {
    return sendJsonRpcError(reply, id, -32000, err.message, 200, {
      code: err.code,
      status: err.statusCode
    });
  }
  return sendJsonRpcError(reply, id, -32000, err instanceof Error ? err.message : String(err));
}

function extractTargetSessionId(
  req: FastifyRequest,
  params?: Record<string, unknown>
): string {
  if (typeof params?.sessionId === "string" && params.sessionId.trim()) {
    return params.sessionId.trim();
  }
  const headerSess = req.headers["x-session-id"];
  if (typeof headerSess === "string" && headerSess.trim()) {
    return headerSess.trim();
  }
  return "";
}

/**
 * 校验已消费的一次性连接票据是否与路由目标会话严格绑定，防止 workspaceId-only 票据越权跨会话复用。
 * @author ding.shichen
 */
function assertTicketMatchesTargetSession(
  consumed: { sessionId?: string; workspaceId?: string },
  targetSessionId: string,
  message = "Ticket is not valid for this session."
): void {
  const cleanTarget = targetSessionId.trim();
  const matchesSession = Boolean(cleanTarget) && consumed.sessionId === cleanTarget;
  const matchesWorkspace =
    Boolean(cleanTarget) && !consumed.sessionId && consumed.workspaceId === cleanTarget;
  if (!matchesSession && !matchesWorkspace) {
    throw new HttpError(403, "TICKET_SESSION_MISMATCH", message);
  }
}

const READONLY_EMPTY_LIST_METHODS = new Set([
  "workspace.tree",
  "skills.list",
  "memories.list",
  "memory.list",
  "preset.list",
  "mcp.listTools",
  "mcp.listCapabilities",
  "plugin.list",
  "plugins.list",
  "terminal.list",
  "backgroundTask.list"
]);

const DORMANT_READONLY_EMPTY_LIST_METHODS = new Set([
  "skills.list",
  "memories.list",
  "memory.list",
  "preset.list",
  "mcp.listTools",
  "mcp.listCapabilities",
  "plugin.list",
  "plugins.list",
  "terminal.list",
  "backgroundTask.list"
]);

const SNAPSHOT_TRIGGER_EVENT_TYPES = new Set([
  "run.completed",
  "run.failed",
  "run.aborted",
  "session.rewound",
  "interrupt.approval",
  "interrupt.clarification",
  "interrupt.takeover",
  "background_task.completed"
]);

const CLOUD_WS_RPC_DISABLED_REASON =
  "云端 WebSocket 通道仅允许事件订阅，所有 RPC 请求请通过 HTTP /rpc 端点执行。";

/**
 * 云端 WebSocket `/ws` 严格白名单帧校验：
 * 仅允许 `subscribe` / `unsubscribe` 事件订阅帧（且订阅目标必须与当前票据绑定的 sessionId 一致），
 * 严禁经由 `/ws` 透传任意 JSON-RPC 方法调用至沙箱实例，防止绕过 HTTP `/rpc` 策略、配额与审计护栏。
 * @author ding.shichen
 */
function validateCloudWsClientFrame(
  raw: string,
  boundSessionId: string
): { allowed: true } | { allowed: false; responsePayload: string } {
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return {
      allowed: false,
      responsePayload: JSON.stringify({ type: "error", message: "无效的 WebSocket JSON 帧。" })
    };
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return {
      allowed: false,
      responsePayload: JSON.stringify({ type: "error", message: "无效的 WebSocket 消息格式。" })
    };
  }
  const obj = msg as { id?: unknown; method?: unknown; type?: unknown; sessionId?: unknown };
  if (typeof obj.method === "string" && obj.method.trim()) {
    const method = obj.method.trim();
    const paramsObj =
      obj && typeof (obj as { params?: unknown }).params === "object"
        ? ((obj as { params?: { mcpServers?: unknown; plugins?: unknown } }).params ?? null)
        : null;
    const hasPluginMcpTarget =
      Array.isArray(paramsObj?.plugins) &&
      paramsObj.plugins.some(
        (pl) =>
          pl &&
          typeof pl === "object" &&
          Array.isArray((pl as { mcpServerIds?: unknown }).mcpServerIds) &&
          (pl as { mcpServerIds: unknown[] }).mcpServerIds.length > 0
      );
    const isCustomMcpMethod =
      method.startsWith("mcp.") ||
      (method === "settings.update" && (paramsObj?.mcpServers !== undefined || hasPluginMcpTarget));
    return {
      allowed: false,
      responsePayload: JSON.stringify({
        jsonrpc: "2.0",
        id: obj.id ?? null,
        error: {
          code: -32602,
          message: isCustomMcpMethod ? CLOUD_CUSTOM_MCP_DISABLED_REASON : CLOUD_WS_RPC_DISABLED_REASON
        }
      })
    };
  }
  if (obj.type === "subscribe" || obj.type === "unsubscribe") {
    if (
      typeof obj.sessionId === "string" &&
      obj.sessionId.trim() &&
      obj.sessionId.trim() !== boundSessionId
    ) {
      return {
        allowed: false,
        responsePayload: JSON.stringify({
          type: "error",
          message: "WebSocket 订阅会话与当前连接票据不匹配。"
        })
      };
    }
    return { allowed: true };
  }
  return {
    allowed: false,
    responsePayload: JSON.stringify({ type: "error", message: CLOUD_WS_RPC_DISABLED_REASON })
  };
}

async function buildEncodedRuntimeContext(
  deps: GatewayProxyDeps,
  orgId: string,
  userId: string,
  spaceKey: string,
  reqHost?: string,
  proto?: string
): Promise<string> {
  const llmTokenTtlSec = 900;
  const [catalog, webTools, llmToken, effectiveCloudMcp] = await Promise.all([
    deps.providerModelService.getEffectiveCatalog(orgId, userId),
    deps.webToolsService.getManagedRuntimeConfig(
      orgId,
      deps.resolveWebToolsGatewayUrl(reqHost, proto)
    ),
    deps.authService.issueLlmExecutionToken(
      {
        orgId,
        userId,
        workspaceId: spaceKey,
        allowCloudConnections: true
      },
      llmTokenTtlSec
    ),
    deps.cloudSessionSpaceService.resolveEffectiveCloudMcpServers(orgId, userId)
  ]);
  const enabledCloudConnections = effectiveCloudMcp.filter((srv) => srv.enabled);
  const allowedEndpoints = deps.cloudConnectionService?.getAllowedEndpointsMap();
  const ctx: ManagedRuntimeContext = {
    managed: true,
    allowLocalCustomProviders: false,
    llmGatewayBaseUrl: deps.resolveLlmGatewayUrl(reqHost, proto),
    mcpOAuthGatewayBaseUrl:
      deps.resolveMcpOAuthGatewayUrl?.(reqHost, proto) ??
      deps.resolveLlmGatewayUrl(reqHost, proto).replace(/\/llm$/, "/mcp-oauth"),
    llmToken,
    tokenExpiresAt: new Date(Date.now() + llmTokenTtlSec * 1000).toISOString(),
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
    mcpCatalog: [],
    webTools,
    ...(enabledCloudConnections.length > 0 ? { cloudConnections: enabledCloudConnections } : {}),
    ...(allowedEndpoints ? { cloudOneClickEndpoints: allowedEndpoints } : {})
  };
  return Buffer.from(JSON.stringify(ctx), "utf8").toString("base64url");
}

function buildForwardHeaders(
  req: FastifyRequest,
  runtimeCtxB64: string,
  internalToken?: string
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-harness-runtime-context": runtimeCtxB64
  };
  if (internalToken) {
    headers["x-harness-internal-token"] = internalToken;
  }
  const clientIdHeader = req.headers["x-harness-client-id"];
  if (typeof clientIdHeader === "string" && clientIdHeader.trim()) {
    headers["x-harness-client-id"] = clientIdHeader.trim().slice(0, 120);
  }
  const deviceLabelHeader = req.headers["x-harness-device-label"];
  if (typeof deviceLabelHeader === "string" && deviceLabelHeader.trim()) {
    headers["x-harness-device-label"] = deviceLabelHeader.trim().slice(0, 240);
  }
  return headers;
}

function hydrateManagedSettings(
  base: HarnessSettings,
  catalog: Awaited<ReturnType<ProviderModelService["getEffectiveCatalog"]>>,
  effectiveCloudMcpServers?: McpServerConfig[]
): HarnessSettings {
  const providerMap = new Map<string, ProviderConfig>();
  const managedModels: ModelConfig[] = catalog.models.map((item) => {
    if (!providerMap.has(item.providerId)) {
      providerMap.set(item.providerId, {
        id: item.providerId,
        name: item.providerName,
        type: item.providerType,
        enabled: true,
        scope: item.scope,
        managed: true
      });
    }
    return {
      id: item.id,
      providerId: item.providerId,
      providerName: item.providerName,
      provider: item.providerType,
      model: item.modelKey,
      label: item.label,
      enabled: item.enabled,
      catalogModelId: item.catalogModelId ?? null,
      inputModalities: item.inputModalities,
      outputModalities: item.outputModalities,
      supportsVision: item.supportsVision ?? false,
      supportsImageGeneration: item.supportsImageGeneration ?? false,
      imageGenerationConfig: item.imageGenerationConfig ?? null,
      supportsVideoGeneration: item.supportsVideoGeneration ?? false,
      videoGenerationConfig: item.videoGenerationConfig ?? null,
      supportsReasoning: item.supportsReasoning ?? false,
      supportedReasoningEfforts: item.supportedReasoningEfforts ?? [],
      ...(item.reasoningEffortWireMap ? { reasoningEffortWireMap: item.reasoningEffortWireMap } : {}),
      reasoningEffort: item.reasoningEffort,
      contextWindowTokens: item.contextWindowTokens,
      maxOutputTokens: item.maxOutputTokens,
      temperature: item.temperature,
      fallbackModels: item.fallbackModelIds,
      scope: item.scope,
      managed: true
    };
  });

  const allowedModes = catalog.policy?.allowedPermissionModes
    ? normalizeAllowedPermissionModes(catalog.policy.allowedPermissionModes)
    : undefined;
  let permissionMode = normalizePermissionMode(base.permissionMode);
  if (allowedModes && allowedModes.length > 0 && !allowedModes.includes(permissionMode)) {
    const policyDefault = catalog.policy?.defaultPermissionMode
      ? normalizePermissionMode(catalog.policy.defaultPermissionMode)
      : undefined;
    permissionMode =
      policyDefault && allowedModes.includes(policyDefault)
        ? policyDefault
        : allowedModes[0]!;
  }

  const activeModelId = managedModels.some((m) => m.id === base.activeModelId && m.enabled)
    ? base.activeModelId
    : (catalog.defaultModelId ?? managedModels.find((m) => m.enabled)?.id ?? base.activeModelId);

  const allowedMcpServers =
    effectiveCloudMcpServers ?? filterCloudAllowedMcpServers(base.mcpServers);
  const allowedMcpIdSet = new Set(allowedMcpServers.map((s) => s.id));

  return {
    ...base,
    mcpServers: allowedMcpServers.map(redactMcpServerConfig),
    plugins: base.plugins.map((pl) => ({
      ...pl,
      mcpServerIds: pl.mcpServerIds.filter((id) => allowedMcpIdSet.has(id))
    })),
    providers: Array.from(providerMap.values()),
    models: managedModels,
    permissionMode,
    activeModelId
  };
}

/**
 * 注册受中控强认证保护的执行网关代理路由（/rpc, /upload, /events, /ws, /ws/terminal, /vnc, /webhooks）。
 * 每个云端会话独占独立隔离空间（csp_<sessionId>），彻底取消工作区与工作目录选择。
 * @author ding.shichen
 */
export function registerGatewayProxyRoutes(app: FastifyInstance, deps: GatewayProxyDeps): void {
  const mcpManager = new HarnessMcpManager();
  const inFlightSnapshotCaptures = new Set<string>();
  const scheduleBackgroundSnapshotCapture = (
    sessionId: string,
    endpoint: Pick<SandboxEndpointInfo, "serverUrl" | "internalToken">
  ) => {
    if (inFlightSnapshotCaptures.has(sessionId)) return;
    inFlightSnapshotCaptures.add(sessionId);
    void deps.cloudSessionSpaceService
      .captureSessionDetailSnapshotFromEndpoint(sessionId, endpoint, undefined, {
        preserveLastActiveAt: true
      })
      .catch(() => false)
      .finally(() => {
        inFlightSnapshotCaptures.delete(sessionId);
      });
  };
  const buildCloudContextPreviewResult = async (
    orgId: string,
    userId: string,
    params: Record<string, unknown>
  ) => {
    const [rawSettings, catalog] = await Promise.all([
      deps.cloudSessionSpaceService.getUserCloudSettingsRaw(orgId, userId),
      deps.providerModelService.getEffectiveCatalog(orgId, userId)
    ]);
    const effectiveCloudMcp = await deps.cloudSessionSpaceService.resolveEffectiveCloudMcpServers(
      orgId,
      userId,
      rawSettings
    );
    const hydrated = hydrateManagedSettings(rawSettings, catalog, effectiveCloudMcp);
    const requestedModelId = typeof params.modelId === "string" ? params.modelId : hydrated.activeModelId;
    const resolvedModel =
      hydrated.models.find((m) => m.id === requestedModelId && m.enabled) ??
      hydrated.models.find((m) => m.enabled);
    return buildContextSnapshot(0, {
      totalTokens: resolvedModel?.contextWindowTokens ?? 1_000_000,
      autocompactThresholdRatio: hydrated.autocompactThresholdRatio,
      autocompactBufferRatio: hydrated.autocompactBufferRatio,
      systemPromptText: hydrated.systemInstructions || "",
      systemToolDefsText: "",
      mcpAssets: [],
      skills: [],
      memoryFiles: []
    });
  };
  // 受权触发后台 Routines 的 Webhook 端点（强制校验 webhookSecret 哈希与速率限制/失败锁定）
  app.post("/webhooks/:routineId", async (req, reply) => {
    const { routineId } = req.params as { routineId: string };
    const sourceIp = extractClientIp(req) ?? "unknown";
    const failKey = `webhook:fail:${sourceIp}:${routineId}`;
    if (deps.rateLimiter) {
      try {
        deps.rateLimiter.consumeWindow(
          `webhook:ip:${sourceIp}`,
          deps.rateLimiter.policies.webhookIp,
          "Webhook 请求过于频繁，请稍后重试。"
        );
        deps.rateLimiter.consumeWindow(
          `webhook:ip-routine:${sourceIp}:${routineId}`,
          deps.rateLimiter.policies.webhookIp,
          "Webhook 请求过于频繁，请稍后重试。"
        );
        deps.rateLimiter.assertNotLocked(failKey, "Webhook 凭证错误次数过多，请稍后重试。");
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 429) {
          const retryAfterSec = Number((err.details as { retryAfterSec?: unknown } | undefined)?.retryAfterSec);
          if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
            reply.header("Retry-After", String(Math.ceil(retryAfterSec)));
          }
          await deps.auditService
            .record({
              action: "routine.webhook.trigger",
              targetType: "routine",
              targetId: routineId,
              sourceIp,
              result: "denied",
              detail: { reason: "rate_limited", ...(err.details as Record<string, unknown> | undefined) }
            })
            .catch(() => {});
          return reply.status(429).send({ ok: false, code: "RATE_LIMITED", error: err.message });
        }
        throw err;
      }
    }

    const providedSecret =
      (typeof req.headers["x-webhook-secret"] === "string"
        ? req.headers["x-webhook-secret"].trim()
        : undefined) || extractBearerToken(req);

    const record = await deps.scheduler.findRoutineRecord(routineId);
    if (!record) {
      deps.rateLimiter?.recordFailure(failKey, deps.rateLimiter.policies.webhookFailure);
      return reply.status(404).send({ ok: false, error: `Routine not found: ${routineId}` });
    }
    if (record.botId && deps.superagentOrchestrator) {
      const bot = await deps.superagentOrchestrator.botDirectory.getBotRow(record.botId);
      if (!bot || isBotDisabled(bot)) {
        return reply.status(403).send({ ok: false, error: "该例行任务所属 Bot 已被停用。" });
      }
    }
    if (!record.enabled) {
      return reply.status(403).send({ ok: false, error: "Routine is paused or disabled." });
    }
    if (!record.webhookEnabled) {
      return reply.status(403).send({ ok: false, error: "Webhook trigger is disabled for this routine." });
    }
    const storedHash = record.webhookSecretHash?.trim() || "";
    if (!storedHash || !providedSecret || !verifySha256Hex(providedSecret, storedHash)) {
      deps.rateLimiter?.recordFailure(failKey, deps.rateLimiter.policies.webhookFailure);
      await deps.auditService
        .record({
          action: "routine.webhook.trigger",
          targetType: "routine",
          targetId: routineId,
          sourceIp,
          result: "failed",
          detail: { reason: "invalid_webhook_secret" }
        })
        .catch(() => {});
      return reply.status(401).send({ ok: false, error: "Invalid webhook secret." });
    }

    deps.rateLimiter?.clearFailure(failKey);
    try {
      const triggered = await deps.scheduler.triggerRoutine(routineId, "webhook");
      return { ok: true, ...triggered };
    } catch (err) {
      if (err instanceof HttpError) {
        return reply.status(err.statusCode).send({ ok: false, error: err.message });
      }
      const msg = err instanceof Error ? err.message : String(err);
      const lower = msg.toLowerCase();
      const statusCode = lower.includes("disabled") || lower.includes("paused") ? 403 : 400;
      return reply.status(statusCode).send({ ok: false, error: msg });
    }
  });

  // 按会话隔离空间分发 JSON-RPC 请求
  app.post("/rpc", { bodyLimit: MAX_RPC_BODY_LIMIT_BYTES }, async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    const isAdmin = ctx.user.platformRole === "platform_admin" || ctx.orgRole === "org_admin";
    const body = (req.body ?? {}) as {
      id?: unknown;
      method?: string;
      params?: Record<string, unknown>;
    };
    const rpcId = body.id ?? null;
    const method = body.method ?? "";
    const params = body.params ?? {};
    const proto = extractRequestProto(req);
    const targetSessionId = extractTargetSessionId(req, params);

    // 1. 禁止云端切换工作目录 / Git 分支工作区操作 / 分叉继承空间 / 自定义供应商 (#246, #665)
    if (
      method === "workspace.mount" ||
      method === "workspace.gitBranches" ||
      method === "workspace.checkoutBranch" ||
      method === "workspace.listGitBranches" ||
      method === "workspace.checkoutGitBranch"
    ) {
      return sendJsonRpcError(reply, rpcId, -32602, "云端会话不支持切换工作目录。");
    }
    if (method === "session.fork") {
      return sendJsonRpcError(reply, rpcId, -32602, "云端会话各自独占隔离空间，暂不支持从此分叉。");
    }

    if (method === "provider.fetchModels" || method === "provider.upsert" || method === "provider.delete") {
      return sendJsonRpcError(reply, rpcId, -32602, "Custom providers are disabled in cloud sandbox mode.");
    }
    if (
      method === "mcp.upsert" ||
      method === "mcp.add" ||
      method === "mcp.update" ||
      method === "mcp.delete"
    ) {
      return sendJsonRpcError(reply, rpcId, -32602, CLOUD_CUSTOM_MCP_DISABLED_REASON);
    }

    // 2. 环境元信息：不暴露任何工作区或目录路径
    if (method === "environment.info" || (method === "workspace.env" && !targetSessionId)) {
      return sendJsonRpcResult(reply, rpcId, {
        mode: "sandbox",
        hostLabel: "云端沙箱",
        platform: process.platform,
        workspaceRoots: [],
        activeRoot: "",
        isGitRepo: false
      });
    }

    // 3. 中控托管台账型 RPC（会话列表 / 检索 / 创建 / 删除 / 分组 / Bot 与群聊 / 用户配置）
    if (method === "session.list") {
      const [directSessions, chatSessions] = await Promise.all([
        deps.cloudSessionSpaceService.listUserSessions(ctx.activeOrg.id, ctx.user.id),
        deps.superagentOrchestrator
          ? deps.superagentOrchestrator.chatSessions.listUserChatSessions(
              ctx.activeOrg.id,
              ctx.user.id
            )
          : Promise.resolve([])
      ]);
      const combined = [...directSessions, ...chatSessions].sort(
        (a, b) => resolveConversationSortTimestamp(b) - resolveConversationSortTimestamp(a)
      );
      return sendJsonRpcResult(reply, rpcId, combined);
    }

    if (method === "session.search") {
      const parsedSearch = RpcMethodSchemas["session.search"].params.safeParse(params);
      if (!parsedSearch.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "搜索参数无效。");
      }
      const searchParams = parsedSearch.data;
      const reqLimit = searchParams.limit ?? 20;
      const reqOffset = searchParams.offset ?? 0;
      const useMergedWindow = reqOffset + reqLimit <= 50;
      const effectiveParams: SessionSearchParams = useMergedWindow
        ? { ...searchParams, offset: 0, limit: reqOffset + reqLimit }
        : searchParams;

      const [directSearch, chatSearch] = await Promise.all([
        deps.cloudSessionSpaceService.searchUserSessions(
          ctx.activeOrg.id,
          ctx.user.id,
          effectiveParams
        ),
        deps.superagentOrchestrator
          ? deps.superagentOrchestrator.chatSessions.searchUserChatSessions(
              ctx.activeOrg.id,
              ctx.user.id,
              effectiveParams
            )
          : Promise.resolve({
              query: searchParams.query,
              items: [],
              total: 0,
              limit: reqLimit,
              offset: reqOffset,
              hasMore: false
            })
      ]);

      if (chatSearch.total === 0) {
        if (!useMergedWindow) {
          return sendJsonRpcResult(reply, rpcId, directSearch);
        }
        const slicedDirect = directSearch.items.slice(reqOffset, reqOffset + reqLimit);
        return sendJsonRpcResult(reply, rpcId, {
          ...directSearch,
          items: slicedDirect,
          limit: reqLimit,
          offset: reqOffset,
          hasMore: reqOffset + slicedDirect.length < directSearch.total
        });
      }

      if (directSearch.total === 0) {
        if (!useMergedWindow) {
          return sendJsonRpcResult(reply, rpcId, chatSearch);
        }
        const slicedChat = chatSearch.items.slice(reqOffset, reqOffset + reqLimit);
        return sendJsonRpcResult(reply, rpcId, {
          ...chatSearch,
          items: slicedChat,
          limit: reqLimit,
          offset: reqOffset,
          hasMore: reqOffset + slicedChat.length < chatSearch.total
        });
      }

      const deduped = new Map<string, (typeof directSearch.items)[number]>();
      for (const item of [...directSearch.items, ...chatSearch.items]) {
        if (!deduped.has(item.sessionId)) {
          deduped.set(item.sessionId, item);
        }
      }
      const mergedItems = Array.from(deduped.values()).sort(
        (a, b) => resolveConversationSortTimestamp(b) - resolveConversationSortTimestamp(a)
      );
      const total = directSearch.total + chatSearch.total;
      const items = useMergedWindow
        ? mergedItems.slice(reqOffset, reqOffset + reqLimit)
        : mergedItems.slice(0, reqLimit);
      return sendJsonRpcResult(reply, rpcId, {
        query: searchParams.query,
        items,
        total,
        limit: reqLimit,
        offset: reqOffset,
        hasMore: reqOffset + items.length < total
      });
    }

    if (method === "bot.list") {
      if (!deps.superagentOrchestrator) return sendJsonRpcResult(reply, rpcId, []);
      const bots = await deps.superagentOrchestrator.botDirectory.listBots(
        ctx.activeOrg.id,
        ctx.user.id
      );
      return sendJsonRpcResult(reply, rpcId, bots);
    }

    if (method === "bot.get") {
      if (!deps.superagentOrchestrator) {
        return sendJsonRpcError(reply, rpcId, -32601, "Bot 服务不可用。");
      }
      const parsed = RpcMethodSchemas["bot.get"].params.safeParse(params);
      if (!parsed.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "Bot 查询参数无效。");
      }
      try {
        const bot = await deps.superagentOrchestrator.botDirectory.getBot(
          ctx.activeOrg.id,
          ctx.user.id,
          parsed.data.botId
        );
        return sendJsonRpcResult(reply, rpcId, bot);
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    if (method === "bot.create") {
      if (!deps.superagentOrchestrator) {
        return sendJsonRpcError(reply, rpcId, -32601, "Bot 服务不可用。");
      }
      const parsed = RpcMethodSchemas["bot.create"].params.safeParse(params);
      if (!parsed.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "Bot 创建参数无效。");
      }
      try {
        const created = await deps.superagentOrchestrator.botDirectory.createBot(
          ctx.activeOrg.id,
          {
            userId: ctx.user.id,
            email: ctx.user.email,
            displayName: ctx.user.displayName,
            ...(ctx.user.avatar ? { avatar: ctx.user.avatar } : {})
          },
          parsed.data
        );
        return sendJsonRpcResult(reply, rpcId, created);
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    if (method === "bot.update") {
      if (!deps.superagentOrchestrator) {
        return sendJsonRpcError(reply, rpcId, -32601, "Bot 服务不可用。");
      }
      const parsed = RpcMethodSchemas["bot.update"].params.safeParse(params);
      if (!parsed.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "Bot 更新参数无效。", 200, {
          code: "INVALID_PARAMS",
          status: 400
        });
      }
      try {
        const { botId, ...patch } = parsed.data;
        const updated = await deps.superagentOrchestrator.botDirectory.updateBot(
          ctx.activeOrg.id,
          { userId: ctx.user.id, email: ctx.user.email },
          botId,
          patch
        );
        return sendJsonRpcResult(reply, rpcId, updated);
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    if (method === "bot.delete") {
      if (!deps.superagentOrchestrator) return sendJsonRpcResult(reply, rpcId, { deleted: false });
      const parsed = RpcMethodSchemas["bot.delete"].params.safeParse(params);
      if (!parsed.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "Bot 删除参数无效。");
      }
      try {
        const res = await deps.superagentOrchestrator.botDirectory.deleteBot(
          ctx.activeOrg.id,
          { userId: ctx.user.id, email: ctx.user.email },
          parsed.data.botId
        );
        return sendJsonRpcResult(reply, rpcId, res);
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    if (method === "bot.ticket.list") {
      if (!deps.superagentOrchestrator) return sendJsonRpcResult(reply, rpcId, []);
      const parsed = RpcMethodSchemas["bot.ticket.list"].params.safeParse(params);
      if (!parsed.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "任务列表参数无效。");
      }
      try {
        const tickets = await deps.superagentOrchestrator.listTickets(
          ctx.activeOrg.id,
          ctx.user.id,
          parsed.data
        );
        return sendJsonRpcResult(reply, rpcId, tickets);
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    if (method === "bot.ticket.get") {
      if (!deps.superagentOrchestrator) {
        return sendJsonRpcError(reply, rpcId, -32601, "Bot 服务不可用。");
      }
      const parsed = RpcMethodSchemas["bot.ticket.get"].params.safeParse(params);
      if (!parsed.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "任务详情参数无效。");
      }
      try {
        const detail = await deps.superagentOrchestrator.getTicketDetail(
          ctx.activeOrg.id,
          ctx.user.id,
          parsed.data
        );
        return sendJsonRpcResult(reply, rpcId, detail);
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    if (method === "bot.ticket.stop") {
      if (!deps.superagentOrchestrator) {
        return sendJsonRpcError(reply, rpcId, -32601, "Bot 服务不可用。");
      }
      const parsed = RpcMethodSchemas["bot.ticket.stop"].params.safeParse(params);
      if (!parsed.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "停止任务参数无效。");
      }
      try {
        const card = await deps.superagentOrchestrator.stopTicket(
          ctx.activeOrg.id,
          ctx.user.id,
          parsed.data
        );
        return sendJsonRpcResult(reply, rpcId, card);
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    if (method === "bot.ticket.retry") {
      if (!deps.superagentOrchestrator) {
        return sendJsonRpcError(reply, rpcId, -32601, "Bot 服务不可用。");
      }
      const parsed = RpcMethodSchemas["bot.ticket.retry"].params.safeParse(params);
      if (!parsed.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "重试任务参数无效。");
      }
      try {
        const card = await deps.superagentOrchestrator.retryTicket(
          ctx.activeOrg.id,
          ctx.user.id,
          parsed.data
        );
        return sendJsonRpcResult(reply, rpcId, card);
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    if (method === "bot.thread.unsubscribe") {
      if (!deps.superagentOrchestrator) {
        return sendJsonRpcError(reply, rpcId, -32601, "Bot 服务不可用。");
      }
      const parsed = RpcMethodSchemas["bot.thread.unsubscribe"].params.safeParse(params);
      if (!parsed.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "退订话题参数无效。");
      }
      try {
        const res = await deps.superagentOrchestrator.unsubscribeThread(
          ctx.activeOrg.id,
          ctx.user.id,
          parsed.data
        );
        return sendJsonRpcResult(reply, rpcId, res);
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    if (method === "session.thread.get") {
      if (!deps.superagentOrchestrator) {
        return sendJsonRpcError(reply, rpcId, -32601, "话题服务不可用。");
      }
      const parsed = RpcMethodSchemas["session.thread.get"].params.safeParse({
        ...params,
        sessionId: params.sessionId ?? targetSessionId
      });
      if (!parsed.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "话题查询参数无效。");
      }
      try {
        const detail = await deps.superagentOrchestrator.chatSessions.getThreadDetail(
          ctx.activeOrg.id,
          ctx.user.id,
          parsed.data.sessionId,
          parsed.data.rootMessageId
        );
        return sendJsonRpcResult(reply, rpcId, detail);
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    if (method === "session.updateParticipants") {
      if (!deps.superagentOrchestrator) {
        return sendJsonRpcError(reply, rpcId, -32601, "群聊服务不可用。");
      }
      const parsed = RpcMethodSchemas["session.updateParticipants"].params.safeParse({
        ...params,
        sessionId: params.sessionId ?? targetSessionId
      });
      if (!parsed.success) {
        return sendJsonRpcError(reply, rpcId, -32602, "群成员变更参数无效。");
      }
      try {
        const updated = await deps.superagentOrchestrator.chatSessions.updateSessionParticipants(
          ctx.activeOrg.id,
          { userId: ctx.user.id, email: ctx.user.email },
          parsed.data
        );
        return sendJsonRpcResult(reply, rpcId, updated);
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    if (method === "session.create") {
      if (params.kind === "bot_dm" && deps.superagentOrchestrator) {
        try {
          const botId = typeof params.botId === "string" ? params.botId.trim() : "";
          const dmSession = await deps.superagentOrchestrator.chatSessions.openOrCreateBotDmSession(
            ctx.activeOrg.id,
            { userId: ctx.user.id },
            botId
          );
          return sendJsonRpcResult(reply, rpcId, dmSession);
        } catch (err) {
          return sendRpcException(reply, rpcId, err);
        }
      }
      if (params.kind === "user_dm" && deps.superagentOrchestrator) {
        try {
          const peerUserId =
            typeof params.peerUserId === "string" && params.peerUserId.trim()
              ? params.peerUserId.trim()
              : Array.isArray(params.participantUserIds)
                ? (params.participantUserIds
                    .map((v) => (typeof v === "string" ? v.trim() : ""))
                    .find((uid) => uid && uid !== ctx.user.id) ?? "")
                : "";
          const dmSession = await deps.superagentOrchestrator.chatSessions.openOrCreateUserDmSession(
            ctx.activeOrg.id,
            { userId: ctx.user.id, email: ctx.user.email, displayName: ctx.user.displayName },
            peerUserId
          );
          return sendJsonRpcResult(reply, rpcId, dmSession);
        } catch (err) {
          return sendRpcException(reply, rpcId, err);
        }
      }
      if (params.kind === "group" && deps.superagentOrchestrator) {
        try {
          const groupSession = await deps.superagentOrchestrator.chatSessions.createGroupSession(
            ctx.activeOrg.id,
            { userId: ctx.user.id, email: ctx.user.email, displayName: ctx.user.displayName },
            {
              title: typeof params.title === "string" ? params.title : undefined,
              participantUserIds: Array.isArray(params.participantUserIds)
                ? (params.participantUserIds as string[])
                : undefined,
              participantBotIds: Array.isArray(params.participantBotIds)
                ? (params.participantBotIds as string[])
                : undefined
            }
          );
          return sendJsonRpcResult(reply, rpcId, groupSession);
        } catch (err) {
          return sendRpcException(reply, rpcId, err);
        }
      }

      const runtimeCtxB64 = await buildEncodedRuntimeContext(
        deps,
        ctx.activeOrg.id,
        ctx.user.id,
        "cloud",
        req.headers.host,
        proto
      );
      try {
        const created = await deps.cloudSessionSpaceService.createCloudSession(
          ctx.activeOrg.id,
          { userId: ctx.user.id, email: ctx.user.email, sourceIp: ctx.sourceIp },
          {
            title: typeof params.title === "string" ? params.title : undefined,
            permissionMode: params.permissionMode as PermissionMode | undefined,
            modelId: typeof params.modelId === "string" ? params.modelId : undefined,
            reasoningEffort: params.reasoningEffort as ReasoningEffort | undefined,
            groupId: typeof params.groupId === "string" ? params.groupId : undefined,
            isEphemeral: Boolean(params.isEphemeral)
          },
          runtimeCtxB64
        );
        return sendJsonRpcResult(reply, rpcId, created);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return sendJsonRpcError(reply, rpcId, -32000, msg);
      }
    }

    if (method === "session.delete") {
      if (!targetSessionId) {
        return sendJsonRpcError(reply, rpcId, -32602, "缺少目标会话标识。");
      }
      if (
        deps.superagentOrchestrator &&
        (await deps.superagentOrchestrator.chatSessions.isManagedChatSession(targetSessionId))
      ) {
        try {
          const deleted = await deps.superagentOrchestrator.chatSessions.deleteChatSession(
            ctx.activeOrg.id,
            { userId: ctx.user.id, email: ctx.user.email },
            targetSessionId
          );
          return sendJsonRpcResult(reply, rpcId, deleted);
        } catch (err) {
          return sendRpcException(reply, rpcId, err);
        }
      }
      deps.connections.disconnectSession?.(targetSessionId);
      try {
        const deleted = await deps.cloudSessionSpaceService.deleteCloudSession(targetSessionId, {
          userId: ctx.user.id,
          email: ctx.user.email,
          orgId: ctx.activeOrg.id,
          isAdmin,
          sourceIp: ctx.sourceIp
        });
        return sendJsonRpcResult(reply, rpcId, deleted);
      } catch (err) {
        if (err instanceof HttpError && err.code === "SESSION_NOT_FOUND") {
          return sendJsonRpcResult(reply, rpcId, { deleted: false });
        }
        throw err;
      }
    }

    if (method === "sessionGroup.list") {
      const groups = await deps.cloudSessionSpaceService.listSessionGroups(
        ctx.activeOrg.id,
        ctx.user.id
      );
      return sendJsonRpcResult(reply, rpcId, groups);
    }

    if (method === "sessionGroup.create") {
      const created = await deps.cloudSessionSpaceService.createSessionGroup(
        ctx.activeOrg.id,
        ctx.user.id,
        {
          name: String(params.name ?? ""),
          description: typeof params.description === "string" ? params.description : undefined,
          systemInstructions:
            typeof params.systemInstructions === "string" ? params.systemInstructions : undefined,
          references: Array.isArray(params.references)
            ? (params.references as SessionGroupReference[])
            : undefined
        }
      );
      return sendJsonRpcResult(reply, rpcId, created);
    }

    if (method === "sessionGroup.update") {
      const updated = await deps.cloudSessionSpaceService.updateSessionGroup(
        ctx.activeOrg.id,
        ctx.user.id,
        {
          groupId: String(params.groupId ?? ""),
          name: typeof params.name === "string" ? params.name : undefined,
          description: typeof params.description === "string" ? params.description : undefined,
          systemInstructions:
            typeof params.systemInstructions === "string" ? params.systemInstructions : undefined,
          references: Array.isArray(params.references)
            ? (params.references as SessionGroupReference[])
            : undefined
        }
      );
      return sendJsonRpcResult(reply, rpcId, updated);
    }

    if (method === "sessionGroup.delete") {
      const deleted = await deps.cloudSessionSpaceService.deleteSessionGroup(
        ctx.activeOrg.id,
        ctx.user.id,
        String(params.groupId ?? "")
      );
      return sendJsonRpcResult(reply, rpcId, deleted);
    }

    if (method === "settings.get") {
      const [settings, catalog] = await Promise.all([
        deps.cloudSessionSpaceService.getUserCloudSettingsRaw(ctx.activeOrg.id, ctx.user.id),
        deps.providerModelService.getEffectiveCatalog(ctx.activeOrg.id, ctx.user.id)
      ]);
      const effectiveCloudMcp = await deps.cloudSessionSpaceService.resolveEffectiveCloudMcpServers(
        ctx.activeOrg.id,
        ctx.user.id,
        settings
      );
      return sendJsonRpcResult(
        reply,
        rpcId,
        hydrateManagedSettings(settings, catalog, effectiveCloudMcp)
      );
    }

    if (method === "settings.update") {
      const [catalog, current] = await Promise.all([
        deps.providerModelService.getEffectiveCatalog(ctx.activeOrg.id, ctx.user.id),
        deps.cloudSessionSpaceService.getUserCloudSettingsRaw(ctx.activeOrg.id, ctx.user.id)
      ]);
      const validationOpts = deps.cloudConnectionService?.getValidationOptions();
      const rawPatch = params as unknown as HarnessSettingsPatch;
      const normalizedPatchMode =
        rawPatch.permissionMode !== undefined
          ? normalizePermissionMode(rawPatch.permissionMode)
          : undefined;
      const allowedModes = catalog.policy?.allowedPermissionModes
        ? normalizeAllowedPermissionModes(catalog.policy.allowedPermissionModes)
        : undefined;
      if (
        normalizedPatchMode !== undefined &&
        allowedModes &&
        allowedModes.length > 0 &&
        !allowedModes.includes(normalizedPatchMode)
      ) {
        return sendJsonRpcError(
          reply,
          rpcId,
          -32602,
          `组织安全策略禁止使用「${getPermissionModeLabel(normalizedPatchMode)}」权限模式。`
        );
      }
      if (rawPatch.mcpServers !== undefined) {
        if (
          hasDisallowedCloudMcpServers(rawPatch.mcpServers, validationOpts) ||
          hasDisallowedCloudMcpServers(current.mcpServers, validationOpts)
        ) {
          return sendJsonRpcError(reply, rpcId, -32602, CLOUD_CUSTOM_MCP_DISABLED_REASON);
        }
      }
      const sanitizedPatch: HarnessSettingsPatch = {
        ...rawPatch,
        ...(normalizedPatchMode !== undefined ? { permissionMode: normalizedPatchMode } : {}),
        providers: undefined,
        models: undefined
      };
      if (targetSessionId) {
        await deps.cloudSessionSpaceService.assertSessionAccess(targetSessionId, {
          userId: ctx.user.id,
          orgId: ctx.activeOrg.id,
          allowAdminInOrg: false
        });
      }
      let saved: HarnessSettings;
      try {
        saved = await deps.cloudSessionSpaceService.updateUserCloudSettingsRaw(
          ctx.activeOrg.id,
          ctx.user.id,
          sanitizedPatch
        );
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
      const effectiveCloudMcp = await deps.cloudSessionSpaceService.resolveEffectiveCloudMcpServers(
        ctx.activeOrg.id,
        ctx.user.id,
        saved
      );
      if (targetSessionId) {
        const runningEndpoint = await deps.cloudSessionSpaceService
          .getRunningSessionSpaceEndpoint(targetSessionId, {
            orgId: ctx.activeOrg.id,
            userId: ctx.user.id
          })
          .catch(() => null);
        if (runningEndpoint) {
          const runtimeCtxB64 = await buildEncodedRuntimeContext(
            deps,
            ctx.activeOrg.id,
            ctx.user.id,
            targetSessionId,
            req.headers.host,
            proto
          );
          await deps.cloudSessionSpaceService
            .syncSettingsToSpace(
              runningEndpoint,
              { ...saved, mcpServers: effectiveCloudMcp },
              runtimeCtxB64
            )
            .catch(() => {});
        }
      }
      return sendJsonRpcResult(
        reply,
        rpcId,
        hydrateManagedSettings(saved, catalog, effectiveCloudMcp)
      );
    }

    // 3b. 账号级连接管理与连通探测（云端仅允许封装好的一键连接，严禁自定义连接配置与执行）
    if (method === "mcp.list") {
      const current = await deps.cloudSessionSpaceService.getUserCloudSettingsRaw(
        ctx.activeOrg.id,
        ctx.user.id
      );
      const effectiveCloudMcp = await deps.cloudSessionSpaceService.resolveEffectiveCloudMcpServers(
        ctx.activeOrg.id,
        ctx.user.id,
        current
      );
      return sendJsonRpcResult(reply, rpcId, effectiveCloudMcp.map(redactMcpServerConfig));
    }

    if (method === "mcp.toggle") {
      const srvId = typeof params.id === "string" ? params.id : "";
      const enabled = Boolean(params.enabled);
      const validationOpts = deps.cloudConnectionService?.getValidationOptions();
      const current = await deps.cloudSessionSpaceService.getUserCloudSettingsRaw(
        ctx.activeOrg.id,
        ctx.user.id
      );
      if (hasDisallowedCloudMcpServers(current.mcpServers, validationOpts)) {
        return sendJsonRpcError(reply, rpcId, -32602, CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
      const effectiveCloudMcp = await deps.cloudSessionSpaceService.resolveEffectiveCloudMcpServers(
        ctx.activeOrg.id,
        ctx.user.id,
        current
      );
      const target = effectiveCloudMcp.find((s) => s.id === srvId);
      if (!target || !isCloudOneClickMcpServer(target, validationOpts)) {
        return sendJsonRpcError(reply, rpcId, -32602, CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
      if (targetSessionId) {
        await deps.cloudSessionSpaceService.assertSessionAccess(targetSessionId, {
          userId: ctx.user.id,
          orgId: ctx.activeOrg.id,
          allowAdminInOrg: false
        });
      }
      const nextServers = current.mcpServers.some((s) => s.id === srvId)
        ? current.mcpServers.map((s) => (s.id === srvId ? { ...s, enabled } : s))
        : [...current.mcpServers, { ...target, enabled }];
      const saved = await deps.cloudSessionSpaceService.updateUserCloudSettingsRaw(
        ctx.activeOrg.id,
        ctx.user.id,
        { mcpServers: nextServers }
      );
      const nextEffective = await deps.cloudSessionSpaceService.resolveEffectiveCloudMcpServers(
        ctx.activeOrg.id,
        ctx.user.id,
        saved
      );
      if (targetSessionId) {
        const runningEndpoint = await deps.cloudSessionSpaceService
          .getRunningSessionSpaceEndpoint(targetSessionId, {
            orgId: ctx.activeOrg.id,
            userId: ctx.user.id
          })
          .catch(() => null);
        if (runningEndpoint) {
          const runtimeCtxB64 = await buildEncodedRuntimeContext(
            deps,
            ctx.activeOrg.id,
            ctx.user.id,
            targetSessionId,
            req.headers.host,
            proto
          );
          await deps.cloudSessionSpaceService
            .syncSettingsToSpace(
              runningEndpoint,
              { ...saved, mcpServers: nextEffective },
              runtimeCtxB64
            )
            .catch(() => {});
        }
      }
      const toggled = nextEffective.find((s) => s.id === srvId);
      return sendJsonRpcResult(reply, rpcId, toggled ? redactMcpServerConfig(toggled) : null);
    }

    if (method === "mcp.test") {
      const validationOpts = deps.cloudConnectionService?.getValidationOptions();
      const current = await deps.cloudSessionSpaceService.getUserCloudSettingsRaw(
        ctx.activeOrg.id,
        ctx.user.id
      );
      if (hasDisallowedCloudMcpServers(current.mcpServers, validationOpts)) {
        return sendJsonRpcError(reply, rpcId, -32602, CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
      const effectiveCloudMcp = await deps.cloudSessionSpaceService.resolveEffectiveCloudMcpServers(
        ctx.activeOrg.id,
        ctx.user.id,
        current
      );
      const inlineSrv =
        params.server && typeof params.server === "object"
          ? (params.server as McpServerConfig)
          : null;
      const srvId = typeof params.id === "string" ? params.id : inlineSrv?.id;
      const existing = srvId ? effectiveCloudMcp.find((s) => s.id === srvId) : undefined;
      const targetSrv = inlineSrv ?? existing;
      if (!targetSrv || !existing || !isCloudOneClickMcpServer(targetSrv, validationOpts)) {
        return sendJsonRpcError(reply, rpcId, -32602, CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
      const { result } = await mcpManager.testConnectionWithAssets(targetSrv, 15_000, {
        resolveOAuthHeader: async (srv) => {
          const resolved = await deps.mcpOAuthService?.resolveRuntimeAccessToken(
            ctx.activeOrg.id,
            ctx.user.id,
            srv.id
          );
          return resolved?.connected ? resolved.authorizationHeader : null;
        }
      });
      return sendJsonRpcResult(reply, rpcId, result);
    }

    if (method === "mcp.listCapabilities") {
      const validationOpts = deps.cloudConnectionService?.getValidationOptions();
      const current = await deps.cloudSessionSpaceService.getUserCloudSettingsRaw(
        ctx.activeOrg.id,
        ctx.user.id
      );
      if (hasDisallowedCloudMcpServers(current.mcpServers, validationOpts)) {
        return sendJsonRpcError(reply, rpcId, -32602, CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
      const effectiveCloudMcp = await deps.cloudSessionSpaceService.resolveEffectiveCloudMcpServers(
        ctx.activeOrg.id,
        ctx.user.id,
        current
      );
      const filterId = typeof params.serverId === "string" ? params.serverId : undefined;
      if (filterId) {
        const matched = effectiveCloudMcp.find((s) => s.id === filterId);
        if (!matched || !isCloudOneClickMcpServer(matched, validationOpts)) {
          return sendJsonRpcError(reply, rpcId, -32602, CLOUD_CUSTOM_MCP_DISABLED_REASON);
        }
      }
      const candidates = filterCloudAllowedMcpServers(effectiveCloudMcp, validationOpts).filter((s) => {
        if (!s.enabled) return false;
        if (filterId && s.id !== filterId) return false;
        return true;
      });
      const resolveOAuthHeader = async (srv: McpServerConfig) => {
        const resolved = await deps.mcpOAuthService?.resolveRuntimeAccessToken(
          ctx.activeOrg.id,
          ctx.user.id,
          srv.id
        );
        return resolved?.connected ? resolved.authorizationHeader : null;
      };
      const snapshots = await Promise.all(
        candidates.map((srv) =>
          mcpManager.discoverServerCapabilities(srv, 15_000, { resolveOAuthHeader })
        )
      );
      return sendJsonRpcResult(reply, rpcId, snapshots);
    }

    if (method === "mcp.readResource" || method === "mcp.getPrompt") {
      const validationOpts = deps.cloudConnectionService?.getValidationOptions();
      const current = await deps.cloudSessionSpaceService.getUserCloudSettingsRaw(
        ctx.activeOrg.id,
        ctx.user.id
      );
      if (hasDisallowedCloudMcpServers(current.mcpServers, validationOpts)) {
        return sendJsonRpcError(reply, rpcId, -32602, CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
      const effectiveCloudMcp = await deps.cloudSessionSpaceService.resolveEffectiveCloudMcpServers(
        ctx.activeOrg.id,
        ctx.user.id,
        current
      );
      const srvId = typeof params.serverId === "string" ? params.serverId : "";
      const srv = effectiveCloudMcp.find((s) => s.id === srvId);
      if (!srv || !isCloudOneClickMcpServer(srv, validationOpts)) {
        return sendJsonRpcError(reply, rpcId, -32602, CLOUD_CUSTOM_MCP_DISABLED_REASON);
      }
      const resolveOAuthHeader = async (target: McpServerConfig) => {
        const resolved = await deps.mcpOAuthService?.resolveRuntimeAccessToken(
          ctx.activeOrg.id,
          ctx.user.id,
          target.id
        );
        return resolved?.connected ? resolved.authorizationHeader : null;
      };
      try {
        if (method === "mcp.readResource") {
          const data = await mcpManager.readServerResource(srv, String(params.uri ?? ""), 15_000, {
            resolveOAuthHeader
          });
          return sendJsonRpcResult(reply, rpcId, data);
        }
        const data = await mcpManager.getServerPrompt(
          srv,
          String(params.name ?? ""),
          params.arguments && typeof params.arguments === "object"
            ? (params.arguments as Record<string, string>)
            : undefined,
          15_000,
          { resolveOAuthHeader }
        );
        return sendJsonRpcResult(reply, rpcId, data);
      } catch (err) {
        return sendJsonRpcError(reply, rpcId, -32000, err instanceof Error ? err.message : String(err));
      }
    }

    // 4. 云端例行任务（按账号独立调度空间 + 云端 Bot 口头例行任务合并）
    if (
      method === "routine.list" ||
      method === "routine.upsert" ||
      method === "routine.delete" ||
      method === "routine.trigger"
    ) {
      const routineSpaceKey = `rtn_${ctx.activeOrg.id}_${ctx.user.id}`;
      if (method === "routine.list") {
        const [botRoutines, hasRoutines, existing] = await Promise.all([
          deps.runtimeDataService.listUserBotRoutines(ctx.activeOrg.id, ctx.user.id),
          deps.runtimeDataService.hasUserCloudRoutines(ctx.activeOrg.id, ctx.user.id),
          deps.sandboxManager.getSandbox(routineSpaceKey)
        ]);
        if (!hasRoutines && existing?.status !== "running") {
          return sendJsonRpcResult(reply, rpcId, botRoutines);
        }
        if (botRoutines.length > 0 && existing?.status !== "running") {
          // 检查是否仅有 Bot 例行任务而无普通 rtn_ 任务，避免无谓冷启动沙箱
          const allCloudRoutines = await deps.runtimeDataService.listCloudRoutinesForUser(
            ctx.activeOrg.id,
            ctx.user.id
          );
          const nonBotCount = allCloudRoutines.filter(
            (r) => !botRoutines.some((b) => b.id === r.id)
          ).length;
          if (nonBotCount === 0) {
            return sendJsonRpcResult(reply, rpcId, botRoutines);
          }
        }
      }

      if (method === "routine.upsert" && typeof params.id === "string") {
        const botId = await deps.runtimeDataService.findUserBotRoutineBotId(
          ctx.activeOrg.id,
          ctx.user.id,
          params.id
        );
        if (botId) {
          if (deps.superagentOrchestrator) {
            const bot = await deps.superagentOrchestrator.botDirectory.getBotRow(botId);
            if (!bot || isBotDisabled(bot)) {
              return sendRpcException(
                reply,
                rpcId,
                new HttpError(403, "BOT_DISABLED", "该 Bot 已被组织管理员停用，无法修改或启用其例行任务。")
              );
            }
          }
          const parsedRoutine = RoutineDefinitionSchema.safeParse(params);
          if (!parsedRoutine.success) {
            return sendJsonRpcError(
              reply,
              rpcId,
              -32602,
              `Invalid params for routine.upsert: ${parsedRoutine.error.message}`
            );
          }
          try {
            const { routine: saved, webhookSecretHash, issuedWebhookSecret } =
              await deps.runtimeDataService.upsertUserBotRoutine(
                ctx.activeOrg.id,
                ctx.user.id,
                parsedRoutine.data
              );
            deps.scheduler.registerRoutine(ctx.user.id, saved, ctx.activeOrg.id, webhookSecretHash);
            return sendJsonRpcResult(
              reply,
              rpcId,
              issuedWebhookSecret ? { ...saved, webhookSecret: issuedWebhookSecret } : saved
            );
          } catch (err) {
            return sendRpcException(reply, rpcId, err);
          }
        }
      }

      if (method === "routine.delete" && typeof params.id === "string") {
        const isBot = await deps.runtimeDataService.isUserBotRoutine(
          ctx.activeOrg.id,
          ctx.user.id,
          params.id
        );
        if (isBot) {
          const deleted = await deps.runtimeDataService.deleteUserBotRoutine(
            ctx.activeOrg.id,
            ctx.user.id,
            params.id
          );
          deps.scheduler.removeRoutine(params.id);
          return sendJsonRpcResult(reply, rpcId, { deleted });
        }
      }

      if (method === "routine.trigger" && typeof params.id === "string") {
        const isBot = await deps.runtimeDataService.isUserBotRoutine(
          ctx.activeOrg.id,
          ctx.user.id,
          params.id
        );
        if (isBot) {
          const trig =
            params.trigger === "cron" || params.trigger === "webhook"
              ? params.trigger
              : "manual";
          try {
            const res = await deps.scheduler.triggerRoutine(params.id, trig, ctx.user.id);
            return sendJsonRpcResult(reply, rpcId, res);
          } catch (err) {
            return sendRpcException(reply, rpcId, err);
          }
        }
      }

      let preparedCloudSecret:
        | { webhookSecretHash: string | null; issuedWebhookSecret?: string }
        | undefined;
      let sanitizedUpsertRoutine: RoutineDefinition | undefined;
      let forwardBody: unknown = req.body;
      if (method === "routine.upsert") {
        const parsedRoutine = RoutineDefinitionSchema.safeParse(params);
        if (!parsedRoutine.success) {
          return sendJsonRpcError(
            reply,
            rpcId,
            -32602,
            `Invalid params for routine.upsert: ${parsedRoutine.error.message}`
          );
        }
        try {
          preparedCloudSecret = await deps.runtimeDataService.prepareCloudRoutineWebhookSecret(
            ctx.activeOrg.id,
            ctx.user.id,
            parsedRoutine.data
          );
        } catch (err) {
          return sendRpcException(reply, rpcId, err);
        }
        // 不向沙箱 SQLite 落盘明文 webhookSecret，仅在中控 PostgreSQL/PGlite 保存哈希
        const { webhookSecret: _discardSecret, ...withoutSecret } = parsedRoutine.data;
        sanitizedUpsertRoutine = withoutSecret.scheduleCron
          ? {
              ...withoutSecret,
              scheduleTimezone: resolveRoutineTimezone(withoutSecret.scheduleTimezone)
            }
          : withoutSecret;
        forwardBody = {
          ...(body as Record<string, unknown>),
          params: sanitizedUpsertRoutine
        };
      }

      const endpoint = await deps.sandboxManager.ensureSandbox(ctx.user.id, routineSpaceKey);
      const runtimeCtxB64 = await buildEncodedRuntimeContext(
        deps,
        ctx.activeOrg.id,
        ctx.user.id,
        routineSpaceKey,
        req.headers.host,
        proto
      );
      const headers = buildForwardHeaders(req, runtimeCtxB64, endpoint.internalToken);
      const upstream = await fetch(`${endpoint.serverUrl}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify(forwardBody)
      });
      const text = await upstream.text();
      if (method === "routine.list" && upstream.ok) {
        try {
          const botRoutines = await deps.runtimeDataService.listUserBotRoutines(
            ctx.activeOrg.id,
            ctx.user.id
          );
          const parsed = JSON.parse(text) as { result?: RoutineDefinition[] };
          if (Array.isArray(parsed.result)) {
            parsed.result = parsed.result.map((r) => {
              const { webhookSecret: _ignored, ...rest } = r;
              return rest.scheduleCron
                ? { ...rest, scheduleTimezone: resolveRoutineTimezone(rest.scheduleTimezone) }
                : rest;
            });
            const seen = new Set(parsed.result.map((r) => r.id));
            for (const br of botRoutines) {
              if (!seen.has(br.id)) parsed.result.push(br);
            }
            return reply.status(200).type("application/json").send(JSON.stringify(parsed));
          }
        } catch {
          // ignore
        }
      }
      if ((method === "routine.upsert" || method === "routine.delete") && upstream.ok) {
        let upstreamParsed: { result?: unknown; error?: unknown } | null = null;
        try {
          upstreamParsed = JSON.parse(text) as { result?: unknown; error?: unknown };
        } catch {
          upstreamParsed = null;
        }
        if (upstreamParsed && !upstreamParsed.error) {
          try {
            const listRes = await fetch(`${endpoint.serverUrl}/rpc`, {
              method: "POST",
              headers,
              body: JSON.stringify({ jsonrpc: "2.0", id: "sync_db", method: "routine.list", params: {} })
            });
            if (!listRes.ok) {
              throw new Error(`Failed to fetch routine.list after ${method} (HTTP ${listRes.status})`);
            }
            const parsedList = (await listRes.json()) as { result?: RoutineDefinition[] };
            if (!Array.isArray(parsedList.result)) {
              throw new Error(`Invalid routine.list response after ${method}`);
            }
            const sanitizedList = parsedList.result.map((r) => {
              const { webhookSecret: _ignored, ...rest } = r;
              return rest;
            });
            const overrides =
              sanitizedUpsertRoutine && preparedCloudSecret
                ? new Map<string, string | null>([
                    [sanitizedUpsertRoutine.id, preparedCloudSecret.webhookSecretHash]
                  ])
                : undefined;
            await deps.runtimeDataService.syncCloudRoutinesToDb(
              ctx.activeOrg.id,
              routineSpaceKey,
              ctx.user.id,
              sanitizedList,
              overrides ? { secretHashOverrides: overrides } : undefined
            );
            await deps.scheduler.syncWorkspaceRoutines(
              ctx.activeOrg.id,
              routineSpaceKey,
              ctx.user.id
            );

            if (method === "routine.upsert" && upstreamParsed.result && typeof upstreamParsed.result === "object") {
              const rawResult = upstreamParsed.result as RoutineDefinition;
              const { webhookSecret: _ignored, ...cleanResult } = rawResult;
              const normalizedResult: RoutineDefinition = {
                ...cleanResult,
                ...(cleanResult.scheduleCron
                  ? { scheduleTimezone: resolveRoutineTimezone(cleanResult.scheduleTimezone) }
                  : {}),
                ...(preparedCloudSecret?.issuedWebhookSecret
                  ? { webhookSecret: preparedCloudSecret.issuedWebhookSecret }
                  : {})
              };
              return sendJsonRpcResult(reply, rpcId, normalizedResult);
            }
          } catch (err) {
            console.error("[control-plane] Failed to sync cloud routines after RPC:", err);
            return sendRpcException(reply, rpcId, err);
          }
        }
      }
      return reply.status(upstream.status).type("application/json").send(text);
    }

    // 5. 无活动会话时的只读空状态兜底（不唤醒容器）
    if (!targetSessionId) {
      if (method === "trace.listRuns") {
        return sendJsonRpcResult(reply, rpcId, { runs: [] });
      }
      if (method === "workspace.searchFiles") {
        return sendJsonRpcResult(reply, rpcId, { paths: [], truncated: false });
      }
      if (READONLY_EMPTY_LIST_METHODS.has(method)) {
        return sendJsonRpcResult(reply, rpcId, []);
      }
      if (method === "workspace.contextPreview") {
        const snapshot = await buildCloudContextPreviewResult(ctx.activeOrg.id, ctx.user.id, params);
        return sendJsonRpcResult(reply, rpcId, snapshot);
      }
      if (method === "trace.stats") {
        return sendJsonRpcResult(reply, rpcId, {
          totalRuns: 0,
          totalSpans: 0,
          payloadBytes: 0,
          dbBytes: 0
        });
      }
      if (method === "workspace.storageStats") {
        return sendJsonRpcResult(reply, rpcId, {
          totalBytes: 0,
          workspaceBytes: 0,
          dataBytes: 0,
          dbBytes: 0,
          attachmentsBytes: 0,
          sessionCount: 0
        });
      }
      return sendJsonRpcError(reply, rpcId, -32602, "请先创建或选择会话。");
    }

    // 6. 云端 Bot 私聊与群聊会话（Super-agent 权威会话流 + 话题 + 任务工单）
    if (
      deps.superagentOrchestrator &&
      (await deps.superagentOrchestrator.chatSessions.isManagedChatSession(targetSessionId))
    ) {
      const orch = deps.superagentOrchestrator;
      try {
        await orch.chatSessions.assertChatOrSpaceAccess(targetSessionId, {
          userId: ctx.user.id,
          orgId: ctx.activeOrg.id
        });

        if (method === "session.get") {
          const afterSeq =
            typeof params.afterSeq === "number" && Number.isFinite(params.afterSeq)
              ? Math.max(0, Math.floor(params.afterSeq))
              : 0;
          const limit =
            typeof params.limit === "number" && Number.isFinite(params.limit)
              ? Math.max(1, Math.min(1000, Math.floor(params.limit)))
              : 300;
          const includeSeq =
            typeof params.includeSeq === "number" &&
            Number.isFinite(params.includeSeq) &&
            params.includeSeq > 0
              ? Math.floor(params.includeSeq)
              : undefined;
          const detail = await orch.chatSessions.getChatSessionDetail(
            ctx.activeOrg.id,
            ctx.user.id,
            targetSessionId,
            afterSeq,
            limit,
            includeSeq
          );
          return sendJsonRpcResult(reply, rpcId, detail);
        }

        if (method === "session.send") {
          const parsedSend = RpcMethodSchemas["session.send"].params.safeParse({
            ...params,
            sessionId: targetSessionId
          });
          if (!parsedSend.success) {
            return sendJsonRpcError(reply, rpcId, -32602, "消息发送参数无效。");
          }
          const sendRes = await orch.chatSessions.sendChatMessage(
            ctx.activeOrg.id,
            { userId: ctx.user.id, displayName: ctx.user.displayName },
            {
              sessionId: targetSessionId,
              content: parsedSend.data.content,
              attachments: parsedSend.data.attachments as AttachmentRef[],
              ...(parsedSend.data.replyToMessageId
                ? { replyToMessageId: parsedSend.data.replyToMessageId }
                : {}),
              ...(parsedSend.data.replyMode
                ? { replyMode: parsedSend.data.replyMode }
                : {}),
              ...(parsedSend.data.replyPreview
                ? { replyPreview: parsedSend.data.replyPreview }
                : {})
            }
          );
          return sendJsonRpcResult(reply, rpcId, sendRes);
        }

        if (method === "session.updateMode") {
          return sendJsonRpcError(
            reply,
            rpcId,
            -32602,
            "即时通讯会话不支持切换模型。"
          );
        }

        if (method === "session.update") {
          if (typeof params.groupId === "string") {
            return sendJsonRpcError(
              reply,
              rpcId,
              -32602,
              "即时通讯会话不支持加入会话分组。"
            );
          }
          const updatedSummary = await orch.chatSessions.updateChatSessionMetadata(
            ctx.activeOrg.id,
            { userId: ctx.user.id },
            targetSessionId,
            {
              title: typeof params.title === "string" ? params.title : undefined,
              isUnread: typeof params.isUnread === "boolean" ? params.isUnread : undefined,
              isPinned: typeof params.isPinned === "boolean" ? params.isPinned : undefined,
              isArchived: typeof params.isArchived === "boolean" ? params.isArchived : undefined,
              isMuted: typeof params.isMuted === "boolean" ? params.isMuted : undefined
            }
          );
          return sendJsonRpcResult(reply, rpcId, updatedSummary);
        }

        if (method === "session.export") {
          const detail = await orch.chatSessions.getChatSessionDetailForExport(
            ctx.activeOrg.id,
            ctx.user.id,
            targetSessionId
          );
          const format: SessionExportFormat = params.format === "json" ? "json" : "markdown";
          return sendJsonRpcResult(reply, rpcId, formatSessionExport(detail, format));
        }

        if (method === "workspace.env") {
          return sendJsonRpcResult(reply, rpcId, {
            mode: "sandbox",
            hostLabel: "云端沙箱",
            platform: "linux-container",
            workspaceRoots: [],
            activeRoot: "",
            isGitRepo: false,
            vncAvailable: false
          });
        }

        if (method === "workspace.previewFile") {
          const preview = await orch.chatSessions.previewChatSessionFile(
            ctx.activeOrg.id,
            ctx.user.id,
            {
              sessionId: targetSessionId,
              path: typeof params.path === "string" ? params.path : "",
              maxLines: typeof params.maxLines === "number" ? params.maxLines : undefined,
              maxBytes: typeof params.maxBytes === "number" ? params.maxBytes : undefined
            }
          );
          return sendJsonRpcResult(reply, rpcId, preview);
        }

        if (method === "workspace.readFile") {
          const readRes = await orch.chatSessions.readChatSessionFile(
            ctx.activeOrg.id,
            ctx.user.id,
            {
              sessionId: targetSessionId,
              path: typeof params.path === "string" ? params.path : "",
              encoding: params.encoding === "utf8" ? "utf8" : "base64"
            }
          );
          return sendJsonRpcResult(reply, rpcId, readRes);
        }

        if (method === "trace.listRuns") {
          return sendJsonRpcResult(reply, rpcId, { runs: [] });
        }

        if (method === "workspace.searchFiles") {
          return sendJsonRpcResult(reply, rpcId, { paths: [], truncated: false });
        }

        if (READONLY_EMPTY_LIST_METHODS.has(method)) {
          return sendJsonRpcResult(reply, rpcId, []);
        }

        if (method === "session.abort") {
          const abortRes = await orch.abortChatSession(
            ctx.activeOrg.id,
            { userId: ctx.user.id },
            {
              sessionId: targetSessionId,
              botId: typeof params.botId === "string" ? params.botId : undefined,
              ticketId: typeof params.ticketId === "string" ? params.ticketId : undefined
            }
          );
          return sendJsonRpcResult(reply, rpcId, abortRes);
        }

        if (method === "session.steer") {
          return sendJsonRpcResult(reply, rpcId, {
            steerId: "",
            queued: false
          });
        }

        return sendJsonRpcError(reply, rpcId, -32602, "当前即时通讯会话不支持该操作。");
      } catch (err) {
        return sendRpcException(reply, rpcId, err);
      }
    }

    // 7. 会话独占隔离空间内执行（每个 sessionId 路由到专属 csp_<sessionId> 实例）
    try {
      await deps.cloudSessionSpaceService.assertSessionAccess(targetSessionId, {
        userId: ctx.user.id,
        orgId: ctx.activeOrg.id,
        allowAdminInOrg: true,
        isAdmin
      });
    } catch (err) {
      if (err instanceof HttpError && err.code === "SESSION_NOT_FOUND") {
        return sendJsonRpcError(reply, rpcId, -32000, err.message);
      }
      throw err;
    }

    // 仅更新中控台账元数据（标题/未读/置顶/归档/分组）且目标空间当前已停止时，直接更新中控表，不唤醒休眠容器
    if (method === "session.update") {
      const metadataOnlyKeys = new Set([
        "sessionId",
        "title",
        "isUnread",
        "isPinned",
        "isArchived",
        "groupId"
      ]);
      const isMetadataOnlyPatch = Object.keys(params).every((k) => metadataOnlyKeys.has(k));
      if (isMetadataOnlyPatch) {
        const runningEndpoint = await deps.cloudSessionSpaceService
          .getRunningSessionSpaceEndpoint(targetSessionId)
          .catch(() => null);
        if (!runningEndpoint) {
          try {
            const updatedMeta = await deps.cloudSessionSpaceService.updateCloudSessionMetadata(
              targetSessionId,
              {
                title: typeof params.title === "string" ? params.title : undefined,
                isUnread: typeof params.isUnread === "boolean" ? params.isUnread : undefined,
                isPinned: typeof params.isPinned === "boolean" ? params.isPinned : undefined,
                isArchived: typeof params.isArchived === "boolean" ? params.isArchived : undefined,
                groupId:
                  params.groupId === null || typeof params.groupId === "string"
                    ? (params.groupId as string | null)
                    : undefined
              },
              { userId: ctx.user.id, orgId: ctx.activeOrg.id }
            );
            return sendJsonRpcResult(reply, rpcId, updatedMeta);
          } catch (err) {
            return sendRpcException(reply, rpcId, err);
          }
        }
      }
    }

    // 7a. 休眠态只读懒加载拦截：查看历史会话、只读探测与离线导出绝不自动唤醒已停止的沙箱容器
    const explicitWake = params.wake === true;
    const isLazyDormantEligible =
      (method === "session.get" && !explicitWake) ||
      (method === "workspace.tree" && !explicitWake) ||
      (method === "workspace.searchFiles" && !explicitWake) ||
      method === "workspace.env" ||
      method === "trace.listRuns" ||
      method === "trace.stats" ||
      method === "workspace.storageStats" ||
      method === "workspace.contextPreview" ||
      method === "session.export" ||
      DORMANT_READONLY_EMPTY_LIST_METHODS.has(method);

    if (isLazyDormantEligible) {
      const runningEndpoint = await deps.cloudSessionSpaceService
        .getRunningSessionSpaceEndpoint(targetSessionId)
        .catch(() => null);
      if (!runningEndpoint) {
        try {
          if (method === "session.get") {
            const afterSeq =
              typeof params.afterSeq === "number" && Number.isFinite(params.afterSeq)
                ? Math.max(0, Math.floor(params.afterSeq))
                : 0;
            const dormantDetail = await deps.cloudSessionSpaceService.getDormantSessionDetail(
              targetSessionId,
              { afterSeq }
            );
            if (!dormantDetail.session.isEphemeral) {
              await deps.cloudSessionSpaceService
                .recordLastActiveSessionId(ctx.activeOrg.id, ctx.user.id, targetSessionId)
                .catch(() => {});
            }
            const serialized = JSON.stringify({
              jsonrpc: "2.0",
              id: rpcId,
              result: dormantDetail
            });
            return reply
              .status(200)
              .type("application/json")
              .send(rewriteVncUrls(serialized, req, targetSessionId));
          }
          if (method === "session.export") {
            const hasSnap = await deps.cloudSessionSpaceService
              .hasSessionDetailSnapshot(targetSessionId)
              .catch(() => false);
            if (hasSnap) {
              const dormantDetail = await deps.cloudSessionSpaceService.getDormantSessionDetail(
                targetSessionId,
                { afterSeq: 0 }
              );
              const format: SessionExportFormat = params.format === "json" ? "json" : "markdown";
              return sendJsonRpcResult(reply, rpcId, formatSessionExport(dormantDetail, format));
            }
          } else if (method === "workspace.env") {
            const row = await deps.cloudSessionSpaceService
              .getSessionRowOrThrow(targetSessionId)
              .catch(() => null);
            return sendJsonRpcResult(
              reply,
              rpcId,
              buildDormantCloudEnvironment(row?.sandbox_id ?? null)
            );
          } else if (method === "workspace.tree") {
            return sendJsonRpcResult(reply, rpcId, []);
          } else if (method === "workspace.searchFiles") {
            return sendJsonRpcResult(reply, rpcId, { paths: [], truncated: false });
          } else if (method === "trace.listRuns") {
            return sendJsonRpcResult(reply, rpcId, { runs: [] });
          } else if (method === "trace.stats") {
            return sendJsonRpcResult(reply, rpcId, {
              totalRuns: 0,
              totalSpans: 0,
              payloadBytes: 0,
              dbBytes: 0
            });
          } else if (method === "workspace.storageStats") {
            return sendJsonRpcResult(reply, rpcId, {
              totalBytes: 0,
              workspaceBytes: 0,
              dataBytes: 0,
              dbBytes: 0,
              attachmentsBytes: 0,
              sessionCount: 0
            });
          } else if (method === "workspace.contextPreview") {
            const snapshot = await buildCloudContextPreviewResult(
              ctx.activeOrg.id,
              ctx.user.id,
              params
            );
            return sendJsonRpcResult(reply, rpcId, snapshot);
          } else if (DORMANT_READONLY_EMPTY_LIST_METHODS.has(method)) {
            return sendJsonRpcResult(reply, rpcId, []);
          }
        } catch (err) {
          return sendRpcException(reply, rpcId, err);
        }
      }
    }

    let endpoint: SandboxEndpointInfo;
    try {
      endpoint = await deps.cloudSessionSpaceService.ensureSessionSpaceRunning(targetSessionId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return sendJsonRpcError(reply, rpcId, -32000, msg);
    }

    const runtimeCtxB64 = await buildEncodedRuntimeContext(
      deps,
      ctx.activeOrg.id,
      ctx.user.id,
      targetSessionId,
      req.headers.host,
      proto
    );

    const forwardRpcOnce = async (ep: SandboxEndpointInfo) => {
      const forwardHeaders = buildForwardHeaders(req, runtimeCtxB64, ep.internalToken);
      const res = await fetch(`${ep.serverUrl}/rpc`, {
        method: "POST",
        headers: forwardHeaders,
        body: JSON.stringify(req.body)
      });
      const bodyText = await res.text();
      return { res, bodyText };
    };

    const waitTransition = async (spaceId: string) => {
      await deps.waitForSpaceUpgrade?.(spaceId);
      await deps.waitForSpaceTransition?.(spaceId);
    };

    let upstream: Response;
    let text: string;
    try {
      const first = await forwardRpcOnce(endpoint);
      upstream = first.res;
      text = first.bodyText;
      if (upstream.status === 503 && text.includes("SANDBOX_DRAINING")) {
        await waitTransition(endpoint.workspaceId);
        await new Promise((r) => setTimeout(r, 300));
        endpoint = await deps.cloudSessionSpaceService.ensureSessionSpaceRunning(targetSessionId);
        const retry = await forwardRpcOnce(endpoint);
        upstream = retry.res;
        text = retry.bodyText;
      }
    } catch (firstErr) {
      // 若恰好撞上空闲沙箱平滑换镜重建或闲置停机过渡窗口，等待完成后透明重试唤醒一次
      await waitTransition(endpoint.workspaceId);
      try {
        endpoint = await deps.cloudSessionSpaceService.ensureSessionSpaceRunning(targetSessionId);
        const retry = await forwardRpcOnce(endpoint);
        upstream = retry.res;
        text = retry.bodyText;
      } catch {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
        return sendJsonRpcError(reply, rpcId, -32000, msg || "沙箱连接已中断，请重试。");
      }
    }
    const upstreamOk = upstream.ok;
    const upstreamStatus = upstream.status;

    if (upstreamOk) {
      void deps.cloudSessionSpaceService.touchSessionActivity(targetSessionId);
      try {
        if (method === "session.update") {
          const updatedMeta = await deps.cloudSessionSpaceService.updateCloudSessionMetadata(
            targetSessionId,
            {
              title: typeof params.title === "string" ? params.title : undefined,
              isUnread: typeof params.isUnread === "boolean" ? params.isUnread : undefined,
              isPinned: typeof params.isPinned === "boolean" ? params.isPinned : undefined,
              isArchived: typeof params.isArchived === "boolean" ? params.isArchived : undefined,
              groupId:
                params.groupId === null || typeof params.groupId === "string"
                  ? (params.groupId as string | null)
                  : undefined
            },
            { userId: ctx.user.id, orgId: ctx.activeOrg.id }
          );
          const parsed = JSON.parse(text) as { result?: SessionSummary; error?: unknown };
          if (parsed.result) {
            parsed.result = {
              ...parsed.result,
              ...(updatedMeta.groupId ? { groupId: updatedMeta.groupId } : {}),
              workspaceRoot: ""
            };
            if (params.groupId === null) {
              delete parsed.result.groupId;
            }
            text = JSON.stringify(parsed);
          }
        } else if (method === "session.get") {
          const parsed = JSON.parse(text) as {
            result?: SessionDetail;
            error?: unknown;
          };
          if (parsed.result?.session) {
            await deps.cloudSessionSpaceService
              .syncSessionSummaryFromSandbox(targetSessionId, parsed.result.session)
              .catch(() => {});
            const row = await deps.cloudSessionSpaceService
              .getSessionRowOrThrow(targetSessionId)
              .catch(() => null);
            parsed.result.session = {
              ...parsed.result.session,
              workspaceRoot: "",
              ...(row?.group_id ? { groupId: row.group_id } : {})
            };
            parsed.result.spaceStatus = "running";
            delete parsed.result.snapshotUnavailable;
            if (row && !row.is_ephemeral) {
              await deps.cloudSessionSpaceService
                .recordLastActiveSessionId(ctx.activeOrg.id, ctx.user.id, targetSessionId)
                .catch(() => {});
              const isFullDetailQuery =
                (!params.afterSeq || params.afterSeq === 0) && !params.includeSeq;
              if (isFullDetailQuery) {
                await deps.cloudSessionSpaceService
                  .saveSessionDetailSnapshot(targetSessionId, parsed.result)
                  .catch(() => {});
              }
            }
            text = JSON.stringify(parsed);
          }
        } else if (method === "session.send") {
          const parsedSend = JSON.parse(text) as { result?: unknown; error?: unknown };
          if (!parsedSend.error) {
            await Promise.all([
              deps.cloudSessionSpaceService.markSessionRunning(targetSessionId).catch(() => {}),
              deps.cloudSessionSpaceService.recordUserMessageSent(targetSessionId).catch(() => {})
            ]);
          }
          const row = await deps.cloudSessionSpaceService
            .getSessionRowOrThrow(targetSessionId)
            .catch(() => null);
          if (row && !row.is_ephemeral) {
            await deps.cloudSessionSpaceService
              .recordLastActiveSessionId(ctx.activeOrg.id, ctx.user.id, targetSessionId)
              .catch(() => {});
          }
        } else if (method === "session.takeoverControl") {
          const parsed = JSON.parse(text) as {
            result?: {
              sessionId?: string;
              takenOver?: boolean;
              control?: { controlEpoch?: number };
            };
          };
          if (parsed.result?.takenOver && parsed.result.sessionId) {
            await deps.auditService.record({
              orgId: ctx.activeOrg.id,
              actorUserId: ctx.user.id,
              actorEmail: ctx.user.email,
              action: "session.control.takeover",
              targetType: "session",
              targetId: parsed.result.sessionId,
              sourceIp: ctx.sourceIp,
              result: "success",
              detail: {
                sessionId: targetSessionId,
                controlEpoch: parsed.result.control?.controlEpoch ?? null
              }
            });
          }
        } else if (method === "session.resumeTakeover") {
          const parsed = JSON.parse(text) as { result?: { resumed?: boolean }; error?: unknown };
          if (!parsed.error && parsed.result?.resumed) {
            await deps.auditService.record({
              orgId: ctx.activeOrg.id,
              actorUserId: ctx.user.id,
              actorEmail: ctx.user.email,
              action: "session.takeover.resolve",
              targetType: "session",
              targetId: targetSessionId,
              sourceIp: ctx.sourceIp,
              result: "success",
              detail: {
                sessionId: targetSessionId,
                interruptId:
                  typeof params.interruptId === "string" ? params.interruptId : null,
                resolution:
                  typeof params.resolution === "string" ? params.resolution : null
              }
            });
          }
        }
      } catch {
        // 忽略审计或同步解析异常，不阻塞沙箱主流程
      }
    }

    if (upstreamStatus === 503) {
      return sendJsonRpcError(reply, rpcId, -32000, "会话空间已停止或正在关闭，请稍后重试。");
    }

    const rewritten = rewriteVncUrls(text, req, targetSessionId, endpoint.vncWsUrl);
    return reply.status(upstreamStatus).type("application/json").send(rewritten);
  });

  app.post("/upload", { bodyLimit: MAX_UPLOAD_BODY_LIMIT_BYTES }, async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    const isAdmin = ctx.user.platformRole === "platform_admin" || ctx.orgRole === "org_admin";
    const bodyObj = (req.body ?? {}) as { sessionId?: string };
    const sessionId =
      (typeof bodyObj.sessionId === "string" ? bodyObj.sessionId.trim() : "") ||
      (typeof req.headers["x-session-id"] === "string" ? req.headers["x-session-id"].trim() : "");
    if (!sessionId) {
      throw new HttpError(400, "SESSION_REQUIRED", "请先创建或选择会话后再上传附件。");
    }
    if (
      deps.superagentOrchestrator &&
      (await deps.superagentOrchestrator.chatSessions.isManagedChatSession(sessionId))
    ) {
      const uploadBody = (req.body ?? {}) as {
        name?: string;
        contentBase64?: string;
        mimeType?: string;
      };
      if (
        typeof uploadBody.name !== "string" ||
        !uploadBody.name.trim() ||
        typeof uploadBody.contentBase64 !== "string"
      ) {
        throw new HttpError(400, "INVALID_UPLOAD", "缺少上传文件名或文件内容。");
      }
      const attachment = await deps.superagentOrchestrator.chatSessions.uploadChatAttachment(
        ctx.activeOrg.id,
        { userId: ctx.user.id },
        {
          sessionId,
          name: uploadBody.name,
          contentBase64: uploadBody.contentBase64,
          mimeType: typeof uploadBody.mimeType === "string" ? uploadBody.mimeType : undefined
        }
      );
      return reply.status(200).send(attachment);
    }
    await deps.cloudSessionSpaceService.assertSessionAccess(sessionId, {
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id,
      allowAdminInOrg: true,
      isAdmin
    });

    const uploadBody = (req.body ?? {}) as { name?: string; contentBase64?: string };
    if (
      typeof uploadBody.name !== "string" ||
      !uploadBody.name.trim() ||
      typeof uploadBody.contentBase64 !== "string"
    ) {
      throw new HttpError(400, "INVALID_UPLOAD", "缺少上传文件名或文件内容。");
    }
    const decodedBytes = Buffer.from(uploadBody.contentBase64, "base64").byteLength;
    if (decodedBytes === 0) {
      throw new HttpError(400, "INVALID_UPLOAD", "附件内容不能为空。");
    }
    if (decodedBytes > MAX_UPLOAD_ATTACHMENT_BYTES) {
      throw new HttpError(413, "ATTACHMENT_TOO_LARGE", "文件体积超过 100 MB 上限。");
    }

    const endpoint = await deps.cloudSessionSpaceService.ensureSessionSpaceRunning(sessionId);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    const upstream = await fetch(`${endpoint.serverUrl}/upload`, {
      method: "POST",
      headers,
      body: JSON.stringify(req.body)
    });
    if (upstream.ok) {
      void deps.cloudSessionSpaceService.touchSessionActivity(sessionId, { immediate: true });
    }
    const text = await upstream.text();
    try {
      const parsed = JSON.parse(text) as unknown;
      return reply.status(upstream.status).send(parsed);
    } catch {
      return reply.status(upstream.status).send({
        error: text || `文件上传失败（状态码 ${upstream.status}）`
      });
    }
  });

  app.post("/api/bot-avatars", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    if (!deps.superagentOrchestrator) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 服务不可用");
    }
    const body = (req.body ?? {}) as { contentBase64?: unknown; mimeType?: unknown };
    const uploaded = await deps.superagentOrchestrator.botDirectory.uploadBotAvatar(
      ctx.activeOrg.id,
      { userId: ctx.user.id, email: ctx.user.email },
      {
        contentBase64: typeof body.contentBase64 === "string" ? body.contentBase64 : "",
        mimeType: typeof body.mimeType === "string" ? body.mimeType : undefined
      }
    );
    return reply.status(200).send(uploaded);
  });

  app.get("/api/bot-avatars/:avatarId", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    if (!deps.superagentOrchestrator) {
      throw new HttpError(503, "BOT_SERVICE_UNAVAILABLE", "Bot 服务不可用");
    }
    const { avatarId } = req.params as { avatarId: string };
    const asset = await deps.superagentOrchestrator.botDirectory.getBotAvatarAsset(
      ctx.activeOrg.id,
      ctx.user.id,
      avatarId,
      {
        allowOrgAdminOrAuditor:
          ctx.orgRole === "org_admin" ||
          ctx.orgRole === "auditor" ||
          ctx.user.platformRole === "platform_admin"
      }
    );
    reply.header("Content-Type", asset.mimeType);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
    reply.header("Cache-Control", "private, no-store");
    return reply.status(200).send(asset.buffer);
  });

  // 用户级实时聊天系统通知 SSE 流（跨群聊、一对一与 Bot 对话的新消息/点名/跟进结果）
  app.get("/api/me/chat-notifications/stream", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    if (!deps.superagentOrchestrator) {
      throw new HttpError(503, "CHAT_UNAVAILABLE", "实时聊天通知服务暂不可用。");
    }

    req.raw.socket?.setNoDelay?.(true);
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*"
    });
    reply.raw.flushHeaders?.();
    reply.raw.write(": connected\n\n");

    let disposed = false;
    const unsub = deps.superagentOrchestrator.eventStore.subscribeUserNotifications(
      ctx.activeOrg.id,
      ctx.user.id,
      (ev) => {
        if (disposed) return;
        reply.raw.write(`id: ${ev.id}\n`);
        reply.raw.write(`event: chat_notification\n`);
        reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`);
      }
    );

    const heartbeat = setInterval(() => {
      if (!disposed) {
        reply.raw.write(`: heartbeat\n\n`);
      }
    }, 15_000);
    heartbeat.unref?.();

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      clearInterval(heartbeat);
      unsub();
      untrack();
      try {
        reply.raw.end();
      } catch {
        // 忽略关闭流时的异常
      }
    };

    const untrack = deps.connections.track(ctx.user.id, cleanup, {
      kind: "sse",
      authSessionId: ctx.sessionId
    });
    req.raw.on("close", cleanup);
    return reply;
  });

  // 代理 SSE 流，支持 Bearer Token 或一次性 ?ticket=...
  app.get("/events/:sessionId", async (req, reply) => {
    const { sessionId: rawSessionId } = req.params as { sessionId: string };
    const sessionId = rawSessionId?.trim();
    if (!sessionId) {
      throw new HttpError(400, "INVALID_SESSION_ID", "Invalid sessionId.");
    }
    const query = (req.query ?? {}) as { ticket?: string; afterSeq?: string };

    let userId: string;
    let authSessionId: string | undefined;
    let isManagedChat = false;
    if (query.ticket) {
      const consumed = await deps.authService.consumeWsTicket(query.ticket, "sse", undefined, {
        sessionId
      });
      assertTicketMatchesTargetSession(consumed, sessionId);
      userId = consumed.userId;
      authSessionId = consumed.authSessionId;
      isManagedChat = Boolean(
        deps.superagentOrchestrator &&
          (await deps.superagentOrchestrator.chatSessions.isManagedChatSession(sessionId))
      );
      if (isManagedChat && deps.superagentOrchestrator) {
        await deps.superagentOrchestrator.chatSessions.assertChatOrSpaceAccess(sessionId, {
          userId: consumed.userId,
          orgId: consumed.orgId
        });
      }
    } else {
      const ctx = await requireAuth(req, deps.authService);
      const isAdmin = ctx.user.platformRole === "platform_admin" || ctx.orgRole === "org_admin";
      userId = ctx.user.id;
      authSessionId = ctx.sessionId;
      isManagedChat = Boolean(
        deps.superagentOrchestrator &&
          (await deps.superagentOrchestrator.chatSessions.isManagedChatSession(sessionId))
      );
      if (isManagedChat && deps.superagentOrchestrator) {
        await deps.superagentOrchestrator.chatSessions.assertChatOrSpaceAccess(sessionId, {
          userId: ctx.user.id,
          orgId: ctx.activeOrg.id
        });
      } else {
        await deps.cloudSessionSpaceService.assertSessionAccess(sessionId, {
          userId: ctx.user.id,
          orgId: ctx.activeOrg.id,
          allowAdminInOrg: true,
          isAdmin
        });
      }
    }

    if (isManagedChat && deps.superagentOrchestrator) {
      const eventStore = deps.superagentOrchestrator.eventStore;
      const clearedBeforeSeq =
        await deps.superagentOrchestrator.chatSessions.getParticipantClearedBeforeSeq(
          sessionId,
          userId
        );
      const afterNum = Number.parseInt(
        query.afterSeq ?? String(req.headers["last-event-id"] ?? "0"),
        10
      );
      const startAfter = Math.max(
        Number.isFinite(afterNum) ? Math.max(0, afterNum) : 0,
        clearedBeforeSeq
      );
      let disposed = false;
      let replayDone = false;
      let lastSentSeq = startAfter;
      const buffered: HarnessEventEnvelope[] = [];

      req.raw.socket?.setNoDelay?.(true);
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*"
      });
      reply.raw.flushHeaders?.();

      const writeEnv = (env: HarnessEventEnvelope, isReplay: boolean) => {
        const payload = isReplay ? { ...env, replay: true } : env;
        reply.raw.write(`id: ${env.seq}\n`);
        reply.raw.write(`event: harness\n`);
        reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      let revokeSse = () => {};
      const unsub = eventStore.subscribeSessionEvents(
        sessionId,
        userId,
        (env) => {
          if (disposed) return;
          if (!replayDone) {
            buffered.push(env);
            return;
          }
          if (env.seq <= lastSentSeq) return;
          lastSentSeq = env.seq;
          writeEnv(env, false);
        },
        { initialLastSeq: startAfter, onRevoke: () => revokeSse() }
      );
      const heartbeat = setInterval(() => {
        if (!disposed) {
          reply.raw.write(`: heartbeat\n\n`);
        }
      }, 15_000);
      heartbeat.unref?.();

      const cleanupChatSse = () => {
        if (disposed) return;
        disposed = true;
        clearInterval(heartbeat);
        unsub();
        untrack();
        untrackSession();
        try {
          reply.raw.end();
        } catch {
          // ignore
        }
      };
      revokeSse = cleanupChatSse;

      const untrack = deps.connections.track(userId, cleanupChatSse, {
        kind: "sse",
        authSessionId
      });
      const untrackSession =
        deps.connections.trackSession?.(sessionId, cleanupChatSse) ?? (() => {});
      req.raw.on("close", cleanupChatSse);

      const missed = await eventStore.readAfter(sessionId, startAfter, userId, 500, clearedBeforeSeq);
      if (!disposed) {
        for (const env of missed) {
          if (env.seq <= lastSentSeq) continue;
          lastSentSeq = env.seq;
          writeEnv(env, true);
        }
        buffered.sort((a, b) => a.seq - b.seq);
        for (const env of buffered) {
          if (env.seq <= lastSentSeq) continue;
          lastSentSeq = env.seq;
          writeEnv(env, false);
        }
        buffered.length = 0;
        replayDone = true;
      }
      return reply;
    }

    const endpoint = await deps.cloudSessionSpaceService.ensureSessionSpaceRunning(sessionId);
    const afterSeq = query.afterSeq ?? String(req.headers["last-event-id"] ?? "0");
    const controller = new AbortController();
    const untrack = deps.connections.track(userId, () => controller.abort(), {
      kind: "sse",
      authSessionId
    });
    const untrackSession =
      deps.connections.trackSession?.(
        sessionId,
        (opts) => {
          if (opts?.code === WS_CLOSE_CODE_SPACE_IDLE_STOPPED && !reply.raw.writableEnded) {
            try {
              reply.raw.write('event: space_idle\ndata: {"reason":"idle_stopped"}\n\n');
            } catch {
              // ignore write error
            }
          }
          controller.abort();
        },
        { kind: "sse" }
      ) ?? (() => {});
    const releaseSse = () => {
      untrack();
      untrackSession();
    };
    req.raw.on("close", () => {
      releaseSse();
      controller.abort();
    });

    const headers: Record<string, string> = {};
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }

    const upstream = await fetch(
      `${endpoint.serverUrl}/events/${sessionId}?afterSeq=${encodeURIComponent(afterSeq)}`,
      { signal: controller.signal, headers }
    );

    req.raw.socket?.setNoDelay?.(true);
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*"
    });
    reply.raw.flushHeaders?.();

    const reader = upstream.body?.getReader();
    if (!reader) {
      releaseSse();
      return reply;
    }
    const decoder = new TextDecoder();
    let sseBuffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        const lastNewline = sseBuffer.lastIndexOf("\n");
        if (lastNewline >= 0) {
          const completeChunk = sseBuffer.slice(0, lastNewline + 1);
          sseBuffer = sseBuffer.slice(lastNewline + 1);
          reply.raw.write(rewriteVncUrls(completeChunk, req, sessionId, endpoint.vncWsUrl));
        }
      }
      const tail = decoder.decode();
      if (tail) {
        sseBuffer += tail;
      }
      if (sseBuffer) {
        reply.raw.write(rewriteVncUrls(sseBuffer, req, sessionId, endpoint.vncWsUrl));
      }
    } catch {
      // 流已关闭或被主动吊销断开
    } finally {
      releaseSse();
    }
    return reply;
  });

  // WebSocket 多路复用 RPC 与事件流代理（在握手阶段 preValidation 强制校验一次性 ticket 并按 sessionId 唤醒对应隔离空间）
  app.get(
    "/ws",
    {
      websocket: true,
      preValidation: async (req) => {
        const query = (req.query ?? {}) as { ticket?: string };
        if (!query.ticket) {
          throw new HttpError(401, "MISSING_WS_TICKET", "Missing one-time WebSocket ticket.");
        }
        const consumed = await deps.authService.consumeWsTicket(query.ticket, "ws");
        (req as FastifyRequest & { consumedTicket?: typeof consumed }).consumedTicket = consumed;
      }
    },
    async (clientSocket, req) => {
      const consumed = (
        req as FastifyRequest & {
          consumedTicket?: {
            userId: string;
            orgId: string;
            workspaceId?: string;
            sessionId?: string;
            authSessionId?: string;
          };
        }
      ).consumedTicket;
      const targetSessionId = consumed?.sessionId || consumed?.workspaceId;
      if (!consumed || !targetSessionId) {
        clientSocket.close(4401, "Unauthorized");
        return;
      }

      // 必须在任何异步 await（如沙箱唤醒/健康检查）前同步挂载客户端消息与断开监听
      const pendingMsgs: string[] = [];
      let upstreamWs: WebSocket | null = null;
      let clientClosed = false;
      let cleanedUp = false;
      let untrack: () => void = () => {};
      let untrackSession: () => void = () => {};

      const cleanup = (closeCode?: number, closeReason?: string) => {
        if (cleanedUp) return;
        cleanedUp = true;
        untrack();
        untrackSession();
        if (upstreamWs) {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.close();
          } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
            upstreamWs.terminate();
          }
        }
        if (clientSocket.readyState === 1) {
          if (closeCode) {
            clientSocket.close(closeCode, closeReason);
          } else {
            clientSocket.close();
          }
        }
      };
      untrack = deps.connections.track(consumed.userId, () => cleanup(), {
        kind: "ws",
        authSessionId: consumed.authSessionId,
        onRestart: () => cleanup(1012, "Service restarting")
      });
      untrackSession =
        deps.connections.trackSession?.(
          targetSessionId,
          (opts) => {
            clientClosed = true;
            cleanup(opts?.code ?? 4404, opts?.reason ?? "Session deleted");
          },
          { kind: "ws" }
        ) ?? (() => {});

      clientSocket.on("message", (buf) => {
        const msg = buf.toString();
        const frameCheck = validateCloudWsClientFrame(msg, targetSessionId);
        if (!frameCheck.allowed) {
          if (clientSocket.readyState === 1) {
            clientSocket.send(frameCheck.responsePayload);
          }
          return;
        }
        if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
          upstreamWs.send(msg);
        } else {
          pendingMsgs.push(msg);
        }
      });
      clientSocket.on("close", () => {
        clientClosed = true;
        cleanup();
      });
      clientSocket.on("error", () => {
        clientClosed = true;
        cleanup();
      });

      if (
        deps.superagentOrchestrator &&
        (await deps.superagentOrchestrator.chatSessions.isManagedChatSession(targetSessionId))
      ) {
        const orch = deps.superagentOrchestrator;
        const subscriptions = new Map<string, () => void>();
        const closeAllSubs = () => {
          for (const fn of subscriptions.values()) {
            fn();
          }
          subscriptions.clear();
        };
        const handleClientWsFrame = async (rawStr: string) => {
          try {
            const msg = JSON.parse(rawStr) as Record<string, unknown>;
            if (msg.type === "unsubscribe" && typeof msg.sessionId === "string") {
              subscriptions.get(msg.sessionId)?.();
              subscriptions.delete(msg.sessionId);
              return;
            }
            if (msg.type === "subscribe" && typeof msg.sessionId === "string") {
              const subSessionId = msg.sessionId;
              await orch.chatSessions.assertChatOrSpaceAccess(subSessionId, {
                userId: consumed.userId,
                orgId: consumed.orgId
              });
              const clearedBeforeSeq = await orch.chatSessions.getParticipantClearedBeforeSeq(
                subSessionId,
                consumed.userId
              );
              const afterSeq = Math.max(
                typeof msg.afterSeq === "number" ? Math.max(0, msg.afterSeq) : 0,
                clearedBeforeSeq
              );
              subscriptions.get(subSessionId)?.();

              let lastSentSeq = afterSeq;
              let replayDone = false;
              let subDisposed = false;
              const buffered: HarnessEventEnvelope[] = [];

              const unsub = orch.eventStore.subscribeSessionEvents(
                subSessionId,
                consumed.userId,
                (env) => {
                  if (subDisposed || clientClosed) return;
                  if (!replayDone) {
                    buffered.push(env);
                    return;
                  }
                  if (env.seq <= lastSentSeq) return;
                  lastSentSeq = env.seq;
                  if (clientSocket.readyState === 1) {
                    clientSocket.send(JSON.stringify({ type: "event", envelope: env }));
                  }
                },
                {
                  initialLastSeq: afterSeq,
                  onRevoke: () => {
                    subDisposed = true;
                    subscriptions.delete(subSessionId);
                  }
                }
              );
              subscriptions.set(subSessionId, () => {
                subDisposed = true;
                unsub();
              });

              const missed = await orch.eventStore.readAfter(
                subSessionId,
                afterSeq,
                consumed.userId,
                500,
                clearedBeforeSeq
              );
              if (subDisposed || clientClosed) return;
              for (const env of missed) {
                if (env.seq <= lastSentSeq) continue;
                lastSentSeq = env.seq;
                if (clientSocket.readyState === 1) {
                  clientSocket.send(
                    JSON.stringify({ type: "event", envelope: { ...env, replay: true } })
                  );
                }
              }
              buffered.sort((a, b) => a.seq - b.seq);
              for (const env of buffered) {
                if (env.seq <= lastSentSeq) continue;
                lastSentSeq = env.seq;
                if (clientSocket.readyState === 1) {
                  clientSocket.send(JSON.stringify({ type: "event", envelope: env }));
                }
              }
              buffered.length = 0;
              replayDone = true;
              if (clientSocket.readyState === 1) {
                clientSocket.send(
                  JSON.stringify({
                    type: "subscribed",
                    sessionId: subSessionId,
                    lastSeq: lastSentSeq
                  })
                );
              }
            }
          } catch {
            // ignore malformed frame
          }
        };

        clientSocket.on("close", closeAllSubs);
        clientSocket.on("error", closeAllSubs);
        while (pendingMsgs.length > 0 && !clientClosed) {
          await handleClientWsFrame(pendingMsgs.shift()!);
        }
        clientSocket.on("message", (buf) => {
          void handleClientWsFrame(buf.toString());
        });
        return;
      }

      let endpoint: SandboxEndpointInfo;
      try {
        endpoint = await deps.cloudSessionSpaceService.ensureSessionSpaceRunning(targetSessionId);
      } catch (err) {
        if (
          err instanceof HttpError &&
          (err.code === "SESSION_NOT_FOUND" || err.statusCode === 404 || err.statusCode === 410)
        ) {
          cleanup(4404, "Session deleted");
          return;
        }
        cleanup();
        return;
      }
      if (clientClosed || clientSocket.readyState !== 1) {
        cleanup();
        return;
      }

      const wsHeaders: Record<string, string> = {};
      if (endpoint.internalToken) {
        wsHeaders["x-harness-internal-token"] = endpoint.internalToken;
      }
      const wsProto =
        typeof req.headers["x-forwarded-proto"] === "string"
          ? req.headers["x-forwarded-proto"]
          : "http";
      const wsRuntimeCtxB64 = await buildEncodedRuntimeContext(
        deps,
        consumed.orgId,
        consumed.userId,
        targetSessionId,
        req.headers.host,
        wsProto
      ).catch(() => "");
      if (wsRuntimeCtxB64) {
        wsHeaders["x-harness-runtime-context"] = wsRuntimeCtxB64;
      }

      try {
        upstreamWs = new WebSocket(`${endpoint.serverUrl.replace(/^http/, "ws")}/ws`, {
          headers: wsHeaders
        });
      } catch {
        cleanup();
        return;
      }

      upstreamWs.on("open", () => {
        while (pendingMsgs.length > 0 && upstreamWs?.readyState === WebSocket.OPEN) {
          upstreamWs.send(pendingMsgs.shift()!);
        }
      });

      upstreamWs.on("message", (buf) => {
        const raw = buf.toString();
        if (clientSocket.readyState === 1) {
          clientSocket.send(rewriteVncUrls(raw, req, targetSessionId, endpoint.vncWsUrl));
        }
        try {
          const frame = JSON.parse(raw) as {
            type?: unknown;
            envelope?: { event?: { type?: unknown } };
          };
          const evType = frame?.type === "event" ? frame.envelope?.event?.type : undefined;
          if (typeof evType === "string" && SNAPSHOT_TRIGGER_EVENT_TYPES.has(evType)) {
            scheduleBackgroundSnapshotCapture(targetSessionId, endpoint);
          }
        } catch {
          // 忽略非 JSON 或格式异常帧
        }
      });

      upstreamWs.on("close", () => cleanup());
      upstreamWs.on("error", () => cleanup());

      if (clientClosed) {
        cleanup();
      }
    }
  );

  // WebSocket Terminal PTY 代理（按 sessionId 唤醒对应隔离空间）
  const registerTerminalProxyRoute = (routePath: string) => {
    app.get(
      routePath,
      {
        websocket: true,
        preValidation: async (req) => {
          const params = req.params as { sessionId?: string; terminalId?: string };
          const query = (req.query ?? {}) as { ticket?: string; terminalId?: string };
          const sessionId = params.sessionId?.trim();
          if (
            !sessionId ||
            sessionId === "." ||
            sessionId === ".." ||
            !/^[a-zA-Z0-9._-]+$/.test(sessionId)
          ) {
            throw new HttpError(400, "INVALID_SESSION_ID", "Invalid sessionId.");
          }
          const rawTerminalId = params.terminalId ?? query.terminalId;
          let terminalId: string | undefined;
          if (rawTerminalId !== undefined && rawTerminalId !== "") {
            const parsedId = TerminalIdSchema.safeParse(rawTerminalId);
            if (!parsedId.success) {
              throw new HttpError(400, "INVALID_TERMINAL_ID", "Invalid terminalId.");
            }
            terminalId = parsedId.data;
          }
          if (!query.ticket) {
            throw new HttpError(401, "MISSING_WS_TICKET", "Missing one-time terminal ticket.");
          }
          const consumed = await deps.authService.consumeWsTicket(query.ticket, "terminal", undefined, {
            sessionId,
            terminalId
          });
          assertTicketMatchesTargetSession(consumed, sessionId);
          (req as FastifyRequest & {
            consumedTerminal?: {
              consumed: typeof consumed;
              sessionId: string;
              terminalId?: string;
            };
          }).consumedTerminal = { consumed, sessionId, terminalId };
        }
      },
      async (clientSocket, req) => {
        const terminalMeta = (
          req as FastifyRequest & {
            consumedTerminal?: {
              consumed: {
                userId: string;
                orgId: string;
                workspaceId?: string;
                sessionId?: string;
                authSessionId?: string;
              };
              sessionId: string;
              terminalId?: string;
            };
          }
        ).consumedTerminal;
        if (!terminalMeta) {
          clientSocket.close(4401, "Unauthorized");
          return;
        }
        const { consumed, sessionId, terminalId } = terminalMeta;

        const pendingMsgs: string[] = [];
        let upstreamWs: WebSocket | null = null;
        let clientClosed = false;
        let cleanedUp = false;
        let untrack: () => void = () => {};
        let untrackSession: () => void = () => {};

        const cleanup = (closeCode?: number, closeReason?: string) => {
          if (cleanedUp) return;
          cleanedUp = true;
          untrack();
          untrackSession();
          if (upstreamWs) {
            if (upstreamWs.readyState === WebSocket.OPEN) {
              upstreamWs.close();
            } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
              upstreamWs.terminate();
            }
          }
          if (clientSocket.readyState === 1) {
            if (closeCode) {
              clientSocket.close(closeCode, closeReason);
            } else {
              clientSocket.close();
            }
          }
        };
        untrack = deps.connections.track(consumed.userId, () => cleanup(), {
          kind: "terminal",
          authSessionId: consumed.authSessionId,
          onRestart: () => cleanup(1012, "Service restarting")
        });
        untrackSession =
          deps.connections.trackSession?.(
            sessionId,
            (opts) => {
              clientClosed = true;
              cleanup(opts?.code ?? 4404, opts?.reason ?? "Session deleted");
            },
            { kind: "terminal" }
          ) ?? (() => {});

        clientSocket.on("message", (d) => {
          const msg = d.toString();
          void deps.cloudSessionSpaceService.touchSessionActivity(sessionId);
          if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(msg);
          } else {
            pendingMsgs.push(msg);
          }
        });
        clientSocket.on("close", () => {
          clientClosed = true;
          cleanup();
        });
        clientSocket.on("error", () => {
          clientClosed = true;
          cleanup();
        });

        let endpoint: SandboxEndpointInfo;
        try {
          endpoint = await deps.cloudSessionSpaceService.ensureSessionSpaceRunning(sessionId);
        } catch (err) {
          if (
            err instanceof HttpError &&
            (err.code === "SESSION_NOT_FOUND" || err.statusCode === 404 || err.statusCode === 410)
          ) {
            cleanup(4404, "Session deleted");
            return;
          }
          cleanup();
          return;
        }
        if (clientClosed || clientSocket.readyState !== 1) {
          cleanup();
          return;
        }

        const wsHeaders: Record<string, string> = {};
        if (endpoint.internalToken) {
          wsHeaders["x-harness-internal-token"] = endpoint.internalToken;
        }

        const baseWs = endpoint.serverUrl.replace(/^http/, "ws");
        const targetPath = terminalId
          ? `/ws/terminal/${encodeURIComponent(sessionId)}/${encodeURIComponent(terminalId)}`
          : `/ws/terminal/${encodeURIComponent(sessionId)}`;
        try {
          upstreamWs = new WebSocket(`${baseWs}${targetPath}`, { headers: wsHeaders });
        } catch {
          cleanup();
          return;
        }

        upstreamWs.on("open", () => {
          while (pendingMsgs.length > 0 && upstreamWs?.readyState === WebSocket.OPEN) {
            upstreamWs.send(pendingMsgs.shift()!);
          }
        });
        upstreamWs.on("message", (d) => {
          if (clientSocket.readyState === 1) clientSocket.send(d.toString());
        });
        upstreamWs.on("close", () => cleanup());
        upstreamWs.on("error", () => cleanup());

        if (clientClosed) {
          cleanup();
        }
      }
    );
  };

  registerTerminalProxyRoute("/ws/terminal/:sessionId");
  registerTerminalProxyRoute("/ws/terminal/:sessionId/:terminalId");

  // WebSocket noVNC 远程接管代理（按 sessionId 绑定校验一次性 ticket 并写审计日志）
  app.get(
    "/vnc/:workspaceId",
    {
      websocket: true,
      preValidation: async (req) => {
        const { workspaceId: targetId } = req.params as { workspaceId: string };
        const query = (req.query ?? {}) as { ticket?: string };
        if (!query.ticket) {
          throw new HttpError(401, "MISSING_WS_TICKET", "Missing one-time VNC ticket.");
        }
        const consumed = await deps.authService.consumeWsTicket(query.ticket, "vnc", undefined, {
          sessionId: targetId
        });
        assertTicketMatchesTargetSession(
          consumed,
          targetId,
          "Ticket is not valid for this session space."
        );
        (req as FastifyRequest & { consumedTicket?: typeof consumed }).consumedTicket = consumed;
      }
    },
    async (clientSocket, req) => {
      const { workspaceId: targetId } = req.params as { workspaceId: string };
      const consumed = (
        req as FastifyRequest & {
          consumedTicket?: {
            userId: string;
            orgId: string;
            workspaceId?: string;
            sessionId?: string;
            authSessionId?: string;
          };
        }
      ).consumedTicket;
      if (!consumed) {
        clientSocket.close(4401, "Unauthorized");
        return;
      }

      const pendingClientFrames: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
      let upstreamVnc: WebSocket | null = null;
      let clientClosed = false;
      let cleanedUp = false;
      let untrack: () => void = () => {};
      let untrackSession: () => void = () => {};

      const cleanup = (closeCode?: number, closeReason?: string) => {
        if (cleanedUp) return;
        cleanedUp = true;
        untrack();
        untrackSession();
        if (upstreamVnc) {
          try {
            if (upstreamVnc.readyState === WebSocket.OPEN) {
              upstreamVnc.close();
            } else if (upstreamVnc.readyState === WebSocket.CONNECTING) {
              upstreamVnc.terminate();
            }
          } catch {
            // 忽略上游 VNC 连接关闭过程中的状态竞争异常
          }
        }
        if (clientSocket.readyState === 1) {
          try {
            if (typeof closeCode === "number") {
              clientSocket.close(closeCode, closeReason);
            } else {
              clientSocket.close();
            }
          } catch {
            // 忽略客户端 WebSocket 关闭过程中的异常
          }
        }
      };
      untrack = deps.connections.track(consumed.userId, () => cleanup(), {
        kind: "vnc",
        authSessionId: consumed.authSessionId,
        onRestart: () => cleanup(1012, "Service restarting")
      });
      untrackSession =
        deps.connections.trackSession?.(
          targetId,
          (opts) => {
            clientClosed = true;
            cleanup(opts?.code ?? 4404, opts?.reason ?? "Session deleted");
          },
          { kind: "vnc" }
        ) ?? (() => {});

      clientSocket.on("message", (data, isBinary) => {
        void deps.cloudSessionSpaceService.touchSessionActivity(targetId);
        if (upstreamVnc && upstreamVnc.readyState === WebSocket.OPEN) {
          upstreamVnc.send(data, { binary: isBinary });
        } else if (!clientClosed) {
          pendingClientFrames.push({ data, isBinary });
        }
      });
      clientSocket.on("close", () => {
        clientClosed = true;
        cleanup();
      });
      clientSocket.on("error", () => {
        clientClosed = true;
        cleanup();
      });

      try {
        await deps.auditService.record({
          orgId: consumed.orgId,
          actorUserId: consumed.userId,
          action: "vnc.takeover.connect",
          targetType: "session",
          targetId,
          sourceIp: extractClientIp(req),
          result: "success"
        });
      } catch {
        // 审计写入异常不阻断后续连接
      }

      let targetVncWsUrl = "";
      let targetVncSlotToken = "";
      if (deps.browserPoolService?.enabled) {
        const poolLease =
          (await deps.browserPoolService
            .getActiveLeaseForScope(consumed.orgId, "session_space", targetId)
            .catch(() => null)) ??
          (await deps.browserPoolService
            .getActiveLeaseForScope(consumed.orgId, "user_workspace", targetId)
            .catch(() => null));
        if (poolLease?.slot_vnc_ws_url) {
          try {
            targetVncSlotToken = deps.browserPoolService.getDecryptedSlotToken(poolLease);
            targetVncWsUrl = poolLease.slot_vnc_ws_url;
          } catch {
            cleanup();
            return;
          }
        }
      }
      if (!targetVncWsUrl) {
        let endpoint: SandboxEndpointInfo;
        try {
          endpoint = await deps.cloudSessionSpaceService.ensureSessionSpaceRunning(targetId);
        } catch {
          cleanup();
          return;
        }
        targetVncWsUrl = endpoint.vncWsUrl;
      }
      if (clientClosed || clientSocket.readyState !== 1 || !targetVncWsUrl) {
        cleanup();
        return;
      }

      try {
        const subprotocols = clientSocket.protocol ? [clientSocket.protocol] : undefined;
        const wsOpts = targetVncSlotToken
          ? { headers: { "x-browser-slot-token": targetVncSlotToken } }
          : undefined;
        upstreamVnc = subprotocols
          ? new WebSocket(targetVncWsUrl, subprotocols, wsOpts)
          : new WebSocket(targetVncWsUrl, wsOpts);
      } catch {
        cleanup();
        return;
      }

      upstreamVnc.on("open", () => {
        while (
          pendingClientFrames.length > 0 &&
          upstreamVnc?.readyState === WebSocket.OPEN
        ) {
          const frame = pendingClientFrames.shift()!;
          upstreamVnc.send(frame.data, { binary: frame.isBinary });
        }
      });
      upstreamVnc.on("message", (data, isBinary) => {
        if (clientSocket.readyState === 1) {
          clientSocket.send(data, { binary: isBinary });
        }
      });
      upstreamVnc.on("close", () => cleanup());
      upstreamVnc.on("error", () => cleanup());

      if (clientClosed) {
        cleanup();
      }
    }
  );
}
