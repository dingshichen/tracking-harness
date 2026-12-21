import type { ControlPlaneDatabase, PgQueryable } from "../db/client.js";
import type { ControlPlaneLifecycleController } from "../lifecycle-controller.js";
import { parseJsonValue } from "../chat/types.js";
import { LaterError, type EffectKind, type EffectPayloads, type EffectRow } from "./types.js";

/**
 * Super-agent 持久副作用队列（先存后做）：
 * - 事务内 UPSERT（同 bot+kind+key 自动合并并递增 generation）；
 * - 认领采用 `FOR UPDATE SKIP LOCKED` + `lease_owner` + `lease_expires_at`；
 * - 完成/回退严格校验 `lease_owner` 与 `generation`（fencing，杜绝租约过期后双执行）；
 * - 指数退避 + 连续失败上限（3 次）自动停止重试，彻底消除毒消息无限重投；
 * - `relay` / `notice` 保序执行，蓝绿排空时安全停止认领并交接租约。
 * @author ding.shichen
 */
export interface EffectHandlerConfig<K extends EffectKind> {
  limit: () => number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  maxAttempts: number;
  ordered?: boolean;
  run: (botId: string, key: string, payload: EffectPayloads[K]) => Promise<void>;
  onExhausted?: (botId: string, key: string, payload: EffectPayloads[K], error: string) => Promise<void>;
}

const KICK_CHANNEL = "th_sa_kick";

export class SuperagentEffectsQueue {
  private readonly handlers = new Map<EffectKind, EffectHandlerConfig<EffectKind>>();
  private readonly inFlightByKind = new Map<EffectKind, number>();
  private readonly activePromises = new Set<Promise<void>>();
  private readonly instanceId: string;
  private readonly leaseMs: number;
  private readonly lifecycle?: ControlPlaneLifecycleController;
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubKick: (() => void) | null = null;
  private draining = false;
  private closed = false;
  private kickScheduled = false;

  constructor(
    private readonly db: ControlPlaneDatabase,
    options?: { instanceId?: string; leaseMs?: number; lifecycle?: ControlPlaneLifecycleController }
  ) {
    this.instanceId = options?.instanceId ?? `sa_${process.pid}`;
    this.leaseMs = options?.leaseMs ?? 60_000;
    this.lifecycle = options?.lifecycle;
  }

  register<K extends EffectKind>(kind: K, config: EffectHandlerConfig<K>): void {
    this.handlers.set(kind, config as unknown as EffectHandlerConfig<EffectKind>);
  }

  async enqueue<K extends EffectKind>(
    q: PgQueryable,
    botId: string,
    kind: K,
    key: string,
    payload: EffectPayloads[K],
    dueDelayMs = 0
  ): Promise<void> {
    const dueIso = new Date(Date.now() + Math.max(0, dueDelayMs)).toISOString();
    await q.query(
      `INSERT INTO sa_effects (bot_id, kind, key, payload, due_at, generation, attempts, lease_owner, lease_expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz, 0, 0, NULL, NULL)
       ON CONFLICT (bot_id, kind, key) DO UPDATE SET
         payload = EXCLUDED.payload,
         generation = sa_effects.generation + 1,
         due_at = LEAST(sa_effects.due_at, EXCLUDED.due_at),
         attempts = 0,
         last_error = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL`,
      [botId, kind, key, JSON.stringify(payload), dueIso]
    );
  }

  async remove(q: PgQueryable, botId: string, kind: EffectKind, key: string): Promise<void> {
    await q.query(
      `DELETE FROM sa_effects WHERE bot_id = $1 AND kind = $2 AND key = $3`,
      [botId, kind, key]
    );
  }

