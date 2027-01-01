import {
  latestAssignment,
  liveTicket,
  sanitizeShortName,
  threadKey as formatThreadKey,
  type Assignment,
  type ChannelRef,
  type Decision,
  type Follow,
  type Mandate,
  type Repositories,
  type Thread,
  type Ticket,
  type TicketInput,
  type Trigger,
  type TriggerDisposition,
  type TxRepositories
} from "@tracking-harness/superagent-core";
import type { ControlPlaneDatabase, PgQueryable } from "../db/client.js";
import { toIso } from "../errors.js";
import { parseJsonValue } from "../chat/types.js";

/**
 * 基于 PostgreSQL 的 Super-agent 事务仓库：
 * - 单命令单事务，事务内对读取的 Thread / Ticket 行加 `FOR UPDATE` 锁，保证跨实例同话题/同工单串行一致；
 * - 将 `sa_subscriptions` 与 `sa_assignments` 规范化存储并与领域聚合模型无缝互转。
 * @author ding.shichen
 */
export interface PgTxRepositories extends TxRepositories {
  readonly queryable: PgQueryable;
  readonly botId: string;
}

interface TriggerRow extends Record<string, unknown> {
  id: string;
  value: unknown;
  disposition: unknown;
}

interface ThreadRow extends Record<string, unknown> {
  bot_id: string;
  thread_key: string;
  pending: string[];
  evaluating: unknown;
  correlated: string[];
  meta: unknown;
  last_at: unknown;
  created_at: unknown;
}

interface SubscriptionRow extends Record<string, unknown> {
  thread_key: string;
  ticket_id: string;
  context: boolean;
  bound: boolean;
}

export interface TicketRow extends Record<string, unknown> {
  id: string;
  bot_id: string;
  title: string;
  short_name: string;
  decision_id: string;
  mandate: unknown;
  channels: unknown;
  attention: unknown;
  ended: unknown;
  execution: unknown;
  delivery_error: unknown;
  follows: unknown;
  answers: unknown;
  origin: unknown;
  inputs: unknown;
  undelivered: string[];
  created_at: unknown;
  updated_at: unknown;
}

interface AssignmentRow extends Record<string, unknown> {
  id: string;
  ticket_id: string;
  seq: number;
  state: "pending" | "running" | "ended";
  report: unknown;
  delivered_at: unknown;
  idle_at: unknown;
  created_at: unknown;
  started_at: unknown;
  ended_at: unknown;
  ended_reason: string | null;
}

interface DecisionRow extends Record<string, unknown> {
  id: string;
  value: unknown;
}

function parseThreadRef(k: string): { source: string; id: string } {
  const idx = k.indexOf(":");
  if (idx < 0) return { source: "chat", id: k };
  return { source: k.slice(0, idx), id: k.slice(idx + 1) };
}

function mapAssignmentRow(r: AssignmentRow): Assignment {
  const report = parseJsonValue<Assignment["report"] | null>(r.report, null);
  return {
    id: r.id,
    state: r.state,
    createdAt: toIso(r.created_at),
    ...(r.started_at ? { startedAt: toIso(r.started_at) } : {}),
    ...(r.ended_at ? { endedAt: toIso(r.ended_at) } : {}),
    ...(r.ended_reason ? { endedReason: r.ended_reason } : {}),
    ...(report ? { report } : {}),
    ...(r.delivered_at ? { deliveredAt: toIso(r.delivered_at) } : {}),
    ...(r.idle_at ? { idleAt: toIso(r.idle_at) } : {})
  };
}

interface AssignmentSnapshot {
  seq: number;
  state: Assignment["state"];
  reportJson: string | null;
  deliveredAt: string | null;
  idleAt: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  endedReason: string | null;
}

function toAssignmentSnapshot(a: Assignment, seq: number): AssignmentSnapshot {
  return {
    seq,
    state: a.state,
    reportJson: a.report ? JSON.stringify(a.report) : null,
    deliveredAt: a.deliveredAt ?? null,
    idleAt: a.idleAt ?? null,
    createdAt: a.createdAt,
    startedAt: a.startedAt ?? null,
    endedAt: a.endedAt ?? null,
    endedReason: a.endedReason ?? null
  };
}

function isSameAssignmentSnapshot(a: AssignmentSnapshot, b: AssignmentSnapshot): boolean {
  return (
    a.seq === b.seq &&
    a.state === b.state &&
    a.reportJson === b.reportJson &&
    a.deliveredAt === b.deliveredAt &&
    a.idleAt === b.idleAt &&
    a.createdAt === b.createdAt &&
    a.startedAt === b.startedAt &&
    a.endedAt === b.endedAt &&
    a.endedReason === b.endedReason
  );
}

