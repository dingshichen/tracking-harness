import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { MemorySaver } from "@langchain/langgraph";
import {
  assertValidSessionTransition,
  type HarnessEvent,
  type HarnessEventEnvelope,
  type IHarnessDriver,
  type PermissionMode,
  type SessionStatus
} from "@tracking-harness/protocol";
import type { DeepAgent } from "deepagents/browser";
import { FileReadStateTracker } from "../middleware/enhanced-filesystem.js";
import type { RunExecutionTracer } from "../middleware/execution-tracer.js";
import { SteeringMailbox } from "../middleware/steering.js";
import type { ToolApprovalInterruptPayload } from "../middleware/tool-permissions.js";
import { nowIso } from "../utils/id.js";
import type { EngineActivitySnapshot } from "./engine-types.js";

/**
 * 集中管理引擎运行期会话状态、并发锁、事件队列、文件先读追踪、Checkpointer 与平滑排空协调。
 *
 * @author ding.shichen
 */
export class SessionRuntimeState {
  readonly driver: IHarnessDriver;
  readonly steeringMailbox = new SteeringMailbox();
  readonly activeAbortControllers = new Map<string, AbortController>();
  readonly activeAgents = new Map<string, DeepAgent>();
  readonly sessionReadTrackers = new Map<string, FileReadStateTracker>();
  readonly sessionAllowedTools = new Map<string, Set<string>>();
  readonly sessionApprovalCaches = new Map<string, Map<string, ToolApprovalInterruptPayload>>();
  readonly sessionLivePermissionModes = new Map<string, PermissionMode>();
  readonly controlClaimingRuns = new Set<string>();
  readonly startingRuns = new Set<string>();
  readonly idleWaiters = new Set<() => void>();
  readonly emitQueues = new Map<string, Promise<void>>();
  readonly deletedSessionIds = new Set<string>();
  readonly routineRunIds = new Set<string>();
  readonly activeRunTracers = new Map<string, RunExecutionTracer>();
  readonly fallbackCheckpointer = new MemorySaver();

  private getPendingInterruptCount?: () => number;
  private getActiveBotCount?: () => number;
  private onClearControlState?: (sessionId: string) => void;
  private lastActivityAtMs = Date.now();

  constructor(driver: IHarnessDriver) {
    this.driver = driver;
  }

  touchActivity(nowMs = Date.now()): void {
    if (nowMs > this.lastActivityAtMs) {
      this.lastActivityAtMs = nowMs;
    }
  }

  getLastActivityAtMs(): number {
    if (this.hasInFlightExecution()) {
      this.touchActivity();
    }
    return this.lastActivityAtMs;
  }

  bindRuntimeObservers(observers: {
    getPendingInterruptCount: () => number;
    getActiveBotCount: () => number;
    onClearControlState: (sessionId: string) => void;
  }): void {
    this.getPendingInterruptCount = observers.getPendingInterruptCount;
    this.getActiveBotCount = observers.getActiveBotCount;
    this.onClearControlState = observers.onClearControlState;
  }

  isSessionBusy(sessionId: string): boolean {
    return (
      this.controlClaimingRuns.has(sessionId) ||
      this.startingRuns.has(sessionId) ||
      this.activeAbortControllers.has(sessionId)
    );
  }

  getSessionReadTracker(sessionId: string): FileReadStateTracker {
    let tracker = this.sessionReadTrackers.get(sessionId);
    if (!tracker) {
      tracker = new FileReadStateTracker();
      this.sessionReadTrackers.set(sessionId, tracker);
    }
    return tracker;
  }

  /**
   * 统一清理单个会话在内存中的 Agent、读写追踪、权限白名单、审批缓存与控制权缓存，
   * 避免在删除会话、清理临时会话与截断历史事件三处重复维护清理清单。
   *
   * @author ding.shichen
   */
  clearSessionCaches(
    sessionId: string,
    options?: {
      clearEmitQueue?: boolean;
      clearRoutineRunId?: boolean;
      clearActiveTracer?: boolean;
      abortIfRunning?: boolean;
    }
  ): void {
    if (options?.abortIfRunning) {
      const controller = this.activeAbortControllers.get(sessionId);
      if (controller) {
        controller.abort();
        this.activeAbortControllers.delete(sessionId);
      }
      this.startingRuns.delete(sessionId);
      this.controlClaimingRuns.delete(sessionId);
    }
    this.activeAgents.delete(sessionId);
    this.sessionReadTrackers.delete(sessionId);
    this.sessionAllowedTools.delete(sessionId);
    this.sessionApprovalCaches.delete(sessionId);
    this.sessionLivePermissionModes.delete(sessionId);
    this.steeringMailbox.clear(sessionId);
    this.onClearControlState?.(sessionId);

    if (options?.clearEmitQueue) {
      this.emitQueues.delete(sessionId);
    }
    if (options?.clearRoutineRunId) {
      this.routineRunIds.delete(sessionId);
    }
    if (options?.clearActiveTracer) {
      this.activeRunTracers.delete(sessionId);
    }
    if (options?.abortIfRunning) {
      this.notifyIdleWaitersIfIdle();
    }
  }

