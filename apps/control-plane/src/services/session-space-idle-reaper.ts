import {
  SandboxRuntimeStatusSchema,
  type SandboxRuntimeStatus
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import { decryptSecret } from "../db/crypto.js";
import type { ControlPlaneLifecycleController } from "../lifecycle-controller.js";
import type { ActiveConnectionRegistry } from "../routes/gateway-proxy-routes.js";
import type { ISandboxLifecycleManager, SandboxEndpointInfo } from "../sandbox-manager.js";
import type { AuditService } from "./audit-service.js";
import { DistributedLeaseController } from "./lease-service.js";

interface RunningSessionCandidateRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  title: string;
  is_ephemeral: boolean;
  space_id: string;
  space_status: string;
  session_status: string;
  internal_token_encrypted: string | null;
  last_active_at: unknown;
  updated_at: unknown;
  idle_timeout_minutes: number | null;
  sort_active_iso?: string;
}

const IDLE_REAP_CANDIDATE_PAGE_SIZE = 200;
const IDLE_REAP_MAX_PAGES_PER_TICK = 50;

interface LegacyWorkspaceCandidateRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  sandbox_status: string;
  internal_token_encrypted: string;
  last_active_at: unknown;
  idle_timeout_minutes: number | null;
}

export interface SessionSpaceIdleReaperOptions {
  instanceId?: string;
  encryptionKey?: string;
  lifecycle?: ControlPlaneLifecycleController;
  connections?: ActiveConnectionRegistry;
  /** 全局默认闲置超时毫秒数（默认读取 SANDBOX_IDLE_TIMEOUT_MS 或 30 分钟）。 */
  defaultIdleTimeoutMs?: number;
  /** 若显式设置，则覆盖组织级分钟配置，统一使用该毫秒阈值（用于精准测试或运维覆写）。 */
  overrideIdleTimeoutMs?: number;
  /** 兜底回收重启遗留 Bot 沙箱的闲置毫秒数（默认取 botIdleSleepMs 或 defaultIdleTimeoutMs）。 */
  botIdleTimeoutMs?: number;
  /** 后台定时巡检间隔毫秒数（默认读取 SANDBOX_IDLE_SCAN_INTERVAL_MS 或 60 秒）。 */
  scanIntervalMs?: number;
  /** 定期清理超保留期已停机空间的周期毫秒数（默认 1 小时）。 */
  purgeIntervalMs?: number;
  /** 并发停机上限（默认读取 SANDBOX_IDLE_REAP_CONCURRENCY 或 4）。 */
  concurrency?: number;
  leaseTtlMs?: number;
  leaseHeartbeatMs?: number;
  isSpaceUpgrading?: (spaceId: string) => boolean;
  purgeExpiredSpaces?: (orgId: string) => Promise<number>;
  /** 通知网关及跨实例槽位以 4408 断开该会话长连接，避免前端自动重连瞬间唤醒容器。 */
  onSessionSpaceIdleStopped?: (sessionId: string) => void | Promise<void>;
  /** 在闲置容器已排空锁定、真正停机前采集离线会话详情快照（仅非临时会话）。 */
  onBeforeIdleStopSessionSpace?: (
    sessionId: string,
    endpoint: SandboxEndpointInfo,
    internalToken?: string
  ) => void | Promise<void>;
}

export interface IdleReapTickResult {
  stoppedSessions: number;
  cleanedEphemeral: number;
  reconciledSessions: number;
  stoppedAuxiliary: number;
  purgedExpired: number;
}

export interface IdleReaperStatusSummary {
  enabled: boolean;
  isLeader: boolean;
  defaultIdleTimeoutMs: number;
  scanIntervalMs: number;
  lastScanAt: string | null;
  totalAutoStopped: number;
  totalEphemeralCleaned: number;
  totalReconciled: number;
  totalAuxiliaryStopped: number;
}

function parseTimestampMs(raw: unknown): number {
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function parseEnvPositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw ?? "");
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

/**
 * 云端闲置会话空间容器自动停机、状态对账与防并发瓶颈即时回收服务：
 * 1. 按组织配置的闲置超时（默认 30 分钟）自动停止长期无交互的云端会话容器，100% 保留持久化卷；
 * 2. 通过沙箱 /internal/status 实时活跃态 + 原子 /internal/drain 锁定，严防误杀运行中任务或活跃终端/VNC；
 * 3. 停机前通知网关以专用关闭码 4408 断开长连接（并跨槽位广播），防止前端自动重连复活容器；
 * 4. 达到组织 max_running_session_spaces 上限时支持即时同步回收已超期闲置容器，缓解系统瓶颈；
 * 5. 同步覆盖孤儿临时会话清理、DB/Docker 状态对账、遗留工作区/例行任务/重启遗留 Bot 沙箱与过期卷定期清理。
 * @author ding.shichen
 */
