import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  TerminalIdSchema,
  type ManagedRuntimeContext,
  type RoutineDefinition
} from "@tracking-harness/protocol";
import WebSocket from "ws";
import { extractBearerToken, extractClientIp, requireAuth } from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import { sha256Hex } from "../db/crypto.js";
import { HttpError } from "../errors.js";
import type { RoutineScheduler } from "../scheduler.js";
import type { AuditService } from "../services/audit-service.js";
import type { OrgMcpCatalogService } from "../services/org-mcp-catalog-service.js";
import type { ProviderModelService } from "../services/provider-model-service.js";
import type { RuntimeDataService } from "../services/runtime-data-service.js";
import type { WebToolsService } from "../services/web-tools-service.js";
import type { WorkspaceService } from "../services/workspace-service.js";

export interface ActiveConnectionRegistry {
  track(userId: string, cleanup: () => void): () => void;
  disconnectUser(userId: string): void;
  closeAll(): void;
}

export function createConnectionRegistry(): ActiveConnectionRegistry {
  const byUser = new Map<string, Set<() => void>>();
  return {
    track(userId, cleanup) {
      let set = byUser.get(userId);
      if (!set) {
        set = new Set();
        byUser.set(userId, set);
      }
      set.add(cleanup);
      return () => {
        set?.delete(cleanup);
        if (set && set.size === 0) {
          byUser.delete(userId);
        }
      };
    },
    disconnectUser(userId) {
      const set = byUser.get(userId);
      if (!set) return;
      for (const fn of Array.from(set)) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
      byUser.delete(userId);
    },
    closeAll() {
      for (const set of byUser.values()) {
        for (const fn of Array.from(set)) {
          try {
            fn();
          } catch {
            // ignore
          }
        }
      }
      byUser.clear();
    }
  };
}

