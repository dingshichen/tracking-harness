import type { SandboxStatus, WorkspaceSummary } from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import { decryptSecret, encryptSecret, randomTokenHex } from "../db/crypto.js";
import { HttpError, newId, toIso, toNullableIso } from "../errors.js";
import type { ISandboxLifecycleManager, SandboxEndpointInfo } from "../sandbox-manager.js";
import type { AuditService } from "./audit-service.js";

interface WorkspaceRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  owner_email?: string;
  owner_display_name?: string;
  name: string;
  status: "active" | "archived" | "deleting";
  sandbox_id: string | null;
  sandbox_status: SandboxStatus;
  sandbox_image: string | null;
  internal_token_encrypted: string;
  last_active_at: unknown;
  last_active_session_id: string | null;
  last_session_updated_at: unknown;
  last_error: string | null;
  created_at: unknown;
  updated_at: unknown;
}

const SAFE_CLOUD_SESSION_ID_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * 校验云端会话 ID 格式，阻断路径遍历或过长标识。
 * @author ding.shichen
 */
export function assertValidCloudSessionId(rawSessionId: string): string {
  const trimmed = rawSessionId.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed === "." ||
    trimmed === ".." ||
    !SAFE_CLOUD_SESSION_ID_RE.test(trimmed)
  ) {
    throw new HttpError(400, "INVALID_SESSION_ID", "无效的会话标识。");
  }
  return trimmed;
}

