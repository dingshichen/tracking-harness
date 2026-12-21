import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  CompleteCloudConnectionOAuthInputSchema,
  CompleteMcpOAuthCallbackInputSchema,
  ConnectCloudConnectionPatInputSchema,
  CreateOrgShareInputSchema,
  StartCloudConnectionOAuthInputSchema,
  StartMcpOAuthInputSchema,
  type SsoClientType
} from "@tracking-harness/protocol";
import { extractBearerToken, requireAuth } from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import { HttpError } from "../errors.js";
import type { CloudConnectionService } from "../services/cloud-connection-service.js";
import type { McpOAuthService } from "../services/mcp-oauth-service.js";
import type { OrgShareService } from "../services/org-share-service.js";

export interface OrgShareMcpOAuthRoutesDeps {
  authService: AuthService;
  orgShareService: OrgShareService;
  mcpOAuthService: McpOAuthService;
  cloudConnectionService?: CloudConnectionService;
  resolvePublicBaseUrl?: (reqHost?: string, proto?: string) => string;
}

function escapeHtmlText(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function resolveRequestMeta(req: FastifyRequest): { host?: string; proto?: string } {
  const rawProto = req.headers["x-forwarded-proto"];
  const proto =
    (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(",")[0]?.trim() || req.protocol;
  return {
    host: req.headers.host,
    proto
  };
}

function resolveValidatedOpenerOrigin(
  req: FastifyRequest,
  authService: AuthService,
  clientType: SsoClientType,
  bodyOpenerOrigin?: string,
  hasLoopbackUri = false
): string | null {
  if (hasLoopbackUri && !bodyOpenerOrigin?.trim()) {
    return null;
  }

  const reqMeta = resolveRequestMeta(req);
  const rawHeaderOrigin =
    typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (rawHeaderOrigin.toLowerCase() === "null") {
    throw new HttpError(400, "INVALID_OPENER_ORIGIN", "授权回调来源无效。");
  }

  const validatedBodyOrigin = bodyOpenerOrigin?.trim()
    ? authService.validateAllowedClientOrigin(bodyOpenerOrigin, clientType, reqMeta)
    : null;
  const validatedHeaderOrigin = rawHeaderOrigin
    ? authService.validateAllowedClientOrigin(rawHeaderOrigin, clientType, reqMeta)
    : null;

  if (
    validatedBodyOrigin &&
    validatedHeaderOrigin &&
    validatedBodyOrigin !== validatedHeaderOrigin
  ) {
    throw new HttpError(400, "INVALID_OPENER_ORIGIN", "授权请求来源与回调来源不一致。");
  }

  return validatedBodyOrigin ?? validatedHeaderOrigin ?? null;
}

function normalizeStrictHttpOrigin(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "null") {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if ((parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search || parsed.hash) {
      return null;
    }
    const normalized = parsed.origin.replace(/\/+$/, "");
    if (!normalized || normalized === "null") return null;
    return normalized;
  } catch {
    return null;
  }
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function mapOAuthCallbackErrorMessage(rawError: string): string {
  const normalized = rawError.trim().toLowerCase();
  if (normalized === "access_denied") {
    return "已取消授权";
  }
  if (normalized === "invalid_scope") {
    return "授权范围无效";
  }
  if (normalized === "server_error" || normalized === "temporarily_unavailable") {
    return "授权服务暂时不可用，请稍后重试";
  }
  return "授权未完成，请返回工作台重试";
}

function applyOAuthCallbackSecurityHeaders(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-store");
  reply.header("Pragma", "no-cache");
  reply.header("Referrer-Policy", "no-referrer");
  reply.header("X-Frame-Options", "DENY");
  reply.header(
    "Content-Security-Policy",
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  );
}

function renderOAuthCallbackHtml(options: {
  pageTitle: string;
  heading: string;
  statusText: string;
  fallbackNoOpenerText: string;
  postMessage: {
    targetOrigin: string;
    payload: Record<string, unknown>;
  } | null;
}): string {
  const targetOrigin = normalizeStrictHttpOrigin(options.postMessage?.targetOrigin);
  const deliverScript =
    options.postMessage && targetOrigin
      ? `
    try {
      var payload = ${safeInlineJson(options.postMessage.payload)};
      var targetOrigin = ${safeInlineJson(targetOrigin)};
      if (window.opener && window.opener !== window && !window.opener.closed) {
        window.opener.postMessage(payload, targetOrigin);
        window.close();
      } else {
        var el = document.getElementById("status");
        if (el) el.textContent = ${safeInlineJson(options.fallbackNoOpenerText)};
      }
    } catch {
      var el = document.getElementById("status");
      if (el) el.textContent = ${safeInlineJson(options.fallbackNoOpenerText)};
    }`
      : "";

  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>${escapeHtmlText(options.pageTitle)}</title></head>
<body style="font-family:sans-serif;padding:32px;line-height:1.6;">
  <h2>${escapeHtmlText(options.heading)}</h2>
  <p id="status">${escapeHtmlText(options.statusText)}</p>
  <script>
    try { window.history.replaceState({}, "", window.location.pathname); } catch {}${deliverScript}
  </script>
</body>
</html>`;
}

/**
 * 注册组织内受控只读分享与远程 MCP OAuth 2.0 认证路由。
 * @author ding.shichen
 */
export function registerOrgShareMcpOAuthRoutes(
  app: FastifyInstance,
  deps: OrgShareMcpOAuthRoutesDeps
): void {
  // --- 组织内受控只读分享（严禁匿名访问，强制同组织成员鉴权） ---

  app.post("/api/shares", async (req, reply) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = CreateOrgShareInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid org share payload.", parsed.error.flatten());
    }
    const created = await deps.orgShareService.createShare(ctx, parsed.data);
    return reply.status(201).send(created);
  });

  app.get("/api/shares", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const q = (req.query ?? {}) as { scope?: string; limit?: string };
    return deps.orgShareService.listShares(ctx, {
      scope: q.scope === "org" ? "org" : "mine",
      limit: q.limit ? Number(q.limit) : undefined
    });
  });

  app.get("/api/shares/:shareId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { shareId } = req.params as { shareId: string };
    return deps.orgShareService.getShareForMember(ctx, shareId);
  });

  app.post("/api/shares/:shareId/revoke", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { shareId } = req.params as { shareId: string };
    return deps.orgShareService.revokeShare(ctx, shareId);
  });

  // --- 远程 MCP OAuth 2.0（PKCE）加密托管与回调路由 ---

  app.get("/api/me/mcp-oauth/connections", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    return deps.mcpOAuthService.listConnections(ctx.activeOrg.id, ctx.user.id);
  });

  app.post("/api/me/mcp-oauth/start", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = StartMcpOAuthInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid MCP OAuth start payload.", parsed.error.flatten());
    }
    const openerOrigin = resolveValidatedOpenerOrigin(
      req,
      deps.authService,
      parsed.data.clientType,
      parsed.data.openerOrigin,
      Boolean(parsed.data.loopbackUri)
    );
    const reqMeta = resolveRequestMeta(req);
    const allowedRedirectOrigins: string[] = [];
    if (deps.resolvePublicBaseUrl) {
      const publicBase = deps.resolvePublicBaseUrl(reqMeta.host, reqMeta.proto);
      try {
        allowedRedirectOrigins.push(new URL(publicBase).origin);
      } catch {
        // ignore
      }
    }
    if (reqMeta.host) {
      const proto = reqMeta.proto === "https" ? "https" : "http";
      try {
        allowedRedirectOrigins.push(new URL(`${proto}://${reqMeta.host}`).origin);
      } catch {
        // ignore
      }
    }
    if (openerOrigin) {
      allowedRedirectOrigins.push(openerOrigin);
    }
    return deps.mcpOAuthService.startAuthorization(ctx, parsed.data, {
      openerOrigin,
      allowedRedirectOrigins: allowedRedirectOrigins.length > 0 ? allowedRedirectOrigins : undefined
    });
  });

  app.post("/api/me/mcp-oauth/callback", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const parsed = CompleteMcpOAuthCallbackInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid MCP OAuth callback payload.", parsed.error.flatten());
    }
    return deps.mcpOAuthService.completeCallback(ctx, parsed.data);
  });

  app.post("/api/me/mcp-oauth/:mcpServerId/refresh", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { mcpServerId } = req.params as { mcpServerId: string };
    return deps.mcpOAuthService.refreshToken(ctx.activeOrg.id, ctx.user.id, mcpServerId, {
      email: ctx.user.email,
      sourceIp: ctx.sourceIp
    });
  });

  app.delete("/api/me/mcp-oauth/:mcpServerId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    const { mcpServerId } = req.params as { mcpServerId: string };
    return deps.mcpOAuthService.revokeConnection(ctx, mcpServerId);
  });

  // 浏览器弹窗/重定向落地页：仅向已登记工作台 origin 回传 code/state，不在正文展示授权码
  app.get("/api/mcp-oauth/callback", async (req, reply) => {
    applyOAuthCallbackSecurityHeaders(reply);
    const q = (req.query ?? {}) as {
      code?: string;
      state?: string;
      error?: string;
      error_description?: string;
    };
    const code = q.code?.trim() ?? "";
    const state = q.state?.trim() ?? "";
    const rawErr = (q.error || q.error_description || "").trim();

    const target = state ? await deps.mcpOAuthService.lookupStateCallbackTarget(state) : null;
    if (target?.loopbackUri) {
      const loopbackTarget = new URL(target.loopbackUri);
      loopbackTarget.searchParams.set("state", state);
      if (rawErr) {
        loopbackTarget.searchParams.set("error", q.error?.trim() || "access_denied");
        if (q.error_description?.trim()) {
          loopbackTarget.searchParams.set("error_description", q.error_description.trim());
        }
      } else if (code) {
        loopbackTarget.searchParams.set("code", code);
      }
      return reply.redirect(loopbackTarget.toString());
    }

    const targetOrigin = normalizeStrictHttpOrigin(target?.openerOrigin);
    if (!target || !targetOrigin) {
      const html = renderOAuthCallbackHtml({
        pageTitle: "远程 MCP 授权回调",
        heading: "远程 MCP OAuth 授权",
        statusText: "授权会话无效或已过期，请返回工作台重新发起授权。",
        fallbackNoOpenerText: "授权会话无效或已过期，请返回工作台重新发起授权。",
        postMessage: null
      });
      return reply.status(400).type("text/html; charset=utf-8").send(html);
    }

    if (rawErr) {
      const safeReason = mapOAuthCallbackErrorMessage(q.error || rawErr);
      const html = renderOAuthCallbackHtml({
        pageTitle: "远程 MCP 授权回调",
        heading: "远程 MCP OAuth 授权",
        statusText: safeReason,
        fallbackNoOpenerText: "未能关联到原工作台窗口，请返回工作台重新发起授权。",
        postMessage: {
          targetOrigin,
          payload: {
            type: "tracking-harness-mcp-oauth-callback",
            code: "",
            state,
            error: safeReason
          }
        }
      });
      return reply.type("text/html; charset=utf-8").send(html);
    }

    if (!code) {
      const html = renderOAuthCallbackHtml({
        pageTitle: "远程 MCP 授权回调",
        heading: "远程 MCP OAuth 授权",
        statusText: "缺少有效的授权回调参数。",
        fallbackNoOpenerText: "缺少有效的授权回调参数，请返回工作台重新发起授权。",
        postMessage: null
      });
      return reply.status(400).type("text/html; charset=utf-8").send(html);
    }

    const html = renderOAuthCallbackHtml({
      pageTitle: "远程 MCP 授权回调",
      heading: "远程 MCP OAuth 授权",
      statusText: "授权已完成，正在返回工作台...",
      fallbackNoOpenerText: "未能关联到原工作台窗口，请返回工作台重新发起授权。",
      postMessage: {
        targetOrigin,
        payload: {
          type: "tracking-harness-mcp-oauth-callback",
          code,
          state,
          error: ""
        }
      }
    });
    return reply.type("text/html; charset=utf-8").send(html);
  });

  // 运行时网关端点：使用短期 LLM Execution Token 安全解析远程 MCP Authorization 头
  app.post("/mcp-oauth/resolve", async (req) => {
    const token = extractBearerToken(req);
    if (!token) {
      throw new HttpError(401, "UNAUTHORIZED", "Missing execution bearer token.");
    }
    const claims = await deps.authService.verifyLlmExecutionToken(token);
    if (claims.allowCloudConnections === false) {
      return { connected: false, authorizationHeader: null, expiresAt: null };
    }
    const body = (req.body ?? {}) as { mcpServerId?: string };
    const mcpServerId = body.mcpServerId?.trim();
    if (!mcpServerId) {
      throw new HttpError(400, "VALIDATION_ERROR", "mcpServerId is required.");
    }
    const connectionUserId = claims.cloudConnectionUserId || claims.userId;
    return deps.mcpOAuthService.resolveRuntimeAccessToken(
      claims.orgId,
      connectionUserId,
      mcpServerId
    );
  });

  // 运行时上报云端一键连接授权失效（例如远端返回 401）
  app.post("/mcp-oauth/report-expired", async (req) => {
    const token = extractBearerToken(req);
    if (!token) {
      throw new HttpError(401, "UNAUTHORIZED", "Missing execution bearer token.");
    }
    const claims = await deps.authService.verifyLlmExecutionToken(token);
    if (claims.allowCloudConnections === false) {
      throw new HttpError(403, "CLOUD_CONNECTION_NOT_ALLOWED", "当前会话无权操作云端连接。");
    }
    const body = (req.body ?? {}) as { mcpServerId?: string; reason?: string };
    const mcpServerId = body.mcpServerId?.trim();
    if (!mcpServerId) {
      throw new HttpError(400, "VALIDATION_ERROR", "mcpServerId is required.");
    }
    const connectionUserId = claims.cloudConnectionUserId || claims.userId;
    await deps.cloudConnectionService?.markConnectionExpired(
      claims.orgId,
      connectionUserId,
      mcpServerId,
      body.reason
    );
    return { ok: true };
  });

  // --- 云端受控一键连接（GitHub OAuth / PAT 退路） ---

  app.get("/api/me/cloud-connections", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    if (!deps.cloudConnectionService) return [];
    return deps.cloudConnectionService.listConnections(ctx.activeOrg.id, ctx.user.id);
  });

  app.post("/api/me/cloud-connections/:providerId/oauth/start", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    if (!deps.cloudConnectionService) {
      throw new HttpError(503, "CLOUD_CONNECTION_UNAVAILABLE", "当前服务暂不支持一键连接。");
    }
    const { providerId } = req.params as { providerId: string };
    deps.cloudConnectionService.assertSupportedProvider(providerId);
    const parsed = StartCloudConnectionOAuthInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "连接请求参数无效。", parsed.error.flatten());
    }
    const rawProto = req.headers["x-forwarded-proto"];
    const proto =
      (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(",")[0]?.trim() || "http";
    const publicBaseUrl =
      deps.resolvePublicBaseUrl?.(req.headers.host, proto) ??
      `${proto === "https" ? "https" : "http"}://${req.headers.host ?? "127.0.0.1:17721"}`;
    const openerOrigin = resolveValidatedOpenerOrigin(
      req,
      deps.authService,
      parsed.data.clientType,
      parsed.data.openerOrigin,
      Boolean(parsed.data.loopbackUri)
    );
    return deps.cloudConnectionService.startGitHubOAuth(ctx, parsed.data, publicBaseUrl, {
      openerOrigin
    });
  });

  app.post("/api/me/cloud-connections/:providerId/oauth/callback", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    if (!deps.cloudConnectionService) {
      throw new HttpError(503, "CLOUD_CONNECTION_UNAVAILABLE", "当前服务暂不支持一键连接。");
    }
    const { providerId } = req.params as { providerId: string };
    deps.cloudConnectionService.assertSupportedProvider(providerId);
    const parsed = CompleteCloudConnectionOAuthInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "授权回调参数无效。", parsed.error.flatten());
    }
    return deps.cloudConnectionService.completeGitHubOAuthCallback(ctx, parsed.data);
  });

  app.post("/api/me/cloud-connections/:providerId/pat", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    if (!deps.cloudConnectionService) {
      throw new HttpError(503, "CLOUD_CONNECTION_UNAVAILABLE", "当前服务暂不支持一键连接。");
    }
    const { providerId } = req.params as { providerId: string };
    deps.cloudConnectionService.assertSupportedProvider(providerId);
    const parsed = ConnectCloudConnectionPatInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "GITHUB_PAT_INVALID", "个人访问令牌格式无效。", parsed.error.flatten());
    }
    return deps.cloudConnectionService.connectGitHubWithPat(ctx, parsed.data.token);
  });

  app.delete("/api/me/cloud-connections/:providerId", async (req) => {
    const ctx = await requireAuth(req, deps.authService);
    if (!deps.cloudConnectionService) {
      throw new HttpError(503, "CLOUD_CONNECTION_UNAVAILABLE", "当前服务暂不支持一键连接。");
    }
    const { providerId } = req.params as { providerId: string };
    const cleanProvider = deps.cloudConnectionService.assertSupportedProvider(providerId);
    return deps.cloudConnectionService.disconnectConnection(ctx, cleanProvider);
  });

  app.get("/api/cloud-connections/github/callback", async (req, reply) => {
    applyOAuthCallbackSecurityHeaders(reply);
    const q = (req.query ?? {}) as {
      code?: string;
      state?: string;
      error?: string;
      error_description?: string;
    };
    const code = q.code?.trim() ?? "";
    const state = q.state?.trim() ?? "";
    const rawErr = (q.error || q.error_description || "").trim();

    const target =
      state && deps.cloudConnectionService
        ? await deps.cloudConnectionService.lookupStateCallbackTarget(state)
        : null;

    if (target?.loopbackUri) {
      const loopbackTarget = new URL(target.loopbackUri);
      loopbackTarget.searchParams.set("state", state);
      if (rawErr) {
        loopbackTarget.searchParams.set("error", q.error?.trim() || "access_denied");
        if (q.error_description?.trim()) {
          loopbackTarget.searchParams.set("error_description", q.error_description.trim());
        }
      } else if (code) {
        loopbackTarget.searchParams.set("code", code);
      }
      return reply.redirect(loopbackTarget.toString());
    }

    const targetOrigin = normalizeStrictHttpOrigin(target?.openerOrigin);
    if (!target || !targetOrigin) {
      const html = renderOAuthCallbackHtml({
        pageTitle: "连接 GitHub",
        heading: "连接 GitHub",
        statusText: "授权会话无效或已过期，请返回工作台重试。",
        fallbackNoOpenerText: "授权会话无效或已过期，请返回工作台重试。",
        postMessage: null
      });
      return reply.status(400).type("text/html; charset=utf-8").send(html);
    }

    if (rawErr) {
      const safeReason = mapOAuthCallbackErrorMessage(q.error || rawErr);
      const html = renderOAuthCallbackHtml({
        pageTitle: "连接 GitHub",
        heading: "连接 GitHub",
        statusText: safeReason,
        fallbackNoOpenerText: "未能关联到原工作台窗口，请返回工作台重试。",
        postMessage: {
          targetOrigin,
          payload: {
            type: "tracking-harness-cloud-connection-callback",
            providerId: "github",
            code: "",
            state,
            error: safeReason
          }
        }
      });
      return reply.type("text/html; charset=utf-8").send(html);
    }

    if (!code) {
      const html = renderOAuthCallbackHtml({
        pageTitle: "连接 GitHub",
        heading: "连接 GitHub",
        statusText: "缺少有效的授权回调参数。",
        fallbackNoOpenerText: "缺少有效的授权回调参数，请返回工作台重试。",
        postMessage: null
      });
      return reply.status(400).type("text/html; charset=utf-8").send(html);
    }

    const html = renderOAuthCallbackHtml({
      pageTitle: "连接 GitHub",
      heading: "连接 GitHub",
      statusText: "GitHub 授权已完成，正在返回工作台...",
      fallbackNoOpenerText: "未能关联到原工作台窗口，请返回工作台重试。",
      postMessage: {
        targetOrigin,
        payload: {
          type: "tracking-harness-cloud-connection-callback",
          providerId: "github",
          code,
          state,
          error: ""
        }
      }
    });
    return reply.type("text/html; charset=utf-8").send(html);
  });
}
