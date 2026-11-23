import { jwtVerify, SignJWT } from "jose";
import type {
  AuthBootstrapRequest,
  AuthLoginRequest,
  AuthMeResponse,
  AuthSessionSummary,
  AuthStatusResponse,
  AuthTokensResponse,
  AuthUser,
  OrganizationSummary,
  OrgMembershipItem,
  OrgRole,
  PermissionMode,
  PlatformRole,
  UserStatus,
  WsTicketPurpose,
  WsTicketRequest,
  WsTicketResponse
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase, PgQueryable } from "../db/client.js";
import { hashPassword, randomTokenHex, sha256Hex, verifyPassword } from "../db/crypto.js";
import { HttpError, newId, toIso, toNullableIso, toStringArray } from "../errors.js";
import type { AuditService } from "../services/audit-service.js";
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
}

export interface AuthServiceOptions {
  jwtSecret?: string;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
  wsTicketTtlSec?: number;
  oidcProvider?: IOidcAuthProvider;
  onSessionRevoked?: (userId: string, sessionId?: string) => void | Promise<void>;
}

interface WsTicketEntry {
  ticket: string;
  userId: string;
  orgId: string;
  workspaceId: string;
  sessionId?: string;
  purpose: WsTicketPurpose;
  expiresAtMs: number;
}

interface OrgRow extends Record<string, unknown> {
  id: string;
  slug: string;
  name: string;
  status: "active" | "suspended";
  default_permission_mode: PermissionMode;
  allowed_permission_modes: unknown;
  max_sandboxes: number;
  max_running_sandboxes: number;
  sandbox_image: string;
  system_instructions_prefix: string;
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
  last_login_at: unknown;
  created_at: unknown;
}

interface AuthSessionRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  active_org_id: string;
  refresh_token_hash: string;
  device_label: string;
  ip_address: string | null;
  user_agent: string | null;
  expires_at: unknown;
  revoked_at: unknown;
  created_at: unknown;
  last_seen_at: unknown;
}

