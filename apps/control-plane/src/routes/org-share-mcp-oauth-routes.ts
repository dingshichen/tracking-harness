import type { FastifyInstance } from "fastify";
import {
  CompleteCloudConnectionOAuthInputSchema,
  CompleteMcpOAuthCallbackInputSchema,
  ConnectCloudConnectionPatInputSchema,
  CreateOrgShareInputSchema,
  StartCloudConnectionOAuthInputSchema,
  StartMcpOAuthInputSchema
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
    return deps.mcpOAuthService.startAuthorization(ctx, parsed.data);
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

  // 浏览器弹窗/重定向落地页：仅回传 code/state，不直接换取或输出令牌
  app.get("/api/mcp-oauth/callback", async (req, reply) => {
    const q = (req.query ?? {}) as { code?: string; state?: string; error?: string };
    const code = q.code?.trim() ?? "";
    const state = q.state?.trim() ?? "";
    const err = q.error?.trim() ?? "";
    const payloadJson = JSON.stringify({
      type: "tracking-harness-mcp-oauth-callback",
      code,
      state,
      error: err
    });
    const statusText = err
      ? `授权失败：${escapeHtmlText(err)}`
      : code && state
        ? "授权码已返回工作台，请返回原窗口完成连接。"
        : "缺少有效的授权回调参数。";

    const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>远程 MCP 授权回调</title></head>
<body style="font-family:sans-serif;padding:32px;line-height:1.6;">
  <h2>远程 MCP OAuth 授权</h2>
  <p>${statusText}</p>
  ${code ? `<p>授权码（备用）：<code>${escapeHtmlText(code)}</code></p>` : ""}
  <script>
    try {
      if (window.opener) {
        window.opener.postMessage(${payloadJson}, "*");
        window.close();
      }
    } catch {}
  </script>
</body>
</html>`;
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
    return deps.mcpOAuthService.resolveRuntimeAccessToken(
      claims.orgId,
      claims.userId,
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
    await deps.cloudConnectionService?.markConnectionExpired(
      claims.orgId,
      claims.userId,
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
    return deps.cloudConnectionService.startGitHubOAuth(ctx, parsed.data, publicBaseUrl);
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
    const q = (req.query ?? {}) as {
      code?: string;
      state?: string;
      error?: string;
      error_description?: string;
    };
    const code = q.code?.trim() ?? "";
    const state = q.state?.trim() ?? "";
    const err = (q.error_description || q.error || "").trim();

    if (state && deps.cloudConnectionService) {
      const loopbackUri = await deps.cloudConnectionService.lookupStateLoopbackUri(state);
      if (loopbackUri) {
        const target = new URL(loopbackUri);
        target.searchParams.set("state", state);
        if (err) {
          target.searchParams.set("error", q.error?.trim() || "access_denied");
          if (q.error_description?.trim()) {
            target.searchParams.set("error_description", q.error_description.trim());
          }
        } else if (code) {
          target.searchParams.set("code", code);
        }
        return reply.redirect(target.toString());
      }
    }

    const payloadJson = JSON.stringify({
      type: "tracking-harness-cloud-connection-callback",
      providerId: "github",
      code,
      state,
      error: err
    });
    const statusText = err
      ? `授权失败：${escapeHtmlText(err)}`
      : code && state
        ? "GitHub 授权已完成，正在返回工作台..."
        : "缺少有效的授权回调参数。";

    const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>连接 GitHub</title></head>
<body style="font-family:sans-serif;padding:32px;line-height:1.6;">
  <h2>连接 GitHub</h2>
  <p>${statusText}</p>
  <script>
    try {
      if (window.opener) {
        window.opener.postMessage(${payloadJson}, "*");
        window.close();
      }
    } catch {}
  </script>
</body>
</html>`;
    return reply.type("text/html; charset=utf-8").send(html);
  });
}
