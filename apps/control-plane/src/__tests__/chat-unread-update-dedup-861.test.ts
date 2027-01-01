import { describe, expect, it } from "vitest";
import { createPgliteDatabase, runControlPlaneMigrations } from "../index.js";
import { ChatEventStore } from "../chat/chat-event-store.js";

/**
 * 群聊消息持久化避免重写已未读且可见成员行回归测试 (#861)。
 * @author ding.shichen
 */
describe("ChatEventStore unread/visibility conditional participant update (#861)", () => {
  it("skips rewriting already unread & visible members while preserving read/hidden/targeted-attention/sender semantics", async () => {
    const db = await createPgliteDatabase();
    await runControlPlaneMigrations(db);

    try {
      const orgId = "org_861";
      const sessionId = "sess_group_861";
      const senderId = "usr_sender_861";
      const memberCount = 50;

      await db.query(
        `INSERT INTO cc_organizations (id, name, slug) VALUES ($1, 'Org 861', 'org-861')`,
        [orgId]
      );
      await db.query(
        `INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status)
         VALUES ($1, 'sender861@example.com', '发件人', 'hash', 'user', 'active')`,
        [senderId]
      );
      for (let i = 0; i < memberCount; i += 1) {
        await db.query(
          `INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status)
           VALUES ($1, $2, $3, 'hash', 'user', 'active')`,
          [`usr_m_${i}`, `m861_${i}@example.com`, `成员${i}`]
        );
      }
      await db.query(
        `INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, title, kind, last_seq)
         VALUES ($1, $2, $3, '大群测试', 'group', 0)`,
        [sessionId, orgId, senderId]
      );

      // 发件人初始已读且可见；其余 50 名成员初始已处于未读且可见
      await db.query(
        `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, is_unread, is_hidden)
         VALUES ($1, 'user', $2, FALSE, FALSE)`,
        [sessionId, senderId]
      );
      for (let i = 0; i < memberCount; i += 1) {
        await db.query(
          `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, is_unread, is_hidden)
           VALUES ($1, 'user', $2, TRUE, FALSE)`,
          [sessionId, `usr_m_${i}`]
        );
      }

      // 安装 AFTER UPDATE 触发器精确统计真实行写入次数
      await db.query(`CREATE TABLE test_participant_update_log (participant_id TEXT NOT NULL)`);
      await db.query(`
        CREATE OR REPLACE FUNCTION log_participant_update() RETURNS TRIGGER AS $$
        BEGIN
          INSERT INTO test_participant_update_log (participant_id) VALUES (NEW.participant_id);
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `);
      await db.query(`
        CREATE TRIGGER trg_log_participant_update
        AFTER UPDATE ON cc_session_participants
        FOR EACH ROW EXECUTE FUNCTION log_participant_update();
      `);

      const getUpdatedIds = async (): Promise<string[]> => {
        const res = await db.query<{ participant_id: string }>(
          "SELECT participant_id FROM test_participant_update_log ORDER BY participant_id ASC"
        );
        return res.rows.map((r) => r.participant_id);
      };
      const resetLog = async () => {
        await db.query("TRUNCATE test_participant_update_log");
      };

      const store = new ChatEventStore(db);

      // 1. 发件人连续发 3 条普通群消息：50 名已未读且可见成员均不应触发任何行 UPDATE
      for (let i = 1; i <= 3; i += 1) {
        await store.append(
          sessionId,
          `run_${i}`,
          {
            type: "message.user",
            messageId: `msg_${i}`,
            content: `连续消息 ${i}`,
            attachments: []
          },
          { senderUserId: senderId, previewText: `连续消息 ${i}` }
        );
      }
      expect(await getUpdatedIds()).toEqual([]);

      // 2. 分别制造：已读可见(m_0, m_1)、未读隐藏(m_2)、已读隐藏(m_3)，再发 1 条普通消息
      await db.query(
        `UPDATE cc_session_participants SET is_unread = FALSE WHERE session_id = $1 AND participant_id IN ('usr_m_0', 'usr_m_1')`,
        [sessionId]
      );
      await db.query(
        `UPDATE cc_session_participants SET is_hidden = TRUE WHERE session_id = $1 AND participant_id = 'usr_m_2'`,
        [sessionId]
      );
      await db.query(
        `UPDATE cc_session_participants SET is_unread = FALSE, is_hidden = TRUE WHERE session_id = $1 AND participant_id = 'usr_m_3'`,
        [sessionId]
      );
      await resetLog();

      await store.append(
        sessionId,
        "run_4",
        {
          type: "message.user",
          messageId: "msg_4",
          content: "触发增量更新的消息",
          attachments: []
        },
        { senderUserId: senderId, previewText: "触发增量更新的消息" }
      );

      // 仅实际状态发生变化的 4 人被更新，其余 46 人和发件人零写入
      expect(await getUpdatedIds()).toEqual(["usr_m_0", "usr_m_1", "usr_m_2", "usr_m_3"]);

      const stateRes = await db.query<{
        participant_id: string;
        is_unread: boolean;
        is_hidden: boolean;
      }>(
        `SELECT participant_id, is_unread, is_hidden
         FROM cc_session_participants
         WHERE session_id = $1 AND participant_id IN ($2, 'usr_m_0', 'usr_m_1', 'usr_m_2', 'usr_m_3')
         ORDER BY participant_id ASC`,
        [sessionId, senderId]
      );
      const stateById = new Map(stateRes.rows.map((r) => [r.participant_id, r]));
      expect(stateById.get(senderId)).toMatchObject({ is_unread: false, is_hidden: false });
      for (const id of ["usr_m_0", "usr_m_1", "usr_m_2", "usr_m_3"]) {
        expect(stateById.get(id)).toMatchObject({ is_unread: true, is_hidden: false });
      }

      // 3. 定向 Bot 提醒：目标已未读时零更新；目标已读时仅更新该目标一人
      await resetLog();
      await store.append(sessionId, "run_att_1", {
        type: "bot.attention.requested",
        attention: {
          id: "att_1",
          ticketId: "tkt_1",
          ticketTitle: "任务 1",
          botId: "bot_1",
          botName: "助手",
          sessionId,
          question: "确认继续？",
          recipientUserId: "usr_m_0",
          createdAt: new Date().toISOString()
        }
      });
      expect(await getUpdatedIds()).toEqual([]);

      await db.query(
        `UPDATE cc_session_participants SET is_unread = FALSE WHERE session_id = $1 AND participant_id IN ('usr_m_0', 'usr_m_1')`,
        [sessionId]
      );
      await resetLog();
      await store.append(sessionId, "run_att_2", {
        type: "bot.attention.requested",
        attention: {
          id: "att_2",
          ticketId: "tkt_1",
          ticketTitle: "任务 1",
          botId: "bot_1",
          botName: "助手",
          sessionId,
          question: "再次确认？",
          recipientUserId: "usr_m_0",
          createdAt: new Date().toISOString()
        }
      });
      expect(await getUpdatedIds()).toEqual(["usr_m_0"]);

      // 4. Bot 群回复 message.completed：仅更新当前已读成员（sender + usr_m_1）
      await resetLog();
      await store.append(sessionId, "run_bot_reply", {
        type: "message.completed",
        messageId: "msg_bot_1",
        content: "Bot 群回复"
      });
      expect(await getUpdatedIds()).toEqual(["usr_m_1", senderId]);

      // 再次收到 Bot 回复（全员均已未读）：零更新
      await resetLog();
      await store.append(sessionId, "run_bot_reply_2", {
        type: "message.completed",
        messageId: "msg_bot_2",
        content: "Bot 第二条群回复"
      });
      expect(await getUpdatedIds()).toEqual([]);
    } finally {
      await db.close();
    }
  }, 30_000);
});