function mapWorkspaceRow(row: WorkspaceRow): WorkspaceSummary {
  return {
    id: row.id,
    orgId: row.org_id,
    ownerUserId: row.owner_user_id,
    ownerEmail: row.owner_email,
    ownerDisplayName: row.owner_display_name,
    name: row.name,
    status: row.status,
    sandboxId: row.sandbox_id,
    sandboxStatus: row.sandbox_status,
    sandboxImage: row.sandbox_image,
    lastActiveAt: toNullableIso(row.last_active_at),
    lastActiveSessionId: row.last_active_session_id ?? null,
    lastSessionUpdatedAt: toNullableIso(row.last_session_updated_at),
    lastError: row.last_error,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

/**
 * 工作区台账、属主权限校验与容器沙箱容量/生命周期编排服务。
 * @author ding.shichen
 */
export class WorkspaceService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly sandboxManager: ISandboxLifecycleManager,
    private readonly audit: AuditService,
    private readonly encryptionKey?: string
  ) {}

  async listUserWorkspaces(orgId: string, userId: string): Promise<WorkspaceSummary[]> {
    const res = await this.db.query<WorkspaceRow>(
      `SELECT w.*, u.email AS owner_email, u.display_name AS owner_display_name
       FROM cc_workspaces w
       JOIN cc_users u ON u.id = w.owner_user_id
       WHERE w.org_id = $1 AND w.owner_user_id = $2 AND w.status <> 'deleting'
       ORDER BY w.updated_at DESC`,
      [orgId, userId]
    );
    return res.rows.map(mapWorkspaceRow);
  }

  async listOrgWorkspaces(orgId: string): Promise<WorkspaceSummary[]> {
    const res = await this.db.query<WorkspaceRow>(
      `SELECT w.*, u.email AS owner_email, u.display_name AS owner_display_name
       FROM cc_workspaces w
       JOIN cc_users u ON u.id = w.owner_user_id
       WHERE w.org_id = $1 AND w.status <> 'deleting'
       ORDER BY w.updated_at DESC`,
      [orgId]
    );
    return res.rows.map(mapWorkspaceRow);
  }

  async getWorkspaceOrThrow(workspaceId: string): Promise<WorkspaceRow> {
    const res = await this.db.query<WorkspaceRow>(
      `SELECT w.*, u.email AS owner_email, u.display_name AS owner_display_name
       FROM cc_workspaces w
       JOIN cc_users u ON u.id = w.owner_user_id
       WHERE w.id = $1`,
      [workspaceId]
    );
    const row = res.rows[0];
    if (!row || row.status === "deleting") {
      throw new HttpError(404, "WORKSPACE_NOT_FOUND", `Workspace not found: ${workspaceId}`);
    }
    return row;
  }

  async assertWorkspaceAccess(
    workspaceId: string,
    actor: { userId: string; orgId: string; allowAdminInOrg?: boolean; isAdmin?: boolean }
  ): Promise<WorkspaceSummary> {
    const row = await this.getWorkspaceOrThrow(workspaceId);
    if (row.org_id !== actor.orgId) {
      throw new HttpError(403, "WORKSPACE_ACCESS_DENIED", "Workspace belongs to a different organization.");
    }
    const isOwner = row.owner_user_id === actor.userId;
    const adminAllowed = Boolean(actor.allowAdminInOrg && actor.isAdmin);
    if (!isOwner && !adminAllowed) {
      throw new HttpError(403, "WORKSPACE_ACCESS_DENIED", "You do not have access to this workspace.");
    }
    return mapWorkspaceRow(row);
  }

  async createWorkspace(
    orgId: string,
    ownerUserId: string,
    name: string,
    actor: { userId: string; email: string; sourceIp?: string }
  ): Promise<WorkspaceSummary> {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new HttpError(400, "INVALID_WORKSPACE_NAME", "Workspace name cannot be empty.");
    }

    const internalToken = randomTokenHex(32);
    const encryptedToken = encryptSecret(internalToken, this.encryptionKey);
    const id = newId("ws");

    const ws = await this.db.transaction(async (tx) => {
      const orgRes = await tx.query<{ max_sandboxes: number; sandbox_image: string }>(
        "SELECT max_sandboxes, sandbox_image FROM cc_organizations WHERE id = $1",
        [orgId]
      );
      const org = orgRes.rows[0];
      if (!org) throw new HttpError(404, "ORG_NOT_FOUND", "Organization not found.");

      const countRes = await tx.query<{ cnt: string | number }>(
        "SELECT COUNT(*)::int AS cnt FROM cc_workspaces WHERE org_id = $1 AND status <> 'deleting'",
        [orgId]
      );
      if (Number(countRes.rows[0]?.cnt ?? 0) >= Number(org.max_sandboxes)) {
        throw new HttpError(
          403,
          "WORKSPACE_QUOTA_EXCEEDED",
          `Organization maximum workspace limit (${org.max_sandboxes}) reached.`
        );
      }

      await tx.query(
        `INSERT INTO cc_workspaces
         (id, org_id, owner_user_id, name, status, sandbox_status, sandbox_image, internal_token_encrypted)
         VALUES ($1, $2, $3, $4, 'active', 'stopped', $5, $6)`,
        [id, orgId, ownerUserId, trimmed, org.sandbox_image, encryptedToken]
      );

      await this.audit.record(
        {
          orgId,
          actorUserId: actor.userId,
          actorEmail: actor.email,
          action: "workspace.create",
          targetType: "workspace",
          targetId: id,
          sourceIp: actor.sourceIp,
          result: "success",
          detail: { name: trimmed, ownerUserId }
        },
        tx
      );

      const res = await tx.query<WorkspaceRow>(
        `SELECT w.*, u.email AS owner_email, u.display_name AS owner_display_name
         FROM cc_workspaces w
         JOIN cc_users u ON u.id = w.owner_user_id
         WHERE w.id = $1`,
        [id]
      );
      return mapWorkspaceRow(res.rows[0]!);
    });

    return ws;
  }

  async ensureDefaultWorkspace(
    orgId: string,
    user: { id: string; email: string },
    sourceIp?: string
  ): Promise<WorkspaceSummary> {
    const existing = await this.listUserWorkspaces(orgId, user.id);
    if (existing.length > 0) return existing[0]!;
    return this.createWorkspace(orgId, user.id, "默认工作区", {
      userId: user.id,
      email: user.email,
      sourceIp
    });
  }

  async renameWorkspace(
    workspaceId: string,
    name: string,
    actor: { userId: string; email: string; orgId: string; isAdmin?: boolean; sourceIp?: string }
  ): Promise<WorkspaceSummary> {
    await this.assertWorkspaceAccess(workspaceId, {
      userId: actor.userId,
      orgId: actor.orgId,
      allowAdminInOrg: true,
      isAdmin: actor.isAdmin
    });
    const trimmed = name.trim();
    if (!trimmed) {
      throw new HttpError(400, "INVALID_WORKSPACE_NAME", "Workspace name cannot be empty.");
    }
    await this.db.query("UPDATE cc_workspaces SET name = $1, updated_at = NOW() WHERE id = $2", [
      trimmed,
      workspaceId
    ]);
    await this.audit.record({
      orgId: actor.orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "workspace.rename",
      targetType: "workspace",
      targetId: workspaceId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { name: trimmed }
    });
    return mapWorkspaceRow(await this.getWorkspaceOrThrow(workspaceId));
  }

  async getRunningSandboxEndpoint(workspaceId: string): Promise<SandboxEndpointInfo | null> {
    const row = await this.getWorkspaceOrThrow(workspaceId);
    const existing = await this.sandboxManager.getSandbox(workspaceId);
    if (!existing || existing.status !== "running") {
      return null;
    }
    const internalToken = decryptSecret(row.internal_token_encrypted, this.encryptionKey);
    return {
      ...existing,
      internalToken: existing.internalToken || internalToken
    };
  }

  /**
   * 持久化当前工作区最后打开的云端会话 ID，供同一账号在其他设备或桌面端自动续接。
   * @author ding.shichen
   */
  async updateWorkspacePreferences(
    workspaceId: string,
    input: { lastActiveSessionId: string | null },
    actor: { userId: string; orgId: string }
  ): Promise<WorkspaceSummary> {
    await this.assertWorkspaceAccess(workspaceId, {
      userId: actor.userId,
      orgId: actor.orgId
    });
    const nextSessionId =
      input.lastActiveSessionId === null
        ? null
        : assertValidCloudSessionId(input.lastActiveSessionId);
    await this.db.query(
      `UPDATE cc_workspaces
       SET last_active_session_id = $1,
           last_session_updated_at = CASE WHEN $1::text IS NULL THEN NULL ELSE NOW() END,
           last_active_at = CASE WHEN $1::text IS NULL THEN last_active_at ELSE NOW() END,
           updated_at = NOW()
       WHERE id = $2`,
      [nextSessionId, workspaceId]
    );
    return mapWorkspaceRow(await this.getWorkspaceOrThrow(workspaceId));
  }

  /**
   * 在网关转发非临时会话创建成功后，兜底记录工作区最近活跃云端会话 ID。
   * @author ding.shichen
   */
  async recordLastActiveSessionId(workspaceId: string, sessionId: string): Promise<void> {
    const cleanSessionId = assertValidCloudSessionId(sessionId);
    await this.db.query(
      `UPDATE cc_workspaces
       SET last_active_session_id = $1,
           last_session_updated_at = NOW(),
           last_active_at = NOW(),
           updated_at = NOW()
       WHERE id = $2 AND status <> 'deleting'`,
      [cleanSessionId, workspaceId]
    );
  }

  /**
   * 若工作区记录的最近活跃会话已被删除，则清空该指针避免后续设备误回查失效会话。
   * @author ding.shichen
   */
  async clearLastActiveSessionIdIfMatches(
    workspaceId: string,
    sessionId: string
  ): Promise<void> {
    const cleanSessionId = assertValidCloudSessionId(sessionId);
    await this.db.query(
      `UPDATE cc_workspaces
       SET last_active_session_id = NULL,
           last_session_updated_at = NULL,
           updated_at = NOW()
       WHERE id = $1 AND last_active_session_id = $2`,
      [workspaceId, cleanSessionId]
    );
  }

  async ensureWorkspaceSandboxRunning(workspaceId: string): Promise<SandboxEndpointInfo> {
    const row = await this.getWorkspaceOrThrow(workspaceId);
    const existing = await this.sandboxManager.getSandbox(workspaceId);
    const internalToken = decryptSecret(row.internal_token_encrypted, this.encryptionKey);

    if (!existing || existing.status !== "running") {
      // 检查组织并发运行中沙箱配额
      const orgRes = await this.db.query<{ max_running_sandboxes: number; sandbox_image: string }>(
        "SELECT max_running_sandboxes, sandbox_image FROM cc_organizations WHERE id = $1",
        [row.org_id]
      );
      const org = orgRes.rows[0];
      const runningRes = await this.db.query<{ cnt: string | number }>(
        "SELECT COUNT(*)::int AS cnt FROM cc_workspaces WHERE org_id = $1 AND sandbox_status = 'running' AND id <> $2",
        [row.org_id, workspaceId]
      );
      if (org && Number(runningRes.rows[0]?.cnt ?? 0) >= Number(org.max_running_sandboxes)) {
        throw new HttpError(
          429,
          "RUNNING_SANDBOX_LIMIT",
          `Organization concurrent running sandbox limit (${org.max_running_sandboxes}) reached.`
        );
      }
    }

    try {
      const endpoint = await this.sandboxManager.ensureSandbox(row.owner_user_id, workspaceId, {
        image: row.sandbox_image || undefined,
        internalToken
      });
      await this.db.query(
        `UPDATE cc_workspaces
         SET sandbox_id = $1,
             sandbox_status = 'running',
             sandbox_image = COALESCE($2, sandbox_image),
             last_active_at = NOW(),
             last_error = NULL,
             updated_at = NOW()
         WHERE id = $3`,
        [endpoint.sandboxId, endpoint.image ?? null, workspaceId]
      );
      return {
        ...endpoint,
        internalToken: endpoint.internalToken || internalToken
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.db.query(
        "UPDATE cc_workspaces SET sandbox_status = 'error', last_error = $1, updated_at = NOW() WHERE id = $2",
        [msg, workspaceId]
      );
      throw err;
    }
  }

  async stopWorkspaceSandbox(
    workspaceId: string,
    actor?: { userId: string; email: string; orgId: string; sourceIp?: string }
  ): Promise<boolean> {
    const stopped = await this.sandboxManager.stopSandbox(workspaceId);
    await this.db.query(
      "UPDATE cc_workspaces SET sandbox_status = 'stopped', updated_at = NOW() WHERE id = $1",
      [workspaceId]
    );
    if (actor) {
      await this.audit.record({
        orgId: actor.orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "sandbox.stop",
        targetType: "workspace",
        targetId: workspaceId,
        sourceIp: actor.sourceIp,
        result: "success"
      });
    }
    return stopped;
  }

  async stopAllUserSandboxes(userId: string, orgId?: string): Promise<void> {
    const res = orgId
      ? await this.db.query<{ id: string }>(
          "SELECT id FROM cc_workspaces WHERE owner_user_id = $1 AND org_id = $2 AND sandbox_status = 'running'",
          [userId, orgId]
        )
      : await this.db.query<{ id: string }>(
          "SELECT id FROM cc_workspaces WHERE owner_user_id = $1 AND sandbox_status = 'running'",
          [userId]
        );
    for (const row of res.rows) {
      await this.stopWorkspaceSandbox(row.id).catch(() => {});
    }
  }

  async restartWorkspaceSandbox(
    workspaceId: string,
    actor: { userId: string; email: string; orgId: string; sourceIp?: string }
  ): Promise<SandboxEndpointInfo> {
    await this.stopWorkspaceSandbox(workspaceId);
    const endpoint = await this.ensureWorkspaceSandboxRunning(workspaceId);
    await this.audit.record({
      orgId: actor.orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "sandbox.restart",
      targetType: "workspace",
      targetId: workspaceId,
      sourceIp: actor.sourceIp,
      result: "success"
    });
    return endpoint;
  }

  async deleteWorkspace(
    workspaceId: string,
    actor: { userId: string; email: string; orgId: string; isAdmin?: boolean; sourceIp?: string }
  ): Promise<boolean> {
    await this.assertWorkspaceAccess(workspaceId, {
      userId: actor.userId,
      orgId: actor.orgId,
      allowAdminInOrg: true,
      isAdmin: actor.isAdmin
    });

    await this.db.query("UPDATE cc_workspaces SET status = 'deleting', updated_at = NOW() WHERE id = $1", [
      workspaceId
    ]);
    await this.sandboxManager.removeSandbox?.(workspaceId, true);
    if (!this.sandboxManager.removeSandbox) {
      await this.sandboxManager.stopSandbox(workspaceId);
    }

    await this.db.query("DELETE FROM cc_workspaces WHERE id = $1", [workspaceId]);
    await this.audit.record({
      orgId: actor.orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "workspace.delete",
      targetType: "workspace",
      targetId: workspaceId,
      sourceIp: actor.sourceIp,
      result: "success"
    });
    return true;
  }
}
