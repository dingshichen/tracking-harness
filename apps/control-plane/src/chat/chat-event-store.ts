import { EventEmitter } from "node:events";
import type { HarnessEvent, HarnessEventEnvelope } from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import { toIso } from "../errors.js";
import {
  isEventVisibleToUser,
  mapBotAvatar,
  mapUserAvatar,
  parseJsonValue,
  type BotRow,
  type ChatEventRow
} from "./types.js";

/**
 * 权威聊天事件日志与跨实例保序推送存储：
 * - 使用 `UPDATE cc_cloud_sessions SET last_seq = last_seq + 1 RETURNING last_seq` 原子行锁发号，彻底消除并发 seq 主键冲突；
 * - 推送层按每会话串行队列顺序广播，订阅端检测 seq 跳号自动补读缺口，绝不丢弃乱序到达的事件；
 * - 支持按 `thread_root_id` 话题查询与事件分页。
 * @author ding.shichen
 */
const CROSS_INSTANCE_EVENTS_CHANNEL = "th_cp_events";

export class ChatEventStore {
  private readonly bus = new EventEmitter();
  private readonly sessionSubscribers = new Map<string, Set<() => void>>();
  private readonly sessionEmitChains = new Map<string, Promise<void>>();
  private unsubCrossInstance: (() => void) | null = null;
  private readonly instanceId: string;

  constructor(
    private readonly db: ControlPlaneDatabase,
    options?: { instanceId?: string }
  ) {
    this.bus.setMaxListeners(0);
    this.instanceId = options?.instanceId ?? `cp_${process.pid}`;
  }

  startCrossInstanceListener(): void {
    if (this.db.subscribeChannel && !this.unsubCrossInstance) {
      this.unsubCrossInstance = this.db.subscribeChannel(
        CROSS_INSTANCE_EVENTS_CHANNEL,
        (payload) => {
          void this.handleCrossInstanceEvent(payload).catch(() => {});
        }
      );
    }
  }

  stop(): void {
    if (this.unsubCrossInstance) {
      this.unsubCrossInstance();
      this.unsubCrossInstance = null;
    }
    this.bus.removeAllListeners();
    this.sessionSubscribers.clear();
  }

  /**
   * 订阅会话实时事件，内置序号缺口自动补读与按用户可见性过滤。
   */
  subscribeSessionEvents(
    sessionId: string,
    subscriberUserId: string,
    listener: (envelope: HarnessEventEnvelope) => void,
    options?: { initialLastSeq?: number; onRevoke?: () => void }
  ): () => void {
    const channel = `session:${sessionId}`;
    const subKey = `${sessionId}::${subscriberUserId}`;
    let lastDeliveredSeq = options?.initialLastSeq ?? 0;
    let deliveryChain = Promise.resolve();
    let unsubscribed = false;

    const deliverEnvelope = (env: HarnessEventEnvelope) => {
      if (unsubscribed) return;
      if (env.seq <= lastDeliveredSeq) return;
      lastDeliveredSeq = env.seq;
      if (isEventVisibleToUser(env, subscriberUserId)) {
        listener(env);
      }
    };

    const handler = (envelope: HarnessEventEnvelope) => {
      deliveryChain = deliveryChain
        .then(async () => {
          if (unsubscribed) return;
          // 检测并发提交导致的 seq 跳号：主动从库补读缺失区间再投递，绝不丢弃旧 seq
          if (lastDeliveredSeq > 0 && envelope.seq > lastDeliveredSeq + 1) {
            const gap = await this.readAfter(sessionId, lastDeliveredSeq, subscriberUserId, 200);
            for (const item of gap) {
              deliverEnvelope(item);
            }
          }
          deliverEnvelope(envelope);
        })
        .catch(() => {});
    };

    this.bus.on(channel, handler);
    const revokeCleanup = () => {
      if (unsubscribed) return;
      unsubscribed = true;
      this.bus.off(channel, handler);
      options?.onRevoke?.();
    };
    let set = this.sessionSubscribers.get(subKey);
    if (!set) {
      set = new Set();
      this.sessionSubscribers.set(subKey, set);
    }
    set.add(revokeCleanup);

    return () => {
      unsubscribed = true;
      this.bus.off(channel, handler);
      const bucket = this.sessionSubscribers.get(subKey);
      if (bucket) {
        bucket.delete(revokeCleanup);
        if (bucket.size === 0) {
          this.sessionSubscribers.delete(subKey);
        }
      }
    };
  }

