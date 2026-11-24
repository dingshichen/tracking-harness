import type {
  JsonRpcResponse,
  RoutineDefinition,
  SessionDetail,
  SessionSummary,
  WorkspaceRuntimeDetail,
  WorkspaceStorageStats
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import { randomTokenHex, sha256Hex } from "../db/crypto.js";
import { HttpError } from "../errors.js";
import type { AuditService } from "./audit-service.js";
import type { WorkspaceService } from "./workspace-service.js";

/**
 * 中控运行数据管理服务：通过受内部令牌保护的网关 RPC 从工作区沙箱 SQLite 按需拉取元数据，
 * 同时持久化调度 Routine（含 webhookSecret 校验与轮换）。
 * @author ding.shichen
 */
export class RuntimeDataService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly workspaceService: WorkspaceService,
    private readonly audit: AuditService
  ) {}

  private async callSandboxRpc<T>(
    workspaceId: string,
    method: string,
    params: unknown = {}
  ): Promise<T> {
    const endpoint = await this.workspaceService.ensureWorkspaceSandboxRunning(workspaceId);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    const res = await fetch(`${endpoint.serverUrl}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `cc_adm_${Date.now()}`,
        method,
        params
      })
    });
    if (!res.ok) {
      throw new HttpError(502, "SANDBOX_RPC_FAILED", `Sandbox RPC HTTP ${res.status}`);
    }
    const json = (await res.json()) as JsonRpcResponse;
    if (json.error) {
      throw new HttpError(502, "SANDBOX_RPC_ERROR", json.error.message);
    }
    return json.result as T;
  }

  async getWorkspaceRuntimeDetail(
    orgId: string,
    workspaceId: string,
    actor: { userId: string; email: string; isAdmin: boolean; sourceIp?: string }
  ): Promise<WorkspaceRuntimeDetail> {
    const workspace = await this.workspaceService.assertWorkspaceAccess(workspaceId, {
      userId: actor.userId,
      orgId,
      allowAdminInOrg: true,
      isAdmin: actor.isAdmin
    });

    const endpoint = await this.workspaceService.ensureWorkspaceSandboxRunning(workspaceId);
    const headers: Record<string, string> = {};
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }

    const [health, sessions, routines, storageStats] = await Promise.all([
      fetch(`${endpoint.serverUrl}/health`, { headers })
        .then((r) => r.json() as Promise<{ ok: boolean; mode?: string; vncAvailable?: boolean }>)
        .catch(() => ({ ok: false })),
      this.callSandboxRpc<SessionSummary[]>(workspaceId, "session.list", {}).catch(() => []),
      this.callSandboxRpc<RoutineDefinition[]>(workspaceId, "routine.list", {}).catch(() => []),
      this.callSandboxRpc<WorkspaceStorageStats | undefined>(
        workspaceId,
        "workspace.storageStats",
        {}
      ).catch(() => undefined)
    ]);

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "runtime.workspace.inspect",
      targetType: "workspace",
      targetId: workspaceId,
      sourceIp: actor.sourceIp,
      result: "success"
    });

    return {
      workspace,
      health,
      sessions,
      routines,
      storageStats
    };
  }

  async inspectSessionDetail(
    orgId: string,
    workspaceId: string,
    sessionId: string,
    actor: { userId: string; email: string; isAdmin: boolean; sourceIp?: string }
  ): Promise<SessionDetail> {
    await this.workspaceService.assertWorkspaceAccess(workspaceId, {
      userId: actor.userId,
      orgId,
      allowAdminInOrg: true,
      isAdmin: actor.isAdmin
    });

    const detail = await this.callSandboxRpc<SessionDetail>(workspaceId, "session.get", {
      sessionId,
      afterSeq: 0
    });

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "runtime.session.inspect",
      targetType: "session",
      targetId: sessionId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { workspaceId }
    });

    return detail;
  }

  async abortOrDeleteSession(
    orgId: string,
    workspaceId: string,
    sessionId: string,
    action: "abort" | "delete" | "archive",
    actor: { userId: string; email: string; isAdmin: boolean; sourceIp?: string }
  ): Promise<unknown> {
    await this.workspaceService.assertWorkspaceAccess(workspaceId, {
      userId: actor.userId,
      orgId,
      allowAdminInOrg: true,
      isAdmin: actor.isAdmin
    });

    const result =
      action === "abort"
        ? await this.callSandboxRpc(workspaceId, "session.abort", { sessionId })
        : action === "archive"
          ? await this.callSandboxRpc(workspaceId, "session.update", {
              sessionId,
              isArchived: true
            })
          : await this.callSandboxRpc(workspaceId, "session.delete", { sessionId });

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: `runtime.session.${action}`,
      targetType: "session",
      targetId: sessionId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { workspaceId }
    });

    return result;
  }

  async syncWorkspaceRoutinesToDb(
    orgId: string,
    workspaceId: string,
    ownerUserId: string,
    routines: RoutineDefinition[]
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const existingIds = new Set(routines.map((r) => r.id));
      const dbRes = await tx.query<{ id: string }>(
        "SELECT id FROM cc_routines WHERE workspace_id = $1",
        [workspaceId]
      );
      for (const row of dbRes.rows) {
        if (!existingIds.has(row.id)) {
          await tx.query("DELETE FROM cc_routines WHERE id = $1", [row.id]);
        }
      }

      for (const r of routines) {
        const secretHash = r.webhookSecret ? sha256Hex(r.webhookSecret) : null;
        await tx.query(
          `INSERT INTO cc_routines
           (id, org_id, workspace_id, owner_user_id, name, prompt, schedule_cron, webhook_enabled, webhook_secret_hash, enabled, last_run_at, next_run_at, last_status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz,$12::timestamptz,$13)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             prompt = EXCLUDED.prompt,
             schedule_cron = EXCLUDED.schedule_cron,
             webhook_enabled = EXCLUDED.webhook_enabled,
             webhook_secret_hash = COALESCE(EXCLUDED.webhook_secret_hash, cc_routines.webhook_secret_hash),
             enabled = EXCLUDED.enabled,
             last_run_at = EXCLUDED.last_run_at,
             next_run_at = EXCLUDED.next_run_at,
             last_status = EXCLUDED.last_status,
             updated_at = NOW()`,
          [
            r.id,
            orgId,
            workspaceId,
            ownerUserId,
            r.name,
            r.prompt,
            r.scheduleCron ?? null,
            r.webhookEnabled,
            secretHash,
            r.enabled,
            r.lastRunAt ?? null,
            r.nextRunAt ?? null,
            r.lastStatus
          ]
        );
      }
    });
  }

  async rotateRoutineWebhookSecret(
    orgId: string,
    workspaceId: string,
    routineId: string,
    actor: { userId: string; email: string; isAdmin: boolean; sourceIp?: string }
  ): Promise<{ webhookSecret: string }> {
    await this.workspaceService.assertWorkspaceAccess(workspaceId, {
      userId: actor.userId,
      orgId,
      allowAdminInOrg: true,
      isAdmin: actor.isAdmin
    });

    const routines = await this.callSandboxRpc<RoutineDefinition[]>(workspaceId, "routine.list", {});
    const target = routines.find((r) => r.id === routineId);
    if (!target) {
      await this.audit.record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "routine.rotate_secret",
        targetType: "routine",
        targetId: routineId,
        sourceIp: actor.sourceIp,
        result: "failed",
        detail: { workspaceId, reason: "routine_not_found" }
      });
      throw new HttpError(404, "ROUTINE_NOT_FOUND", `Routine not found: ${routineId}`);
    }

    if (!target.webhookEnabled) {
      await this.audit.record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "routine.rotate_secret",
        targetType: "routine",
        targetId: routineId,
        sourceIp: actor.sourceIp,
        result: "denied",
        detail: { workspaceId, reason: "webhook_disabled" }
      });
      throw new HttpError(
        409,
        "WEBHOOK_DISABLED",
        "Cannot rotate webhook secret because webhook trigger is disabled for this routine."
      );
    }

    const newSecret = `whs_${randomTokenHex(24)}`;
    const hash = sha256Hex(newSecret);

    await this.callSandboxRpc(workspaceId, "routine.upsert", {
      ...target,
      webhookEnabled: true,
      webhookSecret: newSecret
    });

    await this.db.query(
      "UPDATE cc_routines SET webhook_secret_hash = $1, updated_at = NOW() WHERE id = $2 AND webhook_enabled = TRUE",
      [hash, routineId]
    );

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "routine.rotate_secret",
      targetType: "routine",
      targetId: routineId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { workspaceId }
    });

    return { webhookSecret: newSecret };
  }
}
