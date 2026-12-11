import { describe, expect, it } from "vitest";
import type {
  BotDetail,
  SessionDetail,
  SessionExportJsonPayload,
  SessionExportResult,
  SessionSummary
} from "@tracking-harness/protocol";
import {
  registerCloudBotCleanup,
  rpcCall,
  setupSuperagentCluster
} from "./helpers/cloud-bots-helpers.js";

/**
 * 云端会话导出回归测试：
 * - #504：导出未打开的未读会话时不得清除该会话的未读标记，且保留导出载荷中的真实 isUnread；真正打开（session.get）时才清除未读；
 * - #505：云端导出包含用户可见的全部历史事件（超过 300 条不截断），尊重单方清空历史水位，并覆盖多批分页及隐藏事件过滤。
 * @author ding.shichen
 */

registerCloudBotCleanup();

describe("Cloud chat session export regressions (#504 #505)", () => {
  it("preserves unread status when exporting an unread cloud session and clears unread only on session.get (#504)", async () => {
    const { baseUrl, cp, alice } = await setupSuperagentCluster();
    const orch = cp.superagentOrchestrator!;

    const created = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "导出未读验证助手", instructions: "验证导出会话不清除未读状态" }
    );
    const sessionId = created.session.id;

    // 写入一条由 Bot 发出的消息，使该会话对 Alice 变为未读
    await orch.eventStore.append(
      sessionId,
      "run_unread_504",
      {
        type: "message.completed",
        messageId: "msg_bot_unread_504",
        content: "这是未读通知正文 UnreadPayload504",
        sender: { kind: "bot", id: created.bot.id, name: created.bot.name }
      },
      {
        previewText: "这是未读通知正文 UnreadPayload504",
        markUnreadForUsers: true,
        messageId: "msg_bot_unread_504"
      }
    );

    const beforeList = await rpcCall<SessionSummary[]>(baseUrl, alice.accessToken, "session.list");
    const beforeItem = beforeList.find((s) => s.id === sessionId);
    expect(beforeItem?.isUnread).toBe(true);

    // 通过侧栏同类 RPC 导出为 Markdown 和 JSON（不调用 session.get）
    const mdExport = await rpcCall<SessionExportResult>(
      baseUrl,
      alice.accessToken,
      "session.export",
      { sessionId, format: "markdown" },
      sessionId
    );
    expect(mdExport.format).toBe("markdown");
    expect(mdExport.content).toContain("UnreadPayload504");

    const afterMdList = await rpcCall<SessionSummary[]>(baseUrl, alice.accessToken, "session.list");
    expect(afterMdList.find((s) => s.id === sessionId)?.isUnread).toBe(true);

    const jsonExport = await rpcCall<SessionExportResult>(
      baseUrl,
      alice.accessToken,
      "session.export",
      { sessionId, format: "json" },
      sessionId
    );
    expect(jsonExport.format).toBe("json");
    const parsedJson = JSON.parse(jsonExport.content) as SessionExportJsonPayload;
    expect(parsedJson.session.isUnread).toBe(true);
    expect(parsedJson.events.length).toBeGreaterThan(0);

    const afterJsonList = await rpcCall<SessionSummary[]>(baseUrl, alice.accessToken, "session.list");
    expect(afterJsonList.find((s) => s.id === sessionId)?.isUnread).toBe(true);

    // 真正打开会话（session.get）时照常清除未读
    const detail = await rpcCall<SessionDetail>(
      baseUrl,
      alice.accessToken,
      "session.get",
      { sessionId },
      sessionId
    );
    expect(detail.session.isUnread).toBe(false);

    const afterOpenList = await rpcCall<SessionSummary[]>(baseUrl, alice.accessToken, "session.list");
    expect(afterOpenList.find((s) => s.id === sessionId)?.isUnread).toBe(false);
  }, 30_000);

  it("exports all visible events beyond 300 entries while respecting clear-history watermark and pagination with hidden events (#505)", async () => {
    const { baseUrl, cp, db, alice, bob } = await setupSuperagentCluster();
    const orch = cp.superagentOrchestrator!;

    const created = await rpcCall<{ bot: BotDetail; session: SessionSummary }>(
      baseUrl,
      alice.accessToken,
      "bot.create",
      { name: "长历史导出助手", instructions: "验证超 300 条事件的完整导出" }
    );
    const sessionId = created.session.id;

    // 批量写入 340 条事件（超过 session.get 默认的 300 条上限），并在中间夹杂仅对 bob 可见的私密事件
    const totalEvents = 340;
    const baseTimeMs = Date.parse("2026-12-01T00:00:00.000Z");
    const hiddenSeqs = new Set<number>();
    await db.transaction(async (tx) => {
      for (let seq = 1; seq <= totalEvents; seq += 1) {
        const ts = new Date(baseTimeMs + seq * 1000).toISOString();
        const isHidden = seq >= 120 && seq <= 135;
        if (isHidden) {
          hiddenSeqs.add(seq);
        }
        const eventObj = isHidden
          ? {
              type: "bot.notice",
              noticeId: `notice_hidden_${seq}`,
              recipientUserId: bob.user.id,
              botId: created.bot.id,
              botName: created.bot.name,
              content: `HiddenForAlice_${seq}`,
              reason: "system"
            }
          : seq % 2 === 1
            ? {
                type: "message.user",
                messageId: `msg_u_${seq}`,
                content: `HistoryMarker_Seq_${seq}`,
                attachments: [],
                sender: { kind: "user", id: alice.user.id, name: alice.user.displayName }
              }
            : {
                type: "message.completed",
                messageId: `msg_a_${seq}`,
                content: `HistoryMarker_Seq_${seq}`,
                sender: { kind: "bot", id: created.bot.id, name: created.bot.name }
              };
        const msgId = isHidden ? null : seq % 2 === 1 ? `msg_u_${seq}` : `msg_a_${seq}`;
        await tx.query(
          `INSERT INTO cc_chat_events (
             session_id, seq, run_id, message_id, thread_root_id, event_type, search_text, timestamp, event_json
           ) VALUES ($1, $2, $3, $4, NULL, $5, $6, $7::timestamptz, $8::jsonb)`,
          [
            sessionId,
            seq,
            `run_bulk_${seq}`,
            msgId,
            eventObj.type,
            isHidden ? null : `HistoryMarker_Seq_${seq}`,
            ts,
            JSON.stringify(eventObj)
          ]
        );
      }
      await tx.query(
        `UPDATE cc_cloud_sessions
         SET last_seq = $2, updated_at = NOW()
         WHERE id = $1`,
        [sessionId, totalEvents]
      );
    });

    const expectedVisibleCount = totalEvents - hiddenSeqs.size;

    // 直接验证小批次分页在遇到整页都是不可见事件时仍能正确推进游标并拉全
    const smallBatchEvents = await orch.eventStore.readAllVisible(sessionId, alice.user.id, 0, 10);
    expect(smallBatchEvents).toHaveLength(expectedVisibleCount);
    expect(smallBatchEvents[0]?.seq).toBe(1);
    expect(smallBatchEvents[smallBatchEvents.length - 1]?.seq).toBe(totalEvents);

    // 验证 session.export (JSON) 包含从 seq=1 到 seq=340 的全部可见事件，不被截断在最近 300 条
    const jsonExport = await rpcCall<SessionExportResult>(
      baseUrl,
      alice.accessToken,
      "session.export",
      { sessionId, format: "json" },
      sessionId
    );
    const parsedJson = JSON.parse(jsonExport.content) as SessionExportJsonPayload;
    expect(parsedJson.events).toHaveLength(expectedVisibleCount);
    expect(parsedJson.events[0]?.seq).toBe(1);
    expect(parsedJson.events[parsedJson.events.length - 1]?.seq).toBe(totalEvents);
    expect(parsedJson.messages).toHaveLength(expectedVisibleCount);
    expect(parsedJson.messages[0]?.content).toBe("HistoryMarker_Seq_1");
    expect(parsedJson.messages[parsedJson.messages.length - 1]?.content).toBe(
      `HistoryMarker_Seq_${totalEvents}`
    );
    expect(jsonExport.content).not.toContain("HiddenForAlice_");

    // 验证 session.export (Markdown) 同样包含最早与最新的消息，不含不可见事件
    const mdExport = await rpcCall<SessionExportResult>(
      baseUrl,
      alice.accessToken,
      "session.export",
      { sessionId, format: "markdown" },
      sessionId
    );
    expect(mdExport.content).toContain("HistoryMarker_Seq_1");
    expect(mdExport.content).toContain("HistoryMarker_Seq_25");
    expect(mdExport.content).toContain(`HistoryMarker_Seq_${totalEvents}`);
    expect(mdExport.content).not.toContain("HiddenForAlice_");

    // 验证单方清空历史水位（cleared_before_seq）在导出时仍严格生效
    await db.query(
      `UPDATE cc_session_participants
       SET cleared_before_seq = 310
       WHERE session_id = $1 AND participant_type = 'user' AND participant_id = $2`,
      [sessionId, alice.user.id]
    );

    const clearedJsonExport = await rpcCall<SessionExportResult>(
      baseUrl,
      alice.accessToken,
      "session.export",
      { sessionId, format: "json" },
      sessionId
    );
    const clearedParsed = JSON.parse(clearedJsonExport.content) as SessionExportJsonPayload;
    expect(clearedParsed.events).toHaveLength(30);
    expect(clearedParsed.events[0]?.seq).toBe(311);
    expect(clearedParsed.events[clearedParsed.events.length - 1]?.seq).toBe(totalEvents);
    expect(clearedJsonExport.content).not.toContain("HistoryMarker_Seq_1");
    expect(clearedJsonExport.content).not.toContain("HistoryMarker_Seq_310");
    expect(clearedJsonExport.content).toContain("HistoryMarker_Seq_311");
  }, 30_000);
});
