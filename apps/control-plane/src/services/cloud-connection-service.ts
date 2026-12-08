import crypto from "node:crypto";
import {
  buildCloudGitHubMcpServerConfig,
  CLOUD_ONE_CLICK_GITHUB_GIT_BASE_URL_KEY,
  CLOUD_ONE_CLICK_GITHUB_ID,
  DEFAULT_GITHUB_GIT_BASE_URL,
  DEFAULT_GITHUB_REMOTE_MCP_URL,
  type CloudConnectionAuthMethod,
  type CloudConnectionProviderId,
  type CloudConnectionStatus,
  type CloudConnectionSummary,
  type CloudOneClickMcpValidationOptions,
  type McpServerConfig,
  type StartCloudConnectionOAuthInput,
  type StartCloudConnectionOAuthResponse
} from "@tracking-harness/protocol";
import type { AuthenticatedContext } from "../auth/auth-service.js";
import type { ControlPlaneDatabase } from "../db/client.js";
import { decryptSecret, encryptSecret, maskApiKey, randomTokenHex } from "../db/crypto.js";
import { HttpError, newId, toIso } from "../errors.js";
import type { AuditService } from "./audit-service.js";

const DEFAULT_GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const DEFAULT_GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";
const DEFAULT_GITHUB_SCOPES = ["repo", "read:user", "read:org"] as const;

export interface GitHubCloudConnectionConfig {
  clientId?: string;
  clientSecret?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  apiBaseUrl?: string;
  mcpUrl?: string;
  gitBaseUrl?: string;
  scopes?: string[];
}

export interface CloudConnectionServiceOptions {
  encryptionKey?: string;
  fetchImpl?: typeof fetch;
  github?: GitHubCloudConnectionConfig;
}

interface CloudConnectionRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  user_id: string;
  mcp_server_id: string;
  provider_id: string | null;
  auth_method: CloudConnectionAuthMethod | null;
  account_login: string | null;
  account_name: string | null;
  account_avatar_url: string | null;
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
  status: "pending" | "connected" | "expired" | "revoked" | "error";
  last_error: string | null;
  created_at: unknown;
  updated_at: unknown;
}

interface CloudOAuthStateRow extends Record<string, unknown> {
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

interface GitHubTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface GitHubUserProfile {
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

function parseScopesEnv(raw?: string): string[] | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const list = trimmed
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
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

function redactSecretFromText(raw: string, secrets: readonly (string | undefined)[]): string {
  let clean = raw;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      clean = clean.replaceAll(secret, "[REDACTED]");
    }
  }
  return clean
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [REDACTED]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,})\b/gi, "[REDACTED]");
}

function mapStatusToPublic(row: CloudConnectionRow | undefined): CloudConnectionStatus {
  if (!row || row.status === "revoked") return "disconnected";
  if (row.status === "pending" && !row.access_token_encrypted) return "pending";
  if (row.status === "connected") {
    if (!row.access_token_encrypted) return "disconnected";
    return "connected";
  }
  if (row.status === "expired") return "expired";
  if (row.status === "error") return "error";
  return "disconnected";
}

function buildAccountLabel(row: CloudConnectionRow | undefined): string | null {
  if (!row) return null;
  if (row.account_login?.trim()) {
    return `@${row.account_login.trim()}`;
  }
  if (row.account_name?.trim()) {
    return row.account_name.trim();
  }
  return null;
}

/**
 * 云端受控一键连接服务（目前支持官方 GitHub 远程服务）：
 * - 用户只需点一下「连接 GitHub」完成授权，不填写客户端编号、端点地址或命令；
 * - 令牌以 AES-256-GCM 密文托管于中控，摘要接口严禁返回令牌、掩码或内部地址；
 * - 个人访问令牌仅作为退路按需接入，统一归属当前组织与用户，供会话和自有 Bot 共用。
 * @author ding.shichen
 */