/**
 * 批量水合工单列表及其派工记录（单次 `ANY($1::text[])` 查全批派工），供仓储与编排器共用。
 * @author ding.shichen
 */
export async function hydrateTickets(
  q: PgQueryable,
  rows: TicketRow[],
  loadedAssignments?: Map<string, Map<string, AssignmentSnapshot>>
): Promise<Ticket[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const asgRes = await q.query<AssignmentRow>(
    `SELECT * FROM sa_assignments WHERE ticket_id = ANY($1::text[]) ORDER BY seq ASC`,
    [ids]
  );
  const asgByTicket = new Map<string, Assignment[]>();
  const snapByTicket = loadedAssignments ? new Map<string, Map<string, AssignmentSnapshot>>() : null;
  for (const r of asgRes.rows) {
    const mapped = mapAssignmentRow(r);
    const list = asgByTicket.get(r.ticket_id) ?? [];
    list.push(mapped);
    asgByTicket.set(r.ticket_id, list);
    if (snapByTicket) {
      let snaps = snapByTicket.get(r.ticket_id);
      if (!snaps) {
        snaps = new Map<string, AssignmentSnapshot>();
        snapByTicket.set(r.ticket_id, snaps);
      }
      snaps.set(mapped.id, toAssignmentSnapshot(mapped, r.seq));
    }
  }

  return rows.map((r) => {
    if (loadedAssignments) {
      loadedAssignments.set(r.id, snapByTicket?.get(r.id) ?? new Map<string, AssignmentSnapshot>());
    }
    const attention = parseJsonValue<Ticket["attention"] | null>(r.attention, null);
    const ended = parseJsonValue<Ticket["ended"] | null>(r.ended, null);
    const execution = parseJsonValue<Ticket["execution"] | null>(r.execution, null);
    const delivery = parseJsonValue<Ticket["delivery"] | null>(r.delivery_error, null);
    const follows = parseJsonValue<Follow[] | null>(r.follows, null);
    const answers = parseJsonValue<string[] | null>(r.answers, null);
    return {
      id: r.id,
      title: r.title,
      decisionId: r.decision_id,
      mandate: parseJsonValue<Mandate>(r.mandate, {
        strength: "explicit",
        policyVersion: "v1",
        basis: { via: "addressed", addressed: "direct" },
        actor: { source: "chat", id: "" },
        scope: r.title
      }),
      channels: parseJsonValue<ChannelRef[]>(r.channels, []),
      ...(attention ? { attention } : {}),
      ...(ended ? { ended } : {}),
      ...(execution ? { execution } : {}),
      ...(delivery ? { delivery } : {}),
      ...(follows?.length ? { follows } : {}),
      ...(answers?.length ? { answers } : {}),
      origin: parseJsonValue<Ticket["origin"]>(r.origin, { triggerId: "", triggerIds: [] }),
      inputs: parseJsonValue<TicketInput[]>(r.inputs, []),
      undelivered: Array.isArray(r.undelivered) ? [...r.undelivered] : [],
      assignments: asgByTicket.get(r.id) ?? [],
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at)
    };
  });
}

async function hydrateThreads(
  q: PgQueryable,
  botId: string,
  rows: ThreadRow[]
): Promise<Thread[]> {
  if (rows.length === 0) return [];
  const keys = rows.map((r) => r.thread_key);
  const subRes = await q.query<SubscriptionRow>(
    `SELECT thread_key, ticket_id, context, bound
     FROM sa_subscriptions
     WHERE bot_id = $1 AND thread_key = ANY($2::text[])
     ORDER BY created_at ASC`,
    [botId, keys]
  );
  const subByThread = new Map<string, { subs: string[]; ctx: string[] }>();
  for (const s of subRes.rows) {
    const entry = subByThread.get(s.thread_key) ?? { subs: [], ctx: [] };
    entry.subs.push(s.ticket_id);
    if (s.context) entry.ctx.push(s.ticket_id);
    subByThread.set(s.thread_key, entry);
  }

  return rows.map((r) => {
    const sub = subByThread.get(r.thread_key) ?? { subs: [], ctx: [] };
    const evaluating = parseJsonValue<Thread["evaluating"] | null>(r.evaluating, null);
    return {
      key: r.thread_key,
      ref: parseThreadRef(r.thread_key),
      createdAt: toIso(r.created_at),
      ...(r.last_at ? { lastAt: toIso(r.last_at) } : {}),
      subscriptions: sub.subs,
      ...(sub.ctx.length ? { context: sub.ctx } : {}),
      correlated: Array.isArray(r.correlated) ? [...r.correlated] : [],
      pending: Array.isArray(r.pending) ? [...r.pending] : [],
      ...(evaluating ? { evaluating } : {}),
      meta: parseJsonValue<Record<string, unknown>>(r.meta, {})
    };
  });
}

