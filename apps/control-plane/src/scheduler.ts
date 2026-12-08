import { Cron } from "croner";
import {
  INVALID_CRON_TIMEZONE_MESSAGE,
  resolveRoutineTimezone,
  validateCronExpression,
  validateCronTimezone,
  type JsonRpcResponse,
  type RoutineDefinition
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "./db/client.js";
import { sha256Hex } from "./db/crypto.js";
import type { ControlPlaneLifecycleController } from "./lifecycle-controller.js";
import type { ISandboxLifecycleManager, SandboxEndpointInfo } from "./sandbox-manager.js";
import { DistributedLeaseController } from "./services/lease-service.js";

export interface StoredRoutineRecord {
  id: string;
  orgId: string;
  workspaceId: string | null;
  sessionId?: string | null;
  botId?: string | null;
  targetSessionId?: string | null;
  name?: string;
  prompt?: string;
  runAt?: string | null;
  oneShot?: boolean;
  ownerUserId: string;
  enabled: boolean;
  webhookEnabled: boolean;
  webhookSecretHash: string | null;
}

export interface RoutineSchedulerDeps {
  db?: ControlPlaneDatabase;
  instanceId?: string;
  lifecycle?: ControlPlaneLifecycleController;
  leaseTtlMs?: number;
  leaseHeartbeatMs?: number;
  ensureSandbox?: (workspaceId: string, userId?: string) => Promise<SandboxEndpointInfo>;
  buildRuntimeContextHeader?: (
    orgId: string,
    userId: string,
    workspaceId: string
  ) => Promise<string>;
  onRoutineTriggered?: (input: {
    orgId: string;
    ownerUserId: string;
    sessionId: string;
    spaceId: string;
    sandboxId: string;
    internalToken?: string;
    title?: string;
  }) => Promise<void>;
  onBotRoutineDue?: (input: {
    routineId: string;
    orgId: string;
    ownerUserId: string;
    botId: string;
    targetSessionId: string;
    name: string;
    prompt: string;
    oneShot?: boolean;
  }) => Promise<{ sessionId: string; runId: string }>;
}

export class RoutineScheduler {
  private readonly jobs = new Map<string, Cron>();
  private readonly oneShotTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly routinesById = new Map<string, RoutineDefinition>();
  private readonly metaById = new Map<string, { orgId: string; ownerUserId: string; webhookSecretHash: string | null }>();
  private readonly registrationErrors = new Map<string, string>();
  private readonly deps: RoutineSchedulerDeps;
  private readonly lease: DistributedLeaseController | null;
  private draining = false;
  private readonly inFlightTriggers = new Set<Promise<unknown>>();

  constructor(
    private readonly sandboxManager: ISandboxLifecycleManager,
    deps: RoutineSchedulerDeps = {}
  ) {
    this.deps = deps;
    this.lease =
      deps.db && deps.instanceId
        ? new DistributedLeaseController(deps.db, {
            leaseKey: "routine_scheduler",
            instanceId: deps.instanceId,
            ttlMs: deps.leaseTtlMs ?? 30_000,
            heartbeatMs: deps.leaseHeartbeatMs ?? 5_000,
            onLeadershipChange: (isLeader) => {
              deps.lifecycle?.setSchedulerLeader(isLeader);
            }
          })
        : null;
  }

  isLeader(): boolean {
    if (this.draining) return false;
    return this.lease ? this.lease.isLeader() : true;
  }

  async bootstrapFromDb(): Promise<void> {
    if (this.lease) {
      await this.lease.start();
    } else {
      this.deps.lifecycle?.setSchedulerLeader(true);
    }
    if (!this.deps.db) return;
    const res = await this.deps.db.query<{
      id: string;
      org_id: string;
      workspace_id: string | null;
      session_id: string | null;
      bot_id: string | null;
      target_session_id: string | null;
      run_at: unknown;
      one_shot: boolean | null;
      owner_user_id: string;
      name: string;
      prompt: string;
      schedule_cron: string | null;
      schedule_timezone?: string | null;
      webhook_enabled: boolean;
      webhook_secret_hash: string | null;
      enabled: boolean;
      last_status: "idle" | "running" | "success" | "error";
    }>(
      `SELECT r.*
       FROM cc_routines r
       LEFT JOIN cc_bots b ON b.id = r.bot_id
       WHERE r.enabled = TRUE
         AND (r.bot_id IS NULL OR b.status = 'active')`
    );

    for (const row of res.rows) {
      const runAtIso =
        row.run_at instanceof Date
          ? row.run_at.toISOString()
          : typeof row.run_at === "string" && row.run_at
            ? row.run_at
            : undefined;
      this.metaById.set(row.id, {
        orgId: row.org_id,
        ownerUserId: row.owner_user_id,
        webhookSecretHash: row.webhook_secret_hash
      });
      this.registerRoutine(
        row.owner_user_id,
        {
          id: row.id,
          name: row.name,
          prompt: row.prompt,
          scheduleCron: row.schedule_cron ?? undefined,
          ...(row.schedule_cron
            ? { scheduleTimezone: resolveRoutineTimezone(row.schedule_timezone) }
            : {}),
          ...(runAtIso ? { runAt: runAtIso } : {}),
          ...(row.one_shot ? { oneShot: true } : {}),
          ...(row.bot_id ? { botId: row.bot_id } : {}),
          ...(row.target_session_id ? { targetSessionId: row.target_session_id } : {}),
          webhookEnabled: row.webhook_enabled,
          enabled: row.enabled,
          workspaceId: row.workspace_id || row.session_id || `rtn_${row.org_id}_${row.owner_user_id}`,
          lastStatus: row.last_status
        },
        row.org_id
      );
    }
  }

  async syncWorkspaceRoutines(
    orgOrUserId: string,
    workspaceId: string,
    ownerUserId?: string
  ): Promise<void> {
    const resolvedUserId = ownerUserId ?? orgOrUserId;
    const resolvedOrgId = ownerUserId ? orgOrUserId : "";
    const endpoint = this.deps.ensureSandbox
      ? await this.deps.ensureSandbox(workspaceId, resolvedUserId)
      : await this.sandboxManager.ensureSandbox(resolvedUserId, workspaceId);

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }

    const res = await fetch(`${endpoint.serverUrl}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `sync_${Date.now()}`,
        method: "routine.list",
        params: {}
      })
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch workspace routines (HTTP ${res.status})`);
    }
    const json = (await res.json()) as JsonRpcResponse;
    if (json.error) {
      throw new Error(json.error.message);
    }
    const list = (json.result as RoutineDefinition[] | undefined) ?? [];

    for (const [id, routine] of this.routinesById.entries()) {
      if (routine.workspaceId === workspaceId) {
        this.jobs.get(id)?.stop();
        this.jobs.delete(id);
        this.routinesById.delete(id);
        this.registrationErrors.delete(id);
      }
    }

    let dbHashes = new Map<string, string | null>();
    if (this.deps.db && list.length > 0) {
      const dbHashRes = await this.deps.db.query<{
        id: string;
        webhook_secret_hash: string | null;
      }>("SELECT id, webhook_secret_hash FROM cc_routines WHERE id = ANY($1::text[])", [
        list.map((r) => r.id)
      ]);
      dbHashes = new Map(dbHashRes.rows.map((row) => [row.id, row.webhook_secret_hash]));
    }

    for (const r of list) {
      const { webhookSecret: suppliedSecret, ...rest } = r;
      const normalized: RoutineDefinition = { ...rest, workspaceId };
      const existingMeta = this.metaById.get(r.id);
      const dbHash = dbHashes.has(r.id) ? (dbHashes.get(r.id) ?? null) : undefined;
      const resolvedSecretHash = normalized.webhookEnabled
        ? (dbHash !== undefined
            ? dbHash
            : suppliedSecret?.trim()
              ? sha256Hex(suppliedSecret.trim())
              : (existingMeta?.webhookSecretHash ?? null))
        : null;
      if (resolvedOrgId) {
        this.metaById.set(r.id, {
          orgId: resolvedOrgId,
          ownerUserId: resolvedUserId,
          webhookSecretHash: resolvedSecretHash
        });
      }
      this.registerRoutine(resolvedUserId, normalized, resolvedOrgId || undefined, resolvedSecretHash);
    }
  }

  async findRoutineRecord(routineId: string): Promise<StoredRoutineRecord | null> {
    if (this.deps.db) {
      const res = await this.deps.db.query<{
        id: string;
        org_id: string;
        workspace_id: string | null;
        session_id: string | null;
        bot_id: string | null;
        target_session_id: string | null;
        name: string;
        prompt: string;
        run_at: unknown;
        one_shot: boolean | null;
        owner_user_id: string;
        enabled: boolean;
        webhook_enabled: boolean;
        webhook_secret_hash: string | null;
      }>(
        "SELECT id, org_id, workspace_id, session_id, bot_id, target_session_id, name, prompt, run_at, one_shot, owner_user_id, enabled, webhook_enabled, webhook_secret_hash FROM cc_routines WHERE id = $1",
        [routineId]
      );
      const row = res.rows[0];
      if (row) {
        this.metaById.set(row.id, {
          orgId: row.org_id,
          ownerUserId: row.owner_user_id,
          webhookSecretHash: row.webhook_secret_hash
        });
        return {
          id: row.id,
          orgId: row.org_id,
          workspaceId: row.workspace_id,
          sessionId: row.session_id,
          botId: row.bot_id,
          targetSessionId: row.target_session_id,
          name: row.name,
          prompt: row.prompt,
          runAt:
            row.run_at instanceof Date
              ? row.run_at.toISOString()
              : typeof row.run_at === "string"
                ? row.run_at
                : null,
          oneShot: Boolean(row.one_shot),
          ownerUserId: row.owner_user_id,
          enabled: Boolean(row.enabled),
          webhookEnabled: Boolean(row.webhook_enabled),
          webhookSecretHash: row.webhook_secret_hash
        };
      }
    }

    const mem = this.routinesById.get(routineId);
    if (!mem) return null;
    const meta = this.metaById.get(routineId);
    return {
      id: mem.id,
      orgId: meta?.orgId ?? "",
      workspaceId: mem.workspaceId,
      botId: mem.botId ?? null,
      targetSessionId: mem.targetSessionId ?? null,
      name: mem.name,
      prompt: mem.prompt,
      runAt: mem.runAt ?? null,
      oneShot: Boolean(mem.oneShot),
      ownerUserId: meta?.ownerUserId ?? "default",
      enabled: mem.enabled,
      webhookEnabled: mem.webhookEnabled,
      webhookSecretHash: mem.webhookEnabled ? (meta?.webhookSecretHash ?? null) : null
    };
  }

  /**
   * 注册单条 Routine 的 Cron 或单次定时调度；非法 Cron 记录错误并跳过，不影响其余任务注册或进程存活。
   * @author ding.shichen
   */
  registerRoutine(
    userId: string,
    routine: RoutineDefinition,
    orgIdOverride?: string,
    webhookSecretHashOverride?: string | null
  ): boolean {
    this.jobs.get(routine.id)?.stop();
    this.jobs.delete(routine.id);
    const oldTimer = this.oneShotTimers.get(routine.id);
    if (oldTimer) {
      clearTimeout(oldTimer);
      this.oneShotTimers.delete(routine.id);
    }
    this.registrationErrors.delete(routine.id);
    const { webhookSecret: suppliedSecret, ...sanitizedRoutine } = routine;
    this.routinesById.set(routine.id, sanitizedRoutine);
    const prev = this.metaById.get(routine.id);
    const nextSecretHash = !sanitizedRoutine.webhookEnabled
      ? null
      : webhookSecretHashOverride !== undefined
        ? webhookSecretHashOverride
        : suppliedSecret?.trim()
          ? sha256Hex(suppliedSecret.trim())
          : (prev?.webhookSecretHash ?? null);
    if (orgIdOverride || prev || webhookSecretHashOverride !== undefined || !sanitizedRoutine.webhookEnabled) {
      this.metaById.set(routine.id, {
        orgId: orgIdOverride ?? prev?.orgId ?? "",
        ownerUserId: orgIdOverride ? userId : (prev?.ownerUserId ?? userId),
        webhookSecretHash: nextSecretHash
      });
    }

    if (!routine.enabled) {
      return true;
    }

    if (routine.scheduleCron != null) {
      const timezone = resolveRoutineTimezone(routine.scheduleTimezone);
      const tzValidation = validateCronTimezone(timezone);
      if (!tzValidation.valid) {
        this.recordRegistrationError(
          routine,
          tzValidation.error ?? INVALID_CRON_TIMEZONE_MESSAGE
        );
        return false;
      }

      const validation = validateCronExpression(routine.scheduleCron, timezone);
      if (!validation.valid) {
        this.recordRegistrationError(routine, validation.error ?? "Invalid cron expression.");
        return false;
      }

      try {
        const job = new Cron(
          routine.scheduleCron.trim(),
          {
            timezone,
            catch: (err) => {
              console.error(
                `[RoutineScheduler] Cron execution failed for routine "${routine.id}":`,
                err
              );
            }
          },
          () => {
            if (!this.isLeader()) {
              return;
            }
            void this.triggerRoutine(routine.id, "cron", userId).catch((err) => {
              console.error(
                `[RoutineScheduler] Failed to trigger routine "${routine.id}":`,
                err
              );
            });
          }
        );
        this.jobs.set(routine.id, job);
        return true;
      } catch (err) {
        this.recordRegistrationError(
          routine,
          err instanceof Error ? err.message : String(err)
        );
        return false;
      }
    }

    if (routine.runAt) {
      const targetMs = Date.parse(routine.runAt);
      if (Number.isFinite(targetMs)) {
        const delayMs = Math.max(10, Math.min(2_147_483_647, targetMs - Date.now()));
        const timer = setTimeout(() => {
          this.oneShotTimers.delete(routine.id);
          if (!this.isLeader()) {
            return;
          }
          void this.triggerRoutine(routine.id, "cron", userId).catch((err) => {
            console.error(
              `[RoutineScheduler] Failed to trigger one-shot routine "${routine.id}":`,
              err
            );
          });
        }, delayMs);
        timer.unref?.();
        this.oneShotTimers.set(routine.id, timer);
      }
    }

    return true;
  }

  removeRoutine(routineId: string): void {
    this.jobs.get(routineId)?.stop();
    this.jobs.delete(routineId);
    const timer = this.oneShotTimers.get(routineId);
    if (timer) {
      clearTimeout(timer);
      this.oneShotTimers.delete(routineId);
    }
    this.routinesById.delete(routineId);
    this.metaById.delete(routineId);
    this.registrationErrors.delete(routineId);
  }

  hasScheduledJob(routineId: string): boolean {
    return this.jobs.has(routineId) || this.oneShotTimers.has(routineId);
  }

  getRoutine(routineId: string): RoutineDefinition | undefined {
    return this.routinesById.get(routineId);
  }

  getRegistrationError(routineId: string): string | undefined {
    return this.registrationErrors.get(routineId);
  }

  /**
   * 返回已注册 Cron 任务实际绑定的时区标识。
   * @author ding.shichen
   */
  getScheduledTimezone(routineId: string): string | undefined {
    return this.jobs.get(routineId)?.options.timezone;
  }

  /**
   * 按任务绑定的时区计算给定基准时间之后的下一次触发时刻。
   * @author ding.shichen
   */
  getNextRunAt(routineId: string, from?: Date): Date | null {
    return this.jobs.get(routineId)?.nextRun(from) ?? null;
  }

  private recordRegistrationError(routine: RoutineDefinition, reason: string): void {
    this.registrationErrors.set(routine.id, reason);
    this.routinesById.set(routine.id, {
      ...routine,
      lastStatus: "error"
    });
    console.error(
      `[RoutineScheduler] Skipping routine "${routine.id}" (${routine.name}) with invalid scheduleCron "${routine.scheduleCron ?? ""}": ${reason}`
    );
  }

  async triggerRoutine(
    routineId: string,
    trigger: "cron" | "webhook" | "manual",
    userIdOverride?: string
  ): Promise<{ sessionId: string; runId: string }> {
    const releaseTracker = this.deps.lifecycle?.trackRoutineTrigger();
    const runPromise = this.executeTriggerRoutine(routineId, trigger, userIdOverride);
    this.inFlightTriggers.add(runPromise);
    try {
      return await runPromise;
    } finally {
      this.inFlightTriggers.delete(runPromise);
      releaseTracker?.();
    }
  }

  private async executeTriggerRoutine(
    routineId: string,
    trigger: "cron" | "webhook" | "manual",
    userIdOverride?: string
  ): Promise<{ sessionId: string; runId: string }> {
    const known = this.routinesById.get(routineId);
    const dbRec = await this.findRoutineRecord(routineId);
    const isEnabled = dbRec ? dbRec.enabled : known?.enabled;
    const isWebhookEnabled = dbRec ? dbRec.webhookEnabled : known?.webhookEnabled;
    if (trigger === "cron" && isEnabled === false) {
      throw new Error(`Routine is paused or disabled: ${routineId}`);
    }
    if (trigger === "webhook") {
      if (isEnabled === false) {
        throw new Error(`Routine is paused or disabled: ${routineId}`);
      }
      if (isWebhookEnabled === false) {
        throw new Error(`Webhook trigger is disabled for routine: ${routineId}`);
      }
    }
    const ownerUserId = userIdOverride ?? dbRec?.ownerUserId ?? "default";
    const orgId = dbRec?.orgId ?? this.metaById.get(routineId)?.orgId ?? "";

    const targetBotId = dbRec?.botId ?? known?.botId;
    const targetSessionId = dbRec?.targetSessionId ?? known?.targetSessionId;
    if (orgId && targetBotId && targetSessionId && this.deps.onBotRoutineDue) {
      try {
        const result = await this.deps.onBotRoutineDue({
          routineId,
          orgId,
          ownerUserId,
          botId: targetBotId,
          targetSessionId,
          name: dbRec?.name ?? known?.name ?? "例行跟进",
          prompt: dbRec?.prompt ?? known?.prompt ?? "请执行例行检查。",
          oneShot: Boolean(dbRec?.oneShot ?? known?.oneShot)
        });
        if (dbRec?.oneShot || known?.oneShot) {
          const current = this.routinesById.get(routineId);
          if (current) {
            this.routinesById.set(routineId, { ...current, enabled: false, lastStatus: "success" });
          }
          const oldTimer = this.oneShotTimers.get(routineId);
          if (oldTimer) {
            clearTimeout(oldTimer);
            this.oneShotTimers.delete(routineId);
          }
        }
        return result;
      } catch (err) {
        const current = this.routinesById.get(routineId);
        if (current) {
          this.routinesById.set(routineId, { ...current, lastStatus: "error" });
        }
        throw err;
      }
    }

    const spaceKey =
      dbRec?.workspaceId ||
      dbRec?.sessionId ||
      known?.workspaceId ||
      (orgId ? `rtn_${orgId}_${ownerUserId}` : "default");

    const endpoint =
      dbRec?.workspaceId && this.deps.ensureSandbox
        ? await this.deps.ensureSandbox(dbRec.workspaceId, ownerUserId)
        : await this.sandboxManager.ensureSandbox(ownerUserId, spaceKey);

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    if (orgId && this.deps.buildRuntimeContextHeader) {
      headers["x-harness-runtime-context"] = await this.deps.buildRuntimeContextHeader(
        orgId,
        ownerUserId,
        spaceKey
      );
    }

    const res = await fetch(`${endpoint.serverUrl}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `trig_${Date.now()}`,
        method: "routine.trigger",
        params: { id: routineId, trigger }
      })
    });
    const json = (await res.json()) as JsonRpcResponse;
    if (json.error) {
      throw new Error(json.error.message);
    }

    const result = json.result as { sessionId: string; runId: string };
    if (orgId && result?.sessionId && this.deps.onRoutineTriggered) {
      await this.deps
        .onRoutineTriggered({
          orgId,
          ownerUserId,
          sessionId: result.sessionId,
          spaceId: spaceKey,
          sandboxId: endpoint.sandboxId,
          internalToken: endpoint.internalToken,
          title: known?.name ? `例行任务：${known.name}` : undefined
        })
        .catch(() => {});
    }

    if (this.deps.db) {
      await this.deps.db
        .query(
          "UPDATE cc_routines SET last_run_at = NOW(), last_status = 'running', updated_at = NOW() WHERE id = $1",
          [routineId]
        )
        .catch(() => {});
    }

    return result;
  }

  /**
   * 主动尝试抢占调度租约（用于旧槽位排空后新槽位加速接管）。
   * @author ding.shichen
   */
  async tryAcquireLeadership(): Promise<boolean> {
    if (this.draining) return false;
    if (!this.lease) return true;
    return this.lease.tryAcquireOrRenew();
  }

  /**
   * 进入优雅排空：立即停止后续新定时触发、释放分布式租约让新槽位接管，并等待在途触发调用收尾。
   * @author ding.shichen
   */
  async beginDrain(): Promise<void> {
    this.draining = true;
    this.stopAll();
    if (this.lease) {
      await this.lease.release();
    } else {
      this.deps.lifecycle?.setSchedulerLeader(false);
    }
    if (this.inFlightTriggers.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightTriggers));
    }
  }

  stopAll(): void {
    for (const job of this.jobs.values()) {
      job.stop();
    }
    this.jobs.clear();
    for (const timer of this.oneShotTimers.values()) {
      clearTimeout(timer);
    }
    this.oneShotTimers.clear();
  }
}
