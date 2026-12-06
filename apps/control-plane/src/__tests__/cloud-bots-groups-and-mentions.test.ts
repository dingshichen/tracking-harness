import { describe, expect, it } from "vitest";
import { key } from "@tracking-harness/superagent-core";
import { buildChatTriggersForMessage } from "../superagent/sources/chat-source.js";
import type { BotDetail, HarnessEventEnvelope, SessionDetail, SessionSummary } from "@tracking-harness/protocol";
import { registerCloudBotCleanup, rpcCall, waitForCondition, setupSuperagentCluster } from "./helpers/cloud-bots-helpers.js";

registerCloudBotCleanup();

describe("Super-agent Cloud Bot group mentions, addressing & quote replies", () => {
  it("routes unspaced Chinese mentions to the longest matching group member (#365)", async () => {
    const { cp, baseUrl, db, org, alice, bob } = await setupSuperagentCluster();
    const createBot = (name: string) =>
      rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", { name, instructions: "整理周报" });
    const { bot: short } = await createBot("周报助手");
    const { bot: long } = await createBot("周报助手二");
    const { bot: humanPrefix } = await createBot("李");
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "周报群",
      participantUserIds: [bob.user.id],
      participantBotIds: [short.id, long.id, humanPrefix.id]
    });
    const session = await cp.superagentOrchestrator.chatSessions.assertChatOrSpaceAccess(group.id, {
      userId: alice.user.id,
      orgId: org.id
    });
    for (const [content, expected] of [
      ["@周报助手请看一下", [short.id]],
      ["@周报助手，请看", [short.id]],
      ["@周报助手的安排", [short.id]],
      ["@周报助手 请看", [short.id]],
      ["@周报助手二", [long.id]],
      ["@周报助手二请看 @周报助手 也请看", [short.id, long.id]],
      ["@李四请看 @所有人 请看 @周报助手XYZ", []]
    ] as const) {
      const triggers = await buildChatTriggersForMessage({
        db, session, messageId: "msg", threadRootId: "msg", content, attachments: [],
        sender: { userId: alice.user.id, displayName: "张三" },
        timestamp: new Date().toISOString()
      });
      expect(triggers.filter(({ trigger }) => trigger.addressed === "mention").map(({ botId }) => botId).sort(), content)
        .toEqual([...expected].sort());
    }
  }, 30_000);

  it("exposes ownerUserId on group sessions (#363) and keeps main-timeline quote replies independent from worker threads (#361)", async () => {
    const { baseUrl, alice, bob } = await setupSuperagentCluster();

    const { bot } = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      {
        name: "引用与群权限助手",
        instructions: "验证群聊 ownerUserId 与引用回复独立时间线",
        shareScope: "org"
      }
    );

    const groupCreated = await rpcCall<SessionSummary>(
      baseUrl,
      alice.accessToken,
      "session.create",
      {
        kind: "group",
        title: "引用与群权限群",
        participantUserIds: [bob.user.id],
        participantBotIds: [bot.id]
      }
    );
    expect(groupCreated.ownerUserId).toBe(alice.user.id);

    // #363: session.list 与 session.get 对群主和普通成员均暴露 ownerUserId，前端据此区分「解散群聊」与「退出群聊」
    const aliceList = await rpcCall<SessionSummary[]>(baseUrl, alice.accessToken, "session.list");
    const bobList = await rpcCall<SessionSummary[]>(baseUrl, bob.accessToken, "session.list");
    const aliceGroupRow = aliceList.find((s) => s.id === groupCreated.id);
    const bobGroupRow = bobList.find((s) => s.id === groupCreated.id);
    expect(aliceGroupRow?.ownerUserId).toBe(alice.user.id);
    expect(bobGroupRow?.ownerUserId).toBe(alice.user.id);

    const bobDetail = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: groupCreated.id
    });
    expect(bobDetail.session.ownerUserId).toBe(alice.user.id);

    // #361: 在私聊发起一个 Worker 任务，产生独立话题根 threadRootId
    const taskSend = await rpcCall<{ runId: string; messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "[sa-task] 生成季度发布说明"
      }
    );
    const dmWithBotReply = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        d.events.some(
          (e) =>
            e.event.type === "message.completed" &&
            e.event.threadRootId === taskSend.threadRootId
        )
    );
    const botReplyEvt = dmWithBotReply.events.find(
      (e) =>
        e.event.type === "message.completed" && e.event.threadRootId === taskSend.threadRootId
    )!;
    const botReplyMsgId =
      botReplyEvt.event.type === "message.completed" ? botReplyEvt.event.messageId : "";
    expect(botReplyMsgId).toBeTruthy();

    // 主时间线引用回复（replyMode: "quote"）：应保留 replyToMessageId 与 replyPreview，但不串入原 Worker 话题根
    const quotePreview = {
      messageId: botReplyMsgId,
      senderName: "引用与群权限助手",
      snippet: "已完成：生成季度发布说明"
    };
    const quoteSend = await rpcCall<{ runId: string; messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "[sa-answer] 请把风险提示单列出来",
        replyToMessageId: botReplyMsgId,
        replyMode: "quote",
        replyPreview: quotePreview
      }
    );
    expect(quoteSend.threadRootId).toBe(quoteSend.messageId);
    expect(quoteSend.threadRootId).not.toBe(taskSend.threadRootId);

    const dmAfterQuote = await waitForCondition(
      () =>
        rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
          sessionId: bot.dmSessionId
        }),
      (d) =>
        d.events.some(
          (e) =>
            e.event.type === "message.user" &&
            e.event.messageId === quoteSend.messageId
        ) &&
        d.events.some(
          (e) =>
            e.event.type === "message.completed" &&
            e.event.threadRootId === quoteSend.threadRootId
        )
    );
    const persistedQuoteEvt = dmAfterQuote.events.find(
      (e) => e.event.type === "message.user" && e.event.messageId === quoteSend.messageId
    );
    expect(persistedQuoteEvt?.event.type).toBe("message.user");
    if (persistedQuoteEvt?.event.type === "message.user") {
      expect(persistedQuoteEvt.event.replyToMessageId).toBe(botReplyMsgId);
      expect(persistedQuoteEvt.event.replyMode).toBe("quote");
      expect(persistedQuoteEvt.event.replyPreview).toEqual(quotePreview);
      expect(persistedQuoteEvt.event.threadRootId).toBe(quoteSend.messageId);
    }

    // 原话题内仅存初始任务与既有 Worker 消息，不被主时间线引用污染
    const origThread = await rpcCall<{
      rootEvent: HarnessEventEnvelope | null;
      events: HarnessEventEnvelope[];
    }>(baseUrl, alice.accessToken, "session.thread.get", {
      sessionId: bot.dmSessionId,
      rootMessageId: taskSend.threadRootId
    });
    expect(
      origThread.events.some(
        (e) => e.event.type === "message.user" && e.event.messageId === quoteSend.messageId
      )
    ).toBe(false);

    // 显式话题回复（replyMode: "thread"）仍正常挂入原话题根
    const threadSend = await rpcCall<{ runId: string; messageId: string; threadRootId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: bot.dmSessionId,
        content: "话题内补充验收标准",
        replyToMessageId: botReplyMsgId,
        replyMode: "thread"
      }
    );
    expect(threadSend.threadRootId).toBe(taskSend.threadRootId);
  }, 30_000);

  it("enforces chat-source addressing for bot_dm, prefix-overlapping @mentions, unaddressed chatter, and bot replyToMessageId (#367)", async () => {
    const { baseUrl, db, alice, bob } = await setupSuperagentCluster();

    const createBot = (name: string) =>
      rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name,
        instructions: `${name}负责群聊与私聊协同`
      });

    const { bot: botShort } = await createBot("助手");
    const { bot: botLong } = await createBot("助手二");

    const getTriggerAddressed = async (botId: string, messageId: string): Promise<string | null> => {
      const res = await db.query<{ addressed: string | null }>(
        "SELECT addressed FROM sa_triggers WHERE id = $1 AND bot_id = $2 LIMIT 1",
        [key("chat", botId, messageId), botId]
      );
      expect(res.rows).toHaveLength(1);
      return res.rows[0]?.addressed ?? null;
    };

    const getBotReplyEvents = (detail: SessionDetail, botId: string) =>
      detail.events.filter(
        (env) => env.event.type === "message.completed" && env.event.sender?.id === botId
      );

    // 1. AC 1：Bot 私聊中的用户消息，trigger 标记 addressed='direct' 并正常回复
    const dmSend = await rpcCall<{ messageId: string }>(baseUrl, alice.accessToken, "session.send", {
      sessionId: botShort.dmSessionId,
      content: "[sa-answer] 私聊问候，无需 @ 点名"
    });
    expect(await getTriggerAddressed(botShort.id, dmSend.messageId)).toBe("direct");

    const dmAfter = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: botShort.dmSessionId }),
      (detail) => getBotReplyEvents(detail, botShort.id).length >= 1
    );
    expect(getBotReplyEvents(dmAfter, botShort.id)).toHaveLength(1);

    // 2. 创建同群包含「助手」与「助手二」的群聊
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "点名路由全链路门禁群",
      participantUserIds: [bob.user.id],
      participantBotIds: [botShort.id, botLong.id]
    });

    // 3. AC 3：群聊普通发言（无 @、无回复关系）时任何 Bot 都不得被点名并保持静默
    const plainSend = await rpcCall<{ messageId: string }>(baseUrl, alice.accessToken, "session.send", {
      sessionId: group.id,
      content: "大家讨论一下发布排期，文本里提到助手和助手二但没有点名"
    });
    expect(await getTriggerAddressed(botShort.id, plainSend.messageId)).toBeNull();
    expect(await getTriggerAddressed(botLong.id, plainSend.messageId)).toBeNull();
    await new Promise((r) => setTimeout(r, 600));
    const groupAfterPlain = await rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(groupAfterPlain.events.some((e) => e.event.type === "message.completed")).toBe(false);

    // 4. AC 2 & AC 4：@助手二 只点名后者，不误伤「助手」
    const mentionLongSend = await rpcCall<{ messageId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "@助手二 [sa-answer] 请汇报发布状态"
      }
    );
    expect(await getTriggerAddressed(botLong.id, mentionLongSend.messageId)).toBe("mention");
    expect(await getTriggerAddressed(botShort.id, mentionLongSend.messageId)).toBeNull();

    const groupAfterMentionLong = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: group.id }),
      (detail) => getBotReplyEvents(detail, botLong.id).length === 1
    );
    await new Promise((r) => setTimeout(r, 500));
    const groupConfirmLongOnly = await rpcCall<SessionDetail>(
      baseUrl,
      alice.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(getBotReplyEvents(groupConfirmLongOnly, botLong.id)).toHaveLength(1);
    expect(getBotReplyEvents(groupConfirmLongOnly, botShort.id)).toHaveLength(0);

    const botLongReplyEv = getBotReplyEvents(groupAfterMentionLong, botLong.id)[0];
    const botLongReplyMsgId =
      botLongReplyEv?.event.type === "message.completed" ? botLongReplyEv.event.messageId : undefined;
    expect(botLongReplyMsgId).toBeTruthy();

    // 5. AC 2 & AC 4：@助手 只点名前者，不误伤「助手二」
    const mentionShortSend = await rpcCall<{ messageId: string }>(
      baseUrl,
      bob.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "@助手 [sa-answer] 请汇报测试状态"
      }
    );
    expect(await getTriggerAddressed(botShort.id, mentionShortSend.messageId)).toBe("mention");
    expect(await getTriggerAddressed(botLong.id, mentionShortSend.messageId)).toBeNull();

    await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", { sessionId: group.id }),
      (detail) => getBotReplyEvents(detail, botShort.id).length === 1
    );
    await new Promise((r) => setTimeout(r, 500));
    const groupAfterMentionShort = await rpcCall<SessionDetail>(
      baseUrl,
      bob.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(getBotReplyEvents(groupAfterMentionShort, botShort.id)).toHaveLength(1);
    expect(getBotReplyEvents(groupAfterMentionShort, botLong.id)).toHaveLength(1);

    // 6. AC 2：无 @ 但带 replyToMessageId 指向「助手二」消息 -> 仅「助手二」为 mention 并回复
    const replyBotSend = await rpcCall<{ messageId: string }>(
      baseUrl,
      alice.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "[sa-answer] 收到，请补充耗时统计",
        replyToMessageId: botLongReplyMsgId!
      }
    );
    expect(await getTriggerAddressed(botLong.id, replyBotSend.messageId)).toBe("mention");
    expect(await getTriggerAddressed(botShort.id, replyBotSend.messageId)).toBeNull();

    const groupAfterBotReply = await waitForCondition(
      () => rpcCall<SessionDetail>(baseUrl, alice.accessToken, "session.get", { sessionId: group.id }),
      (detail) =>
        getBotReplyEvents(detail, botLong.id).some(
          (env) => env.event.type === "message.completed" && env.event.content.includes("耗时统计")
        )
    );
    expect(getBotReplyEvents(groupAfterBotReply, botLong.id)).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 500));
    const groupConfirmReplyOnlyLong = await rpcCall<SessionDetail>(
      baseUrl,
      alice.accessToken,
      "session.get",
      { sessionId: group.id }
    );
    expect(getBotReplyEvents(groupConfirmReplyOnlyLong, botShort.id)).toHaveLength(1);

    // 7. AC 3：带 replyToMessageId 回复人类普通消息且无 @ -> 两个 Bot 均不得被点名并保持静默
    const replyHumanSend = await rpcCall<{ messageId: string }>(
      baseUrl,
      bob.accessToken,
      "session.send",
      {
        sessionId: group.id,
        content: "[sa-answer] 同意该排期安排",
        replyToMessageId: plainSend.messageId
      }
    );
    expect(await getTriggerAddressed(botShort.id, replyHumanSend.messageId)).toBeNull();
    expect(await getTriggerAddressed(botLong.id, replyHumanSend.messageId)).toBeNull();
    await new Promise((r) => setTimeout(r, 600));
    const groupFinal = await rpcCall<SessionDetail>(baseUrl, bob.accessToken, "session.get", {
      sessionId: group.id
    });
    expect(getBotReplyEvents(groupFinal, botShort.id)).toHaveLength(1);
    expect(getBotReplyEvents(groupFinal, botLong.id)).toHaveLength(2);
  }, 40_000);
});
