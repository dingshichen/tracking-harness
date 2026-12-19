import {
  resolveRoutineTimezone,
  type CloudSessionSpaceRuntimeDetail,
  type JsonRpcResponse,
  type RoutineDefinition,
  type SessionDetail,
  type SessionSummary,
  type WorkspaceRuntimeDetail,
  type WorkspaceStorageStats
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import { randomTokenHex, sha256Hex } from "../db/crypto.js";
import { HttpError } from "../errors.js";
import type { ISandboxLifecycleManager, SandboxEndpointInfo } from "../sandbox-manager.js";
import type { AuditService } from "./audit-service.js";
import type { CloudSessionSpaceService } from "./cloud-session-space-service.js";
import type { WorkspaceService } from "./workspace-service.js";

/**
 * 剥离 RoutineDefinition 中的明文 webhookSecret 并规范化 Cron 时区。
 * @author ding.shichen
 */
function stripRoutineWebhookSecret(routine: RoutineDefinition): RoutineDefinition {
  const { webhookSecret: _ignored, ...rest } = routine;
  return rest.scheduleCron
    ? { ...rest, scheduleTimezone: resolveRoutineTimezone(rest.scheduleTimezone) }
    : rest;
}

/**
 * 统一解析启停 Webhook 时的目标密钥哈希与一次性明文：
 * - 关闭 Webhook 时清空哈希；
 * - 显式传入密钥时使用其哈希；
 * - 否则保留既有有效哈希，若缺失则铸造新密钥并仅回传一次明文。
 * @author ding.shichen
 */
function resolveWebhookSecretTransition(input: {
  webhookEnabled: boolean;
  suppliedSecret?: string;
  existingSecretHash?: string | null;
}): { webhookSecretHash: string | null; issuedWebhookSecret?: string } {
  if (!input.webhookEnabled) {
    return { webhookSecretHash: null };
  }
  const supplied = input.suppliedSecret?.trim();
  if (supplied) {
    return { webhookSecretHash: sha256Hex(supplied) };
  }
  const existing = input.existingSecretHash?.trim();
  if (existing) {
    return { webhookSecretHash: existing };
  }
  const issuedWebhookSecret = `whs_${randomTokenHex(24)}`;
  return {
    webhookSecretHash: sha256Hex(issuedWebhookSecret),
    issuedWebhookSecret
  };
}

/**
 * 中控运行数据管理服务：通过受内部令牌保护的网关 RPC 从会话隔离空间（及兼容工作区沙箱）SQLite 按需拉取元数据，
 * 同时持久化调度 Routine（含 webhookSecret 校验与轮换）。
 * @author ding.shichen
 */
export class RuntimeDataService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly workspaceService: WorkspaceService,
    private readonly audit: AuditService,
    private readonly cloudSessionSpaceService?: CloudSessionSpaceService,
    private readonly sandboxManager?: ISandboxLifecycleManager
  ) {}

  private async callEndpointRpc<T>(
    endpoint: SandboxEndpointInfo,
    method: string,
    params: unknown = {}
  ): Promise<T> {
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

  private async callSessionSpaceRpc<T>(
    sessionId: string,
    method: string,
    params: unknown = {}
  ): Promise<T> {
    if (!this.cloudSessionSpaceService) {
      throw new HttpError(500, "SESSION_SPACE_UNAVAILABLE", "会话空间服务未初始化。");
    }
    const endpoint = await this.cloudSessionSpaceService.ensureSessionSpaceRunning(sessionId);
    return this.callEndpointRpc<T>(endpoint, method, params);
  }

  async listCloudRoutinesForUser(
    orgId: string,
    ownerUserId: string,
    options?: { readOnly?: boolean }
  ): Promise<RoutineDefinition[]> {
    const dbRes = await this.db.query<{
      id: string;
      session_id: string | null;
      name: string;
      prompt: string;
      schedule_cron: string | null;
      schedule_timezone: string | null;
      run_at: unknown;
      one_shot: boolean;
      webhook_enabled: boolean;
      enabled: boolean;
      last_run_at: unknown;
      next_run_at: unknown;
      last_status: string | null;
    }>(
      `SELECT id, session_id, name, prompt, schedule_cron, schedule_timezone, run_at, one_shot, webhook_enabled, enabled, last_run_at, next_run_at, last_status
       FROM cc_routines
       WHERE org_id = $1 AND owner_user_id = $2 AND workspace_id IS NULL
       ORDER BY created_at ASC`,
      [orgId, ownerUserId]
    );
    if (dbRes.rows.length === 0) {
      return [];
    }
    const spaceKey = dbRes.rows.find((r) => r.session_id)?.session_id || `rtn_${orgId}_${ownerUserId}`;
    if (this.sandboxManager) {
      try {
        const endpoint = options?.readOnly
          ? await this.sandboxManager.getSandbox(spaceKey)
          : await this.sandboxManager.ensureSandbox(ownerUserId, spaceKey);
        if (endpoint && (!options?.readOnly || endpoint.status === "running")) {
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (endpoint.internalToken) {
            headers["x-harness-internal-token"] = endpoint.internalToken;
          }
          const rpcRes = await fetch(`${endpoint.serverUrl}/rpc`, {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: `cc_adm_rtns_${Date.now()}`, method: "routine.list", params: {} })
          });
          if (rpcRes.ok) {
            const parsed = (await rpcRes.json()) as { result?: RoutineDefinition[] };
            if (Array.isArray(parsed.result) && parsed.result.length > 0) {
              return parsed.result.map(stripRoutineWebhookSecret);
            }
          }
        }
      } catch {
        // 沙箱未就绪时降级返回中心数据库例行任务台账
      }
    }
    const toIso = (v: unknown): string | undefined => {
      if (!v) return undefined;
      if (v instanceof Date) return v.toISOString();
      return String(v);
    };
    return dbRes.rows.map((r) => ({
      id: r.id,
      name: r.name,
      prompt: r.prompt,
      workspaceId: r.session_id || spaceKey,
      ...(r.schedule_cron
        ? {
            scheduleCron: r.schedule_cron,
            scheduleTimezone: resolveRoutineTimezone(r.schedule_timezone)
          }
        : {}),
      ...(toIso(r.run_at) ? { runAt: toIso(r.run_at) } : {}),
      ...(r.one_shot ? { oneShot: true } : {}),
      webhookEnabled: Boolean(r.webhook_enabled),
      enabled: Boolean(r.enabled),
      ...(toIso(r.last_run_at) ? { lastRunAt: toIso(r.last_run_at) } : {}),
      ...(toIso(r.next_run_at) ? { nextRunAt: toIso(r.next_run_at) } : {}),
      lastStatus: (r.last_status as RoutineDefinition["lastStatus"]) ?? "idle"
    }));
  }

  async getSessionSpaceRuntimeDetail(
    orgId: string,
    sessionId: string,
    actor: { userId: string; email: string; isAdmin: boolean; sourceIp?: string }
  ): Promise<CloudSessionSpaceRuntimeDetail> {
    if (!this.cloudSessionSpaceService) {
      throw new HttpError(500, "SESSION_SPACE_UNAVAILABLE", "会话空间服务未初始化。");
    }
    const space = await this.cloudSessionSpaceService.assertSessionAccess(sessionId, {
      userId: actor.userId,
      orgId,
      allowAdminInOrg: true,
      isAdmin: actor.isAdmin
    });

    const endpoint = await this.cloudSessionSpaceService.getRunningSessionSpaceEndpoint(sessionId);
    if (!endpoint) {
      const [routines, dormantDetail] = await Promise.all([
        this.listCloudRoutinesForUser(orgId, space.ownerUserId, { readOnly: true }).catch(() => []),
        this.cloudSessionSpaceService.getDormantSessionDetail(sessionId).catch(() => undefined)
      ]);

      await this.audit.record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "runtime.session_space.inspect",
        targetType: "session_space",
        targetId: sessionId,
        sourceIp: actor.sourceIp,
        result: "success",
        detail: { spaceStatus: space.spaceStatus, live: false }
      });

      return {
        space,
        health: {
          ok: false,
          status: space.spaceStatus,
          mode: space.sandboxImage === "local-process" ? "local" : "sandbox",
          vncAvailable: false
        },
        sessions: dormantDetail?.session ? [dormantDetail.session] : [],
        routines,
        storageStats: undefined
      };
    }

    const headers: Record<string, string> = {};
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }

    const [health, sessionDetail, routines, storageStats] = await Promise.all([
      fetch(`${endpoint.serverUrl}/health`, { headers })
        .then((r) => r.json() as Promise<{ ok: boolean; mode?: string; vncAvailable?: boolean }>)
        .catch(() => ({ ok: false })),
      this.callEndpointRpc<SessionDetail>(endpoint, "session.get", {
        sessionId,
        afterSeq: 0
      }).catch(() => undefined),
      this.listCloudRoutinesForUser(orgId, space.ownerUserId, { readOnly: true }).catch(() => []),
      this.callEndpointRpc<WorkspaceStorageStats | undefined>(
        endpoint,
        "workspace.storageStats",
        {}
      ).catch(() => undefined)
    ]);

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "runtime.session_space.inspect",
      targetType: "session_space",
      targetId: sessionId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { spaceStatus: space.spaceStatus, live: true }
    });

    return {
      space,
      health: {
        ...health,
        status: health.ok ? "running" : space.spaceStatus
      },
      sessions: sessionDetail?.session ? [sessionDetail.session] : [],
      routines,
      storageStats
    };
  }

  async inspectCloudSessionDetail(
    orgId: string,
    sessionId: string,
    actor: { userId: string; email: string; isAdmin: boolean; sourceIp?: string }
  ): Promise<SessionDetail> {
    if (!this.cloudSessionSpaceService) {
      throw new HttpError(500, "SESSION_SPACE_UNAVAILABLE", "会话空间服务未初始化。");
    }
    await this.cloudSessionSpaceService.assertSessionAccess(sessionId, {
      userId: actor.userId,
      orgId,
      allowAdminInOrg: true,
      isAdmin: actor.isAdmin
    });

    const endpoint = await this.cloudSessionSpaceService.getRunningSessionSpaceEndpoint(sessionId);
    const detail = endpoint
      ? await this.callEndpointRpc<SessionDetail>(endpoint, "session.get", {
          sessionId,
          afterSeq: 0
        })
      : await this.cloudSessionSpaceService.getDormantSessionDetail(sessionId);

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "runtime.session.inspect",
      targetType: "session",
      targetId: sessionId,
      sourceIp: actor.sourceIp,
      result: "success",
      detail: { live: Boolean(endpoint) }
    });

    return detail;
  }

  async abortOrDeleteCloudSession(
    orgId: string,
    sessionId: string,
    action: "abort" | "delete" | "archive",
    actor: { userId: string; email: string; isAdmin: boolean; sourceIp?: string }
  ): Promise<unknown> {
    if (!this.cloudSessionSpaceService) {
      throw new HttpError(500, "SESSION_SPACE_UNAVAILABLE", "会话空间服务未初始化。");
    }
    await this.cloudSessionSpaceService.assertSessionAccess(sessionId, {
      userId: actor.userId,
      orgId,
      allowAdminInOrg: true,
      isAdmin: actor.isAdmin
    });

    let result: unknown;
    if (action === "delete") {
      result = await this.cloudSessionSpaceService.deleteCloudSession(sessionId, {
        userId: actor.userId,
        email: actor.email,
        orgId,
        isAdmin: actor.isAdmin,
        sourceIp: actor.sourceIp
      });
    } else if (action === "abort") {
      result = await this.callSessionSpaceRpc(sessionId, "session.abort", { sessionId });
    } else {
      result = await this.callSessionSpaceRpc(sessionId, "session.update", {
        sessionId,
        isArchived: true
      });
      await this.db.query(
        "UPDATE cc_cloud_sessions SET is_archived = TRUE, updated_at = NOW() WHERE id = $1",
        [sessionId]
      );
    }

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: `runtime.session.${action}`,
      targetType: "session",
      targetId: sessionId,
      sourceIp: actor.sourceIp,
      result: "success"
    });

    return result;
  }

  /**
   * 为云端例行任务计算本次 upsert 应写入的 Webhook 密钥哈希及一次性明文（同时校验任务归属，避免跨用户或跨类型覆盖）。
   * @author ding.shichen
   */
  async prepareCloudRoutineWebhookSecret(
    orgId: string,
    ownerUserId: string,
    routine: RoutineDefinition
  ): Promise<{ webhookSecretHash: string | null; issuedWebhookSecret?: string }> {
    const existingRes = await this.db.query<{
      org_id: string;
      owner_user_id: string;
      workspace_id: string | null;
      bot_id: string | null;
      webhook_secret_hash: string | null;
    }>(
      "SELECT org_id, owner_user_id, workspace_id, bot_id, webhook_secret_hash FROM cc_routines WHERE id = $1 LIMIT 1",
      [routine.id]
    );
    const existing = existingRes.rows[0];
    if (
      existing &&
      (existing.org_id !== orgId ||
        existing.owner_user_id !== ownerUserId ||
        existing.workspace_id !== null ||
        existing.bot_id !== null)
    ) {
      throw new HttpError(403, "ROUTINE_ID_CONFLICT", "无权修改该例行任务。");
    }
    return resolveWebhookSecretTransition({
      webhookEnabled: routine.webhookEnabled,
      suppliedSecret: routine.webhookSecret,
      existingSecretHash: existing?.webhook_secret_hash ?? null
    });
  }

  async syncCloudRoutinesToDb(
    orgId: string,
    routineSpaceId: string,
    ownerUserId: string,
    routines: RoutineDefinition[],
    options?: { secretHashOverrides?: ReadonlyMap<string, string | null> }
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const existingIds = new Set(routines.map((r) => r.id));
      const dbRes = await tx.query<{ id: string; webhook_secret_hash: string | null }>(
        "SELECT id, webhook_secret_hash FROM cc_routines WHERE org_id = $1 AND owner_user_id = $2 AND workspace_id IS NULL AND bot_id IS NULL",
        [orgId, ownerUserId]
      );
      const existingHashById = new Map<string, string | null>();
      for (const row of dbRes.rows) {
        existingHashById.set(row.id, row.webhook_secret_hash);
        if (!existingIds.has(row.id)) {
          await tx.query("DELETE FROM cc_routines WHERE id = $1", [row.id]);
        }
      }

      for (const r of routines) {
        let secretHash: string | null = null;
        if (r.webhookEnabled) {
          if (options?.secretHashOverrides?.has(r.id)) {
            secretHash =
              options.secretHashOverrides.get(r.id) ?? sha256Hex(`whs_${randomTokenHex(24)}`);
          } else if (r.webhookSecret?.trim()) {
            secretHash = sha256Hex(r.webhookSecret.trim());
          } else {
            const existingHash = existingHashById.get(r.id)?.trim();
            secretHash = existingHash || sha256Hex(`whs_${randomTokenHex(24)}`);
          }
        }
        const scheduleTimezone = r.scheduleCron ? resolveRoutineTimezone(r.scheduleTimezone) : null;
        await tx.query(
          `INSERT INTO cc_routines
           (id, org_id, workspace_id, session_id, owner_user_id, name, prompt, schedule_cron, schedule_timezone, run_at, one_shot, webhook_enabled, webhook_secret_hash, enabled, last_run_at, next_run_at, last_status)
           VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10,$11,$12,$13,$14::timestamptz,$15::timestamptz,$16)
           ON CONFLICT (id) DO UPDATE SET
             session_id = EXCLUDED.session_id,
             name = EXCLUDED.name,
             prompt = EXCLUDED.prompt,
             schedule_cron = EXCLUDED.schedule_cron,
             schedule_timezone = EXCLUDED.schedule_timezone,
             run_at = EXCLUDED.run_at,
             one_shot = EXCLUDED.one_shot,
             webhook_enabled = EXCLUDED.webhook_enabled,
             webhook_secret_hash = EXCLUDED.webhook_secret_hash,
             enabled = EXCLUDED.enabled,
             last_run_at = EXCLUDED.last_run_at,
             next_run_at = EXCLUDED.next_run_at,
             last_status = EXCLUDED.last_status,
             updated_at = NOW()
           WHERE cc_routines.org_id = EXCLUDED.org_id
             AND cc_routines.owner_user_id = EXCLUDED.owner_user_id
             AND cc_routines.workspace_id IS NULL
             AND cc_routines.bot_id IS NULL`,
          [
            r.id,
            orgId,
            routineSpaceId,
            ownerUserId,
            r.name,
            r.prompt,
            r.scheduleCron ?? null,
            scheduleTimezone,
            r.runAt ?? null,
            Boolean(r.oneShot),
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
      this.callSandboxRpc<RoutineDefinition[]>(workspaceId, "routine.list", {})
        .then((list) => list.map(stripRoutineWebhookSecret))
        .catch(() => []),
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

  async hasUserCloudRoutines(orgId: string, ownerUserId: string): Promise<boolean> {
    const res = await this.db.query<{ cnt: string | number }>(
      "SELECT COUNT(*)::int AS cnt FROM cc_routines WHERE org_id = $1 AND owner_user_id = $2",
      [orgId, ownerUserId]
    );
    return Number(res.rows[0]?.cnt ?? 0) > 0;
  }

  /**
   * 列出当前用户在对话中与云端 Bot 口头约定的例行任务或单次跟进记录。
   * @author ding.shichen
   */
  async listUserBotRoutines(orgId: string, ownerUserId: string): Promise<RoutineDefinition[]> {
    const res = await this.db.query<{
      id: string;
      session_id: string | null;
      bot_id: string;
      target_session_id: string | null;
      name: string;
      prompt: string;
      schedule_cron: string | null;
      schedule_timezone: string | null;
      run_at: unknown;
      one_shot: boolean;
      webhook_enabled: boolean;
      enabled: boolean;
      last_run_at: unknown;
      next_run_at: unknown;
      last_status: string | null;
    }>(
      `SELECT id, session_id, bot_id, target_session_id, name, prompt,
              schedule_cron, schedule_timezone, run_at, one_shot, webhook_enabled, enabled,
              last_run_at, next_run_at, last_status
       FROM cc_routines
       WHERE org_id = $1 AND owner_user_id = $2 AND bot_id IS NOT NULL
       ORDER BY created_at ASC`,
      [orgId, ownerUserId]
    );
    const fmtIso = (v: unknown): string | undefined => {
      if (!v) return undefined;
      if (v instanceof Date) return v.toISOString();
      return String(v);
    };
    return res.rows.map((r) => ({
      id: r.id,
      name: r.name,
      prompt: r.prompt,
      ...(r.schedule_cron
        ? {
            scheduleCron: r.schedule_cron,
            scheduleTimezone: resolveRoutineTimezone(r.schedule_timezone)
          }
        : {}),
      ...(fmtIso(r.run_at) ? { runAt: fmtIso(r.run_at) } : {}),
      ...(r.one_shot ? { oneShot: true } : {}),
      botId: r.bot_id,
      ...(r.target_session_id ? { targetSessionId: r.target_session_id } : {}),
      webhookEnabled: Boolean(r.webhook_enabled),
      enabled: Boolean(r.enabled),
      workspaceId: r.session_id || `rtn_${orgId}_${ownerUserId}`,
      ...(fmtIso(r.last_run_at) ? { lastRunAt: fmtIso(r.last_run_at) } : {}),
      ...(fmtIso(r.next_run_at) ? { nextRunAt: fmtIso(r.next_run_at) } : {}),
      lastStatus: (r.last_status as RoutineDefinition["lastStatus"]) ?? "idle"
    }));
  }

  async findUserBotRoutineBotId(
    orgId: string,
    ownerUserId: string,
    routineId: string
  ): Promise<string | null> {
    const res = await this.db.query<{ bot_id: string | null }>(
      "SELECT bot_id FROM cc_routines WHERE id = $1 AND org_id = $2 AND owner_user_id = $3 AND bot_id IS NOT NULL LIMIT 1",
      [routineId, orgId, ownerUserId]
    );
    return res.rows[0]?.bot_id ?? null;
  }

  async isUserBotRoutine(orgId: string, ownerUserId: string, routineId: string): Promise<boolean> {
    const res = await this.db.query<{ id: string }>(
      "SELECT id FROM cc_routines WHERE id = $1 AND org_id = $2 AND owner_user_id = $3 AND bot_id IS NOT NULL",
      [routineId, orgId, ownerUserId]
    );
    return Boolean(res.rows[0]);
  }

  /**
   * 更新用户名下 Bot 例行任务，并在首次启用 Webhook 或缺失哈希时铸造密钥并仅返回一次明文。
   * @author ding.shichen
   */
  async upsertUserBotRoutine(
    orgId: string,
    ownerUserId: string,
    routine: RoutineDefinition
  ): Promise<{
    routine: RoutineDefinition;
    webhookSecretHash: string | null;
    issuedWebhookSecret?: string;
  }> {
    const spaceKey = `rtn_${orgId}_${ownerUserId}`;
    const scheduleTimezone = routine.scheduleCron
      ? resolveRoutineTimezone(routine.scheduleTimezone)
      : null;

    const transition = await this.db.transaction(async (tx) => {
      const existingRes = await tx.query<{
        id: string;
        webhook_secret_hash: string | null;
      }>(
        "SELECT id, webhook_secret_hash FROM cc_routines WHERE id = $1 AND org_id = $2 AND owner_user_id = $3 AND bot_id IS NOT NULL LIMIT 1",
        [routine.id, orgId, ownerUserId]
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new HttpError(404, "ROUTINE_NOT_FOUND", "未找到对应的 Bot 例行任务。");
      }

      const nextSecret = resolveWebhookSecretTransition({
        webhookEnabled: routine.webhookEnabled,
        suppliedSecret: routine.webhookSecret,
        existingSecretHash: existing.webhook_secret_hash
      });

      await tx.query(
        `UPDATE cc_routines
         SET name = $1,
             prompt = $2,
             schedule_cron = $3,
             schedule_timezone = $4,
             run_at = $5::timestamptz,
             one_shot = $6,
             enabled = $7,
             webhook_enabled = $8,
             webhook_secret_hash = $9,
             updated_at = NOW()
         WHERE id = $10 AND org_id = $11 AND owner_user_id = $12 AND bot_id IS NOT NULL`,
        [
          routine.name,
          routine.prompt,
          routine.scheduleCron ?? null,
          scheduleTimezone,
          routine.runAt ?? null,
          Boolean(routine.oneShot),
          routine.enabled,
          routine.webhookEnabled,
          nextSecret.webhookSecretHash,
          routine.id,
          orgId,
          ownerUserId
        ]
      );
      return nextSecret;
    });

    const list = await this.listUserBotRoutines(orgId, ownerUserId);
    const saved =
      list.find((r) => r.id === routine.id) ??
      stripRoutineWebhookSecret({ ...routine, workspaceId: spaceKey });
    return {
      routine: saved,
      webhookSecretHash: transition.webhookSecretHash,
      issuedWebhookSecret: transition.issuedWebhookSecret
    };
  }

  async deleteUserBotRoutine(
    orgId: string,
    ownerUserId: string,
    routineId: string
  ): Promise<boolean> {
    const res = await this.db.query<{ id: string }>(
      "DELETE FROM cc_routines WHERE id = $1 AND org_id = $2 AND owner_user_id = $3 AND bot_id IS NOT NULL RETURNING id",
      [routineId, orgId, ownerUserId]
    );
    return Boolean(res.rows[0]);
  }

  async syncWorkspaceRoutinesToDb(
    orgId: string,
    workspaceId: string,
    ownerUserId: string,
    routines: RoutineDefinition[],
    options?: { secretHashOverrides?: ReadonlyMap<string, string | null> }
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const existingIds = new Set(routines.map((r) => r.id));
      const dbRes = await tx.query<{ id: string; webhook_secret_hash: string | null }>(
        "SELECT id, webhook_secret_hash FROM cc_routines WHERE workspace_id = $1",
        [workspaceId]
      );
      const existingHashById = new Map<string, string | null>();
      for (const row of dbRes.rows) {
        existingHashById.set(row.id, row.webhook_secret_hash);
        if (!existingIds.has(row.id)) {
          await tx.query("DELETE FROM cc_routines WHERE id = $1", [row.id]);
        }
      }

      for (const r of routines) {
        let secretHash: string | null = null;
        if (r.webhookEnabled) {
          if (options?.secretHashOverrides?.has(r.id)) {
            secretHash =
              options.secretHashOverrides.get(r.id) ?? sha256Hex(`whs_${randomTokenHex(24)}`);
          } else if (r.webhookSecret?.trim()) {
            secretHash = sha256Hex(r.webhookSecret.trim());
          } else {
            const existingHash = existingHashById.get(r.id)?.trim();
            secretHash = existingHash || sha256Hex(`whs_${randomTokenHex(24)}`);
          }
        }
        const scheduleTimezone = r.scheduleCron ? resolveRoutineTimezone(r.scheduleTimezone) : null;
        await tx.query(
          `INSERT INTO cc_routines
           (id, org_id, workspace_id, owner_user_id, name, prompt, schedule_cron, schedule_timezone, run_at, one_shot, webhook_enabled, webhook_secret_hash, enabled, last_run_at, next_run_at, last_status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10,$11,$12,$13,$14::timestamptz,$15::timestamptz,$16)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             prompt = EXCLUDED.prompt,
             schedule_cron = EXCLUDED.schedule_cron,
             schedule_timezone = EXCLUDED.schedule_timezone,
             run_at = EXCLUDED.run_at,
             one_shot = EXCLUDED.one_shot,
             webhook_enabled = EXCLUDED.webhook_enabled,
             webhook_secret_hash = EXCLUDED.webhook_secret_hash,
             enabled = EXCLUDED.enabled,
             last_run_at = EXCLUDED.last_run_at,
             next_run_at = EXCLUDED.next_run_at,
             last_status = EXCLUDED.last_status,
             updated_at = NOW()
           WHERE cc_routines.org_id = EXCLUDED.org_id
             AND cc_routines.workspace_id = EXCLUDED.workspace_id`,
          [
            r.id,
            orgId,
            workspaceId,
            ownerUserId,
            r.name,
            r.prompt,
            r.scheduleCron ?? null,
            scheduleTimezone,
            r.runAt ?? null,
            Boolean(r.oneShot),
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

  async rotateCloudRoutineWebhookSecret(
    orgId: string,
    routineId: string,
    actor: { userId: string; email: string; isAdmin: boolean; sourceIp?: string }
  ): Promise<{ webhookSecret: string }> {
    const res = await this.db.query<{
      id: string;
      org_id: string;
      workspace_id: string | null;
      session_id: string | null;
      bot_id: string | null;
      webhook_enabled: boolean;
      owner_user_id: string;
    }>(
      "SELECT id, org_id, workspace_id, session_id, bot_id, webhook_enabled, owner_user_id FROM cc_routines WHERE id = $1 AND org_id = $2",
      [routineId, orgId]
    );
    const row = res.rows[0];
    if (!row) {
      await this.audit.record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "routine.rotate_secret",
        targetType: "routine",
        targetId: routineId,
        sourceIp: actor.sourceIp,
        result: "failed",
        detail: { reason: "routine_not_found" }
      });
      throw new HttpError(404, "ROUTINE_NOT_FOUND", `Routine not found: ${routineId}`);
    }
    if (row.workspace_id) {
      return this.rotateRoutineWebhookSecret(orgId, row.workspace_id, routineId, actor);
    }
    if (row.bot_id) {
      if (!row.webhook_enabled) {
        await this.audit.record({
          orgId,
          actorUserId: actor.userId,
          actorEmail: actor.email,
          action: "routine.rotate_secret",
          targetType: "routine",
          targetId: routineId,
          sourceIp: actor.sourceIp,
          result: "denied",
          detail: { reason: "webhook_disabled", botId: row.bot_id }
        });
        throw new HttpError(
          409,
          "WEBHOOK_DISABLED",
          "Cannot rotate webhook secret because webhook trigger is disabled for this routine."
        );
      }
      const newSecret = `whs_${randomTokenHex(24)}`;
      const hash = sha256Hex(newSecret);
      await this.db.query(
        "UPDATE cc_routines SET webhook_secret_hash = $1, updated_at = NOW() WHERE id = $2 AND org_id = $3 AND webhook_enabled = TRUE",
        [hash, routineId, orgId]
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
        detail: { botId: row.bot_id }
      });
      return { webhookSecret: newSecret };
    }
    if (!this.sandboxManager) {
      throw new HttpError(500, "SANDBOX_MANAGER_UNAVAILABLE", "沙箱管理器未初始化。");
    }
    const spaceKey = row.session_id || `rtn_${orgId}_${row.owner_user_id}`;
    const endpoint = await this.sandboxManager.ensureSandbox(row.owner_user_id, spaceKey);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    const callSpaceRpc = async <T>(method: string, params: unknown): Promise<T> => {
      const rpcRes = await fetch(`${endpoint.serverUrl}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: `rtn_rot_${Date.now()}`, method, params })
      });
      if (!rpcRes.ok) {
        throw new HttpError(502, "SANDBOX_RPC_FAILED", `Sandbox RPC HTTP ${rpcRes.status}`);
      }
      const rpcJson = (await rpcRes.json()) as JsonRpcResponse;
      if (rpcJson.error) {
        throw new HttpError(502, "SANDBOX_RPC_ERROR", rpcJson.error.message);
      }
      return rpcJson.result as T;
    };

    const routines = await callSpaceRpc<RoutineDefinition[]>("routine.list", {});
    const target = routines.find((r) => r.id === routineId);
    if (!target) {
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
        detail: { reason: "webhook_disabled" }
      });
      throw new HttpError(
        409,
        "WEBHOOK_DISABLED",
        "Cannot rotate webhook secret because webhook trigger is disabled for this routine."
      );
    }

    const newSecret = `whs_${randomTokenHex(24)}`;
    const hash = sha256Hex(newSecret);
    if (target.webhookSecret !== undefined) {
      // 清除历史沙箱 SQLite 中遗留的明文密钥，不再向沙箱写入新明文
      await callSpaceRpc("routine.upsert", stripRoutineWebhookSecret({ ...target, webhookEnabled: true }));
    }
    await this.db.query(
      "UPDATE cc_routines SET webhook_secret_hash = $1, updated_at = NOW() WHERE id = $2 AND org_id = $3 AND webhook_enabled = TRUE",
      [hash, routineId, orgId]
    );
    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "routine.rotate_secret",
      targetType: "routine",
      targetId: routineId,
      sourceIp: actor.sourceIp,
      result: "success"
    });
    return { webhookSecret: newSecret };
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

    if (target.webhookSecret !== undefined) {
      await this.callSandboxRpc(
        workspaceId,
        "routine.upsert",
        stripRoutineWebhookSecret({ ...target, webhookEnabled: true })
      );
    }

    await this.db.query(
      "UPDATE cc_routines SET webhook_secret_hash = $1, updated_at = NOW() WHERE id = $2 AND org_id = $3 AND webhook_enabled = TRUE",
      [hash, routineId, orgId]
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
