import Fastify, { type FastifyInstance } from "fastify";
import type { IHarnessDriver, SandboxRuntimeStatus } from "@tracking-harness/protocol";
import { createResilientGatewayFetch, HarnessEngine } from "@tracking-harness/harness-core";
import { registerHarnessApi } from "./api/index.js";
import { PtyManager } from "./pty-manager.js";

export interface HarnessServerOptions {
  driver: IHarnessDriver;
  engine?: HarnessEngine;
  envLookup?: (key: string) => string | undefined;
  /** 内部服务鉴权令牌（云端沙箱模式强制开启，防止内网直连或容器绕过中控）。 */
  internalToken?: string;
  /** 是否允许在该守护进程内配置并直连本地自定义供应商（云端沙箱必须为 false）。 */
  allowLocalCustomProviders?: boolean;
  /** 收到受保护的 POST /internal/shutdown 请求时的优雅停机回调（供桌面壳关窗清理临时会话与 WAL）。 */
  onShutdownRequested?: (options?: { drainTimeoutMs?: number }) => void | Promise<void>;
}

export interface SandboxDrainOptions {
  waitMs?: number;
  revertIfBusy?: boolean;
  /** 允许对仅有空闲 PTY 的容器执行原子排空（用于闲置停机回收，不影响平滑升级的 PTY 保护）。 */
  allowIdlePty?: boolean;
  /** 允许对存在超期挂起中断的容器执行原子排空（用于闲置停机回收）。 */
  allowPendingInterrupts?: boolean;
}

export interface HarnessServerInstance {
  app: FastifyInstance;
  engine: HarnessEngine;
  driver: IHarnessDriver;
  getRuntimeStatus: () => SandboxRuntimeStatus;
  drain: (options?: SandboxDrainOptions) => Promise<{
    drained: boolean;
    status: SandboxRuntimeStatus;
  }>;
  listen: (port?: number, host?: string) => Promise<string>;
  close: (options?: { drainTimeoutMs?: number }) => Promise<void>;
}