export function mapOrgRow(row: OrgRow): OrganizationSummary {
  const allowed = toStringArray(row.allowed_permission_modes) as PermissionMode[];
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status,
    defaultPermissionMode: row.default_permission_mode,
    allowedPermissionModes: allowed.length > 0 ? allowed : ["ask", "plan", "code", "auto"],
    maxSandboxes: Number(row.max_sandboxes),
    maxRunningSandboxes: Number(row.max_running_sandboxes),
    sandboxImage: row.sandbox_image,
    systemInstructionsPrefix: row.system_instructions_prefix ?? "",
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function mapUserRow(row: UserRow): AuthUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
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
  private readonly wsTicketTtlSec: number;
  private readonly oidcProvider: IOidcAuthProvider;
  private readonly wsTickets = new Map<string, WsTicketEntry>();
  private onSessionRevoked?: (userId: string, sessionId?: string) => void | Promise<void>;

  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly audit: AuditService,
    options: AuthServiceOptions = {}
  ) {
    const rawSecret =
      options.jwtSecret?.trim() ||
      process.env.CONTROL_PLANE_JWT_SECRET?.trim() ||
      "tracking-harness-dev-jwt-secret-change-me";
    this.jwtKey = new TextEncoder().encode(rawSecret);
    this.accessTokenTtlSec = options.accessTokenTtlSec ?? 900;
    this.refreshTokenTtlSec = options.refreshTokenTtlSec ?? 7 * 24 * 3600;
    this.wsTicketTtlSec = options.wsTicketTtlSec ?? 60;
    this.oidcProvider = options.oidcProvider ?? new DisabledOidcAuthProvider();
    this.onSessionRevoked = options.onSessionRevoked;
  }

  setSessionRevokedHandler(handler: (userId: string, sessionId?: string) => void | Promise<void>): void {
    this.onSessionRevoked = handler;
  }

  async getStatus(): Promise<AuthStatusResponse> {
    const res = await this.db.query<{ cnt: string | number }>("SELECT COUNT(*)::int AS cnt FROM cc_users");
    const count = Number(res.rows[0]?.cnt ?? 0);
    return {
      initialized: count > 0,
      oidcEnabled: this.oidcProvider.isEnabled(),
      registrationAllowed: false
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
        orgName: process.env.CONTROL_PLANE_BOOTSTRAP_ORG_NAME?.trim() || "Default Organization",
        email,
        displayName: process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_NAME?.trim() || "Platform Admin",
        password
      },
      { sourceIp: "127.0.0.1", userAgent: "bootstrap-env" }
    );
  }

  async bootstrapAdmin(
    input: AuthBootstrapRequest,
    meta: { sourceIp?: string; userAgent?: string } = {}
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
    const expiresAt = new Date(Date.now() + this.refreshTokenTtlSec * 1000).toISOString();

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
        `INSERT INTO cc_auth_sessions (id, user_id, active_org_id, refresh_token_hash, device_label, ip_address, user_agent, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
        [
          sessionId,
          userId,
          orgId,
          refreshHash,
          "Bootstrap Console",
          meta.sourceIp ?? null,
          meta.userAgent ?? null,
          expiresAt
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
          detail: { orgName: input.orgName }
        },
        tx
      );
      return {
        org: mapOrgRow(orgRes.rows[0]!),
        user: mapUserRow(userRes.rows[0]!)
      };
    });

    const accessToken = await this.signAccessToken({
      userId: created.user.id,
      email: created.user.email,
      orgId: created.org.id,
      orgRole: "org_admin",
      platformRole: created.user.platformRole,
      sessionId
    });

    return {
      accessToken,
      refreshToken,
      expiresInSec: this.accessTokenTtlSec,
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
        `INSERT INTO cc_auth_sessions (id, user_id, active_org_id, refresh_token_hash, device_label, ip_address, user_agent, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
        [
          sessionId,
          userRow.id,
          org.id,
          refreshHash,
          input.deviceLabel?.trim() || "Workbench Client",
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
          detail: { deviceLabel: input.deviceLabel ?? "Workbench Client" }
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

  async refresh(
    refreshToken: string,
    targetOrgId?: string,
    meta: { sourceIp?: string } = {}
  ): Promise<AuthTokensResponse> {
    const hash = sha256Hex(refreshToken);
    const sessRes = await this.db.query<AuthSessionRow>(
      "SELECT * FROM cc_auth_sessions WHERE refresh_token_hash = $1",
      [hash]
    );
    const sess = sessRes.rows[0];
    if (!sess || sess.revoked_at != null) {
      throw new HttpError(401, "SESSION_REVOKED", "Session is invalid or has been revoked.");
    }
    if (Date.parse(toIso(sess.expires_at)) <= Date.now()) {
      throw new HttpError(401, "SESSION_EXPIRED", "Refresh token has expired.");
    }

    const userRes = await this.db.query<UserRow>("SELECT * FROM cc_users WHERE id = $1", [sess.user_id]);
    const userRow = userRes.rows[0];
    if (!userRow || userRow.status !== "active") {
      throw new HttpError(403, "USER_DISABLED", "Account is disabled.");
    }

    const memberships = await this.loadUserMemberships(userRow.id);
    const nextOrgId = targetOrgId?.trim() || sess.active_org_id;
    const chosen = memberships.find((m) => m.orgId === nextOrgId) ?? memberships[0];
    if (!chosen) {
      throw new HttpError(403, "NO_ACTIVE_ORGANIZATION", "User has no active organization.");
    }
    if (targetOrgId && chosen.orgId !== targetOrgId) {
      throw new HttpError(403, "ORG_ACCESS_DENIED", "No membership in target organization.");
    }

    const org = await this.loadOrganizationOrThrow(chosen.orgId);
    const nextRefresh = randomTokenHex(32);
    const nextHash = sha256Hex(nextRefresh);
    const nextExpiresAt = new Date(Date.now() + this.refreshTokenTtlSec * 1000).toISOString();

    await this.db.query(
      `UPDATE cc_auth_sessions
       SET refresh_token_hash = $1, active_org_id = $2, expires_at = $3::timestamptz, last_seen_at = NOW(), ip_address = COALESCE($4, ip_address)
       WHERE id = $5`,
      [nextHash, org.id, nextExpiresAt, meta.sourceIp ?? null, sess.id]
    );

    const user = mapUserRow(userRow);
    const accessToken = await this.signAccessToken({
      userId: user.id,
      email: user.email,
      orgId: org.id,
      orgRole: chosen.role,
      platformRole: user.platformRole,
      sessionId: sess.id
    });

    return {
      accessToken,
      refreshToken: nextRefresh,
      expiresInSec: this.accessTokenTtlSec,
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
      organizations: ctx.organizations
    };
  }

  async listUserSessions(userId: string): Promise<AuthSessionSummary[]> {
    const res = await this.db.query<AuthSessionRow>(
      "SELECT * FROM cc_auth_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50",
      [userId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      activeOrgId: r.active_org_id,
      deviceLabel: r.device_label,
      ipAddress: r.ip_address,
      userAgent: r.user_agent,
      createdAt: toIso(r.created_at),
      lastSeenAt: toIso(r.last_seen_at),
      expiresAt: toIso(r.expires_at),
      revokedAt: toNullableIso(r.revoked_at)
    }));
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
    this.invalidateTicketsForUser(targetUserId);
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
    return res.rowCount ?? 0;
  }

  issueWsTicket(ctx: AuthenticatedContext, req: WsTicketRequest): WsTicketResponse {
    this.purgeExpiredTickets();
    const ticket = `wst_${randomTokenHex(24)}`;
    const expiresAtMs = Date.now() + this.wsTicketTtlSec * 1000;
    this.wsTickets.set(ticket, {
      ticket,
      userId: ctx.user.id,
      orgId: ctx.activeOrg.id,
      workspaceId: req.workspaceId,
      sessionId: req.sessionId,
      purpose: req.purpose,
      expiresAtMs
    });
    return {
      ticket,
      expiresAt: new Date(expiresAtMs).toISOString()
    };
  }

  async consumeWsTicket(
    ticket: string,
    purpose: WsTicketPurpose,
    workspaceId?: string
  ): Promise<{ userId: string; orgId: string; workspaceId: string; sessionId?: string }> {
    this.purgeExpiredTickets();
    const entry = this.wsTickets.get(ticket);
    if (!entry) {
      throw new HttpError(401, "INVALID_WS_TICKET", "WebSocket/stream ticket is invalid or already used.");
    }
    // 一次性原子删除，防止重复使用
    this.wsTickets.delete(ticket);

    if (entry.expiresAtMs <= Date.now()) {
      throw new HttpError(401, "EXPIRED_WS_TICKET", "WebSocket/stream ticket has expired.");
    }
    if (entry.purpose !== purpose) {
      throw new HttpError(403, "TICKET_PURPOSE_MISMATCH", "Ticket purpose does not match endpoint.");
    }
    if (workspaceId && entry.workspaceId !== workspaceId) {
      throw new HttpError(403, "TICKET_WORKSPACE_MISMATCH", "Ticket is not valid for this workspace.");
    }

    const userRes = await this.db.query<{ status: UserStatus }>("SELECT status FROM cc_users WHERE id = $1", [
      entry.userId
    ]);
    if (userRes.rows[0]?.status !== "active") {
      throw new HttpError(403, "USER_DISABLED", "Account is disabled.");
    }

    return {
      userId: entry.userId,
      orgId: entry.orgId,
      workspaceId: entry.workspaceId,
      sessionId: entry.sessionId
    };
  }

  async issueLlmExecutionToken(
    payload: LlmExecutionTokenPayload,
    ttlSec = 900
  ): Promise<string> {
    return new SignJWT({
      orgId: payload.orgId,
      workspaceId: payload.workspaceId,
      sessionId: payload.sessionId ?? null,
      purpose: "llm_gateway"
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(payload.userId)
      .setIssuer("tracking-harness-cc")
      .setAudience("tracking-harness-llm-gateway")
      .setIssuedAt()
      .setExpirationTime(`${ttlSec}s`)
      .sign(this.jwtKey);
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

    if (!userId || !orgId || !workspaceId) {
      throw new HttpError(401, "INVALID_LLM_TOKEN", "Malformed LLM gateway token.");
    }

    const userRes = await this.db.query<{ status: UserStatus }>("SELECT status FROM cc_users WHERE id = $1", [
      userId
    ]);
    if (userRes.rows[0]?.status !== "active") {
      throw new HttpError(403, "USER_DISABLED", "Account is disabled.");
    }

    return { orgId, userId, workspaceId, sessionId };
  }

  private async signAccessToken(claims: {
    userId: string;
    email: string;
    orgId: string;
    orgRole: OrgRole;
    platformRole: PlatformRole;
    sessionId: string;
  }): Promise<string> {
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
      .setExpirationTime(`${this.accessTokenTtlSec}s`)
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

  private invalidateTicketsForUser(userId: string): void {
    for (const [k, v] of this.wsTickets.entries()) {
      if (v.userId === userId) {
        this.wsTickets.delete(k);
      }
    }
  }

  private purgeExpiredTickets(): void {
    const now = Date.now();
    for (const [k, v] of this.wsTickets.entries()) {
      if (v.expiresAtMs <= now) {
        this.wsTickets.delete(k);
      }
    }
  }
}
