import crypto from "node:crypto";
import type {
  ControlPlaneLifecycleState,
  ControlPlaneLifecycleStatus
} from "@tracking-harness/protocol";

export interface ConnectionCountersProvider {
  getCounts: () => {
    ws: number;
    sse: number;
    terminal: number;
    vnc: number;
  };
}

export interface ControlPlaneLifecycleOptions {
  instanceId?: string;
  slot?: string;
}

/**
 * 中控单实例生命周期与在途任务追踪器：
 * 统一管理 starting -> ready -> draining -> stopping 状态迁移、
 * 在途 HTTP / 流式 LLM 推理 / 联网工具 / Bot 调用 / Routine 触发计数与优雅排空等待。
 * @author ding.shichen
 */
export class ControlPlaneLifecycleController {
  readonly instanceId: string;
  readonly slot: string;
  readonly startedAt: string;

  private state: ControlPlaneLifecycleState = "starting";
  private drainingSince: string | null = null;
  private schedulerLeader = false;
  private sandboxUpgraderLeader = false;
  private sandboxIdleReaperLeader = false;

  private inFlightHttp = 0;
  private inFlightLlmStreams = 0;
  private inFlightWebTools = 0;
  private inFlightBotRuns = 0;
  private inFlightRoutineTriggers = 0;

  private connectionsProvider: ConnectionCountersProvider | null = null;
  private readonly drainWaiters = new Set<() => void>();

  constructor(options: ControlPlaneLifecycleOptions = {}) {
    this.slot = (options.slot ?? process.env.CONTROL_PLANE_SLOT ?? "single").trim() || "single";
    this.instanceId =
      options.instanceId?.trim() ||
      process.env.CONTROL_PLANE_INSTANCE_ID?.trim() ||
      `cp_${this.slot}_${crypto.randomBytes(6).toString("hex")}`;
    this.startedAt = new Date().toISOString();
  }

  setConnectionsProvider(provider: ConnectionCountersProvider): void {
    this.connectionsProvider = provider;
  }

  setSchedulerLeader(leader: boolean): void {
    this.schedulerLeader = leader;
  }

  setSandboxUpgraderLeader(leader: boolean): void {
    this.sandboxUpgraderLeader = leader;
  }

  setSandboxIdleReaperLeader(leader: boolean): void {
    this.sandboxIdleReaperLeader = leader;
  }

  getState(): ControlPlaneLifecycleState {
    return this.state;
  }

  isReady(): boolean {
    return this.state === "ready";
  }

  isDrainingOrStopping(): boolean {
    return this.state === "draining" || this.state === "stopping";
  }

  markReady(): void {
    if (this.state === "starting") {
      this.state = "ready";
    }
  }

  markDraining(): void {
    if (this.state === "draining" || this.state === "stopping") {
      return;
    }
    this.state = "draining";
    this.drainingSince = new Date().toISOString();
  }

  markStopping(): void {
    this.state = "stopping";
    if (!this.drainingSince) {
      this.drainingSince = new Date().toISOString();
    }
  }

  trackHttpRequest(): () => void {
    this.inFlightHttp += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightHttp = Math.max(0, this.inFlightHttp - 1);
      this.notifyDrainWaitersIfSafe();
    };
  }

  trackLlmStream(): () => void {
    this.inFlightLlmStreams += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightLlmStreams = Math.max(0, this.inFlightLlmStreams - 1);
      this.notifyDrainWaitersIfSafe();
    };
  }

  trackWebTool(): () => void {
    this.inFlightWebTools += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightWebTools = Math.max(0, this.inFlightWebTools - 1);
      this.notifyDrainWaitersIfSafe();
    };
  }

  trackBotRun(): () => void {
    this.inFlightBotRuns += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightBotRuns = Math.max(0, this.inFlightBotRuns - 1);
      this.notifyDrainWaitersIfSafe();
    };
  }

  trackRoutineTrigger(): () => void {
    this.inFlightRoutineTriggers += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightRoutineTriggers = Math.max(0, this.inFlightRoutineTriggers - 1);
      this.notifyDrainWaitersIfSafe();
    };
  }

  hasCriticalInFlightWork(): boolean {
    return (
      this.inFlightLlmStreams > 0 ||
      this.inFlightWebTools > 0 ||
      this.inFlightBotRuns > 0 ||
      this.inFlightRoutineTriggers > 0
    );
  }

  canStopSafely(): boolean {
    return !this.hasCriticalInFlightWork() && this.inFlightHttp === 0;
  }

  getStatus(): ControlPlaneLifecycleStatus {
    const counts = this.connectionsProvider?.getCounts() ?? {
      ws: 0,
      sse: 0,
      terminal: 0,
      vnc: 0
    };
    return {
      instanceId: this.instanceId,
      slot: this.slot,
      state: this.state,
      schedulerLeader: this.schedulerLeader,
      sandboxUpgraderLeader: this.sandboxUpgraderLeader,
      sandboxIdleReaperLeader: this.sandboxIdleReaperLeader,
      inFlightHttp: this.inFlightHttp,
      inFlightLlmStreams: this.inFlightLlmStreams,
      inFlightWebTools: this.inFlightWebTools,
      inFlightBotRuns: this.inFlightBotRuns,
      inFlightRoutineTriggers: this.inFlightRoutineTriggers,
      activeWsConnections: counts.ws,
      activeSseConnections: counts.sse,
      activeTerminalConnections: counts.terminal,
      activeVncConnections: counts.vnc,
      canStopSafely: !this.hasCriticalInFlightWork(),
      startedAt: this.startedAt,
      drainingSince: this.drainingSince
    };
  }

  private notifyDrainWaitersIfSafe(): void {
    if (this.hasCriticalInFlightWork() || this.drainWaiters.size === 0) {
      return;
    }
    const waiters = Array.from(this.drainWaiters);
    this.drainWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  /**
   * 等待全部关键在途工作（流式 LLM 推理、联网工具、云端 Bot 运行、例行任务触发）自然结束。
   * 返回 true 表示在超时前完全排空；false 表示超时仍有在途工作。
   * @author ding.shichen
   */
  async waitForCriticalWorkToDrain(timeoutMs = 600_000): Promise<boolean> {
    if (!this.hasCriticalInFlightWork()) {
      return true;
    }
    if (timeoutMs <= 0) {
      return false;
    }
    return new Promise<boolean>((resolve) => {
      const onDrained = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.drainWaiters.delete(onDrained);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      this.drainWaiters.add(onDrained);
      if (!this.hasCriticalInFlightWork()) {
        this.drainWaiters.delete(onDrained);
        clearTimeout(timer);
        resolve(true);
      }
    });
  }
}
