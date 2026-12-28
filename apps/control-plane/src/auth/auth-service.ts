import crypto from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import {
  DEFAULT_ALLOWED_PERMISSION_MODES,
  DEFAULT_MCP_SECURITY_POLICY,
  McpSecurityPolicySchema,
  normalizeAllowedPermissionModes,
  normalizePermissionMode,
  normalizeToolRulePatternList,
  type AuthBootstrapRequest,
  type AuthLoginRequest,
  type AuthMeResponse,
  type AuthSessionSummary,
  type AuthStatusResponse,
  type AuthTokensResponse,
  type AuthUser,
  type BotAvatarUploadResponse,
  type ChangeMyPasswordInput,
  type McpSecurityPolicy,
  type OrganizationSummary,
  type OrgMembershipItem,
  type OrgRole,
  type PermissionMode,
  type PlatformRole,
  type ReasoningEffort,
  type SsoAuthorizeRequest,
  type SsoAuthorizeResponse,
  type SsoClientType,
  type SsoExchangeRequest,
  type UpdateMyProfileInput,
  type UserStatus,
  type WsTicketPurpose,
  type WsTicketRequest,
  type WsTicketResponse
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase, PgQueryable } from "../db/client.js";
import {
  DUMMY_PASSWORD_HASH,
  hashPassword,
  randomTokenHex,
  sha256Hex,
  verifyPassword
} from "../db/crypto.js";
import { escapeSqlLikePattern, parsePaginationParams } from "../db/pagination.js";
import { HttpError, newId, toIso, toNullableIso, toStringArray } from "../errors.js";
import type { AuditService } from "../services/audit-service.js";
import { parseOrgWebToolsConfig } from "../services/web-tools-service.js";
import {
  BOT_AVATAR_COLOR_SET,
  BOT_AVATAR_DECLARED_MIMES,
  BOT_AVATAR_MAX_BYTES,
  BOT_AVATAR_PRESET_SET,
  buildUserAvatarUrl,
  detectBotAvatarMime,
  mapUserAvatar,
  USER_AVATAR_ID_RE
} from "../chat/types.js";
import { DisabledOidcAuthProvider, type IOidcAuthProvider } from "./oidc-provider.js";

export interface AuthenticatedContext {
  user: AuthUser;
  activeOrg: OrganizationSummary;
  orgRole: OrgRole;
  organizations: OrgMembershipItem[];
  sessionId: string;
  sourceIp?: string;
}

export interface LlmExecutionTokenPayload {
  orgId: string;
  userId: string;
  workspaceId: string;
  sessionId?: string;
  /** Desktop 本地守护进程绑定的登录会话 ID（cc_auth_sessions.id），用于本地长回合续期与吊销联动。 */
  authSessionId?: string;
  allowCloudConnections?: boolean;
  /** 云端一键连接归属用户 ID（默认等于 userId；群聊 Bot Worker 代执行时指向 Bot 所有者）。 */
  cloudConnectionUserId?: string;
  /** 不可重置的续期链初始签发时间（Unix 秒），防止连续刷新绕过 24h 最大寿命上限。 */
  rootIat?: number;
}

export interface AuthServiceOptions {
  jwtSecret?: string;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
  bootstrapSessionTtlSec?: number;
  wsTicketTtlSec?: number;
  ssoCodeTtlSec?: number;
  portalUrl?: string;
  allowedRedirectOrigins?: string[];
  nodeEnv?: string;
  oidcProvider?: IOidcAuthProvider;
  onSessionRevoked?: (userId: string, sessionId?: string) => void | Promise<void>;
}

interface SsoAuthCodeRow extends Record<string, unknown> {
  id: string;
  code_hash: string;
  user_id: string;
  org_id: string;
  client_type: SsoClientType;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: "S256";
  device_label: string;
  expires_at: unknown;
  consumed_at: unknown;
  created_at: unknown;
}

interface WsTicketRow extends Record<string, unknown> {
  ticket_hash: string;
  user_id: string;
  org_id: string;
  workspace_id: string | null;
  session_id: string | null;
  terminal_id: string | null;
  auth_session_id?: string | null;
  purpose: WsTicketPurpose;
  expires_at: unknown;
  consumed_at: unknown;
}

interface OrgRow extends Record<string, unknown> {
  id: string;
  slug: string;
  name: string;
  status: "active" | "suspended";
  default_permission_mode: PermissionMode;
  allowed_permission_modes: unknown;
  denied_tools?: unknown;
  max_sandboxes: number;
  max_running_sandboxes: number;
  max_running_session_spaces?: number;
  max_retained_session_spaces?: number;
  session_space_retention_days?: number;
  session_space_idle_timeout_minutes?: number;
  sandbox_image: string;
  system_instructions_prefix: string;
  bot_model_id?: string | null;
  bot_reasoning_effort?: ReasoningEffort | null;
  bot_router_model_id?: string | null;
  bot_router_reasoning_effort?: ReasoningEffort | null;
  bot_max_workers?: number | null;
  auto_permission_classifier_model_id?: string | null;
  default_image_model_id?: string | null;
  default_video_model_id?: string | null;
  max_browser_slots?: number | null;
  browser_lease_idle_timeout_sec?: number | null;
  browser_takeover_timeout_sec?: number | null;
  mcp_policy_json?: unknown;
  web_tools_config_json?: unknown;
  created_at: unknown;
  updated_at: unknown;
}

interface UserRow extends Record<string, unknown> {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  platform_role: PlatformRole;
  status: UserStatus;
  avatar_kind?: string | null;
  avatar_preset_id?: string | null;
  avatar_color?: string | null;
  avatar_asset_id?: string | null;
  last_login_at: unknown;
  created_at: unknown;
}

interface UserAvatarRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  is_attached: boolean;
  mime_type: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  byte_size: number;
  data_base64: string;
  created_at: unknown;
}

interface AuthSessionRow extends Record<string, unknown> {
  id: string;
  family_id?: string | null;
  user_id: string;
  active_org_id: string;
  refresh_token_hash: string;
  device_label: string;
  session_kind?: "standard" | "bootstrap" | null;
  ip_address: string | null;
  user_agent: string | null;
  expires_at: unknown;
  revoked_at: unknown;
  created_at: unknown;
  last_seen_at: unknown;
}

const BOOTSTRAP_SESSION_DEVICE_LABEL = "初始化引导控制台";

function isBootstrapSessionRow(row: Pick<AuthSessionRow, "session_kind" | "device_label">): boolean {
  return (
    row.session_kind === "bootstrap" ||
    row.device_label === "Bootstrap Console" ||
    row.device_label === BOOTSTRAP_SESSION_DEVICE_LABEL
  );
}

interface RotatedRefreshTokenRow extends Record<string, unknown> {
  token_hash: string;
  session_id: string;
  family_id: string;
  user_id: string;
  org_id: string;
  rotated_at: unknown;
  expires_at: unknown;
}

function parseMcpPolicy(raw: unknown): McpSecurityPolicy {
  let obj: unknown = raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = undefined;
    }
  }
  const parsed = McpSecurityPolicySchema.safeParse(obj);
  return parsed.success ? parsed.data : DEFAULT_MCP_SECURITY_POLICY;
}

export function mapOrgRow(row: OrgRow): OrganizationSummary {
  const allowed = normalizeAllowedPermissionModes(toStringArray(row.allowed_permission_modes));
  const safeAllowed: PermissionMode[] =
    allowed.length > 0 ? allowed : [...DEFAULT_ALLOWED_PERMISSION_MODES];
  const normalizedDefault = normalizePermissionMode(row.default_permission_mode);
  const safeDefault = safeAllowed.includes(normalizedDefault) ? normalizedDefault : safeAllowed[0]!;
  const deniedTools = normalizeToolRulePatternList(toStringArray(row.denied_tools));
  const maxRetainedSessionSpaces = Number(
    row.max_retained_session_spaces ?? Math.max(Number(row.max_sandboxes ?? 20), 20)
  );
  const maxRunningSessionSpaces = Number(
    row.max_running_session_spaces ?? Math.max(Number(row.max_running_sandboxes ?? 3), 1)
  );
  const sessionSpaceRetentionDays = Number(row.session_space_retention_days ?? 30);
  const envDefaultIdleMin = Math.round(
    (Number(process.env.SANDBOX_IDLE_TIMEOUT_MS ?? 1_800_000) || 1_800_000) / 60_000
  );
  const fallbackIdleMin = Math.min(10080, Math.max(5, envDefaultIdleMin || 30));
  const rawIdleMin = Number(row.session_space_idle_timeout_minutes ?? fallbackIdleMin);
  const sessionSpaceIdleTimeoutMinutes = Number.isFinite(rawIdleMin)
    ? Math.min(10080, Math.max(5, Math.trunc(rawIdleMin)))
    : fallbackIdleMin;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status,
    defaultPermissionMode: safeDefault,
    allowedPermissionModes: safeAllowed,
    deniedTools,
    maxSandboxes: Number(row.max_sandboxes),
    maxRunningSandboxes: Number(row.max_running_sandboxes),
    maxRunningSessionSpaces,
    maxRetainedSessionSpaces,
    sessionSpaceRetentionDays,
    sessionSpaceIdleTimeoutMinutes,
    sandboxImage: row.sandbox_image,
    systemInstructionsPrefix: row.system_instructions_prefix ?? "",
    botModelId: row.bot_model_id ?? null,
    botReasoningEffort: row.bot_reasoning_effort ?? null,
    botRouterModelId: row.bot_router_model_id ?? null,
    botRouterReasoningEffort: row.bot_router_reasoning_effort ?? null,
    botMaxWorkers: Math.min(16, Math.max(1, Number(row.bot_max_workers ?? 3))),
    autoPermissionClassifierModelId: row.auto_permission_classifier_model_id ?? null,
    defaultImageModelId: row.default_image_model_id ?? null,
    defaultVideoModelId: row.default_video_model_id ?? null,
    maxBrowserSlots: Math.min(100, Math.max(0, Number(row.max_browser_slots ?? 5))),
    browserLeaseIdleTimeoutSec: Math.min(
      3600,
      Math.max(30, Number(row.browser_lease_idle_timeout_sec ?? 300))
    ),
    browserTakeoverTimeoutSec: Math.min(
      3600,
      Math.max(60, Number(row.browser_takeover_timeout_sec ?? 600))
    ),
    mcpPolicy: parseMcpPolicy(row.mcp_policy_json),
    webToolsConfig: parseOrgWebToolsConfig(row.web_tools_config_json),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function mapUserRow(row: UserRow): AuthUser {
  const avatar = mapUserAvatar(row);
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    ...(avatar ? { avatar } : {}),
    platformRole: row.platform_role,
    status: row.status,
    lastLoginAt: toNullableIso(row.last_login_at),
    createdAt: toIso(row.created_at)
  };
}

function slugifyOrg(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "default-org";
}

/**
 * 中控认证、JWT/Refresh 会话、一次性 WS/VNC 票据与沙箱短时 LLM 令牌服务。
 * @author ding.shichen
 */
