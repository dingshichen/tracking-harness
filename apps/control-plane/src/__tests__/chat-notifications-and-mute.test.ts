import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  BotDetail,
  ChatNotificationEvent,
  SessionSummary
} from "@tracking-harness/protocol";
import {
  registerCloudBotCleanup,
  rpcCall,
  setupSuperagentCluster,
  waitForCondition
} from "./helpers/cloud-bots-helpers.js";

registerCloudBotCleanup();

/**
 * 读取控制面实时聊天通知 SSE 流并按需缓冲解析为事件列表。
 * @author ding.shichen
 */
async function openNotificationStream(baseUrl: string, token: string): Promise<{
  events: ChatNotificationEvent[];
  close: () => Promise<void>;
}> {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/api/me/chat-notifications/stream`, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
      Authorization: `Bearer ${token}`
    },
    signal: controller.signal
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: ChatNotificationEvent[] = [];

  const pump = (async () => {
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
          const dataLines = frame
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim());
          if (dataLines.length === 0) continue;
          const parsed = JSON.parse(dataLines.join("\n")) as ChatNotificationEvent;
          events.push(parsed);
        }
      }
    } catch {
      // 忽略关闭中断
    }
  })();

  return {
    events,
    close: async () => {
      controller.abort();
      await reader.cancel().catch(() => {});
      await pump.catch(() => {});
    }
  };
}

describe("Cloud chat realtime notifications & per-conversation mute (#402)", () => {
  it("enforces static DDL for 0022_chat_session_mute.sql and rejects unauthenticated notification stream access", async () => {
    const migrationsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../migrations"
    );
    const sql22 = await fs.readFile(path.join(migrationsDir, "0022_chat_session_mute.sql"), "utf8");
    expect(sql22).toContain("ding.shichen");
    expect(sql22).toContain("is_muted");
    expect(sql22).not.toMatch(/\bPREPARE\b/i);
    expect(sql22).not.toMatch(/\bEXECUTE\b/i);
    expect(sql22).not.toMatch(/\bDO\s+\$\$/i);

    const { baseUrl } = await setupSuperagentCluster();
    const unauthRes = await fetch(`${baseUrl}/api/me/chat-notifications/stream`);
    expect(unauthRes.status).toBe(401);
  }, 30_000);

  it("persists per-participant isMuted independently across bot_dm, user_dm, and group while preserving unread state", async () => {
    const { baseUrl, alice, bob } = await setupSuperagentCluster();

    const createdBot = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "提醒测试助手", instructions: "用于验证免打扰持久化" }
    );
    expect(createdBot.session.isMuted).toBe(false);

    const userDm = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "user_dm",
      peerUserId: bob.user.id
    });
    expect(userDm.isMuted).toBe(false);

    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "产品研发群",
      participantUserIds: [bob.user.id],
      participantBotIds: [createdBot.bot.id]
    });
    expect(group.isMuted).toBe(false);

    const mutedBotDm = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.update", {
      sessionId: createdBot.session.id,
      isMuted: true
    });
    const mutedUserDm = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.update", {
      sessionId: userDm.id,
      isMuted: true
    });
    const mutedGroup = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.update", {
      sessionId: group.id,
      isMuted: true
    });
    expect(mutedBotDm.isMuted).toBe(true);
    expect(mutedUserDm.isMuted).toBe(true);
    expect(mutedGroup.isMuted).toBe(true);

    // Bob 未开启免打扰：个人级状态互不覆盖
    const bobList = await rpcCall<SessionSummary[]>(baseUrl, bob.accessToken, "session.list");
    expect(bobList.find((s) => s.id === group.id)?.isMuted).toBe(false);

    // 免打扰群聊收到新消息后，未读标记仍按现有规则变更为 true
    await rpcCall(baseUrl, bob.accessToken, "session.send", {
      sessionId: group.id,
      content: "测试免打扰群未读"
    });
    const aliceListAfter = await rpcCall<SessionSummary[]>(baseUrl, alice.accessToken, "session.list");
    const aliceGroupAfter = aliceListAfter.find((s) => s.id === group.id);
    expect(aliceGroupAfter?.isMuted).toBe(true);
    expect(aliceGroupAfter?.isUnread).toBe(true);

    const unmutedGroup = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.update", {
      sessionId: group.id,
      isMuted: false
    });
    expect(unmutedGroup.isMuted).toBe(false);
  }, 30_000);

  it("streams group messages, @mentions, user_dm messages, and bot results/attention without exposing message body", async () => {
    const { baseUrl, adminAuth, alice, bob, cp } = await setupSuperagentCluster();

    const thirdRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "charlie-402@test.local",
        displayName: "王五",
        password: "UserPass123!",
        orgRole: "member"
      })
    });
    expect(thirdRes.status).toBe(201);
    const charlieUser = (await thirdRes.json()) as { userId: string };
    const charlieLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "charlie-402@test.local", password: "UserPass123!" })
    });
    expect(charlieLoginRes.status).toBe(200);
    const charlie = (await charlieLoginRes.json()) as { accessToken: string; user: { id: string; displayName: string } };

    const botCreated = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "巡检助手402", instructions: "只返回结论" }
    );
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "通知联调群",
      participantUserIds: [bob.user.id, charlieUser.userId],
      participantBotIds: [botCreated.bot.id]
    });
    const userDm = await rpcCall<SessionSummary>(baseUrl, bob.accessToken, "session.create", {
      kind: "user_dm",
      peerUserId: alice.user.id
    });

    const aliceStream = await openNotificationStream(baseUrl, alice.accessToken);
    const bobStream = await openNotificationStream(baseUrl, bob.accessToken);

    try {
      // 1. 群聊普通消息：Bob 发言，Alice 收到 group_message，Bob 自身无通知；事件不得包含正文
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: group.id,
        content: "SECRET_BODY_PLAIN_CHAT 大家晚上好"
      });
      await waitForCondition(
        async () => aliceStream.events,
        (evts) => evts.some((e) => e.sessionId === group.id && e.kind === "group_message")
      );
      const plainEvt = aliceStream.events.find(
        (e) => e.sessionId === group.id && e.kind === "group_message"
      );
      expect(plainEvt).toMatchObject({
        sessionId: group.id,
        sessionKind: "group",
        sessionTitle: "通知联调群",
        senderKind: "user",
        senderId: bob.user.id,
        senderName: bob.user.displayName,
        mentioned: false,
        isMuted: false
      });
      expect(JSON.stringify(plainEvt)).not.toContain("SECRET_BODY_PLAIN_CHAT");
      expect(bobStream.events.some((e) => e.senderId === bob.user.id)).toBe(false);

      // 2. 群聊 @指定成员：Bob @张三，Alice 收到 group_mention
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: group.id,
        content: `@${alice.user.displayName} 请看一下 SECRET_MENTION_BODY`
      });
      await waitForCondition(
        async () => aliceStream.events,
        (evts) => evts.some((e) => e.sessionId === group.id && e.kind === "group_mention")
      );
      const mentionEvt = aliceStream.events.find(
        (e) => e.sessionId === group.id && e.kind === "group_mention"
      );
      expect(mentionEvt?.mentioned).toBe(true);
      expect(JSON.stringify(mentionEvt)).not.toContain("SECRET_MENTION_BODY");

      // 3. 群聊 @所有人 与 @all / 无空格中文边界：Alice 与 Bob 均收到 group_mention
      await rpcCall(baseUrl, charlie.accessToken, "session.send", {
        sessionId: group.id,
        content: "@所有人 周会开始了"
      });
      await waitForCondition(
        async () => bobStream.events,
        (evts) => evts.some((e) => e.sessionId === group.id && e.kind === "group_mention")
      );
      expect(
        aliceStream.events.filter((e) => e.sessionId === group.id && e.kind === "group_mention")
          .length
      ).toBeGreaterThanOrEqual(2);

      const bobMentionCountBeforeAllAlias = bobStream.events.filter(
        (e) => e.sessionId === group.id && e.kind === "group_mention"
      ).length;
      await rpcCall(baseUrl, charlie.accessToken, "session.send", {
        sessionId: group.id,
        content: "@all 请确认今日发布项"
      });
      await waitForCondition(
        async () => bobStream.events,
        (evts) =>
          evts.filter((e) => e.sessionId === group.id && e.kind === "group_mention").length >
          bobMentionCountBeforeAllAlias
      );

      // 4. 成员一对一消息：Bob 给 Alice 发消息，Alice 收到 user_dm_message
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: userDm.id,
        content: "SECRET_DM_BODY 下午评审改到三点"
      });
      await waitForCondition(
        async () => aliceStream.events,
        (evts) => evts.some((e) => e.sessionId === userDm.id && e.kind === "user_dm_message")
      );
      const dmEvt = aliceStream.events.find(
        (e) => e.sessionId === userDm.id && e.kind === "user_dm_message"
      );
      expect(dmEvt?.senderName).toBe(bob.user.displayName);
      expect(JSON.stringify(dmEvt)).not.toContain("SECRET_DM_BODY");

      // 5. Bot 把跟进结果送回原对话（带 ticketId 的 message.completed 与指定 recipientUserId 的 bot.attention.requested）
      await cp.superagentOrchestrator.eventStore.append(
        botCreated.session.id,
        "run_test_result",
        {
          type: "message.completed",
          messageId: "msg_bot_result_1",
          content: "SECRET_RESULT_TEXT 任务已经整理完成。",
          sender: { kind: "bot", id: botCreated.bot.id, name: botCreated.bot.name },
          ticketId: "tkt_test_1"
        }
      );
      await waitForCondition(
        async () => aliceStream.events,
        (evts) => evts.some((e) => e.sessionId === botCreated.session.id && e.kind === "bot_result")
      );
      const resultEvt = aliceStream.events.find(
        (e) => e.sessionId === botCreated.session.id && e.kind === "bot_result"
      );
      expect(resultEvt?.senderName).toBe(botCreated.bot.name);
      expect(JSON.stringify(resultEvt)).not.toContain("SECRET_RESULT_TEXT");

      // 仅对 recipientUserId (Alice) 推送 attention 跟进，Bob 不得收到
      await cp.superagentOrchestrator.eventStore.append(
        group.id,
        "run_test_att",
        {
          type: "bot.attention.requested",
          attention: {
            id: "att_402_1",
            ticketId: "tkt_402_att",
            ticketTitle: "发布审批",
            botId: botCreated.bot.id,
            botName: botCreated.bot.name,
            sessionId: group.id,
            recipientUserId: alice.user.id,
            question: "是否执行发布？",
            createdAt: new Date().toISOString()
          }
        }
      );
      await waitForCondition(
        async () => aliceStream.events,
        (evts) => evts.some((e) => e.sessionId === group.id && e.kind === "bot_result")
      );
      expect(bobStream.events.some((e) => e.sessionId === group.id && e.kind === "bot_result")).toBe(
        false
      );

      // 6. 开启单场免打扰后，流推送带 isMuted: true
      await rpcCall(baseUrl, alice.accessToken, "session.update", {
        sessionId: userDm.id,
        isMuted: true
      });
      await rpcCall(baseUrl, bob.accessToken, "session.send", {
        sessionId: userDm.id,
        content: "免打扰期间的测试消息"
      });
      await waitForCondition(
        async () => aliceStream.events,
        (evts) =>
          evts.filter((e) => e.sessionId === userDm.id && e.kind === "user_dm_message").length >= 2
      );
      const mutedEvts = aliceStream.events.filter(
        (e) => e.sessionId === userDm.id && e.kind === "user_dm_message"
      );
      expect(mutedEvts[mutedEvts.length - 1]?.isMuted).toBe(true);
    } finally {
      await aliceStream.close();
      await bobStream.close();
    }
  }, 30_000);
});