export interface GatewayProxyDeps {
  authService: AuthService;
  workspaceService: WorkspaceService;
  providerModelService: ProviderModelService;
  orgMcpCatalogService: OrgMcpCatalogService;
  webToolsService: WebToolsService;
  runtimeDataService: RuntimeDataService;
  auditService: AuditService;
  scheduler: RoutineScheduler;
  connections: ActiveConnectionRegistry;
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

async function resolveTargetWorkspaceId(
  req: FastifyRequest,
  workspaceService: WorkspaceService,
  orgId: string,
  user: { id: string; email: string; isAdmin: boolean },
  sourceIp?: string
): Promise<string> {
  const headerWs = req.headers["x-workspace-id"];
  const queryWs = (req.query as { workspaceId?: unknown } | undefined)?.workspaceId;
  const requestedId =
    typeof headerWs === "string" && headerWs.trim()
      ? headerWs.trim()
      : typeof queryWs === "string" && queryWs.trim()
        ? queryWs.trim()
        : undefined;
  if (requestedId) {
    await workspaceService.assertWorkspaceAccess(requestedId, {
      userId: user.id,
      orgId,
      allowAdminInOrg: true,
      isAdmin: user.isAdmin
    });
    return requestedId;
  }
  const def = await workspaceService.ensureDefaultWorkspace(orgId, user, sourceIp);
  return def.id;
}

async function buildEncodedRuntimeContext(
  deps: GatewayProxyDeps,
  orgId: string,
  userId: string,
  workspaceId: string,
  reqHost?: string,
  proto?: string
): Promise<string> {
  const [catalog, mcpCatalog, webTools, llmToken] = await Promise.all([
    deps.providerModelService.getEffectiveCatalog(orgId, userId),
    deps.orgMcpCatalogService.listCatalog(orgId, { enabledOnly: true }),
    deps.webToolsService.getManagedRuntimeConfig(
      orgId,
      deps.resolveWebToolsGatewayUrl(reqHost, proto)
    ),
    deps.authService.issueLlmExecutionToken({ orgId, userId, workspaceId })
  ]);
  const ctx: ManagedRuntimeContext = {
    managed: true,
    allowLocalCustomProviders: false,
    llmGatewayBaseUrl: deps.resolveLlmGatewayUrl(reqHost, proto),
    mcpOAuthGatewayBaseUrl:
      deps.resolveMcpOAuthGatewayUrl?.(reqHost, proto) ??
      deps.resolveLlmGatewayUrl(reqHost, proto).replace(/\/llm$/, "/mcp-oauth"),
    llmToken,
    models: catalog.models,
    defaultModelId: catalog.defaultModelId,
    policy: catalog.policy,
    mcpCatalog,
    webTools
  };
  return Buffer.from(JSON.stringify(ctx), "utf8").toString("base64url");
}

/**
 * 注册受中控强认证保护的执行网关代理路由（/rpc, /upload, /events, /ws, /ws/terminal, /vnc, /webhooks）。
 * 彻底拒绝查询参数或 x-user-id 冒充。
 * @author ding.shichen
 */
export function registerGatewayProxyRoutes(app: FastifyInstance, deps: GatewayProxyDeps): void {
  // 受权触发后台 Routines 的 Webhook 端点（强制校验 webhookSecret 哈希）
  app.post("/webhooks/:routineId", async (req, reply) => {
    const { routineId } = req.params as { routineId: string };
    const providedSecret =
      (typeof req.headers["x-webhook-secret"] === "string"
        ? req.headers["x-webhook-secret"].trim()
        : undefined) || extractBearerToken(req);

    const record = await deps.scheduler.findRoutineRecord(routineId);
    if (!record) {
      return reply.status(404).send({ ok: false, error: `Routine not found: ${routineId}` });
    }
    if (!record.enabled) {
      return reply.status(403).send({ ok: false, error: "Routine is paused or disabled." });
    }
    if (!record.webhookEnabled) {
      return reply.status(403).send({ ok: false, error: "Webhook trigger is disabled for this routine." });
    }
    if (record.webhookSecretHash) {
      if (!providedSecret || sha256Hex(providedSecret) !== record.webhookSecretHash) {
        return reply.status(401).send({ ok: false, error: "Invalid webhook secret." });
      }
    }

    try {
      const triggered = await deps.scheduler.triggerRoutine(routineId, "webhook");
      return { ok: true, ...triggered };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const lower = msg.toLowerCase();
      const statusCode = lower.includes("disabled") || lower.includes("paused") ? 403 : 400;
      return reply.status(statusCode).send({ ok: false, error: msg });
    }
  });

  // 将 JSON-RPC 请求代理到用户所属的持久化沙箱，并在每次调用附带最新托管运行时上下文
  app.post("/rpc", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    const isAdmin = ctx.user.platformRole === "platform_admin" || ctx.orgRole === "org_admin";
    const workspaceId = await resolveTargetWorkspaceId(
      req,
      deps.workspaceService,
      ctx.activeOrg.id,
      { id: ctx.user.id, email: ctx.user.email, isAdmin },
      ctx.sourceIp
    );

    const endpoint = await deps.workspaceService.ensureWorkspaceSandboxRunning(workspaceId);
    const runtimeCtxB64 = await buildEncodedRuntimeContext(
      deps,
      ctx.activeOrg.id,
      ctx.user.id,
      workspaceId,
      req.headers.host,
      typeof req.headers["x-forwarded-proto"] === "string"
        ? req.headers["x-forwarded-proto"]
        : "http"
    );

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "x-harness-runtime-context": runtimeCtxB64
    };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    const clientIdHeader = req.headers["x-harness-client-id"];
    if (typeof clientIdHeader === "string" && clientIdHeader.trim()) {
      headers["x-harness-client-id"] = clientIdHeader.trim().slice(0, 120);
    }
    const deviceLabelHeader = req.headers["x-harness-device-label"];
    if (typeof deviceLabelHeader === "string" && deviceLabelHeader.trim()) {
      headers["x-harness-device-label"] = deviceLabelHeader.trim().slice(0, 240);
    }

    const body = req.body as { method?: string; params?: Record<string, unknown> } | undefined;
    const upstream = await fetch(`${endpoint.serverUrl}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify(req.body)
    });
    const text = await upstream.text();

    if (upstream.ok && body?.method === "session.create") {
      try {
        const parsed = JSON.parse(text) as { result?: { id?: string; isEphemeral?: boolean } };
        if (parsed.result?.isEphemeral && parsed.result.id) {
          await deps.auditService.record({
            orgId: ctx.activeOrg.id,
            actorUserId: ctx.user.id,
            actorEmail: ctx.user.email,
            action: "session.ephemeral.create",
            targetType: "session",
            targetId: parsed.result.id,
            sourceIp: ctx.sourceIp,
            result: "success",
            detail: { workspaceId, ephemeral: true }
          });
        } else if (parsed.result?.id && !parsed.result.isEphemeral) {
          await deps.workspaceService
            .recordLastActiveSessionId(workspaceId, parsed.result.id)
            .catch(() => {});
        }
      } catch {
        // 忽略审计解析异常，不阻塞沙箱主流程
      }
    } else if (upstream.ok && body?.method === "session.delete") {
      try {
        const parsed = JSON.parse(text) as {
          result?: { deleted?: boolean; wasEphemeral?: boolean };
        };
        const targetSessionId =
          typeof body.params?.sessionId === "string" ? body.params.sessionId : undefined;
        if (targetSessionId && parsed.result?.deleted !== false && !parsed.result?.wasEphemeral) {
          await deps.workspaceService
            .clearLastActiveSessionIdIfMatches(workspaceId, targetSessionId)
            .catch(() => {});
        }
        if (parsed.result?.wasEphemeral && targetSessionId) {
          await deps.auditService.record({
            orgId: ctx.activeOrg.id,
            actorUserId: ctx.user.id,
            actorEmail: ctx.user.email,
            action: "session.ephemeral.cleanup",
            targetType: "session",
            targetId: targetSessionId,
            sourceIp: ctx.sourceIp,
            result: "success",
            detail: { workspaceId, ephemeral: true, deleted: Boolean(parsed.result.deleted) }
          });
        }
      } catch {
        // 忽略审计解析异常，不阻塞沙箱主流程
      }
    } else if (upstream.ok && body?.method === "session.takeoverControl") {
      try {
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
              workspaceId,
              controlEpoch: parsed.result.control?.controlEpoch ?? null
            }
          });
        }
      } catch {
        // 忽略审计解析异常，不阻塞沙箱主流程
      }
    } else if (upstream.ok && body?.method === "session.resumeTakeover") {
      try {
        const parsed = JSON.parse(text) as { result?: { resumed?: boolean }; error?: unknown };
        const targetSessionId =
          typeof body.params?.sessionId === "string" ? body.params.sessionId : undefined;
        if (!parsed.error && parsed.result?.resumed && targetSessionId) {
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
              workspaceId,
              interruptId:
                typeof body.params?.interruptId === "string" ? body.params.interruptId : null,
              resolution:
                typeof body.params?.resolution === "string" ? body.params.resolution : null
            }
          });
        }
      } catch {
        // 忽略审计解析异常，不阻塞沙箱主流程
      }
    }

    if (body?.method === "routine.upsert" || body?.method === "routine.delete") {
      try {
        await deps.scheduler.syncWorkspaceRoutines(ctx.activeOrg.id, workspaceId, ctx.user.id);
        const listRes = await fetch(`${endpoint.serverUrl}/rpc`, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: "sync_db", method: "routine.list", params: {} })
        });
        if (listRes.ok) {
          const parsed = (await listRes.json()) as { result?: RoutineDefinition[] };
          if (Array.isArray(parsed.result)) {
            await deps.runtimeDataService.syncWorkspaceRoutinesToDb(
              ctx.activeOrg.id,
              workspaceId,
              ctx.user.id,
              parsed.result
            );
          }
        }
      } catch (err) {
        console.error("[control-plane] Failed to sync workspace routines after RPC:", err);
      }
    }

    const rewritten = rewriteVncUrls(text, req, workspaceId, endpoint.vncWsUrl);
    return reply.status(upstream.status).type("application/json").send(rewritten);
  });

  app.post("/upload", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    const isAdmin = ctx.user.platformRole === "platform_admin" || ctx.orgRole === "org_admin";
    const workspaceId = await resolveTargetWorkspaceId(
      req,
      deps.workspaceService,
      ctx.activeOrg.id,
      { id: ctx.user.id, email: ctx.user.email, isAdmin },
      ctx.sourceIp
    );
    const endpoint = await deps.workspaceService.ensureWorkspaceSandboxRunning(workspaceId);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    const upstream = await fetch(`${endpoint.serverUrl}/upload`, {
      method: "POST",
      headers,
      body: JSON.stringify(req.body)
    });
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

  // 代理 SSE 流，支持 Bearer Token 或一次性 ?ticket=...
  app.get("/events/:sessionId", async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    const query = (req.query ?? {}) as { ticket?: string; afterSeq?: string; workspaceId?: string };

    let userId: string;
    let workspaceId: string;
    if (query.ticket) {
      const consumed = await deps.authService.consumeWsTicket(query.ticket, "sse");
      userId = consumed.userId;
      workspaceId = consumed.workspaceId;
    } else {
      const ctx = await requireAuth(req, deps.authService);
      const isAdmin = ctx.user.platformRole === "platform_admin" || ctx.orgRole === "org_admin";
      userId = ctx.user.id;
      workspaceId = await resolveTargetWorkspaceId(
        req,
        deps.workspaceService,
        ctx.activeOrg.id,
        { id: ctx.user.id, email: ctx.user.email, isAdmin },
        ctx.sourceIp
      );
    }

    const endpoint = await deps.workspaceService.ensureWorkspaceSandboxRunning(workspaceId);
    const afterSeq = query.afterSeq ?? String(req.headers["last-event-id"] ?? "0");
    const controller = new AbortController();
    const untrack = deps.connections.track(userId, () => controller.abort());
    req.raw.on("close", () => {
      untrack();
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
      untrack();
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
          reply.raw.write(rewriteVncUrls(completeChunk, req, workspaceId, endpoint.vncWsUrl));
        }
      }
      const tail = decoder.decode();
      if (tail) {
        sseBuffer += tail;
      }
      if (sseBuffer) {
        reply.raw.write(rewriteVncUrls(sseBuffer, req, workspaceId, endpoint.vncWsUrl));
      }
    } catch {
      // 流已关闭或被主动吊销断开
    } finally {
      untrack();
    }
    return reply;
  });

  // WebSocket 多路复用 RPC 与事件流代理（在握手阶段 preValidation 强制校验一次性 ticket）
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
          consumedTicket?: { userId: string; orgId: string; workspaceId: string };
        }
      ).consumedTicket;
      if (!consumed) {
        clientSocket.close(4401, "Unauthorized");
        return;
      }

      // 必须在任何异步 await（如沙箱唤醒/健康检查）前同步挂载客户端消息与断开监听，
      // 防止浏览器在 socket.onopen 首帧发出的 subscribe 指令在 await 期间被丢弃。
      const pendingMsgs: string[] = [];
      let upstreamWs: WebSocket | null = null;
      let clientClosed = false;
      let untrack: () => void = () => {};

      const cleanup = () => {
        untrack();
        if (
          upstreamWs &&
          (upstreamWs.readyState === WebSocket.OPEN ||
            upstreamWs.readyState === WebSocket.CONNECTING)
        ) {
          upstreamWs.close();
        }
        if (clientSocket.readyState === 1) clientSocket.close();
      };
      untrack = deps.connections.track(consumed.userId, cleanup);

      clientSocket.on("message", (buf) => {
        const msg = buf.toString();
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

      let endpoint: Awaited<ReturnType<WorkspaceService["ensureWorkspaceSandboxRunning"]>>;
      try {
        endpoint = await deps.workspaceService.ensureWorkspaceSandboxRunning(consumed.workspaceId);
      } catch {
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

      upstreamWs = new WebSocket(`${endpoint.serverUrl.replace(/^http/, "ws")}/ws`, {
        headers: wsHeaders
      });

      upstreamWs.on("open", () => {
        while (pendingMsgs.length > 0 && upstreamWs?.readyState === WebSocket.OPEN) {
          upstreamWs.send(pendingMsgs.shift()!);
        }
      });

      upstreamWs.on("message", (buf) => {
        if (clientSocket.readyState === 1) {
          clientSocket.send(
            rewriteVncUrls(buf.toString(), req, consumed.workspaceId, endpoint.vncWsUrl)
          );
        }
      });

      upstreamWs.on("close", cleanup);
      upstreamWs.on("error", cleanup);
    }
  );

  // WebSocket Terminal PTY 代理（支持 /ws/terminal/:sessionId 与 /ws/terminal/:sessionId/:terminalId，强制一次性 ticket 校验）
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
              consumed: { userId: string; orgId: string; workspaceId: string };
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

        const endpoint = await deps.workspaceService.ensureWorkspaceSandboxRunning(consumed.workspaceId);
        const wsHeaders: Record<string, string> = {};
        if (endpoint.internalToken) {
          wsHeaders["x-harness-internal-token"] = endpoint.internalToken;
        }

        const baseWs = endpoint.serverUrl.replace(/^http/, "ws");
        const targetPath = terminalId
          ? `/ws/terminal/${encodeURIComponent(sessionId)}/${encodeURIComponent(terminalId)}`
          : `/ws/terminal/${encodeURIComponent(sessionId)}`;
        const upstreamWs = new WebSocket(`${baseWs}${targetPath}`, { headers: wsHeaders });
        const pendingMsgs: string[] = [];

        const cleanup = () => {
          untrack();
          if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
            upstreamWs.close();
          }
          if (clientSocket.readyState === 1) clientSocket.close();
        };
        const untrack = deps.connections.track(consumed.userId, cleanup);

        upstreamWs.on("open", () => {
          while (pendingMsgs.length > 0) {
            upstreamWs.send(pendingMsgs.shift()!);
          }
        });
        upstreamWs.on("message", (d) => {
          if (clientSocket.readyState === 1) clientSocket.send(d.toString());
        });
        clientSocket.on("message", (d) => {
          const msg = d.toString();
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(msg);
          } else {
            pendingMsgs.push(msg);
          }
        });
        clientSocket.on("close", cleanup);
        upstreamWs.on("close", cleanup);
        upstreamWs.on("error", cleanup);
      }
    );
  };

  registerTerminalProxyRoute("/ws/terminal/:sessionId");
  registerTerminalProxyRoute("/ws/terminal/:sessionId/:terminalId");

  // WebSocket noVNC 远程接管代理（在握手阶段 preValidation 强制校验一次性 ticket 并写审计日志）
  app.get(
    "/vnc/:workspaceId",
    {
      websocket: true,
      preValidation: async (req) => {
        const { workspaceId } = req.params as { workspaceId: string };
        const query = (req.query ?? {}) as { ticket?: string };
        if (!query.ticket) {
          throw new HttpError(401, "MISSING_WS_TICKET", "Missing one-time VNC ticket.");
        }
        const consumed = await deps.authService.consumeWsTicket(query.ticket, "vnc", workspaceId);
        (req as FastifyRequest & { consumedTicket?: typeof consumed }).consumedTicket = consumed;
      }
    },
    async (clientSocket, req) => {
      const { workspaceId } = req.params as { workspaceId: string };
      const consumed = (
        req as FastifyRequest & {
          consumedTicket?: { userId: string; orgId: string; workspaceId: string };
        }
      ).consumedTicket;
      if (!consumed) {
        clientSocket.close(4401, "Unauthorized");
        return;
      }

      // 在任何异步 await（审计写入 / 沙箱唤醒）前同步挂载客户端帧缓冲与断开监听，
      // 防止 noVNC RFB 握手首帧在等待上游连接期间丢失。
      const pendingClientFrames: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
      let upstreamVnc: WebSocket | null = null;
      let clientClosed = false;
      let cleanedUp = false;
      let untrack: () => void = () => {};

      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        untrack();
        if (upstreamVnc) {
          if (upstreamVnc.readyState === WebSocket.OPEN) {
            upstreamVnc.close();
          } else if (upstreamVnc.readyState === WebSocket.CONNECTING) {
            upstreamVnc.terminate();
          }
        }
        if (clientSocket.readyState === 1) clientSocket.close();
      };
      untrack = deps.connections.track(consumed.userId, cleanup);

      clientSocket.on("message", (data, isBinary) => {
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
          targetType: "workspace",
          targetId: workspaceId,
          sourceIp: extractClientIp(req),
          result: "success"
        });
      } catch {
        // 审计写入异常不阻断后续资源清理判定，继续走沙箱连接
      }

      let endpoint: Awaited<ReturnType<WorkspaceService["ensureWorkspaceSandboxRunning"]>>;
      try {
        endpoint = await deps.workspaceService.ensureWorkspaceSandboxRunning(workspaceId);
      } catch {
        cleanup();
        return;
      }
      if (clientClosed || clientSocket.readyState !== 1) {
        cleanup();
        return;
      }

      try {
        const subprotocols = clientSocket.protocol ? [clientSocket.protocol] : undefined;
        upstreamVnc = subprotocols
          ? new WebSocket(endpoint.vncWsUrl, subprotocols)
          : new WebSocket(endpoint.vncWsUrl);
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
      upstreamVnc.on("close", cleanup);
      upstreamVnc.on("error", cleanup);

      // 防止 upstreamVnc 仍处于 CONNECTING 时因等待服务端事件错过 close 状态
      if (clientClosed) {
        cleanup();
      }
    }
  );
}
