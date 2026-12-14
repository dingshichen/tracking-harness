import { afterEach, describe, expect, it } from "vitest";
import { key, type Trigger } from "@tracking-harness/superagent-core";
import {
  AuditService,
  BotDirectoryService,
  ChatEventStore,
  ChatSessionService,
  createPgliteDatabase,
  runControlPlaneMigrations,
  type ChatSessionRow,
  type CloudSessionSpaceService,
  type ISandboxLifecycleManager
} from "../index.js";
import { buildChatTriggersForMessage, createChatChannelDeliverer } from "../superagent/sources/chat-source.js";

/**
 * 内部聊天信源（ChatSource）与会话点名路由回归测试（#367 + 群聊 @所有人 与无定向开放消息）：
 * - 验证 Bot 私聊消息固定生成 addressed='direct'；
 * - 验证群聊显式 @Bot、前缀重叠 Bot 名（如「助手」与「助手二」）、特殊字符与大小写隔离；
 * - 验证群聊 @所有人 / @all 触发全员 Bot（addressed='all'，同条中单独 @的 Bot 保持 'mention'）；
 * - 验证群聊无 @ 指定成员且无回复关系的开放消息触发全员 Bot（addressed='open'）；
 * - 验证仅 @ 人类成员、回复人类消息（无 @）及 user_dm 不误点名任何 Bot；
 * - 验证 ChatSessionService.sendChatMessage 对 thread / quote 模式下回复 Bot 消息写入 replyTargetBotId 并仅点名目标 Bot。
 * @author ding.shichen
 */

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
}, 25_000);

