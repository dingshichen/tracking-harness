import { describe, expect, it } from "vitest";
import type { BotDetail, SessionSummary } from "@tracking-harness/protocol";
import { key } from "@tracking-harness/superagent-core";
import { ChatEventStore } from "../chat/chat-event-store.js";
import { readSuperagentResource } from "../superagent/resources.js";
import { registerCloudBotCleanup, rpcCall, setupSuperagentCluster } from "./helpers/cloud-bots-helpers.js";

registerCloudBotCleanup();

describe("Super-agent cross-session and cross-tenant IDOR protection (#644)", () => {
  it("blocks sa_read('conversation/*') for sessions the bot does not belong to", async () => {
    const { cp, baseUrl, db, org, alice, bob } = await setupSuperagentCluster();
    const { bot, session: aliceBotDm } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "Alice 助手", instructions: "安全测试" }
    );

    // 创建一个 Alice 不希望该 Bot 读取的私聊会话（bob 与另一 Bot）
    const { session: bobBotDm } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      bob.accessToken,
      "bot.create",
      { name: "Bob 助手", instructions: "安全测试" }
    );

    const repo = cp.superagentOrchestrator.getBotRepositoryForAdmin(bot.id);
    const chatEvents = new ChatEventStore(db);

    // 合法：读取自身 bot_dm 会话
    const allowed = await readSuperagentResource({
      db,
      botId: bot.id,
      role: "router",
      repo,
      chatEvents,
      resource: `conversation/${aliceBotDm.id}`
    });
    expect(allowed).toBeTruthy();

    // 非法：读取他人 bot_dm 会话 -> 403
    await expect(
      readSuperagentResource({
        db,
        botId: bot.id,
        role: "router",
        repo,
        chatEvents,
        resource: `conversation/${bobBotDm.id}`
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    // 非法：创建一个不在群里的普通会话（直接写库模拟他组织会话）-> 403
    const nowIso = new Date().toISOString();
    await db.query(
      `INSERT INTO cc_organizations (id, name, slug, created_at, updated_at)
       VALUES ($1, 'Other Tenant', 'other-tenant', $2, $2)`,
      ["org_other_tenant", nowIso]
    );
    await db.query(
      `INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, kind, title, created_at, updated_at)
       VALUES ($1, $2, $3, 'group', 'Other Org Group', $4, $4)`,
      ["sess_other_org_secret", "org_other_tenant", bob.user.id, nowIso]
    );
    await expect(
      readSuperagentResource({
        db,
        botId: bot.id,
        role: "router",
        repo,
        chatEvents,
        resource: "conversation/sess_other_org_secret"
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    void org;
  }, 30_000);

  it("blocks a co-group member from reading, stopping, retrying, or unsubscribing Alice's DM ticket", async () => {
    const { cp, baseUrl, alice, bob, org } = await setupSuperagentCluster();
    const { bot, session: aliceDm } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "共享协作助手", instructions: "安全测试" }
    );

    // 将 Bot 拉入 Alice 与 Bob 的共同群聊，使 assertBotViewableByUser(bob, bot) 放行
    await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "Alice & Bob 协作群",
      participantUserIds: [bob.user.id],
      participantBotIds: [bot.id]
    });

    // 在 Alice 私聊中创建一个工单并订阅私聊 thread
    const repo = cp.superagentOrchestrator.getBotRepositoryForAdmin(bot.id);
    const dmTicketId = "tkt_alice_dm_secret";
    const dmThreadKey = `chat:${aliceDm.id}:msg_root_1`;
    const now = new Date().toISOString();
    await repo.tickets.save({
      id: dmTicketId,
      state: "queued",
      title: "Alice 机密任务",
      shortName: "alice-secret",
      decisionId: "dec_secret_1",
      inputs: [],
      undelivered: [],
      follows: [],
      answers: [],
      revision: 1,
      origin: { triggerId: "trig_secret_1", triggerIds: ["trig_secret_1"] },
      mandate: {
        scope: "处理 Alice 私聊里的机密数据",
        actor: { source: "chat", id: alice.user.id, name: "Alice" }
      },
      channels: [{ kind: "chat", address: { sessionId: aliceDm.id, threadRootId: "msg_root_1" } }],
      assignments: [],
      createdAt: now,
      updatedAt: now
    } as never);
    await repo.threads.save({
      key: dmThreadKey,
      meta: { label: "Alice 私聊" },
      subscriptions: [dmTicketId],
      pending: [],
      correlated: [],
      lastAt: now,
      createdAt: now
    } as never);

    // Alice 本人可以访问
    const aliceDetail = await cp.superagentOrchestrator.getTicketDetail(org.id, alice.user.id, {
      botId: bot.id,
      ticketId: dmTicketId
    });
    expect(aliceDetail.ticketId).toBe(dmTicketId);

    // 同群成员 Bob 越权读取、停止、重试、退订 Alice 私聊工单均必须 403
    await expect(
      cp.superagentOrchestrator.getTicketDetail(org.id, bob.user.id, {
        botId: bot.id,
        ticketId: dmTicketId
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      cp.superagentOrchestrator.stopTicket(org.id, bob.user.id, {
        botId: bot.id,
        ticketId: dmTicketId
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      cp.superagentOrchestrator.retryTicket(org.id, bob.user.id, {
        botId: bot.id,
        ticketId: dmTicketId
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      cp.superagentOrchestrator.unsubscribeThread(org.id, bob.user.id, {
        botId: bot.id,
        thread: dmThreadKey
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      cp.superagentOrchestrator.unsubscribeThread(org.id, bob.user.id, {
        botId: bot.id,
        thread: "routine:rtn_alice_private"
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    void key;
  }, 30_000);
});
