import type { FastifyInstance } from "fastify";
import {
  AuthBootstrapRequestSchema,
  AuthLoginRequestSchema,
  AuthRefreshRequestSchema,
  WsTicketRequestSchema
} from "@tracking-harness/protocol";
import { extractClientIp, requireAuth } from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import { HttpError } from "../errors.js";
import type { WorkspaceService } from "../services/workspace-service.js";

export interface AuthRoutesDeps {
  authService: AuthService;
  workspaceService: WorkspaceService;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): void {
  app.get("/api/auth/status", async () => {
    return deps.authService.getStatus();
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
    await deps.workspaceService.ensureDefaultWorkspace(
      tokens.activeOrg.id,
      { id: tokens.user.id, email: tokens.user.email },
      extractClientIp(req)
    );
    return reply.status(201).send(tokens);
  });

  app.post("/api/auth/login", async (req) => {
    const parsed = AuthLoginRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid login payload.", parsed.error.flatten());
    }
    const tokens = await deps.authService.login(parsed.data, {
      sourceIp: extractClientIp(req),
      userAgent: req.headers["user-agent"]
    });
    await deps.workspaceService.ensureDefaultWorkspace(
      tokens.activeOrg.id,
      { id: tokens.user.id, email: tokens.user.email },
      extractClientIp(req)
    );
    return tokens;
  });

  app.post("/api/auth/refresh", async (req) => {
    const parsed = AuthRefreshRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid refresh payload.", parsed.error.flatten());
    }
    return deps.authService.refresh(parsed.data.refreshToken, parsed.data.orgId, {
      sourceIp: extractClientIp(req)
    });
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
    return deps.authService.listUserSessions(ctx.user.id);
  });

  app.delete("/api/auth/sessions/:sessionId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { sessionId } = req.params as { sessionId: string };
    const sessions = await deps.authService.listUserSessions(ctx.user.id);
    if (!sessions.some((s) => s.id === sessionId)) {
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
    await deps.workspaceService.assertWorkspaceAccess(parsed.data.workspaceId, {
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id,
      allowAdminInOrg: true,
      isAdmin: ctx.user.platformRole === "platform_admin" || ctx.orgRole === "org_admin"
    });
    return deps.authService.issueWsTicket(ctx, parsed.data);
  });
}
