import { EventEmitter } from "node:events";
import {
  extractMentionedNames,
  isExcludedLibraryFilePath,
  isFinalArtifact,
  MENTION_ALL_NAME,
  type ChatNotificationEvent,
  type ChatNotificationKind,
  type HarnessEvent,
  type HarnessEventEnvelope
} from "@tracking-harness/protocol";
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
 * 提取单条云端聊天事件对外可检索文本（仅包含用户可见消息正文、已发附件名称与终稿结构化产物），
 * 排除思考过程（reasoning）、内部文件路径、工具日志与过程草稿。
 * @author ding.shichen
 */
export function extractChatEventSearchText(event: HarnessEvent): string | null {
  if (event.type === "message.user" || event.type === "message.completed") {
    const content = event.content.trim();
    const attachmentNames = (event.attachments ?? [])
      .map((att) => att.name.trim())
      .filter(Boolean)
      .join(" ");
    const combined = [content, attachmentNames].filter(Boolean).join("\n").trim();
    return combined || null;
  }
  if (event.type === "artifact.emitted") {
    if (!isFinalArtifact(event.artifact)) return null;
    if (event.artifact.filePath && isExcludedLibraryFilePath(event.artifact.filePath)) {
      return null;
    }
    const title = event.artifact.title.trim();
    const content = event.artifact.content.trim();
    const combined = [title, content].filter(Boolean).join("\n").trim();
    return combined || null;
  }
  return null;
}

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
  private userNotificationSubscriberCount = 0;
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
    this.userNotificationSubscriberCount = 0;
  }

  /**
   * 订阅组织内当前用户的跨会话实时聊天通知（新消息、被点名、Bot 回复/跟进结果）。
   * @author ding.shichen
   */
  subscribeUserNotifications(
    orgId: string,
    userId: string,
    listener: (event: ChatNotificationEvent) => void
  ): () => void {
    const channel = `user-notify:${orgId}:${userId}`;
    let active = true;
    const handler = (event: ChatNotificationEvent) => {
      if (!active) return;
      listener(event);
    };
    this.bus.on(channel, handler);
    this.userNotificationSubscriberCount += 1;
    return () => {
      if (!active) return;
      active = false;
      this.bus.off(channel, handler);
      this.userNotificationSubscriberCount = Math.max(0, this.userNotificationSubscriberCount - 1);
    };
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

    const eventType = event.type;
    const searchText = extractChatEventSearchText(event);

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
        `INSERT INTO cc_chat_events (
           session_id, seq, run_id, message_id, thread_root_id, event_type, search_text, timestamp, event_json
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::jsonb)`,
        [
          sessionId,
          nextSeq,
          runId,
          msgId ?? null,
          threadRootId ?? null,
          eventType,
          searchText,
          now,
          JSON.stringify(event)
        ]
      );

      if (options?.markUnreadForUsers !== false) {
        if (options?.senderUserId) {
          await tx.query(
            `UPDATE cc_session_participants
             SET is_unread = TRUE, is_hidden = FALSE
             WHERE session_id = $1
               AND participant_type = 'user'
               AND participant_id <> $2
               AND (is_unread IS DISTINCT FROM TRUE OR is_hidden IS DISTINCT FROM FALSE)`,
            [sessionId, options.senderUserId]
          );
        } else if (
          event.type === "bot.attention.requested" &&
          event.attention.recipientUserId
        ) {
          await tx.query(
            `UPDATE cc_session_participants
             SET is_unread = TRUE
             WHERE session_id = $1
               AND participant_type = 'user'
               AND participant_id = $2
               AND is_unread IS DISTINCT FROM TRUE`,
            [sessionId, event.attention.recipientUserId]
          );
        } else if (event.type === "message.completed" || event.type === "bot.attention.requested") {
          await tx.query(
            `UPDATE cc_session_participants
             SET is_unread = TRUE
             WHERE session_id = $1
               AND participant_type = 'user'
               AND is_unread IS DISTINCT FROM TRUE`,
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

    if (this.userNotificationSubscriberCount > 0) {
      await this.emitUserNotificationsForEnvelope(finalEnv).catch(() => {});
    }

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

  /**
   * 按序号升序分页读取会话中对指定用户可见的全部事件（尊重单方历史清空水位，避免截断长对话）。
   * @author ding.shichen
   */
  async readAllVisible(
    sessionId: string,
    viewerUserId?: string,
    minExclusiveSeq = 0,
    batchSize = 1000
  ): Promise<HarnessEventEnvelope[]> {
    const safeBatch = Math.min(1000, Math.max(1, Math.floor(batchSize)));
    let cursorSeq = Math.max(0, Math.floor(minExclusiveSeq));
    const collected: HarnessEventEnvelope[] = [];

    while (true) {
      const res = await this.db.query<ChatEventRow>(
        `SELECT session_id, seq, run_id, message_id, thread_root_id, timestamp, event_json
         FROM cc_chat_events
         WHERE session_id = $1 AND seq > $2
         ORDER BY seq ASC
         LIMIT $3`,
        [sessionId, cursorSeq, safeBatch]
      );
      if (res.rows.length === 0) {
        break;
      }
      for (const row of res.rows) {
        const env = this.rowToEnvelope(row);
        if (!env) continue;
        if (!viewerUserId || isEventVisibleToUser(env, viewerUserId)) {
          collected.push(env);
        }
      }
      const lastSeq = Number(res.rows[res.rows.length - 1]!.seq);
      if (!Number.isFinite(lastSeq) || lastSeq <= cursorSeq || res.rows.length < safeBatch) {
        break;
      }
      cursorSeq = lastSeq;
    }

    return this.hydrateSenders(collected);
  }

  /**
   * 按需读取会话中涉及文件或附件引用的可见事件（bot.file.produced 与携带 attachments 的消息），
   * 避免普通文本消息超过单次分页上限时截断文件归属与校验记录。
   * @author ding.shichen
   */
  async readFileReferenceEvents(
    sessionId: string,
    viewerUserId?: string,
    minExclusiveSeq = 0
  ): Promise<HarnessEventEnvelope[]> {
    const effectiveMin = Math.max(0, minExclusiveSeq);
    const res = await this.db.query<ChatEventRow>(
      `SELECT session_id, seq, run_id, message_id, thread_root_id, timestamp, event_json
       FROM cc_chat_events
       WHERE session_id = $1
         AND seq > $2
         AND (
           event_json->>'type' = 'bot.file.produced'
           OR (
             event_json->>'type' IN ('message.user', 'message.completed')
             AND CASE
               WHEN jsonb_typeof(event_json->'attachments') = 'array'
               THEN jsonb_array_length(event_json->'attachments') > 0
               ELSE FALSE
             END
           )
         )
       ORDER BY seq ASC`,
      [sessionId, effectiveMin]
    );
    return res.rows
      .map((r) => this.rowToEnvelope(r))
      .filter((e): e is HarnessEventEnvelope => Boolean(e))
      .filter((e) => !viewerUserId || isEventVisibleToUser(e, viewerUserId));
  }

  async readRecent(
    sessionId: string,
    limit = 200,
    viewerUserId?: string,
    minExclusiveSeq = 0,
    includeSeq?: number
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
    let hasMore = res.rows.length > safeLimit;
    let rows = res.rows.slice(0, safeLimit).reverse();

    if (
      includeSeq !== undefined &&
      Number.isFinite(includeSeq) &&
      includeSeq > effectiveMin &&
      hasMore &&
      rows.length > 0
    ) {
      const oldestRecentSeq = Number(rows[0]!.seq);
      const newestRecentSeq = Number(rows[rows.length - 1]!.seq);
      if (oldestRecentSeq > includeSeq) {
        const windowAfterSeq = Math.max(effectiveMin, Math.floor(includeSeq) - 81);
        const spanToLatest = newestRecentSeq - windowAfterSeq;
        const fetchLimit = spanToLatest <= 1000 ? 1000 : Math.min(1000, Math.max(safeLimit, 400));
        const targetRes = await this.db.query<ChatEventRow>(
          `SELECT session_id, seq, run_id, message_id, thread_root_id, timestamp, event_json
           FROM cc_chat_events
           WHERE session_id = $1 AND seq > $2
           ORDER BY seq ASC
           LIMIT $3`,
          [sessionId, windowAfterSeq, fetchLimit]
        );
        if (targetRes.rows.length > 0) {
          rows = targetRes.rows;
          hasMore = windowAfterSeq > effectiveMin;
        }
      }
    }

    const raw = rows
      .map((r) => this.rowToEnvelope(r))
      .filter((e): e is HarnessEventEnvelope => Boolean(e))
      .filter((e) => !viewerUserId || isEventVisibleToUser(e, viewerUserId));
    return { events: await this.hydrateSenders(raw), hasMore };
  }

  /**
   * 按可检索事件正文与已发附件名称检索云端聊天历史，严格遵守单方历史清空水位与可见性隔离。
   * @author ding.shichen
   */
  async searchEvents(input: {
    sessionIds: readonly string[];
    eventTypes: readonly string[];
    terms: readonly string[];
    viewerUserId: string;
    limit?: number;
  }): Promise<HarnessEventEnvelope[]> {
    const cleanSessionIds = Array.from(new Set(input.sessionIds.map((s) => s.trim()).filter(Boolean)));
    const cleanEventTypes = Array.from(new Set(input.eventTypes.map((s) => s.trim()).filter(Boolean)));
    const cleanTerms = Array.from(new Set(input.terms.map((s) => s.trim()).filter(Boolean))).slice(
      0,
      12
    );
    if (cleanSessionIds.length === 0 || cleanEventTypes.length === 0 || cleanTerms.length === 0) {
      return [];
    }

    const safeLimit = Math.min(1000, Math.max(1, input.limit ?? 500));
    const values: unknown[] = [cleanSessionIds, input.viewerUserId, cleanEventTypes];
    const termClauses: string[] = [];
    for (const term of cleanTerms) {
      values.push(term);
      termClauses.push(`STRPOS(LOWER(e.search_text), LOWER($${values.length})) > 0`);
    }
    values.push(safeLimit);
    const limitParamIdx = values.length;

    const res = await this.db.query<ChatEventRow>(
      `SELECT e.session_id, e.seq, e.run_id, e.message_id, e.thread_root_id, e.timestamp, e.event_json
       FROM cc_chat_events e
       JOIN cc_session_participants p
         ON p.session_id = e.session_id
        AND p.participant_type = 'user'
        AND p.participant_id = $2
       WHERE e.session_id = ANY($1::text[])
         AND p.is_hidden = FALSE
         AND e.search_text IS NOT NULL
         AND e.event_type = ANY($3::text[])
         AND e.seq > COALESCE(p.cleared_before_seq, 0)
         AND ${termClauses.join(" AND ")}
       ORDER BY e.timestamp DESC, e.seq DESC
       LIMIT $${limitParamIdx}`,
      values
    );

    const raw = res.rows
      .map((r) => this.rowToEnvelope(r))
      .filter((e): e is HarnessEventEnvelope => Boolean(e))
      .filter((e) => isEventVisibleToUser(e, input.viewerUserId));
    return this.hydrateSenders(raw);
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
    const hasSessionListener = this.bus.listenerCount(channel) > 0;
    const hasNotifyListener = this.userNotificationSubscriberCount > 0;
    if (!hasSessionListener && !hasNotifyListener) return;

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
    if (!hydrated) return;
    if (hasSessionListener) {
      this.bus.emit(channel, hydrated);
    }
    if (hasNotifyListener) {
      await this.emitUserNotificationsForEnvelope(hydrated).catch(() => {});
    }
  }

  private async emitUserNotificationsForEnvelope(env: HarnessEventEnvelope): Promise<void> {
    const ev = env.event;
    if (
      ev.type !== "message.user" &&
      ev.type !== "message.completed" &&
      ev.type !== "bot.attention.requested"
    ) {
      return;
    }
    if (ev.type === "message.user" && ev.sender?.kind !== "user") {
      return;
    }
    if (ev.type === "message.completed" && ev.sender?.kind !== "bot") {
      return;
    }

    const sessRes = await this.db.query<{
      id: string;
      org_id: string;
      owner_user_id: string;
      title: string;
      kind: "direct" | "bot_dm" | "user_dm" | "group";
      bot_id: string | null;
    }>(
      "SELECT id, org_id, owner_user_id, title, kind, bot_id FROM cc_cloud_sessions WHERE id = $1 LIMIT 1",
      [env.sessionId]
    );
    const session = sessRes.rows[0];
    if (
      !session ||
      (session.kind !== "bot_dm" && session.kind !== "user_dm" && session.kind !== "group")
    ) {
      return;
    }

    const partRes = await this.db.query<{
      participant_type: "user" | "bot";
      participant_id: string;
      is_muted: boolean;
      user_name: string | null;
      bot_name: string | null;
    }>(
      `SELECT p.participant_type, p.participant_id, p.is_muted,
              u.display_name AS user_name, b.name AS bot_name
       FROM cc_session_participants p
       LEFT JOIN cc_users u ON p.participant_type = 'user' AND u.id = p.participant_id
       LEFT JOIN cc_bots b ON p.participant_type = 'bot' AND b.id = p.participant_id
       WHERE p.session_id = $1`,
      [session.id]
    );

    const userParticipants = partRes.rows
      .filter((r) => r.participant_type === "user")
      .map((r) => ({
        userId: r.participant_id,
        displayName: r.user_name || "",
        isMuted: Boolean(r.is_muted)
      }));

    if (session.kind === "bot_dm" && userParticipants.length === 0 && session.owner_user_id) {
      userParticipants.push({
        userId: session.owner_user_id,
        displayName: "",
        isMuted: false
      });
    }
    if (userParticipants.length === 0) return;

    const allParticipantNames = partRes.rows
      .map((r) => (r.participant_type === "user" ? r.user_name : r.bot_name))
      .filter((name): name is string => Boolean(name && name.trim()));

    const emitToUser = (
      userId: string,
      payload: Omit<ChatNotificationEvent, "id" | "sessionId" | "sessionKind" | "seq" | "timestamp">
    ) => {
      const channel = `user-notify:${session.org_id}:${userId}`;
      if (this.bus.listenerCount(channel) === 0) return;
      const eventPayload: ChatNotificationEvent = {
        id: `${env.sessionId}:${env.seq}`,
        sessionId: env.sessionId,
        sessionKind: session.kind as "bot_dm" | "user_dm" | "group",
        seq: env.seq,
        timestamp: env.timestamp,
        ...payload
      };
      this.bus.emit(channel, eventPayload);
    };

    if (ev.type === "message.user") {
      if (session.kind !== "group" && session.kind !== "user_dm") return;
      const senderId = ev.sender?.id || "";
      if (!senderId) return;
      const senderName = ev.sender?.name || "成员";
      const mentioned =
        session.kind === "group"
          ? extractMentionedNames(ev.content, allParticipantNames)
          : new Set<string>();
      const mentionAll = mentioned.has(MENTION_ALL_NAME);
      const sessionTitle =
        session.kind === "user_dm" ? senderName : session.title || "群聊";

      for (const recipient of userParticipants) {
        if (recipient.userId === senderId) continue;
        const isMentioned =
          session.kind === "group" &&
          (mentionAll ||
            (Boolean(recipient.displayName.trim()) &&
              mentioned.has(recipient.displayName.trim().toLowerCase())));
        const kind: ChatNotificationKind =
          session.kind === "user_dm"
            ? "user_dm_message"
            : isMentioned
              ? "group_mention"
              : "group_message";
        emitToUser(recipient.userId, {
          sessionTitle,
          kind,
          senderKind: "user",
          senderId,
          senderName,
          mentioned: isMentioned,
          isMuted: recipient.isMuted
        });
      }
      return;
    }

    if (ev.type === "message.completed") {
      if (session.kind !== "bot_dm" && session.kind !== "group") return;
      const senderId = ev.sender?.id || session.bot_id || "bot";
      const senderName = ev.sender?.name || session.title || "Bot";
      const mentioned =
        session.kind === "group"
          ? extractMentionedNames(ev.content, allParticipantNames)
          : new Set<string>();
      const mentionAll = mentioned.has(MENTION_ALL_NAME);
      const sessionTitle =
        session.kind === "bot_dm" ? senderName : session.title || "群聊";

      for (const recipient of userParticipants) {
        const isMentioned =
          session.kind === "group" &&
          (mentionAll ||
            (Boolean(recipient.displayName.trim()) &&
              mentioned.has(recipient.displayName.trim().toLowerCase())));
        const kind: ChatNotificationKind = isMentioned
          ? "group_mention"
          : ev.ticketId
            ? "bot_result"
            : "bot_reply";
        emitToUser(recipient.userId, {
          sessionTitle,
          kind,
          senderKind: "bot",
          senderId,
          senderName,
          mentioned: isMentioned,
          isMuted: recipient.isMuted
        });
      }
      return;
    }

    if (ev.type === "bot.attention.requested") {
      if (session.kind !== "bot_dm" && session.kind !== "group") return;
      const targetUserId = ev.attention.recipientUserId;
      const senderName = ev.attention.botName || session.title || "Bot";
      const sessionTitle =
        session.kind === "bot_dm" ? senderName : session.title || "群聊";
      for (const recipient of userParticipants) {
        if (targetUserId && recipient.userId !== targetUserId) continue;
        emitToUser(recipient.userId, {
          sessionTitle,
          kind: "bot_result",
          senderKind: "bot",
          senderId: ev.attention.botId,
          senderName,
          mentioned: false,
          isMuted: recipient.isMuted
        });
      }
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
