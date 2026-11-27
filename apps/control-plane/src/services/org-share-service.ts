import type {
  CreateOrgShareInput,
  OrgShareDetail,
  OrgShareKind,
  OrgShareSnapshotPayload,
  OrgShareStatus,
  OrgShareSummary
} from "@tracking-harness/protocol";
import type { AuthenticatedContext } from "../auth/auth-service.js";
import { isAdminOrAuditor, isOrgAdmin } from "../auth/auth-middleware.js";
import type { ControlPlaneDatabase } from "../db/client.js";
import { HttpError, newId, toIso } from "../errors.js";
import type { AuditService } from "./audit-service.js";

interface OrgShareRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  creator_user_id: string;
  creator_email: string;
  creator_display_name: string;
  kind: OrgShareKind;
  title: string;
  source_workspace_id: string | null;
  source_session_id: string | null;
  source_artifact_id: string | null;
  snapshot_json: OrgShareSnapshotPayload | string;
  status: OrgShareStatus;
  expires_at: unknown;
  revoked_at: unknown;
  revoked_by_user_id: string | null;
  view_count: number | string;
  last_viewed_at: unknown;
  created_at: unknown;
  updated_at: unknown;
}

function parseSnapshot(raw: OrgShareSnapshotPayload | string): OrgShareSnapshotPayload {
  if (typeof raw === "string") {
    return JSON.parse(raw) as OrgShareSnapshotPayload;
  }
  return raw;
}

function isRowExpired(expiresAtRaw: unknown): boolean {
  if (!expiresAtRaw) return false;
  const ts = Date.parse(toIso(expiresAtRaw));
  return Number.isFinite(ts) && ts <= Date.now();
}

