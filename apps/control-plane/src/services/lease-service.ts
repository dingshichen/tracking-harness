import type { ControlPlaneDatabase } from "../db/client.js";

export interface LeaseControllerOptions {
  leaseKey: string;
  instanceId: string;
  ttlMs?: number;
  heartbeatMs?: number;
  onLeadershipChange?: (isLeader: boolean) => void;
}

/**
 * 基于 `cc_control_plane_leases` 表的分布式租约控制器：
 * 在蓝绿双槽短暂并存或多实例部署下，确保同一时刻仅有 1 个 Leader 实例执行定时调度或后台升级巡检；
 * 旧实例进入 draining 时主动释放租约，新实例可在下一次极短周期内接管，避免重复触发与空窗。
 * @author ding.shichen
 */
export class DistributedLeaseController {
  private readonly leaseKey: string;
  private readonly instanceId: string;
  private readonly ttlMs: number;
  private readonly heartbeatMs: number;
  private readonly onLeadershipChange?: (isLeader: boolean) => void;

  private leader = false;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: ControlPlaneDatabase,
    options: LeaseControllerOptions
  ) {
    this.leaseKey = options.leaseKey;
    this.instanceId = options.instanceId;
    this.ttlMs = Math.max(3_000, options.ttlMs ?? 30_000);
    this.heartbeatMs = Math.max(500, options.heartbeatMs ?? Math.floor(this.ttlMs / 3));
    this.onLeadershipChange = options.onLeadershipChange;
  }

  isLeader(): boolean {
    return this.leader && !this.stopped;
  }

  private setLeader(next: boolean): void {
    if (this.leader === next) return;
    this.leader = next;
    try {
      this.onLeadershipChange?.(next);
    } catch {
      // 忽略回调异常
    }
  }

  /**
   * 原子尝试获取或续期租约；仅当租约空闲、已过期或当前已由本实例持有时成功。
   * @author ding.shichen
   */
  async tryAcquireOrRenew(): Promise<boolean> {
    if (this.stopped) return false;
    const expiresAtIso = new Date(Date.now() + this.ttlMs).toISOString();
    try {
      const res = await this.db.query<{ holder_instance_id: string }>(
        `INSERT INTO cc_control_plane_leases (lease_key, holder_instance_id, acquired_at, expires_at, updated_at)
         VALUES ($1, $2, NOW(), $3::timestamptz, NOW())
         ON CONFLICT (lease_key) DO UPDATE SET
           holder_instance_id = EXCLUDED.holder_instance_id,
           acquired_at = CASE
             WHEN cc_control_plane_leases.holder_instance_id = EXCLUDED.holder_instance_id
               THEN cc_control_plane_leases.acquired_at
             ELSE NOW()
           END,
           expires_at = EXCLUDED.expires_at,
           updated_at = NOW()
         WHERE cc_control_plane_leases.holder_instance_id = EXCLUDED.holder_instance_id
            OR cc_control_plane_leases.expires_at <= NOW()
         RETURNING holder_instance_id`,
        [this.leaseKey, this.instanceId, expiresAtIso]
      );
      const acquired = res.rows[0]?.holder_instance_id === this.instanceId;
      this.setLeader(acquired);
      return acquired;
    } catch {
      return this.leader;
    }
  }

  async start(): Promise<boolean> {
    this.stopped = false;
    const acquired = await this.tryAcquireOrRenew();
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.tryAcquireOrRenew().catch(() => {});
      }, this.heartbeatMs);
      this.timer.unref?.();
    }
    return acquired;
  }

  /**
   * 停止续约并主动释放租约，让接替的新槽位可立即抢占。
   * @author ding.shichen
   */
  async release(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.setLeader(false);
    await this.db
      .query(
        `DELETE FROM cc_control_plane_leases
         WHERE lease_key = $1 AND holder_instance_id = $2`,
        [this.leaseKey, this.instanceId]
      )
      .catch(() => {});
  }
}
