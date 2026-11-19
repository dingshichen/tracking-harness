import { Cron } from "croner";
import type { JsonRpcResponse, RoutineDefinition } from "@tracking-harness/protocol";
import type { ISandboxLifecycleManager } from "./sandbox-manager.js";

export class RoutineScheduler {
  private readonly jobs = new Map<string, Cron>();
  private readonly routinesById = new Map<string, RoutineDefinition>();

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
    const json = (await res.json()) as JsonRpcResponse;
    const list = (json.result as RoutineDefinition[] | undefined) ?? [];

    // Clear old jobs for this workspace
    for (const [id, routine] of this.routinesById.entries()) {
      if (routine.workspaceId === workspaceId) {
        this.jobs.get(id)?.stop();
        this.jobs.delete(id);
        this.routinesById.delete(id);
      }
    }

    for (const r of list) {
      this.registerRoutine(userId, r);
    }
  }

  registerRoutine(userId: string, routine: RoutineDefinition): void {
    this.jobs.get(routine.id)?.stop();
    this.jobs.delete(routine.id);
    this.routinesById.set(routine.id, routine);

    if (!routine.enabled || !routine.scheduleCron) return;
    const job = new Cron(routine.scheduleCron, () => {
      void this.triggerRoutine(routine.id, "cron", userId);
    });
    this.jobs.set(routine.id, job);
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