function mapShareSummary(row: OrgShareRow): OrgShareSummary {
  return {
    id: row.id,
    orgId: row.org_id,
    creatorUserId: row.creator_user_id,
    creatorEmail: row.creator_email,
    creatorDisplayName: row.creator_display_name,
    kind: row.kind,
    title: row.title,
    sourceWorkspaceId: row.source_workspace_id,
    sourceSessionId: row.source_session_id,
    sourceArtifactId: row.source_artifact_id,
    status: row.status,
    expiresAt: row.expires_at ? toIso(row.expires_at) : null,
    revokedAt: row.revoked_at ? toIso(row.revoked_at) : null,
    viewCount: Number(row.view_count ?? 0),
    lastViewedAt: row.last_viewed_at ? toIso(row.last_viewed_at) : null,
    isExpired: isRowExpired(row.expires_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

/**
 * 组织内受控只读分享服务：强制同组织成员鉴权、支持过期与随时撤销，并全量记录审计日志。
 * @author ding.shichen
 */
export class OrgShareService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly auditService: AuditService
  ) {}

  async createShare(
    ctx: AuthenticatedContext,
    input: CreateOrgShareInput
  ): Promise<OrgShareSummary> {
    const id = newId("shr");
    const expiresAt =
      input.expiresInHours && input.expiresInHours > 0
        ? new Date(Date.now() + input.expiresInHours * 3600_000).toISOString()
        : null;

    const res = await this.db.query<OrgShareRow>(
      `INSERT INTO cc_org_shares (
        id, org_id, creator_user_id, creator_email, creator_display_name,
        kind, title, source_workspace_id, source_session_id, source_artifact_id,
        snapshot_json, status, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, 'active', $12)
      RETURNING *`,
      [
        id,
        ctx.activeOrg.id,
        ctx.user.id,
        ctx.user.email,
        ctx.user.displayName,
        input.kind,
        input.title,
        input.sourceWorkspaceId ?? null,
        input.sourceSessionId ?? null,
        input.sourceArtifactId ?? null,
        JSON.stringify(input.snapshot),
        expiresAt
      ]
    );
    const created = mapShareSummary(res.rows[0]!);
    await this.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "share.create",
      targetType: "org_share",
      targetId: created.id,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: {
        kind: created.kind,
        title: created.title,
        expiresAt: created.expiresAt
      }
    });
    return created;
  }

  async listShares(
    ctx: AuthenticatedContext,
    options: { scope?: "mine" | "org"; limit?: number } = {}
  ): Promise<OrgShareSummary[]> {
    const canViewOrg = isAdminOrAuditor(ctx) && options.scope === "org";
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const res = canViewOrg
      ? await this.db.query<OrgShareRow>(
          `SELECT * FROM cc_org_shares WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`,
          [ctx.activeOrg.id, limit]
        )
      : await this.db.query<OrgShareRow>(
          `SELECT * FROM cc_org_shares WHERE org_id = $1 AND creator_user_id = $2 ORDER BY created_at DESC LIMIT $3`,
          [ctx.activeOrg.id, ctx.user.id, limit]
        );
    return res.rows.map(mapShareSummary);
  }

  async getShareForMember(ctx: AuthenticatedContext, shareId: string): Promise<OrgShareDetail> {
    const res = await this.db.query<OrgShareRow>(
      `SELECT * FROM cc_org_shares WHERE id = $1`,
      [shareId]
    );
    const row = res.rows[0];
    if (!row) {
      await this.auditService.record({
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        action: "share.view",
        targetType: "org_share",
        targetId: shareId,
        sourceIp: ctx.sourceIp,
        result: "failed",
        detail: { reason: "not_found" }
      });
      throw new HttpError(404, "SHARE_NOT_FOUND", "分享记录不存在。");
    }

    if (row.org_id !== ctx.activeOrg.id) {
      await this.auditService.record({
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        action: "share.view",
        targetType: "org_share",
        targetId: shareId,
        sourceIp: ctx.sourceIp,
        result: "denied",
        detail: { reason: "cross_org_denied", targetOrgId: row.org_id }
      });
      throw new HttpError(403, "FORBIDDEN", "无权访问其他组织的内部只读分享。");
    }

    if (row.status === "revoked") {
      await this.auditService.record({
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        action: "share.view",
        targetType: "org_share",
        targetId: shareId,
        sourceIp: ctx.sourceIp,
        result: "denied",
        detail: { reason: "revoked" }
      });
      throw new HttpError(410, "SHARE_REVOKED", "该组织内部分享已被创建者或管理员撤销。");
    }

    if (isRowExpired(row.expires_at)) {
      await this.auditService.record({
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        action: "share.view",
        targetType: "org_share",
        targetId: shareId,
        sourceIp: ctx.sourceIp,
        result: "denied",
        detail: { reason: "expired", expiresAt: toIso(row.expires_at) }
      });
      throw new HttpError(410, "SHARE_EXPIRED", "该组织内部分享链接已过期。");
    }

    const updated = await this.db.query<OrgShareRow>(
      `UPDATE cc_org_shares
       SET view_count = view_count + 1, last_viewed_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [shareId]
    );
    const activeRow = updated.rows[0] ?? row;
    await this.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "share.view",
      targetType: "org_share",
      targetId: shareId,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: {
        kind: activeRow.kind,
        viewCount: Number(activeRow.view_count ?? 0)
      }
    });
    return {
      ...mapShareSummary(activeRow),
      snapshot: parseSnapshot(activeRow.snapshot_json)
    };
  }

  async revokeShare(ctx: AuthenticatedContext, shareId: string): Promise<OrgShareSummary> {
    const existingRes = await this.db.query<OrgShareRow>(
      `SELECT * FROM cc_org_shares WHERE id = $1`,
      [shareId]
    );
    const row = existingRes.rows[0];
    if (!row) {
      throw new HttpError(404, "SHARE_NOT_FOUND", "分享记录不存在。");
    }
    const isCreator = row.creator_user_id === ctx.user.id;
    if (row.org_id !== ctx.activeOrg.id || (!isCreator && !isOrgAdmin(ctx))) {
      await this.auditService.record({
        orgId: ctx.activeOrg.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        action: "share.revoke",
        targetType: "org_share",
        targetId: shareId,
        sourceIp: ctx.sourceIp,
        result: "denied",
        detail: { reason: "forbidden" }
      });
      throw new HttpError(403, "FORBIDDEN", "仅创建者或组织管理员可撤销该分享。");
    }

    const res = await this.db.query<OrgShareRow>(
      `UPDATE cc_org_shares
       SET status = 'revoked', revoked_at = COALESCE(revoked_at, NOW()), revoked_by_user_id = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [shareId, ctx.user.id]
    );
    const revoked = mapShareSummary(res.rows[0]!);
    await this.auditService.record({
      orgId: ctx.activeOrg.id,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      action: "share.revoke",
      targetType: "org_share",
      targetId: shareId,
      sourceIp: ctx.sourceIp,
      result: "success",
      detail: { kind: revoked.kind, title: revoked.title }
    });
    return revoked;
  }
}
