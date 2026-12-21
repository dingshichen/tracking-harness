import crypto from "node:crypto";
import {
  CLOUD_ONE_CLICK_GITHUB_ID,
  DEFAULT_MCP_SECURITY_POLICY,
  matchDomainPattern,
  type CompleteMcpOAuthCallbackInput,
  type McpOAuthConnectionSummary,
  type McpOAuthStatus,
  type McpSecurityPolicy,
  type StartMcpOAuthInput,
  type StartMcpOAuthResponse
} from "@tracking-harness/protocol";
import type { AuthenticatedContext } from "../auth/auth-service.js";
import type { ControlPlaneDatabase } from "../db/client.js";
import { decryptSecret, encryptSecret, maskApiKey, randomTokenHex } from "../db/crypto.js";
import { HttpError, newId, toIso } from "../errors.js";
import type { AuditService } from "./audit-service.js";
import type { OrgUserService } from "./org-user-service.js";
import { validatePublicWebUrlWithDns, type DnsLookupFn } from "./web-tools-service.js";

const RESERVED_MCP_SERVER_PREFIXES = ["cloud-one-click:", "th-", "__platform_", "system:"];

/**
 * 判断 MCP Server ID 是否为平台内置一键连接或保留前缀，严禁经由通用 MCP OAuth 接口读写或覆盖。
 * @author ding.shichen
 */
export function isReservedMcpOAuthServerId(rawId: string): boolean {
  const normalized = rawId.trim().toLowerCase();
  if (!normalized) return true;
  if (normalized === CLOUD_ONE_CLICK_GITHUB_ID.toLowerCase()) return true;
  return RESERVED_MCP_SERVER_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function assertNotReservedMcpServerId(rawId: string): void {
  if (isReservedMcpOAuthServerId(rawId)) {
    throw new HttpError(
      403,
      "RESERVED_MCP_SERVER_ID",
      "该连接标识为平台保留标识，不支持通过自定义 MCP OAuth 接口操作。"
    );
  }
}

interface McpOAuthConnectionRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  user_id: string;
  mcp_server_id: string;
  server_name: string;
  server_url: string;
  authorization_url: string;
  token_url: string;
  client_id: string;
  client_secret_encrypted: string | null;
  scopes_json: string[] | string;
  access_token_encrypted: string | null;
  refresh_token_encrypted: string | null;
  token_type: string;
  token_masked: string | null;
  expires_at: unknown;
  status: McpOAuthStatus;
  last_error: string | null;
  created_at: unknown;
  updated_at: unknown;
}

interface McpOAuthStateRow extends Record<string, unknown> {
  state: string;
  connection_id: string;
  org_id: string;
  user_id: string;
  mcp_server_id: string;
  code_verifier_encrypted: string;
  redirect_uri: string;
  loopback_uri: string | null;
  opener_origin: string | null;
  client_type: "web" | "desktop";
  expires_at: unknown;
  consumed_at: unknown;
  created_at: unknown;
}

interface TokenEndpointPayload {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

function parseScopes(raw: string[] | string): string[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
    } catch {
      return [];
    }
  }
  return [];
}

function assertHttpUrl(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, "INVALID_OAUTH_URL", `${fieldName} 必须是合法的 URL。`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new HttpError(400, "INVALID_OAUTH_URL", `${fieldName} 仅支持 http:// 或 https:// 协议。`);
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, "INVALID_OAUTH_URL", `${fieldName} 不允许包含用户名或密码凭据。`);
  }
  return parsed.toString();
}

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return clean === "127.0.0.1" || clean === "localhost" || clean === "::1";
}

function assertSafeRedirectUri(
  raw: string,
  clientType: "web" | "desktop",
  allowedOrigins?: readonly string[]
): string {
  const normalized = assertHttpUrl(raw, "回调地址");
  const parsed = new URL(normalized);
  if (clientType === "desktop" && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
    return normalized;
  }
  if (allowedOrigins && allowedOrigins.length > 0) {
    const targetOrigin = parsed.origin.toLowerCase();
    const matched = allowedOrigins.some((o) => o.toLowerCase() === targetOrigin);
    if (!matched) {
      throw new HttpError(400, "INVALID_REDIRECT_URI", "回调地址不在允许的中控或工作台来源范围内。");
    }
    return normalized;
  }
  return normalized;
}