export class AuthService {
  private readonly jwtKey: Uint8Array;
  private readonly accessTokenTtlSec: number;
  private readonly refreshTokenTtlSec: number;
  private readonly bootstrapSessionTtlSec: number;
  private readonly wsTicketTtlSec: number;
  private readonly ssoCodeTtlSec: number;
  private readonly configuredPortalUrl?: string;
  private readonly allowedRedirectOrigins: string[];
  private readonly nodeEnvOverride?: string;
  private readonly oidcProvider: IOidcAuthProvider;
  private onSessionRevoked?: (userId: string, sessionId?: string) => void | Promise<void>;

  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly audit: AuditService,
    options: AuthServiceOptions = {}
  ) {
    const defaultDevSecret = "tracking-harness-dev-jwt-secret-change-me";
    const configuredSecret = options.jwtSecret?.trim() || process.env.CONTROL_PLANE_JWT_SECRET?.trim();
    if (
      process.env.NODE_ENV === "production" &&
      (!configuredSecret ||
        configuredSecret === defaultDevSecret ||
        configuredSecret === "change-me-in-production-at-least-32-chars" ||
        configuredSecret === "replace-with-at-least-32-chars-random-secret")
    ) {
      throw new Error("CONTROL_PLANE_JWT_SECRET must be set to a strong secret in production");
    }
    const rawSecret = configuredSecret || defaultDevSecret;
    this.jwtKey = new TextEncoder().encode(rawSecret);
    this.accessTokenTtlSec = options.accessTokenTtlSec ?? 900;
    this.refreshTokenTtlSec = options.refreshTokenTtlSec ?? 7 * 24 * 3600;
    const rawBootstrapTtl = options.bootstrapSessionTtlSec ?? 900;
    this.bootstrapSessionTtlSec = Math.max(1, Math.min(rawBootstrapTtl, this.refreshTokenTtlSec));
    this.wsTicketTtlSec = options.wsTicketTtlSec ?? 60;
    this.ssoCodeTtlSec = options.ssoCodeTtlSec ?? 120;
    const rawPortal = options.portalUrl?.trim() || process.env.CONTROL_PLANE_PORTAL_URL?.trim();
    this.configuredPortalUrl = rawPortal ? rawPortal.replace(/\/+$/, "") : undefined;
    const rawOrigins =
      options.allowedRedirectOrigins ??
      (process.env.CONTROL_PLANE_ALLOWED_REDIRECT_ORIGINS?.split(",") ?? []);
    this.allowedRedirectOrigins = rawOrigins
      .map((o) => o.trim().replace(/\/+$/, ""))
      .filter(Boolean);
    this.nodeEnvOverride = options.nodeEnv?.trim() || undefined;
    this.oidcProvider = options.oidcProvider ?? new DisabledOidcAuthProvider();
    this.onSessionRevoked = options.onSessionRevoked;
  }

  setSessionRevokedHandler(handler: (userId: string, sessionId?: string) => void | Promise<void>): void {
    this.onSessionRevoked = handler;
  }

  resolvePortalUrl(reqMeta?: { host?: string; proto?: string }): string {
    if (this.configuredPortalUrl) {
      return this.configuredPortalUrl;
    }
    const hostHeader = reqMeta?.host?.trim();
    const proto = reqMeta?.proto === "https" ? "https" : "http";
    if (hostHeader) {
      const hostname = hostHeader.split(":")[0]?.trim() || "127.0.0.1";
      return `${proto}://${hostname}:17722`;
    }
    return "http://127.0.0.1:17722";
  }

  async getStatus(reqMeta?: { host?: string; proto?: string }): Promise<AuthStatusResponse> {
    const res = await this.db.query<{ cnt: string | number }>("SELECT COUNT(*)::int AS cnt FROM cc_users");
    const count = Number(res.rows[0]?.cnt ?? 0);
    return {
      initialized: count > 0,
      oidcEnabled: this.oidcProvider.isEnabled(),
      registrationAllowed: false,
      portalUrl: this.resolvePortalUrl(reqMeta),
      ...(this.allowedRedirectOrigins.length > 0
        ? { ssoAllowedRedirectOrigins: [...this.allowedRedirectOrigins] }
        : {})
    };
  }

  async ensureBootstrapFromEnv(): Promise<void> {
    const email = process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_EMAIL?.trim();
    const password = process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_PASSWORD?.trim();
    if (!email || !password) return;

    const status = await this.getStatus();
    if (status.initialized) return;

    await this.bootstrapAdmin(
      {
        orgName: process.env.CONTROL_PLANE_BOOTSTRAP_ORG_NAME?.trim() || "默认组织",
        email,
        displayName: process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_NAME?.trim() || "平台管理员",
        password
      },
      { sourceIp: "127.0.0.1", userAgent: "bootstrap-env", autoRevoke: true }
    );
  }

  async bootstrapAdmin(
    input: AuthBootstrapRequest,
    meta: { sourceIp?: string; userAgent?: string; autoRevoke?: boolean } = {}
  ): Promise<AuthTokensResponse> {
    const normalizedEmail = input.email.trim().toLowerCase();
    const passwordHash = await hashPassword(input.password);
    const orgId = newId("org");
    const userId = newId("usr");
    const membershipId = newId("mem");
    const identityId = newId("idp");
    const sessionId = newId("auths");
    const refreshToken = randomTokenHex(32);
    const refreshHash = sha256Hex(refreshToken);
    const bootstrapTtlSec = this.bootstrapSessionTtlSec;
    const accessTtlSec = Math.max(1, Math.min(this.accessTokenTtlSec, bootstrapTtlSec));
    const expiresAt = new Date(Date.now() + bootstrapTtlSec * 1000).toISOString();
    const revokedAtIso = meta.autoRevoke ? new Date().toISOString() : null;

    const created = await this.db.transaction(async (tx) => {
      const existing = await tx.query<{ cnt: string | number }>("SELECT COUNT(*)::int AS cnt FROM cc_users");
      if (Number(existing.rows[0]?.cnt ?? 0) > 0) {
        throw new HttpError(409, "ALREADY_INITIALIZED", "Control Center is already initialized.");
      }

      const orgRes = await tx.query<OrgRow>(
        `INSERT INTO cc_organizations (id, slug, name)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [orgId, slugifyOrg(input.orgName), input.orgName.trim()]
      );
      const userRes = await tx.query<UserRow>(
        `INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status, last_login_at)
         VALUES ($1, $2, $3, $4, 'platform_admin', 'active', NOW())
         RETURNING *`,
        [userId, normalizedEmail, input.displayName.trim(), passwordHash]
      );
      await tx.query(
        `INSERT INTO cc_org_memberships (id, org_id, user_id, role, status)
         VALUES ($1, $2, $3, 'org_admin', 'active')`,
        [membershipId, orgId, userId]
      );
      await tx.query(
        `INSERT INTO cc_auth_identities (id, user_id, provider_type, issuer, subject)
         VALUES ($1, $2, 'password', 'local', $3)`,
        [identityId, userId, normalizedEmail]
      );
      await tx.query(
        `INSERT INTO cc_auth_sessions (id, family_id, user_id, active_org_id, refresh_token_hash, device_label, session_kind, ip_address, user_agent, expires_at, revoked_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'bootstrap', $7, $8, $9::timestamptz, $10::timestamptz)`,
        [
          sessionId,
          sessionId,
          userId,
          orgId,
          refreshHash,
          BOOTSTRAP_SESSION_DEVICE_LABEL,
          meta.sourceIp ?? null,
          meta.userAgent ?? null,
          expiresAt,
          revokedAtIso
        ]
      );
      await this.audit.record(
        {
          orgId,
          actorUserId: userId,
          actorEmail: normalizedEmail,
          action: "auth.bootstrap",
          targetType: "organization",
          targetId: orgId,
          sourceIp: meta.sourceIp,
          result: "success",
          detail: {
            orgName: input.orgName,
            sessionId,
            autoRevokedBootstrapSession: Boolean(meta.autoRevoke),
            bootstrapSessionTtlSec: bootstrapTtlSec
          }
        },
        tx
      );
      return {
        org: mapOrgRow(orgRes.rows[0]!),
        user: mapUserRow(userRes.rows[0]!)
      };
    });

    const accessToken = await this.signAccessToken(
      {
        userId: created.user.id,
        email: created.user.email,
        orgId: created.org.id,
        orgRole: "org_admin",
        platformRole: created.user.platformRole,
        sessionId
      },
      accessTtlSec
    );

    return {
      accessToken,
      refreshToken,
      expiresInSec: accessTtlSec,
      user: created.user,
      activeOrg: created.org,
      orgRole: "org_admin",
      organizations: [
        {
          orgId: created.org.id,
          orgSlug: created.org.slug,
          orgName: created.org.name,
          role: "org_admin"
        }
      ]
    };
  }

  async login(
    input: AuthLoginRequest,
    meta: { sourceIp?: string; userAgent?: string } = {}
  ): Promise<AuthTokensResponse> {
    const email = input.email.trim().toLowerCase();
    const userRes = await this.db.query<UserRow>("SELECT * FROM cc_users WHERE email = $1", [email]);
    const userRow = userRes.rows[0];
    if (!userRow) {
      // 执行常量耗时占位 scrypt 校验，消除注册邮箱枚举计时侧信道
      await verifyPassword(input.password, DUMMY_PASSWORD_HASH).catch(() => false);
      await this.audit.record({
        actorEmail: email,
        action: "auth.login",
        targetType: "user",
        sourceIp: meta.sourceIp,
        result: "failed",
        detail: { reason: "user_not_found" }
      });
      throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid email or password.");
    }

    const ok = await verifyPassword(input.password, userRow.password_hash);
    if (!ok) {
      await this.audit.record({
        actorUserId: userRow.id,
        actorEmail: email,
        action: "auth.login",
        targetType: "user",
        targetId: userRow.id,
        sourceIp: meta.sourceIp,
        result: "failed",
        detail: { reason: "wrong_password" }
      });
      throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid email or password.");
    }

    if (userRow.status !== "active") {
      await this.audit.record({
        actorUserId: userRow.id,
        actorEmail: email,
        action: "auth.login",
        targetType: "user",
        targetId: userRow.id,
        sourceIp: meta.sourceIp,
        result: "denied",
        detail: { reason: "user_disabled" }
      });
      throw new HttpError(403, "USER_DISABLED", "Account is disabled.");
    }

    const memberships = await this.loadUserMemberships(userRow.id);
    if (memberships.length === 0) {
      throw new HttpError(403, "NO_ACTIVE_ORGANIZATION", "User has no active organization membership.");
    }

    const chosen = input.orgSlug
      ? memberships.find((m) => m.orgSlug === input.orgSlug || m.orgId === input.orgSlug)
      : memberships[0];
    if (!chosen) {
      throw new HttpError(403, "ORG_ACCESS_DENIED", "Requested organization is not available.");
    }

    const org = await this.loadOrganizationOrThrow(chosen.orgId);
    const sessionId = newId("auths");
    const refreshToken = randomTokenHex(32);
    const refreshHash = sha256Hex(refreshToken);
    const expiresAt = new Date(Date.now() + this.refreshTokenTtlSec * 1000).toISOString();

    await this.db.transaction(async (tx) => {
      await tx.query("UPDATE cc_users SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1", [
        userRow.id
      ]);
      await tx.query(
        `INSERT INTO cc_auth_sessions (id, family_id, user_id, active_org_id, refresh_token_hash, device_label, ip_address, user_agent, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)`,
        [
          sessionId,
          sessionId,
          userRow.id,
          org.id,
          refreshHash,
          input.deviceLabel?.trim() || "工作台客户端",
          meta.sourceIp ?? null,
          meta.userAgent ?? null,
          expiresAt
        ]
      );
      await this.audit.record(
        {
          orgId: org.id,
          actorUserId: userRow.id,
          actorEmail: userRow.email,
          action: "auth.login",
          targetType: "auth_session",
          targetId: sessionId,
          sourceIp: meta.sourceIp,
          result: "success",
          detail: { deviceLabel: input.deviceLabel ?? "工作台客户端" }
        },
        tx
      );
    });

    const user = mapUserRow(userRow);
    const accessToken = await this.signAccessToken({
      userId: user.id,
      email: user.email,
      orgId: org.id,
      orgRole: chosen.role,
      platformRole: user.platformRole,
      sessionId
    });

    return {
      accessToken,
      refreshToken,
      expiresInSec: this.accessTokenTtlSec,
      user,
      activeOrg: org,
      orgRole: chosen.role,
      organizations: memberships
    };
  }

  /**
   * 检测到已轮换刷新令牌被复用或并发冲突时，原子吊销所属会话族并断开长连接、留存审计。
   * @author ding.shichen
   */
  private async handleRefreshTokenReuse(params: {
    sessionId: string;
    familyId: string;
    userId: string;
    orgId: string;
    actorEmail?: string | null;
    sourceIp?: string;
    trigger: "rotated_token_replay" | "concurrent_rotation_conflict";
  }): Promise<void> {
    let actorEmail = params.actorEmail ?? null;
    if (!actorEmail) {
      const userRes = await this.db.query<{ email: string }>(
        "SELECT email FROM cc_users WHERE id = $1 LIMIT 1",
        [params.userId]
      );
      actorEmail = userRes.rows[0]?.email ?? null;
    }

    await this.db.transaction(async (tx) => {
      const revRes = await tx.query<{ id: string }>(
        `UPDATE cc_auth_sessions
         SET revoked_at = COALESCE(revoked_at, NOW())
         WHERE (id = $1 OR family_id = $2) AND revoked_at IS NULL
         RETURNING id`,
        [params.sessionId, params.familyId]
      );
      await this.invalidateTicketsForUser(params.userId, tx);
      await this.audit.record(
        {
          orgId: params.orgId,
          actorUserId: params.userId,
          actorEmail,
          action: "auth.refresh.reuse_detected",
          targetType: "auth_session",
          targetId: params.sessionId,
          sourceIp: params.sourceIp,
          result: "denied",
          detail: {
            reason: "refresh_token_reuse",
            trigger: params.trigger,
            sessionId: params.sessionId,
            familyId: params.familyId,
            revokedSessions: revRes.rowCount ?? revRes.rows.length
          }
        },
        tx
      );
    });

    await this.onSessionRevoked?.(params.userId, params.sessionId);
    await this.db
      .publishChannel?.(
        "th_cp_events",
        JSON.stringify({ type: "session_revoked", userId: params.userId, sessionId: params.sessionId })
      )
      .catch(() => {});
  }

  /**
   * 清理已不再活跃且超过宽限期的历史轮换刷新令牌哈希，避免长期累积。
   * @author ding.shichen
   */
  private async purgeExpiredRotatedRefreshTokens(): Promise<void> {
    await this.db
      .query(
        `DELETE FROM cc_auth_rotated_refresh_tokens r
         WHERE r.expires_at < NOW() - INTERVAL '1 day'
           AND NOT EXISTS (
             SELECT 1 FROM cc_auth_sessions s
             WHERE s.id = r.session_id
               AND s.revoked_at IS NULL
               AND s.expires_at > NOW()
           )`
      )
      .catch(() => {});
  }

  async refresh(
    refreshToken: string,
    targetOrgId?: string,
    meta: { sourceIp?: string } = {}
  ): Promise<AuthTokensResponse> {
    const recordRefreshFailure = async (params: {
      orgId?: string | null;
      actorUserId?: string | null;
      actorEmail?: string | null;
      sessionId?: string | null;
      result: "failed" | "denied";
      reason: string;
      errorCode: string;
    }) => {
      await this.audit
        .record({
          orgId: params.orgId ?? null,
          actorUserId: params.actorUserId ?? null,
          actorEmail: params.actorEmail ?? null,
          action: "auth.refresh",
          targetType: "auth_session",
          targetId: params.sessionId ?? null,
          sourceIp: meta.sourceIp,
          result: params.result,
          detail: {
            reason: params.reason,
            errorCode: params.errorCode
          }
        })
        .catch(() => {});
    };

    const hash = sha256Hex(refreshToken);
    const sessRes = await this.db.query<AuthSessionRow>(
      "SELECT * FROM cc_auth_sessions WHERE refresh_token_hash = $1",
      [hash]
    );
    const sess = sessRes.rows[0];
    if (!sess) {
      const rotatedRes = await this.db.query<RotatedRefreshTokenRow>(
        "SELECT * FROM cc_auth_rotated_refresh_tokens WHERE token_hash = $1 LIMIT 1",
        [hash]
      );
      const rotated = rotatedRes.rows[0];
      if (rotated) {
        await this.handleRefreshTokenReuse({
          sessionId: rotated.session_id,
          familyId: rotated.family_id,
          userId: rotated.user_id,
          orgId: rotated.org_id,
          sourceIp: meta.sourceIp,
          trigger: "rotated_token_replay"
        });
      } else {
        await recordRefreshFailure({
          result: "failed",
          reason: "invalid_refresh_token",
          errorCode: "SESSION_REVOKED"
        });
      }
      throw new HttpError(401, "SESSION_REVOKED", "Session is invalid or has been revoked.");
    }
    const lookupActorEmail = async (userId: string): Promise<string | null> => {
      const emailRes = await this.db
        .query<{ email: string }>("SELECT email FROM cc_users WHERE id = $1 LIMIT 1", [userId])
        .catch(() => ({ rows: [] as Array<{ email: string }> }));
      return emailRes.rows[0]?.email ?? null;
    };
    if (sess.revoked_at != null) {
      await recordRefreshFailure({
        orgId: sess.active_org_id,
        actorUserId: sess.user_id,
        actorEmail: await lookupActorEmail(sess.user_id),
        sessionId: sess.id,
        result: "denied",
        reason: "session_revoked",
        errorCode: "SESSION_REVOKED"
      });
      throw new HttpError(401, "SESSION_REVOKED", "Session is invalid or has been revoked.");
    }
    const currentExpiresAtMs = Date.parse(toIso(sess.expires_at));
    if (currentExpiresAtMs <= Date.now()) {
      await recordRefreshFailure({
        orgId: sess.active_org_id,
        actorUserId: sess.user_id,
        actorEmail: await lookupActorEmail(sess.user_id),
        sessionId: sess.id,
        result: "failed",
        reason: "session_expired",
        errorCode: "SESSION_EXPIRED"
      });
      throw new HttpError(401, "SESSION_EXPIRED", "Refresh token has expired.");
    }

    const userRes = await this.db.query<UserRow>("SELECT * FROM cc_users WHERE id = $1", [sess.user_id]);
    const userRow = userRes.rows[0];
    if (!userRow || userRow.status !== "active") {
      await recordRefreshFailure({
        orgId: sess.active_org_id,
        actorUserId: sess.user_id,
        actorEmail: userRow?.email ?? null,
        sessionId: sess.id,
        result: "denied",
        reason: "user_disabled",
        errorCode: "USER_DISABLED"
      });
      throw new HttpError(403, "USER_DISABLED", "Account is disabled.");
    }

    const memberships = await this.loadUserMemberships(userRow.id);
    const nextOrgId = targetOrgId?.trim() || sess.active_org_id;
    const chosen = memberships.find((m) => m.orgId === nextOrgId) ?? memberships[0];
    if (!chosen) {
      await recordRefreshFailure({
        orgId: sess.active_org_id,
        actorUserId: userRow.id,
        actorEmail: userRow.email,
        sessionId: sess.id,
        result: "denied",
        reason: "no_active_organization",
        errorCode: "NO_ACTIVE_ORGANIZATION"
      });
      throw new HttpError(403, "NO_ACTIVE_ORGANIZATION", "User has no active organization.");
    }
    if (targetOrgId && chosen.orgId !== targetOrgId) {
      await recordRefreshFailure({
        orgId: sess.active_org_id,
        actorUserId: userRow.id,
        actorEmail: userRow.email,
        sessionId: sess.id,
        result: "denied",
        reason: "org_access_denied",
        errorCode: "ORG_ACCESS_DENIED"
      });
      throw new HttpError(403, "ORG_ACCESS_DENIED", "No membership in target organization.");
    }

    let org: OrganizationSummary;
    try {
      org = await this.loadOrganizationOrThrow(chosen.orgId);
    } catch (err) {
      const errorCode = err instanceof HttpError ? err.code : "ORG_ACCESS_DENIED";
      await recordRefreshFailure({
        orgId: chosen.orgId,
        actorUserId: userRow.id,
        actorEmail: userRow.email,
        sessionId: sess.id,
        result: "denied",
        reason: errorCode === "ORG_SUSPENDED" ? "org_suspended" : "org_access_denied",
        errorCode
      });
      throw err;
    }

    const familyId = sess.family_id || sess.id;
    const nextRefresh = randomTokenHex(32);
    const nextHash = sha256Hex(nextRefresh);
    const isBootstrap = isBootstrapSessionRow(sess);
    // 引导会话严禁通过 refresh 续期至 7 天，始终受原始短时过期上限约束
    const nextExpiresAt = isBootstrap
      ? toIso(sess.expires_at)
      : new Date(Date.now() + this.refreshTokenTtlSec * 1000).toISOString();

    const rotatedSession = await this.db.transaction(async (tx) => {
      const updateRes = await tx.query<AuthSessionRow>(
        `UPDATE cc_auth_sessions
         SET refresh_token_hash = $1,
             active_org_id = $2,
             expires_at = $3::timestamptz,
             last_seen_at = NOW(),
             ip_address = COALESCE($4, ip_address),
             family_id = COALESCE(family_id, id)
         WHERE id = $5
           AND refresh_token_hash = $6
           AND revoked_at IS NULL
           AND expires_at > NOW()
         RETURNING *`,
        [nextHash, org.id, nextExpiresAt, meta.sourceIp ?? null, sess.id, hash]
      );
      const updated = updateRes.rows[0];
      if (!updated) {
        return null;
      }
      await tx.query(
        `INSERT INTO cc_auth_rotated_refresh_tokens
         (token_hash, session_id, family_id, user_id, org_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
         ON CONFLICT (token_hash) DO NOTHING`,
        [hash, sess.id, familyId, sess.user_id, org.id, nextExpiresAt]
      );
      return updated;
    });

    if (!rotatedSession) {
      const [latestRes, rotatedRes] = await Promise.all([
        this.db.query<AuthSessionRow>("SELECT * FROM cc_auth_sessions WHERE id = $1 LIMIT 1", [sess.id]),
        this.db.query<RotatedRefreshTokenRow>(
          "SELECT * FROM cc_auth_rotated_refresh_tokens WHERE token_hash = $1 LIMIT 1",
          [hash]
        )
      ]);
      const latest = latestRes.rows[0];
      const rotatedRecord = rotatedRes.rows[0];
      if ((latest && latest.refresh_token_hash !== hash) || rotatedRecord) {
        await this.handleRefreshTokenReuse({
          sessionId: sess.id,
          familyId,
          userId: sess.user_id,
          orgId: latest?.active_org_id ?? sess.active_org_id,
          actorEmail: userRow.email,
          sourceIp: meta.sourceIp,
          trigger: "concurrent_rotation_conflict"
        });
        throw new HttpError(401, "SESSION_REVOKED", "Session is invalid or has been revoked.");
      }
      if (latest && latest.revoked_at == null && Date.parse(toIso(latest.expires_at)) <= Date.now()) {
        await recordRefreshFailure({
          orgId: latest.active_org_id,
          actorUserId: userRow.id,
          actorEmail: userRow.email,
          sessionId: sess.id,
          result: "failed",
          reason: "session_expired",
          errorCode: "SESSION_EXPIRED"
        });
        throw new HttpError(401, "SESSION_EXPIRED", "Refresh token has expired.");
      }
      await recordRefreshFailure({
        orgId: latest?.active_org_id ?? sess.active_org_id,
        actorUserId: userRow.id,
        actorEmail: userRow.email,
        sessionId: sess.id,
        result: "denied",
        reason: "session_revoked",
        errorCode: "SESSION_REVOKED"
      });
      throw new HttpError(401, "SESSION_REVOKED", "Session is invalid or has been revoked.");
    }

    await this.purgeExpiredRotatedRefreshTokens();

    const remainingBootstrapSec = isBootstrap
      ? Math.max(1, Math.ceil((Date.parse(nextExpiresAt) - Date.now()) / 1000))
      : this.accessTokenTtlSec;
    const effectiveAccessTtlSec = Math.max(1, Math.min(this.accessTokenTtlSec, remainingBootstrapSec));

    const user = mapUserRow(userRow);
    const accessToken = await this.signAccessToken(
      {
        userId: user.id,
        email: user.email,
        orgId: org.id,
        orgRole: chosen.role,
        platformRole: user.platformRole,
        sessionId: sess.id
      },
      effectiveAccessTtlSec
    );

    return {
      accessToken,
      refreshToken: nextRefresh,
      expiresInSec: effectiveAccessTtlSec,
      user,
      activeOrg: org,
      orgRole: chosen.role,
      organizations: memberships
    };
  }

  async verifyAccessToken(token: string, sourceIp?: string): Promise<AuthenticatedContext> {
    let payload: Record<string, unknown>;
    try {
      const verified = await jwtVerify(token, this.jwtKey, {
        issuer: "tracking-harness-cc",
        audience: "tracking-harness-client"
      });
      payload = verified.payload as Record<string, unknown>;
    } catch {
      throw new HttpError(401, "INVALID_TOKEN", "Invalid or expired access token.");
    }

    const userId = typeof payload.sub === "string" ? payload.sub : "";
    const orgId = typeof payload.orgId === "string" ? payload.orgId : "";
    const sessionId = typeof payload.sid === "string" ? payload.sid : "";
    if (!userId || !orgId || !sessionId) {
      throw new HttpError(401, "INVALID_TOKEN", "Malformed access token claims.");
    }

    const sessRes = await this.db.query<AuthSessionRow>(
      "SELECT * FROM cc_auth_sessions WHERE id = $1 AND user_id = $2",
      [sessionId, userId]
    );
    const sess = sessRes.rows[0];
    if (!sess || sess.revoked_at != null || Date.parse(toIso(sess.expires_at)) <= Date.now()) {
      throw new HttpError(401, "SESSION_REVOKED", "Login session is revoked or expired.");
    }

    const userRes = await this.db.query<UserRow>("SELECT * FROM cc_users WHERE id = $1", [userId]);
    const userRow = userRes.rows[0];
    if (!userRow || userRow.status !== "active") {
      throw new HttpError(403, "USER_DISABLED", "Account is disabled.");
    }

    const memberships = await this.loadUserMemberships(userId);
    const activeMembership = memberships.find((m) => m.orgId === orgId);
    if (!activeMembership) {
      throw new HttpError(403, "ORG_ACCESS_DENIED", "Organization membership revoked or inactive.");
    }

    const activeOrg = await this.loadOrganizationOrThrow(orgId);
    return {
      user: mapUserRow(userRow),
      activeOrg,
      orgRole: activeMembership.role,
      organizations: memberships,
      sessionId,
      sourceIp
    };
  }

  async getMe(ctx: AuthenticatedContext): Promise<AuthMeResponse> {
    return {
      user: ctx.user,
      activeOrg: ctx.activeOrg,
      orgRole: ctx.orgRole,
      organizations: ctx.organizations,
      currentSessionId: ctx.sessionId
    };
  }

  private isProductionEnv(): boolean {
    return (this.nodeEnvOverride ?? process.env.NODE_ENV) === "production";
  }

  /**
   * 校验目标 Web/Desktop 客户端 Origin 是否在受信任白名单内：
   * - 严禁采信未受信任的请求 Host 头；
   * - 始终按完整 Origin（协议 + 主机 + 端口）精确比对；
   * - 生产环境要求显式配置 CONTROL_PLANE_ALLOWED_REDIRECT_ORIGINS 或 CONTROL_PLANE_PORTAL_URL，绝不隐式放行任意 web loopback 端口。
   * @author ding.shichen
   */
  private isAllowedWebOrigin(origin: string): boolean {
    if (this.allowedRedirectOrigins.length > 0) {
      return this.allowedRedirectOrigins.includes(origin);
    }

    if (this.configuredPortalUrl) {
      try {
        const portalOrigin = new URL(this.configuredPortalUrl).origin.replace(/\/+$/, "");
        return origin === portalOrigin;
      } catch {
        return false;
      }
    }

    if (this.isProductionEnv()) {
      return false;
    }

    // 非生产开发/测试模式且未显式配置允许源时，仅放行本机默认前端开发端口的回环源
    const devLoopbackOrigins = new Set([
      "http://127.0.0.1:17723",
      "http://localhost:17723",
      "http://[::1]:17723",
      "http://127.0.0.1:17722",
      "http://localhost:17722",
      "http://[::1]:17722",
      "http://127.0.0.1:15174",
      "http://localhost:15174",
      "http://[::1]:15174"
    ]);
    return devLoopbackOrigins.has(origin);
  }

  /**
   * 校验统一单点登录回调地址白名单，防止 Open Redirect 劫持授权码。
   * @author ding.shichen
   */
  validateSsoRedirectUri(
    clientType: SsoClientType,
    redirectUri: string,
    _reqMeta?: { host?: string; proto?: string }
  ): void {
    let parsed: URL;
    try {
      parsed = new URL(redirectUri);
    } catch {
      throw new HttpError(400, "INVALID_REDIRECT_URI", "Malformed SSO redirect_uri.");
    }

    if (parsed.username || parsed.password) {
      throw new HttpError(400, "INVALID_REDIRECT_URI", "SSO redirect_uri must not contain credentials.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new HttpError(400, "INVALID_REDIRECT_URI", "SSO redirect_uri must use http or https.");
    }
    if (parsed.pathname !== "/auth/callback") {
      throw new HttpError(400, "INVALID_REDIRECT_URI", "SSO redirect_uri path must be /auth/callback.");
    }

    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
    const origin = parsed.origin.replace(/\/+$/, "");

    if (clientType === "desktop") {
      if (isLoopback && parsed.protocol === "http:") {
        return;
      }
      if (this.allowedRedirectOrigins.includes(origin)) {
        return;
      }
      throw new HttpError(
        400,
        "INVALID_REDIRECT_URI",
        "Desktop SSO redirect_uri must target a local loopback callback."
      );
    }

    if (this.isAllowedWebOrigin(origin)) {
      return;
    }

    throw new HttpError(
      400,
      "INVALID_REDIRECT_URI",
      `Web SSO redirect_uri origin '${origin}' is not allowed.`
    );
  }

  /**
   * 校验 OAuth 弹窗发起方工作台 Origin 白名单，与 SSO 回调白名单保持一致。
   * @author ding.shichen
   */
  validateAllowedClientOrigin(
    rawOrigin: string,
    clientType: SsoClientType = "web",
    _reqMeta?: { host?: string; proto?: string }
  ): string {
    const trimmed = rawOrigin.trim();
    if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "null") {
      throw new HttpError(400, "INVALID_OPENER_ORIGIN", "授权回调来源格式无效。");
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new HttpError(400, "INVALID_OPENER_ORIGIN", "授权回调来源格式无效。");
    }

    if (parsed.username || parsed.password) {
      throw new HttpError(400, "INVALID_OPENER_ORIGIN", "授权回调来源格式无效。");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new HttpError(400, "INVALID_OPENER_ORIGIN", "授权回调来源协议不受支持。");
    }
    if ((parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search || parsed.hash) {
      throw new HttpError(400, "INVALID_OPENER_ORIGIN", "授权回调来源不能包含路径或参数。");
    }

    const origin = parsed.origin.replace(/\/+$/, "");
    if (!origin || origin === "null") {
      throw new HttpError(400, "INVALID_OPENER_ORIGIN", "授权回调来源格式无效。");
    }

    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";

    if (clientType === "desktop") {
      if ((isLoopback && parsed.protocol === "http:") || this.allowedRedirectOrigins.includes(origin)) {
        return origin;
      }
      throw new HttpError(400, "INVALID_OPENER_ORIGIN", "不允许的授权回调来源。");
    }

    if (this.isAllowedWebOrigin(origin)) {
      return origin;
    }

    throw new HttpError(400, "INVALID_OPENER_ORIGIN", "不允许的授权回调来源。");
  }

  /**
   * 为已登录中控门户的用户签发一次性、绑定 PKCE S256 挑战与回调地址的短时 SSO 授权码。
   * @author ding.shichen
   */
  async createSsoAuthCode(
    ctx: AuthenticatedContext,
    input: SsoAuthorizeRequest,
    reqMeta?: { host?: string; proto?: string }
  ): Promise<SsoAuthorizeResponse> {
    try {
      this.validateSsoRedirectUri(input.clientType, input.redirectUri, reqMeta);
    } catch (err) {
      await this.audit.record({
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        action: "auth.sso.authorize",
        targetType: "sso_auth_code",
        sourceIp: ctx.sourceIp,
        result: "denied",
        detail: {
          clientType: input.clientType,
          redirectUri: input.redirectUri,
          reason: "invalid_redirect_uri"
        }
      });
      throw err;
    }

    let targetOrgId = ctx.activeOrg.id;
    if (input.orgId?.trim()) {
      const targetMembership = ctx.organizations.find((m) => m.orgId === input.orgId!.trim());
      if (!targetMembership) {
        throw new HttpError(403, "ORG_ACCESS_DENIED", "Requested organization is not available.");
      }
      await this.loadOrganizationOrThrow(targetMembership.orgId);
      targetOrgId = targetMembership.orgId;
    }

    const id = newId("sso");
    const code = `sso_${randomTokenHex(32)}`;
    const codeHash = sha256Hex(code);
    const expiresAt = new Date(Date.now() + this.ssoCodeTtlSec * 1000).toISOString();
    const deviceLabel =
      input.deviceLabel?.trim() || (input.clientType === "desktop" ? "桌面端" : "Web 工作台");

    await this.db.transaction(async (tx) => {
      await tx.query("DELETE FROM cc_sso_auth_codes WHERE expires_at < NOW() - INTERVAL '1 hour'");
      await tx.query(
        `INSERT INTO cc_sso_auth_codes
         (id, code_hash, user_id, org_id, client_type, redirect_uri, code_challenge, code_challenge_method, device_label, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'S256', $8, $9::timestamptz)`,
        [
          id,
          codeHash,
          ctx.user.id,
          targetOrgId,
          input.clientType,
          input.redirectUri,
          input.codeChallenge,
          deviceLabel,
          expiresAt
        ]
      );
      await this.audit.record(
        {
          orgId: targetOrgId,
          actorUserId: ctx.user.id,
          actorEmail: ctx.user.email,
          action: "auth.sso.authorize",
          targetType: "sso_auth_code",
          targetId: id,
          sourceIp: ctx.sourceIp,
          result: "success",
          detail: { clientType: input.clientType, deviceLabel }
        },
        tx
      );
    });

    return {
      code,
      state: input.state,
      redirectUri: input.redirectUri,
      expiresInSec: this.ssoCodeTtlSec
    };
  }

  /**
   * 原子消费一次性 SSO 授权码并校验 PKCE S256 与回调绑定，签发独立端会话令牌。
   * @author ding.shichen
   */
  async exchangeSsoAuthCode(
    input: SsoExchangeRequest,
    meta: { sourceIp?: string; userAgent?: string } = {}
  ): Promise<AuthTokensResponse> {
    const codeHash = sha256Hex(input.code);
    const consumedRes = await this.db.query<SsoAuthCodeRow>(
      `UPDATE cc_sso_auth_codes
       SET consumed_at = NOW()
       WHERE code_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
       RETURNING *`,
      [codeHash]
    );
    const codeRow = consumedRes.rows[0];
    if (!codeRow) {
      await this.audit.record({
        action: "auth.sso.exchange",
        targetType: "sso_auth_code",
        sourceIp: meta.sourceIp,
        result: "failed",
        detail: { clientType: input.clientType, reason: "invalid_or_expired_code" }
      });
      throw new HttpError(401, "INVALID_SSO_CODE", "SSO authorization code is invalid, expired, or already used.");
    }

    if (codeRow.client_type !== input.clientType || codeRow.redirect_uri !== input.redirectUri) {
      await this.audit.record({
        orgId: codeRow.org_id,
        actorUserId: codeRow.user_id,
        action: "auth.sso.exchange",
        targetType: "sso_auth_code",
        targetId: codeRow.id,
        sourceIp: meta.sourceIp,
        result: "denied",
        detail: { reason: "sso_binding_mismatch" }
      });
      throw new HttpError(400, "SSO_BINDING_MISMATCH", "SSO authorization code binding mismatch.");
    }

    const computedChallenge = crypto
      .createHash("sha256")
      .update(input.codeVerifier, "ascii")
      .digest("base64url");
    const expectedBuf = Buffer.from(codeRow.code_challenge, "utf8");
    const actualBuf = Buffer.from(computedChallenge, "utf8");
    const pkceMatched =
      expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);
    if (!pkceMatched) {
      await this.audit.record({
        orgId: codeRow.org_id,
        actorUserId: codeRow.user_id,
        action: "auth.sso.exchange",
        targetType: "sso_auth_code",
        targetId: codeRow.id,
        sourceIp: meta.sourceIp,
        result: "denied",
        detail: { reason: "invalid_pkce_verifier" }
      });
      throw new HttpError(401, "INVALID_PKCE_VERIFIER", "Invalid PKCE code_verifier.");
    }

    const userRes = await this.db.query<UserRow>("SELECT * FROM cc_users WHERE id = $1", [codeRow.user_id]);
    const userRow = userRes.rows[0];
    if (!userRow || userRow.status !== "active") {
      throw new HttpError(403, "USER_DISABLED", "Account is disabled.");
    }

    const memberships = await this.loadUserMemberships(userRow.id);
    const chosen = memberships.find((m) => m.orgId === codeRow.org_id);
    if (!chosen) {
      throw new HttpError(403, "ORG_ACCESS_DENIED", "Organization membership revoked or inactive.");
    }

    const org = await this.loadOrganizationOrThrow(chosen.orgId);
    const sessionId = newId("auths");
    const refreshToken = randomTokenHex(32);
    const refreshHash = sha256Hex(refreshToken);
    const expiresAt = new Date(Date.now() + this.refreshTokenTtlSec * 1000).toISOString();
    const deviceLabel = input.deviceLabel?.trim() || codeRow.device_label || "工作台客户端";

    await this.db.transaction(async (tx) => {
      await tx.query("UPDATE cc_users SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1", [
        userRow.id
      ]);
      await tx.query(
        `INSERT INTO cc_auth_sessions (id, family_id, user_id, active_org_id, refresh_token_hash, device_label, ip_address, user_agent, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)`,
        [
          sessionId,
          sessionId,
          userRow.id,
          org.id,
          refreshHash,
          deviceLabel,
          meta.sourceIp ?? null,
          meta.userAgent ?? null,
          expiresAt
        ]
      );
      await this.audit.record(
        {
          orgId: org.id,
          actorUserId: userRow.id,
          actorEmail: userRow.email,
          action: "auth.sso.exchange",
          targetType: "auth_session",
          targetId: sessionId,
          sourceIp: meta.sourceIp,
          result: "success",
          detail: { clientType: input.clientType, deviceLabel }
        },
        tx
      );
    });

    const user = mapUserRow(userRow);
    const accessToken = await this.signAccessToken({
      userId: user.id,
      email: user.email,
      orgId: org.id,
      orgRole: chosen.role,
      platformRole: user.platformRole,
      sessionId
    });

    return {
      accessToken,
      refreshToken,
      expiresInSec: this.accessTokenTtlSec,
      user,
      activeOrg: org,
      orgRole: chosen.role,
      organizations: memberships
    };
  }

  /**
   * 上传成员个人自定义头像图片（沿用与 Bot 头像同等的格式与大小校验，未保存前仅本人可访问）。
   * @author ding.shichen
   */
  async uploadUserAvatar(
    ctx: AuthenticatedContext,
    input: { contentBase64: string; mimeType?: string }
  ): Promise<BotAvatarUploadResponse> {
    const raw = (input.contentBase64 ?? "").trim();
    if (!raw) {
      throw new HttpError(400, "EMPTY_AVATAR", "请提供有效的头像图片内容。");
    }
    let declaredMime = input.mimeType?.trim().toLowerCase();
    let payload = raw;
    const dataUrlMatch = raw.match(/^data:([^;]+);base64,([\s\S]+)$/i);
    if (dataUrlMatch) {
      declaredMime = declaredMime || dataUrlMatch[1]?.trim().toLowerCase();
      payload = dataUrlMatch[2] ?? "";
    }
    if (declaredMime && !BOT_AVATAR_DECLARED_MIMES.has(declaredMime)) {
      throw new HttpError(400, "UNSUPPORTED_AVATAR_TYPE", "头像仅支持 PNG、JPEG、WebP 或 GIF 图片。");
    }
    const cleanBase64 = payload.replace(/\s+/g, "");
    if (!cleanBase64 || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
      throw new HttpError(400, "INVALID_AVATAR_ENCODING", "头像图片编码无效。");
    }
    const buffer = Buffer.from(cleanBase64, "base64");
    if (buffer.length === 0) {
      throw new HttpError(400, "EMPTY_AVATAR", "头像图片内容不能为空。");
    }
    if (buffer.length > BOT_AVATAR_MAX_BYTES) {
      throw new HttpError(400, "AVATAR_TOO_LARGE", "头像图片不能超过 2 MB。");
    }
    const detectedMime = detectBotAvatarMime(buffer);
    if (!detectedMime) {
      throw new HttpError(400, "INVALID_AVATAR_IMAGE", "无法识别图片格式，请上传 PNG、JPEG、WebP 或 GIF。");
    }

    const avatarId = `uavt_${crypto.randomBytes(16).toString("hex")}`;
    await this.db.query(
      `INSERT INTO cc_user_avatars (id, user_id, is_attached, mime_type, byte_size, data_base64)
       VALUES ($1, $2, FALSE, $3, $4, $5)`,
      [avatarId, ctx.user.id, detectedMime, buffer.length, buffer.toString("base64")]
    );
    await this.db
      .query(
        `DELETE FROM cc_user_avatars
         WHERE user_id = $1
           AND is_attached = FALSE
           AND id NOT IN (
             SELECT id FROM cc_user_avatars
             WHERE user_id = $1 AND is_attached = FALSE
             ORDER BY created_at DESC, id DESC
             LIMIT 10
           )`,
        [ctx.user.id]
      )
      .catch(() => {});

    return {
      avatarId,
      url: buildUserAvatarUrl(avatarId),
      mimeType: detectedMime,
      byteSize: buffer.length
    };
  }

  /**
   * 按同组织租户边界读取已保存的成员个人上传头像资源（未绑定草稿仅限上传者本人预览）。
   * @author ding.shichen
   */
  async getUserAvatarAsset(
    ctx: AuthenticatedContext,
    avatarId: string
  ): Promise<{ mimeType: string; buffer: Buffer }> {
    const cleanId = avatarId.trim();
    if (!USER_AVATAR_ID_RE.test(cleanId)) {
      throw new HttpError(404, "AVATAR_NOT_FOUND", "未找到对应的个人头像。");
    }
    const res = await this.db.query<UserAvatarRow>(
      "SELECT * FROM cc_user_avatars WHERE id = $1 LIMIT 1",
      [cleanId]
    );
    const asset = res.rows[0];
    if (!asset) {
      throw new HttpError(404, "AVATAR_NOT_FOUND", "未找到对应的个人头像。");
    }
    if (asset.user_id !== ctx.user.id) {
      if (!asset.is_attached) {
        throw new HttpError(403, "FORBIDDEN", "无权查看该头像。");
      }
      if (ctx.user.platformRole !== "platform_admin") {
        const memberRes = await this.db.query<{ present: number }>(
          `SELECT 1 AS present
           FROM cc_org_memberships
           WHERE org_id = $1 AND user_id = $2
           LIMIT 1`,
          [ctx.activeOrg.id, asset.user_id]
        );
        if (!memberRes.rows[0]) {
          throw new HttpError(403, "FORBIDDEN", "无权查看该头像。");
        }
      }
    }
    return {
      mimeType: asset.mime_type,
      buffer: Buffer.from(asset.data_base64, "base64")
    };
  }

  /**
   * 普通用户或管理员自助更新本人显示名称与个人头像。
   * @author ding.shichen
   */
  async updateMyProfile(ctx: AuthenticatedContext, input: UpdateMyProfileInput): Promise<AuthUser> {
    const nextName = input.displayName !== undefined ? input.displayName.trim() : undefined;
    if (nextName !== undefined && !nextName) {
      throw new HttpError(400, "INVALID_DISPLAY_NAME", "显示名称不能为空。");
    }

    const row = await this.db.transaction(async (tx) => {
      const sets: string[] = [];
      const params: unknown[] = [];

      if (nextName !== undefined) {
        params.push(nextName);
        sets.push(`display_name = $${params.length}`);
      }

      let attachedUploadId: string | null = null;
      let shouldDeleteUserAvatars = false;
      let auditAvatarState: string | undefined;

      if (input.avatar === null) {
        sets.push(
          "avatar_kind = NULL",
          "avatar_preset_id = NULL",
          "avatar_color = NULL",
          "avatar_asset_id = NULL"
        );
        shouldDeleteUserAvatars = true;
        auditAvatarState = "cleared";
      } else if (input.avatar !== undefined) {
        if (input.avatar.kind === "preset") {
          if (!BOT_AVATAR_PRESET_SET.has(input.avatar.presetId)) {
            throw new HttpError(400, "INVALID_AVATAR_PRESET", "无效的预置头像。");
          }
          if (!BOT_AVATAR_COLOR_SET.has(input.avatar.color)) {
            throw new HttpError(400, "INVALID_AVATAR_COLOR", "无效的头像色调。");
          }
          params.push("preset");
          sets.push(`avatar_kind = $${params.length}`);
          params.push(input.avatar.presetId);
          sets.push(`avatar_preset_id = $${params.length}`);
          params.push(input.avatar.color);
          sets.push(`avatar_color = $${params.length}`);
          sets.push("avatar_asset_id = NULL");
          shouldDeleteUserAvatars = true;
          auditAvatarState = `preset:${input.avatar.presetId}:${input.avatar.color}`;
        } else {
          const cleanAssetId = input.avatar.avatarId.trim();
          if (!USER_AVATAR_ID_RE.test(cleanAssetId)) {
            throw new HttpError(400, "INVALID_AVATAR_ID", "无效的头像资源标识。");
          }
          const assetRes = await tx.query<UserAvatarRow>(
            "SELECT * FROM cc_user_avatars WHERE id = $1 LIMIT 1",
            [cleanAssetId]
          );
          const asset = assetRes.rows[0];
          if (!asset) {
            throw new HttpError(404, "AVATAR_NOT_FOUND", "未找到上传的头像资源，请重新上传。");
          }
          if (asset.user_id !== ctx.user.id) {
            throw new HttpError(403, "FORBIDDEN", "无权绑定该头像资源。");
          }
          params.push("upload");
          sets.push(`avatar_kind = $${params.length}`);
          sets.push("avatar_preset_id = NULL", "avatar_color = NULL");
          params.push(cleanAssetId);
          sets.push(`avatar_asset_id = $${params.length}`);
          attachedUploadId = cleanAssetId;
          auditAvatarState = "upload";
        }
      }

      params.push(ctx.user.id);
      const res = await tx.query<UserRow>(
        `UPDATE cc_users SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $${params.length} RETURNING *`,
        params
      );
      const updatedRow = res.rows[0];
      if (!updatedRow) {
        throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
      }

      if (attachedUploadId) {
        await tx.query(
          "UPDATE cc_user_avatars SET is_attached = TRUE WHERE id = $1 AND user_id = $2",
          [attachedUploadId, ctx.user.id]
        );
        await tx.query(
          "DELETE FROM cc_user_avatars WHERE user_id = $1 AND id <> $2",
          [ctx.user.id, attachedUploadId]
        );
      } else if (shouldDeleteUserAvatars) {
        await tx.query("DELETE FROM cc_user_avatars WHERE user_id = $1", [ctx.user.id]);
      }

      await this.audit.record(
        {
          orgId: ctx.activeOrg.id,
          actorUserId: ctx.user.id,
          actorEmail: ctx.user.email,
          action: "user.profile.update",
          targetType: "user",
          targetId: ctx.user.id,
          sourceIp: ctx.sourceIp,
          result: "success",
          detail: {
            ...(nextName !== undefined ? { displayName: nextName } : {}),
            ...(auditAvatarState !== undefined ? { avatar: auditAvatarState } : {})
          }
        },
        tx
      );
      return updatedRow;
    });

    return mapUserRow(row);
  }

  /**
   * 普通用户或管理员校验当前密码后修改本人登录密码，并可选下线其它设备会话。
   * @author ding.shichen
   */
  async changeMyPassword(
    ctx: AuthenticatedContext,
    input: ChangeMyPasswordInput
  ): Promise<{ ok: boolean; revokedSessions: number }> {
    const userRes = await this.db.query<UserRow>("SELECT * FROM cc_users WHERE id = $1", [ctx.user.id]);
    const userRow = userRes.rows[0];
    if (!userRow || userRow.status !== "active") {
      throw new HttpError(403, "USER_DISABLED", "Account is disabled.");
    }

    const currentValid = await verifyPassword(input.currentPassword, userRow.password_hash);
    if (!currentValid) {
      await this.audit.record({
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        action: "user.password.change",
        targetType: "user",
        targetId: ctx.user.id,
        sourceIp: ctx.sourceIp,
        result: "failed",
        detail: { reason: "invalid_current_password" }
      });
      throw new HttpError(400, "INVALID_CURRENT_PASSWORD", "Current password is incorrect.");
    }

    const samePassword = await verifyPassword(input.newPassword, userRow.password_hash);
    if (samePassword) {
      throw new HttpError(400, "PASSWORD_UNCHANGED", "New password must be different from current password.");
    }

    const nextHash = await hashPassword(input.newPassword);
    let revokedSessionIds: string[] = [];

    await this.db.transaction(async (tx) => {
      await tx.query("UPDATE cc_users SET password_hash = $1, updated_at = NOW() WHERE id = $2", [
        nextHash,
        ctx.user.id
      ]);
      if (input.revokeOtherSessions) {
        const revRes = await tx.query<{ id: string }>(
          `UPDATE cc_auth_sessions
           SET revoked_at = COALESCE(revoked_at, NOW())
           WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL
           RETURNING id`,
          [ctx.user.id, ctx.sessionId]
        );
        revokedSessionIds = revRes.rows.map((r) => r.id);
        await this.invalidateTicketsForOtherSessions(ctx.user.id, ctx.sessionId, tx);
      }
      await this.audit.record(
        {
          orgId: ctx.activeOrg.id,
          actorUserId: ctx.user.id,
          actorEmail: ctx.user.email,
          action: "user.password.change",
          targetType: "user",
          targetId: ctx.user.id,
          sourceIp: ctx.sourceIp,
          result: "success",
          detail: {
            revokeOtherSessions: input.revokeOtherSessions,
            revokedSessions: revokedSessionIds.length
          }
        },
        tx
      );
    });

    if (input.revokeOtherSessions && revokedSessionIds.length > 0) {
      for (const revokedSessionId of revokedSessionIds) {
        await this.onSessionRevoked?.(ctx.user.id, revokedSessionId);
        await this.db
          .publishChannel?.(
            "th_cp_events",
            JSON.stringify({
              type: "session_revoked",
              userId: ctx.user.id,
              sessionId: revokedSessionId
            })
          )
          .catch(() => {});
      }
    }

    return { ok: true, revokedSessions: revokedSessionIds.length };
  }

  private mapAuthSessionRow(r: AuthSessionRow): AuthSessionSummary {
    const isBootstrap = isBootstrapSessionRow(r);
    return {
      id: r.id,
      userId: r.user_id,
      activeOrgId: r.active_org_id,
      deviceLabel:
        r.device_label === "Bootstrap Console" ? BOOTSTRAP_SESSION_DEVICE_LABEL : r.device_label,
      sessionKind: isBootstrap ? "bootstrap" : "standard",
      ipAddress: r.ip_address,
      userAgent: r.user_agent,
      createdAt: toIso(r.created_at),
      lastSeenAt: toIso(r.last_seen_at),
      expiresAt: toIso(r.expires_at),
      revokedAt: toNullableIso(r.revoked_at)
    };
  }

  /**
   * 校验指定会话是否归属于当前用户（轻量单行查询）。
   * @author ding.shichen
   */
  async hasUserSession(userId: string, sessionId: string): Promise<boolean> {
    const res = await this.db.query<{ ok: number }>(
      "SELECT 1 AS ok FROM cc_auth_sessions WHERE id = $1 AND user_id = $2 LIMIT 1",
      [sessionId, userId]
    );
    return res.rows.length > 0;
  }

  /**
   * 查询指定登录会话的归属用户、激活组织与目标用户平台角色，供管理接口实施跨组织与防提权校验。
   * @author ding.shichen
   */
  async getSessionTargetInfo(sessionId: string): Promise<{
    id: string;
    userId: string;
    activeOrgId: string;
    platformRole: PlatformRole;
  } | null> {
    const res = await this.db.query<{
      id: string;
      user_id: string;
      active_org_id: string;
      platform_role: PlatformRole;
    }>(
      `SELECT s.id, s.user_id, s.active_org_id, u.platform_role
       FROM cc_auth_sessions s
       JOIN cc_users u ON u.id = s.user_id
       WHERE s.id = $1
       LIMIT 1`,
      [sessionId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      activeOrgId: row.active_org_id,
      platformRole: row.platform_role
    };
  }

  async listUserSessions(
    userId: string,
    options: { activeOrgId?: string } = {}
  ): Promise<AuthSessionSummary[]> {
    const clauses = ["user_id = $1"];
    const params: unknown[] = [userId];
    if (options.activeOrgId) {
      params.push(options.activeOrgId);
      clauses.push(`active_org_id = $${params.length}`);
    }
    const res = await this.db.query<AuthSessionRow>(
      `SELECT * FROM cc_auth_sessions WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT 50`,
      params
    );
    return res.rows.map((r) => this.mapAuthSessionRow(r));
  }

  /**
   * 服务端分页检索用户登录设备与会话（默认按创建时间从新到旧排序，支持按组织隔离及设备/IP/UA 搜索与状态过滤）。
   * @author ding.shichen
   */
  async listUserSessionsPaginated(
    userId: string,
    query: {
      activeOrgId?: string;
      query?: string;
      status?: "active" | "revoked";
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ items: AuthSessionSummary[]; total: number }> {
    const clauses = ["user_id = $1"];
    const params: unknown[] = [userId];

    if (query.activeOrgId) {
      params.push(query.activeOrgId);
      clauses.push(`active_org_id = $${params.length}`);
    }
    if (query.query?.trim()) {
      params.push(`%${escapeSqlLikePattern(query.query.trim())}%`);
      const p = `$${params.length}`;
      clauses.push(
        `(device_label ILIKE ${p} ESCAPE '\\' OR COALESCE(ip_address, '') ILIKE ${p} ESCAPE '\\' OR COALESCE(user_agent, '') ILIKE ${p} ESCAPE '\\')`
      );
    }
    if (query.status === "active") {
      clauses.push("revoked_at IS NULL AND expires_at > NOW()");
    } else if (query.status === "revoked") {
      clauses.push("(revoked_at IS NOT NULL OR expires_at <= NOW())");
    }

    const whereSql = `WHERE ${clauses.join(" AND ")}`;
    const countRes = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt FROM cc_auth_sessions ${whereSql}`,
      params
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);

    const { limit, offset } = parsePaginationParams(
      { limit: query.limit, offset: query.offset },
      { limit: 20, maxLimit: 100 }
    );
    params.push(limit, offset);

    const res = await this.db.query<AuthSessionRow>(
      `SELECT * FROM cc_auth_sessions ${whereSql} ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return {
      items: res.rows.map((r) => this.mapAuthSessionRow(r)),
      total
    };
  }

  async revokeSession(
    sessionId: string,
    actor: { userId: string; email: string; orgId?: string; sourceIp?: string }
  ): Promise<boolean> {
    const res = await this.db.query<{ user_id: string }>(
      `UPDATE cc_auth_sessions SET revoked_at = COALESCE(revoked_at, NOW())
       WHERE id = $1
       RETURNING user_id`,
      [sessionId]
    );
    const targetUserId = res.rows[0]?.user_id;
    if (!targetUserId) return false;
    await this.invalidateTicketsForSession(targetUserId, sessionId);
    await this.audit.record({
      orgId: actor.orgId ?? null,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "auth.session.revoke",
      targetType: "auth_session",
      targetId: sessionId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { targetUserId }
    });
    await this.onSessionRevoked?.(targetUserId, sessionId);
    await this.db
      .publishChannel?.(
        "th_cp_events",
        JSON.stringify({ type: "session_revoked", userId: targetUserId, sessionId })
      )
      .catch(() => {});
    return true;
  }

  async revokeAllUserSessions(
    targetUserId: string,
    actor: { userId: string; email: string; orgId?: string; sourceIp?: string },
    runner: PgQueryable = this.db
  ): Promise<number> {
    const res = await runner.query(
      "UPDATE cc_auth_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE user_id = $1 AND revoked_at IS NULL",
      [targetUserId]
    );
    await this.invalidateTicketsForUser(targetUserId, runner);
    await this.audit.record(
      {
        orgId: actor.orgId ?? null,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "auth.session.revoke_all",
        targetType: "user",
        targetId: targetUserId,
        sourceIp: actor.sourceIp,
        result: "success"
      },
      runner
    );
    await this.onSessionRevoked?.(targetUserId);
    await this.db
      .publishChannel?.(
        "th_cp_events",
        JSON.stringify({ type: "session_revoked", userId: targetUserId })
      )
      .catch(() => {});
    return res.rowCount ?? 0;
  }

  /**
   * 仅吊销目标用户在指定组织下的活跃会话与一次性连接票据，不影响其在其他组织的登录会话。
   * @author ding.shichen
   */
  async revokeUserSessionsForOrg(
    targetUserId: string,
    orgId: string,
    actor: { userId: string; email: string; orgId?: string; sourceIp?: string },
    runner: PgQueryable = this.db
  ): Promise<number> {
    const res = await runner.query<{ id: string }>(
      `UPDATE cc_auth_sessions
       SET revoked_at = COALESCE(revoked_at, NOW())
       WHERE user_id = $1 AND active_org_id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [targetUserId, orgId]
    );
    await this.invalidateTicketsForUserInOrg(targetUserId, orgId, runner);
    await this.audit.record(
      {
        orgId: actor.orgId ?? orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "auth.session.revoke_org",
        targetType: "user",
        targetId: targetUserId,
        sourceIp: actor.sourceIp,
        result: "success",
        detail: { orgId, revokedCount: res.rows.length }
      },
      runner
    );
    for (const row of res.rows) {
      await this.onSessionRevoked?.(targetUserId, row.id);
      await this.db
        .publishChannel?.(
          "th_cp_events",
          JSON.stringify({ type: "session_revoked", userId: targetUserId, sessionId: row.id })
        )
        .catch(() => {});
    }
    return res.rows.length;
  }

  /**
   * 签发跨蓝绿实例共享的一次性 WS/SSE/PTY/VNC 票据（数据库仅落盘 SHA-256 哈希）。
   * @author ding.shichen
   */
  async issueWsTicket(ctx: AuthenticatedContext, req: WsTicketRequest): Promise<WsTicketResponse> {
    await this.purgeExpiredTickets().catch(() => {});
    const ticket = `wst_${randomTokenHex(24)}`;
    const ticketHash = sha256Hex(ticket);
    const expiresAtIso = new Date(Date.now() + this.wsTicketTtlSec * 1000).toISOString();
    await this.db.query(
      `INSERT INTO cc_ws_tickets (
         ticket_hash, user_id, org_id, workspace_id, session_id, terminal_id, auth_session_id, purpose, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)`,
      [
        ticketHash,
        ctx.user.id,
        ctx.activeOrg.id,
        req.workspaceId ?? null,
        req.sessionId ?? null,
        req.terminalId ?? null,
        ctx.sessionId,
        req.purpose,
        expiresAtIso
      ]
    );
    return {
      ticket,
      expiresAt: expiresAtIso
    };
  }

  /**
   * 原子消费跨实例共享的一次性连接票据，防止蓝绿切流 401 与重复使用。
   * @author ding.shichen
   */
  async consumeWsTicket(
    ticket: string,
    purpose: WsTicketPurpose,
    workspaceId?: string,
    binding?: { sessionId?: string; terminalId?: string }
  ): Promise<{
    userId: string;
    orgId: string;
    workspaceId?: string;
    sessionId?: string;
    terminalId?: string;
    authSessionId?: string;
  }> {
    const ticketHash = sha256Hex(ticket);
    const consumedRes = await this.db.query<WsTicketRow>(
      `UPDATE cc_ws_tickets
       SET consumed_at = NOW()
       WHERE ticket_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
       RETURNING *`,
      [ticketHash]
    );
    const row = consumedRes.rows[0];
    if (!row) {
      const lookup = await this.db.query<{ consumed_at: unknown; expires_at: unknown }>(
        "SELECT consumed_at, expires_at FROM cc_ws_tickets WHERE ticket_hash = $1",
        [ticketHash]
      );
      const existing = lookup.rows[0];
      if (existing && existing.consumed_at == null && Date.parse(toIso(existing.expires_at)) <= Date.now()) {
        await this.db.query("DELETE FROM cc_ws_tickets WHERE ticket_hash = $1", [ticketHash]).catch(() => {});
        throw new HttpError(401, "EXPIRED_WS_TICKET", "WebSocket/stream ticket has expired.");
      }
      throw new HttpError(401, "INVALID_WS_TICKET", "WebSocket/stream ticket is invalid or already used.");
    }

    if (row.purpose !== purpose) {
      throw new HttpError(403, "TICKET_PURPOSE_MISMATCH", "Ticket purpose does not match endpoint.");
    }
    if (workspaceId && row.workspace_id !== workspaceId) {
      throw new HttpError(403, "TICKET_WORKSPACE_MISMATCH", "Ticket is not valid for this workspace.");
    }
    if (binding) {
      if (binding.sessionId !== undefined) {
        const targetSessionId = binding.sessionId.trim();
        const matchesSession = Boolean(targetSessionId) && row.session_id === targetSessionId;
        const matchesWorkspaceTarget =
          Boolean(targetSessionId) && !row.session_id && row.workspace_id === targetSessionId;
        if (!matchesSession && !matchesWorkspaceTarget) {
          throw new HttpError(403, "TICKET_SESSION_MISMATCH", "Ticket is not valid for this session.");
        }
      } else if (row.session_id) {
        throw new HttpError(403, "TICKET_SESSION_MISMATCH", "Ticket is not valid for this session.");
      }
      if (row.terminal_id && binding.terminalId !== row.terminal_id) {
        throw new HttpError(403, "TICKET_TERMINAL_MISMATCH", "Ticket is not valid for this terminal.");
      }
    }

    await this.assertUserAndOrgActive(row.org_id, row.user_id);
    if (row.auth_session_id) {
      await this.assertAuthSessionActive(row.user_id, row.auth_session_id);
    }

    return {
      userId: row.user_id,
      orgId: row.org_id,
      workspaceId: row.workspace_id ?? undefined,
      sessionId: row.session_id ?? undefined,
      terminalId: row.terminal_id ?? undefined,
      authSessionId: row.auth_session_id ?? undefined
    };
  }

  async issueLlmExecutionToken(
    payload: LlmExecutionTokenPayload,
    ttlSec = 900
  ): Promise<string> {
    const cloudConnectionUserId = payload.cloudConnectionUserId?.trim();
    const nowSec = Math.floor(Date.now() / 1000);
    const rootIat =
      typeof payload.rootIat === "number" && Number.isFinite(payload.rootIat) && payload.rootIat > 0
        ? Math.trunc(payload.rootIat)
        : nowSec;
    return new SignJWT({
      orgId: payload.orgId,
      workspaceId: payload.workspaceId,
      sessionId: payload.sessionId ?? null,
      ...(payload.authSessionId ? { authSessionId: payload.authSessionId } : {}),
      allowCloudConnections: payload.allowCloudConnections !== false,
      ...(cloudConnectionUserId && cloudConnectionUserId !== payload.userId
        ? { cloudConnectionUserId }
        : {}),
      rootIat,
      purpose: "llm_gateway"
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(payload.userId)
      .setIssuer("tracking-harness-cc")
      .setAudience("tracking-harness-llm-gateway")
      .setIssuedAt(nowSec)
      .setExpirationTime(`${ttlSec}s`)
      .sign(this.jwtKey);
  }

  /**
   * 校验登录会话（cc_auth_sessions）仍未吊销且未过期。
   * @author ding.shichen
   */
  private async assertAuthSessionActive(userId: string, authSessionId: string): Promise<void> {
    const sessRes = await this.db.query<Pick<AuthSessionRow, "id" | "revoked_at" | "expires_at">>(
      "SELECT id, revoked_at, expires_at FROM cc_auth_sessions WHERE id = $1 AND user_id = $2",
      [authSessionId, userId]
    );
    const sess = sessRes.rows[0];
    if (!sess || sess.revoked_at != null || Date.parse(toIso(sess.expires_at)) <= Date.now()) {
      throw new HttpError(401, "SESSION_REVOKED", "Login session is revoked or expired.");
    }
  }

  /**
   * 校验目标组织、用户及组织成员关系当前均处于可用状态（用于短期执行令牌续期前的权威状态复核）。
   * @author ding.shichen
   */
  async assertUserAndOrgActive(orgId: string, userId: string): Promise<void> {
    const [orgRes, userRes, memberRes] = await Promise.all([
      this.db.query<{ status: "active" | "suspended" }>(
        "SELECT status FROM cc_organizations WHERE id = $1",
        [orgId]
      ),
      this.db.query<{ status: UserStatus }>("SELECT status FROM cc_users WHERE id = $1", [userId]),
      this.db.query<{ status: "active" | "disabled" }>(
        "SELECT status FROM cc_org_memberships WHERE org_id = $1 AND user_id = $2",
        [orgId, userId]
      )
    ]);
    if (orgRes.rows[0]?.status !== "active") {
      throw new HttpError(403, "ORG_SUSPENDED", "Organization is suspended or not found.");
    }
    if (userRes.rows[0]?.status !== "active") {
      throw new HttpError(403, "USER_DISABLED", "Account is disabled.");
    }
    if (memberRes.rows[0]?.status !== "active") {
      throw new HttpError(403, "MEMBERSHIP_INACTIVE", "Organization membership is not active.");
    }
  }

  /**
   * 为云端沙箱长任务续期校验原短期 LLM 令牌：
   * 严格验证 HS256 签名、签发者、受众与最大签发寿命（默认 24 小时内），并复核组织与用户活跃状态，
   * 仅在调用方同时持有对应运行中沙箱的内部令牌时才允许换发新短期令牌。
   * @author ding.shichen
   */
  async verifyLlmExecutionTokenForRefresh(
    token: string,
    maxAgeSec = 86_400
  ): Promise<LlmExecutionTokenPayload> {
    let claims: Record<string, unknown>;
    try {
      const verified = await jwtVerify(token, this.jwtKey, {
        issuer: "tracking-harness-cc",
        audience: "tracking-harness-llm-gateway",
        clockTolerance: maxAgeSec
      });
      claims = verified.payload as Record<string, unknown>;
    } catch {
      throw new HttpError(401, "INVALID_LLM_TOKEN", "Invalid or expired LLM gateway token.");
    }

    const iatSec = typeof claims.iat === "number" && Number.isFinite(claims.iat) ? claims.iat : 0;
    const rootIatSec =
      typeof claims.rootIat === "number" && Number.isFinite(claims.rootIat) && claims.rootIat > 0
        ? Math.trunc(claims.rootIat)
        : iatSec;
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      claims.purpose !== "llm_gateway" ||
      !iatSec ||
      !rootIatSec ||
      rootIatSec > iatSec + 60 ||
      nowSec - iatSec > maxAgeSec ||
      nowSec - rootIatSec > maxAgeSec
    ) {
      throw new HttpError(401, "INVALID_LLM_TOKEN", "LLM gateway token can no longer be refreshed.");
    }

    const userId = typeof claims.sub === "string" ? claims.sub : "";
    const orgId = typeof claims.orgId === "string" ? claims.orgId : "";
    const workspaceId = typeof claims.workspaceId === "string" ? claims.workspaceId : "";
    const sessionId = typeof claims.sessionId === "string" ? claims.sessionId : undefined;
    const authSessionId =
      typeof claims.authSessionId === "string" && claims.authSessionId.trim()
        ? claims.authSessionId.trim()
        : undefined;
    const allowCloudConnections = claims.allowCloudConnections !== false;
    const cloudConnectionUserId =
      typeof claims.cloudConnectionUserId === "string" && claims.cloudConnectionUserId.trim()
        ? claims.cloudConnectionUserId.trim()
        : undefined;

    if (!userId || !orgId || !workspaceId) {
      throw new HttpError(401, "INVALID_LLM_TOKEN", "Malformed LLM gateway token.");
    }

    await this.assertUserAndOrgActive(orgId, userId);
    if (cloudConnectionUserId && cloudConnectionUserId !== userId) {
      await this.assertUserAndOrgActive(orgId, cloudConnectionUserId);
    }

    return {
      orgId,
      userId,
      workspaceId,
      sessionId,
      ...(authSessionId ? { authSessionId } : {}),
      allowCloudConnections,
      ...(cloudConnectionUserId ? { cloudConnectionUserId } : {}),
      rootIat: rootIatSec
    };
  }

  /**
   * 校验 Desktop 本地守护进程长回合自续期凭证：
   * 仅接受 workspaceId === "local-desktop" 且绑定有效登录会话（authSessionId）的短期执行令牌，
   * 严格复核签名、24 小时内签发寿命、组织/用户/成员可用态以及登录会话未吊销/未过期。
   * @author ding.shichen
   */
  async verifyLocalDesktopLlmTokenForRefresh(
    token: string,
    maxAgeSec = 86_400
  ): Promise<LlmExecutionTokenPayload> {
    const claims = await this.verifyLlmExecutionTokenForRefresh(token, maxAgeSec);
    if (claims.workspaceId !== "local-desktop") {
      throw new HttpError(
        403,
        "LOCAL_DESKTOP_TOKEN_REQUIRED",
        "Only local desktop execution tokens may refresh via /api/auth/llm-token/refresh."
      );
    }
    if (!claims.authSessionId) {
      throw new HttpError(
        401,
        "INVALID_LLM_TOKEN",
        "Local desktop LLM gateway token is missing login session binding."
      );
    }
    await this.assertAuthSessionActive(claims.userId, claims.authSessionId);
    return claims;
  }

  async verifyLlmExecutionToken(token: string): Promise<LlmExecutionTokenPayload> {
    let claims: Record<string, unknown>;
    try {
      const verified = await jwtVerify(token, this.jwtKey, {
        issuer: "tracking-harness-cc",
        audience: "tracking-harness-llm-gateway"
      });
      claims = verified.payload as Record<string, unknown>;
    } catch {
      throw new HttpError(401, "INVALID_LLM_TOKEN", "Invalid or expired LLM gateway token.");
    }
    const userId = typeof claims.sub === "string" ? claims.sub : "";
    const orgId = typeof claims.orgId === "string" ? claims.orgId : "";
    const workspaceId = typeof claims.workspaceId === "string" ? claims.workspaceId : "";
    const sessionId = typeof claims.sessionId === "string" ? claims.sessionId : undefined;
    const authSessionId =
      typeof claims.authSessionId === "string" && claims.authSessionId.trim()
        ? claims.authSessionId.trim()
        : undefined;
    const allowCloudConnections = claims.allowCloudConnections !== false;
    const cloudConnectionUserId =
      typeof claims.cloudConnectionUserId === "string" && claims.cloudConnectionUserId.trim()
        ? claims.cloudConnectionUserId.trim()
        : undefined;

    if (!userId || !orgId || !workspaceId) {
      throw new HttpError(401, "INVALID_LLM_TOKEN", "Malformed LLM gateway token.");
    }

    await this.assertUserAndOrgActive(orgId, userId);
    if (cloudConnectionUserId && cloudConnectionUserId !== userId) {
      await this.assertUserAndOrgActive(orgId, cloudConnectionUserId);
    }
    if (authSessionId) {
      await this.assertAuthSessionActive(userId, authSessionId);
    }
    const rootIat =
      typeof claims.rootIat === "number" && Number.isFinite(claims.rootIat) && claims.rootIat > 0
        ? Math.trunc(claims.rootIat)
        : undefined;

    return {
      orgId,
      userId,
      workspaceId,
      sessionId,
      ...(authSessionId ? { authSessionId } : {}),
      allowCloudConnections,
      ...(cloudConnectionUserId ? { cloudConnectionUserId } : {}),
      ...(rootIat ? { rootIat } : {})
    };
  }

  private async signAccessToken(
    claims: {
      userId: string;
      email: string;
      orgId: string;
      orgRole: OrgRole;
      platformRole: PlatformRole;
      sessionId: string;
    },
    ttlSec = this.accessTokenTtlSec
  ): Promise<string> {
    return new SignJWT({
      email: claims.email,
      orgId: claims.orgId,
      orgRole: claims.orgRole,
      platformRole: claims.platformRole,
      sid: claims.sessionId
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(claims.userId)
      .setIssuer("tracking-harness-cc")
      .setAudience("tracking-harness-client")
      .setIssuedAt()
      .setExpirationTime(`${Math.max(1, Math.trunc(ttlSec))}s`)
      .sign(this.jwtKey);
  }

  private async loadOrganizationOrThrow(orgId: string): Promise<OrganizationSummary> {
    const res = await this.db.query<OrgRow>("SELECT * FROM cc_organizations WHERE id = $1", [orgId]);
    const row = res.rows[0];
    if (!row) {
      throw new HttpError(404, "ORG_NOT_FOUND", "Organization not found.");
    }
    if (row.status !== "active") {
      throw new HttpError(403, "ORG_SUSPENDED", "Organization is suspended.");
    }
    return mapOrgRow(row);
  }

  private async loadUserMemberships(userId: string): Promise<OrgMembershipItem[]> {
    const res = await this.db.query<{
      org_id: string;
      org_slug: string;
      org_name: string;
      role: OrgRole;
    }>(
      `SELECT m.org_id, o.slug AS org_slug, o.name AS org_name, m.role
       FROM cc_org_memberships m
       JOIN cc_organizations o ON o.id = m.org_id
       WHERE m.user_id = $1 AND m.status = 'active' AND o.status = 'active'
       ORDER BY m.created_at ASC`,
      [userId]
    );
    return res.rows.map((r) => ({
      orgId: r.org_id,
      orgSlug: r.org_slug,
      orgName: r.org_name,
      role: r.role
    }));
  }

  private async invalidateTicketsForUser(
    userId: string,
    runner: PgQueryable = this.db
  ): Promise<void> {
    await runner
      .query("DELETE FROM cc_ws_tickets WHERE user_id = $1 AND consumed_at IS NULL", [userId])
      .catch(() => {});
  }

  private async invalidateTicketsForSession(
    userId: string,
    authSessionId: string,
    runner: PgQueryable = this.db
  ): Promise<void> {
    await runner
      .query(
        "DELETE FROM cc_ws_tickets WHERE user_id = $1 AND auth_session_id = $2 AND consumed_at IS NULL",
        [userId, authSessionId]
      )
      .catch(() => {});
  }

  private async invalidateTicketsForOtherSessions(
    userId: string,
    keepAuthSessionId: string,
    runner: PgQueryable = this.db
  ): Promise<void> {
    await runner
      .query(
        "DELETE FROM cc_ws_tickets WHERE user_id = $1 AND consumed_at IS NULL AND (auth_session_id IS NULL OR auth_session_id <> $2)",
        [userId, keepAuthSessionId]
      )
      .catch(() => {});
  }

  private async invalidateTicketsForUserInOrg(
    userId: string,
    orgId: string,
    runner: PgQueryable = this.db
  ): Promise<void> {
    await runner
      .query("DELETE FROM cc_ws_tickets WHERE user_id = $1 AND org_id = $2 AND consumed_at IS NULL", [
        userId,
        orgId
      ])
      .catch(() => {});
  }

  private async purgeExpiredTickets(): Promise<void> {
    await this.db
      .query(
        "DELETE FROM cc_ws_tickets WHERE expires_at < NOW() - INTERVAL '5 minutes' OR consumed_at < NOW() - INTERVAL '5 minutes'"
      )
      .catch(() => {});
  }
}
