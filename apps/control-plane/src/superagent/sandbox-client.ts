import type { BotSandboxDiagnostics, ReasoningEffort } from "@tracking-harness/protocol";
import type {
  SandboxRouterConnectionHint,
  SandboxRouterDeliverRequest,
  SandboxRouterStopRequest,
  SandboxWorkerDeliverRequest,
  SandboxWorkerLaunchRequest,
  SandboxWorkerStopRequest
} from "@tracking-harness/superagent-core";
import { HttpError } from "../errors.js";
import type { ISandboxLifecycleManager } from "../sandbox-manager.js";
import type { BotRow } from "../chat/types.js";
import { LaterError, signSuperagentCallbackToken } from "./types.js";

/**
 * 中控 → Bot 沙箱 Super-agent HTTP 执行客户端 + Worker 并发槽位控制：
 * - Router 与 Worker 每次调用按独立计费人签发专属 RuntimeContext 头（Router → Bot Owner，Worker → Mandate Actor）；
 * - WorkerSlots 限制每 Bot 并发上限（默认 3 + 1 人类跟进优先槽位），槽满抛 LaterError 不计失败；
 * - 统一设置请求超时（30s），遇到 SANDBOX_DRAINING 时等待平滑升级完成再重试。
 * @author ding.shichen
 */
export interface SandboxClientDeps {
  sandboxManager: ISandboxLifecycleManager;
  callbackSecret: string;
  resolveControlPlaneCallbackUrl: () => string;
  buildRuntimeContextHeader: (
    orgId: string,
    userId: string,
    workspaceId: string,
    opts?: {
      requiredModelId?: string;
      allowCloudConnections?: boolean;
      cloudConnectionUserId?: string;
    }
  ) => Promise<string>;
  resolveBotRoleModels: (orgId: string) => Promise<{
    router: { modelId: string; reasoningEffort?: ReasoningEffort };
    worker: { modelId: string; reasoningEffort?: ReasoningEffort };
    maxWorkers: number;
  }>;
  resolveOwnerCloudConnectionHints?: (
    orgId: string,
    userId: string
  ) => Promise<SandboxRouterConnectionHint[]>;
  waitForSpaceUpgrade?: (spaceId: string) => Promise<void>;
  idleSleepMs?: number;
}

export class SuperagentSandboxClient {
  private readonly activeWorkerTickets = new Map<string, Set<string>>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly idleSleepMs: number;

  constructor(private readonly deps: SandboxClientDeps) {
    this.idleSleepMs = deps.idleSleepMs ?? 120_000;
  }

  buildCallbackConfig(bot: BotRow) {
    return {
      baseUrl: this.deps.resolveControlPlaneCallbackUrl(),
      token: signSuperagentCallbackToken(this.deps.callbackSecret, bot.id, bot.runtime_space_id),
      botId: bot.id,
      botName: bot.name,
      botInstructions: bot.instructions ?? "",
      botMemory: bot.memory_content ?? ""
    };
  }

  markWorkerSlotHeld(botId: string, ticketId: string): void {
    let set = this.activeWorkerTickets.get(botId);
    if (!set) {
      set = new Set();
      this.activeWorkerTickets.set(botId, set);
    }
    set.add(ticketId);
  }

  releaseWorkerSlot(botId: string, ticketId: string, runtimeSpaceId?: string): void {
    const set = this.activeWorkerTickets.get(botId);
    if (set) {
      set.delete(ticketId);
      if (set.size === 0) {
        this.activeWorkerTickets.delete(botId);
        if (runtimeSpaceId) {
          this.scheduleIdleSleep(botId, runtimeSpaceId);
        }
      }
    }
  }

  hasFreeWorkerSlot(botId: string, ticketId: string, maxWorkers: number, humanPriority = false): boolean {
    const set = this.activeWorkerTickets.get(botId);
    if (!set || set.has(ticketId)) return true;
    const effectiveLimit = humanPriority ? maxWorkers + 1 : maxWorkers;
    return set.size < effectiveLimit;
  }

  getHeldWorkerTicketIds(botId: string): string[] {
    const set = this.activeWorkerTickets.get(botId);
    return set ? Array.from(set) : [];
  }