export class SessionSpaceIdleReaper {
  private readonly encryptionKey?: string;
  private readonly lifecycle?: ControlPlaneLifecycleController;
  private readonly connections?: ActiveConnectionRegistry;
  private readonly defaultIdleTimeoutMs: number;
  private readonly overrideIdleTimeoutMs?: number;
  private readonly botIdleTimeoutMs: number;
  private readonly scanIntervalMs: number;
  private readonly purgeIntervalMs: number;
  private readonly concurrency: number;
  private candidateScanCursor: { sortActiveIso: string; id: string } | null = null;
  private readonly isSpaceUpgrading?: (spaceId: string) => boolean;
  private readonly purgeExpiredSpaces?: (orgId: string) => Promise<number>;
  private readonly onSessionSpaceIdleStopped?: (sessionId: string) => void | Promise<void>;
  private readonly onBeforeIdleStopSessionSpace?: (
    sessionId: string,
    endpoint: SandboxEndpointInfo,
    internalToken?: string
  ) => void | Promise<void>;
  private readonly lease: DistributedLeaseController | null;

  private readonly inFlightStops = new Map<string, Promise<void>>();
  private scanTimer: ReturnType<typeof setInterval> | null = null;
  private runningTick = false;
  private stopped = false;
  private loopStarted = false;
  private lastScanAt: string | null = null;
  private lastPurgeAtMs = 0;