async function setupChatSourceFixture() {
  const db = await createPgliteDatabase();
  cleanups.push(() => db.close());
  await runControlPlaneMigrations(db);

  const orgId = "org_chat_source_test";
  const alice = {
    userId: "usr_alice",
    email: "alice@chat-source.test",
    displayName: "张三"
  };
  const bob = {
    userId: "usr_bob",
    email: "bob@chat-source.test",
    displayName: "李四"
  };

  await db.query(
    `INSERT INTO cc_organizations (id, slug, name) VALUES ($1, $2, $3)`,
    [orgId, "chat-source-test", "Chat Source Test Org"]
  );
  for (const user of [alice, bob]) {
    await db.query(
      `INSERT INTO cc_users (id, email, display_name, password_hash)
       VALUES ($1, $2, $3, 'hash_not_used')`,
      [user.userId, user.email, user.displayName]
    );
    await db.query(
      `INSERT INTO cc_org_memberships (id, org_id, user_id, role, status)
       VALUES ($1, $2, $3, 'member', 'active')`,
      [`mem_${user.userId}`, orgId, user.userId]
    );
  }

  const noopSandboxManager = {
    stopSandbox: async () => true,
    listSandboxes: async () => [],
    getSandbox: async () => null
  } as unknown as ISandboxLifecycleManager;
  const noopSpaceService = {
    recordLastActiveSessionId: async () => {}
  } as unknown as CloudSessionSpaceService;

  const audit = new AuditService(db);
  const eventStore = new ChatEventStore(db);
  const botDirectory = new BotDirectoryService(db, noopSandboxManager, audit, eventStore);
  const chatSessions = new ChatSessionService(
    db,
    noopSandboxManager,
    noopSpaceService,
    audit,
    eventStore,
    botDirectory
  );

  const createGroupBot = async (name: string) => {
    const created = await botDirectory.createBot(orgId, alice, { name, instructions: `${name}职责` });
    return created.bot;
  };

  const botShort = await createGroupBot("助手");
  const botLong = await createGroupBot("助手二");
  const botSpecial = await createGroupBot("C++(v2)");
  const botAlpha = await createGroupBot("Alpha_Bot");

  const groupSummary = await chatSessions.createGroupSession(orgId, alice, {
    title: "点名路由测试群",
    participantUserIds: [bob.userId],
    participantBotIds: [botShort.id, botLong.id, botSpecial.id, botAlpha.id]
  });

  const userDmSummary = await chatSessions.openOrCreateUserDmSession(orgId, alice, bob.userId);

  const fetchSessionRow = async (sessionId: string): Promise<ChatSessionRow> => {
    const res = await db.query<ChatSessionRow>(
      "SELECT * FROM cc_cloud_sessions WHERE id = $1 LIMIT 1",
      [sessionId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error(`Missing session row: ${sessionId}`);
    }
    return row;
  };

  const [dmSessionRow, groupSessionRow, userDmSessionRow] = await Promise.all([
    fetchSessionRow(botShort.dmSessionId),
    fetchSessionRow(groupSummary.id),
    fetchSessionRow(userDmSummary.id)
  ]);

  return {
    db,
    orgId,
    alice,
    bob,
    botShort,
    botLong,
    botSpecial,
    botAlpha,
    dmSessionRow,
    groupSessionRow,
    userDmSessionRow,
    eventStore,
    botDirectory,
    chatSessions
  };
}

function findBotTrigger(
  triggers: Array<{ botId: string; trigger: Trigger }>,
  botId: string
): Trigger {
  const hit = triggers.find((item) => item.botId === botId);
  if (!hit) {
    throw new Error(`Expected trigger for bot ${botId}`);
  }
  return hit.trigger;
}

describe("buildChatTriggersForMessage addressing rules (#367)", () => {
  it("marks bot_dm user messages with addressed='direct'", async () => {
    const { db, alice, botShort, dmSessionRow } = await setupChatSourceFixture();
    const timestamp = "2026-12-05T10:00:00.000Z";

    const triggers = await buildChatTriggersForMessage({
      db,
      session: dmSessionRow,
      messageId: "msg_dm_1",
      threadRootId: "msg_dm_1",
      sender: { userId: alice.userId, displayName: alice.displayName },
      content: "帮我看一下今天的服务状态，无需点名",
      attachments: [],
      timestamp
    });

    expect(triggers).toHaveLength(1);
    const trigger = findBotTrigger(triggers, botShort.id);
    expect(trigger.id).toBe(key("chat", botShort.id, "msg_dm_1"));
    expect(trigger.addressed).toBe("direct");
    expect(trigger.conversation.kind).toBe("bot_dm");
    expect(trigger.threads).toEqual([{ source: "chat", id: `${dmSessionRow.id}:msg_dm_1` }]);
    expect(trigger.meta).toEqual({
      messageId: "msg_dm_1",
      threadRootId: "msg_dm_1",
      sessionKind: "bot_dm"
    });
  }, 15_000);

  it("isolates prefix-overlapping names (助手 vs 助手二), punctuation boundaries, special chars, and case in group chats", async () => {
    const { db, alice, botShort, botLong, botSpecial, botAlpha, groupSessionRow } =
      await setupChatSourceFixture();

    const cases: Array<{ content: string; expectedMentionedBotIds: string[]; expectOpenAll?: boolean }> = [
      // 「助手二」不得误匹配「助手」
      { content: "@助手二 请核对发布清单", expectedMentionedBotIds: [botLong.id] },
      { content: "请看下 @助手二", expectedMentionedBotIds: [botLong.id] },
      { content: "@助手二，请处理", expectedMentionedBotIds: [botLong.id] },
      { content: "@助手二：看看", expectedMentionedBotIds: [botLong.id] },
      { content: "@助手二！", expectedMentionedBotIds: [botLong.id] },
      { content: "（@助手二）", expectedMentionedBotIds: [botLong.id] },
      { content: "【@助手二】", expectedMentionedBotIds: [botLong.id] },
      { content: "@助手二请看下", expectedMentionedBotIds: [botLong.id] },
      // 「助手」不得误匹配「助手二」
      { content: "@助手 请核对测试清单", expectedMentionedBotIds: [botShort.id] },
      { content: "@助手，请处理", expectedMentionedBotIds: [botShort.id] },
      { content: "@助手。", expectedMentionedBotIds: [botShort.id] },
      { content: "(@助手)", expectedMentionedBotIds: [botShort.id] },
      { content: "[@助手]", expectedMentionedBotIds: [botShort.id] },
      { content: "@助手请看下", expectedMentionedBotIds: [botShort.id] },
      // 同时显式点名两者
      { content: "@助手二 和 @助手 一起看一下", expectedMentionedBotIds: [botShort.id, botLong.id] },
      // 正则特殊字符与大小写边界（未命中任何群成员且无回复时回落为 group open，而非误匹配成 mention）
      { content: "@C++(v2) 看看构建输出", expectedMentionedBotIds: [botSpecial.id] },
      { content: "@C++(v2)x 看看构建输出", expectedMentionedBotIds: [], expectOpenAll: true },
      { content: "@alpha_bot status", expectedMentionedBotIds: [botAlpha.id] },
      { content: "@助手XYZ 请忽略", expectedMentionedBotIds: [], expectOpenAll: true }
    ];

    for (const [idx, testCase] of cases.entries()) {
      const triggers = await buildChatTriggersForMessage({
        db,
        session: groupSessionRow,
        messageId: `msg_mention_${idx}`,
        threadRootId: `msg_mention_${idx}`,
        sender: { userId: alice.userId, displayName: alice.displayName },
        content: testCase.content,
        attachments: [],
        timestamp: "2026-12-05T10:05:00.000Z"
      });

      expect(triggers).toHaveLength(4);
      const mentioned = triggers
        .filter((item) => item.trigger.addressed === "mention")
        .map((item) => item.botId)
        .sort();
      expect(mentioned, testCase.content).toEqual([...testCase.expectedMentionedBotIds].sort());

      for (const item of triggers) {
        if (!testCase.expectedMentionedBotIds.includes(item.botId)) {
          if (testCase.expectOpenAll) {
            expect(item.trigger.addressed, `${testCase.content} -> ${item.botId}`).toBe("open");
          } else {
            expect(item.trigger.addressed, `${testCase.content} -> ${item.botId}`).toBeUndefined();
            expect("addressed" in item.trigger, `${testCase.content} -> ${item.botId}`).toBe(false);
          }
        }
      }
    }
  }, 15_000);

  it("addresses only the target Bot on replyTargetBotId and leaves unmentioned bots unaddressed", async () => {
    const { db, alice, botShort, botLong, botSpecial, botAlpha, groupSessionRow } =
      await setupChatSourceFixture();

    const replyToShort = await buildChatTriggersForMessage({
      db,
      session: groupSessionRow,
      messageId: "msg_reply_short",
      threadRootId: "msg_root_1",
      replyToMessageId: "msg_bot_short_1",
      replyTargetBotId: botShort.id,
      sender: { userId: alice.userId, displayName: alice.displayName },
      content: "好的，按这个方案推进",
      attachments: [],
      timestamp: "2026-12-05T10:10:00.000Z"
    });

    const shortTrigger = findBotTrigger(replyToShort, botShort.id);
    expect(shortTrigger.addressed).toBe("mention");
    expect(shortTrigger.meta.replyToMessageId).toBe("msg_bot_short_1");
    expect(shortTrigger.threads).toEqual([{ source: "chat", id: `${groupSessionRow.id}:msg_root_1` }]);
    for (const otherId of [botLong.id, botSpecial.id, botAlpha.id]) {
      const other = findBotTrigger(replyToShort, otherId);
      expect(other.addressed).toBeUndefined();
      expect("addressed" in other).toBe(false);
    }

    const replyToLong = await buildChatTriggersForMessage({
      db,
      session: groupSessionRow,
      messageId: "msg_reply_long",
      threadRootId: "msg_root_2",
      replyToMessageId: "msg_bot_long_1",
      replyTargetBotId: botLong.id,
      sender: { userId: alice.userId, displayName: alice.displayName },
      content: "补充一下耗时统计",
      attachments: [],
      timestamp: "2026-12-05T10:11:00.000Z"
    });

    expect(findBotTrigger(replyToLong, botLong.id).addressed).toBe("mention");
    expect(findBotTrigger(replyToLong, botShort.id).addressed).toBeUndefined();

    // 正文显式 @助手 且同时回复助手二的消息：两个目标 Bot 都应收到 addressed='mention'
    const mixedTriggers = await buildChatTriggersForMessage({
      db,
      session: groupSessionRow,
      messageId: "msg_reply_mixed",
      threadRootId: "msg_root_2",
      replyToMessageId: "msg_bot_long_1",
      replyTargetBotId: botLong.id,
      sender: { userId: alice.userId, displayName: alice.displayName },
      content: "@助手 也同步看下结果",
      attachments: [],
      timestamp: "2026-12-05T10:12:00.000Z"
    });
    expect(findBotTrigger(mixedTriggers, botShort.id).addressed).toBe("mention");
    expect(findBotTrigger(mixedTriggers, botLong.id).addressed).toBe("mention");
    expect(findBotTrigger(mixedTriggers, botSpecial.id).addressed).toBeUndefined();
    expect(findBotTrigger(mixedTriggers, botAlpha.id).addressed).toBeUndefined();
  }, 15_000);

  it("routes @所有人 / @all as 'all', unaddressed open group messages as 'open', keeps human @mentions silent, and returns empty for user_dm", async () => {
    const { db, alice, botShort, botLong, botSpecial, botAlpha, groupSessionRow, userDmSessionRow } =
      await setupChatSourceFixture();

    // 1. 仅 @ 人类成员（张三 / 李四）-> 任何 Bot 均不触达
    for (const [idx, content] of [
      "@李四 下午两点会议室见",
      "@张三 请同步最新进展"
    ].entries()) {
      const triggers = await buildChatTriggersForMessage({
        db,
        session: groupSessionRow,
        messageId: `msg_human_mention_${idx}`,
        threadRootId: `msg_human_mention_${idx}`,
        sender: { userId: alice.userId, displayName: alice.displayName },
        content,
        attachments: [],
        timestamp: "2026-12-05T10:15:00.000Z"
      });

      expect(triggers).toHaveLength(4);
      for (const item of triggers) {
        expect(item.trigger.addressed, content).toBeUndefined();
        expect("addressed" in item.trigger, content).toBe(false);
      }
    }

    // 2. @所有人 / @所有人请看 / @all -> 全部活跃 Bot 标记 addressed='all'
    for (const [idx, content] of [
      "@所有人 同步一下本周日程",
      "@所有人请同步一下本周日程",
      "@all 请核对发布清单",
      "@所有人 @李四 一起确认一下"
    ].entries()) {
      const triggers = await buildChatTriggersForMessage({
        db,
        session: groupSessionRow,
        messageId: `msg_all_${idx}`,
        threadRootId: `msg_all_${idx}`,
        sender: { userId: alice.userId, displayName: alice.displayName },
        content,
        attachments: [],
        timestamp: "2026-12-05T10:15:10.000Z"
      });

      expect(triggers).toHaveLength(4);
      for (const item of triggers) {
        expect(item.trigger.addressed, content).toBe("all");
      }
    }

    // 3. @所有人 同时点名某 Bot -> 被单独 @ 的 Bot 保持 'mention'，其余 Bot 为 'all'
    const allPlusSpecific = await buildChatTriggersForMessage({
      db,
      session: groupSessionRow,
      messageId: "msg_all_plus_bot",
      threadRootId: "msg_all_plus_bot",
      sender: { userId: alice.userId, displayName: alice.displayName },
      content: "@所有人 尤其是 @助手 请优先核对",
      attachments: [],
      timestamp: "2026-12-05T10:15:15.000Z"
    });
    expect(findBotTrigger(allPlusSpecific, botShort.id).addressed).toBe("mention");
    for (const otherId of [botLong.id, botSpecial.id, botAlpha.id]) {
      expect(findBotTrigger(allPlusSpecific, otherId).addressed).toBe("all");
    }

    // 4. 无 @ 任何指定成员且无回复关系的开放消息（含邮箱与 npm scope）-> 全部活跃 Bot 标记 addressed='open'
    for (const [idx, content] of [
      "谁能帮忙排查一下今天的登录报错？",
      "今天下午三点同步排期，暂不点名助手和助手二",
      "请把日志发到 ops@company.com 并查一下 @tracking-harness/protocol"
    ].entries()) {
      const triggers = await buildChatTriggersForMessage({
        db,
        session: groupSessionRow,
        messageId: `msg_open_${idx}`,
        threadRootId: `msg_open_${idx}`,
        sender: { userId: alice.userId, displayName: alice.displayName },
        content,
        attachments: [],
        timestamp: "2026-12-05T10:15:20.000Z"
      });

      expect(triggers).toHaveLength(4);
      for (const item of triggers) {
        expect(item.trigger.addressed, content).toBe("open");
      }
    }

    // 5. 回复人类消息且正文显式 @所有人 -> 全部活跃 Bot 仍标记 addressed='all'
    const replyHumanMentionAll = await buildChatTriggersForMessage({
      db,
      session: groupSessionRow,
      messageId: "msg_reply_human_all",
      threadRootId: "msg_human_root",
      replyToMessageId: "msg_human_root",
      sender: { userId: alice.userId, displayName: alice.displayName },
      content: "@所有人 大家看下这条通知",
      attachments: [],
      timestamp: "2026-12-05T10:15:30.000Z"
    });
    for (const item of replyHumanMentionAll) {
      expect(item.trigger.addressed).toBe("all");
    }

    const userDmTriggers = await buildChatTriggersForMessage({
      db,
      session: userDmSessionRow,
      messageId: "msg_user_dm_1",
      threadRootId: "msg_user_dm_1",
      sender: { userId: alice.userId, displayName: alice.displayName },
      content: "@助手 你好",
      attachments: [],
      timestamp: "2026-12-05T10:16:00.000Z"
    });
    expect(userDmTriggers).toEqual([]);
  }, 15_000);
});

describe("ChatSessionService.sendChatMessage -> chat-source trigger routing (#367)", () => {
  it("populates replyTargetBotId only when replying to a bot message and preserves prefix/silence rules", async () => {
    const {
      db,
      orgId,
      alice,
      bob,
      botShort,
      botLong,
      botSpecial,
      botAlpha,
      dmSessionRow,
      groupSessionRow,
      eventStore,
      chatSessions
    } = await setupChatSourceFixture();

    const captured: Array<{
      messageId: string;
      threadRootId: string;
      replyToMessageId?: string;
      replyTargetBotId?: string;
      triggers: Array<{ botId: string; trigger: Trigger }>;
    }> = [];

    chatSessions.setHooks({
      onChatMessageAppended: async (input) => {
        const triggers = await buildChatTriggersForMessage({
          db,
          session: input.session,
          messageId: input.messageId,
          threadRootId: input.threadRootId,
          replyToMessageId: input.replyToMessageId,
          replyTargetBotId: input.replyTargetBotId,
          sender: input.sender,
          content: input.content,
          attachments: input.attachments,
          timestamp: input.timestamp
        });
        captured.push({
          messageId: input.messageId,
          threadRootId: input.threadRootId,
          replyToMessageId: input.replyToMessageId,
          replyTargetBotId: input.replyTargetBotId,
          triggers
        });
      }
    });

    // 1. Bot 私聊 -> addressed='direct'
    await chatSessions.sendChatMessage(orgId, alice, {
      sessionId: dmSessionRow.id,
      content: "私聊请帮忙整理纪要"
    });
    const dmEntry = captured[captured.length - 1]!;
    expect(dmEntry.replyTargetBotId).toBeUndefined();
    expect(findBotTrigger(dmEntry.triggers, botShort.id).addressed).toBe("direct");

    // 2. 群聊中先产生一条 Bot「助手」发出的消息，随后不带 @ 回复该 Bot 消息（thread 与 quote 两种回复模式）
    const botMsgId = "msg_bot_short_reply_target";
    const botRootId = "msg_thread_root_bot";
    await eventStore.append(
      groupSessionRow.id,
      "run_bot_seed",
      {
        type: "message.completed",
        messageId: botMsgId,
        content: "这是助手的初步分析结果",
        sender: { kind: "bot", id: botShort.id, name: botShort.name },
        threadRootId: botRootId
      },
      { messageId: botMsgId, threadRootId: botRootId }
    );

    await chatSessions.sendChatMessage(orgId, alice, {
      sessionId: groupSessionRow.id,
      content: "收到，麻烦再补一下耗时细节",
      replyToMessageId: botMsgId
    });
    const botReplyThreadEntry = captured[captured.length - 1]!;
    expect(botReplyThreadEntry.replyToMessageId).toBe(botMsgId);
    expect(botReplyThreadEntry.replyTargetBotId).toBe(botShort.id);
    expect(botReplyThreadEntry.threadRootId).toBe(botRootId);
    expect(findBotTrigger(botReplyThreadEntry.triggers, botShort.id).addressed).toBe("mention");
    expect(findBotTrigger(botReplyThreadEntry.triggers, botLong.id).addressed).toBeUndefined();
    expect(findBotTrigger(botReplyThreadEntry.triggers, botSpecial.id).addressed).toBeUndefined();
    expect(findBotTrigger(botReplyThreadEntry.triggers, botAlpha.id).addressed).toBeUndefined();

    const quoteRes = await chatSessions.sendChatMessage(orgId, bob, {
      sessionId: groupSessionRow.id,
      content: "基于刚才的结论，帮我再核对一次",
      replyToMessageId: botMsgId,
      replyMode: "quote"
    });
    const botReplyQuoteEntry = captured[captured.length - 1]!;
    expect(botReplyQuoteEntry.replyToMessageId).toBe(botMsgId);
    expect(botReplyQuoteEntry.replyTargetBotId).toBe(botShort.id);
    expect(botReplyQuoteEntry.threadRootId).toBe(quoteRes.messageId);
    expect(findBotTrigger(botReplyQuoteEntry.triggers, botShort.id).addressed).toBe("mention");
    expect(findBotTrigger(botReplyQuoteEntry.triggers, botLong.id).addressed).toBeUndefined();

    // 3. 群聊无定向开放消息（无 @ 无回复）-> 全部活跃 Bot 标记 addressed='open'；
    //    回复人类成员消息且无 @ -> replyTargetBotId 为 undefined，任何 Bot 均不触达
    const humanSeed = await chatSessions.sendChatMessage(orgId, alice, {
      sessionId: groupSessionRow.id,
      content: "今天大家先同步一下各自进度，助手和助手二先不用插话"
    });
    const plainEntry = captured[captured.length - 1]!;
    expect(plainEntry.replyTargetBotId).toBeUndefined();
    for (const item of plainEntry.triggers) {
      expect(item.trigger.addressed).toBe("open");
    }

    await chatSessions.sendChatMessage(orgId, bob, {
      sessionId: groupSessionRow.id,
      content: "收到，我下午发出来",
      replyToMessageId: humanSeed.messageId
    });
    const humanReplyEntry = captured[captured.length - 1]!;
    expect(humanReplyEntry.replyToMessageId).toBe(humanSeed.messageId);
    expect(humanReplyEntry.replyTargetBotId).toBeUndefined();
    for (const item of humanReplyEntry.triggers) {
      expect(item.trigger.addressed).toBeUndefined();
    }

    // 3.5 群聊 @所有人 -> 全部活跃 Bot 标记 addressed='all'
    await chatSessions.sendChatMessage(orgId, alice, {
      sessionId: groupSessionRow.id,
      content: "@所有人 汇报一下当前进展"
    });
    const mentionAllEntry = captured[captured.length - 1]!;
    for (const item of mentionAllEntry.triggers) {
      expect(item.trigger.addressed).toBe("all");
    }

    // 4. 群聊显式 @助手二 与 @助手 -> 精准隔离点名
    await chatSessions.sendChatMessage(orgId, alice, {
      sessionId: groupSessionRow.id,
      content: "@助手二 帮忙汇总一下数据"
    });
    const mentionLongEntry = captured[captured.length - 1]!;
    expect(findBotTrigger(mentionLongEntry.triggers, botLong.id).addressed).toBe("mention");
    expect(findBotTrigger(mentionLongEntry.triggers, botShort.id).addressed).toBeUndefined();

    await chatSessions.sendChatMessage(orgId, bob, {
      sessionId: groupSessionRow.id,
      content: "@助手 帮忙核对一下清单"
    });
    const mentionShortEntry = captured[captured.length - 1]!;
    expect(findBotTrigger(mentionShortEntry.triggers, botShort.id).addressed).toBe("mention");
    expect(findBotTrigger(mentionShortEntry.triggers, botLong.id).addressed).toBeUndefined();
  }, 15_000);

  it("ignores disabled bots in bot_dm/group trigger generation and rejects outbound delivery (#373)", async () => {
    const { db, orgId, alice, botShort, botLong, dmSessionRow, groupSessionRow, botDirectory, eventStore } =
      await setupChatSourceFixture();

    // 停用 botShort
    await botDirectory.setBotStatusAsAdmin(
      orgId,
      { userId: alice.userId, email: alice.email },
      botShort.id,
      "disabled"
    );

    const dmTriggers = await buildChatTriggersForMessage({
      db,
      session: dmSessionRow,
      messageId: "msg_disabled_dm",
      threadRootId: "msg_disabled_dm",
      sender: { userId: alice.userId, displayName: alice.displayName },
      content: "你好",
      attachments: [],
      timestamp: "2026-12-06T09:00:00.000Z"
    });
    expect(dmTriggers).toEqual([]);

    const groupTriggers = await buildChatTriggersForMessage({
      db,
      session: groupSessionRow,
      messageId: "msg_disabled_group",
      threadRootId: "msg_disabled_group",
      replyTargetBotId: botShort.id,
      sender: { userId: alice.userId, displayName: alice.displayName },
      content: "@助手 @助手二 请看一下",
      attachments: [],
      timestamp: "2026-12-06T09:00:01.000Z"
    });
    expect(groupTriggers.some((t) => t.botId === botShort.id)).toBe(false);
    expect(findBotTrigger(groupTriggers, botLong.id).addressed).toBe("mention");

    const deliverer = createChatChannelDeliverer({
      db,
      eventStore,
      botDirectory,
      getTicketAttentionMeta: async () => ({})
    });
    const out = await deliverer({
      botId: botShort.id,
      outboxId: "out_disabled_1",
      channel: {
        source: "chat",
        thread: `chat:${groupSessionRow.id}:msg_disabled_group`,
        address: { sessionId: groupSessionRow.id, threadRootId: "msg_disabled_group" }
      },
      kind: "reply",
      text: "不应发出"
    });
    expect(out).toEqual({ ok: false, permanent: true, reason: "Bot disabled by admin" });
  }, 15_000);

  it("excludes disabled human members from group mention candidate parsing (#381)", async () => {
    const { db, orgId, alice, botShort, chatSessions } = await setupChatSourceFixture();

    const overlapUserId = "usr_overlap_disabled";
    await db.query(
      `INSERT INTO cc_users (id, email, display_name, password_hash, status)
       VALUES ($1, $2, $3, 'hash_not_used', 'active')`,
      [overlapUserId, "overlap@chat-source.test", "助手二号"]
    );
    await db.query(
      `INSERT INTO cc_org_memberships (id, org_id, user_id, role, status)
       VALUES ($1, $2, $3, 'member', 'active')`,
      [`mem_${overlapUserId}`, orgId, overlapUserId]
    );

    const overlapGroup = await chatSessions.createGroupSession(orgId, alice, {
      title: "成员禁用点名隔离群",
      participantUserIds: [overlapUserId],
      participantBotIds: [botShort.id]
    });
    const groupRowRes = await db.query<ChatSessionRow>(
      "SELECT * FROM cc_cloud_sessions WHERE id = $1 LIMIT 1",
      [overlapGroup.id]
    );
    const overlapGroupRow = groupRowRes.rows[0]!;

    // 成员「助手二号」处于活跃状态时，@助手二号 优先命中长名人类成员而非前缀 Bot「助手」
    const activeTriggers = await buildChatTriggersForMessage({
      db,
      session: overlapGroupRow,
      messageId: "msg_overlap_1",
      threadRootId: "msg_overlap_1",
      sender: { userId: alice.userId, displayName: alice.displayName },
      content: "@助手二号 请帮忙看一下",
      attachments: [],
      timestamp: "2026-12-06T10:00:00.000Z"
    });
    expect(findBotTrigger(activeTriggers, botShort.id).addressed).toBeUndefined();

    // 成员被禁用后不再纳入群成员点名候选集（既不会干扰活跃 Bot 解析，也不会被当作可 @ 成员）
    await db.query("UPDATE cc_users SET status = 'disabled' WHERE id = $1", [overlapUserId]);
    await db.query("UPDATE cc_org_memberships SET status = 'disabled' WHERE user_id = $1", [overlapUserId]);

    const afterDisableTriggers = await buildChatTriggersForMessage({
      db,
      session: overlapGroupRow,
      messageId: "msg_overlap_2",
      threadRootId: "msg_overlap_2",
      sender: { userId: alice.userId, displayName: alice.displayName },
      content: "@助手二号 请帮忙看一下",
      attachments: [],
      timestamp: "2026-12-06T10:00:01.000Z"
    });
    expect(findBotTrigger(afterDisableTriggers, botShort.id).addressed).toBe("mention");
  }, 15_000);
});
