import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import WebSocket from "ws";
import { z } from "zod";
import {
  BotBrowserTakeoverResolveInputSchema,
  BrowserLeaseScopeKindSchema,
  type BrowserLeaseScopeKind
} from "@tracking-harness/protocol";
import { requireAuth } from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import type { ControlPlaneDatabase } from "../db/client.js";
import { decryptSecret } from "../db/crypto.js";
import { HttpError } from "../errors.js";
import type { AuditService } from "../services/audit-service.js";
import {
  assertSafeBrowserTargetUrlWithDns,
  type BrowserLeaseRow,
  type BrowserPoolService
} from "../services/browser-pool-manager.js";
import type { SuperagentOrchestrator } from "../superagent/orchestrator.js";
import { verifySuperagentCallbackToken } from "../superagent/types.js";
import type { ActiveConnectionRegistry } from "./gateway-proxy-routes.js";

export interface BrowserPoolRoutesDeps {
  db: ControlPlaneDatabase;
  authService: AuthService;
  auditService: AuditService;
  browserPoolService: BrowserPoolService;
  superagentOrchestrator: SuperagentOrchestrator;
  connections: ActiveConnectionRegistry;
  encryptionKey?: string;
  resolveInternalControlPlaneUrl: (req: FastifyRequest) => string;
  resolvePublicControlPlaneUrl: (req: FastifyRequest) => string;
}

const AcquireLeaseBodySchema = z.object({
  scopeKind: BrowserLeaseScopeKindSchema,
  scopeId: z.string().trim().min(1),
  ticketId: z.string().trim().min(1).optional(),
  sessionId: z.string().trim().min(1).optional()
});

const HeartbeatBodySchema = z.object({
  inTakeover: z.boolean().optional()
});

const OpenTakeoverBodySchema = z.object({
  reason: z.enum(["captcha", "login", "mfa", "manual"]).default("manual"),
  url: z.string().default("about:blank"),
  attentionId: z.string().trim().min(1).optional()
});

const CloseTakeoverBodySchema = z.object({
  resolution: z.enum(["resumed", "aborted"]).default("resumed")
});

function timingSafeEquals(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function extractClientIp(req: FastifyRequest): string | undefined {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0]?.trim();
  }
  return req.ip;
}

/**
 * 注册独立弹性浏览器池内网调度/CDP 代理与用户侧原地接管（noVNC）/登录态管理路由。
 * @author ding.shichen
 */
