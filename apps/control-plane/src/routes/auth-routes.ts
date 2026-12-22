import type { FastifyInstance } from "fastify";
import {
  AuthBootstrapRequestSchema,
  AuthLoginRequestSchema,
  AuthRefreshRequestSchema,
  SsoAuthorizeRequestSchema,
  SsoExchangeRequestSchema,
  WsTicketRequestSchema
} from "@tracking-harness/protocol";
import { extractClientIp, extractRequestProto, requireAuth } from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import type { AuthRateLimiter } from "../auth/rate-limiter.js";
import { hasPaginatedQuery, parsePaginationParams } from "../db/pagination.js";
import { HttpError } from "../errors.js";
import type { AuditService } from "../services/audit-service.js";
import type { CloudSessionSpaceService } from "../services/cloud-session-space-service.js";
import type { WorkspaceService } from "../services/workspace-service.js";

export interface AuthRoutesDeps {
  authService: AuthService;
  workspaceService: WorkspaceService;
  cloudSessionSpaceService: CloudSessionSpaceService;
  auditService?: AuditService;
  rateLimiter?: AuthRateLimiter;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): void {
  const recordRateLimited = async (
    action: string,
    sourceIp: string | undefined,
    err: HttpError,
    extra: { actorEmail?: string; detail?: Record<string, unknown> } = {}
  ): Promise<void> => {
    await deps.auditService
      ?.record({
        actorEmail: extra.actorEmail,
        action,
        targetType: "auth",
        sourceIp,
        result: "denied",
        detail: {
          reason: "rate_limited",
          ...(err.details as Record<string, unknown> | undefined),
          ...(extra.detail ?? {})
        }
      })
      .catch(() => {});
  };

  app.get("/api/auth/status", async (req) => {
    return deps.authService.getStatus({
      host: req.headers.host,
      proto: extractRequestProto(req)
    });
  });

  app.post("/api/auth/sso/authorize", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = SsoAuthorizeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid SSO authorize payload.", parsed.error.flatten());
    }
    return deps.authService.createSsoAuthCode(ctx, parsed.data, {
      host: req.headers.host,
      proto: extractRequestProto(req)
    });
  });

  app.post("/api/auth/sso/exchange", async (req) => {
    const sourceIp = extractClientIp(req);
    if (deps.rateLimiter) {
      try {
        deps.rateLimiter.consumeWindow(
          `sso-exchange:ip:${sourceIp ?? "unknown"}`,
          deps.rateLimiter.policies.ssoExchangeIp,
          "SSO 授权码换票过于频繁，请稍后重试。"
        );
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 429) {
          await recordRateLimited("auth.sso.exchange", sourceIp, err);
        }
        throw err;
      }
    }
    const parsed = SsoExchangeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid SSO exchange payload.", parsed.error.flatten());
    }
    const tokens = await deps.authService.exchangeSsoAuthCode(parsed.data, {
      sourceIp,
      userAgent: req.headers["user-agent"]
    });
    return tokens;
  });

  app.post("/api/auth/bootstrap", async (req, reply) => {
    const parsed = AuthBootstrapRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid bootstrap payload.", parsed.error.flatten());
    }
    const tokens = await deps.authService.bootstrapAdmin(parsed.data, {
      sourceIp: extractClientIp(req),
      userAgent: req.headers["user-agent"]
    });
    return reply.status(201).send(tokens);
  });

  app.post("/api/auth/login", async (req) => {
    const sourceIp = extractClientIp(req);
    const parsed = AuthLoginRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      if (deps.rateLimiter) {
        deps.rateLimiter.consumeWindow(
          `login:ip:${sourceIp ?? "unknown"}`,
          deps.rateLimiter.policies.loginIp,
          "登录请求过于频繁，请稍后重试。"
        );
      }
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid login payload.", parsed.error.flatten());
    }
    const normalizedEmail = parsed.data.email.trim().toLowerCase();
    const accountFailKey = `login:acct:${normalizedEmail}`;
    const ipAccountFailKey = `login:ip-acct:${sourceIp ?? "unknown"}:${normalizedEmail}`;
    if (deps.rateLimiter) {
      try {
        deps.rateLimiter.consumeWindow(
          `login:ip:${sourceIp ?? "unknown"}`,
          deps.rateLimiter.policies.loginIp,
          "登录请求过于频繁，请稍后重试。"
        );
        deps.rateLimiter.assertNotLocked(accountFailKey, "登录失败次数过多，账号已临时锁定，请稍后重试。");
        deps.rateLimiter.assertNotLocked(ipAccountFailKey, "登录失败次数过多，请稍后重试。");
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 429) {
          await recordRateLimited("auth.login", sourceIp, err, { actorEmail: normalizedEmail });
        }
        throw err;
      }
    }
    try {
      const tokens = await deps.authService.login(parsed.data, {
        sourceIp,
        userAgent: req.headers["user-agent"]
      });
      deps.rateLimiter?.clearFailure(accountFailKey);
      deps.rateLimiter?.clearFailure(ipAccountFailKey);
      return tokens;
    } catch (err) {
      if (err instanceof HttpError && err.code === "INVALID_CREDENTIALS") {
        deps.rateLimiter?.recordFailure(accountFailKey, deps.rateLimiter.policies.loginFailure);
        deps.rateLimiter?.recordFailure(ipAccountFailKey, deps.rateLimiter.policies.loginFailure);
      }
      throw err;
    }
  });

  app.post("/api/auth/refresh", async (req) => {
    const sourceIp = extractClientIp(req);
    if (deps.rateLimiter) {
      try {
        deps.rateLimiter.consumeWindow(
          `refresh:ip:${sourceIp ?? "unknown"}`,
          deps.rateLimiter.policies.refreshIp,
          "会话刷新请求过于频繁，请稍后重试。"
        );
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 429) {
          await recordRateLimited("auth.refresh", sourceIp, err);
        }
        throw err;
      }
    }
    const parsed = AuthRefreshRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid refresh payload.", parsed.error.flatten());
    }
    return deps.authService.refresh(parsed.data.refreshToken, parsed.data.orgId, {
      sourceIp
    });
  });

  /**
   * 供 Desktop 本地守护进程在长回合任务或窗口后台节流期间，凭已绑定活跃登录会话的短期 LLM 执行令牌原作用域续期。
   * @author ding.shichen
   */
  app.post("/api/auth/llm-token/refresh", async (req) => {
    const body = (req.body ?? {}) as { currentLlmToken?: unknown };
    const currentLlmToken =
      typeof body.currentLlmToken === "string" ? body.currentLlmToken.trim() : "";
    if (!currentLlmToken) {
      throw new HttpError(400, "MISSING_LLM_TOKEN", "currentLlmToken is required.");
    }
    const claims = await deps.authService.verifyLocalDesktopLlmTokenForRefresh(currentLlmToken);
    const ttlSec = 900;
    const llmToken = await deps.authService.issueLlmExecutionToken(claims, ttlSec);
    return {
      llmToken,
      tokenExpiresAt: new Date(Date.now() + ttlSec * 1000).toISOString()
    };
  });

  app.post("/api/auth/logout", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    await deps.authService.revokeSession(ctx.sessionId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      sourceIp: ctx.sourceIp
    });
    return { ok: true };
  });

  app.get("/api/auth/me", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    return deps.authService.getMe(ctx);
  });

  app.get("/api/auth/sessions", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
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
      return deps.authService.listUserSessionsPaginated(ctx.user.id, {
        query: q.query,
        status,
        limit,
        offset
      });
    }
    return deps.authService.listUserSessions(ctx.user.id);
  });

  app.delete("/api/auth/sessions/:sessionId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { sessionId } = req.params as { sessionId: string };
    const owned = await deps.authService.hasUserSession(ctx.user.id, sessionId);
    if (!owned) {
      throw new HttpError(404, "SESSION_NOT_FOUND", "Auth session not found.");
    }
    const revoked = await deps.authService.revokeSession(sessionId, {
      userId: ctx.user.id,
      email: ctx.user.email,
      orgId: ctx.activeOrg.id,
      sourceIp: ctx.sourceIp
    });
    return { revoked };
  });

  app.post("/api/auth/ws-ticket", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = WsTicketRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid ws-ticket payload.", parsed.error.flatten());
    }
    const isAdmin = ctx.user.platformRole === "platform_admin" || ctx.orgRole === "org_admin";
    let ticketPayload = parsed.data;
    if (parsed.data.sessionId) {
      await deps.cloudSessionSpaceService.assertSessionAccess(parsed.data.sessionId, {
        userId: ctx.user.id,
        orgId: ctx.activeOrg.id,
        allowAdminInOrg: true,
        isAdmin
      });
      ticketPayload = { ...parsed.data, workspaceId: undefined };
    } else if (parsed.data.workspaceId) {
      try {
        await deps.cloudSessionSpaceService.assertSessionAccess(parsed.data.workspaceId, {
          userId: ctx.user.id,
          orgId: ctx.activeOrg.id,
          allowAdminInOrg: true,
          isAdmin
        });
      } catch (err) {
        if (err instanceof HttpError && err.code === "SESSION_NOT_FOUND") {
          await deps.workspaceService.assertWorkspaceAccess(parsed.data.workspaceId, {
            userId: ctx.user.id,
            orgId: ctx.activeOrg.id,
            allowAdminInOrg: true,
            isAdmin
          });
        } else {
          throw err;
        }
      }
    }
    return deps.authService.issueWsTicket(ctx, ticketPayload);
  });
}
