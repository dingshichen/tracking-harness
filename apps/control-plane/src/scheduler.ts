import { Cron } from "croner";
import {
  validateCronExpression,
  type JsonRpcResponse,
  type RoutineDefinition
} from "@tracking-harness/protocol";
import type { ISandboxLifecycleManager } from "./sandbox-manager.js";

export class RoutineScheduler {
  private readonly jobs = new Map<string, Cron>();
  private readonly routinesById = new Map<string, RoutineDefinition>();
  private readonly registrationErrors = new Map<string, string>();

  constructor(private readonly sandboxManager: ISandboxLifecycleManager) {}

  async syncWorkspaceRoutines(userId: string, workspaceId: string): Promise<void> {
    const endpoint = await this.sandboxManager.ensureSandbox(userId, workspaceId);
    const res = await fetch(`${endpoint.serverUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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

    // 清除该工作区的旧任务
    for (const [id, routine] of this.routinesById.entries()) {
      if (routine.workspaceId === workspaceId) {
        this.jobs.get(id)?.stop();
        this.jobs.delete(id);
        this.routinesById.delete(id);
        this.registrationErrors.delete(id);
      }
    }

    for (const r of list) {
      this.registerRoutine(userId, r);
    }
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
    userId = "default"
  ): Promise<{ sessionId: string; runId: string }> {
    const known = this.routinesById.get(routineId);
    const workspaceId = known?.workspaceId ?? "default";
    const endpoint = await this.sandboxManager.ensureSandbox(userId, workspaceId);

    const res = await fetch(`${endpoint.serverUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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
    return json.result as { sessionId: string; runId: string };
  }

  stopAll(): void {
    for (const job of this.jobs.values()) {
      job.stop();
    }
    this.jobs.clear();
  }
}
