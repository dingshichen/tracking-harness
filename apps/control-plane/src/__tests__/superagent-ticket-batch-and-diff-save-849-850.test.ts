import { describe, expect, it, vi } from "vitest";
import type { Assignment, Ticket } from "@tracking-harness/superagent-core";
import type { BotTicketAttention, BotTicketCard } from "@tracking-harness/protocol";
import { createPgliteDatabase, runControlPlaneMigrations } from "../index.js";
import { createPgSuperagentRepositories } from "../superagent/pg-repositories.js";
import { registerCloudBotCleanup, rpcCall, setupSuperagentCluster } from "./helpers/cloud-bots-helpers.js";
import type { BotDetail, SessionDetail, SessionSummary } from "@tracking-harness/protocol";

/**
 * 回归测试（#849 & #850）：
 * - #849：打开 Bot 或群聊详情时批量查询工单与历史派工及待确认通知，SQL 查询次数与工单数无关（常数次），
 *   并保留工单卡片字段、排序与按 viewer 过滤的 pendingAttentions 语义；
 * - #850：工单更新当前派工（如 turnEnded 更新 idleAt）时只写新增或变化的派工，
 *   SQL 写入次数与历史派工数无关，并保留工单与派工事务一致性。
 * @author ding.shichen
 */

registerCloudBotCleanup();

