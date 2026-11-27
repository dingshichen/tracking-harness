import type { FastifyInstance } from "fastify";
import {
  CompleteMcpOAuthCallbackInputSchema,
  CreateOrgShareInputSchema,
  StartMcpOAuthInputSchema
} from "@tracking-harness/protocol";
import { extractBearerToken, requireAuth } from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import { HttpError } from "../errors.js";
import type { McpOAuthService } from "../services/mcp-oauth-service.js";
import type { OrgShareService } from "../services/org-share-service.js";

export interface OrgShareMcpOAuthRoutesDeps {
  authService: AuthService;
  orgShareService: OrgShareService;
  mcpOAuthService: McpOAuthService;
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
}