export function registerBrowserPoolRoutes(
  app: FastifyInstance,
  deps: BrowserPoolRoutesDeps
): void {
  const resolveSandboxCaller = async (
    req: FastifyRequest,
    hint: { scopeKind: BrowserLeaseScopeKind; scopeId: string }
  ): Promise<{
    orgId: string;
    userId: string;
    scopeKind: BrowserLeaseScopeKind;
    scopeId: string;
    isEphemeral?: boolean;
  }> => {
    const callbackToken =
      typeof req.headers["x-superagent-callback-token"] === "string"
        ? req.headers["x-superagent-callback-token"].trim()
        : "";
    const internalToken =
      typeof req.headers["x-harness-internal-token"] === "string"
        ? req.headers["x-harness-internal-token"].trim()
        : "";

    if (hint.scopeKind === "bot" && callbackToken) {
      const botRes = await deps.db.query<{
        id: string;
        org_id: string;
        owner_user_id: string;
        runtime_space_id: string;
      }>("SELECT id, org_id, owner_user_id, runtime_space_id FROM cc_bots WHERE id = $1", [
        hint.scopeId
      ]);
      const bot = botRes.rows[0];
      if (
        bot &&
        verifySuperagentCallbackToken(
          deps.superagentOrchestrator.callbackSecret,
          bot.id,
          callbackToken,
          bot.runtime_space_id
        )
      ) {
        return {
          orgId: bot.org_id,
          userId: bot.owner_user_id,
          scopeKind: "bot",
          scopeId: bot.id
        };
      }
      throw new HttpError(401, "UNAUTHORIZED_BROWSER_CALLER", "Bot 浏览器池回调令牌无效。");
    }

    if (!internalToken) {
      throw new HttpError(401, "UNAUTHORIZED_BROWSER_CALLER", "缺少沙箱内部鉴权令牌。");
    }

    // 1. 尝试按云端会话空间（session_id / space_id）鉴权
    const spaceRes = await deps.db.query<{
      id: string;
      org_id: string;
      owner_user_id: string;
      space_id: string | null;
      is_ephemeral: boolean | null;
      internal_token_encrypted: string | null;
    }>(
      `SELECT id, org_id, owner_user_id, space_id, is_ephemeral, internal_token_encrypted
       FROM cc_cloud_sessions
       WHERE id = $1 OR space_id = $1
       LIMIT 1`,
      [hint.scopeId]
    );
    const space = spaceRes.rows[0];
    if (space?.internal_token_encrypted) {
      try {
        const expected = decryptSecret(space.internal_token_encrypted, deps.encryptionKey);
        if (timingSafeEquals(expected, internalToken)) {
          return {
            orgId: space.org_id,
            userId: space.owner_user_id,
            scopeKind: "session_space",
            scopeId: space.id,
            isEphemeral: Boolean(space.is_ephemeral)
          };
        }
      } catch {
        // continue
      }
    }

    // 2. 尝试按遗留工作区鉴权
    const wsRes = await deps.db.query<{
      id: string;
      org_id: string;
      owner_user_id: string;
      internal_token_encrypted: string;
    }>(
      `SELECT id, org_id, owner_user_id, internal_token_encrypted
       FROM cc_workspaces
       WHERE id = $1
       LIMIT 1`,
      [hint.scopeId]
    );
    const ws = wsRes.rows[0];
    if (ws?.internal_token_encrypted) {
      try {
        const expected = decryptSecret(ws.internal_token_encrypted, deps.encryptionKey);
        if (timingSafeEquals(expected, internalToken)) {
          return {
            orgId: ws.org_id,
            userId: ws.owner_user_id,
            scopeKind: "user_workspace",
            scopeId: ws.id
          };
        }
      } catch {
        // continue
      }
    }

    throw new HttpError(401, "UNAUTHORIZED_BROWSER_CALLER", "沙箱浏览器池内部鉴权失败。");
  };

  const assertLeaseSandboxAccess = async (
    req: FastifyRequest,
    leaseId: string
  ): Promise<BrowserLeaseRow> => {
    const lease = await deps.browserPoolService.getLease(leaseId);
    if (!lease) {
      throw new HttpError(404, "BROWSER_LEASE_NOT_FOUND", "浏览器租约不存在。");
    }
    const caller = await resolveSandboxCaller(req, {
      scopeKind: lease.scope_kind,
      scopeId: lease.scope_id
    });
    if (caller.orgId !== lease.org_id || caller.scopeId !== lease.scope_id) {
      throw new HttpError(403, "BROWSER_LEASE_FORBIDDEN", "无权操作其他作用域的浏览器租约。");
    }
    return lease;
  };

  // --- 内网沙箱浏览器租约 API ---

  app.post("/internal/browser/leases/acquire", async (req, reply) => {
    const parsed = AcquireLeaseBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "浏览器租约请求参数无效。", details: parsed.error.flatten() });
    }
    const caller = await resolveSandboxCaller(req, {
      scopeKind: parsed.data.scopeKind,
      scopeId: parsed.data.scopeId
    });
    // 若 Bot Worker 声明了 ticketId，校验该工单确实归属当前 Bot 且尚未结束，防止伪造绑定他人工单
    // 注意：sa_tickets.ended 为 JSONB（未结束为 NULL，已结束为 { at, by, outcome } 对象），不可使用 `=== true` 比较 (@author ding.shichen)
    if (caller.scopeKind === "bot" && parsed.data.ticketId) {
      const tktRes = await deps.db.query<{ id: string; ended: unknown }>(
        `SELECT id, ended FROM sa_tickets WHERE bot_id = $1 AND id = $2 LIMIT 1`,
        [caller.scopeId, parsed.data.ticketId]
      );
      const tkt = tktRes.rows[0];
      if (!tkt) {
        throw new HttpError(403, "TICKET_NOT_FOUND", "指定的工单不存在或不属于当前 Bot。");
      }
      const isTicketEnded =
        tkt.ended !== null &&
        tkt.ended !== undefined &&
        tkt.ended !== false;
      if (isTicketEnded) {
        throw new HttpError(409, "TICKET_NOT_ACTIVE", "指定工单已结束，无法申请浏览器租约。");
      }
    }
    return deps.browserPoolService.acquireLease({
      orgId: caller.orgId,
      userId: caller.userId,
      scopeKind: caller.scopeKind,
      scopeId: caller.scopeId,
      ticketId: parsed.data.ticketId,
      sessionId: parsed.data.sessionId,
      ephemeral: caller.isEphemeral,
      cdpProxyBaseUrl: deps.resolveInternalControlPlaneUrl(req),
      vncPublicBaseUrl: deps.resolvePublicControlPlaneUrl(req)
    });
  });

  app.post("/internal/browser/leases/:leaseId/heartbeat", async (req) => {
    const { leaseId } = req.params as { leaseId: string };
    await assertLeaseSandboxAccess(req, leaseId);
    const parsed = HeartbeatBodySchema.safeParse(req.body ?? {});
    return deps.browserPoolService.heartbeatLease(
      leaseId,
      parsed.success ? parsed.data.inTakeover === true : false
    );
  });

  app.post("/internal/browser/leases/:leaseId/takeover/open", async (req, reply) => {
    const { leaseId } = req.params as { leaseId: string };
    await assertLeaseSandboxAccess(req, leaseId);
    const parsed = OpenTakeoverBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: "开启接管参数无效。" });
    }
    const safeUrl =
      parsed.data.url && parsed.data.url !== "about:blank"
        ? await assertSafeBrowserTargetUrlWithDns(parsed.data.url)
        : "about:blank";
    return deps.browserPoolService.openTakeover({
      leaseId,
      reason: parsed.data.reason,
      url: safeUrl,
      attentionId: parsed.data.attentionId,
      vncPublicBaseUrl: deps.resolvePublicControlPlaneUrl(req)
    });
  });

  app.post("/internal/browser/leases/:leaseId/takeover/close", async (req) => {
    const { leaseId } = req.params as { leaseId: string };
    await assertLeaseSandboxAccess(req, leaseId);
    const parsed = CloseTakeoverBodySchema.safeParse(req.body ?? {});
    return deps.browserPoolService.closeTakeover({
      leaseId,
      resolution: parsed.success ? parsed.data.resolution : "resumed"
    });
  });

  app.post("/internal/browser/leases/:leaseId/release", async (req) => {
    const { leaseId } = req.params as { leaseId: string };
    await assertLeaseSandboxAccess(req, leaseId);
    return deps.browserPoolService.releaseLease(leaseId, "released");
  });

  // --- 内网受控 CDP WebSocket 代理（附带 Page.navigate SSRF 拦截） ---

  app.get(
    "/internal/browser/leases/:leaseId/cdp",
    {
      websocket: true,
      preValidation: async (req) => {
        const { leaseId } = req.params as { leaseId: string };
        const lease = await assertLeaseSandboxAccess(req, leaseId);
        if (lease.status !== "active" && lease.status !== "takeover") {
          throw new HttpError(410, "BROWSER_LEASE_RELEASED", "浏览器租约已释放或过期。");
        }
        (req as FastifyRequest & { browserLease?: BrowserLeaseRow }).browserLease = lease;
      }
    },
    (clientSocket, req) => {
      const lease = (req as FastifyRequest & { browserLease?: BrowserLeaseRow }).browserLease;
      if (!lease) {
        clientSocket.close(4401, "Unauthorized");
        return;
      }
      const pending: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
      let closed = false;
      let upstream: WebSocket | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        try {
          upstream?.close();
        } catch {
          // ignore
        }
        try {
          if (clientSocket.readyState === 1) clientSocket.close();
        } catch {
          // ignore
        }
      };

      const inspectClientCdpFrame = async (
        data: WebSocket.RawData,
        isBinary: boolean
      ): Promise<string | null> => {
        if (isBinary) return null;
        try {
          const text = typeof data === "string" ? data : data.toString("utf8");
          const msg = JSON.parse(text) as { id?: number; method?: string; params?: { url?: unknown } };
          if (
            msg &&
            typeof msg.method === "string" &&
            (msg.method === "Page.navigate" || msg.method === "Target.createTarget") &&
            typeof msg.params?.url === "string"
          ) {
            try {
              await assertSafeBrowserTargetUrlWithDns(msg.params.url);
            } catch (err) {
              const reason = err instanceof Error ? err.message : "SSRF blocked";
              if (typeof msg.id === "number") {
                return JSON.stringify({
                  id: msg.id,
                  error: { code: -32000, message: reason }
                });
              }
              return JSON.stringify({ error: { code: -32000, message: reason } });
            }
          }
        } catch {
          // 非 JSON 帧放行
        }
        return null;
      };

      // 通过串行 Promise 链确保异步 DNS 校验不打乱 CDP 帧顺序 (@author ding.shichen)
      let inboundChain: Promise<void> = Promise.resolve();
      clientSocket.on("message", (data, isBinary) => {
        inboundChain = inboundChain.then(async () => {
          if (closed) return;
          const blockedError = await inspectClientCdpFrame(data, isBinary);
          if (closed) return;
          if (blockedError) {
            if (clientSocket.readyState === 1) {
              clientSocket.send(blockedError);
            }
            return;
          }
          if (upstream && upstream.readyState === WebSocket.OPEN) {
            upstream.send(data, { binary: isBinary });
          } else if (!closed) {
            pending.push({ data, isBinary });
          }
        });
      });
      clientSocket.on("close", cleanup);
      clientSocket.on("error", cleanup);

      try {
        const slotToken = deps.browserPoolService.getDecryptedSlotToken(lease);
        upstream = new WebSocket(lease.slot_cdp_ws_url, {
          headers: slotToken ? { "x-browser-slot-token": slotToken } : undefined
        });
      } catch {
        cleanup();
        return;
      }
      upstream.on("open", () => {
        while (pending.length > 0 && upstream?.readyState === WebSocket.OPEN) {
          const frame = pending.shift()!;
          upstream.send(frame.data, { binary: frame.isBinary });
        }
      });
      upstream.on("message", (data, isBinary) => {
        if (clientSocket.readyState === 1) {
          clientSocket.send(data, { binary: isBinary });
        }
      });
      upstream.on("close", cleanup);
      upstream.on("error", cleanup);
    }
  );

  const assertUserCanAccessTakeoverLease = async (
    req: FastifyRequest,
    leaseId: string
  ): Promise<{ ctx: Awaited<ReturnType<typeof requireAuth>>; lease: BrowserLeaseRow }> => {
    const ctx = await requireAuth(req, deps.authService);
    const lease = await deps.browserPoolService.getLease(leaseId);
    if (!lease || lease.org_id !== ctx.activeOrg.id) {
      throw new HttpError(404, "BROWSER_LEASE_NOT_FOUND", "浏览器接管会话不存在或已结束。");
    }
    if (lease.status !== "takeover") {
      throw new HttpError(409, "BROWSER_TAKEOVER_NOT_ACTIVE", "该浏览器租约当前未处于人工接管状态。");
    }
    const isAdmin =
      ctx.orgRole === "org_admin" || ctx.user.platformRole === "platform_admin";
    if (lease.scope_kind === "bot") {
      await deps.superagentOrchestrator.assertCanTakeoverBotTicket(
        {
          userId: ctx.user.id,
          orgId: ctx.activeOrg.id,
          orgRole: ctx.orgRole,
          platformRole: ctx.user.platformRole
        },
        lease.scope_id,
        lease.ticket_id
      );
    } else if (!isAdmin && lease.user_id !== ctx.user.id) {
      throw new HttpError(403, "BROWSER_TAKEOVER_FORBIDDEN", "无权接管其他成员的浏览器会话。");
    }
    return { ctx, lease };
  };

  // --- 用户侧接管票据签发、受权接管截图预览与 /vnc/lease/:leaseId 代理 ---

  app.get("/api/browser/leases/:leaseId/takeover-preview", async (req, reply) => {
    const { leaseId } = req.params as { leaseId: string };
    const { ctx, lease } = await assertUserCanAccessTakeoverLease(req, leaseId);
    const dataUrl = await deps.browserPoolService.getTakeoverScreenshot(
      lease.lease_id,
      ctx.activeOrg.id
    );
    reply.header("Cache-Control", "no-store");
    if (!dataUrl) {
      return reply.status(404).send({ error: "当前接管无可用截图预览。" });
    }
    return { dataUrl };
  });

  app.post("/api/browser/leases/:leaseId/vnc-ticket", async (req) => {
    const { leaseId } = req.params as { leaseId: string };
    const { ctx, lease } = await assertUserCanAccessTakeoverLease(req, leaseId);
    if (!lease.slot_vnc_ws_url) {
      throw new HttpError(409, "BROWSER_TAKEOVER_NOT_ACTIVE", "该浏览器租约当前未处于人工接管状态。");
    }

    const issued = await deps.authService.issueWsTicket(ctx, {
      purpose: "vnc",
      sessionId: lease.lease_id
    });
    const publicBase = deps.resolvePublicControlPlaneUrl(req).replace(/\/+$/, "").replace(/^http/i, "ws");
    return {
      ...issued,
      leaseId: lease.lease_id,
      vncUrl: `${publicBase}/vnc/lease/${encodeURIComponent(lease.lease_id)}?ticket=${encodeURIComponent(issued.ticket)}`
    };
  });

  app.get(
    "/vnc/lease/:leaseId",
    {
      websocket: true,
      preValidation: async (req) => {
        const { leaseId } = req.params as { leaseId: string };
        const query = (req.query ?? {}) as { ticket?: string };
        if (!query.ticket) {
          throw new HttpError(401, "MISSING_WS_TICKET", "缺少一次性浏览器接管票据。");
        }
        const consumed = await deps.authService.consumeWsTicket(query.ticket, "vnc", undefined, {
          sessionId: leaseId
        });
        if (consumed.sessionId !== leaseId) {
          throw new HttpError(403, "TICKET_LEASE_MISMATCH", "接管票据与目标浏览器租约不匹配。");
        }
        (req as FastifyRequest & { consumedTicket?: typeof consumed }).consumedTicket = consumed;
      }
    },
    async (clientSocket, req) => {
      const { leaseId } = req.params as { leaseId: string };
      const consumed = (
        req as FastifyRequest & {
          consumedTicket?: { userId: string; orgId: string; sessionId?: string };
        }
      ).consumedTicket;
      if (!consumed) {
        clientSocket.close(4401, "Unauthorized");
        return;
      }

      const lease = await deps.browserPoolService.getLease(leaseId);
      if (
        !lease ||
        lease.org_id !== consumed.orgId ||
        lease.status !== "takeover" ||
        !lease.slot_vnc_ws_url
      ) {
        clientSocket.close(4404, "Browser takeover unavailable");
        return;
      }

      const pendingFrames: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
      let upstreamVnc: WebSocket | null = null;
      let closed = false;
      let untrack = () => {};

      const cleanup = (code?: number, reason?: string) => {
        if (closed) return;
        closed = true;
        untrack();
        if (upstreamVnc) {
          try {
            if (upstreamVnc.readyState === WebSocket.OPEN) upstreamVnc.close();
            else if (upstreamVnc.readyState === WebSocket.CONNECTING) upstreamVnc.terminate();
          } catch {
            // ignore
          }
        }
        if (clientSocket.readyState === 1) {
          try {
            if (typeof code === "number") clientSocket.close(code, reason);
            else clientSocket.close();
          } catch {
            // ignore
          }
        }
      };

      untrack = deps.connections.track(consumed.userId, () => cleanup(), {
        kind: "vnc",
        onRestart: () => cleanup(1012, "Service restarting")
      });

      clientSocket.on("message", (data, isBinary) => {
        if (upstreamVnc && upstreamVnc.readyState === WebSocket.OPEN) {
          upstreamVnc.send(data, { binary: isBinary });
        } else if (!closed) {
          pendingFrames.push({ data, isBinary });
        }
      });
      clientSocket.on("close", () => cleanup());
      clientSocket.on("error", () => cleanup());

      await deps.auditService
        .record({
          orgId: consumed.orgId,
          actorUserId: consumed.userId,
          action: "vnc.lease_takeover.connect",
          targetType: "browser_lease",
          targetId: leaseId,
          sourceIp: extractClientIp(req),
          result: "success"
        })
        .catch(() => {});

      try {
        const slotToken = deps.browserPoolService.getDecryptedSlotToken(lease);
        const wsOpts = slotToken ? { headers: { "x-browser-slot-token": slotToken } } : undefined;
        const subprotocols = clientSocket.protocol ? [clientSocket.protocol] : undefined;
        upstreamVnc = subprotocols
          ? new WebSocket(lease.slot_vnc_ws_url, subprotocols, wsOpts)
          : new WebSocket(lease.slot_vnc_ws_url, wsOpts);
      } catch {
        cleanup(4502, "Failed to connect browser slot");
        return;
      }

      upstreamVnc.on("open", () => {
        while (pendingFrames.length > 0 && upstreamVnc?.readyState === WebSocket.OPEN) {
          const frame = pendingFrames.shift()!;
          upstreamVnc.send(frame.data, { binary: frame.isBinary });
        }
      });
      upstreamVnc.on("message", (data, isBinary) => {
        if (clientSocket.readyState === 1) {
          clientSocket.send(data, { binary: isBinary });
        }
      });
      upstreamVnc.on("close", () => cleanup());
      upstreamVnc.on("error", () => cleanup(4502, "Browser slot disconnected"));
    }
  );

  // --- Bot 人工接管结果提交与持久化登录态管理 ---

  app.post("/api/bots/:botId/tickets/:ticketId/takeover/resolve", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    const { botId, ticketId } = req.params as { botId: string; ticketId: string };
    const parsed = BotBrowserTakeoverResolveInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: "提交接管结果参数无效。", details: parsed.error.flatten() });
    }
    return deps.superagentOrchestrator.resolveBotBrowserTakeover(
      {
        userId: ctx.user.id,
        email: ctx.user.email,
        orgId: ctx.activeOrg.id,
        orgRole: ctx.orgRole,
        platformRole: ctx.user.platformRole,
        sourceIp: extractClientIp(req)
      },
      botId,
      ticketId,
      parsed.data
    );
  });

  app.get("/api/bots/:botId/browser-profile", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { botId } = req.params as { botId: string };
    const botRes = await deps.db.query<{ id: string; org_id: string; owner_user_id: string }>(
      "SELECT id, org_id, owner_user_id FROM cc_bots WHERE id = $1",
      [botId]
    );
    const bot = botRes.rows[0];
    if (!bot || bot.org_id !== ctx.activeOrg.id) {
      throw new HttpError(404, "BOT_NOT_FOUND", "Bot 不存在。");
    }
    return deps.browserPoolService.getProfileSummary(ctx.activeOrg.id, "bot", bot.id);
  });

  app.delete("/api/bots/:botId/browser-profile", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { botId } = req.params as { botId: string };
    const botRes = await deps.db.query<{ id: string; org_id: string; owner_user_id: string }>(
      "SELECT id, org_id, owner_user_id FROM cc_bots WHERE id = $1",
      [botId]
    );
    const bot = botRes.rows[0];
    if (!bot || bot.org_id !== ctx.activeOrg.id) {
      throw new HttpError(404, "BOT_NOT_FOUND", "Bot 不存在。");
    }
    const isAdmin =
      ctx.orgRole === "org_admin" || ctx.user.platformRole === "platform_admin";
    if (!isAdmin && bot.owner_user_id !== ctx.user.id) {
      throw new HttpError(403, "BOT_PROFILE_FORBIDDEN", "仅 Bot 创建者或组织管理员可清除浏览器登录态。");
    }
    return deps.browserPoolService.clearProfile(ctx.activeOrg.id, "bot", bot.id, {
      userId: ctx.user.id,
      email: ctx.user.email,
      sourceIp: extractClientIp(req)
    });
  });
}
