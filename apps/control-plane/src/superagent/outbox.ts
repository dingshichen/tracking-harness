import type {
  ChannelRef,
  OutboundMessage,
  Outbox,
  ReplyStatus,
  TxRepositories
} from "@tracking-harness/superagent-core";
import type { ControlPlaneDatabase } from "../db/client.js";
import { parseJsonValue } from "../chat/types.js";
import type { SuperagentEffectsQueue } from "./effects.js";
import { extractQueryable } from "./pg-repositories.js";
import { LaterError, type OutboxRow } from "./types.js";

/**
 * 持久化 Outbox 与同 Ticket 同渠道保序发送器（对齐 dsh-superagent docs/003 Channel failure 规则）。
 * @author ding.shichen
 */
export type OutboxChannelDeliverer = (input: {
  botId: string;
  outboxId: string;
  channel: ChannelRef;
  kind: "acknowledgement" | "reply" | "attention" | "notice";
  text: string;
  ticketId?: string;
  attentionId?: string;
  question?: string;
}) => Promise<{ ok: true } | { ok: false; permanent: boolean; reason: string }>;

/** Outbox 投递与同会话保序等待共享的最大重试上限，确保保序等待与 effect 终结一致。 */
export const OUTBOX_MAX_ATTEMPTS = 5;

export class SuperagentOutboxService {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly effects: SuperagentEffectsQueue,
    private readonly deliver: OutboxChannelDeliverer
  ) {}

  forBot(botId: string): Outbox {
    return {
      send: async (tx: TxRepositories, message: OutboundMessage) => {
        const q = extractQueryable(tx, this.db);
        const orderKey = message.ticketId ? `${message.ticketId}::${message.channel.thread}` : null;
        const res = await q.query<{ id: string }>(
          `INSERT INTO sa_outbox (
             id, bot_id, ticket_id, channel, kind, text, attention_id, question, status, order_key
           ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, 'pending', $9)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [
            message.id,
            botId,
            message.ticketId ?? null,
            JSON.stringify(message.channel),
            message.kind,
            message.text,
            message.attentionId ?? null,
            message.question ?? null,
            orderKey
          ]
        );
        if (res.rows[0]) {
          await this.effects.enqueue(q, botId, "reply", message.id, { outboxId: message.id });
        }
      },
      status: async (tx: TxRepositories, id: string): Promise<ReplyStatus | undefined> => {
        const q = extractQueryable(tx, this.db);
        const res = await q.query<{ status: ReplyStatus }>(
          "SELECT status FROM sa_outbox WHERE id = $1 AND bot_id = $2 LIMIT 1",
          [id, botId]
        );
        return res.rows[0]?.status;
      },
      withdraw: async (tx: TxRepositories, id: string) => {
        const q = extractQueryable(tx, this.db);
        await q.query(
          `UPDATE sa_outbox
           SET status = 'dropped', dropped_reason = 'withdrawn'
           WHERE id = $1 AND bot_id = $2 AND status = 'pending'`,
          [id, botId]
        );
        await this.effects.remove(q, botId, "reply", id);
      }
    };
  }

  async dispatchOutboxItem(botId: string, outboxId: string): Promise<void> {
    const res = await this.db.query<OutboxRow>(
      "SELECT * FROM sa_outbox WHERE id = $1 AND bot_id = $2 LIMIT 1",
      [outboxId, botId]
    );
    const row = res.rows[0];
    if (!row || row.status !== "pending") return;

    // 同一 Ticket 同一会话保序：基于单调递增 seq（避免同事务 NOW() 相等致乱序）等待更早且未耗尽重试的 pending 消息 (@author ding.shichen)
    if (row.order_key) {
      const rowSeq = row.seq !== undefined && row.seq !== null ? Number(row.seq) : null;
      const earlier =
        rowSeq !== null && Number.isFinite(rowSeq)
          ? await this.db.query<{ id: string }>(
              `SELECT id FROM sa_outbox
               WHERE bot_id = $1 AND order_key = $2 AND status = 'pending'
                 AND attempts < $3
                 AND seq < $4
                 AND id <> $5
               LIMIT 1`,
              [botId, row.order_key, OUTBOX_MAX_ATTEMPTS, rowSeq, row.id]
            )
          : await this.db.query<{ id: string }>(
              `SELECT id FROM sa_outbox
               WHERE bot_id = $1 AND order_key = $2 AND status = 'pending'
                 AND attempts < $3
                 AND created_at < $4
                 AND id <> $5
               LIMIT 1`,
              [botId, row.order_key, OUTBOX_MAX_ATTEMPTS, row.created_at, row.id]
            );
      if (earlier.rows[0]) {
        throw new LaterError(1_000, "Waiting for earlier outbox message in same conversation");
      }
    }

    const channel = parseJsonValue<ChannelRef>(row.channel, {
      source: "chat",
      thread: "",
      address: {}
    });

    const outcome = await this.deliver({
      botId,
      outboxId: row.id,
      channel,
      kind: row.kind,
      text: row.text,
      ...(row.ticket_id ? { ticketId: row.ticket_id } : {}),
      ...(row.attention_id ? { attentionId: row.attention_id } : {}),
      ...(row.question ? { question: row.question } : {})
    });

    if (outcome.ok) {
      await this.db.query(
        "UPDATE sa_outbox SET status = 'sent', sent_at = NOW() WHERE id = $1 AND status = 'pending'",
        [row.id]
      );
      return;
    }

    if (outcome.permanent) {
      await this.db.query(
        "UPDATE sa_outbox SET status = 'dropped', dropped_reason = $2 WHERE id = $1 AND status = 'pending'",
        [row.id, outcome.reason.slice(0, 300)]
      );
      return;
    }

    await this.db.query(
      "UPDATE sa_outbox SET attempts = attempts + 1 WHERE id = $1",
      [row.id]
    );
    throw new Error(outcome.reason);
  }

  /**
   * 当 reply effect 重试次数耗尽时终结 Outbox 记录状态为 dropped，避免消息永久滞留 pending 阻塞后续投递。
   * @author ding.shichen
   */
  async markExhausted(botId: string, outboxId: string, reason: string): Promise<void> {
    await this.db.query(
      `UPDATE sa_outbox
       SET status = 'dropped',
           dropped_reason = $3
       WHERE id = $1 AND bot_id = $2 AND status = 'pending'`,
      [outboxId, botId, (reason || "delivery retries exhausted").slice(0, 300)]
    );
  }
}