  getActiveCheckpointer(): BaseCheckpointSaver {
    return (
      (this.driver.persistence.checkpointer as BaseCheckpointSaver | undefined) ??
      this.fallbackCheckpointer
    );
  }

  async deleteCheckpointerThread(sessionId: string): Promise<void> {
    const checkpointer = this.getActiveCheckpointer() as BaseCheckpointSaver & {
      deleteThread?: (threadId: string) => Promise<void>;
    };
    if (checkpointer && typeof checkpointer.deleteThread === "function") {
      await checkpointer.deleteThread(sessionId).catch(() => {});
    }
  }

  subscribeSessionEvents(
    sessionId: string,
    handler: (envelope: HarnessEventEnvelope) => void
  ): () => void {
    return this.driver.persistence.events.subscribe(sessionId, handler);
  }

  emitEvent(
    sessionId: string,
    runId: string,
    event: HarnessEvent
  ): Promise<HarnessEventEnvelope> {
    const prev = this.emitQueues.get(sessionId) ?? Promise.resolve();
    const task = prev.then(async () => {
      if (this.deletedSessionIds.has(sessionId)) {
        return { seq: 0, sessionId, runId, timestamp: nowIso(), event };
      }
      const envelope = await this.driver.persistence.events.append(sessionId, runId, event);
      this.touchActivity();
      if (!this.deletedSessionIds.has(sessionId)) {
        await this.driver.persistence.sessions.update(sessionId, {
          lastSeq: envelope.seq,
          updatedAt: envelope.timestamp
        });
      }
      return envelope;
    });
    this.emitQueues.set(
      sessionId,
      task.then(
        () => undefined,
        () => undefined
      )
    );
    return task;
  }

  async flushEmits(sessionId: string): Promise<void> {
    await (this.emitQueues.get(sessionId) ?? Promise.resolve());
  }

  async transitionStatus(
    sessionId: string,
    runId: string,
    nextStatus: SessionStatus,
    reason?: string
  ): Promise<void> {
    // 先等待挂起的事件写入（含 lastSeq 更新）落库，避免并发会话更新覆盖状态字段
    await this.flushEmits(sessionId);
    const current = await this.driver.persistence.sessions.get(sessionId);
    if (!current) return;
    if (current.status === nextStatus) return;

    assertValidSessionTransition(current.status, nextStatus);
    await this.driver.persistence.sessions.setStatus(sessionId, nextStatus);
    await this.emitEvent(sessionId, runId, {
      type: "session.status",
      status: nextStatus,
      previousStatus: current.status,
      reason
    });
  }

  getActivitySnapshot(): EngineActivitySnapshot {
    const activeRuns = this.activeAbortControllers.size;
    const startingRuns = this.startingRuns.size;
    const activeBotInvocations = this.getActiveBotCount?.() ?? 0;
    const pendingInterrupts = this.getPendingInterruptCount?.() ?? 0;
    const busyReasons: string[] = [];
    if (activeRuns > 0 || startingRuns > 0) busyReasons.push("agent_run");
    if (activeBotInvocations > 0) busyReasons.push("bot_invoke");
    if (pendingInterrupts > 0) busyReasons.push("pending_interrupt");
    return {
      activeRuns,
      startingRuns,
      activeBotInvocations,
      pendingInterrupts,
      busy: busyReasons.length > 0,
      busyReasons
    };
  }

  hasInFlightExecution(): boolean {
    return (
      this.activeAbortControllers.size > 0 ||
      this.startingRuns.size > 0 ||
      (this.getActiveBotCount?.() ?? 0) > 0
    );
  }

  notifyIdleWaitersIfIdle(): void {
    this.touchActivity();
    if (this.hasInFlightExecution() || this.idleWaiters.size === 0) {
      return;
    }
    const waiters = Array.from(this.idleWaiters);
    this.idleWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  async waitForIdle(timeoutMs = 300_000): Promise<boolean> {
    if (!this.hasInFlightExecution()) {
      await Promise.allSettled(Array.from(this.emitQueues.values()));
      return true;
    }
    const drained = await new Promise<boolean>((resolve) => {
      const onIdle = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.idleWaiters.delete(onIdle);
        resolve(false);
      }, Math.max(0, timeoutMs));
      timer.unref?.();
      this.idleWaiters.add(onIdle);
      if (!this.hasInFlightExecution()) {
        this.idleWaiters.delete(onIdle);
        clearTimeout(timer);
        resolve(true);
      }
    });
    await Promise.allSettled(Array.from(this.emitQueues.values()));
    return drained;
  }
}