function createScopedTx(q: PgQueryable, botId: string, inTx: boolean): PgTxRepositories {
  const lock = inTx ? " FOR UPDATE" : "";
  // 事务作用域内记录已水合工单的派工值快照，保存时仅写入新增或字段发生变化的派工
  const loadedAssignments = inTx ? new Map<string, Map<string, AssignmentSnapshot>>() : undefined;

  async function upsertAssignments(
    ticketId: string,
    entries: Array<{ id: string; snap: AssignmentSnapshot }>
  ): Promise<void> {
    if (entries.length === 0) return;
    if (entries.length === 1) {
      const { id, snap } = entries[0]!;
      await q.query(
        `INSERT INTO sa_assignments (
           id, ticket_id, seq, state, report, delivered_at, idle_at,
           created_at, started_at, ended_at, ended_reason
         ) VALUES (
           $1, $2, $3, $4, $5::jsonb, $6::timestamptz, $7::timestamptz,
           $8::timestamptz, $9::timestamptz, $10::timestamptz, $11
         )
         ON CONFLICT (id) DO UPDATE SET
           seq = EXCLUDED.seq,
           state = EXCLUDED.state,
           report = EXCLUDED.report,
           delivered_at = EXCLUDED.delivered_at,
           idle_at = EXCLUDED.idle_at,
           started_at = EXCLUDED.started_at,
           ended_at = EXCLUDED.ended_at,
           ended_reason = EXCLUDED.ended_reason
         WHERE sa_assignments.seq IS DISTINCT FROM EXCLUDED.seq
            OR sa_assignments.state IS DISTINCT FROM EXCLUDED.state
            OR sa_assignments.report IS DISTINCT FROM EXCLUDED.report
            OR sa_assignments.delivered_at IS DISTINCT FROM EXCLUDED.delivered_at
            OR sa_assignments.idle_at IS DISTINCT FROM EXCLUDED.idle_at
            OR sa_assignments.started_at IS DISTINCT FROM EXCLUDED.started_at
            OR sa_assignments.ended_at IS DISTINCT FROM EXCLUDED.ended_at
            OR sa_assignments.ended_reason IS DISTINCT FROM EXCLUDED.ended_reason`,
        [
          id,
          ticketId,
          snap.seq,
          snap.state,
          snap.reportJson,
          snap.deliveredAt,
          snap.idleAt,
          snap.createdAt,
          snap.startedAt,
          snap.endedAt,
          snap.endedReason
        ]
      );
      return;
    }

    const ids: string[] = [];
    const ticketIds: string[] = [];
    const seqs: number[] = [];
    const states: string[] = [];
    const reports: Array<string | null> = [];
    const deliveredAts: Array<string | null> = [];
    const idleAts: Array<string | null> = [];
    const createdAts: string[] = [];
    const startedAts: Array<string | null> = [];
    const endedAts: Array<string | null> = [];
    const endedReasons: Array<string | null> = [];

    for (const { id, snap } of entries) {
      ids.push(id);
      ticketIds.push(ticketId);
      seqs.push(snap.seq);
      states.push(snap.state);
      reports.push(snap.reportJson);
      deliveredAts.push(snap.deliveredAt);
      idleAts.push(snap.idleAt);
      createdAts.push(snap.createdAt);
      startedAts.push(snap.startedAt);
      endedAts.push(snap.endedAt);
      endedReasons.push(snap.endedReason);
    }

    await q.query(
      `INSERT INTO sa_assignments (
         id, ticket_id, seq, state, report, delivered_at, idle_at,
         created_at, started_at, ended_at, ended_reason
       )
       SELECT * FROM UNNEST(
         $1::text[], $2::text[], $3::int[], $4::text[], $5::jsonb[],
         $6::timestamptz[], $7::timestamptz[], $8::timestamptz[],
         $9::timestamptz[], $10::timestamptz[], $11::text[]
       )
       ON CONFLICT (id) DO UPDATE SET
         seq = EXCLUDED.seq,
         state = EXCLUDED.state,
         report = EXCLUDED.report,
         delivered_at = EXCLUDED.delivered_at,
         idle_at = EXCLUDED.idle_at,
         started_at = EXCLUDED.started_at,
         ended_at = EXCLUDED.ended_at,
         ended_reason = EXCLUDED.ended_reason
       WHERE sa_assignments.seq IS DISTINCT FROM EXCLUDED.seq
          OR sa_assignments.state IS DISTINCT FROM EXCLUDED.state
          OR sa_assignments.report IS DISTINCT FROM EXCLUDED.report
          OR sa_assignments.delivered_at IS DISTINCT FROM EXCLUDED.delivered_at
          OR sa_assignments.idle_at IS DISTINCT FROM EXCLUDED.idle_at
          OR sa_assignments.started_at IS DISTINCT FROM EXCLUDED.started_at
          OR sa_assignments.ended_at IS DISTINCT FROM EXCLUDED.ended_at
          OR sa_assignments.ended_reason IS DISTINCT FROM EXCLUDED.ended_reason`,
      [
        ids,
        ticketIds,
        seqs,
        states,
        reports,
        deliveredAts,
        idleAts,
        createdAts,
        startedAts,
        endedAts,
        endedReasons
      ]
    );
  }

  return {
    queryable: q,
    botId,
    triggers: {
      get: async (id) => {
        const res = await q.query<TriggerRow>(
          `SELECT id, value, disposition FROM sa_triggers WHERE id = $1 AND bot_id = $2 LIMIT 1`,
          [id, botId]
        );
        const row = res.rows[0];
        return row ? parseJsonValue<Trigger>(row.value, undefined as never) : undefined;
      },
      save: async (trigger) => {
        await q.query(
          `INSERT INTO sa_triggers (
             id, bot_id, source, actor_id, human, addressed, conversation_id, text, value, at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::timestamptz)
           ON CONFLICT (id) DO UPDATE SET
             value = EXCLUDED.value,
             text = EXCLUDED.text`,
          [
            trigger.id,
            botId,
            trigger.source,
            trigger.actor.id,
            trigger.human,
            trigger.addressed ?? null,
            trigger.conversation.id,
            trigger.text,
            JSON.stringify(trigger),
            trigger.at
          ]
        );
        for (const ref of trigger.threads) {
          await q.query(
            `INSERT INTO sa_trigger_threads (bot_id, thread_key, trigger_id, at, human)
             VALUES ($1, $2, $3, $4::timestamptz, $5)
             ON CONFLICT DO NOTHING`,
            [botId, formatThreadKey(ref), trigger.id, trigger.at, trigger.human]
          );
        }
      },
      disposition: async (id) => {
        const res = await q.query<{ disposition: unknown }>(
          `SELECT disposition FROM sa_triggers WHERE id = $1 AND bot_id = $2 LIMIT 1`,
          [id, botId]
        );
        const row = res.rows[0];
        if (!row) return undefined;
        const parsed = parseJsonValue<Partial<TriggerDisposition>>(row.disposition, {});
        if (!parsed.at && !parsed.fanout) return undefined;
        return { fanout: [], at: new Date().toISOString(), ...parsed };
      },
      saveDisposition: async (id, disposition) => {
        await q.query(
          `UPDATE sa_triggers SET disposition = $1::jsonb WHERE id = $2 AND bot_id = $3`,
          [JSON.stringify(disposition), id, botId]
        );
      }
    },

    threads: {
      get: async (k) => {
        const res = await q.query<ThreadRow>(
          `SELECT * FROM sa_threads WHERE bot_id = $1 AND thread_key = $2 LIMIT 1${lock}`,
          [botId, k]
        );
        if (!res.rows[0]) return undefined;
        const hydrated = await hydrateThreads(q, botId, [res.rows[0]]);
        return hydrated[0];
      },
      save: async (thread) => {
        await q.query(
          `INSERT INTO sa_threads (
             bot_id, thread_key, pending, evaluating, correlated, meta, last_at, created_at
           ) VALUES ($1, $2, $3::text[], $4::jsonb, $5::text[], $6::jsonb, $7::timestamptz, $8::timestamptz)
           ON CONFLICT (bot_id, thread_key) DO UPDATE SET
             pending = EXCLUDED.pending,
             evaluating = EXCLUDED.evaluating,
             correlated = EXCLUDED.correlated,
             meta = EXCLUDED.meta,
             last_at = EXCLUDED.last_at`,
          [
            botId,
            thread.key,
            thread.pending,
            thread.evaluating ? JSON.stringify(thread.evaluating) : null,
            thread.correlated,
            JSON.stringify(thread.meta ?? {}),
            thread.lastAt ?? null,
            thread.createdAt
          ]
        );

        // 同步 sa_subscriptions
        const existingRes = await q.query<{ ticket_id: string; bound: boolean }>(
          `SELECT ticket_id, bound FROM sa_subscriptions WHERE bot_id = $1 AND thread_key = $2`,
          [botId, thread.key]
        );
        const boundMap = new Map(existingRes.rows.map((r) => [r.ticket_id, r.bound]));
        const nextSet = new Set(thread.subscriptions);
        const ctxSet = new Set(thread.context ?? []);

        for (const old of existingRes.rows) {
          if (!nextSet.has(old.ticket_id)) {
            await q.query(
              `DELETE FROM sa_subscriptions WHERE bot_id = $1 AND thread_key = $2 AND ticket_id = $3`,
              [botId, thread.key, old.ticket_id]
            );
          }
        }
        for (const ticketId of thread.subscriptions) {
          await q.query(
            `INSERT INTO sa_subscriptions (bot_id, thread_key, ticket_id, context, bound)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (bot_id, thread_key, ticket_id) DO UPDATE SET
               context = EXCLUDED.context`,
            [botId, thread.key, ticketId, ctxSet.has(ticketId), boundMap.get(ticketId) ?? false]
          );
        }
      },
      list: async () => {
        const res = await q.query<ThreadRow>(
          `SELECT * FROM sa_threads WHERE bot_id = $1 ORDER BY COALESCE(last_at, created_at) DESC`,
          [botId]
        );
        return hydrateThreads(q, botId, res.rows);
      },
      active: async () => {
        const res = await q.query<ThreadRow>(
          `SELECT * FROM sa_threads
           WHERE bot_id = $1 AND (cardinality(pending) > 0 OR evaluating IS NOT NULL)
           ORDER BY COALESCE(last_at, created_at) ASC`,
          [botId]
        );
        return hydrateThreads(q, botId, res.rows);
      }
    },

    tickets: {
      get: async (id) => {
        const res = await q.query<TicketRow>(
          `SELECT * FROM sa_tickets WHERE id = $1 AND bot_id = $2 LIMIT 1${lock}`,
          [id, botId]
        );
        if (!res.rows[0]) return undefined;
        const hydrated = await hydrateTickets(q, [res.rows[0]], loadedAssignments);
        return hydrated[0];
      },
      save: async (ticket) => {
        const shortName = sanitizeShortName(ticket.execution?.name, `tkt-${ticket.id.slice(0, 8)}`);
        await q.query(
          `INSERT INTO sa_tickets (
             id, bot_id, title, short_name, decision_id, mandate, channels,
             attention, ended, execution, delivery_error, follows, answers,
             origin, inputs, undelivered, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6::jsonb, $7::jsonb,
             $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb,
             $14::jsonb, $15::jsonb, $16::text[], $17::timestamptz, $18::timestamptz
           )
           ON CONFLICT (id) DO UPDATE SET
             title = EXCLUDED.title,
             short_name = EXCLUDED.short_name,
             channels = EXCLUDED.channels,
             attention = EXCLUDED.attention,
             ended = EXCLUDED.ended,
             execution = EXCLUDED.execution,
             delivery_error = EXCLUDED.delivery_error,
             follows = EXCLUDED.follows,
             answers = EXCLUDED.answers,
             inputs = EXCLUDED.inputs,
             undelivered = EXCLUDED.undelivered,
             updated_at = EXCLUDED.updated_at`,
          [
            ticket.id,
            botId,
            ticket.title,
            shortName,
            ticket.decisionId,
            JSON.stringify(ticket.mandate),
            JSON.stringify(ticket.channels),
            ticket.attention ? JSON.stringify(ticket.attention) : null,
            ticket.ended ? JSON.stringify(ticket.ended) : null,
            ticket.execution ? JSON.stringify(ticket.execution) : null,
            ticket.delivery ? JSON.stringify(ticket.delivery) : null,
            ticket.follows?.length ? JSON.stringify(ticket.follows) : null,
            ticket.answers?.length ? JSON.stringify(ticket.answers) : null,
            JSON.stringify(ticket.origin),
            JSON.stringify(ticket.inputs),
            ticket.undelivered,
            ticket.createdAt,
            ticket.updatedAt
          ]
        );

        const prevSnaps = loadedAssignments?.get(ticket.id);
        const dirtyEntries: Array<{ id: string; snap: AssignmentSnapshot }> = [];
        const nextSnaps = loadedAssignments ? new Map<string, AssignmentSnapshot>() : null;

        for (let i = 0; i < ticket.assignments.length; i += 1) {
          const a = ticket.assignments[i]!;
          const snap = toAssignmentSnapshot(a, i);
          if (nextSnaps) nextSnaps.set(a.id, snap);
          const prev = prevSnaps?.get(a.id);
          if (!prevSnaps || !prev || !isSameAssignmentSnapshot(prev, snap)) {
            dirtyEntries.push({ id: a.id, snap });
          }
        }

        await upsertAssignments(ticket.id, dirtyEntries);

        if (loadedAssignments && nextSnaps) {
          loadedAssignments.set(ticket.id, nextSnaps);
        }
      },
      list: async () => {
        const res = await q.query<TicketRow>(
          `SELECT * FROM sa_tickets WHERE bot_id = $1 ORDER BY created_at DESC`,
          [botId]
        );
        return hydrateTickets(q, res.rows, loadedAssignments);
      },
      open: async () => {
        const res = await q.query<TicketRow>(
          `SELECT * FROM sa_tickets WHERE bot_id = $1 AND ended IS NULL ORDER BY created_at DESC`,
          [botId]
        );
        return hydrateTickets(q, res.rows, loadedAssignments);
      },
      active: async () => {
        const res = await q.query<TicketRow>(
          `SELECT * FROM sa_tickets
           WHERE bot_id = $1 AND (ended IS NULL OR cardinality(undelivered) > 0)
           ORDER BY created_at DESC`,
          [botId]
        );
        const all = await hydrateTickets(q, res.rows, loadedAssignments);
        return all.filter((t) => {
          const latest = latestAssignment(t);
          return (
            t.undelivered.length > 0 ||
            latest?.state === "pending" ||
            latest?.state === "running" ||
            liveTicket(t)
          );
        });
      },
      wakeableIds: async () => {
        const res = await q.query<{ id: string }>(
          `SELECT id FROM sa_tickets
           WHERE bot_id = $1
             AND ended IS NOT NULL
             AND cardinality(undelivered) > 0
             AND COALESCE(ended->>'by', '') <> 'human'
           ORDER BY created_at DESC`,
          [botId]
        );
        return res.rows.map((r) => r.id);
      }
    },

    decisions: {
      get: async (id) => {
        const res = await q.query<DecisionRow>(
          `SELECT id, value FROM sa_decisions WHERE id = $1 AND bot_id = $2 LIMIT 1`,
          [id, botId]
        );
        return res.rows[0] ? parseJsonValue<Decision>(res.rows[0].value, undefined as never) : undefined;
      },
      save: async (decision) => {
        await q.query(
          `INSERT INTO sa_decisions (id, bot_id, thread_key, kind, value, at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)
           ON CONFLICT (id) DO UPDATE SET
             kind = EXCLUDED.kind,
             value = EXCLUDED.value`,
          [
            decision.id,
            botId,
            decision.threadKey,
            decision.kind,
            JSON.stringify(decision),
            decision.at
          ]
        );
      },
      byThread: async (k) => {
        const res = await q.query<DecisionRow>(
          `SELECT id, value FROM sa_decisions
           WHERE bot_id = $1 AND thread_key = $2
           ORDER BY at DESC`,
          [botId, k]
        );
        return res.rows.map((r) => parseJsonValue<Decision>(r.value, undefined as never));
      }
    }
  };
}

export function createPgSuperagentRepositories(
  db: ControlPlaneDatabase,
  botId: string
): Repositories {
  const root = createScopedTx(db, botId, false);
  return {
    triggers: root.triggers,
    threads: root.threads,
    tickets: root.tickets,
    decisions: root.decisions,
    atomic: async <T>(work: (tx: TxRepositories) => Promise<T>): Promise<T> => {
      return db.transaction((pgTx) => work(createScopedTx(pgTx, botId, true)));
    }
  };
}

export function extractQueryable(tx: TxRepositories, fallback: ControlPlaneDatabase): PgQueryable {
  return (tx as Partial<PgTxRepositories>).queryable ?? fallback;
}
