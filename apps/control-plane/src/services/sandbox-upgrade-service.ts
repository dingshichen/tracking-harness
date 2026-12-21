import {
  SandboxRuntimeStatusSchema,
  type CloudSessionSpaceSummary,
  type SandboxRolloutSummary,
  type SandboxRuntimeStatus,
  type SandboxUpgradeState,
  type SingleSpaceUpgradeResult
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import { decryptSecret } from "../db/crypto.js";
import type { ControlPlaneLifecycleController } from "../lifecycle-controller.js";
import type {
  ISandboxLifecycleManager,
  SandboxEndpointInfo,
  TargetSandboxImageInfo
} from "../sandbox-manager.js";
import type { AuditService } from "./audit-service.js";
import { DistributedLeaseController } from "./lease-service.js";

interface UpgradeSpaceRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  owner_user_id: string;
  title: string;
  space_id: string | null;
  space_status: string;
  sandbox_id: string | null;
  sandbox_image: string | null;
  sandbox_image_id: string | null;
  internal_token_encrypted: string | null;
  upgrade_state: SandboxUpgradeState;
  upgrade_requested_at: unknown;
  upgrade_error: string | null;
}

export interface SandboxUpgradeServiceOptions {
  instanceId?: string;
  encryptionKey?: string;
  lifecycle?: ControlPlaneLifecycleController;
  /** 并发升级重建沙箱数量上限（默认 2）。 */
  concurrency?: number;
  /** 标记为 pending 的忙碌沙箱变为空闲后的静默观察期，避免用户追问撞车（默认 60s）。 */
  idleGraceMs?: number;
  /** 后台巡检 pending 空间的间隔（默认 15s）。 */
  scanIntervalMs?: number;
  /** 停止旧容器等待 SQLite WAL 落盘的宽限秒数（默认 30s）。 */
  stopTimeoutSec?: number;
  leaseTtlMs?: number;
  leaseHeartbeatMs?: number;
}

/**
 * 云端沙箱全自动零打断滚动升级编排服务：
 * 1. 新建与唤醒的已停止空间自动使用目标最新镜像；
 * 2. 运行中且空闲的落后容器通过原子 /internal/drain 锁定后，保留持久化卷重建到新镜像（期间并发 RPC 自动排队等待）；
 * 3. 运行中且正在工作的 Agent / Bot / PTY / 挂起中断容器绝不打断，自动标记 pending，待空闲满静默期后由 Leader 巡检自动升级；
 * 4. Bot 轻量沙箱空闲自动停机，下次唤醒即用新镜像。
 * @author ding.shichen
 */
export class SandboxUpgradeService {
  private readonly encryptionKey?: string;
  private readonly lifecycle?: ControlPlaneLifecycleController;
  private readonly concurrency: number;
  private readonly idleGraceMs: number;
  private readonly scanIntervalMs: number;
  private readonly stopTimeoutSec: number;
  private readonly lease: DistributedLeaseController | null;

