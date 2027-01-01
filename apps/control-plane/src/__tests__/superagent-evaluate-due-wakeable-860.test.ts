import { describe, expect, it, vi } from "vitest";
import {
  createInternalPolicy,
  createInternalScope,
  Engine,
  type Assignment,
  type Ticket,
  type Trigger
} from "@tracking-harness/superagent-core";
import { createPgliteDatabase, runControlPlaneMigrations } from "../index.js";
import { createPgSuperagentRepositories } from "../superagent/pg-repositories.js";

/**
 * Super-agent 周期推进（evaluateDue）PostgreSQL/PGlite 仓储回归测试 (#860)：
 * 当 Bot 存在待评估话题与大量进行中工单及历史派工时，evaluateDue 仅查待唤醒工单 ID，
 * 读取量与进行中工单及派工数无关，且保留已结束工单唤醒恢复与人工停止不唤醒边界。
 * @author ding.shichen
 */
describe("Super-agent PG evaluateDue wakeable ticket query (#860)", () => {
  it("reads zero open tickets and zero assignments during evaluateDue when only a thread is pending/evaluating", async () => {
    const db = await createPgliteDatabase();
    await runControlPlaneMigrations(db);

    try {
      const botId = "bot_eval_860";
      const now = "2026-12-30T10:00:00.000Z";
      await db.query(
        `INSERT INTO cc_organizations (id, name, slug) VALUES ('org_860', 'Org 860', 'org-860')`
      );
      await db.query(
        `INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status)
         VALUES ('usr_860', 'u860@example.com', 'User 860', 'hash', 'user', 'active')`
      );
      await db.query(
        `INSERT INTO cc_bots (id, org_id, owner_user_id, name, dm_session_id, runtime_space_id, status)
         VALUES ($1, 'org_860', 'usr_860', 'Bot 860', 'sess_860', 'space_860', 'active')`,
        [botId]
      );

      const repo = createPgSuperagentRepositories(db, botId);

      // 灌入 60 条进行中且无未投递输入的工单，每条带 5 条历史派工（共 300 条派工）
      const openTicketCount = 60;
      for (let i = 0; i < openTicketCount; i += 1) {
        const ticketId = `tkt_open_${String(i).padStart(3, "0")}`;
        const assignments: Assignment[] = Array.from({ length: 5 }, (_, j) => ({
          id: `${ticketId}_asg_${j}`,
          state: j === 4 ? "running" : "ended",
          createdAt: now,
          startedAt: now,
          ...(j < 4 ? { endedAt: now, endedReason: "restarted" } : {})
        }));
        const ticket: Ticket = {
          id: ticketId,
          title: `进行中工单 ${i}`,
          decisionId: `dec_${ticketId}`,
          mandate: {
            strength: "explicit",
            policyVersion: "v1",
            basis: { via: "addressed", addressed: "direct" },
            actor: { source: "chat", id: "usr_860" },
            scope: `scope ${i}`
          },
          channels: [
            {
              source: "chat",
              thread: `chat:sess_860:root_${i}`,
              address: { sessionId: "sess_860", threadRootId: `root_${i}` }
            }
          ],
          execution: {
            name: `open-${i}`,
            directory: `/work/open-${i}`,
            assignment: `${ticketId}_asg_4`
          },
          origin: { triggerId: `trg_open_${i}`, triggerIds: [`trg_open_${i}`] },
          inputs: [],
          undelivered: [],
          assignments,
          createdAt: now,
          updatedAt: now
        };
        await repo.tickets.save(ticket);
      }

      // 再灌入 1 条已结束且被人工停止的工单（即便有 undelivered 也不应被唤醒）
      const humanEndedTicket: Ticket = {
        id: "tkt_human_stopped_860",
        title: "人工停止工单",
        decisionId: "dec_human_stopped",
        mandate: {
          strength: "explicit",
          policyVersion: "v1",
          basis: { via: "addressed", addressed: "direct" },
          actor: { source: "chat", id: "usr_860" },
          scope: "stopped"
        },
        channels: [
          {
            source: "chat",
            thread: "chat:sess_860:root_human",
            address: { sessionId: "sess_860", threadRootId: "root_human" }
          }
        ],
        ended: { outcome: "stopped", by: "human", at: now, reason: "人工取消" },
        origin: { triggerId: "trg_h0", triggerIds: ["trg_h0"] },
        inputs: [
          {
            id: "inp_h1",
            kind: "trigger",
            triggerId: "trg_h1",
            human: true,
            at: now
          }
        ],
        undelivered: ["inp_h1"],
        assignments: [
          { id: "asg_h0", state: "ended", createdAt: now, startedAt: now, endedAt: now, endedReason: "stopped" }
        ],
        createdAt: now,
        updatedAt: now
      };
      await repo.tickets.save(humanEndedTicket);

      let nowMs = Date.parse(now);
      const requestedEvals: string[] = [];
      const startedTickets: string[] = [];
      const engine = new Engine({
        repo,
        policy: () => createInternalPolicy({ version: "v1", paused: false, evalTimeoutMs: 60_000 }),
        scope: createInternalScope(),
        assessor: {
          request: (_tx, c) => {
            requestedEvals.push(c.evalId);
          }
        },
        executor: {
          start: (_tx, t) => {
            startedTickets.push(t.id);
          },
          deliver: () => {},
          stop: () => {}
        },
        outbox: {
          send: () => {},
          status: () => undefined,
          withdraw: () => {}
        },
        now: () => new Date(nowMs).toISOString(),
        emit: () => {}
      });

      // 写入一个待评估话题
      const pendingTrigger: Trigger = {
        id: "trg_pending_860",
        source: "chat",
        threads: [{ source: "chat", id: "sess_860:pending_topic" }],
        actor: { source: "chat", id: "usr_860", name: "User 860" },
        human: true,
        addressed: "direct",
        channel: {
          source: "chat",
          thread: "chat:sess_860:pending_topic",
          address: { sessionId: "sess_860", threadRootId: "pending_topic" }
        },
        conversation: { id: "sess_860", kind: "bot_dm", label: "Bot DM" },
        text: "帮我查一下今天的构建状态",
        at: now,
        meta: {}
      };
      await engine.receive(pendingTrigger);

      let ticketRowsRead = 0;
      let assignmentQueries = 0;
      const origQuery = db.query.bind(db);
      const origTx = db.transaction.bind(db);

      const wrapQuery = <T extends Record<string, unknown>>(
        fn: typeof db.query
      ): typeof db.query =>
        (async (sql: string, params?: unknown[]) => {
          const res = await fn(sql, params);
          const normalized = sql.replace(/\s+/g, " ").trim();
          if (/FROM sa_tickets\b/i.test(normalized)) {
            ticketRowsRead += res.rows.length;
          }
          if (/FROM sa_assignments\b/i.test(normalized)) {
            assignmentQueries += 1;
          }
          return res;
        }) as typeof db.query;

      const querySpy = vi.spyOn(db, "query").mockImplementation(wrapQuery(origQuery));
      const txSpy = vi.spyOn(db, "transaction").mockImplementation(async (work) => {
        return origTx(async (tx) => {
          const wrappedTx = {
            ...tx,
            query: wrapQuery(tx.query.bind(tx))
          };
          return work(wrappedTx);
        });
      });

      try {
        await engine.evaluateDue();
      } finally {
        querySpy.mockRestore();
        txSpy.mockRestore();
      }

      // 话题评估正常启动，但未唤醒任何工单，且完全未加载 60 条进行中工单或 300 条派工
      expect(requestedEvals).toHaveLength(1);
      expect(startedTickets).toHaveLength(0);
      expect(ticketRowsRead).toBe(0);
      expect(assignmentQueries).toBe(0);

      // 场景 2：加入 1 条自然结束且有未投递人类输入的工单，周期推进应准确恢复唤醒该工单
      const wakeTrigger: Trigger = {
        id: "trg_wake_860",
        source: "chat",
        threads: [{ source: "chat", id: "sess_860:wake_topic" }],
        actor: { source: "chat", id: "usr_860", name: "User 860" },
        human: true,
        addressed: "direct",
        channel: {
          source: "chat",
          thread: "chat:sess_860:wake_topic",
          address: { sessionId: "sess_860", threadRootId: "wake_topic" }
        },
        conversation: { id: "sess_860", kind: "bot_dm", label: "Bot DM" },
        text: "继续补充一下细节",
        at: now,
        meta: {}
      };
      await repo.triggers.save(wakeTrigger);
      const wakeableTicket: Ticket = {
        id: "tkt_wakeable_860",
        title: "待唤醒已结束工单",
        decisionId: "dec_wakeable_860",
        mandate: {
          strength: "explicit",
          policyVersion: "v1",
          basis: { via: "addressed", addressed: "direct" },
          actor: { source: "chat", id: "usr_860" },
          scope: "wakeable"
        },
        channels: [
          {
            source: "chat",
            thread: "chat:sess_860:wake_topic",
            address: { sessionId: "sess_860", threadRootId: "wake_topic" }
          }
        ],
        ended: { outcome: "completed", by: "executor", at: now },
        origin: { triggerId: "trg_wake_origin", triggerIds: ["trg_wake_origin"] },
        inputs: [
          {
            id: "inp_wake_1",
            kind: "trigger",
            triggerId: wakeTrigger.id,
            human: true,
            at: now
          }
        ],
        undelivered: ["inp_wake_1"],
        assignments: [
          { id: "asg_w0", state: "ended", createdAt: now, startedAt: now, endedAt: now, endedReason: "completed" }
        ],
        createdAt: now,
        updatedAt: now
      };
      await repo.tickets.save(wakeableTicket);

      nowMs += 1_000;
      await engine.evaluateDue();
      expect(startedTickets).toEqual(["tkt_wakeable_860"]);

      const resumed = await repo.tickets.get("tkt_wakeable_860");
      expect(resumed?.ended).toBeUndefined();
      expect(resumed?.assignments).toHaveLength(2);
    } finally {
      await db.close();
    }
  }, 30_000);
});