  start(pollIntervalMs = 1_000): void {
    if (this.closed) return;
    if (this.db.subscribeChannel && !this.unsubKick) {
      this.unsubKick = this.db.subscribeChannel(KICK_CHANNEL, () => {
        this.kick();
      });
    }
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.kick();
      }, pollIntervalMs);
      this.timer.unref?.();
    }
    this.kick();
  }

  kick(notifyCluster = false): void {
    if (this.closed || this.draining) return;
    if (notifyCluster && this.db.publishChannel) {
      void this.db.publishChannel(KICK_CHANNEL, this.instanceId).catch(() => {});
    }
    if (this.kickScheduled) return;
    this.kickScheduled = true;
    queueMicrotask(() => {
      this.kickScheduled = false;
      void this.pump().catch(() => {});
    });
  }

  getActiveCount(): number {
    return this.activePromises.size;
  }

  getMaxAttempts(kind: EffectKind): number {
    return this.handlers.get(kind)?.maxAttempts ?? 3;
  }

  /**
   * 管理员手动重试单条副作用队列项（重置失败计数、清空租约与错误并立即重新调度）。
   * @author ding.shichen
   */
  async retryEffect(botId: string, kind: EffectKind, key: string): Promise<boolean> {
    const res = await this.db.query<{ key: string }>(
      `UPDATE sa_effects
       SET attempts = 0,
           last_error = NULL,
           due_at = NOW(),
           lease_owner = NULL,
           lease_expires_at = NULL,
           generation = generation + 1
       WHERE bot_id = $1 AND kind = $2 AND key = $3
       RETURNING key`,
      [botId, kind, key]
    );
    if (res.rows.length > 0) {
      this.kick(true);
      return true;
    }
    return false;
  }

  /**
   * 管理员手动丢弃卡死或已耗尽的副作用队列项。
   * @author ding.shichen
   */
  async discardEffect(botId: string, kind: EffectKind, key: string): Promise<boolean> {
    const res = await this.db.query<{ key: string }>(
      `DELETE FROM sa_effects
       WHERE bot_id = $1 AND kind = $2 AND key = $3
       RETURNING key`,
      [botId, kind, key]
    );
    return res.rows.length > 0;
  }

  async drain(timeoutMs = 60_000): Promise<boolean> {
    this.draining = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activePromises.size === 0) {
      return true;
    }
    const allDone = Promise.allSettled(Array.from(this.activePromises)).then(() => true);
    const drained = await Promise.race([
      allDone,
      new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        t.unref?.();
      })
    ]);
    if (!drained) {
      await this.db
        .query(
          `UPDATE sa_effects SET lease_owner = NULL, lease_expires_at = NULL WHERE lease_owner = $1`,
          [this.instanceId]
        )
        .catch(() => {});
    }
    return drained;
  }

  stop(): void {
    this.closed = true;
    this.draining = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.unsubKick) {
      this.unsubKick();
      this.unsubKick = null;
    }
  }

  private async pump(): Promise<void> {
    if (this.closed || this.draining) return;

    // 回收已过期租约
    await this.db
      .query(
        `UPDATE sa_effects
         SET lease_owner = NULL, lease_expires_at = NULL
         WHERE lease_owner IS NOT NULL AND lease_expires_at < NOW()`
      )
      .catch(() => {});

    for (const [kind, cfg] of this.handlers.entries()) {
      const limit = Math.max(0, cfg.limit());
      const current = this.inFlightByKind.get(kind) ?? 0;
      const available = limit - current;
      if (available <= 0) continue;

      const batchSize = cfg.ordered ? 1 : available;
      const claimed = await this.claimRows(kind, batchSize, cfg.maxAttempts, Boolean(cfg.ordered));
      for (const row of claimed) {
        this.launchEffect(row, cfg);
      }
    }
  }

  private async claimRows(
    kind: EffectKind,
    limit: number,
    maxAttempts: number,
    ordered: boolean
  ): Promise<EffectRow[]> {
    const leaseIso = new Date(Date.now() + this.leaseMs).toISOString();
    return this.db.transaction(async (tx) => {
      if (ordered) {
        // 保序队列：如果同一 bot 已有更早未完成的同类任务在途或退避中，先只取 seq 最小那一条
        const res = await tx.query<EffectRow>(
          `SELECT * FROM sa_effects
           WHERE kind = $1
             AND attempts < $2
             AND (lease_owner IS NULL OR lease_expires_at < NOW())
             AND due_at <= NOW()
             AND NOT EXISTS (
               SELECT 1 FROM sa_effects earlier
               WHERE earlier.bot_id = sa_effects.bot_id
                 AND earlier.kind = sa_effects.kind
                 AND earlier.seq < sa_effects.seq
                 AND earlier.attempts < $2
             )
           ORDER BY seq ASC
           LIMIT $3
           FOR UPDATE SKIP LOCKED`,
          [kind, maxAttempts, limit]
        );
        if (res.rows.length === 0) return [];
        const claimed: EffectRow[] = [];
        for (const r of res.rows) {
          await tx.query(
            `UPDATE sa_effects
             SET lease_owner = $1, lease_expires_at = $2::timestamptz
             WHERE bot_id = $3 AND kind = $4 AND key = $5`,
            [this.instanceId, leaseIso, r.bot_id, r.kind, r.key]
          );
          claimed.push(r);
        }
        return claimed;
      }

      const res = await tx.query<EffectRow>(
        `SELECT * FROM sa_effects
         WHERE kind = $1
           AND attempts < $2
           AND (lease_owner IS NULL OR lease_expires_at < NOW())
           AND due_at <= NOW()
         ORDER BY due_at ASC, seq ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED`,
        [kind, maxAttempts, limit]
      );
      if (res.rows.length === 0) return [];
      for (const r of res.rows) {
        await tx.query(
          `UPDATE sa_effects
           SET lease_owner = $1, lease_expires_at = $2::timestamptz
           WHERE bot_id = $3 AND kind = $4 AND key = $5`,
          [this.instanceId, leaseIso, r.bot_id, r.kind, r.key]
        );
      }
      return res.rows;
    });
  }

  private launchEffect(row: EffectRow, cfg: EffectHandlerConfig<EffectKind>): void {
    const kind = row.kind;
    this.inFlightByKind.set(kind, (this.inFlightByKind.get(kind) ?? 0) + 1);
    const releaseBotRun = this.lifecycle?.trackBotRun();
    const payload = parseJsonValue<EffectPayloads[EffectKind]>(row.payload, {} as never);
    const generation = Number(row.generation ?? 0);

    const task = (async () => {
      try {
        await cfg.run(row.bot_id, row.key, payload);
        // Fencing 删除：仅当仍是当前 lease_owner 且 generation 未变更才删除，否则说明已被新事件更新
        await this.db.query(
          `DELETE FROM sa_effects
           WHERE bot_id = $1 AND kind = $2 AND key = $3
             AND lease_owner = $4 AND generation = $5`,
          [row.bot_id, kind, row.key, this.instanceId, generation]
        );
      } catch (err) {
        if (err instanceof LaterError) {
          const nextDue = new Date(Date.now() + Math.max(200, err.delayMs)).toISOString();
          await this.db
            .query(
              `UPDATE sa_effects
               SET due_at = $1::timestamptz, lease_owner = NULL, lease_expires_at = NULL
               WHERE bot_id = $2 AND kind = $3 AND key = $4
                 AND lease_owner = $5 AND generation = $6`,
              [nextDue, row.bot_id, kind, row.key, this.instanceId, generation]
            )
            .catch(() => {});
          return;
        }
        const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 600);
        const errStatus =
          err && typeof err === "object"
            ? Number(
                (err as { statusCode?: unknown; status?: unknown }).statusCode ??
                  (err as { status?: unknown }).status ??
                  NaN
              )
            : NaN;
        const isPermanent =
          (err && typeof err === "object" && (err as { permanent?: unknown }).permanent === true) ||
          (Number.isFinite(errStatus) && errStatus >= 400 && errStatus < 500 && errStatus !== 408 && errStatus !== 429);
        const nextAttempts = isPermanent ? cfg.maxAttempts : Number(row.attempts ?? 0) + 1;
        const delayMs = Math.min(
          cfg.maxBackoffMs,
          cfg.initialBackoffMs * Math.pow(2, Math.max(0, nextAttempts - 1))
        );
        const nextDue = new Date(Date.now() + delayMs).toISOString();
        const updateRes = await this.db
          .query<{ key: string }>(
            `UPDATE sa_effects
             SET attempts = $1,
                 last_error = $2,
                 due_at = $3::timestamptz,
                 lease_owner = NULL,
                 lease_expires_at = NULL
             WHERE bot_id = $4 AND kind = $5 AND key = $6
               AND lease_owner = $7 AND generation = $8
             RETURNING key`,
            [nextAttempts, errMsg, nextDue, row.bot_id, kind, row.key, this.instanceId, generation]
          )
          .catch(() => ({ rows: [] as Array<{ key: string }>, rowCount: 0 }));

        // 仅当带 lease_owner 与 generation fencing 条件的 UPDATE 实际命中行时才触发 onExhausted，防旧租约误杀新任务 (@author ding.shichen)
        const updatedCount = updateRes.rowCount ?? updateRes.rows.length;
        if (updatedCount > 0 && nextAttempts >= cfg.maxAttempts && cfg.onExhausted) {
          await cfg.onExhausted(row.bot_id, row.key, payload, errMsg).catch(() => {});
        }
      } finally {
        releaseBotRun?.();
        const remain = Math.max(0, (this.inFlightByKind.get(kind) ?? 1) - 1);
        if (remain === 0) this.inFlightByKind.delete(kind);
        else this.inFlightByKind.set(kind, remain);
      }
    })();

    this.activePromises.add(task);
    void task.finally(() => {
      this.activePromises.delete(task);
      if (!this.closed && !this.draining) {
        this.kick();
      }
    });
  }
}