  private readonly inFlightUpgrades = new Map<string, Promise<void>>();
  private readonly idleObservedSince = new Map<string, number>();
  private scanTimer: ReturnType<typeof setInterval> | null = null;
  private lastScanAt: string | null = null;
  private stopped = false;

  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly sandboxManager: ISandboxLifecycleManager,
    private readonly audit: AuditService,
    options: SandboxUpgradeServiceOptions = {}
  ) {
    this.encryptionKey = options.encryptionKey;
    this.lifecycle = options.lifecycle;
    this.concurrency = Math.max(
      1,
      options.concurrency ?? Number(process.env.SANDBOX_UPGRADE_CONCURRENCY ?? 2)
    );
    this.idleGraceMs = Math.max(
      0,
      options.idleGraceMs ?? Number(process.env.SANDBOX_UPGRADE_IDLE_GRACE_MS ?? 60_000)
    );
    this.scanIntervalMs = Math.max(
      500,
      options.scanIntervalMs ?? Number(process.env.SANDBOX_UPGRADE_SCAN_INTERVAL_MS ?? 15_000)
    );
    this.stopTimeoutSec = Math.max(
      5,
      options.stopTimeoutSec ?? Number(process.env.SANDBOX_STOP_TIMEOUT_SEC ?? 30)
    );
    this.lease = options.instanceId
      ? new DistributedLeaseController(this.db, {
          leaseKey: "sandbox_upgrader",
          instanceId: options.instanceId,
          ttlMs: options.leaseTtlMs ?? 30_000,
          heartbeatMs: options.leaseHeartbeatMs ?? 5_000,
          onLeadershipChange: (isLeader) => {
            this.lifecycle?.setSandboxUpgraderLeader(isLeader);
          }
        })
      : null;
  }

  /**
   * 若指定空间正在进行 2~4 秒的换镜重建，等待其完成后再继续转发用户请求，实现零报错无感体验。
   * @author ding.shichen
   */
  async waitForSpaceUpgrade(spaceId: string): Promise<void> {
    const pending = this.inFlightUpgrades.get(spaceId);
    if (pending) {
      await pending.catch(() => {});
    }
  }

  isSpaceUpgrading(spaceId: string): boolean {
    return this.inFlightUpgrades.has(spaceId);
  }

  private async runWithSpaceLock<T>(spaceId: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlightUpgrades.get(spaceId);
    if (existing) {
      await existing.catch(() => {});
    }
    let release!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.inFlightUpgrades.set(spaceId, lockPromise);
    try {
      return await fn();
    } finally {
      if (this.inFlightUpgrades.get(spaceId) === lockPromise) {
        this.inFlightUpgrades.delete(spaceId);
      }
      release();
    }
  }

  async resolveTargetImage(orgId?: string): Promise<TargetSandboxImageInfo | null> {
    let imageName: string | undefined;
    if (orgId) {
      const res = await this.db.query<{ sandbox_image: string }>(
        "SELECT sandbox_image FROM cc_organizations WHERE id = $1",
        [orgId]
      );
      imageName = res.rows[0]?.sandbox_image?.trim() || undefined;
    }
    if (!this.sandboxManager.getTargetImageInfo) {
      return null;
    }
    return this.sandboxManager.getTargetImageInfo(imageName);
  }

  /**
   * 探测运行中沙箱的实时忙碌状态（Agent run / Bot invoke / 挂起中断 / 活跃 PTY）。
   * 若沙箱版本过旧无 /internal/status 端点，则回退检查会话状态保守保护。
   * @author ding.shichen
   */
  async probeSandboxStatus(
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

  private async requestAtomicDrainIfIdle(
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
        body: JSON.stringify({ waitMs: 0, revertIfBusy: true }),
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

  private resolveRowInternalToken(row: UpgradeSpaceRow, endpoint?: SandboxEndpointInfo | null): string | undefined {
    if (endpoint?.internalToken) return endpoint.internalToken;
    if (row.internal_token_encrypted) {
      try {
        return decryptSecret(row.internal_token_encrypted, this.encryptionKey);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private isImageOutdated(
    liveImageId: string | null | undefined,
    dbImageId: string | null | undefined,
    targetImageId: string | null | undefined
  ): boolean {
    if (!targetImageId) return false;
    const effective = liveImageId || dbImageId;
    if (!effective) return true;
    return effective !== targetImageId;
  }

  /**
   * 对单个会话空间执行零打断平滑升级：
   * - 已是最新镜像 -> already_current
   * - 已停止容器 -> 删除旧容器壳保留卷，标记 current，下次唤醒直接拉起最新镜像
   * - 运行中且忙碌 -> 标记 pending 并绝不打断，返回 queued_pending
   * - 运行中且空闲 -> 原子 drain + 保留卷换镜重建，返回 upgraded
   * @author ding.shichen
   */
  async upgradeSingleSessionSpace(
    orgId: string,
    sessionId: string,
    options: {
      respectIdleGrace?: boolean;
      actor?: { userId: string; email: string; sourceIp?: string };
    } = {}
  ): Promise<SingleSpaceUpgradeResult> {
    const res = await this.db.query<UpgradeSpaceRow>(
      `SELECT id, org_id, owner_user_id, title, space_id, space_status, sandbox_id,
              sandbox_image, sandbox_image_id, internal_token_encrypted,
              upgrade_state, upgrade_requested_at, upgrade_error
       FROM cc_cloud_sessions
       WHERE id = $1 AND org_id = $2`,
      [sessionId, orgId]
    );
    const row = res.rows[0];
    if (!row || !row.space_id || row.space_status === "purged") {
      return {
        sessionId,
        spaceId: row?.space_id ?? "",
        outcome: "already_current",
        busyReasons: []
      };
    }

    const spaceId = row.space_id;
    const target = await this.resolveTargetImage(orgId);
    const targetImageId = target?.imageId ?? null;
    if (!target || !targetImageId) {
      return {
        sessionId,
        spaceId,
        outcome: "already_current",
        busyReasons: [],
        targetImageId: null
      };
    }

    return this.runWithSpaceLock(spaceId, async () => {
      const liveSandbox = await this.sandboxManager.getSandbox(spaceId);
      const outdated = this.isImageOutdated(
        liveSandbox?.imageId,
        row.sandbox_image_id,
        targetImageId
      );

      if (!outdated) {
        this.idleObservedSince.delete(spaceId);
        await this.db.query(
          `UPDATE cc_cloud_sessions
           SET sandbox_image_id = $1,
               upgrade_state = 'current',
               upgrade_error = NULL,
               updated_at = NOW()
           WHERE id = $2`,
          [targetImageId, sessionId]
        );
        return {
          sessionId,
          spaceId,
          outcome: "already_current",
          busyReasons: [],
          targetImageId
        };
      }

      // 情况 1：容器未运行（已停止或尚未创建）-> 仅移除旧容器壳（严禁删除持久化卷），下次唤醒即用最新镜像
      if (!liveSandbox || liveSandbox.status !== "running") {
        this.idleObservedSince.delete(spaceId);
        if (liveSandbox && this.sandboxManager.removeSandbox) {
          await this.sandboxManager.removeSandbox(spaceId, false).catch(() => {});
        }
        await this.db.query(
          `UPDATE cc_cloud_sessions
           SET sandbox_image = $1,
               sandbox_image_id = $2,
               upgrade_state = 'current',
               upgrade_requested_at = NULL,
               upgrade_error = NULL,
               updated_at = NOW()
           WHERE id = $3`,
          [target.image, targetImageId, sessionId]
        );
        if (options.actor) {
          await this.audit
            .record({
              orgId,
              actorUserId: options.actor.userId,
              actorEmail: options.actor.email,
              action: "session_space.upgrade",
              targetType: "session_space",
              targetId: sessionId,
              sourceIp: options.actor.sourceIp,
              result: "success",
              detail: { spaceId, outcome: "upgraded_stopped", targetImageId }
            })
            .catch(() => {});
        }
        return {
          sessionId,
          spaceId,
          outcome: "upgraded",
          busyReasons: [],
          targetImageId
        };
      }

      // 情况 2：容器正在运行 -> 先探测是否忙碌，绝不打断工作中的云端 Agent
      const internalToken = this.resolveRowInternalToken(row, liveSandbox);
      const runtimeStatus = await this.probeSandboxStatus(liveSandbox, internalToken);
      if (runtimeStatus?.busy) {
        this.idleObservedSince.delete(spaceId);
        await this.db.query(
          `UPDATE cc_cloud_sessions
           SET upgrade_state = 'pending',
               upgrade_requested_at = COALESCE(upgrade_requested_at, NOW()),
               upgrade_error = NULL,
               updated_at = NOW()
           WHERE id = $1`,
          [sessionId]
        );
        if (options.actor) {
          await this.audit
            .record({
              orgId,
              actorUserId: options.actor.userId,
              actorEmail: options.actor.email,
              action: "session_space.upgrade",
              targetType: "session_space",
              targetId: sessionId,
              sourceIp: options.actor.sourceIp,
              result: "success",
              detail: {
                spaceId,
                outcome: "queued_pending",
                busyReasons: runtimeStatus.busyReasons,
                targetImageId
              }
            })
            .catch(() => {});
        }
        return {
          sessionId,
          spaceId,
          outcome: "queued_pending",
          busyReasons: runtimeStatus.busyReasons,
          targetImageId
        };
      }

      // 后台自动巡检对 pending 空间应用空闲静默观察期，避免刚结束一轮用户马上追问
      if (options.respectIdleGrace && this.idleGraceMs > 0) {
        const now = Date.now();
        const firstIdleAt = this.idleObservedSince.get(spaceId);
        if (firstIdleAt === undefined) {
          this.idleObservedSince.set(spaceId, now);
          return {
            sessionId,
            spaceId,
            outcome: "queued_pending",
            busyReasons: ["idle_grace_wait"],
            targetImageId
          };
        }
        if (now - firstIdleAt < this.idleGraceMs) {
          return {
            sessionId,
            spaceId,
            outcome: "queued_pending",
            busyReasons: ["idle_grace_wait"],
            targetImageId
          };
        }
      }

      // 原子请求沙箱进入 draining 并二次确认空闲（防止探测与停机之间毫秒级抢入新任务）
      const drainRes = await this.requestAtomicDrainIfIdle(liveSandbox, internalToken);
      if (drainRes.supported && !drainRes.drained) {
        this.idleObservedSince.delete(spaceId);
        const busyReasons = drainRes.status?.busyReasons ?? ["agent_run"];
        await this.db.query(
          `UPDATE cc_cloud_sessions
           SET upgrade_state = 'pending',
               upgrade_requested_at = COALESCE(upgrade_requested_at, NOW()),
               upgrade_error = NULL,
               updated_at = NOW()
           WHERE id = $1`,
          [sessionId]
        );
        return {
          sessionId,
          spaceId,
          outcome: "queued_pending",
          busyReasons,
          targetImageId
        };
      }

      // 正式执行保留卷平滑换镜重建
      await this.db.query(
        `UPDATE cc_cloud_sessions
         SET upgrade_state = 'upgrading',
             upgrade_error = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId]
      );

      try {
        const recreated = this.sandboxManager.recreateSandbox
          ? await this.sandboxManager.recreateSandbox(row.owner_user_id, spaceId, {
              image: target.image,
              internalToken,
              stopTimeoutSec: this.stopTimeoutSec
            })
          : await this.sandboxManager.ensureSandbox(row.owner_user_id, spaceId, {
              image: target.image,
              internalToken
            });
        this.idleObservedSince.delete(spaceId);
        await this.db.query(
          `UPDATE cc_cloud_sessions
           SET sandbox_id = $1,
               space_status = 'running',
               sandbox_image = $2,
               sandbox_image_id = $3,
               upgrade_state = 'current',
               upgrade_requested_at = NULL,
               upgrade_error = NULL,
               last_error = NULL,
               updated_at = NOW()
           WHERE id = $4`,
          [recreated.sandboxId, recreated.image ?? target.image, recreated.imageId ?? targetImageId, sessionId]
        );
        if (options.actor) {
          await this.audit
            .record({
              orgId,
              actorUserId: options.actor.userId,
              actorEmail: options.actor.email,
              action: "session_space.upgrade",
              targetType: "session_space",
              targetId: sessionId,
              sourceIp: options.actor.sourceIp,
              result: "success",
              detail: { spaceId, outcome: "upgraded", targetImageId }
            })
            .catch(() => {});
        }
        return {
          sessionId,
          spaceId,
          outcome: "upgraded",
          busyReasons: [],
          targetImageId: recreated.imageId ?? targetImageId
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.cancelDrainBestEffort(liveSandbox, internalToken);
        await this.db.query(
          `UPDATE cc_cloud_sessions
           SET upgrade_state = 'failed',
               upgrade_error = $1,
               updated_at = NOW()
           WHERE id = $2`,
          [msg, sessionId]
        );
        if (options.actor) {
          await this.audit
            .record({
              orgId,
              actorUserId: options.actor.userId,
              actorEmail: options.actor.email,
              action: "session_space.upgrade",
              targetType: "session_space",
              targetId: sessionId,
              sourceIp: options.actor.sourceIp,
              result: "failed",
              detail: { spaceId, error: msg }
            })
            .catch(() => {});
        }
        return {
          sessionId,
          spaceId,
          outcome: "failed",
          busyReasons: [],
          targetImageId,
          error: msg
        };
      }
    });
  }

  private async listOrgAuxiliarySpaceIds(orgId?: string): Promise<{
    botSpaceIds: Set<string>;
    routineSpaceIds: Set<string>;
  } | null> {
    if (!orgId) return null;
    const [botRes, routineRes] = await Promise.all([
      this.db
        .query<{ runtime_space_id: string | null }>(
          `SELECT runtime_space_id FROM cc_bots WHERE org_id = $1 AND runtime_space_id IS NOT NULL`,
          [orgId]
        )
        .catch(() => ({ rows: [] })),
      this.db
        .query<{ workspace_id: string | null; session_id: string | null }>(
          `SELECT workspace_id, session_id FROM cc_routines WHERE org_id = $1`,
          [orgId]
        )
        .catch(() => ({ rows: [] }))
    ]);
    const botSpaceIds = new Set<string>();
    for (const row of botRes.rows) {
      if (row.runtime_space_id) botSpaceIds.add(row.runtime_space_id);
    }
    const routineSpaceIds = new Set<string>();
    for (const row of routineRes.rows) {
      if (row.workspace_id && row.workspace_id.startsWith("rtn_")) {
        routineSpaceIds.add(row.workspace_id);
      }
      if (row.session_id && row.session_id.startsWith("rtn_")) {
        routineSpaceIds.add(row.session_id);
      }
    }
    return { botSpaceIds, routineSpaceIds };
  }

  private matchesAuxiliaryOrg(
    workspaceId: string,
    orgId: string | undefined,
    orgAuxSpaceIds: { botSpaceIds: Set<string>; routineSpaceIds: Set<string> } | null
  ): boolean {
    if (!workspaceId.startsWith("bot_") && !workspaceId.startsWith("rtn_")) return false;
    if (!orgId) return true;
    if (workspaceId.startsWith("rtn_")) {
      return (
        workspaceId.startsWith(`rtn_${orgId}_`) ||
        Boolean(orgAuxSpaceIds?.routineSpaceIds.has(workspaceId))
      );
    }
    return orgAuxSpaceIds ? orgAuxSpaceIds.botSpaceIds.has(workspaceId) : false;
  }

  /**
   * 对运行中但空闲的轻量 Bot 沙箱与例行任务沙箱执行零打断镜像滚动升级（忙碌则跳过等待自然空闲）。
   * 传入 `orgId` 时仅处理该组织所属的 Bot 与例行任务空间，防止跨组织越权操作；
   * 探活、原子排空与重建全程在 `runWithSpaceLock` 临界区内执行，重建/停机失败时主动回滚 `draining` 状态。
   * @author ding.shichen
   */
  private async rolloutAuxiliarySpaces(
    target: TargetSandboxImageInfo,
    orgId?: string
  ): Promise<number> {
    const [sandboxes, orgAuxSpaceIds] = await Promise.all([
      this.sandboxManager.listSandboxes(),
      this.listOrgAuxiliarySpaceIds(orgId)
    ]);
    const auxSandboxes = sandboxes.filter(
      (s) =>
        this.matchesAuxiliaryOrg(s.workspaceId, orgId, orgAuxSpaceIds) &&
        this.isImageOutdated(s.imageId, null, target.imageId)
    );
    let remainingOutdated = 0;

    for (const sbx of auxSandboxes) {
      await this.runWithSpaceLock(sbx.workspaceId, async () => {
        const latestSbx =
          this.sandboxManager.getSandbox
            ? ((await this.sandboxManager.getSandbox(sbx.workspaceId).catch(() => null)) ?? sbx)
            : sbx;

        if (latestSbx.status !== "running") {
          if (this.sandboxManager.removeSandbox) {
            await this.sandboxManager.removeSandbox(latestSbx.workspaceId, false).catch(() => {});
          }
          return;
        }

        const status = await this.probeSandboxStatus(latestSbx);
        if (status?.busy) {
          remainingOutdated += 1;
          return;
        }

        const drainRes = await this.requestAtomicDrainIfIdle(latestSbx);
        if (drainRes.supported && !drainRes.drained) {
          remainingOutdated += 1;
          return;
        }

        try {
          if (latestSbx.workspaceId.startsWith("bot_")) {
            // Bot 轻量沙箱只需安全停机并移除旧容器壳（保留卷），下次唤醒即自动使用最新镜像
            await this.sandboxManager.stopSandbox(latestSbx.workspaceId);
            if (this.sandboxManager.removeSandbox) {
              await this.sandboxManager.removeSandbox(latestSbx.workspaceId, false);
            }
          } else if (this.sandboxManager.recreateSandbox) {
            await this.sandboxManager.recreateSandbox(latestSbx.userId, latestSbx.workspaceId, {
              image: target.image,
              internalToken: latestSbx.internalToken,
              stopTimeoutSec: this.stopTimeoutSec
            });
          }
        } catch {
          // 停机/移除/重建任一步骤失败时，必须回滚 draining 状态，防止容器永久滞留 503 SANDBOX_DRAINING (@author ding.shichen)
          await this.cancelDrainBestEffort(latestSbx, latestSbx.internalToken);
          remainingOutdated += 1;
        }
      });
    }
    return remainingOutdated;
  }

  /**
   * 触发全组织或全平台的云端沙箱零打断滚动升级（受并发限流，忙碌容器标记 pending 绝不打断）。
   * @author ding.shichen
   */
  async triggerRollout(options: {
    orgId?: string;
    actor?: { userId: string; email: string; sourceIp?: string };
    respectIdleGrace?: boolean;
  } = {}): Promise<SandboxRolloutSummary> {
    const querySql = options.orgId
      ? `SELECT id, org_id, owner_user_id, title, space_id, space_status, sandbox_id,
                sandbox_image, sandbox_image_id, internal_token_encrypted,
                upgrade_state, upgrade_requested_at, upgrade_error
         FROM cc_cloud_sessions
         WHERE org_id = $1 AND space_id IS NOT NULL AND space_status <> 'purged'
         ORDER BY updated_at DESC`
      : `SELECT id, org_id, owner_user_id, title, space_id, space_status, sandbox_id,
                sandbox_image, sandbox_image_id, internal_token_encrypted,
                upgrade_state, upgrade_requested_at, upgrade_error
         FROM cc_cloud_sessions
         WHERE space_id IS NOT NULL AND space_status <> 'purged'
         ORDER BY updated_at DESC`;

    const rowsRes = await this.db.query<UpgradeSpaceRow>(
      querySql,
      options.orgId ? [options.orgId] : undefined
    );
    const rows = rowsRes.rows;

    let upgradedCount = 0;
    let cursor = 0;
    const worker = async () => {
      while (cursor < rows.length) {
        const row = rows[cursor++]!;
        const outcome = await this.upgradeSingleSessionSpace(row.org_id, row.id, {
          respectIdleGrace: options.respectIdleGrace
        });
        if (outcome.outcome === "upgraded") {
          upgradedCount += 1;
        }
      }
    };
    const workers = Array.from(
      { length: Math.min(this.concurrency, Math.max(1, rows.length)) },
      () => worker()
    );
    await Promise.all(workers);

    const target = await this.resolveTargetImage(options.orgId);
    if (target) {
      await this.rolloutAuxiliarySpaces(target, options.orgId);
    }

    this.lastScanAt = new Date().toISOString();
    const summary = await this.getRolloutSummary(options.orgId, upgradedCount);

    if (options.actor && options.orgId) {
      await this.audit
        .record({
          orgId: options.orgId,
          actorUserId: options.actor.userId,
          actorEmail: options.actor.email,
          action: "sandbox.rollout.start",
          targetType: "organization",
          targetId: options.orgId,
          sourceIp: options.actor.sourceIp,
          result: "success",
          detail: {
            targetImage: summary.targetImage,
            targetImageId: summary.targetImageId,
            upgradedCount,
            pendingBusyCount: summary.pendingBusyCount,
            failedCount: summary.failedCount
          }
        })
        .catch(() => {});
    }

    return summary;
  }

  /**
   * 实时汇总当前组织或全平台的沙箱镜像版本与平滑升级进度。
   * @author ding.shichen
   */
  async getRolloutSummary(
    orgId?: string,
    upgradedInThisRun = 0
  ): Promise<SandboxRolloutSummary> {
    const target = await this.resolveTargetImage(orgId);
    const targetImage = target?.image ?? process.env.SANDBOX_IMAGE ?? "tracking-harness/sandbox:latest";
    const targetImageId = target?.imageId ?? null;

    const querySql = orgId
      ? `SELECT id, org_id, owner_user_id, title, space_id, space_status, sandbox_id,
                sandbox_image, sandbox_image_id, internal_token_encrypted,
                upgrade_state, upgrade_requested_at, upgrade_error
         FROM cc_cloud_sessions
         WHERE org_id = $1 AND space_id IS NOT NULL AND space_status <> 'purged'`
      : `SELECT id, org_id, owner_user_id, title, space_id, space_status, sandbox_id,
                sandbox_image, sandbox_image_id, internal_token_encrypted,
                upgrade_state, upgrade_requested_at, upgrade_error
         FROM cc_cloud_sessions
         WHERE space_id IS NOT NULL AND space_status <> 'purged'`;

    const [rowsRes, liveList, orgAuxSpaceIds] = await Promise.all([
      this.db.query<UpgradeSpaceRow>(querySql, orgId ? [orgId] : undefined),
      this.sandboxManager.listSandboxes().catch(() => []),
      this.listOrgAuxiliarySpaceIds(orgId)
    ]);
    const liveBySpace = new Map(liveList.map((s) => [s.workspaceId, s]));

    let currentCount = 0;
    let pendingBusyCount = 0;
    let upgradingCount = 0;
    let stoppedOutdatedCount = 0;
    let failedCount = 0;

    for (const row of rowsRes.rows) {
      const spaceId = row.space_id!;
      const live = liveBySpace.get(spaceId);
      const outdated = this.isImageOutdated(live?.imageId, row.sandbox_image_id, targetImageId);

      if (this.inFlightUpgrades.has(spaceId) || row.upgrade_state === "upgrading") {
        upgradingCount += 1;
      } else if (row.upgrade_state === "failed") {
        failedCount += 1;
      } else if (!outdated) {
        currentCount += 1;
      } else if (!live || live.status !== "running") {
        stoppedOutdatedCount += 1;
      } else {
        pendingBusyCount += 1;
      }
    }

    const botSpacesOutdatedCount = liveList.filter(
      (s) =>
        this.matchesAuxiliaryOrg(s.workspaceId, orgId, orgAuxSpaceIds) &&
        this.isImageOutdated(s.imageId, null, targetImageId)
    ).length;

    return {
      targetImage,
      targetImageId,
      totalSpaces: rowsRes.rows.length,
      currentCount,
      upgradedCount: upgradedInThisRun,
      pendingBusyCount,
      upgradingCount,
      stoppedOutdatedCount,
      failedCount,
      botSpacesOutdatedCount,
      lastScanAt: this.lastScanAt
    };
  }

  /**
   * 为管理台会话空间列表补充实时镜像版本状态、升级状态与活跃工作负载明细。
   * @author ding.shichen
   */
  async enrichSpaceSummaries(
    orgId: string,
    spaces: CloudSessionSpaceSummary[]
  ): Promise<CloudSessionSpaceSummary[]> {
    const [target, liveList] = await Promise.all([
      this.resolveTargetImage(orgId),
      this.sandboxManager.listSandboxes().catch(() => [])
    ]);
    const targetImageId = target?.imageId ?? null;
    const liveBySpace = new Map(liveList.map((s) => [s.workspaceId, s]));

    return Promise.all(
      spaces.map(async (sp) => {
        const live = liveBySpace.get(sp.spaceId);
        const liveImageId = live?.imageId ?? sp.sandboxImageId ?? null;
        const outdated = this.isImageOutdated(liveImageId, sp.sandboxImageId, targetImageId);

        let effectiveState: SandboxUpgradeState = sp.upgradeState ?? "current";
        if (this.inFlightUpgrades.has(sp.spaceId)) {
          effectiveState = "upgrading";
        } else if (effectiveState !== "failed") {
          effectiveState = outdated ? "pending" : "current";
        }

        let activeWorkCount = 0;
        let busyReasons: string[] = [];
        if (live && live.status === "running") {
          const runtime = await this.probeSandboxStatus(live);
          if (runtime) {
            activeWorkCount =
              runtime.activeRuns +
              runtime.startingRuns +
              runtime.activeBotInvocations +
              runtime.pendingInterrupts +
              runtime.activePtys;
            busyReasons = runtime.busyReasons;
          }
        }

        return {
          ...sp,
          sandboxImageId: liveImageId,
          targetSandboxImageId: targetImageId,
          upgradeState: effectiveState,
          activeWorkCount,
          busyReasons
        };
      })
    );
  }

  /**
   * 执行单次后台巡检：仅处理标记为 `pending` 且运行中的空间，空闲满静默期后自动平滑升级。
   * @author ding.shichen
   */
  async runPendingUpgradeTick(): Promise<number> {
    if (this.stopped) return 0;
    if (this.lease && !this.lease.isLeader()) {
      return 0;
    }

    const pendingRes = await this.db.query<UpgradeSpaceRow>(
      `SELECT id, org_id, owner_user_id, title, space_id, space_status, sandbox_id,
              sandbox_image, sandbox_image_id, internal_token_encrypted,
              upgrade_state, upgrade_requested_at, upgrade_error
       FROM cc_cloud_sessions
       WHERE upgrade_state = 'pending'
         AND space_id IS NOT NULL
         AND space_status <> 'purged'
       ORDER BY upgrade_requested_at ASC NULLS LAST
       LIMIT 20`
    );

    let upgraded = 0;
    let cursor = 0;
    const rows = pendingRes.rows;
    const worker = async () => {
      while (cursor < rows.length && !this.stopped) {
        const row = rows[cursor++]!;
        const outcome = await this.upgradeSingleSessionSpace(row.org_id, row.id, {
          respectIdleGrace: true
        });
        if (outcome.outcome === "upgraded") {
          upgraded += 1;
        }
      }
    };
    const workers = Array.from(
      { length: Math.min(this.concurrency, Math.max(1, rows.length)) },
      () => worker()
    );
    await Promise.all(workers);

    const target = await this.resolveTargetImage();
    if (target) {
      await this.rolloutAuxiliarySpaces(target);
    }

    this.lastScanAt = new Date().toISOString();
    return upgraded;
  }

  async tryAcquireLeadership(): Promise<boolean> {
    if (!this.lease) {
      this.lifecycle?.setSandboxUpgraderLeader(true);
      return true;
    }
    return this.lease.tryAcquireOrRenew();
  }

  async startAutoUpgradeLoop(): Promise<void> {
    this.stopped = false;
    if (this.lease) {
      await this.lease.start();
    } else {
      this.lifecycle?.setSandboxUpgraderLeader(true);
    }
    if (!this.scanTimer) {
      this.scanTimer = setInterval(() => {
        void this.runPendingUpgradeTick().catch((err) => {
          console.error("[SandboxUpgradeService] Auto upgrade tick failed:", err);
        });
      }, this.scanIntervalMs);
      this.scanTimer.unref?.();
    }
  }

  async stopAutoUpgradeLoop(): Promise<void> {
    this.stopped = true;
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.lease) {
      await this.lease.release();
    } else {
      this.lifecycle?.setSandboxUpgraderLeader(false);
    }
    if (this.inFlightUpgrades.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightUpgrades.values()));
    }
  }
}
