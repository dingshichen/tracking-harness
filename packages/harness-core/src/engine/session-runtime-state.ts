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
  /** 运行中插话的收件箱，下一轮模型调用前会取出并注入。 */
  readonly steeringMailbox = new SteeringMailbox();
  /** 每个正在执行的会话对应一个中止控制器，用户停止时用它打断模型流。 */
  readonly activeAbortControllers = new Map<string, AbortController>();
  /** 已为会话编译好的代理图，同一会话复用，设置变化时会重建。 */
  readonly activeAgents = new Map<string, DeepAgent>();
  /** 记录本会话已经读过的文件版本，避免模型按过期行号去改文件。 */
  readonly sessionReadTrackers = new Map<string, FileReadStateTracker>();
  /** 纯内存驱动或测试模式下的会话隔离 Plan 文件存储，避免污染工作区。 */
  readonly sessionMemoryPlanFiles = new Map<string, Map<string, string>>();
  /** 用户在本会话里记住的允许工具，后续同类调用不再重复询问。 */
  readonly sessionAllowedTools = new Map<string, Set<string>>();
  /** 尚未结束的工具审批请求，按会话暂存，恢复时按中断编号取回。 */
  readonly sessionApprovalCaches = new Map<string, Map<string, ToolApprovalInterruptPayload>>();
  /** 会话当前实时权限模式，优先于持久化设置，规划模式切换后立刻生效。 */
  readonly sessionLivePermissionModes = new Map<string, PermissionMode>();
  /** 正在尝试领取控制权的会话，避免两个客户端同时抢到写权限。 */
  readonly controlClaimingRuns = new Set<string>();
  /** 正在执行会话变更（发送、压缩、编辑重发、重新生成、回退）的同步互斥锁，防止异步读写窗口竞态。 */
  readonly mutatingSessions = new Set<string>();
  /** 已经接受请求、图还没真正跑起来的会话，空闲判断时也算忙碌。 */
  readonly startingRuns = new Set<string>();
  /** 正在执行手动上下文压缩的会话，计入会话互斥锁与运行忙碌状态，避免与新回合或后台唤醒竞态。 */
  readonly compactingRuns = new Set<string>();
  /** 正在执行中的临时侧边对话请求编号集合，供空闲判定与平滑排空统计使用。 */
  readonly activeSideChatRuns = new Set<string>();
  /** 等待全部执行结束的回调，关停或测试收尾时用。 */
  readonly idleWaiters = new Set<() => void>();
  /** 每个会话串行写事件的队列，保证序号和最后序号不会被并发打乱。 */
  readonly emitQueues = new Map<string, Promise<void>>();
  /** 已删除的会话，后续迟到的事件不再落库。 */
  readonly deletedSessionIds = new Set<string>();
  /** 由例行任务创建的会话，用来区分普通对话和自动触发。 */
  readonly routineRunIds = new Set<string>();
  /** 正在运行中的例行任务会话绑定（会话 -> 例行任务 ID 与单次触发令牌），用于终态回写 lastStatus。 */
  readonly activeRoutineRuns = new Map<string, { routineId: string; token: string }>();
  /** 每个例行任务最近一次触发的运行令牌，防止旧运行的延迟终态覆盖更新一次运行的状态。 */
  readonly latestRoutineRunTokens = new Map<string, string>();
  /** 正在记录的执行追踪器，回合中断后续跑时继续写同一条追踪。 */
  readonly activeRunTracers = new Map<string, RunExecutionTracer>();
  /** 驱动没有提供检查点存储器时使用的内存实现。 */
  readonly fallbackCheckpointer = new MemorySaver();

  private getPendingInterruptCount?: () => number;
  private getActiveBotCount?: () => number;
  private getActiveBackgroundTaskCount?: () => number;
  private getSessionActiveBackgroundTaskCountObserver?: (sessionId: string) => number;
  private onClearControlState?: (sessionId: string) => void;
  private onStopSessionBackgroundTasks?: (sessionId: string) => void;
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
    getActiveBackgroundTaskCount?: () => number;
    getSessionActiveBackgroundTaskCount?: (sessionId: string) => number;
    onClearControlState: (sessionId: string) => void;
    onStopSessionBackgroundTasks?: (sessionId: string) => void;
  }): void {
    this.getPendingInterruptCount = observers.getPendingInterruptCount;
    this.getActiveBotCount = observers.getActiveBotCount;
    this.getActiveBackgroundTaskCount = observers.getActiveBackgroundTaskCount;
    this.getSessionActiveBackgroundTaskCountObserver = observers.getSessionActiveBackgroundTaskCount;
    this.onClearControlState = observers.onClearControlState;
    this.onStopSessionBackgroundTasks = observers.onStopSessionBackgroundTasks;
  }

  getSessionActiveBackgroundTaskCount(sessionId: string): number {
    return Math.max(0, this.getSessionActiveBackgroundTaskCountObserver?.(sessionId) ?? 0);
  }

  isSessionBusy(sessionId: string): boolean {
    return (
      this.mutatingSessions.has(sessionId) ||
      this.controlClaimingRuns.has(sessionId) ||
      this.startingRuns.has(sessionId) ||
      this.compactingRuns.has(sessionId) ||
      this.activeAbortControllers.has(sessionId)
    );
  }

  /**
   * 同步原子获取指定会话的变更互斥权，防止并发请求在异步读历史前同时通过检查。
   *
   * @author ding.shichen
   */
  tryAcquireSessionMutation(sessionId: string): boolean {
    if (this.isSessionBusy(sessionId)) {
      return false;
    }
    this.mutatingSessions.add(sessionId);
    this.touchActivity();
    return true;
  }

  /** 释放指定会话的变更互斥权，并在引擎无在途任务时唤醒平滑排空等待者。 */
  releaseSessionMutation(sessionId: string): void {
    if (this.mutatingSessions.delete(sessionId)) {
      this.notifyIdleWaitersIfIdle();
    }
  }

  getSessionReadTracker(sessionId: string): FileReadStateTracker {
    let tracker = this.sessionReadTrackers.get(sessionId);
    if (!tracker) {
      tracker = new FileReadStateTracker();
      this.sessionReadTrackers.set(sessionId, tracker);
    }
    return tracker;
  }

  /** 获取当前会话专属的纯内存 Plan 文件表（仅在驱动无持久化数据目录时作为降级存储）。 */
  getSessionMemoryPlanFiles(sessionId: string): Map<string, string> {
    let files = this.sessionMemoryPlanFiles.get(sessionId);
    if (!files) {
      files = new Map<string, string>();
      this.sessionMemoryPlanFiles.set(sessionId, files);
    }
    return files;
  }

  /** 显式停止指定会话下的全部活跃后台任务及唤醒定时器。 */
  stopSessionBackgroundTasks(sessionId: string): void {
    this.onStopSessionBackgroundTasks?.(sessionId);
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
      stopBackgroundTasks?: boolean;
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
      this.mutatingSessions.delete(sessionId);
    }
    this.activeAgents.delete(sessionId);
    this.sessionReadTrackers.delete(sessionId);
    this.sessionAllowedTools.delete(sessionId);
    this.sessionApprovalCaches.delete(sessionId);
    this.sessionLivePermissionModes.delete(sessionId);
    this.steeringMailbox.clear(sessionId);
    this.onClearControlState?.(sessionId);

    if (options?.stopBackgroundTasks || options?.clearEmitQueue) {
      this.onStopSessionBackgroundTasks?.(sessionId);
    }
    if (options?.clearEmitQueue) {
      this.emitQueues.delete(sessionId);
    }
    if (options?.clearRoutineRunId) {
      this.routineRunIds.delete(sessionId);
      this.activeRoutineRuns.delete(sessionId);
    }
    if (options?.clearActiveTracer) {
      this.activeRunTracers.delete(sessionId);
    }
    if (options?.clearEmitQueue) {
      this.sessionMemoryPlanFiles.delete(sessionId);
    }
    if (options?.abortIfRunning || options?.stopBackgroundTasks) {
      this.notifyIdleWaitersIfIdle();
    }
  }

  getActiveCheckpointer(): BaseCheckpointSaver {
    return (
      (this.driver.persistence.checkpointer as BaseCheckpointSaver | undefined) ??
      this.fallbackCheckpointer
    );
  }

  /** 删除会话对应的检查点线程；存储器不支持删除时静默跳过。 */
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
    event: HarnessEvent,
    options?: { updateLastUserMessageAt?: boolean }
  ): Promise<HarnessEventEnvelope> {
    const prev = this.emitQueues.get(sessionId) ?? Promise.resolve();
    const task = prev.then(async () => {
      if (this.deletedSessionIds.has(sessionId)) {
        return { seq: 0, sessionId, runId, timestamp: nowIso(), event };
      }
      const envelope = await this.driver.persistence.events.append(sessionId, runId, event);
      this.touchActivity();
      if (!this.deletedSessionIds.has(sessionId)) {
        const shouldTouchLastUserMessageAt =
          event.type === "message.user" && options?.updateLastUserMessageAt !== false;
        await this.driver.persistence.sessions.update(sessionId, {
          lastSeq: envelope.seq,
          updatedAt: envelope.timestamp,
          ...(shouldTouchLastUserMessageAt ? { lastUserMessageAt: envelope.timestamp } : {})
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

  /** 等这个会话已经排队的事件全部写完，再改状态，避免后写的事件覆盖先写的序号。 */
  async flushEmits(sessionId: string): Promise<void> {
    await (this.emitQueues.get(sessionId) ?? Promise.resolve());
  }

  /** 按会话状态机推进状态，并补一条状态事件；状态没变时不重复写。 */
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
    const activeSideChats = this.activeSideChatRuns.size;
    const activeRuns = this.activeAbortControllers.size + activeSideChats;
    const startingRuns = new Set([
      ...this.startingRuns,
      ...this.compactingRuns,
      ...this.mutatingSessions
    ]).size;
    const activeBotInvocations = this.getActiveBotCount?.() ?? 0;
    const activeBackgroundTasks = this.getActiveBackgroundTaskCount?.() ?? 0;
    const pendingInterrupts = this.getPendingInterruptCount?.() ?? 0;
    const busyReasons: string[] = [];
    if (this.activeAbortControllers.size > 0 || startingRuns > 0) busyReasons.push("agent_run");
    if (activeSideChats > 0) busyReasons.push("side_chat");
    if (activeBotInvocations > 0) busyReasons.push("bot_invoke");
    if (activeBackgroundTasks > 0) busyReasons.push("background_task");
    if (pendingInterrupts > 0) busyReasons.push("pending_interrupt");
    return {
      activeRuns,
      startingRuns,
      activeSideChats,
      activeBotInvocations,
      activeBackgroundTasks,
      pendingInterrupts,
      busy: busyReasons.length > 0,
      busyReasons
    };
  }

  hasInFlightExecution(): boolean {
    return (
      this.activeAbortControllers.size > 0 ||
      this.activeSideChatRuns.size > 0 ||
      this.mutatingSessions.size > 0 ||
      this.startingRuns.size > 0 ||
      this.compactingRuns.size > 0 ||
      (this.getActiveBotCount?.() ?? 0) > 0 ||
      (this.getActiveBackgroundTaskCount?.() ?? 0) > 0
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

  /** 等到没有回合、启动中的任务和 Bot 调用，超时返回 false。 */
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