function buildTicketWithAssignments(params: {
  id: string;
  sessionId: string;
  title: string;
  assignmentCount: number;
  ended?: boolean;
  attention?: { id: string; question: string; triggerId?: string };
  updatedAt: string;
  originActorId?: string;
}): Ticket {
  const assignments: Assignment[] = [];
  for (let i = 0; i < params.assignmentCount; i += 1) {
    const isLast = i === params.assignmentCount - 1;
    const ts = `2026-12-30T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
    assignments.push({
      id: `${params.id}_asg_${i}`,
      state: params.ended || !isLast ? "ended" : "running",
      createdAt: ts,
      startedAt: ts,
      ...(params.ended || !isLast
        ? {
            endedAt: ts,
            endedReason: params.ended ? "completed" : "restarted"
          }
        : {}),
      report: {
        state: params.ended ? "ready" : "progress",
        summary: `summary-${params.id}-${i}`,
        at: ts
      }
    });
  }

  return {
    id: params.id,
    title: params.title,
    decisionId: `dec_${params.id}`,
    mandate: {
      strength: "explicit",
      policyVersion: "v1",
      basis: { via: "addressed", addressed: "direct" },
      actor: { source: "chat", id: params.originActorId ?? "usr_1" },
      scope: params.title
    },
    channels: [
      {
        source: "chat",
        thread: `chat:${params.sessionId}:root_${params.id}`,
        address: {
          sessionId: params.sessionId,
          threadRootId: `root_${params.id}`
        }
      }
    ],
    ...(params.attention ? { attention: params.attention } : {}),
    ...(params.ended
      ? { ended: { outcome: "completed", by: "executor", at: params.updatedAt } }
      : {}),
    execution: {
      name: `task-${params.id.slice(-4)}`,
      directory: `/work/task-${params.id.slice(-4)}`,
      assignment: `${params.id}_asg_${Math.max(0, params.assignmentCount - 1)}`
    },
    origin: {
      triggerId: `trg_${params.id}`,
      triggerIds: [`trg_${params.id}`]
    },
    inputs: [],
    undelivered: [],
    assignments,
    createdAt: "2026-12-30T09:00:00.000Z",
    updatedAt: params.updatedAt
  };
}

describe("Super-agent ticket batch read (#849) and incremental assignment save (#850)", () => {
  it("loads session and thread tickets with constant SQL roundtrips regardless of ticket count (#849)", async () => {
    const { db, baseUrl, alice, bob } = await setupSuperagentCluster();

    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "批量查询测试助手", instructions: "测试" }
    );

    const repo = createPgSuperagentRepositories(db, bot.id);

    const seedEndedTickets = async (prefix: string, count: number) => {
      for (let i = 0; i < count; i += 1) {
        const id = `tkt_${prefix}_${String(i).padStart(3, "0")}`;
        const updatedAt = `2026-12-30T11:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
        const ticket = buildTicketWithAssignments({
          id,
          sessionId: bot.dmSessionId,
          title: `历史工单 ${prefix}-${i}`,
          assignmentCount: 3,
          ended: true,
          updatedAt,
          originActorId: alice.user.id
        });
        await repo.tickets.save(ticket);
        await db.query(
          `INSERT INTO sa_subscriptions (bot_id, thread_key, ticket_id, context, bound)
           VALUES ($1, $2, $3, FALSE, TRUE)
           ON CONFLICT DO NOTHING`,
          [bot.id, `chat:${bot.dmSessionId}:root_shared`, id]
        );
      }
    };

    // 1. 先灌入 10 条已结束工单，统计 session.get 期间涉及 sa_tickets / sa_assignments 的查询次数
    await seedEndedTickets("batch10", 10);

    const countSuperagentReads = async (fn: () => Promise<void>) => {
      const queries: string[] = [];
      const origQuery = db.query.bind(db);
      const patchedSpy = vi.spyOn(db, "query").mockImplementation(((sql: string, params?: unknown[]) => {
        const normalized = sql.replace(/\s+/g, " ").trim();
        // 忽略后台 120ms 周期巡检对 sa_tickets / sa_threads 的异步查询，仅统计本次详情读取路径的 SQL
        const isBackgroundSweep =
          /WHERE ended IS NULL AND attention IS NOT NULL/i.test(normalized) ||
          /WHERE bot_id = \$1 AND \(ended IS NULL/i.test(normalized) ||
          /WHERE bot_id = \$1 AND ended IS NULL/i.test(normalized) ||
          /SELECT DISTINCT (?:tk\.)?bot_id FROM sa_tickets/i.test(normalized) ||
          /tk\.ended IS NOT NULL AND cardinality\(tk\.undelivered\)/i.test(normalized) ||
          /COUNT\(\*\).*FROM sa_tickets/i.test(normalized);
        if (!isBackgroundSweep && /sa_tickets|sa_assignments|sa_triggers/i.test(normalized)) {
          queries.push(normalized);
        }
        return origQuery(sql, params);
      }) as typeof db.query);

      try {
        await fn();
      } finally {
        patchedSpy.mockRestore();
      }
      return queries;
    };

    let detail10!: SessionDetail;
    const queries10 = await countSuperagentReads(async () => {
      detail10 = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
        sessionId: bot.dmSessionId
      });
    });
    expect(detail10.tickets).toHaveLength(10);
    // 1 次 sa_tickets JOIN cc_bots + 1 次 sa_assignments 批量查询，彻底消除 1 + 2N 串行往返
    expect(queries10.length).toBe(2);

    // 2. 再追加 40 条已结束工单（合计 50 条），查询次数依然严格为 2 次！
    await seedEndedTickets("batch50", 40);

    let detail50!: SessionDetail;
    const queries50 = await countSuperagentReads(async () => {
      detail50 = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
        sessionId: bot.dmSessionId
      });
    });
    expect(detail50.tickets).toHaveLength(50);
    expect(queries50.length).toBe(2);
    // 保持卡片 preview 与按 updatedAt 倒序语义
    expect(detail50.tickets![0]!.updatedAt >= detail50.tickets![49]!.updatedAt).toBe(true);
    expect(detail50.tickets![0]!.preview).toContain("summary-");

    // 3. 验证 session.thread.get（listThreadTickets）同样批量读取（2 次查询，与工单数无关）
    let threadTickets: BotTicketCard[] = [];
    const threadQueries = await countSuperagentReads(async () => {
      const res = await rpcCall<{ tickets: BotTicketCard[] }>(
        baseUrl,
        alice.accessToken,
        "session.thread.get",
        { sessionId: bot.dmSessionId, rootMessageId: "root_shared" }
      );
      threadTickets = res.tickets;
    });
    expect(threadTickets).toHaveLength(50);
    expect(threadQueries.length).toBe(2);

    // 4. 验证存在未结束 attention 工单时按 viewerUserId 精准过滤且批量读取 sa_triggers
    const attTicketForAlice = buildTicketWithAssignments({
      id: "tkt_att_alice",
      sessionId: bot.dmSessionId,
      title: "待 Alice 确认",
      assignmentCount: 2,
      ended: false,
      attention: { id: "att_alice", question: "是否继续发布？", triggerId: "trg_tkt_att_alice" },
      updatedAt: "2026-12-30T12:00:00.000Z",
      originActorId: alice.user.id
    });
    const attTicketForBob = buildTicketWithAssignments({
      id: "tkt_att_bob",
      sessionId: bot.dmSessionId,
      title: "待 Bob 确认",
      assignmentCount: 2,
      ended: false,
      attention: { id: "att_bob", question: "请 Bob 审批", triggerId: "trg_tkt_att_bob" },
      updatedAt: "2026-12-30T12:01:00.000Z",
      originActorId: bob.user.id
    });
    await repo.triggers.save({
      id: "trg_tkt_att_alice",
      source: "chat",
      actor: { source: "chat", id: alice.user.id },
      human: true,
      conversation: { id: bot.dmSessionId, kind: "bot_dm", label: "Bot DM" },
      threads: [{ source: "chat", id: `${bot.dmSessionId}:root_tkt_att_alice` }],
      text: "请帮我发布",
      at: "2026-12-30T11:59:00.000Z",
      meta: {}
    });
    await repo.triggers.save({
      id: "trg_tkt_att_bob",
      source: "chat",
      actor: { source: "chat", id: bob.user.id },
      human: true,
      conversation: { id: bot.dmSessionId, kind: "bot_dm", label: "Bot DM" },
      threads: [{ source: "chat", id: `${bot.dmSessionId}:root_tkt_att_bob` }],
      text: "请帮 Bob 处理",
      at: "2026-12-30T11:59:30.000Z",
      meta: {}
    });
    await repo.tickets.save(attTicketForAlice);
    await repo.tickets.save(attTicketForBob);
    await db.query(
      `INSERT INTO sa_subscriptions (bot_id, thread_key, ticket_id, context, bound)
       VALUES ($1, $2, $3, FALSE, TRUE), ($1, $4, $5, FALSE, TRUE)
       ON CONFLICT DO NOTHING`,
      [
        bot.id,
        `chat:${bot.dmSessionId}:root_tkt_att_alice`,
        "tkt_att_alice",
        `chat:${bot.dmSessionId}:root_tkt_att_bob`,
        "tkt_att_bob"
      ]
    );

    let detailWithAtt!: SessionDetail & { pendingAttentions?: BotTicketAttention[] };
    const attQueries = await countSuperagentReads(async () => {
      detailWithAtt = await rpcCall(baseUrl, alice.accessToken, "session.get", {
        sessionId: bot.dmSessionId
      });
    });
    // 相比无 attention 时仅增加 1 次批量 sa_triggers 查询
    expect(attQueries.length).toBe(queries10.length + 1);
    expect(detailWithAtt.pendingAttentions?.map((a) => a.id)).toEqual(["att_alice"]);
  }, 25_000);

  it("only upserts new or changed assignments on ticket.save regardless of historical assignment count (#850)", async () => {
    const db = await createPgliteDatabase();
    try {
      await runControlPlaneMigrations(db);
      await db.query(
        `INSERT INTO cc_organizations (id, slug, name) VALUES ('org_850', 'org-850', 'Org 850')`
      );
      await db.query(
        `INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status)
         VALUES ('usr_850', 'u850@test.local', 'User 850', 'hash', 'user', 'active')`
      );
      await db.query(
        `INSERT INTO cc_bots (id, org_id, owner_user_id, name, instructions, dm_session_id, runtime_space_id)
         VALUES ('bot_850', 'org_850', 'usr_850', 'Bot 850', 'test', 'sess_850', 'space_850')`
      );

      const repo = createPgSuperagentRepositories(db, "bot_850");

      const runTurnEndedSaveAndCount = async (ticketId: string, assignmentCount: number) => {
        const initial = buildTicketWithAssignments({
          id: ticketId,
          sessionId: "sess_850",
          title: `工单 ${assignmentCount}`,
          assignmentCount,
          ended: false,
          updatedAt: "2026-12-30T11:00:00.000Z"
        });
        await repo.tickets.save(initial);

        const sqlLog: string[] = [];
        const origTx = db.transaction.bind(db);
        const txSpy = vi.spyOn(db, "transaction").mockImplementation(async (work) => {
          return origTx(async (pgTx) => {
            const origQ = pgTx.query.bind(pgTx);
            const wrapped = {
              query: ((sql: string, params?: unknown[]) => {
                sqlLog.push(sql);
                return origQ(sql, params);
              }) as typeof pgTx.query
            };
            return work(wrapped);
          });
        });

        try {
          // 1. 仅更新当前运行派工的 idleAt（模拟 Assignments.turnEnded）
          const newIdleAt = "2026-12-30T12:34:56.000Z";
          await repo.atomic(async (tx) => {
            const loaded = (await tx.tickets.get(ticketId))!;
            loaded.assignments[loaded.assignments.length - 1]!.idleAt = newIdleAt;
            await tx.tickets.save(loaded);
          });

          const ticketWrites = sqlLog.filter((s) => /INSERT INTO sa_tickets/i.test(s));
          const asgWrites = sqlLog.filter((s) => /INSERT INTO sa_assignments/i.test(s));
          expect(ticketWrites).toHaveLength(1);
          expect(asgWrites).toHaveLength(1);

          // 2. 仅更新 ticket 字段不改任何派工（模拟 Assignments.read）：0 次 sa_assignments 写入
          sqlLog.length = 0;
          await repo.atomic(async (tx) => {
            const loaded = (await tx.tickets.get(ticketId))!;
            loaded.updatedAt = "2026-12-30T12:35:00.000Z";
            await tx.tickets.save(loaded);
          });
          expect(sqlLog.filter((s) => /INSERT INTO sa_tickets/i.test(s))).toHaveLength(1);
          expect(sqlLog.filter((s) => /INSERT INTO sa_assignments/i.test(s))).toHaveLength(0);

          // 3. 结束当前派工并追加一条新派工（模拟 Tickets.restart）：仅 1 次批量 SQL 写入 2 条变化派工
          sqlLog.length = 0;
          const nextCreatedAt = "2026-12-30T12:36:00.000Z";
          await repo.atomic(async (tx) => {
            const loaded = (await tx.tickets.get(ticketId))!;
            const current = loaded.assignments[loaded.assignments.length - 1]!;
            current.state = "ended";
            current.endedAt = nextCreatedAt;
            current.endedReason = "hostRestarted";
            loaded.assignments.push({
              id: `${ticketId}_asg_next`,
              state: "pending",
              createdAt: nextCreatedAt
            });
            await tx.tickets.save(loaded);
          });
          expect(sqlLog.filter((s) => /INSERT INTO sa_assignments/i.test(s))).toHaveLength(1);

          // 读回校验数据完整性与顺序一致
          const persisted = (await repo.tickets.get(ticketId))!;
          expect(persisted.assignments).toHaveLength(assignmentCount + 1);
          expect(persisted.assignments[assignmentCount - 1]!.idleAt).toBe(newIdleAt);
          expect(persisted.assignments[assignmentCount - 1]!.state).toBe("ended");
          expect(persisted.assignments[assignmentCount - 1]!.endedReason).toBe("hostRestarted");
          expect(persisted.assignments[assignmentCount]!.id).toBe(`${ticketId}_asg_next`);
          expect(persisted.assignments[assignmentCount]!.state).toBe("pending");
        } finally {
          txSpy.mockRestore();
        }
      };

      await runTurnEndedSaveAndCount("tkt_850_10", 10);
      await runTurnEndedSaveAndCount("tkt_850_50", 50);

      // 4. 非事务直接 repo.tickets.save(ticket)（未在当前 tx 内 get）也仅发 1 次批量 SQL，不循环逐条写
      const loaded50 = (await repo.tickets.get("tkt_850_50"))!;
      loaded50.assignments[loaded50.assignments.length - 1]!.idleAt = "2026-12-30T13:00:00.000Z";
      const directSqlLog: string[] = [];
      const origQ = db.query.bind(db);
      const directSpy = vi.spyOn(db, "query").mockImplementation(((sql: string, params?: unknown[]) => {
        directSqlLog.push(sql);
        return origQ(sql, params);
      }) as typeof db.query);
      try {
        await repo.tickets.save(loaded50);
      } finally {
        directSpy.mockRestore();
      }
      expect(directSqlLog.filter((s) => /INSERT INTO sa_tickets/i.test(s))).toHaveLength(1);
      expect(directSqlLog.filter((s) => /INSERT INTO sa_assignments/i.test(s))).toHaveLength(1);

      const reloaded = (await repo.tickets.get("tkt_850_50"))!;
      expect(reloaded.assignments[reloaded.assignments.length - 1]!.idleAt).toBe(
        "2026-12-30T13:00:00.000Z"
      );
    } finally {
      await db.close();
    }
  }, 25_000);
});
