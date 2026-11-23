import type { FastifyRequest } from "fastify";
import type { OrgRole } from "@tracking-harness/protocol";
import { HttpError } from "../errors.js";
import type { AuthenticatedContext, AuthService } from "./auth-service.js";

export function extractBearerToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    return token || null;
  }
  return null;
}

export function extractClientIp(req: FastifyRequest): string | undefined {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0]?.trim();
  }
  return req.ip;
}

export async function requireAuth(
  req: FastifyRequest,
  authService: AuthService
): Promise<AuthenticatedContext> {
  const token = extractBearerToken(req);
  if (!token) {
    throw new HttpError(401, "UNAUTHORIZED", "Authentication required. Missing Bearer token.");
  }
  return authService.verifyAccessToken(token, extractClientIp(req));
}

export function assertOrgRole(ctx: AuthenticatedContext, allowed: OrgRole[]): void {
  if (ctx.user.platformRole === "platform_admin") return;
  if (!allowed.includes(ctx.orgRole)) {
    throw new HttpError(403, "FORBIDDEN", "Insufficient organization permissions.");
  }
}

export function isAdminOrAuditor(ctx: AuthenticatedContext): boolean {
  return (
    ctx.user.platformRole === "platform_admin" ||
    ctx.orgRole === "org_admin" ||
    ctx.orgRole === "auditor"
  );
}

export function isOrgAdmin(ctx: AuthenticatedContext): boolean {
  return ctx.user.platformRole === "platform_admin" || ctx.orgRole === "org_admin";
}
