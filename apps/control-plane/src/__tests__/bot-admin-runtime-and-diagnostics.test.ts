import { describe, expect, it } from "vitest";
import type {
  AdminBotRuntimeDetail,
  AdminBotsOverview,
  AdminBotSummary,
  AdminBotTicketDetail,
  AdminBotTicketItem,
  AdminOverviewStats
} from "@tracking-harness/protocol";
import {
  registerCloudBotCleanup,
  rpcCall,
  setupSuperagentCluster
} from "./helpers/cloud-bots-helpers.js";

/**
 * 中控台 Bot 运行态观测、跨 Bot 工单管理、故障排障与运维处置集成测试（Issue #462）。
 * @author ding.shichen
 */
registerCloudBotCleanup();

describe("Control-plane Admin Bot runtime observability, troubleshooting & controls (#462)", () => {
  it("exposes overview, runtime list filters, global tickets, transparent bot/ticket diagnostics with audit logs, and enforces RBAC on write controls", async () => {
    const cluster = await setupSuperagentCluster();
    const { baseUrl, db, adminAuth, alice, bob } = cluster;

    // 创建审计员账号
    const createAuditorRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "auditor-rt@acme.dev",
        displayName: "运维审计员",
        password: "Password123!",
        orgRole: "auditor"
      })
    });
    expect(createAuditorRes.status).toBe(201);
    const auditorLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "auditor-rt@acme.dev", password: "Password123!" })
    });
    expect(auditorLoginRes.status).toBe(200);
    const auditorAuth = (await auditorLoginRes.json()) as { accessToken: string };

    // Alice 与 Bob 分别创建一只 Bot，并写入长期记忆
    const botA = await rpcCall<{ bot: { id: string; runtimeSpaceId?: string } }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "发布巡检机器人", instructions: "负责自动检查 CI 与发布流水线" }
    );
    await rpcCall(baseUrl, alice.accessToken, "bot.update", {
      botId: botA.bot.id,
      memoryContent: "历史排障经验：优先检查容器磁盘与模型网关配额。"
    });
    const botB = await rpcCall<{ bot: { id: string } }>(baseUrl, bob.accessToken, "bot.create", {
      name: "值班告警机器人",
      instructions: "负责收集线上异常告警"
    });

    // 为 botA 构造进行中任务 + 失败任务 + 死信副作用 + 丢弃发件箱 + Router 决策 + 例行任务 + LLM 日志
    const nowIso = new Date().toISOString();
    await db.query(
      `INSERT INTO sa_triggers (id, bot_id, source, actor_id, human, addressed, conversation_id, text, value, disposition, at)
       VALUES
         ('trg_run_1', $1, 'chat', $2, TRUE, 'direct', 'sess_1', '请帮我排查 502 网关报错原因', $3::jsonb, '{}'::jsonb, $4::timestamptz),
         ('trg_err_1', $1, 'chat', $2, TRUE, 'direct', 'sess_1', '重新执行夜间全量构建任务', $5::jsonb, '{}'::jsonb, $4::timestamptz)`,
      [
        botA.bot.id,
        alice.user.id,
        JSON.stringify({
          id: "trg_run_1",
          source: "chat",
          actor: { source: "chat", id: alice.user.id, name: "Alice" },
          human: true,
          addressed: "direct",
          text: "请帮我排查 502 网关报错原因",
          at: nowIso
        }),
        nowIso,
        JSON.stringify({
          id: "trg_err_1",
          source: "chat",
          actor: { source: "chat", id: alice.user.id, name: "Alice" },
          human: true,
          addressed: "direct",
          text: "重新执行夜间全量构建任务",
          at: nowIso
        })
      ]
    );

    await db.query(
      `INSERT INTO sa_decisions (id, bot_id, thread_key, kind, value, at)
       VALUES ('dec_1', $1, 'chat:sess_1:root1', 'accept', $2::jsonb, $3::timestamptz)`,
      [
        botA.bot.id,
        JSON.stringify({ summary: "派工排查 502 网关报错", ticketId: "tkt_running_1" }),
        nowIso
      ]
    );

    const mandateObj = {
      strength: "explicit",
      policyVersion: "v1",
      basis: { via: "addressed", addressed: "direct" },
      actor: { source: "chat", id: alice.user.id, name: "Alice" },
      scope: "定位 502 报错根因并给出修复建议"
    };
    const originRun = { triggerId: "trg_run_1", triggerIds: ["trg_run_1"] };
    const originErr = { triggerId: "trg_err_1", triggerIds: ["trg_err_1"] };

    await db.query(
      `INSERT INTO sa_tickets (
         id, bot_id, title, short_name, decision_id, mandate, channels, execution,
         delivery_error, origin, inputs, undelivered, created_at, updated_at
       ) VALUES
         ('tkt_running_1', $1, '排查 502 网关报错', 'fix-502', 'dec_1', $2::jsonb, '[]'::jsonb, $3::jsonb, NULL, $4::jsonb, '[]'::jsonb, '{}', $5::timestamptz, $5::timestamptz),
         ('tkt_failed_1', $1, '夜间全量构建失败', 'nightly-build', 'dec_1', $2::jsonb, '[]'::jsonb, $3::jsonb, $6::jsonb, $7::jsonb, '[]'::jsonb, '{}', $5::timestamptz, $5::timestamptz)`,
      [
        botA.bot.id,
        JSON.stringify(mandateObj),
        JSON.stringify({ name: "fix-502", directory: "work/fix-502", assignment: mandateObj.scope }),
        JSON.stringify(originRun),
        nowIso,
        JSON.stringify({ error: "Worker 投递超时：Sandbox HTTP 503", at: nowIso }),
        JSON.stringify(originErr)
      ]
    );

    await db.query(
      `INSERT INTO sa_assignments (id, ticket_id, seq, state, report, created_at, started_at)
       VALUES
         ('asg_run_1', 'tkt_running_1', 1, 'running', NULL, $1::timestamptz, $1::timestamptz),
         ('asg_err_1', 'tkt_failed_1', 1, 'ended', $2::jsonb, $1::timestamptz, $1::timestamptz)`,
      [
        nowIso,
        JSON.stringify({ state: "failed", summary: "构建脚本退出码 1：缺少依赖", at: nowIso })
      ]
    );

    await db.query(
      `INSERT INTO sa_effects (bot_id, kind, key, payload, generation, attempts, last_error, due_at)
       VALUES ($1, 'delivery', 'tkt_failed_1', $2::jsonb, 1, 5, 'Sandbox HTTP 503: upstream unavailable', $3::timestamptz)`,
      [botA.bot.id, JSON.stringify({ ticketId: "tkt_failed_1" }), nowIso]
    );

    await db.query(
      `INSERT INTO sa_outbox (id, bot_id, ticket_id, channel, kind, text, status, attempts, dropped_reason, created_at)
       VALUES ('obx_drop_1', $1, 'tkt_failed_1', $2::jsonb, 'reply', '夜间构建失败，请检查日志', 'dropped', 3, 'target_session_deleted', $3::timestamptz)`,
      [botA.bot.id, JSON.stringify({ source: "chat", thread: "chat:sess_1:root1", address: {} }), nowIso]
    );

    // 1. 普通成员无权访问任何新增中控 Bot 运行态接口
    for (const url of [
      "/api/admin/bots/overview",
      "/api/admin/bots/tickets",
      `/api/admin/bots/${botA.bot.id}/runtime`,
      `/api/admin/bots/${botA.bot.id}/tickets/tkt_running_1`
    ]) {
      const res = await fetch(`${baseUrl}${url}`, {
        headers: { Authorization: `Bearer ${alice.accessToken}` }
      });
      expect(res.status).toBe(403);
    }

    // 2. 概览接口与平台总览联动 botsSummary
    const botsOverviewRes = await fetch(`${baseUrl}/api/admin/bots/overview`, {
      headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
    });
    expect(botsOverviewRes.status).toBe(200);
    const botsOverview = (await botsOverviewRes.json()) as AdminBotsOverview;
    expect(botsOverview.totalBots).toBe(2);
    expect(botsOverview.workingBots).toBe(1);
    expect(botsOverview.errorBots).toBe(1);
    expect(botsOverview.runningTickets).toBe(1);
    expect(botsOverview.errorTickets).toBe(1);
    expect(botsOverview.failedEffects).toBe(1);

    const platformOverviewRes = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(platformOverviewRes.status).toBe(200);
    const platformOverview = (await platformOverviewRes.json()) as AdminOverviewStats;
    expect(platformOverview.botsSummary?.workingBots).toBe(1);
    expect(platformOverview.botsSummary?.errorTickets).toBe(1);

    // 3. 名单接口附带 runtime 摘要，支持 runtimeFilter=working / error
    const workingBotsRes = await fetch(`${baseUrl}/api/admin/bots?runtimeFilter=working`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(workingBotsRes.status).toBe(200);
    const workingBots = (await workingBotsRes.json()) as { items: AdminBotSummary[]; total: number };
    expect(workingBots.total).toBe(1);
    expect(workingBots.items[0]!.id).toBe(botA.bot.id);
    expect(workingBots.items[0]!.runtime?.isWorking).toBe(true);
    expect(workingBots.items[0]!.runtime?.failedEffectCount).toBe(1);
    expect(workingBots.items[0]!.runtime?.lastError).toBeTruthy();

    // 4. 跨 Bot 全局任务工单检索支持 stateGroup 与关键词过滤
    const errTicketsRes = await fetch(
      `${baseUrl}/api/admin/bots/tickets?stateGroup=error&query=${encodeURIComponent("夜间")}`,
      { headers: { Authorization: `Bearer ${auditorAuth.accessToken}` } }
    );
    expect(errTicketsRes.status).toBe(200);
    const errTickets = (await errTicketsRes.json()) as { items: AdminBotTicketItem[]; total: number };
    expect(errTickets.total).toBe(1);
    expect(errTickets.items[0]!.ticketId).toBe("tkt_failed_1");
    expect(errTickets.items[0]!.botName).toBe("发布巡检机器人");
    expect(errTickets.items[0]!.deliveryError?.error).toContain("Sandbox HTTP 503");

    // 5. 单 Bot 透明运行态排障详情（含长期记忆、工单、队列、发件箱、决策与沙箱诊断，并写审计日志）
    const rtDetailRes = await fetch(`${baseUrl}/api/admin/bots/${botA.bot.id}/runtime`, {
      headers: { Authorization: `Bearer ${auditorAuth.accessToken}` }
    });
    expect(rtDetailRes.status).toBe(200);
    const rtDetail = (await rtDetailRes.json()) as AdminBotRuntimeDetail;
    expect(rtDetail.memoryContent).toContain("优先检查容器磁盘");
    expect(rtDetail.tickets.length).toBe(2);
    expect(rtDetail.effects.length).toBe(1);
    expect(rtDetail.effects[0]!.exhausted).toBe(true);
    expect(rtDetail.outbox.length).toBe(1);
    expect(rtDetail.outbox[0]!.droppedReason).toBe("target_session_deleted");
    expect(rtDetail.decisions.length).toBe(1);
    expect(rtDetail.sandboxDiagnostics.reachable).toBe(false);

    // 6. 单工单透明排障详情（含触发原文、任务目标、轮次汇报、关联队列与发件箱）
    const ticketDetailRes = await fetch(
      `${baseUrl}/api/admin/bots/${botA.bot.id}/tickets/tkt_failed_1`,
      { headers: { Authorization: `Bearer ${auditorAuth.accessToken}` } }
    );
    expect(ticketDetailRes.status).toBe(200);
    const ticketDetail = (await ticketDetailRes.json()) as AdminBotTicketDetail;
    expect(ticketDetail.originText).toBe("重新执行夜间全量构建任务");
    expect(ticketDetail.scope).toContain("定位 502 报错根因");
    expect(ticketDetail.assignments[0]?.report?.summary).toContain("缺少依赖");
    expect(ticketDetail.relatedEffects.length).toBe(1);
    expect(ticketDetail.relatedOutbox.length).toBe(1);

    // 7. 审计员不可执行任何运行态写操作（均返回 403）
    for (const [pathUrl, body] of [
      [`/api/admin/bots/${botA.bot.id}/tickets/tkt_running_1/stop`, { reason: "test" }],
      [`/api/admin/bots/${botA.bot.id}/tickets/tkt_failed_1/retry`, {}],
      [`/api/admin/bots/${botA.bot.id}/effects/retry`, { kind: "delivery", key: "tkt_failed_1" }],
      [`/api/admin/bots/${botA.bot.id}/effects/discard`, { kind: "delivery", key: "tkt_failed_1" }],
      [`/api/admin/bots/${botA.bot.id}/sandbox/stop`, {}],
      [`/api/admin/bots/${botA.bot.id}/sandbox/restart`, {}],
      [`/api/admin/bots/${botA.bot.id}/router/stop`, {}]
    ] as const) {
      const deniedRes = await fetch(`${baseUrl}${pathUrl}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auditorAuth.accessToken}`
        },
        body: JSON.stringify(body)
      });
      expect(deniedRes.status).toBe(403);
    }

    // 8. 组织管理员运维处置：停止运行中任务、重试/丢弃队列项、中止 Router、停止沙箱
    const stopTicketRes = await fetch(
      `${baseUrl}/api/admin/bots/${botA.bot.id}/tickets/tkt_running_1/stop`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ reason: "管理员排查中止" })
      }
    );
    expect(stopTicketRes.status).toBe(200);
    const stoppedTicket = (await stopTicketRes.json()) as AdminBotTicketItem;
    expect(stoppedTicket.state).toBe("stopped");

    const retryEffectRes = await fetch(`${baseUrl}/api/admin/bots/${botA.bot.id}/effects/retry`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ kind: "delivery", key: "tkt_failed_1" })
    });
    expect(retryEffectRes.status).toBe(200);
    expect(((await retryEffectRes.json()) as { retried: boolean }).retried).toBe(true);

    // 确认重新入队一条死信后执行丢弃
    await db.query(
      `INSERT INTO sa_effects (bot_id, kind, key, payload, generation, attempts, last_error, due_at)
       VALUES ($1, 'notice', 'dead_notice_1', '{}'::jsonb, 1, 3, 'dead letter', $2::timestamptz)
       ON CONFLICT (bot_id, kind, key) DO NOTHING`,
      [botA.bot.id, nowIso]
    );
    const discardEffectRes = await fetch(`${baseUrl}/api/admin/bots/${botA.bot.id}/effects/discard`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ kind: "notice", key: "dead_notice_1" })
    });
    expect(discardEffectRes.status).toBe(200);
    expect(((await discardEffectRes.json()) as { discarded: boolean }).discarded).toBe(true);

    const stopRouterRes = await fetch(`${baseUrl}/api/admin/bots/${botA.bot.id}/router/stop`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ reason: "重置卡住的 Router" })
    });
    expect(stopRouterRes.status).toBe(200);

    const stopSandboxRes = await fetch(`${baseUrl}/api/admin/bots/${botB.bot.id}/sandbox/stop`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({})
    });
    expect(stopSandboxRes.status).toBe(200);

    // 9. 核对审计日志已记录透明查看与所有处置操作
    const auditRes = await fetch(`${baseUrl}/api/admin/audit-logs?limit=50`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as { items?: Array<{ action: string }> } | Array<{ action: string }>;
    const actions = (Array.isArray(auditBody) ? auditBody : (auditBody.items ?? [])).map((a) => a.action);
    expect(actions).toContain("bot.runtime.inspect");
    expect(actions).toContain("bot.ticket.inspect");
    expect(actions).toContain("bot.ticket.stop");
    expect(actions).toContain("bot.effect.retry");
    expect(actions).toContain("bot.effect.discard");
    expect(actions).toContain("bot.router.stop");
    expect(actions).toContain("bot.sandbox.stop");
  }, 30_000);
});