export class CloudConnectionService {
  private readonly encryptionKey?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly github: {
    clientId: string;
    clientSecret: string;
    authorizeUrl: string;
    tokenUrl: string;
    apiBaseUrl: string;
    mcpUrl: string;
    gitBaseUrl: string;
    scopes: string[];
  };

  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly auditService: AuditService,
    options: CloudConnectionServiceOptions = {}
  ) {
    this.encryptionKey = options.encryptionKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    const cfg = options.github ?? {};
    this.github = {
      clientId: (cfg.clientId ?? process.env.GITHUB_OAUTH_CLIENT_ID ?? "").trim(),
      clientSecret: (cfg.clientSecret ?? process.env.GITHUB_OAUTH_CLIENT_SECRET ?? "").trim(),
      authorizeUrl: (
        cfg.authorizeUrl ??
        process.env.GITHUB_OAUTH_AUTHORIZE_URL ??
        DEFAULT_GITHUB_AUTHORIZE_URL
      ).trim(),
      tokenUrl: (
        cfg.tokenUrl ??
        process.env.GITHUB_OAUTH_TOKEN_URL ??
        DEFAULT_GITHUB_TOKEN_URL
      ).trim(),
      apiBaseUrl: (
        cfg.apiBaseUrl ??
        process.env.GITHUB_API_BASE_URL ??
        DEFAULT_GITHUB_API_BASE_URL
      )
        .trim()
        .replace(/\/+$/, ""),
      mcpUrl: (
        cfg.mcpUrl ??
        process.env.GITHUB_MCP_URL ??
        DEFAULT_GITHUB_REMOTE_MCP_URL
      ).trim(),
      gitBaseUrl: (
        cfg.gitBaseUrl ??
        process.env.GITHUB_GIT_BASE_URL ??
        DEFAULT_GITHUB_GIT_BASE_URL
      )
        .trim()
        .replace(/\/+$/, ""),
      scopes:
        cfg.scopes && cfg.scopes.length > 0
          ? cfg.scopes
          : (parseScopesEnv(process.env.GITHUB_OAUTH_SCOPES) ?? [...DEFAULT_GITHUB_SCOPES])
    };
  }

  getValidationOptions(): CloudOneClickMcpValidationOptions | undefined {
    if (this.github.mcpUrl !== DEFAULT_GITHUB_REMOTE_MCP_URL) {
      return { allowedGithubUrl: this.github.mcpUrl };
    }
    return undefined;
  }

  getAllowedEndpointsMap(): Record<string, string> | undefined {
    const out: Record<string, string> = {};
    if (this.github.mcpUrl !== DEFAULT_GITHUB_REMOTE_MCP_URL) {
      out[CLOUD_ONE_CLICK_GITHUB_ID] = this.github.mcpUrl;
    }
    if (this.github.gitBaseUrl && this.github.gitBaseUrl !== DEFAULT_GITHUB_GIT_BASE_URL) {
      out[CLOUD_ONE_CLICK_GITHUB_GIT_BASE_URL_KEY] = this.github.gitBaseUrl;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  getGitHubMcpUrl(): string {
    return this.github.mcpUrl;
  }

  assertSupportedProvider(providerId: string): CloudConnectionProviderId {
    if (providerId !== CLOUD_ONE_CLICK_GITHUB_ID) {
      throw new HttpError(404, "CLOUD_CONNECTION_NOT_SUPPORTED", `不支持的云端连接类型：${providerId}`);
    }
    return CLOUD_ONE_CLICK_GITHUB_ID;
  }

  private toSummary(row: CloudConnectionRow | undefined): CloudConnectionSummary {
    const status = mapStatusToPublic(row);
    const connected = status === "connected";
    const accountLabel =
      status === "connected" || status === "expired" ? buildAccountLabel(row) : null;
    return {
      id: CLOUD_ONE_CLICK_GITHUB_ID,
      name: "GitHub",
      status,
      connected,
      accountLabel,
      accountLogin:
        status === "connected" || status === "expired" ? (row?.account_login ?? null) : null,
      accountName:
        status === "connected" || status === "expired" ? (row?.account_name ?? null) : null,
      accountAvatarUrl:
        status === "connected" || status === "expired" ? (row?.account_avatar_url ?? null) : null,
      authMethod:
        status === "connected" || status === "expired" ? (row?.auth_method ?? "oauth") : null,
      oauthAvailable: Boolean(this.github.clientId),
      patFallbackAvailable: true,
      lastError: status === "error" || status === "expired" ? (row?.last_error ?? null) : null,
      updatedAt: row?.updated_at ? toIso(row.updated_at) : null
    };
  }

  private async findGitHubRow(orgId: string, userId: string): Promise<CloudConnectionRow | undefined> {
    const res = await this.db.query<CloudConnectionRow>(
      `SELECT * FROM cc_mcp_oauth_connections
       WHERE org_id = $1 AND user_id = $2 AND mcp_server_id = $3
       LIMIT 1`,
      [orgId, userId, CLOUD_ONE_CLICK_GITHUB_ID]
    );
    const row = res.rows[0];
    if (!row) return undefined;

    if (row.status === "connected" && row.expires_at && !row.refresh_token_encrypted) {
      const expMs = Date.parse(toIso(row.expires_at));
      if (Number.isFinite(expMs) && expMs <= Date.now()) {
        const updatedRes = await this.db.query<CloudConnectionRow>(
          `UPDATE cc_mcp_oauth_connections
           SET status = 'expired',
               last_error = COALESCE(last_error, 'GitHub 授权已失效，请重新连接。'),
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [row.id]
        );
        return updatedRes.rows[0] ?? row;
      }
    }
    return row;
  }

  async listConnections(orgId: string, userId: string): Promise<CloudConnectionSummary[]> {
    const row = await this.findGitHubRow(orgId, userId);
    return [this.toSummary(row)];
  }

  async startGitHubOAuth(
    ctx: AuthenticatedContext,
    input: StartCloudConnectionOAuthInput,
    publicBaseUrl: string,
    options?: { openerOrigin?: string | null }
  ): Promise<StartCloudConnectionOAuthResponse> {
    if (!this.github.clientId) {
      throw new HttpError(
        503,
        "GITHUB_OAUTH_NOT_CONFIGURED",
        "当前环境未开启一键授权，可使用个人访问令牌连接。"
      );
    }

    let loopbackUri: string | null = null;
    if (input.loopbackUri) {
      if (input.clientType !== "desktop") {
        throw new HttpError(400, "INVALID_LOOPBACK_URI", "仅桌面客户端允许使用本地回环回调。");
      }
      loopbackUri = assertLoopbackRedirectUri(input.loopbackUri);
    }

    const redirectUri = `${publicBaseUrl.replace(/\/+$/, "")}/api/cloud-connections/github/callback`;
    const existing = await this.findGitHubRow(ctx.activeOrg.id, ctx.user.id);
    const connectionId = existing?.id ?? newId("mcpoa");
    const clientSecretEncrypted = this.github.clientSecret
      ? encryptSecret(this.github.clientSecret, this.encryptionKey)
      : null;

    const connRes = await this.db.query<CloudConnectionRow>(
      `INSERT INTO cc_mcp_oauth_connections (
         id, org_id, user_id, mcp_server_id, provider_id, auth_method,
         server_name, server_url, authorization_url, token_url, client_id, client_secret_encrypted,
         scopes_json, status, last_error
       ) VALUES ($1,$2,$3,$4,$5,'oauth','GitHub',$6,$7,$8,$9,$10,$11::jsonb,$12,NULL)
       ON CONFLICT (org_id, user_id, mcp_server_id)
       DO UPDATE SET
         provider_id = EXCLUDED.provider_id,
         server_name = EXCLUDED.server_name,
         server_url = EXCLUDED.server_url,
         authorization_url = EXCLUDED.authorization_url,
         token_url = EXCLUDED.token_url,
         client_id = EXCLUDED.client_id,
         client_secret_encrypted = COALESCE($10, cc_mcp_oauth_connections.client_secret_encrypted),
         scopes_json = EXCLUDED.scopes_json,
         status = CASE WHEN cc_mcp_oauth_connections.status = 'connected' THEN 'connected' ELSE 'pending' END,
         last_error = NULL,
         updated_at = NOW()
       RETURNING *`,
      [
        connectionId,
        ctx.activeOrg.id,
        ctx.user.id,
        CLOUD_ONE_CLICK_GITHUB_ID,
        CLOUD_ONE_CLICK_GITHUB_ID,
        this.github.mcpUrl,
        this.github.authorizeUrl,
        this.github.tokenUrl,
        this.github.clientId,
        clientSecretEncrypted,
        JSON.stringify(this.github.scopes),
        existing?.status === "connected" ? "connected" : "pending"
      ]
    );
    const connectionRow = connRes.rows[0]!;

    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier, "utf8").digest("base64url");
    const state = randomTokenHex(18);
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();

    const openerOrigin = options?.openerOrigin?.trim() || null;

    await this.db.query(
      `INSERT INTO cc_mcp_oauth_states (
         state, connection_id, org_id, user_id, mcp_server_id,
         code_verifier_encrypted, redirect_uri, loopback_uri, opener_origin, client_type, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        state,
        connectionRow.id,
        ctx.activeOrg.id,
        ctx.user.id,
        CLOUD_ONE_CLICK_GITHUB_ID,
        encryptSecret(codeVerifier, this.encryptionKey),
        redirectUri,
        loopbackUri,
        openerOrigin,
        input.clientType ?? "web",
        expiresAt
      ]
    );

    const authorizeUrl = new URL(this.github.authorizeUrl);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", this.github.clientId);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("code_challenge", codeChallenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    if (this.github.scopes.length > 0) {
      authorizeUrl.searchParams.set("scope", this.github.scopes.join(" "));
    }

    await this.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "cloud_connection.oauth.start",
      targetType: "cloud_connection",
      targetId: CLOUD_ONE_CLICK_GITHUB_ID,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: { providerId: CLOUD_ONE_CLICK_GITHUB_ID, clientType: input.clientType ?? "web" }
    });

    return {
      connection: this.toSummary(connectionRow),
      authorizeUrl: authorizeUrl.toString(),
      state,
      expiresAt
    };
  }

  /**
   * 查询未过期且未消费的 GitHub OAuth 回调目标（本地回环地址或精确工作台 Origin）。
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
       WHERE state = $1 AND mcp_server_id = $2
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

  async lookupStateLoopbackUri(state: string): Promise<string | null> {
    const target = await this.lookupStateCallbackTarget(state);
    return target?.loopbackUri ?? null;
  }

  async completeGitHubOAuthCallback(
    ctx: AuthenticatedContext,
    input: { state: string; code: string }
  ): Promise<CloudConnectionSummary> {
    const stateRes = await this.db.query<CloudOAuthStateRow>(
      `SELECT * FROM cc_mcp_oauth_states WHERE state = $1 AND mcp_server_id = $2`,
      [input.state, CLOUD_ONE_CLICK_GITHUB_ID]
    );
    const stateRow = stateRes.rows[0];
    if (!stateRow) {
      throw new HttpError(404, "OAUTH_STATE_NOT_FOUND", "GitHub 授权会话无效，请重试。");
    }
    if (stateRow.org_id !== ctx.activeOrg.id || stateRow.user_id !== ctx.user.id) {
      await this.auditService.record({
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        action: "cloud_connection.oauth.complete",
        targetType: "cloud_connection",
        targetId: CLOUD_ONE_CLICK_GITHUB_ID,
        sourceIp: ctx.sourceIp,
        result: "denied",
        detail: { reason: "state_owner_mismatch" }
      });
      throw new HttpError(403, "FORBIDDEN", "当前登录账号与发起 GitHub 授权的账号不一致。");
    }
    if (stateRow.consumed_at) {
      throw new HttpError(409, "OAUTH_STATE_CONSUMED", "本次授权已完成或已失效，请重新连接。");
    }
    if (Date.parse(toIso(stateRow.expires_at)) <= Date.now()) {
      throw new HttpError(410, "OAUTH_STATE_EXPIRED", "GitHub 授权已超时，请重新连接。");
    }

    const consumeRes = await this.db.query<{ state: string }>(
      `UPDATE cc_mcp_oauth_states
       SET consumed_at = NOW()
       WHERE state = $1 AND consumed_at IS NULL
       RETURNING state`,
      [input.state]
    );
    if (consumeRes.rows.length === 0) {
      throw new HttpError(409, "OAUTH_STATE_CONSUMED", "本次授权已被处理，请勿重复提交。");
    }

    const connRes = await this.db.query<CloudConnectionRow>(
      `SELECT * FROM cc_mcp_oauth_connections WHERE id = $1`,
      [stateRow.connection_id]
    );
    const conn = connRes.rows[0];
    if (!conn) {
      throw new HttpError(404, "CONNECTION_NOT_FOUND", "未找到对应的 GitHub 连接记录。");
    }

    const codeVerifier = decryptSecret(stateRow.code_verifier_encrypted, this.encryptionKey);
    const clientSecret = conn.client_secret_encrypted
      ? decryptSecret(conn.client_secret_encrypted, this.encryptionKey)
      : this.github.clientSecret || undefined;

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

    const exchanged = await this.exchangeGitHubToken(conn.token_url, form, clientSecret);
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
        action: "cloud_connection.oauth.complete",
        targetType: "cloud_connection",
        targetId: CLOUD_ONE_CLICK_GITHUB_ID,
        sourceIp: ctx.sourceIp,
        result: "failed",
        detail: { providerId: CLOUD_ONE_CLICK_GITHUB_ID, reason: exchanged.error }
      });
      throw new HttpError(502, "GITHUB_OAUTH_EXCHANGE_FAILED", exchanged.error);
    }

    const profile = await this.fetchGitHubUserProfile(exchanged.payload.accessToken).catch(
      (err) => {
        const msg = redactSecretFromText(
          err instanceof Error ? err.message : String(err),
          [exchanged.payload.accessToken, exchanged.payload.refreshToken, clientSecret]
        );
        throw new HttpError(502, "GITHUB_PROFILE_FETCH_FAILED", `获取 GitHub 账号信息失败：${msg}`);
      }
    );

    const savedRes = await this.db.query<CloudConnectionRow>(
      `UPDATE cc_mcp_oauth_connections
       SET provider_id = $2,
           auth_method = 'oauth',
           server_name = 'GitHub',
           server_url = $3,
           access_token_encrypted = $4,
           refresh_token_encrypted = COALESCE($5, refresh_token_encrypted),
           token_type = $6,
           token_masked = $7,
           expires_at = $8,
           account_login = $9,
           account_name = $10,
           account_avatar_url = $11,
           status = 'connected',
           last_error = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        conn.id,
        CLOUD_ONE_CLICK_GITHUB_ID,
        this.github.mcpUrl,
        encryptSecret(exchanged.payload.accessToken, this.encryptionKey),
        exchanged.payload.refreshToken
          ? encryptSecret(exchanged.payload.refreshToken, this.encryptionKey)
          : null,
        exchanged.payload.tokenType,
        maskApiKey(exchanged.payload.accessToken),
        exchanged.payload.expiresAt,
        profile.login,
        profile.name,
        profile.avatarUrl
      ]
    );

    const savedRow = savedRes.rows[0]!;
    await this.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "cloud_connection.oauth.complete",
      targetType: "cloud_connection",
      targetId: CLOUD_ONE_CLICK_GITHUB_ID,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: {
        providerId: CLOUD_ONE_CLICK_GITHUB_ID,
        accountLogin: profile.login,
        hasRefreshToken: Boolean(savedRow.refresh_token_encrypted)
      }
    });
    return this.toSummary(savedRow);
  }

  async connectGitHubWithPat(
    ctx: AuthenticatedContext,
    rawToken: string
  ): Promise<CloudConnectionSummary> {
    const token = rawToken.trim();
    if (!token || token.length < 8) {
      throw new HttpError(400, "GITHUB_PAT_INVALID", "个人访问令牌格式无效。");
    }

    let profile: GitHubUserProfile;
    try {
      profile = await this.fetchGitHubUserProfile(token);
    } catch (err) {
      await this.auditService.record({
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        action: "cloud_connection.pat.connect",
        targetType: "cloud_connection",
        targetId: CLOUD_ONE_CLICK_GITHUB_ID,
        sourceIp: ctx.sourceIp,
        result: "failed",
        detail: { providerId: CLOUD_ONE_CLICK_GITHUB_ID }
      });
      const reason = redactSecretFromText(
        err instanceof Error ? err.message : String(err),
        [token]
      );
      throw new HttpError(400, "GITHUB_PAT_INVALID", `个人访问令牌无效或无法访问 GitHub：${reason}`);
    }

    const existing = await this.findGitHubRow(ctx.activeOrg.id, ctx.user.id);
    const connectionId = existing?.id ?? newId("mcpoa");
    const res = await this.db.query<CloudConnectionRow>(
      `INSERT INTO cc_mcp_oauth_connections (
         id, org_id, user_id, mcp_server_id, provider_id, auth_method,
         server_name, server_url, authorization_url, token_url, client_id, client_secret_encrypted,
         scopes_json, access_token_encrypted, refresh_token_encrypted, token_type, token_masked,
         expires_at, account_login, account_name, account_avatar_url, status, last_error
       ) VALUES ($1,$2,$3,$4,$5,'pat','GitHub',$6,$7,$8,$9,NULL,'[]'::jsonb,$10,NULL,'Bearer',$11,NULL,$12,$13,$14,'connected',NULL)
       ON CONFLICT (org_id, user_id, mcp_server_id)
       DO UPDATE SET
         provider_id = EXCLUDED.provider_id,
         auth_method = 'pat',
         server_name = 'GitHub',
         server_url = EXCLUDED.server_url,
         access_token_encrypted = EXCLUDED.access_token_encrypted,
         refresh_token_encrypted = NULL,
         token_type = 'Bearer',
         token_masked = EXCLUDED.token_masked,
         expires_at = NULL,
         account_login = EXCLUDED.account_login,
         account_name = EXCLUDED.account_name,
         account_avatar_url = EXCLUDED.account_avatar_url,
         status = 'connected',
         last_error = NULL,
         updated_at = NOW()
       RETURNING *`,
      [
        connectionId,
        ctx.activeOrg.id,
        ctx.user.id,
        CLOUD_ONE_CLICK_GITHUB_ID,
        CLOUD_ONE_CLICK_GITHUB_ID,
        this.github.mcpUrl,
        this.github.authorizeUrl,
        this.github.tokenUrl,
        this.github.clientId || "github-pat",
        encryptSecret(token, this.encryptionKey),
        maskApiKey(token),
        profile.login,
        profile.name,
        profile.avatarUrl
      ]
    );
    const savedRow = res.rows[0]!;
    await this.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "cloud_connection.pat.connect",
      targetType: "cloud_connection",
      targetId: CLOUD_ONE_CLICK_GITHUB_ID,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: {
        providerId: CLOUD_ONE_CLICK_GITHUB_ID,
        authMethod: "pat",
        accountLogin: profile.login
      }
    });
    return this.toSummary(savedRow);
  }

  async disconnectConnection(
    ctx: AuthenticatedContext,
    providerId: CloudConnectionProviderId
  ): Promise<CloudConnectionSummary> {
    this.assertSupportedProvider(providerId);
    const res = await this.db.query<CloudConnectionRow>(
      `UPDATE cc_mcp_oauth_connections
       SET access_token_encrypted = NULL,
           refresh_token_encrypted = NULL,
           client_secret_encrypted = NULL,
           token_masked = NULL,
           expires_at = NULL,
           account_login = NULL,
           account_name = NULL,
           account_avatar_url = NULL,
           status = 'revoked',
           last_error = NULL,
           updated_at = NOW()
       WHERE org_id = $1 AND user_id = $2 AND mcp_server_id = $3
       RETURNING *`,
      [ctx.activeOrg.id, ctx.user.id, providerId]
    );

    // 同步移除云端设置中可能存在的该连接开关偏好及插件引用，防止后续重新连接时残留异常绑定
    const settingsRes = await this.db.query<{ settings_json: unknown }>(
      `SELECT settings_json FROM cc_user_cloud_settings WHERE org_id = $1 AND user_id = $2`,
      [ctx.activeOrg.id, ctx.user.id]
    );
    const rawSettings = settingsRes.rows[0]?.settings_json;
    if (rawSettings && typeof rawSettings === "object" && !Array.isArray(rawSettings)) {
      const obj = { ...(rawSettings as Record<string, unknown>) };
      let changed = false;
      if (Array.isArray(obj.mcpServers)) {
        const filtered = obj.mcpServers.filter(
          (item) => !(item && typeof item === "object" && (item as { id?: unknown }).id === providerId)
        );
        if (filtered.length !== obj.mcpServers.length) {
          obj.mcpServers = filtered;
          changed = true;
        }
      }
      if (Array.isArray(obj.plugins)) {
        const nextPlugins = obj.plugins.map((pl) => {
          if (pl && typeof pl === "object" && Array.isArray((pl as { mcpServerIds?: unknown }).mcpServerIds)) {
            const ids = ((pl as { mcpServerIds: unknown[] }).mcpServerIds).filter((id) => id !== providerId);
            if (ids.length !== (pl as { mcpServerIds: unknown[] }).mcpServerIds.length) {
              changed = true;
              return { ...(pl as Record<string, unknown>), mcpServerIds: ids };
            }
          }
          return pl;
        });
        obj.plugins = nextPlugins;
      }
      if (changed) {
        await this.db.query(
          `UPDATE cc_user_cloud_settings
           SET settings_json = $3::jsonb, updated_at = NOW()
           WHERE org_id = $1 AND user_id = $2`,
          [ctx.activeOrg.id, ctx.user.id, JSON.stringify(obj)]
        );
      }
    }

    await this.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "cloud_connection.disconnect",
      targetType: "cloud_connection",
      targetId: providerId,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: { providerId }
    });

    return this.toSummary(res.rows[0]);
  }

  async markConnectionExpired(
    orgId: string,
    userId: string,
    providerId: string,
    reason?: string
  ): Promise<void> {
    if (providerId !== CLOUD_ONE_CLICK_GITHUB_ID) return;
    await this.db.query(
      `UPDATE cc_mcp_oauth_connections
       SET status = 'expired',
           last_error = $4,
           updated_at = NOW()
       WHERE org_id = $1
         AND user_id = $2
         AND mcp_server_id = $3
         AND status = 'connected'`,
      [orgId, userId, providerId, reason?.trim() || "GitHub 授权已失效，请重新连接。"]
    );
  }

  /**
   * 获取用户在云端当前已连通的有效一键连接配置（仅当真实存在可用凭据时才返回，否则为空）。
   * 严禁把令牌本身写入返回配置对象。
   * @author ding.shichen
   */
  async getActiveCloudMcpServersForUser(orgId: string, userId: string): Promise<McpServerConfig[]> {
    const row = await this.findGitHubRow(orgId, userId);
    if (!row || row.status !== "connected" || !row.access_token_encrypted) {
      return [];
    }
    return [
      buildCloudGitHubMcpServerConfig({
        url: this.github.mcpUrl,
        enabled: true,
        status: "connected"
      })
    ];
  }

  private async exchangeGitHubToken(
    tokenUrl: string,
    form: URLSearchParams,
    clientSecret?: string
  ): Promise<
    | {
        ok: true;
        payload: {
          accessToken: string;
          refreshToken?: string;
          tokenType: string;
          expiresAt: string | null;
        };
      }
    | { ok: false; error: string }
  > {
    const secrets = [clientSecret, form.get("code") ?? undefined];
    try {
      const response = await this.fetchImpl(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: form.toString()
      });
      const text = await response.text();
      let data: GitHubTokenResponse = {};
      if (text) {
        try {
          data = JSON.parse(text) as GitHubTokenResponse;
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
        return {
          ok: false,
          error: redactSecretFromText(`GitHub 授权失败：${detail}`, secrets)
        };
      }
      const expiresAt =
        typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
          ? new Date(Date.now() + data.expires_in * 1000).toISOString()
          : null;
      const rawType = data.token_type?.trim() || "Bearer";
      return {
        ok: true,
        payload: {
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          tokenType: rawType.toLowerCase() === "bearer" ? "Bearer" : rawType,
          expiresAt
        }
      };
    } catch (err) {
      return {
        ok: false,
        error: redactSecretFromText(
          `GitHub 授权请求失败：${err instanceof Error ? err.message : String(err)}`,
          secrets
        )
      };
    }
  }

  private async fetchGitHubUserProfile(accessToken: string): Promise<GitHubUserProfile> {
    const res = await this.fetchImpl(`${this.github.apiBaseUrl}/user`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "tracking-harness"
      }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const payload = (await res.json()) as {
      login?: unknown;
      name?: unknown;
      avatar_url?: unknown;
    };
    const login = typeof payload.login === "string" ? payload.login.trim() : "";
    if (!login) {
      throw new Error("GitHub 账号信息缺少用户名");
    }
    return {
      login,
      name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : null,
      avatarUrl:
        typeof payload.avatar_url === "string" && payload.avatar_url.trim()
          ? payload.avatar_url.trim()
          : null
    };
  }
}