function assertLoopbackRedirectUri(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new HttpError(400, "INVALID_LOOPBACK_URI", "回调地址格式无效。");
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, "INVALID_LOOPBACK_URI", "回调地址格式无效。");
  }
  if (parsed.protocol !== "http:") {
    throw new HttpError(400, "INVALID_LOOPBACK_URI", "本地回调地址协议不受支持。");
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") {
    throw new HttpError(400, "INVALID_LOOPBACK_URI", "本地回调地址仅允许回环主机。");
  }
  return parsed.toString();
}

function mapConnectionSummary(row: McpOAuthConnectionRow): McpOAuthConnectionSummary {
  return {
    id: row.id,
    orgId: row.org_id,
    userId: row.user_id,
    mcpServerId: row.mcp_server_id,
    serverName: row.server_name,
    serverUrl: row.server_url,
    authorizationUrl: row.authorization_url,
    tokenUrl: row.token_url,
    clientId: row.client_id,
    hasClientSecret: Boolean(row.client_secret_encrypted),
    scopes: parseScopes(row.scopes_json),
    tokenType: row.token_type || "Bearer",
    tokenMasked: row.token_masked,
    hasAccessToken: Boolean(row.access_token_encrypted),
    hasRefreshToken: Boolean(row.refresh_token_encrypted),
    expiresAt: row.expires_at ? toIso(row.expires_at) : null,
    status: row.status,
    lastError: row.last_error,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export interface McpOAuthServiceOptions {
  encryptionKey?: string;
  fetchImpl?: typeof fetch;
  orgUserService?: OrgUserService;
  dnsLookup?: DnsLookupFn;
  tokenTimeoutMs?: number;
}

/**
 * 远程 MCP OAuth 2.0（PKCE）认证服务：在中控加密托管客户端密钥、授权码校验器与刷新令牌，
 * 绝不在响应或审计日志中输出任何明文 Token 或 Secret。
 * @author ding.shichen
 */
export class McpOAuthService {
  private readonly encryptionKey?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly orgUserService?: OrgUserService;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly tokenTimeoutMs: number;

  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly auditService: AuditService,
    options: McpOAuthServiceOptions = {}
  ) {
    this.encryptionKey = options.encryptionKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.orgUserService = options.orgUserService;
    this.dnsLookup = options.dnsLookup;
    this.tokenTimeoutMs = options.tokenTimeoutMs ?? 15_000;
  }

  private async assertSafePublicOAuthUrl(raw: string, fieldName: string): Promise<{ url: string; hostname: string }> {
    const check = await validatePublicWebUrlWithDns(raw, {
      dnsLookup: this.dnsLookup
    });
    if (!check.valid) {
      throw new HttpError(400, "INVALID_OAUTH_URL", `${fieldName}不安全或无效：${check.reason}`);
    }
    return { url: check.url.toString(), hostname: check.hostname };
  }

  private async assertOrgMcpPolicyAllowsOAuth(
    orgId: string,
    serverHostname: string
  ): Promise<void> {
    if (!this.orgUserService) return;
    const org = await this.orgUserService.getOrganization(orgId).catch(() => null);
    const policy: McpSecurityPolicy = org?.mcpPolicy ?? DEFAULT_MCP_SECURITY_POLICY;
    const allowedTransports = policy.allowedTransports ?? ["stdio", "sse", "streamable_http"];
    if (!allowedTransports.includes("sse") && !allowedTransports.includes("streamable_http")) {
      throw new HttpError(403, "MCP_POLICY_DENIED", "组织安全策略已禁止使用远程 MCP 连接。");
    }
    const hostPatterns = (policy.allowedRemoteHostPatterns ?? []).map((p) => p.trim()).filter(Boolean);
    if (hostPatterns.length > 0 && !hostPatterns.some((pat) => matchDomainPattern(serverHostname, pat))) {
      throw new HttpError(
        403,
        "MCP_POLICY_DENIED",
        `组织 MCP 安全策略不允许访问远程主机 "${serverHostname}"。`
      );
    }
  }

  async listConnections(orgId: string, userId: string): Promise<McpOAuthConnectionSummary[]> {
    const res = await this.db.query<McpOAuthConnectionRow>(
      `SELECT * FROM cc_mcp_oauth_connections
       WHERE org_id = $1 AND user_id = $2
       ORDER BY updated_at DESC`,
      [orgId, userId]
    );
    return res.rows.map(mapConnectionSummary);
  }

  async startAuthorization(
    ctx: AuthenticatedContext,
    input: StartMcpOAuthInput,
    options?: { openerOrigin?: string | null; allowedRedirectOrigins?: readonly string[] }
  ): Promise<StartMcpOAuthResponse> {
    assertNotReservedMcpServerId(input.mcpServerId);

    const safeServer = await this.assertSafePublicOAuthUrl(input.serverUrl, "MCP 服务器地址");
    const safeAuth = await this.assertSafePublicOAuthUrl(input.authorizationUrl, "OAuth 授权端点");
    const safeToken = await this.assertSafePublicOAuthUrl(input.tokenUrl, "OAuth 令牌端点");
    const serverUrl = safeServer.url;
    const authorizationUrl = safeAuth.url;
    const tokenUrl = safeToken.url;
    await this.assertOrgMcpPolicyAllowsOAuth(ctx.activeOrg.id, safeServer.hostname);

    const clientType = input.clientType ?? "web";
    const redirectUri = assertSafeRedirectUri(
      input.redirectUri,
      clientType,
      options?.allowedRedirectOrigins
    );
    let loopbackUri: string | null = null;
    if (input.loopbackUri) {
      if (clientType !== "desktop") {
        throw new HttpError(400, "INVALID_LOOPBACK_URI", "仅桌面客户端允许使用本地回环回调。");
      }
      loopbackUri = assertLoopbackRedirectUri(input.loopbackUri);
    }
    const openerOrigin = options?.openerOrigin?.trim() || null;

    const clientSecretEncrypted = input.clientSecret?.trim()
      ? encryptSecret(input.clientSecret.trim(), this.encryptionKey)
      : null;

    const existingRes = await this.db.query<McpOAuthConnectionRow>(
      `SELECT * FROM cc_mcp_oauth_connections
       WHERE org_id = $1 AND user_id = $2 AND mcp_server_id = $3`,
      [ctx.activeOrg.id, ctx.user.id, input.mcpServerId]
    );
    const existing = existingRes.rows[0];
    const connectionId = existing?.id ?? newId("mcpoa");
    // 关键安全防护：当 token_url、server_url 或 client_id 任一发生变更时，强制清空旧密文与令牌，严禁跨端点沿用 (@author ding.shichen)
    const endpointOrClientChanged = Boolean(
      existing &&
        (existing.token_url !== tokenUrl ||
          existing.server_url !== serverUrl ||
          existing.client_id !== input.clientId)
    );
    const nextClientSecretEncrypted = endpointOrClientChanged
      ? clientSecretEncrypted
      : (clientSecretEncrypted ?? existing?.client_secret_encrypted ?? null);
    const nextStatus: McpOAuthStatus =
      !endpointOrClientChanged && existing?.status === "connected" ? "connected" : "pending";

    const connRes = await this.db.query<McpOAuthConnectionRow>(
      `INSERT INTO cc_mcp_oauth_connections (
        id, org_id, user_id, mcp_server_id, server_name, server_url,
        authorization_url, token_url, client_id, client_secret_encrypted,
        scopes_json, status, last_error
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, NULL)
      ON CONFLICT (org_id, user_id, mcp_server_id)
      DO UPDATE SET
        server_name = EXCLUDED.server_name,
        server_url = EXCLUDED.server_url,
        authorization_url = EXCLUDED.authorization_url,
        token_url = EXCLUDED.token_url,
        client_id = EXCLUDED.client_id,
        client_secret_encrypted = $10,
        access_token_encrypted = CASE WHEN $13 THEN NULL ELSE cc_mcp_oauth_connections.access_token_encrypted END,
        refresh_token_encrypted = CASE WHEN $13 THEN NULL ELSE cc_mcp_oauth_connections.refresh_token_encrypted END,
        token_masked = CASE WHEN $13 THEN NULL ELSE cc_mcp_oauth_connections.token_masked END,
        expires_at = CASE WHEN $13 THEN NULL ELSE cc_mcp_oauth_connections.expires_at END,
        scopes_json = EXCLUDED.scopes_json,
        status = CASE WHEN $13 THEN 'pending' WHEN cc_mcp_oauth_connections.status = 'connected' THEN 'connected' ELSE 'pending' END,
        last_error = NULL,
        updated_at = NOW()
      RETURNING *`,
      [
        connectionId,
        ctx.activeOrg.id,
        ctx.user.id,
        input.mcpServerId,
        input.serverName,
        serverUrl,
        authorizationUrl,
        tokenUrl,
        input.clientId,
        nextClientSecretEncrypted,
        JSON.stringify(input.scopes ?? []),
        nextStatus,
        endpointOrClientChanged
      ]
    );
    const connectionRow = connRes.rows[0]!;

    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto
      .createHash("sha256")
      .update(codeVerifier, "utf8")
      .digest("base64url");
    const state = randomTokenHex(18);
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();

    await this.db.query(
      `INSERT INTO cc_mcp_oauth_states (
        state, connection_id, org_id, user_id, mcp_server_id,
        code_verifier_encrypted, redirect_uri, loopback_uri, opener_origin, client_type, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        state,
        connectionRow.id,
        ctx.activeOrg.id,
        ctx.user.id,
        input.mcpServerId,
        encryptSecret(codeVerifier, this.encryptionKey),
        redirectUri,
        loopbackUri,
        openerOrigin,
        input.clientType ?? "web",
        expiresAt
      ]
    );

    const targetUrl = new URL(authorizationUrl);
    targetUrl.searchParams.set("response_type", "code");
    targetUrl.searchParams.set("client_id", input.clientId);
    targetUrl.searchParams.set("redirect_uri", redirectUri);
    targetUrl.searchParams.set("state", state);
    targetUrl.searchParams.set("code_challenge", codeChallenge);
    targetUrl.searchParams.set("code_challenge_method", "S256");
    if ((input.scopes ?? []).length > 0) {
      targetUrl.searchParams.set("scope", input.scopes.join(" "));
    }

    await this.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "mcp_oauth.start",
      targetType: "mcp_oauth_connection",
      targetId: connectionRow.id,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: {
        mcpServerId: input.mcpServerId,
        serverName: input.serverName,
        clientType: input.clientType ?? "web"
      }
    });

    return {
      connection: mapConnectionSummary(connectionRow),
      authorizeUrl: targetUrl.toString(),
      state,
      expiresAt
    };
  }

  /**
   * 查询未过期且未消费的 MCP OAuth 回调目标（本地回环地址或精确工作台 Origin）。
   * @author ding.shichen
   */
  async lookupStateCallbackTarget(
    state: string
  ): Promise<{ loopbackUri: string | null; openerOrigin: string | null } | null> {
    const clean = state.trim();
    if (!clean) return null;
    const res = await this.db.query<{
      loopback_uri: string | null;
      opener_origin: string | null;
      consumed_at: unknown;
      expires_at: unknown;
    }>(
      `SELECT loopback_uri, opener_origin, consumed_at, expires_at
       FROM cc_mcp_oauth_states
       WHERE state = $1 AND mcp_server_id <> $2
       LIMIT 1`,
      [clean, CLOUD_ONE_CLICK_GITHUB_ID]
    );
    const row = res.rows[0];
    if (!row || row.consumed_at) return null;
    if (Date.parse(toIso(row.expires_at)) <= Date.now()) return null;
    return {
      loopbackUri: row.loopback_uri ?? null,
      openerOrigin: row.opener_origin ?? null
    };
  }

  async completeCallback(
    ctx: AuthenticatedContext,
    input: CompleteMcpOAuthCallbackInput
  ): Promise<McpOAuthConnectionSummary> {
    const stateRes = await this.db.query<McpOAuthStateRow>(
      `SELECT * FROM cc_mcp_oauth_states WHERE state = $1`,
      [input.state]
    );
    const stateRow = stateRes.rows[0];
    if (!stateRow) {
      throw new HttpError(404, "OAUTH_STATE_NOT_FOUND", "OAuth 授权状态无效或不存在。");
    }
    assertNotReservedMcpServerId(stateRow.mcp_server_id);

    if (stateRow.org_id !== ctx.activeOrg.id || stateRow.user_id !== ctx.user.id) {
      await this.auditService.record({
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        action: "mcp_oauth.complete",
        targetType: "mcp_oauth_connection",
        targetId: stateRow.connection_id,
        sourceIp: ctx.sourceIp,
        result: "denied",
        detail: { reason: "state_owner_mismatch" }
      });
      throw new HttpError(403, "FORBIDDEN", "当前登录用户与 OAuth 授权发起人不匹配。");
    }

    if (stateRow.consumed_at) {
      throw new HttpError(409, "OAUTH_STATE_CONSUMED", "该 OAuth 授权状态已使用，请重新发起授权。");
    }

    if (Date.parse(toIso(stateRow.expires_at)) <= Date.now()) {
      throw new HttpError(410, "OAUTH_STATE_EXPIRED", "OAuth 授权状态已过期，请重新发起授权。");
    }

    const consumeRes = await this.db.query<{ state: string }>(
      `UPDATE cc_mcp_oauth_states
       SET consumed_at = NOW()
       WHERE state = $1 AND consumed_at IS NULL
       RETURNING state`,
      [input.state]
    );
    if (consumeRes.rows.length === 0) {
      throw new HttpError(409, "OAUTH_STATE_CONSUMED", "该 OAuth 授权状态已被并发消费。");
    }

    const connRes = await this.db.query<McpOAuthConnectionRow>(
      `SELECT * FROM cc_mcp_oauth_connections WHERE id = $1`,
      [stateRow.connection_id]
    );
    const conn = connRes.rows[0];
    if (!conn) {
      throw new HttpError(404, "OAUTH_CONNECTION_NOT_FOUND", "关联的 MCP OAuth 连接配置不存在。");
    }
    assertNotReservedMcpServerId(conn.mcp_server_id);

    const codeVerifier = decryptSecret(stateRow.code_verifier_encrypted, this.encryptionKey);
    const clientSecret = conn.client_secret_encrypted
      ? decryptSecret(conn.client_secret_encrypted, this.encryptionKey)
      : undefined;

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: stateRow.redirect_uri,
      client_id: conn.client_id,
      code_verifier: codeVerifier
    });
    if (clientSecret) {
      form.set("client_secret", clientSecret);
    }

    const exchanged = await this.exchangeTokenWithEndpoint(conn.token_url, form, clientSecret);
    if (!exchanged.ok) {
      await this.db.query(
        `UPDATE cc_mcp_oauth_connections
         SET status = 'error', last_error = $2, updated_at = NOW()
         WHERE id = $1`,
        [conn.id, exchanged.error]
      );
      await this.auditService.record({
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        action: "mcp_oauth.complete",
        targetType: "mcp_oauth_connection",
        targetId: conn.id,
        sourceIp: ctx.sourceIp,
        result: "failed",
        detail: { mcpServerId: conn.mcp_server_id, reason: exchanged.error }
      });
      throw new HttpError(502, "MCP_OAUTH_TOKEN_EXCHANGE_FAILED", exchanged.error);
    }

    const saved = await this.persistTokens(conn.id, exchanged.payload);
    await this.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "mcp_oauth.complete",
      targetType: "mcp_oauth_connection",
      targetId: saved.id,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: {
        mcpServerId: saved.mcpServerId,
        tokenMasked: saved.tokenMasked,
        hasRefreshToken: saved.hasRefreshToken,
        expiresAt: saved.expiresAt
      }
    });
    return saved;
  }

  async refreshToken(
    orgId: string,
    userId: string,
    mcpServerId: string,
    actor?: { email?: string; sourceIp?: string }
  ): Promise<McpOAuthConnectionSummary> {
    assertNotReservedMcpServerId(mcpServerId);
    const res = await this.db.query<McpOAuthConnectionRow>(
      `SELECT * FROM cc_mcp_oauth_connections
       WHERE org_id = $1 AND user_id = $2 AND mcp_server_id = $3`,
      [orgId, userId, mcpServerId]
    );
    const conn = res.rows[0];
    if (!conn) {
      throw new HttpError(404, "OAUTH_CONNECTION_NOT_FOUND", "未找到对应的远程 MCP OAuth 连接。");
    }
    if (!conn.refresh_token_encrypted) {
      throw new HttpError(400, "NO_REFRESH_TOKEN", "当前 OAuth 连接未托管刷新令牌，请重新授权。");
    }

    const refreshSecret = decryptSecret(conn.refresh_token_encrypted, this.encryptionKey);
    const clientSecret = conn.client_secret_encrypted
      ? decryptSecret(conn.client_secret_encrypted, this.encryptionKey)
      : undefined;

    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshSecret,
      client_id: conn.client_id
    });
    if (clientSecret) {
      form.set("client_secret", clientSecret);
    }

    const exchanged = await this.exchangeTokenWithEndpoint(
      conn.token_url,
      form,
      clientSecret,
      refreshSecret
    );
    if (!exchanged.ok) {
      await this.db.query(
        `UPDATE cc_mcp_oauth_connections
         SET status = 'expired', last_error = $2, updated_at = NOW()
         WHERE id = $1`,
        [conn.id, exchanged.error]
      );
      await this.auditService.record({
        orgId,
        actorUserId: userId,
        actorEmail: actor?.email,
        action: "mcp_oauth.refresh",
        targetType: "mcp_oauth_connection",
        targetId: conn.id,
        sourceIp: actor?.sourceIp,
        result: "failed",
        detail: { mcpServerId, reason: exchanged.error }
      });
      throw new HttpError(502, "MCP_OAUTH_REFRESH_FAILED", exchanged.error);
    }

    const saved = await this.persistTokens(conn.id, exchanged.payload);
    await this.auditService.record({
      orgId,
      actorUserId: userId,
      actorEmail: actor?.email,
      action: "mcp_oauth.refresh",
      targetType: "mcp_oauth_connection",
      targetId: saved.id,
      sourceIp: actor?.sourceIp,
      result: "success",
      detail: {
        mcpServerId,
        tokenMasked: saved.tokenMasked,
        expiresAt: saved.expiresAt
      }
    });
    return saved;
  }

  async revokeConnection(ctx: AuthenticatedContext, mcpServerId: string): Promise<{ revoked: boolean }> {
    assertNotReservedMcpServerId(mcpServerId);
    const res = await this.db.query<McpOAuthConnectionRow>(
      `UPDATE cc_mcp_oauth_connections
       SET access_token_encrypted = NULL,
           refresh_token_encrypted = NULL,
           client_secret_encrypted = NULL,
           token_masked = NULL,
           expires_at = NULL,
           status = 'revoked',
           last_error = NULL,
           updated_at = NOW()
       WHERE org_id = $1 AND user_id = $2 AND mcp_server_id = $3
       RETURNING *`,
      [ctx.activeOrg.id, ctx.user.id, mcpServerId]
    );
    if (res.rows.length === 0) {
      return { revoked: false };
    }
    const row = res.rows[0]!;
    await this.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "mcp_oauth.revoke",
      targetType: "mcp_oauth_connection",
      targetId: row.id,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: { mcpServerId }
    });
    return { revoked: true };
  }

  async resolveRuntimeAccessToken(
    orgId: string,
    userId: string,
    mcpServerId: string
  ): Promise<{ connected: boolean; authorizationHeader: string | null; expiresAt: string | null }> {
    const res = await this.db.query<McpOAuthConnectionRow>(
      `SELECT * FROM cc_mcp_oauth_connections
       WHERE org_id = $1 AND user_id = $2 AND mcp_server_id = $3`,
      [orgId, userId, mcpServerId]
    );
    const conn = res.rows[0];
    if (!conn || conn.status !== "connected" || !conn.access_token_encrypted) {
      return { connected: false, authorizationHeader: null, expiresAt: null };
    }

    const expiresIso = conn.expires_at ? toIso(conn.expires_at) : null;
    const expMs = expiresIso ? Date.parse(expiresIso) : null;
    const isNearExpiry = expMs !== null && Number.isFinite(expMs) && expMs - Date.now() <= 60_000;

    if (isNearExpiry) {
      if (conn.refresh_token_encrypted && !isReservedMcpOAuthServerId(mcpServerId)) {
        await this.refreshToken(orgId, userId, mcpServerId);
        const refreshedRes = await this.db.query<McpOAuthConnectionRow>(
          `SELECT * FROM cc_mcp_oauth_connections WHERE id = $1`,
          [conn.id]
        );
        const refreshed = refreshedRes.rows[0];
        if (!refreshed?.access_token_encrypted) {
          return { connected: false, authorizationHeader: null, expiresAt: null };
        }
        const accessToken = decryptSecret(refreshed.access_token_encrypted, this.encryptionKey);
        return {
          connected: true,
          authorizationHeader: `${refreshed.token_type || "Bearer"} ${accessToken}`,
          expiresAt: refreshed.expires_at ? toIso(refreshed.expires_at) : null
        };
      }
      if (expMs !== null && expMs <= Date.now()) {
        await this.db.query(
          `UPDATE cc_mcp_oauth_connections SET status = 'expired', updated_at = NOW() WHERE id = $1`,
          [conn.id]
        );
        return { connected: false, authorizationHeader: null, expiresAt: expiresIso };
      }
    }

    const accessToken = decryptSecret(conn.access_token_encrypted, this.encryptionKey);
    return {
      connected: true,
      authorizationHeader: `${conn.token_type || "Bearer"} ${accessToken}`,
      expiresAt: expiresIso
    };
  }

  private async exchangeTokenWithEndpoint(
    tokenUrl: string,
    form: URLSearchParams,
    ...secretsToRedact: Array<string | undefined>
  ): Promise<
    | { ok: true; payload: { accessToken: string; refreshToken?: string; tokenType: string; expiresAt: string | null } }
    | { ok: false; error: string }
  > {
    const sanitize = (msg: string): string => {
      let clean = msg;
      for (const s of secretsToRedact) {
        if (s && s.length >= 4) {
          clean = clean.replaceAll(s, "[REDACTED]");
        }
      }
      return clean;
    };

    try {
      const safeToken = await this.assertSafePublicOAuthUrl(tokenUrl, "OAuth 令牌端点");
      const response = await this.fetchImpl(safeToken.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: form.toString(),
        redirect: "manual",
        signal: AbortSignal.timeout(this.tokenTimeoutMs)
      });
      if (response.status >= 300 && response.status < 400) {
        return {
          ok: false,
          error: "OAuth 令牌端点禁止重定向，请配置最终公网令牌端点地址。"
        };
      }
      const text = await response.text();
      let data: TokenEndpointPayload = {};
      if (text) {
        try {
          data = JSON.parse(text) as TokenEndpointPayload;
        } catch {
          const qs = new URLSearchParams(text);
          data = {
            access_token: qs.get("access_token") ?? undefined,
            refresh_token: qs.get("refresh_token") ?? undefined,
            token_type: qs.get("token_type") ?? undefined,
            expires_in: qs.get("expires_in") ? Number(qs.get("expires_in")) : undefined,
            error: qs.get("error") ?? undefined,
            error_description: qs.get("error_description") ?? undefined
          };
        }
      }
      if (!response.ok || !data.access_token) {
        const detail = data.error_description || data.error || `HTTP ${response.status}`;
        return { ok: false, error: sanitize(`OAuth 令牌换取失败：${detail}`) };
      }
      const expiresAt =
        typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
          ? new Date(Date.now() + data.expires_in * 1000).toISOString()
          : null;
      return {
        ok: true,
        payload: {
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          tokenType: data.token_type?.trim() || "Bearer",
          expiresAt
        }
      };
    } catch (err) {
      return {
        ok: false,
        error: sanitize(`OAuth 令牌请求异常：${err instanceof Error ? err.message : String(err)}`)
      };
    }
  }

  private async persistTokens(
    connectionId: string,
    payload: { accessToken: string; refreshToken?: string; tokenType: string; expiresAt: string | null }
  ): Promise<McpOAuthConnectionSummary> {
    const accessEncrypted = encryptSecret(payload.accessToken, this.encryptionKey);
    const refreshEncrypted = payload.refreshToken
      ? encryptSecret(payload.refreshToken, this.encryptionKey)
      : null;
    const masked = maskApiKey(payload.accessToken);
    const res = await this.db.query<McpOAuthConnectionRow>(
      `UPDATE cc_mcp_oauth_connections
       SET access_token_encrypted = $2,
           refresh_token_encrypted = COALESCE($3, refresh_token_encrypted),
           token_type = $4,
           token_masked = $5,
           expires_at = $6,
           status = 'connected',
           last_error = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [connectionId, accessEncrypted, refreshEncrypted, payload.tokenType, masked, payload.expiresAt]
    );
    return mapConnectionSummary(res.rows[0]!);
  }
}