export async function createHarnessServer(
  options: HarnessServerOptions
): Promise<HarnessServerInstance> {
  const { driver } = options;
  const expectedInternalToken = options.internalToken?.trim() || "";
  const canSelfRefreshManagedToken = Boolean(expectedInternalToken || driver.mode === "local");
  const managedTokenRefreshFetch = canSelfRefreshManagedToken
    ? createResilientGatewayFetch((...args) => globalThis.fetch(...args))
    : undefined;
  const engine =
    options.engine ??
    new HarnessEngine({
      driver,
      allowLocalCustomProviders: options.allowLocalCustomProviders,
      modelFactoryOptions: {
        envLookup: options.envLookup ?? ((k) => process.env[k])
      },
      ...(canSelfRefreshManagedToken && managedTokenRefreshFetch
        ? {
            refreshManagedRuntimeToken: async (currentCtx, signal) => {
              const llmBase = currentCtx.llmGatewayBaseUrl?.trim().replace(/\/+$/, "");
              const currentLlmToken = currentCtx.llmToken?.trim();
              if (!llmBase || !currentLlmToken) return null;
              const controlPlaneBase = llmBase.replace(/\/llm$/, "");
              const useSandboxInternalRefresh =
                driver.mode === "sandbox" && Boolean(expectedInternalToken);
              const refreshPath = useSandboxInternalRefresh
                ? "/internal/sandbox/token/refresh"
                : "/api/auth/llm-token/refresh";
              const timeoutSignal = AbortSignal.timeout(15_000);
              const mergedSignal = signal
                ? AbortSignal.any([signal, timeoutSignal])
                : timeoutSignal;
              const headers: Record<string, string> = {
                "Content-Type": "application/json",
                ...(useSandboxInternalRefresh
                  ? { "x-harness-internal-token": expectedInternalToken }
                  : {})
              };
              const res = await managedTokenRefreshFetch(`${controlPlaneBase}${refreshPath}`, {
                method: "POST",
                headers,
                body: JSON.stringify({ currentLlmToken }),
                signal: mergedSignal
              });
              if (!res.ok) return null;
              const parsed = (await res.json().catch(() => null)) as {
                llmToken?: unknown;
                tokenExpiresAt?: unknown;
              } | null;
              if (!parsed || typeof parsed.llmToken !== "string" || !parsed.llmToken.trim()) {
                return null;
              }
              return {
                llmToken: parsed.llmToken.trim(),
                ...(typeof parsed.tokenExpiresAt === "string" && parsed.tokenExpiresAt.trim()
                  ? { tokenExpiresAt: parsed.tokenExpiresAt.trim() }
                  : {})
              };
            }
          }
        : {})
    });

  const ptyManager = new PtyManager({ driver });
  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  const buildVersion = process.env.SANDBOX_BUILD_VERSION?.trim() || undefined;
  let draining = false;
  let activeSseStreams = 0;
  let activeWsConnections = 0;
  let activeBotHttpRequests = 0;
  let lastHttpActivityAtMs = startedAtMs;

  const touchServerActivity = () => {
    lastHttpActivityAtMs = Date.now();
  };

  const getRuntimeStatus = (): SandboxRuntimeStatus => {
    const nowMs = Date.now();
    const activity = engine.getActivitySnapshot();
    const activePtys = ptyManager.getActiveCount();
    const attachedPtySockets = ptyManager.getAttachedSocketCount();
    const effectiveBotInvocations = Math.max(activity.activeBotInvocations, activeBotHttpRequests);
    const busyReasons = [...activity.busyReasons];
    if (effectiveBotInvocations > 0 && !busyReasons.includes("bot_invoke")) {
      busyReasons.push("bot_invoke");
    }
    if (activePtys > 0 && !busyReasons.includes("pty")) {
      busyReasons.push("pty");
    }
    const engineLastMs = engine.getLastActivityAtMs();
    const ptyLastMs = ptyManager.getLastActivityAtMs();
    const hasHardExecution =
      activity.activeRuns > 0 ||
      activity.startingRuns > 0 ||
      effectiveBotInvocations > 0 ||
      activity.activeBackgroundTasks > 0;
    const effectiveLastActivityMs = hasHardExecution
      ? nowMs
      : Math.max(lastHttpActivityAtMs, engineLastMs, ptyLastMs ?? 0);
    return {
      ok: true,
      mode: driver.mode,
      draining,
      busy: busyReasons.length > 0,
      busyReasons,
      activeRuns: activity.activeRuns,
      startingRuns: activity.startingRuns,
      activeBotInvocations: effectiveBotInvocations,
      activeBackgroundTasks: activity.activeBackgroundTasks,
      pendingInterrupts: activity.pendingInterrupts,
      activePtys,
      attachedPtySockets,
      activeSseStreams,
      activeWsConnections,
      lastActivityAt: new Date(effectiveLastActivityMs).toISOString(),
      lastPtyActivityAt: ptyLastMs !== null ? new Date(ptyLastMs).toISOString() : null,
      idleSec: Math.max(0, Math.round((nowMs - effectiveLastActivityMs) / 1000)),
      ...(buildVersion ? { buildVersion } : {}),
      startedAt: startedAtIso,
      uptimeSec: Math.max(0, Math.round((nowMs - startedAtMs) / 1000))
    };
  };

  const isStatusBlockingDrain = (
    status: SandboxRuntimeStatus,
    drainOpts: SandboxDrainOptions
  ): boolean => {
    if (
      status.activeRuns > 0 ||
      status.startingRuns > 0 ||
      status.activeBotInvocations > 0 ||
      (status.activeBackgroundTasks ?? 0) > 0
    ) {
      return true;
    }
    if (!drainOpts.allowPendingInterrupts && status.pendingInterrupts > 0) {
      return true;
    }
    if (!drainOpts.allowIdlePty && status.activePtys > 0) {
      return true;
    }
    return false;
  };

  const drainServer = async (
    drainOpts: SandboxDrainOptions = {}
  ): Promise<{ drained: boolean; status: SandboxRuntimeStatus }> => {
    draining = true;
    let status = getRuntimeStatus();
    if (!isStatusBlockingDrain(status, drainOpts)) {
      return { drained: true, status };
    }
    const waitMs = Math.max(0, Math.min(drainOpts.waitMs ?? 0, 600_000));
    const canWaitForRunsOnly =
      (drainOpts.allowPendingInterrupts || status.pendingInterrupts === 0) &&
      (drainOpts.allowIdlePty || status.activePtys === 0);
    if (waitMs > 0 && canWaitForRunsOnly) {
      await engine.waitForIdle(waitMs);
      status = getRuntimeStatus();
      if (!isStatusBlockingDrain(status, drainOpts)) {
        return { drained: true, status };
      }
    }
    if (drainOpts.revertIfBusy) {
      draining = false;
      status = getRuntimeStatus();
    }
    return { drained: false, status };
  };

  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });
  let closePromise: Promise<void> | null = null;
  const closeServer = async (closeOpts?: { drainTimeoutMs?: number }): Promise<void> => {
    if (closePromise) {
      return closePromise;
    }
    closePromise = (async () => {
      draining = true;
      const drainTimeoutMs = Math.max(0, closeOpts?.drainTimeoutMs ?? 0);
      if (drainTimeoutMs > 0) {
        await engine.waitForIdle(drainTimeoutMs);
      }
      await engine.disposeBackgroundTasks().catch(() => 0);
      await engine.getSuperagentHost().shutdownAll(3_000).catch(() => {});
      ptyManager.closeAll();
      await engine.purgeEphemeralSessions().catch(() => 0);
      app.server.closeIdleConnections?.();
      const forceCloseTimer = setTimeout(() => {
        app.server.closeAllConnections?.();
      }, 300);
      forceCloseTimer.unref?.();
      try {
        await app.close();
      } finally {
        clearTimeout(forceCloseTimer);
      }
      await driver.close();
    })();
    return closePromise;
  };

  await registerHarnessApi(app, {
    driver,
    engine,
    ptyManager,
    expectedInternalToken,
    buildVersion,
    getRuntimeStatus,
    isDraining: () => draining,
    setDraining: (value) => {
      draining = value;
    },
    drainServer,
    requestShutdown: (shutdownOpts) => {
      if (options.onShutdownRequested) {
        void Promise.resolve(options.onShutdownRequested(shutdownOpts)).catch(() => {});
      } else {
        void closeServer(shutdownOpts).catch(() => {});
      }
    },
    touchServerActivity,
    incrementSseStreams: () => {
      activeSseStreams += 1;
    },
    decrementSseStreams: () => {
      activeSseStreams = Math.max(0, activeSseStreams - 1);
    },
    incrementWsConnections: () => {
      activeWsConnections += 1;
    },
    decrementWsConnections: () => {
      activeWsConnections = Math.max(0, activeWsConnections - 1);
    },
    trackBotHttpRequest: async (fn) => {
      activeBotHttpRequests += 1;
      try {
        return await fn();
      } finally {
        activeBotHttpRequests = Math.max(0, activeBotHttpRequests - 1);
      }
    }
  });

  // 服务启动时清理上次异常退出遗留的企业合规临时会话
  await engine.purgeEphemeralSessions().catch(() => 0);

  return {
    app,
    engine,
    driver,
    getRuntimeStatus,
    drain: drainServer,
    listen: async (port = 14310, host = "127.0.0.1") => {
      return app.listen({ port, host });
    },
    close: closeServer
  };
}