  revokeSessionSubscriber(sessionId: string, userId: string): void {
    const subKey = `${sessionId}::${userId}`;
    const bucket = this.sessionSubscribers.get(subKey);
    if (!bucket) return;
    this.sessionSubscribers.delete(subKey);
    for (const fn of Array.from(bucket)) {
      try {
        fn();
      } catch {
        // 忽略撤销回调异常
      }
    }
  }

  async append(
    sessionId: string,
    runId: string,
    event: HarnessEvent,
    options?: {
      previewText?: string;
      senderUserId?: string;
      markUnreadForUsers?: boolean;
      messageId?: string;
      threadRootId?: string;
    }
  ): Promise<HarnessEventEnvelope> {
    const now = new Date().toISOString();
    const msgId =
      options?.messageId ??
      (event.type === "message.user" || event.type === "message.completed"
        ? event.messageId
        : undefined);
    const threadRootId =
      options?.threadRootId ??
      (event.type === "message.user" || event.type === "message.completed"
        ? event.threadRootId
        : event.type === "bot.attention.requested"
          ? event.attention.threadRootId
          : undefined);

    const envelope = await this.db.transaction(async (tx) => {
      // 行级原子发号：FOR UPDATE 锁住会话行，杜绝并发 MAX(seq)+1 主键冲突
      const seqRes = await tx.query<{ last_seq: number }>(
        `UPDATE cc_cloud_sessions
         SET last_seq = last_seq + 1,
             updated_at = NOW(),
             last_message_preview = COALESCE($2, last_message_preview)
         WHERE id = $1
         RETURNING last_seq`,
        [sessionId, options?.previewText ?? null]
      );
      const nextSeq = Number(seqRes.rows[0]?.last_seq ?? 0);
      if (nextSeq <= 0) {
        throw new Error(`Chat session not found when appending event: ${sessionId}`);
      }

      await tx.query(
        `INSERT INTO cc_chat_events (session_id, seq, run_id, message_id, thread_root_id, timestamp, event_json)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::jsonb)`,
        [sessionId, nextSeq, runId, msgId ?? null, threadRootId ?? null, now, JSON.stringify(event)]
      );

      if (options?.markUnreadForUsers !== false) {
        if (options?.senderUserId) {
          await tx.query(
            `UPDATE cc_session_participants
             SET is_unread = TRUE, is_hidden = FALSE
             WHERE session_id = $1 AND participant_type = 'user' AND participant_id <> $2`,
            [sessionId, options.senderUserId]
          );
        } else if (
          event.type === "bot.attention.requested" &&
          event.attention.recipientUserId
        ) {
          await tx.query(
            `UPDATE cc_session_participants
             SET is_unread = TRUE
             WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
            [sessionId, event.attention.recipientUserId]
          );
        } else if (event.type === "message.completed" || event.type === "bot.attention.requested") {
          await tx.query(
            `UPDATE cc_session_participants
             SET is_unread = TRUE
             WHERE session_id = $1 AND participant_type = 'user'`,
            [sessionId]
          );
        }
      }

      return {
        seq: nextSeq,
        sessionId,
        runId,
        timestamp: now,
        event
      } satisfies HarnessEventEnvelope;
    });

    const [hydrated] = await this.hydrateSenders([envelope]);
    const finalEnv = hydrated ?? envelope;

    // 同一会话串行顺序入队广播
    const prev = this.sessionEmitChains.get(sessionId) ?? Promise.resolve();
    const nextChain = prev
      .then(() => {
        this.bus.emit(`session:${sessionId}`, finalEnv);
      })
      .catch(() => {});
    this.sessionEmitChains.set(sessionId, nextChain);
    await nextChain;

    if (this.db.publishChannel) {
      void this.db
        .publishChannel(
          CROSS_INSTANCE_EVENTS_CHANNEL,
          JSON.stringify({
            origin: this.instanceId,
            sessionId,
            seq: finalEnv.seq
          })
        )
        .catch(() => {});
    }

    return finalEnv;
  }

  async readAfter(
    sessionId: string,
    afterSeq: number,
    viewerUserId?: string,
    limit = 500,
    minExclusiveSeq = 0
  ): Promise<HarnessEventEnvelope[]> {
    const safeLimit = Math.min(1000, Math.max(1, limit));
    const effectiveAfter = Math.max(0, afterSeq, minExclusiveSeq);
    const res = await this.db.query<ChatEventRow>(
      `SELECT session_id, seq, run_id, message_id, thread_root_id, timestamp, event_json
       FROM cc_chat_events
       WHERE session_id = $1 AND seq > $2
       ORDER BY seq ASC
       LIMIT $3`,
      [sessionId, effectiveAfter, safeLimit]
    );
    const raw = res.rows
      .map((r) => this.rowToEnvelope(r))
      .filter((e): e is HarnessEventEnvelope => Boolean(e))
      .filter((e) => !viewerUserId || isEventVisibleToUser(e, viewerUserId));
    return this.hydrateSenders(raw);
  }

  async readRecent(
    sessionId: string,
    limit = 200,
    viewerUserId?: string,
    minExclusiveSeq = 0
  ): Promise<{ events: HarnessEventEnvelope[]; hasMore: boolean }> {
    const safeLimit = Math.min(1000, Math.max(1, limit));
    const effectiveMin = Math.max(0, minExclusiveSeq);
    const res = await this.db.query<ChatEventRow>(
      `SELECT session_id, seq, run_id, message_id, thread_root_id, timestamp, event_json
       FROM cc_chat_events
       WHERE session_id = $1 AND seq > $2
       ORDER BY seq DESC
       LIMIT $3`,
      [sessionId, effectiveMin, safeLimit + 1]
    );
    const hasMore = res.rows.length > safeLimit;
    const rows = res.rows.slice(0, safeLimit).reverse();
    const raw = rows
      .map((r) => this.rowToEnvelope(r))
      .filter((e): e is HarnessEventEnvelope => Boolean(e))
      .filter((e) => !viewerUserId || isEventVisibleToUser(e, viewerUserId));
    return { events: await this.hydrateSenders(raw), hasMore };
  }

  async readThread(
    sessionId: string,
    rootMessageId: string,
    viewerUserId?: string,
    minExclusiveSeq = 0
  ): Promise<{ rootEvent: HarnessEventEnvelope | null; events: HarnessEventEnvelope[] }> {
    const effectiveMin = Math.max(0, minExclusiveSeq);
    const [rootRes, threadRes] = await Promise.all([
      this.db.query<ChatEventRow>(
        `SELECT session_id, seq, run_id, message_id, thread_root_id, timestamp, event_json
         FROM cc_chat_events
         WHERE session_id = $1 AND message_id = $2 AND seq > $3
         LIMIT 1`,
        [sessionId, rootMessageId, effectiveMin]
      ),
      this.db.query<ChatEventRow>(
        `SELECT session_id, seq, run_id, message_id, thread_root_id, timestamp, event_json
         FROM cc_chat_events
         WHERE session_id = $1 AND (thread_root_id = $2 OR message_id = $2) AND seq > $3
         ORDER BY seq ASC
         LIMIT 500`,
        [sessionId, rootMessageId, effectiveMin]
      )
    ]);
    const rootRaw = rootRes.rows[0] ? this.rowToEnvelope(rootRes.rows[0]) : null;
    const allRaw = threadRes.rows
      .map((r) => this.rowToEnvelope(r))
      .filter((e): e is HarnessEventEnvelope => Boolean(e))
      .filter((e) => !viewerUserId || isEventVisibleToUser(e, viewerUserId));
    const hydrated = await this.hydrateSenders(rootRaw ? [rootRaw, ...allRaw] : allRaw);
    if (rootRaw) {
      return { rootEvent: hydrated[0] ?? null, events: hydrated.slice(1) };
    }
    return { rootEvent: null, events: hydrated };
  }

  async findMessageById(
    sessionId: string,
    messageId: string
  ): Promise<{
    messageId: string;
    threadRootId: string;
    senderKind?: "user" | "bot";
    senderId?: string;
    senderName?: string;
    content?: string;
  } | null> {
    const res = await this.db.query<ChatEventRow>(
      `SELECT session_id, seq, run_id, message_id, thread_root_id, timestamp, event_json
       FROM cc_chat_events
       WHERE session_id = $1 AND message_id = $2
       LIMIT 1`,
      [sessionId, messageId]
    );
    const row = res.rows[0];
    if (!row) return null;
    const ev = parseJsonValue<HarnessEvent | null>(row.event_json, null);
    const rootId = row.thread_root_id || row.message_id || messageId;
    if (ev && (ev.type === "message.user" || ev.type === "message.completed")) {
      return {
        messageId,
        threadRootId: ev.threadRootId || rootId,
        senderKind: ev.sender?.kind,
        senderId: ev.sender?.id,
        senderName: ev.sender?.name,
        content: ev.content
      };
    }
    return { messageId, threadRootId: rootId };
  }

  private rowToEnvelope(row: ChatEventRow): HarnessEventEnvelope | null {
    const event = parseJsonValue<HarnessEvent | null>(row.event_json, null);
    if (!event) return null;
    return {
      seq: Number(row.seq),
      sessionId: row.session_id,
      runId: row.run_id,
      timestamp: toIso(row.timestamp),
      event
    };
  }

  private async handleCrossInstanceEvent(raw: string): Promise<void> {
    const parsed = parseJsonValue<{ origin?: string; sessionId?: string; seq?: number }>(raw, {});
    if (!parsed.sessionId || typeof parsed.seq !== "number") return;
    if (parsed.origin === this.instanceId) return;
    const channel = `session:${parsed.sessionId}`;
    if (this.bus.listenerCount(channel) === 0) return;

    const res = await this.db.query<ChatEventRow>(
      `SELECT session_id, seq, run_id, message_id, thread_root_id, timestamp, event_json
       FROM cc_chat_events
       WHERE session_id = $1 AND seq = $2
       LIMIT 1`,
      [parsed.sessionId, parsed.seq]
    );
    const row = res.rows[0];
    if (!row) return;
    const env = this.rowToEnvelope(row);
    if (!env) return;
    const [hydrated] = await this.hydrateSenders([env]);
    if (hydrated) {
      this.bus.emit(channel, hydrated);
    }
  }

  private async hydrateSenders(
    envelopes: HarnessEventEnvelope[]
  ): Promise<HarnessEventEnvelope[]> {
    const botIds = new Set<string>();
    const userIds = new Set<string>();
    for (const env of envelopes) {
      if (
        (env.event.type === "message.completed" || env.event.type === "message.user") &&
        env.event.sender?.id
      ) {
        if (env.event.sender.kind === "bot") {
          botIds.add(env.event.sender.id);
        } else if (env.event.sender.kind === "user") {
          userIds.add(env.event.sender.id);
        }
      }
    }
    if (botIds.size === 0 && userIds.size === 0) return envelopes;

    const [botRes, userRes] = await Promise.all([
      botIds.size > 0
        ? this.db.query<
            Pick<BotRow, "id" | "name" | "avatar_kind" | "avatar_preset_id" | "avatar_color" | "avatar_asset_id">
          >(
            `SELECT id, name, avatar_kind, avatar_preset_id, avatar_color, avatar_asset_id
             FROM cc_bots
             WHERE id = ANY($1::text[])`,
            [Array.from(botIds)]
          )
        : Promise.resolve({ rows: [] as Array<Pick<BotRow, "id" | "name" | "avatar_kind" | "avatar_preset_id" | "avatar_color" | "avatar_asset_id">> }),
      userIds.size > 0
        ? this.db.query<{
            id: string;
            display_name: string;
            avatar_kind: string | null;
            avatar_preset_id: string | null;
            avatar_color: string | null;
            avatar_asset_id: string | null;
          }>(
            `SELECT id, display_name, avatar_kind, avatar_preset_id, avatar_color, avatar_asset_id
             FROM cc_users
             WHERE id = ANY($1::text[])`,
            [Array.from(userIds)]
          )
        : Promise.resolve({
            rows: [] as Array<{
              id: string;
              display_name: string;
              avatar_kind: string | null;
              avatar_preset_id: string | null;
              avatar_color: string | null;
              avatar_asset_id: string | null;
            }>
          })
    ]);

    const botMap = new Map(
      botRes.rows.map((b) => [b.id, { name: b.name, avatar: mapBotAvatar(b) }])
    );
    const userMap = new Map(
      userRes.rows.map((u) => [
        u.id,
        {
          name: u.display_name,
          avatar: mapUserAvatar(u)
        }
      ])
    );
    if (botMap.size === 0 && userMap.size === 0) return envelopes;

    return envelopes.map((env) => {
      if (
        (env.event.type === "message.completed" || env.event.type === "message.user") &&
        env.event.sender?.id
      ) {
        if (env.event.sender.kind === "bot") {
          const latest = botMap.get(env.event.sender.id);
          if (latest) {
            return {
              ...env,
              event: {
                ...env.event,
                sender: {
                  ...env.event.sender,
                  name: latest.name,
                  avatar: latest.avatar
                }
              }
            };
          }
        } else if (env.event.sender.kind === "user") {
          const latestUser = userMap.get(env.event.sender.id);
          if (latestUser) {
            const { avatar: _dropped, ...restSender } = env.event.sender;
            return {
              ...env,
              event: {
                ...env.event,
                sender: {
                  ...restSender,
                  name: latestUser.name || restSender.name,
                  ...(latestUser.avatar ? { avatar: latestUser.avatar } : {})
                }
              }
            };
          }
        }
      }
      return env;
    });
  }
}