  private totalAutoStopped = 0;
  private totalEphemeralCleaned = 0;
  private totalReconciled = 0;
  private totalAuxiliaryStopped = 0;

  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly sandboxManager: ISandboxLifecycleManager,
    private readonly audit: AuditService,
    options: SessionSpaceIdleReaperOptions = {}
  ) {
    this.encryptionKey = options.encryptionKey;
    this.lifecycle = options.lifecycle;
    this.connections = options.connections;
    this.defaultIdleTimeoutMs = Math.max(
      100,
      options.defaultIdleTimeoutMs ??
        parseEnvPositiveInt(process.env.SANDBOX_IDLE_TIMEOUT_MS, 1_800_000)
    );
    this.overrideIdleTimeoutMs =
      options.overrideIdleTimeoutMs !== undefined && options.overrideIdleTimeoutMs > 0
        ? options.overrideIdleTimeoutMs
        : undefined;
    this.botIdleTimeoutMs = Math.max(
      1_000,
      options.botIdleTimeoutMs ?? Math.max(120_000, this.defaultIdleTimeoutMs)
    );
    this.scanIntervalMs = Math.max(
      200,
      options.scanIntervalMs ??
        parseEnvPositiveInt(process.env.SANDBOX_IDLE_SCAN_INTERVAL_MS, 60_000)
    );
    this.purgeIntervalMs = Math.max(60_000, options.purgeIntervalMs ?? 3_600_000);
    this.concurrency = Math.max(
      1,
      options.concurrency ?? parseEnvPositiveInt(process.env.SANDBOX_IDLE_REAP_CONCURRENCY, 4)
    );
    this.isSpaceUpgrading = options.isSpaceUpgrading;
    this.purgeExpiredSpaces = options.purgeExpiredSpaces;
    this.onSessionSpaceIdleStopped = options.onSessionSpaceIdleStopped;
    this.onBeforeIdleStopSessionSpace = options.onBeforeIdleStopSessionSpace;
    this.lease = options.instanceId
      ? new DistributedLeaseController(this.db, {
          leaseKey: "sandbox_idle_reaper",
          instanceId: options.instanceId,
          ttlMs: options.leaseTtlMs ?? 30_000,
          heartbeatMs: options.leaseHeartbeatMs ?? 5_000,
          onLeadershipChange: (isLeader) => {
            this.lifecycle?.setSandboxIdleReaperLeader(isLeader);
          }
        })
      : null;
  }

  /**
   * 若目标空间正在执行闲置停机过渡，等待其完成后再继续唤醒或转发，防止停机与唤醒竞态冲突。
   * @author ding.shichen
   */
  async waitForSpaceStop(spaceId: string): Promise<void> {
    const pending = this.inFlightStops.get(spaceId);
    if (pending) {
      await pending.catch(() => {});
    }
  }

  isSpaceStopping(spaceId: string): boolean {
    return this.inFlightStops.has(spaceId);
  }

  getStatus(): IdleReaperStatusSummary {
    return {
      enabled: this.loopStarted && !this.stopped,
      isLeader: this.lease ? this.lease.isLeader() : this.loopStarted && !this.stopped,
      defaultIdleTimeoutMs: this.overrideIdleTimeoutMs ?? this.defaultIdleTimeoutMs,
      scanIntervalMs: this.scanIntervalMs,
      lastScanAt: this.lastScanAt,
      totalAutoStopped: this.totalAutoStopped,
      totalEphemeralCleaned: this.totalEphemeralCleaned,
      totalReconciled: this.totalReconciled,
      totalAuxiliaryStopped: this.totalAuxiliaryStopped
    };
  }

  private resolveEffectiveTimeoutMs(orgIdleTimeoutMinutes: number | null | undefined): number {
    if (this.overrideIdleTimeoutMs !== undefined) {
      return this.overrideIdleTimeoutMs;
    }
    if (
      typeof orgIdleTimeoutMinutes === "number" &&
      Number.isFinite(orgIdleTimeoutMinutes) &&
      orgIdleTimeoutMinutes > 0
    ) {
      return Math.max(60_000, Math.trunc(orgIdleTimeoutMinutes) * 60_000);
    }
    return this.defaultIdleTimeoutMs;
  }

  private resolveRowToken(
    encryptedToken: string | null | undefined,
    endpoint?: SandboxEndpointInfo | null
  ): string | undefined {
    if (endpoint?.internalToken) return endpoint.internalToken;
    if (!encryptedToken) return undefined;
    try {
      return decryptSecret(encryptedToken, this.encryptionKey);
    } catch {
      return undefined;
    }
  }

  private async probeSandboxStatus(
    endpoint: Pick<SandboxEndpointInfo, "serverUrl" | "internalToken">,
    fallbackToken?: string
  ): Promise<SandboxRuntimeStatus | null> {
    const headers: Record<string, string> = {};
    const token = endpoint.internalToken || fallbackToken;
    if (token) {
      headers["x-harness-internal-token"] = token;
    }
    try {
      const res = await fetch(`${endpoint.serverUrl}/internal/status`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(3_000)
      });
      if (!res.ok) return null;
      const json = (await res.json()) as unknown;
      const parsed = SandboxRuntimeStatusSchema.safeParse(json);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private async requestIdleDrain(
    endpoint: Pick<SandboxEndpointInfo, "serverUrl" | "internalToken">,
    fallbackToken?: string
  ): Promise<{ supported: boolean; drained: boolean; status?: SandboxRuntimeStatus }> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = endpoint.internalToken || fallbackToken;
    if (token) {
      headers["x-harness-internal-token"] = token;
    }
    try {
      const res = await fetch(`${endpoint.serverUrl}/internal/drain`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          waitMs: 0,
          revertIfBusy: true,
          allowIdlePty: true,
          allowPendingInterrupts: true
        }),
        signal: AbortSignal.timeout(4_000)
      });
      if (res.status === 404) {
        return { supported: false, drained: false };
      }
      if (!res.ok) {
        return { supported: true, drained: false };
      }
      const data = (await res.json()) as { drained?: boolean; status?: SandboxRuntimeStatus };
      return {
        supported: true,
        drained: Boolean(data.drained),
        status: data.status
      };
    } catch {
      return { supported: true, drained: false };
    }
  }

  private async cancelDrainBestEffort(
    endpoint: Pick<SandboxEndpointInfo, "serverUrl" | "internalToken">,
    fallbackToken?: string
  ): Promise<void> {
    const headers: Record<string, string> = {};
    const token = endpoint.internalToken || fallbackToken;
    if (token) {
      headers["x-harness-internal-token"] = token;
    }
    await fetch(`${endpoint.serverUrl}/internal/drain/cancel`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(2_000)
    }).catch(() => {});
  }

  private async withSpaceStopLock<T>(spaceId: string, fn: () => Promise<T>): Promise<T | null> {
    if (this.inFlightStops.has(spaceId) || this.isSpaceUpgrading?.(spaceId)) {
      return null;
    }
    let release!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.inFlightStops.set(spaceId, lockPromise);
    try {
      return await fn();
    } finally {
      if (this.inFlightStops.get(spaceId) === lockPromise) {
        this.inFlightStops.delete(spaceId);
      }
      release();
    }
  }

  private async refreshDbSessionActivity(sessionId: string, atMs = Date.now()): Promise<void> {
    const iso = new Date(atMs).toISOString();
    await this.db
      .query(
        `UPDATE cc_cloud_sessions
         SET last_active_at = GREATEST(last_active_at, $1::timestamptz)
         WHERE id = $2`,
        [iso, sessionId]
      )
      .catch(() => {});
  }

  /**
   * 评估并尝试安全停止单个运行中的云端会话空间容器。
   * 返回动作结果："stopped" | "cleaned_ephemeral" | "reconciled" | "skipped"。
   * @author ding.shichen
   */
  private async tryReapCloudSessionRow(
    candidate: RunningSessionCandidateRow,
    liveBySpace: Map<string, SandboxEndpointInfo>
  ): Promise<"stopped" | "cleaned_ephemeral" | "reconciled" | "skipped"> {
    const spaceId = candidate.space_id;
    // 共享例行任务空间（rtn_*）与共享 Bot 容器（bot_*）由辅助容器回收逻辑统一处理，避免单个会话误停共享空间
    if (!spaceId || spaceId.startsWith("rtn_") || spaceId.startsWith("bot_")) {
      return "skipped";
    }

    const result = await this.withSpaceStopLock(spaceId, async () => {
      if (this.isSpaceUpgrading?.(spaceId)) {
        return "skipped" as const;
      }

      // Double-check DB 最新状态与活跃时间，防止巡检拉取列表期间刚被用户唤醒或交互
      const freshRes = await this.db.query<RunningSessionCandidateRow>(
        `SELECT s.id, s.org_id, s.owner_user_id, s.title, s.is_ephemeral, s.space_id,
                s.space_status, s.session_status, s.internal_token_encrypted,
                s.last_active_at, s.updated_at,
                o.session_space_idle_timeout_minutes AS idle_timeout_minutes
         FROM cc_cloud_sessions s
         JOIN cc_organizations o ON o.id = s.org_id
         WHERE s.id = $1`,
        [candidate.id]
      );
      const row = freshRes.rows[0];
      if (!row || row.space_status !== "running" || !row.space_id) {
        return "skipped" as const;
      }

      const liveSandbox =
        liveBySpace.get(spaceId) ?? (await this.sandboxManager.getSandbox(spaceId).catch(() => null));
      if (!liveSandbox || liveSandbox.status !== "running") {
        // 状态对账：底层容器已经退出或不存在，修正 DB 释放虚假 running 配额
        await this.db.query(
          `UPDATE cc_cloud_sessions
           SET space_status = 'stopped',
               session_status = CASE WHEN session_status = 'running' THEN 'idle' ELSE session_status END,
               updated_at = NOW()
           WHERE id = $1 AND space_status = 'running'`,
          [row.id]
        );
        this.totalReconciled += 1;
        return "reconciled" as const;
      }

      const timeoutMs = this.resolveEffectiveTimeoutMs(row.idle_timeout_minutes);
      const nowMs = Date.now();
      const dbLastActiveMs = parseTimestampMs(row.last_active_at);
      if (dbLastActiveMs > 0 && nowMs - dbLastActiveMs < timeoutMs) {
        return "skipped" as const;
      }

      // 若存在活跃 noVNC 接管连接，视为正在远程操作，刷新活跃时间并跳过
      if (this.connections?.hasActiveSessionConnection?.(row.id, ["vnc"])) {
        await this.refreshDbSessionActivity(row.id, nowMs);
        return "skipped" as const;
      }

      const internalToken = this.resolveRowToken(row.internal_token_encrypted, liveSandbox);
      const runtime = await this.probeSandboxStatus(liveSandbox, internalToken);
      if (runtime) {
        const hasHardExecution =
          runtime.activeRuns > 0 ||
          runtime.startingRuns > 0 ||
          runtime.activeBotInvocations > 0;
        if (hasHardExecution) {
          await this.refreshDbSessionActivity(row.id, nowMs);
          return "skipped" as const;
        }
        const sbxLastMs = parseTimestampMs(runtime.lastActivityAt);
        if (sbxLastMs > 0) {
          if (nowMs - sbxLastMs < timeoutMs) {
            await this.refreshDbSessionActivity(row.id, sbxLastMs);
            return "skipped" as const;
          }
        } else if (runtime.busy) {
          // 兼容尚未上报 lastActivityAt 的旧版沙箱镜像：保守保护 busy 容器
          await this.refreshDbSessionActivity(row.id, nowMs);
          return "skipped" as const;
        }
      }

      // 原子锁定沙箱进入 draining，防止探测与停机之间毫秒级抢入新请求
      const drainRes = await this.requestIdleDrain(liveSandbox, internalToken);
      if (drainRes.supported && !drainRes.drained) {
        await this.refreshDbSessionActivity(row.id, Date.now());
        return "skipped" as const;
      }

      try {
        // 先以专用 4408 通知前端进入休眠待机态，阻止前端自动重连死循环
        await this.onSessionSpaceIdleStopped?.(row.id);

        if (row.is_ephemeral) {
          if (this.sandboxManager.removeSandbox) {
            await this.sandboxManager.removeSandbox(spaceId, true);
          } else {
            await this.sandboxManager.stopSandbox(spaceId);
          }
          await this.db.query("DELETE FROM cc_cloud_sessions WHERE id = $1", [row.id]);
          await this.audit
            .record({
              orgId: row.org_id,
              actorUserId: row.owner_user_id,
              action: "session.ephemeral.auto_cleanup",
              targetType: "session",
              targetId: row.id,
              result: "success",
              detail: {
                spaceId,
                idleTimeoutMs: timeoutMs,
                lastActiveAt: dbLastActiveMs > 0 ? new Date(dbLastActiveMs).toISOString() : null
              }
            })
            .catch(() => {});
          this.totalEphemeralCleaned += 1;
          return "cleaned_ephemeral" as const;
        }

        if (!row.is_ephemeral && this.onBeforeIdleStopSessionSpace) {
          await Promise.resolve(
            this.onBeforeIdleStopSessionSpace(row.id, liveSandbox, internalToken)
          ).catch(() => {});
        }

        await this.sandboxManager.stopSandbox(spaceId);
        // 严格保留 last_active_at 不变，供后续 purgeExpiredSpaces 准确按真实最后活跃时间计算保留天数
        await this.db.query(
          `UPDATE cc_cloud_sessions
           SET space_status = 'stopped',
               session_status = CASE WHEN session_status = 'running' THEN 'idle' ELSE session_status END,
               updated_at = NOW()
           WHERE id = $1 AND space_status = 'running'`,
          [row.id]
        );
        await this.audit
          .record({
            orgId: row.org_id,
            actorUserId: row.owner_user_id,
            action: "session_space.auto_stop",
            targetType: "session_space",
            targetId: row.id,
            result: "success",
            detail: {
              spaceId,
              idleTimeoutMs: timeoutMs,
              lastActiveAt: dbLastActiveMs > 0 ? new Date(dbLastActiveMs).toISOString() : null
            }
          })
          .catch(() => {});
        this.totalAutoStopped += 1;
        return "stopped" as const;
      } catch (err) {
        await this.cancelDrainBestEffort(liveSandbox, internalToken);
        throw err;
      }
    });

    return result ?? "skipped";
  }

  /**
   * 回收运行中且超期空闲的辅助容器：
   * - 遗留 cc_workspaces 容器（ws_*）
   * - 非 Bot 共享例行任务容器（rtn_*）
   * - 中控重启后可能失去内存休眠定时器的空闲 Bot 容器（bot_rt_*）
   * @author ding.shichen
   */
  private async reapAuxiliarySandboxes(
    liveList: SandboxEndpointInfo[]
  ): Promise<number> {
    let stoppedCount = 0;
    const nowMs = Date.now();
    const liveBySpace = new Map(liveList.map((s) => [s.workspaceId, s]));

    // 1. 遗留 cc_workspaces
    const wsRes = await this.db
      .query<LegacyWorkspaceCandidateRow>(
        `SELECT w.id, w.org_id, w.owner_user_id, w.sandbox_status,
                w.internal_token_encrypted, w.last_active_at,
                o.session_space_idle_timeout_minutes AS idle_timeout_minutes
         FROM cc_workspaces w
         JOIN cc_organizations o ON o.id = w.org_id
         WHERE w.sandbox_status = 'running' AND w.status <> 'deleting'`
      )
      .catch(() => ({ rows: [] as LegacyWorkspaceCandidateRow[] }));

    for (const row of wsRes.rows) {
      const live = liveBySpace.get(row.id);
      if (!live || live.status !== "running") {
        await this.db
          .query(
            "UPDATE cc_workspaces SET sandbox_status = 'stopped', updated_at = NOW() WHERE id = $1 AND sandbox_status = 'running'",
            [row.id]
          )
          .catch(() => {});
        continue;
      }
      const timeoutMs = this.resolveEffectiveTimeoutMs(row.idle_timeout_minutes);
      const lastActiveMs = parseTimestampMs(row.last_active_at);
      if (lastActiveMs > 0 && nowMs - lastActiveMs < timeoutMs) {
        continue;
      }
      const stopped = await this.withSpaceStopLock(row.id, async () => {
        const token = this.resolveRowToken(row.internal_token_encrypted, live);
        const runtime = await this.probeSandboxStatus(live, token);
        if (runtime) {
          if (
            runtime.activeRuns > 0 ||
            runtime.startingRuns > 0 ||
            runtime.activeBotInvocations > 0
          ) {
            return false;
          }
          const sbxLastMs = parseTimestampMs(runtime.lastActivityAt);
          if (sbxLastMs > 0 && Date.now() - sbxLastMs < timeoutMs) {
            return false;
          }
        }
        const drainRes = await this.requestIdleDrain(live, token);
        if (drainRes.supported && !drainRes.drained) return false;
        try {
          await this.sandboxManager.stopSandbox(row.id);
          await this.db
            .query(
              "UPDATE cc_workspaces SET sandbox_status = 'stopped', updated_at = NOW() WHERE id = $1",
              [row.id]
            )
            .catch(() => {});
          return true;
        } catch {
          await this.cancelDrainBestEffort(live, token);
          return false;
        }
      });
      if (stopped) {
        stoppedCount += 1;
        this.totalAuxiliaryStopped += 1;
      }
    }

    // 2. 非 Bot 例行任务空间（rtn_*）与重启遗留空闲 Bot 容器（bot_rt_*）
    for (const sbx of liveList) {
      if (sbx.status !== "running") continue;
      const isRoutine = sbx.workspaceId.startsWith("rtn_");
      const isBot = sbx.workspaceId.startsWith("bot_");
      if (!isRoutine && !isBot) continue;

      const thresholdMs = isBot
        ? this.overrideIdleTimeoutMs ?? this.botIdleTimeoutMs
        : this.overrideIdleTimeoutMs ?? this.defaultIdleTimeoutMs;

      const stopped = await this.withSpaceStopLock(sbx.workspaceId, async () => {
        const resolved =
          !sbx.internalToken && this.sandboxManager.getSandbox
            ? ((await this.sandboxManager.getSandbox(sbx.workspaceId).catch(() => null)) ?? sbx)
            : sbx;
        const runtime = await this.probeSandboxStatus(resolved);
        if (!runtime) return false;
        if (
          runtime.activeRuns > 0 ||
          runtime.startingRuns > 0 ||
          runtime.activeBotInvocations > 0
        ) {
          return false;
        }
        const sbxLastMs = parseTimestampMs(runtime.lastActivityAt) || parseTimestampMs(runtime.startedAt);
        if (!sbxLastMs || Date.now() - sbxLastMs < thresholdMs) {
          return false;
        }
        const drainRes = await this.requestIdleDrain(resolved);
        if (drainRes.supported && !drainRes.drained) return false;
        try {
          await this.sandboxManager.stopSandbox(sbx.workspaceId);
          if (isRoutine) {
            await this.db
              .query(
                `UPDATE cc_cloud_sessions
                 SET space_status = 'stopped',
                     session_status = CASE WHEN session_status = 'running' THEN 'idle' ELSE session_status END,
                     updated_at = NOW()
                 WHERE space_id = $1 AND space_status = 'running'`,
                [sbx.workspaceId]
              )
              .catch(() => {});
          }
          return true;
        } catch {
          await this.cancelDrainBestEffort(resolved);
          return false;
        }
      });
      if (stopped) {
        stoppedCount += 1;
        this.totalAuxiliaryStopped += 1;
      }
    }

    return stoppedCount;
  }

  /**
   * 当指定组织即将触及 max_running_session_spaces 并发上限时，同步即时回收该组织内已超期闲置的运行中容器，
   * 避免因巡检周期延迟或状态漂移导致误报 429 瓶颈。
   * @author ding.shichen
   */
  async reclaimIdleSpacesForOrg(
    orgId: string,
    options: { excludeSessionId?: string; maxToFree?: number } = {}
  ): Promise<number> {
    const [rowsRes, liveList] = await Promise.all([
      this.db.query<RunningSessionCandidateRow>(
        `SELECT s.id, s.org_id, s.owner_user_id, s.title, s.is_ephemeral, s.space_id,
                s.space_status, s.session_status, s.internal_token_encrypted,
                s.last_active_at, s.updated_at,
                o.session_space_idle_timeout_minutes AS idle_timeout_minutes
         FROM cc_cloud_sessions s
         JOIN cc_organizations o ON o.id = s.org_id
         WHERE s.org_id = $1
           AND s.space_id IS NOT NULL
           AND s.space_id NOT LIKE 'rtn\\_%' ESCAPE '\\'
           AND s.space_id NOT LIKE 'bot\\_%' ESCAPE '\\'
           AND s.space_status = 'running'
         ORDER BY COALESCE(s.last_active_at, TO_TIMESTAMP(0)) ASC, s.id ASC`,
        [orgId]
      ),
      this.sandboxManager.listSandboxes().catch(() => [])
    ]);

    const liveBySpace = new Map(liveList.map((s) => [s.workspaceId, s]));
    const maxToFree = options.maxToFree && options.maxToFree > 0 ? options.maxToFree : Infinity;
    let freed = 0;

    for (const row of rowsRes.rows) {
      if (freed >= maxToFree) break;
      if (options.excludeSessionId && row.id === options.excludeSessionId) continue;
      const outcome = await this.tryReapCloudSessionRow(row, liveBySpace).catch(
        () => "skipped" as const
      );
      if (outcome !== "skipped") {
        freed += 1;
      }
    }

    return freed;
  }

  /**
   * 按稳定 Keyset 游标分页读取运行中的独立会话空间候选（排除交由辅助回收流程处理的 rtn_* / bot_* 共享空间）。
   * @author ding.shichen
   */
  private async fetchIndependentRunningSessionCandidatesPage(
    limit: number,
    cursor: { sortActiveIso: string; id: string } | null
  ): Promise<RunningSessionCandidateRow[]> {
    const res = cursor
      ? await this.db.query<RunningSessionCandidateRow>(
          `SELECT s.id, s.org_id, s.owner_user_id, s.title, s.is_ephemeral, s.space_id,
                  s.space_status, s.session_status, s.internal_token_encrypted,
                  s.last_active_at, s.updated_at,
                  o.session_space_idle_timeout_minutes AS idle_timeout_minutes,
                  TO_CHAR(COALESCE(s.last_active_at, TO_TIMESTAMP(0)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_active_iso
           FROM cc_cloud_sessions s
           JOIN cc_organizations o ON o.id = s.org_id
           WHERE s.space_id IS NOT NULL
             AND s.space_id NOT LIKE 'rtn\\_%' ESCAPE '\\'
             AND s.space_id NOT LIKE 'bot\\_%' ESCAPE '\\'
             AND s.space_status = 'running'
             AND (
               COALESCE(s.last_active_at, TO_TIMESTAMP(0)) > $1::timestamptz
               OR (COALESCE(s.last_active_at, TO_TIMESTAMP(0)) = $1::timestamptz AND s.id > $2)
             )
           ORDER BY COALESCE(s.last_active_at, TO_TIMESTAMP(0)) ASC, s.id ASC
           LIMIT $3`,
          [cursor.sortActiveIso, cursor.id, limit]
        )
      : await this.db.query<RunningSessionCandidateRow>(
          `SELECT s.id, s.org_id, s.owner_user_id, s.title, s.is_ephemeral, s.space_id,
                  s.space_status, s.session_status, s.internal_token_encrypted,
                  s.last_active_at, s.updated_at,
                  o.session_space_idle_timeout_minutes AS idle_timeout_minutes,
                  TO_CHAR(COALESCE(s.last_active_at, TO_TIMESTAMP(0)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_active_iso
           FROM cc_cloud_sessions s
           JOIN cc_organizations o ON o.id = s.org_id
           WHERE s.space_id IS NOT NULL
             AND s.space_id NOT LIKE 'rtn\\_%' ESCAPE '\\'
             AND s.space_id NOT LIKE 'bot\\_%' ESCAPE '\\'
             AND s.space_status = 'running'
           ORDER BY COALESCE(s.last_active_at, TO_TIMESTAMP(0)) ASC, s.id ASC
           LIMIT $1`,
          [limit]
        );
    return res.rows;
  }

  /**
   * 执行单次全平台闲置容器巡检（定时任务入口，也供集成测试与运维手动调用）。
   * @author ding.shichen
   */
  async runIdleReapTick(options: { forceIgnoreLeader?: boolean } = {}): Promise<IdleReapTickResult> {
    const empty: IdleReapTickResult = {
      stoppedSessions: 0,
      cleanedEphemeral: 0,
      reconciledSessions: 0,
      stoppedAuxiliary: 0,
      purgedExpired: 0
    };
    if (this.stopped || this.runningTick) return empty;
    if (!options.forceIgnoreLeader && this.lease && !this.lease.isLeader()) {
      return empty;
    }

    this.runningTick = true;
    try {
      const liveList = await this.sandboxManager.listSandboxes().catch(() => []);
      const liveBySpace = new Map(liveList.map((s) => [s.workspaceId, s]));
      const result: IdleReapTickResult = { ...empty };
      const visitedIds = new Set<string>();

      let pageCursor = this.candidateScanCursor;
      let wrappedFromStart = pageCursor === null;
      let pagesScanned = 0;

      while (pagesScanned < IDLE_REAP_MAX_PAGES_PER_TICK && !this.stopped) {
        const pageRows = await this.fetchIndependentRunningSessionCandidatesPage(
          IDLE_REAP_CANDIDATE_PAGE_SIZE,
          pageCursor
        );
        pagesScanned += 1;

        const rows = pageRows.filter((r) => {
          if (visitedIds.has(r.id)) return false;
          visitedIds.add(r.id);
          return true;
        });

        if (rows.length > 0) {
          let cursor = 0;
          const worker = async () => {
            while (cursor < rows.length && !this.stopped) {
              const row = rows[cursor++]!;
              const outcome = await this.tryReapCloudSessionRow(row, liveBySpace).catch((err) => {
                console.error(
                  `[SessionSpaceIdleReaper] Failed to reap session space "${row.id}":`,
                  err
                );
                return "skipped" as const;
              });
              if (outcome === "stopped") result.stoppedSessions += 1;
              else if (outcome === "cleaned_ephemeral") result.cleanedEphemeral += 1;
              else if (outcome === "reconciled") result.reconciledSessions += 1;
            }
          };

          const workerCount = Math.min(this.concurrency, Math.max(1, rows.length));
          await Promise.all(Array.from({ length: workerCount }, () => worker()));
        }

        if (pageRows.length < IDLE_REAP_CANDIDATE_PAGE_SIZE) {
          if (!wrappedFromStart) {
            wrappedFromStart = true;
            pageCursor = null;
            continue;
          }
          pageCursor = null;
          break;
        }

        const lastRow = pageRows[pageRows.length - 1]!;
        const lastSortIso =
          typeof lastRow.sort_active_iso === "string" && lastRow.sort_active_iso
            ? lastRow.sort_active_iso
            : new Date(parseTimestampMs(lastRow.last_active_at)).toISOString();
        pageCursor = { sortActiveIso: lastSortIso, id: lastRow.id };
      }

      this.candidateScanCursor = pageCursor;

      result.stoppedAuxiliary = await this.reapAuxiliarySandboxes(liveList).catch(() => 0);

      // 定期对全部组织触发过期已停止空间的卷清理（不依赖用户新建会话才触发）
      const nowMs = Date.now();
      if (this.purgeExpiredSpaces && nowMs - this.lastPurgeAtMs >= this.purgeIntervalMs) {
        this.lastPurgeAtMs = nowMs;
        const orgRes = await this.db
          .query<{ id: string }>("SELECT id FROM cc_organizations WHERE status = 'active'")
          .catch(() => ({ rows: [] as Array<{ id: string }> }));
        for (const org of orgRes.rows) {
          if (this.stopped) break;
          const purged = await this.purgeExpiredSpaces(org.id).catch(() => 0);
          result.purgedExpired += purged;
        }
      }

      this.lastScanAt = new Date().toISOString();
      return result;
    } finally {
      this.runningTick = false;
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.loopStarted = true;
    if (this.lease) {
      await this.lease.start();
    } else {
      this.lifecycle?.setSandboxIdleReaperLeader(true);
    }
    if (!this.scanTimer) {
      this.scanTimer = setInterval(() => {
        void this.runIdleReapTick().catch((err) => {
          console.error("[SessionSpaceIdleReaper] Periodic idle reap tick failed:", err);
        });
      }, this.scanIntervalMs);
      this.scanTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.lease) {
      await this.lease.release();
    } else {
      this.lifecycle?.setSandboxIdleReaperLeader(false);
    }
    if (this.inFlightStops.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightStops.values()));
    }
  }
}
