import { describe, expect, it } from "vitest";
import type {
  AdminBotOption,
  AdminBotRuntimeDetail,
  AdminBotsOverview,
  AdminBotSummary
} from "@tracking-harness/protocol";
import {
  registerCloudBotCleanup,
  rpcCall,
  setupSuperagentCluster
} from "./helpers/cloud-bots-helpers.js";

/**
 * 中控台 Bot 运行态与治理后端缺陷回归测试（覆盖 #577、#580、#581、#582、#583、#585）。
 * @author ding.shichen
 */
registerCloudBotCleanup();

describe("Control-plane Admin Bot runtime & governance regressions (#577 #580 #581 #582 #583 #585)", () => {
  it("exposes all org bot options beyond 20-item page size and enforces RBAC (#577)", async () => {
    const cluster = await setupSuperagentCluster();
    const { baseUrl, adminAuth, alice } = cluster;

    // 批量创建 22 只 Bot（超过名单每页 20 条上限）
    const createdIds: string[] = [];
    for (let i = 1; i <= 22; i += 1) {
      const created = await rpcCall<{ bot: { id: string } }>(
        baseUrl,
        alice.accessToken,
        "bot.create",
        { name: `选项机器人-${String(i).padStart(2, "0")}` }
      );
      createdIds.push(created.bot.id);
    }

    // 普通成员不可访问 /api/admin/bots/options
    const memberRes = await fetch(`${baseUrl}/api/admin/bots/options`, {
      headers: { Authorization: `Bearer ${alice.accessToken}` }
    });
    expect(memberRes.status).toBe(403);

    // 管理员可一次获取全部 22 只 Bot 筛选项，不受 20 条分页限制
    const optRes = await fetch(`${baseUrl}/api/admin/bots/options`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(optRes.status).toBe(200);
    const options = (await optRes.json()) as AdminBotOption[];
    expect(options.length).toBeGreaterThanOrEqual(22);
    const optionIds = new Set(options.map((o) => o.id));
    for (const id of createdIds) {
      expect(optionIds.has(id)).toBe(true);
    }
  }, 40_000);

  it("treats non-withdrawn dropped outbox as error while ignoring withdrawn outbox (#585)", async () => {
    const cluster = await setupSuperagentCluster();
    const { baseUrl, db, adminAuth, alice } = cluster;

    const botDropped = await rpcCall<{ bot: { id: string } }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "投递丢弃Bot" }
    );
    const botWithdrawn = await rpcCall<{ bot: { id: string } }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "仅撤回Bot" }
    );

    const nowIso = new Date().toISOString();
    // 写入一条非 withdrawn 丢弃投递（无沙箱错误、无失败 effect、无异常任务）
    await db.query(
      `INSERT INTO sa_outbox (
         id, bot_id, channel, kind, text, status, attempts, dropped_reason, created_at
       ) VALUES
         ('obx_drop_1', $1, '{}'::jsonb, 'reply', '通知消息', 'dropped', 3, 'session_deleted', $3::timestamptz),
         ('obx_withdraw_1', $2, '{}'::jsonb, 'reply', '已撤回消息', 'dropped', 1, 'withdrawn', $3::timestamptz)`,
      [botDropped.bot.id, botWithdrawn.bot.id, nowIso]
    );

    const listRes = await fetch(`${baseUrl}/api/admin/bots`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { items: AdminBotSummary[]; total: number };
    const droppedSummary = listBody.items.find((b) => b.id === botDropped.bot.id)!;
    const withdrawnSummary = listBody.items.find((b) => b.id === botWithdrawn.bot.id)!;

    expect(droppedSummary.healthIssue).toBe("error");
    expect(droppedSummary.runtime?.droppedOutboxCount).toBe(1);
    expect(withdrawnSummary.healthIssue).toBeNull();
    expect(withdrawnSummary.runtime?.droppedOutboxCount).toBe(0);

    // 按「存在异常」筛选：命中非撤回投递丢弃的 Bot，不包含仅撤回的 Bot
    const errorFilterRes = await fetch(`${baseUrl}/api/admin/bots?runtimeFilter=error`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(errorFilterRes.status).toBe(200);
    const errorFilterBody = (await errorFilterRes.json()) as { items: AdminBotSummary[] };
    expect(errorFilterBody.items.some((b) => b.id === botDropped.bot.id)).toBe(true);
    expect(errorFilterBody.items.some((b) => b.id === botWithdrawn.bot.id)).toBe(false);

    // 概览 errorBots 亦将非撤回投递丢弃计入异常 Bot
    const overviewRes = await fetch(`${baseUrl}/api/admin/bots/overview`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as AdminBotsOverview;
    expect(overview.errorBots).toBe(1);
  }, 30_000);

  it("returns all >100 tickets, keeps early failed effects beyond 100, authorizes >200 deliverables, and deduplicates runtime inspect audit (#580 #581 #582 #583)", async () => {
    const cluster = await setupSuperagentCluster();
    const { baseUrl, db, adminAuth, alice } = cluster;

    // 另建一名审计员验证不同管理员各自记录首次巡检审计
    const createAuditorRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "auditor-581@acme.dev",
        displayName: "巡检审计员",
        password: "Password123!",
        orgRole: "auditor"
      })
    });
    expect(createAuditorRes.status).toBe(201);
    const auditorLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "auditor-581@acme.dev", password: "Password123!" })
    });
    expect(auditorLoginRes.status).toBe(200);
    const auditorAuth = (await auditorLoginRes.json()) as { accessToken: string };

    const created = await rpcCall<{ bot: { id: string } }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "高频巡检Bot" }
    );
    const botId = created.bot.id;
    const botRowRes = await db.query<{ dm_session_id: string }>(
      `SELECT dm_session_id FROM cc_bots WHERE id = $1 LIMIT 1`,
      [botId]
    );
    const dmSessionId = botRowRes.rows[0]!.dm_session_id;

    // 1. 写入 102 条未结束工单 + 5 条较早已完成工单（总计 107 条，#580）
    const baseTime = Date.parse("2026-12-01T00:00:00.000Z");
    const mandateJson = JSON.stringify({
      strength: "explicit",
      policyVersion: "v1",
      basis: { via: "addressed", addressed: "direct" },
      actor: { source: "chat", id: alice.user.id, name: "Alice" },
      scope: "大批量工单回归验证"
    });
    const execJson = JSON.stringify({
      name: "batch-job",
      directory: "work/batch-job",
      assignment: "大批量工单回归验证"
    });
    const originJson = JSON.stringify({ triggerId: "trg_batch", triggerIds: ["trg_batch"] });

    for (let i = 1; i <= 5; i += 1) {
      const ts = new Date(baseTime + i * 1000).toISOString();
      await db.query(
        `INSERT INTO sa_tickets (
           id, bot_id, title, short_name, decision_id, mandate, channels, execution,
           ended, origin, inputs, undelivered, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, 'dec_done', $5::jsonb, '[]'::jsonb, $6::jsonb,
           $7::jsonb, $8::jsonb, '[]'::jsonb, '{}', $9::timestamptz, $9::timestamptz
         )`,
        [
          `tkt_done_${i}`,
          botId,
          `历史已完成任务 ${i}`,
          `done-${i}`,
          mandateJson,
          execJson,
          JSON.stringify({ outcome: "completed", at: ts, by: "executor" }),
          originJson,
          ts
        ]
      );
    }
    for (let i = 1; i <= 102; i += 1) {
      const ts = new Date(baseTime + (100 + i) * 1000).toISOString();
      await db.query(
        `INSERT INTO sa_tickets (
           id, bot_id, title, short_name, decision_id, mandate, channels, execution,
           ended, origin, inputs, undelivered, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, 'dec_open', $5::jsonb, '[]'::jsonb, $6::jsonb,
           NULL, $7::jsonb, '[]'::jsonb, '{}', $8::timestamptz, $8::timestamptz
         )`,
        [
          `tkt_open_${i}`,
          botId,
          `进行中任务 ${i}`,
          `open-${i}`,
          mandateJson,
          execJson,
          originJson,
          ts
        ]
      );
    }

    // 2. 写入 1 条早期失败（已耗尽死信）effect + 105 条更新的待处理 effect（总计 106 条，#583）
    const futureDueIso = new Date(Date.now() + 3_600_000).toISOString();
    await db.query(
      `INSERT INTO sa_effects (
         bot_id, kind, key, payload, due_at, generation, attempts, last_error
       ) VALUES ($1, 'delivery', 'early-failed-key', '{}'::jsonb, $2::timestamptz, 1, 10, 'upstream timeout')`,
      [botId, futureDueIso]
    );
    for (let i = 1; i <= 105; i += 1) {
      await db.query(
        `INSERT INTO sa_effects (
           bot_id, kind, key, payload, due_at, generation, attempts, last_error
         ) VALUES ($1, 'notice', $2, '{}'::jsonb, $3::timestamptz, 1, 0, NULL)`,
        [botId, `pending-key-${i}`, futureDueIso]
      );
    }

    // 3. 写入 205 条产物记录（超过旧 200 条上限，#582）
    for (let i = 1; i <= 205; i += 1) {
      const ts = new Date(baseTime + i * 1000).toISOString();
      const filePath = `/work/batch-job/output-${String(i).padStart(3, "0")}.txt`;
      await db.query(
        `INSERT INTO cc_chat_events (session_id, seq, run_id, timestamp, event_json)
         VALUES ($1, $2, 'run_deliv', $3::timestamptz, $4::jsonb)`,
        [
          dmSessionId,
          i,
          ts,
          JSON.stringify({
            type: "bot.file.produced",
            file: {
              fileId: `file_${i}`,
              path: filePath,
              name: `output-${String(i).padStart(3, "0")}.txt`,
              category: "file",
              mimeType: "text/plain",
              sizeBytes: 128,
              deliveryRole: "final",
              botId,
              createdAt: ts
            }
          })
        ]
      );
    }

    // 首次打开 Bot 详情：验证 #580、#582、#583 以及首次审计写入 (#581)
    const detailRes1 = await fetch(`${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/runtime`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(detailRes1.status).toBe(200);
    const detail = (await detailRes1.json()) as AdminBotRuntimeDetail;

    // #580: 107 条任务全部返回，5 条已完成历史未被挤掉且与 completedTicketCount 一致
    expect(detail.tickets.length).toBe(107);
    expect(detail.runtime.completedTicketCount).toBe(5);
    const completedInDetail = detail.tickets.filter((t) => t.state === "completed");
    expect(completedInDetail.length).toBe(5);
    expect(detail.tickets[0]!.ended).toBeUndefined();
    expect(detail.tickets.some((t) => t.ticketId === "tkt_done_1")).toBe(true);

    // #583: 早期失败 effect 必须出现且排在首位，与 failedEffectCount 一致，且可直接重试/丢弃
    expect(detail.runtime.failedEffectCount).toBe(1);
    expect(detail.effects.length).toBe(106);
    expect(detail.effects[0]!.key).toBe("early-failed-key");
    expect(detail.effects[0]!.lastError).toBe("upstream timeout");

    const retryEarlyRes = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/effects/retry`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ kind: "delivery", key: "early-failed-key" })
      }
    );
    expect(retryEarlyRes.status).toBe(200);

    // #582: 205 条产物全部返回，最早的第 1 条产物预览与下载均通过白名单授权（休眠沙箱返回 409 而非 404）
    expect((detail.deliverables ?? []).length).toBe(205);
    expect(detail.runtime.deliverableCount).toBe(205);
    expect((detail.deliverables ?? []).some((d) => d.filePath === "/work/batch-job/output-001.txt")).toBe(true);

    const oldestPreviewRes = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/deliverables/preview?path=${encodeURIComponent("/work/batch-job/output-001.txt")}`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(oldestPreviewRes.status).toBe(409);
    const oldestPreviewBody = (await oldestPreviewRes.json()) as { code?: string };
    expect(oldestPreviewBody.code).toBe("SANDBOX_NOT_RUNNING");

    const oldestDownloadRes = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/deliverables/download?path=${encodeURIComponent("/work/batch-job/output-001.txt")}`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(oldestDownloadRes.status).toBe(409);

    // 不属于该 Bot 的路径仍拒绝返回 404
    const foreignPreviewRes = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/deliverables/preview?path=${encodeURIComponent("/work/batch-job/output-999.txt")}`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(foreignPreviewRes.status).toBe(404);

    // #581: 自动刷新 (?refresh=1) 与手动刷新都不再新增 bot.runtime.inspect 审计
    const detailRefresh1 = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/runtime?refresh=1`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(detailRefresh1.status).toBe(200);
    const detailRefresh2 = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/runtime`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(detailRefresh2.status).toBe(200);

    // 另一位审计员即使带上 ?refresh=1 首次访问也必须写入其首次巡检审计（不可绕过审计）
    const auditorFirstRes = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/runtime?refresh=1`,
      { headers: { Authorization: `Bearer ${auditorAuth.accessToken}` } }
    );
    expect(auditorFirstRes.status).toBe(200);
    const auditorSecondRes = await fetch(
      `${baseUrl}/api/admin/bots/${encodeURIComponent(botId)}/runtime?refresh=1`,
      { headers: { Authorization: `Bearer ${auditorAuth.accessToken}` } }
    );
    expect(auditorSecondRes.status).toBe(200);

    const inspectAuditRes = await db.query<{ actor_email: string; cnt: number | string }>(
      `SELECT actor_email, COUNT(*)::int AS cnt
       FROM cc_audit_logs
       WHERE action = 'bot.runtime.inspect' AND target_id = $1
       GROUP BY actor_email`,
      [botId]
    );
    const countsByActor = new Map(
      inspectAuditRes.rows.map((r) => [r.actor_email, Number(r.cnt)])
    );
    expect(countsByActor.get(adminAuth.user.email)).toBe(1);
    expect(countsByActor.get("auditor-581@acme.dev")).toBe(1);
  }, 40_000);
});
