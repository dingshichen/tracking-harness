import { describe, expect, it } from "vitest";
import type { BotDetail, SessionSummary } from "@tracking-harness/protocol";
import { sha256Hex } from "../db/crypto.js";
import { RoutineScheduler } from "../scheduler.js";
import { scheduleSuperagentRoutine } from "../superagent/sources/routine-source.js";
import {
  registerCloudBotCleanup,
  rpcCall,
  setupSuperagentCluster
} from "./helpers/cloud-bots-helpers.js";

/**
 * 停用 Bot 时同步停用并卸载名下例行任务与 Webhook 回归测试 (#430)。
 * @author ding.shichen
 */

registerCloudBotCleanup();

describe("apps/control-plane bot disable routines & webhook guard (#430)", () => {
  it("disables and unschedules bot routines, blocks webhooks & RPC re-enable, and keeps them disabled after bot re-enable", async () => {
    const { cp, db, baseUrl, adminAuth, alice } = await setupSuperagentCluster();
    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "巡检例行 Bot", instructions: "执行周期与定时巡检" }
    );

    const cronRoutine = await scheduleSuperagentRoutine({
      db,
      orgId: alice.activeOrg.id,
      ownerUserId: alice.user.id,
      botId: bot.id,
      targetSessionId: bot.dmSessionId,
      name: "每日巡检",
      prompt: "检查服务健康状态",
      scheduleCron: "0 9 * * *",
      onRoutineCreated: (orgId, ownerUserId, def) => {
        cp.scheduler.registerRoutine(ownerUserId, def, orgId);
      }
    });

    const oneShotRoutine = await scheduleSuperagentRoutine({
      db,
      orgId: alice.activeOrg.id,
      ownerUserId: alice.user.id,
      botId: bot.id,
      targetSessionId: bot.dmSessionId,
      name: "延迟复核",
      prompt: "30 分钟后复核指标",
      runAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      onRoutineCreated: (orgId, ownerUserId, def) => {
        cp.scheduler.registerRoutine(ownerUserId, def, orgId);
      }
    });

    const hookSecret = "bot-hook-secret-430";
    await db.query(
      `UPDATE cc_routines
       SET webhook_enabled = TRUE, webhook_secret_hash = $1, updated_at = NOW()
       WHERE id = $2`,
      [sha256Hex(hookSecret), cronRoutine.id]
    );
    cp.scheduler.registerRoutine(
      alice.user.id,
      { ...cronRoutine, webhookEnabled: true },
      alice.activeOrg.id
    );

    expect(cp.scheduler.hasScheduledJob(cronRoutine.id)).toBe(true);
    expect(cp.scheduler.hasScheduledJob(oneShotRoutine.id)).toBe(true);

    const hookBeforeRes = await fetch(`${baseUrl}/webhooks/${cronRoutine.id}`, {
      method: "POST",
      headers: { "x-webhook-secret": hookSecret }
    });
    expect(hookBeforeRes.status).toBe(200);

    // 管理员停用该 Bot
    const disableRes = await fetch(`${baseUrl}/api/admin/bots/${bot.id}/disable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(disableRes.status).toBe(200);

    // 1. 库中全部例行任务已停用且关闭 Webhook，调度器内存定时已卸载
    const rowsAfterDisable = await db.query<{
      id: string;
      enabled: boolean;
      webhook_enabled: boolean;
    }>(
      "SELECT id, enabled, webhook_enabled FROM cc_routines WHERE bot_id = $1 ORDER BY id ASC",
      [bot.id]
    );
    expect(rowsAfterDisable.rows).toHaveLength(2);
    for (const row of rowsAfterDisable.rows) {
      expect(row.enabled).toBe(false);
      expect(row.webhook_enabled).toBe(false);
    }
    expect(cp.scheduler.hasScheduledJob(cronRoutine.id)).toBe(false);
    expect(cp.scheduler.hasScheduledJob(oneShotRoutine.id)).toBe(false);

    // 2. Webhook 无论是否携带正确密钥均返回 403，不再返回 200 空跑
    for (const headers of [
      { "x-webhook-secret": hookSecret },
      { "x-webhook-secret": "wrong-secret" },
      {}
    ] as Array<Record<string, string>>) {
      const hookAfterRes = await fetch(`${baseUrl}/webhooks/${cronRoutine.id}`, {
        method: "POST",
        headers
      });
      expect(hookAfterRes.status).toBe(403);
    }

    // 3. enqueueRoutineDue 显式拒绝已停用的 Bot
    await expect(
      cp.superagentOrchestrator.enqueueRoutineDue({
        routineId: cronRoutine.id,
        orgId: alice.activeOrg.id,
        ownerUserId: alice.user.id,
        botId: bot.id,
        targetSessionId: bot.dmSessionId,
        name: cronRoutine.name,
        prompt: cronRoutine.prompt,
        oneShot: false
      })
    ).rejects.toMatchObject({ statusCode: 403, code: "BOT_DISABLED" });

    // 4. 创建者通过 routine.upsert 尝试重新启用或修改被拒绝，且不会重新注册到调度器
    await expect(
      rpcCall(baseUrl, alice.accessToken, "routine.upsert", {
        ...cronRoutine,
        enabled: true,
        webhookEnabled: true
      })
    ).rejects.toMatchObject({ errorCode: "BOT_DISABLED", status: 403 });
    expect(cp.scheduler.hasScheduledJob(cronRoutine.id)).toBe(false);

    // 5. 创建者通过 routine.trigger 手动触发被拒绝
    await expect(
      rpcCall(baseUrl, alice.accessToken, "routine.trigger", {
        id: cronRoutine.id,
        trigger: "manual"
      })
    ).rejects.toMatchObject({ errorCode: "BOT_DISABLED", status: 403 });

    // 6. 管理员重新启用 Bot 后，原有已停用例行任务不得自动复活
    const enableRes = await fetch(`${baseUrl}/api/admin/bots/${bot.id}/enable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(enableRes.status).toBe(200);

    const rowsAfterReenable = await db.query<{
      id: string;
      enabled: boolean;
      webhook_enabled: boolean;
    }>(
      "SELECT id, enabled, webhook_enabled FROM cc_routines WHERE bot_id = $1",
      [bot.id]
    );
    for (const row of rowsAfterReenable.rows) {
      expect(row.enabled).toBe(false);
      expect(row.webhook_enabled).toBe(false);
    }
    expect(cp.scheduler.hasScheduledJob(cronRoutine.id)).toBe(false);
    expect(cp.scheduler.hasScheduledJob(oneShotRoutine.id)).toBe(false);

    const hookAfterReenableRes = await fetch(`${baseUrl}/webhooks/${cronRoutine.id}`, {
      method: "POST",
      headers: { "x-webhook-secret": hookSecret }
    });
    expect(hookAfterReenableRes.status).toBe(403);
  }, 30_000);

  it("disables and unschedules routines when bot owner is disabled without affecting other members' bots", async () => {
    const { cp, db, baseUrl, adminAuth, alice, bob } = await setupSuperagentCluster();

    const { bot: aliceBot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "Alice 巡检官", instructions: "负责 Alice 例行任务" }
    );
    const { bot: bobBot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      bob.accessToken,
      "bot.create",
      { name: "Bob 巡检官", instructions: "负责 Bob 例行任务" }
    );

    const aliceRoutine = await scheduleSuperagentRoutine({
      db,
      orgId: alice.activeOrg.id,
      ownerUserId: alice.user.id,
      botId: aliceBot.id,
      targetSessionId: aliceBot.dmSessionId,
      name: "Alice 早报",
      prompt: "汇总日报",
      scheduleCron: "0 9 * * *",
      onRoutineCreated: (orgId, ownerUserId, def) => {
        cp.scheduler.registerRoutine(ownerUserId, def, orgId);
      }
    });
    const bobRoutine = await scheduleSuperagentRoutine({
      db,
      orgId: bob.activeOrg.id,
      ownerUserId: bob.user.id,
      botId: bobBot.id,
      targetSessionId: bobBot.dmSessionId,
      name: "Bob 早报",
      prompt: "汇总指标",
      scheduleCron: "0 10 * * *",
      onRoutineCreated: (orgId, ownerUserId, def) => {
        cp.scheduler.registerRoutine(ownerUserId, def, orgId);
      }
    });

    const aliceHookSecret = "alice-hook-430";
    const bobHookSecret = "bob-hook-430";
    await db.query(
      "UPDATE cc_routines SET webhook_enabled = TRUE, webhook_secret_hash = $1 WHERE id = $2",
      [sha256Hex(aliceHookSecret), aliceRoutine.id]
    );
    await db.query(
      "UPDATE cc_routines SET webhook_enabled = TRUE, webhook_secret_hash = $1 WHERE id = $2",
      [sha256Hex(bobHookSecret), bobRoutine.id]
    );
    cp.scheduler.registerRoutine(
      alice.user.id,
      { ...aliceRoutine, webhookEnabled: true },
      alice.activeOrg.id
    );
    cp.scheduler.registerRoutine(
      bob.user.id,
      { ...bobRoutine, webhookEnabled: true },
      bob.activeOrg.id
    );

    // 禁用成员 Alice，连带停用其名下 Bot 及其例行任务
    const disableUserRes = await fetch(`${baseUrl}/api/admin/users/${alice.user.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(disableUserRes.status).toBe(200);

    const aliceRowRes = await db.query<{ enabled: boolean; webhook_enabled: boolean }>(
      "SELECT enabled, webhook_enabled FROM cc_routines WHERE id = $1",
      [aliceRoutine.id]
    );
    expect(aliceRowRes.rows[0]?.enabled).toBe(false);
    expect(aliceRowRes.rows[0]?.webhook_enabled).toBe(false);
    expect(cp.scheduler.hasScheduledJob(aliceRoutine.id)).toBe(false);

    const aliceHookRes = await fetch(`${baseUrl}/webhooks/${aliceRoutine.id}`, {
      method: "POST",
      headers: { "x-webhook-secret": aliceHookSecret }
    });
    expect(aliceHookRes.status).toBe(403);

    // Bob 的 Bot 与例行任务不受影响
    const bobRowRes = await db.query<{ enabled: boolean; webhook_enabled: boolean }>(
      "SELECT enabled, webhook_enabled FROM cc_routines WHERE id = $1",
      [bobRoutine.id]
    );
    expect(bobRowRes.rows[0]?.enabled).toBe(true);
    expect(bobRowRes.rows[0]?.webhook_enabled).toBe(true);
    expect(cp.scheduler.hasScheduledJob(bobRoutine.id)).toBe(true);

    const bobHookRes = await fetch(`${baseUrl}/webhooks/${bobRoutine.id}`, {
      method: "POST",
      headers: { "x-webhook-secret": bobHookSecret }
    });
    expect(bobHookRes.status).toBe(200);
  }, 30_000);

  it("ignores legacy enabled routines of disabled bots on bootstrapFromDb and rejects their webhooks with 403", async () => {
    const { cp, db, sandboxManager, baseUrl, adminAuth, alice } = await setupSuperagentCluster();
    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "历史遗留 Bot", instructions: "测试遗留脏数据防御" }
    );

    const legacyRoutine = await scheduleSuperagentRoutine({
      db,
      orgId: alice.activeOrg.id,
      ownerUserId: alice.user.id,
      botId: bot.id,
      targetSessionId: bot.dmSessionId,
      name: "遗留例行任务",
      prompt: "不应被重新加载或触发",
      scheduleCron: "0 11 * * *"
    });

    // 先正常停用 Bot，再模拟历史版本遗留：数据库里 enabled/webhook_enabled 仍为 TRUE
    const disableRes = await fetch(`${baseUrl}/api/admin/bots/${bot.id}/disable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(disableRes.status).toBe(200);

    const legacySecret = "legacy-hook-secret-430";
    await db.query(
      `UPDATE cc_routines
       SET enabled = TRUE, webhook_enabled = TRUE, webhook_secret_hash = $1
       WHERE id = $2`,
      [sha256Hex(legacySecret), legacyRoutine.id]
    );

    // 模拟重启重建 RoutineScheduler 并从数据库加载
    const rebootedScheduler = new RoutineScheduler(sandboxManager, { db });
    try {
      await rebootedScheduler.bootstrapFromDb();
      expect(rebootedScheduler.hasScheduledJob(legacyRoutine.id)).toBe(false);
    } finally {
      rebootedScheduler.stopAll();
    }

    // 即使库中存在遗留 enabled=TRUE & webhook_enabled=TRUE，Webhook 依然必须拒绝并返回 403
    const hookRes = await fetch(`${baseUrl}/webhooks/${legacyRoutine.id}`, {
      method: "POST",
      headers: { "x-webhook-secret": legacySecret }
    });
    expect(hookRes.status).toBe(403);

    // 校验原实例调度器也未误触发注册
    expect(cp.scheduler.hasScheduledJob(legacyRoutine.id)).toBe(false);
  }, 30_000);
});
