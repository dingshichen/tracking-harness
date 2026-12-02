import { Cron } from "croner";
import {
  validateCronExpression,
  type JsonRpcResponse,
  type RoutineDefinition
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "./db/client.js";
import { sha256Hex } from "./db/crypto.js";
import type { ISandboxLifecycleManager, SandboxEndpointInfo } from "./sandbox-manager.js";

export interface StoredRoutineRecord {
  id: string;
  orgId: string;
  workspaceId: string | null;
  sessionId?: string | null;
  ownerUserId: string;
  enabled: boolean;
  webhookEnabled: boolean;
  webhookSecretHash: string | null;
}

export interface RoutineSchedulerDeps {
  db?: ControlPlaneDatabase;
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
}

export class RoutineScheduler {
  private readonly jobs = new Map<string, Cron>();
  private readonly routinesById = new Map<string, RoutineDefinition>();
  private readonly metaById = new Map<string, { orgId: string; ownerUserId: string; webhookSecretHash: string | null }>();
  private readonly registrationErrors = new Map<string, string>();
  private readonly deps: RoutineSchedulerDeps;

  constructor(
    private readonly sandboxManager: ISandboxLifecycleManager,
    deps: RoutineSchedulerDeps = {}
  ) {
    this.deps = deps;
  }

  async bootstrapFromDb(): Promise<void> {
    if (!this.deps.db) return;
    const res = await this.deps.db.query<{
      id: string;
      org_id: string;
      workspace_id: string | null;
      session_id: string | null;
      owner_user_id: string;
      name: string;
      prompt: string;
      schedule_cron: string | null;
      webhook_enabled: boolean;
      webhook_secret_hash: string | null;
      enabled: boolean;
      last_status: "idle" | "running" | "success" | "error";
    }>("SELECT * FROM cc_routines WHERE enabled = TRUE");

    for (const row of res.rows) {
      this.metaById.set(row.id, {
        orgId: row.org_id,
        ownerUserId: row.owner_user_id,
        webhookSecretHash: row.webhook_secret_hash
      });
      this.registerRoutine(row.owner_user_id, {
        id: row.id,
        name: row.name,
        prompt: row.prompt,
        scheduleCron: row.schedule_cron ?? undefined,
        webhookEnabled: row.webhook_enabled,
        enabled: row.enabled,
        workspaceId: row.workspace_id || row.session_id || `rtn_${row.org_id}_${row.owner_user_id}`,
        lastStatus: row.last_status
      });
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

    for (const r of list) {
      const normalized = { ...r, workspaceId };
      if (resolvedOrgId) {
        const existingMeta = this.metaById.get(r.id);
        this.metaById.set(r.id, {
          orgId: resolvedOrgId,
          ownerUserId: resolvedUserId,
          webhookSecretHash: r.webhookSecret
            ? sha256Hex(r.webhookSecret)
            : (existingMeta?.webhookSecretHash ?? null)
        });
      }
      this.registerRoutine(resolvedUserId, normalized);
    }
  }

  async findRoutineRecord(routineId: string): Promise<StoredRoutineRecord | null> {
    if (this.deps.db) {
      const res = await this.deps.db.query<{
        id: string;
        org_id: string;
        workspace_id: string | null;
        session_id: string | null;
        owner_user_id: string;
        enabled: boolean;
        webhook_enabled: boolean;
        webhook_secret_hash: string | null;
      }>(
        "SELECT id, org_id, workspace_id, session_id, owner_user_id, enabled, webhook_enabled, webhook_secret_hash FROM cc_routines WHERE id = $1",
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
      ownerUserId: meta?.ownerUserId ?? "default",
      enabled: mem.enabled,
      webhookEnabled: mem.webhookEnabled,
      webhookSecretHash: mem.webhookSecret
        ? sha256Hex(mem.webhookSecret)
        : (meta?.webhookSecretHash ?? null)
    };
  }

  /**
   * 注册单条 Routine 的 Cron 调度；非法 Cron 记录错误并跳过，不影响其余任务注册或进程存活。
   * @author ding.shichen
   */
  registerRoutine(userId: string, routine: RoutineDefinition): boolean {
    this.jobs.get(routine.id)?.stop();
    this.jobs.delete(routine.id);
    this.registrationErrors.delete(routine.id);
    this.routinesById.set(routine.id, routine);

    if (!routine.enabled || routine.scheduleCron == null) {
      return true;
    }

    const validation = validateCronExpression(routine.scheduleCron);
    if (!validation.valid) {
      this.recordRegistrationError(routine, validation.error ?? "Invalid cron expression.");
      return false;
    }

    try {
      const job = new Cron(
        routine.scheduleCron.trim(),
        {
          catch: (err) => {
            console.error(
              `[RoutineScheduler] Cron execution failed for routine "${routine.id}":`,
              err
            );
          }
        },
        () => {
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

  hasScheduledJob(routineId: string): boolean {
    return this.jobs.has(routineId);
  }

  getRoutine(routineId: string): RoutineDefinition | undefined {
    return this.routinesById.get(routineId);
  }

  getRegistrationError(routineId: string): string | undefined {
    return this.registrationErrors.get(routineId);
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

  stopAll(): void {
    for (const job of this.jobs.values()) {
      job.stop();
    }
    this.jobs.clear();
  }
}