  /**
   * 仅在沙箱已运行时拉取 Super-agent 实时诊断快照，绝不因查看排障而唤醒已休眠容器。
   * @author ding.shichen
   */
  async fetchSandboxDiagnostics(
    bot: BotRow,
    sandboxStatus: BotSandboxDiagnostics["sandboxStatus"]
  ): Promise<BotSandboxDiagnostics> {
    const checkedAt = new Date().toISOString();
    const endpoint = await this.deps.sandboxManager.getSandbox?.(bot.runtime_space_id).catch(() => null);
    if (!endpoint) {
      return {
        reachable: false,
        sandboxStatus,
        checkedAt,
        routers: [],
        workers: [],
        backgroundJobs: [],
        recentEvents: []
      };
    }
    const headers: Record<string, string> = {};
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    try {
      const url = `${endpoint.serverUrl}/internal/superagent/diagnostics?botId=${encodeURIComponent(bot.id)}`;
      const res = await fetch(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(5_000)
      });
      if (!res.ok) {
        return {
          reachable: false,
          sandboxStatus,
          checkedAt,
          error: `沙箱诊断接口返回 HTTP ${res.status}`,
          routers: [],
          workers: [],
          backgroundJobs: [],
          recentEvents: []
        };
      }
      const data = (await res.json()) as Partial<BotSandboxDiagnostics>;
      return {
        reachable: true,
        sandboxStatus: sandboxStatus === "stopped" ? "running" : sandboxStatus,
        ...(data.mode ? { mode: data.mode } : {}),
        checkedAt: data.checkedAt ?? checkedAt,
        routers: Array.isArray(data.routers) ? data.routers : [],
        workers: Array.isArray(data.workers) ? data.workers : [],
        backgroundJobs: Array.isArray(data.backgroundJobs) ? data.backgroundJobs : [],
        recentEvents: Array.isArray(data.recentEvents) ? data.recentEvents : []
      };
    } catch (err) {
      return {
        reachable: false,
        sandboxStatus,
        checkedAt,
        error: err instanceof Error ? err.message : String(err),
        routers: [],
        workers: [],
        backgroundJobs: [],
        recentEvents: []
      };
    }
  }

  clearBotTimers(runtimeSpaceId: string, botId: string): void {
    const t = this.idleTimers.get(runtimeSpaceId);
    if (t) {
      clearTimeout(t);
      this.idleTimers.delete(runtimeSpaceId);
    }
    this.activeWorkerTickets.delete(botId);
  }

  stopAllTimers(): void {
    for (const t of this.idleTimers.values()) clearTimeout(t);
    this.idleTimers.clear();
  }

  async deliverToRouter(
    bot: BotRow,
    input: Omit<
      SandboxRouterDeliverRequest,
      "botId" | "callback" | "modelId" | "reasoningEffort" | "ownerConnections"
    >
  ): Promise<{ accepted: boolean; deduplicated?: boolean }> {
    this.cancelIdleSleep(bot.runtime_space_id);
    const [models, ownerConnections] = await Promise.all([
      this.deps.resolveBotRoleModels(bot.org_id),
      bot.allow_owner_connections !== false && this.deps.resolveOwnerCloudConnectionHints
        ? this.deps
            .resolveOwnerCloudConnectionHints(bot.org_id, bot.owner_user_id)
            .catch(() => [] as SandboxRouterConnectionHint[])
        : Promise.resolve([] as SandboxRouterConnectionHint[])
    ]);
    const body: SandboxRouterDeliverRequest = {
      ...input,
      botId: bot.id,
      ownerConnections,
      modelId: models.router.modelId,
      ...(models.router.reasoningEffort ? { reasoningEffort: models.router.reasoningEffort } : {}),
      callback: this.buildCallbackConfig(bot)
    };
    return this.postToSandbox(
      bot,
      bot.owner_user_id,
      models.router.modelId,
      "/internal/superagent/router/deliver",
      body,
      { allowCloudConnections: false }
    );
  }

  async launchWorker(
    bot: BotRow,
    billingUserId: string,
    input: Omit<SandboxWorkerLaunchRequest, "botId" | "callback" | "modelId" | "reasoningEffort">,
    humanPriority = false,
    options?: { allowCloudConnections?: boolean; cloudConnectionUserId?: string }
  ): Promise<{ accepted: boolean; deduplicated?: boolean }> {
    const models = await this.deps.resolveBotRoleModels(bot.org_id);
    if (!this.hasFreeWorkerSlot(bot.id, input.ticketId, models.maxWorkers, humanPriority)) {
      throw new LaterError(1_500, `Bot ${bot.id} worker slots full (${models.maxWorkers})`);
    }
    this.cancelIdleSleep(bot.runtime_space_id);
    this.markWorkerSlotHeld(bot.id, input.ticketId);
    const body: SandboxWorkerLaunchRequest = {
      ...input,
      botId: bot.id,
      modelId: models.worker.modelId,
      ...(models.worker.reasoningEffort ? { reasoningEffort: models.worker.reasoningEffort } : {}),
      callback: this.buildCallbackConfig(bot)
    };
    try {
      return await this.postToSandbox(
        bot,
        billingUserId || bot.owner_user_id,
        models.worker.modelId,
        "/internal/superagent/worker/launch",
        body,
        {
          allowCloudConnections: options?.allowCloudConnections === true,
          ...(options?.cloudConnectionUserId
            ? { cloudConnectionUserId: options.cloudConnectionUserId }
            : {})
        }
      );
    } catch (err) {
      this.releaseWorkerSlot(bot.id, input.ticketId);
      throw err;
    }
  }

  async deliverToWorker(
    bot: BotRow,
    billingUserId: string,
    input: Omit<SandboxWorkerDeliverRequest, "botId" | "callback" | "modelId" | "reasoningEffort">,
    humanPriority = false,
    options?: { allowCloudConnections?: boolean; cloudConnectionUserId?: string }
  ): Promise<{ accepted: boolean; deliveredInputIds: string[] }> {
    const models = await this.deps.resolveBotRoleModels(bot.org_id);
    if (!this.hasFreeWorkerSlot(bot.id, input.ticketId, models.maxWorkers, humanPriority)) {
      throw new LaterError(1_000, `Bot ${bot.id} worker slots full`);
    }
    this.cancelIdleSleep(bot.runtime_space_id);
    this.markWorkerSlotHeld(bot.id, input.ticketId);
    try {
      const body: SandboxWorkerDeliverRequest = {
        ...input,
        botId: bot.id,
        modelId: models.worker.modelId,
        ...(models.worker.reasoningEffort ? { reasoningEffort: models.worker.reasoningEffort } : {}),
        callback: this.buildCallbackConfig(bot)
      };
      return await this.postToSandbox(
        bot,
        billingUserId || bot.owner_user_id,
        models.worker.modelId,
        "/internal/superagent/worker/deliver",
        body,
        {
          allowCloudConnections: options?.allowCloudConnections === true,
          ...(options?.cloudConnectionUserId
            ? { cloudConnectionUserId: options.cloudConnectionUserId }
            : {})
        }
      );
    } catch (err) {
      this.releaseWorkerSlot(bot.id, input.ticketId, bot.runtime_space_id);
      throw err;
    }
  }

  async stopRouter(
    bot: BotRow,
    input: Omit<SandboxRouterStopRequest, "botId" | "sessionId"> & { sessionId?: string }
  ): Promise<{ stopped: boolean }> {
    const endpoint = await this.deps.sandboxManager.getSandbox?.(bot.runtime_space_id).catch(() => null);
    if (!endpoint) {
      return { stopped: false };
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    try {
      const res = await fetch(`${endpoint.serverUrl}/internal/superagent/router/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...input,
          botId: bot.id,
          sessionId: input.sessionId ?? "sa-router"
        }),
        signal: AbortSignal.timeout(10_000)
      });
      const json = (await res.json().catch(() => null)) as { stopped?: boolean } | null;
      return { stopped: json?.stopped === true };
    } catch {
      return { stopped: false };
    }
  }

  async stopWorker(bot: BotRow, input: Omit<SandboxWorkerStopRequest, "botId">): Promise<void> {
    const endpoint = await this.deps.sandboxManager.getSandbox?.(bot.runtime_space_id).catch(() => null);
    if (!endpoint || endpoint.status !== "running") {
      // 沙箱不存在或已停机时目标 Worker 必然已停止，安全释放槽位防止永久泄漏 (@author ding.shichen)
      this.releaseWorkerSlot(bot.id, input.ticketId, bot.runtime_space_id);
      return;
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (endpoint.internalToken) {
      headers["x-harness-internal-token"] = endpoint.internalToken;
    }
    try {
      const res = await fetch(`${endpoint.serverUrl}/internal/superagent/worker/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...input, botId: bot.id }),
        signal: AbortSignal.timeout(10_000)
      });
      const json = (await res.json().catch(() => null)) as {
        stopped?: boolean;
        reason?: string;
      } | null;
      // 仅在沙箱明确回报 assignment_mismatch（说明更新的 assignment 仍在运行）时保留槽位，其余已停止/不存在情况均释放槽位 (@author ding.shichen)
      if (!input.assignmentId || json?.stopped === true || json?.reason !== "assignment_mismatch") {
        this.releaseWorkerSlot(bot.id, input.ticketId, bot.runtime_space_id);
      }
    } catch {
      // 沙箱不可达时安全释放已占槽位，避免累计占满导致 Bot 饿死 (@author ding.shichen)
      this.releaseWorkerSlot(bot.id, input.ticketId, bot.runtime_space_id);
    }
  }

  /** 向 Bot 沙箱发送浏览器人工接管完成/取消信号，唤醒挂起的 Worker（支持沙箱升级等待与 503/抖动短退避重试）。 */
  async resolveWorkerTakeover(
    bot: BotRow,
    input: { ticketId: string; leaseId: string; resolution: "resumed" | "aborted"; note?: string }
  ): Promise<{ resolved: boolean; reachable?: boolean }> {
    const backoffMs = [0, 300, 800];
    let lastReachable = false;

    for (let attempt = 0; attempt < backoffMs.length; attempt += 1) {
      if (backoffMs[attempt]! > 0) {
        await new Promise((r) => setTimeout(r, backoffMs[attempt]!));
      }
      await this.deps.waitForSpaceUpgrade?.(bot.runtime_space_id).catch(() => {});
      const endpoint = await this.deps.sandboxManager
        .getSandbox?.(bot.runtime_space_id)
        .catch(() => null);
      if (!endpoint || endpoint.status !== "running") {
        lastReachable = false;
        continue;
      }
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (endpoint.internalToken) {
        headers["x-harness-internal-token"] = endpoint.internalToken;
      }
      try {
        const res = await fetch(`${endpoint.serverUrl}/internal/superagent/worker/takeover/resolve`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            botId: bot.id,
            ticketId: input.ticketId,
            leaseId: input.leaseId,
            resolution: input.resolution,
            ...(input.note ? { note: input.note } : {})
          }),
          signal: AbortSignal.timeout(10_000)
        });
        if (res.status === 503 || res.status === 502 || res.status === 504) {
          lastReachable = false;
          continue;
        }
        lastReachable = true;
        const json = (await res.json().catch(() => null)) as { resolved?: boolean } | null;
        return { resolved: json?.resolved === true, reachable: true };
      } catch {
        lastReachable = false;
      }
    }
    return { resolved: false, reachable: lastReachable };
  }

  private async postToSandbox<T>(
    bot: BotRow,
    billingUserId: string,
    requiredModelId: string,
    endpointPath: string,
    body: unknown,
    options?: { allowCloudConnections?: boolean; cloudConnectionUserId?: string }
  ): Promise<T> {
    const callOnce = async (): Promise<Response> => {
      await this.deps.waitForSpaceUpgrade?.(bot.runtime_space_id);
      const endpoint = await this.deps.sandboxManager.ensureSandbox(
        bot.owner_user_id,
        bot.runtime_space_id,
        { enableDesktop: false }
      );
      const allowCloudConnections = options?.allowCloudConnections === true;
      const ctxHeader = await this.deps.buildRuntimeContextHeader(
        bot.org_id,
        billingUserId,
        bot.runtime_space_id,
        {
          requiredModelId,
          allowCloudConnections,
          ...(allowCloudConnections && options?.cloudConnectionUserId
            ? { cloudConnectionUserId: options.cloudConnectionUserId }
            : {})
        }
      );
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "x-harness-runtime-context": ctxHeader
      };
      if (endpoint.internalToken) {
        headers["x-harness-internal-token"] = endpoint.internalToken;
      }
      return fetch(`${endpoint.serverUrl}${endpointPath}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000)
      });
    };

    let res = await callOnce();
    if (res.status === 503) {
      const txt = await res.text().catch(() => "");
      if (txt.includes("SANDBOX_DRAINING")) {
        await this.deps.waitForSpaceUpgrade?.(bot.runtime_space_id);
        res = await callOnce();
      } else {
        throw new Error(`Sandbox unavailable (503): ${txt.slice(0, 200)}`);
      }
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      const msg =
        parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error?: unknown }).error)
          : `Sandbox HTTP ${res.status}: ${text.slice(0, 200)}`;
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        const code =
          parsed && typeof parsed === "object" && "code" in parsed
            ? String((parsed as { code?: unknown }).code)
            : "SANDBOX_CLIENT_ERROR";
        throw new HttpError(res.status, code, msg);
      }
      throw new Error(msg);
    }
    return parsed as T;
  }

  private cancelIdleSleep(runtimeSpaceId: string): void {
    const existing = this.idleTimers.get(runtimeSpaceId);
    if (existing) {
      clearTimeout(existing);
      this.idleTimers.delete(runtimeSpaceId);
    }
  }

  private scheduleIdleSleep(botId: string, runtimeSpaceId: string): void {
    if (this.idleSleepMs <= 0) return;
    this.cancelIdleSleep(runtimeSpaceId);
    const timer = setTimeout(() => {
      this.idleTimers.delete(runtimeSpaceId);
      if ((this.activeWorkerTickets.get(botId)?.size ?? 0) === 0) {
        void this.deps.sandboxManager.stopSandbox(runtimeSpaceId).catch(() => {});
      }
    }, this.idleSleepMs);
    timer.unref?.();
    this.idleTimers.set(runtimeSpaceId, timer);
  }
}
