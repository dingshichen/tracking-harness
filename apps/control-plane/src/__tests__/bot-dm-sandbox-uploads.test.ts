import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AttachmentRef, BotDetail, SessionDetail, SessionSummary } from "@tracking-harness/protocol";
import { createControlPlaneServer, createPgliteDatabase } from "../index.js";
import {
  registerCloudBotCleanup,
  rpcCall,
  setupSuperagentCluster
} from "./helpers/cloud-bots-helpers.js";

registerCloudBotCleanup();

const TEST_JWT_SECRET = "test-jwt-secret-superagent-32-chars!!";
const TEST_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/**
 * Issue #503 回归测试：
 * 验证 Bot 私聊沙箱上传附件的校验凭据持久化至 `cc_bot_dm_sandbox_uploads`，
 * 在蓝绿换槽、进程重启与超过原 2000 条内存上限的高频上传场景下不会丢失，
 * 且严格保持跨会话、跨上传者与篡改引用的安全拦截。
 * @author ding.shichen
 */
describe("Bot DM sandbox upload persistence across restart, blue-green slot switch, and high-volume uploads (#503)", () => {
  it("applies 0031_bot_dm_sandbox_uploads.sql statically and idempotently on existing schema", async () => {
    const migrationsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../migrations"
    );
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toContain("0031_bot_dm_sandbox_uploads.sql");

    const sql31 = await fs.readFile(
      path.join(migrationsDir, "0031_bot_dm_sandbox_uploads.sql"),
      "utf8"
    );
    expect(sql31).toContain("ding.shichen");
    expect(sql31).toContain("cc_bot_dm_sandbox_uploads");
    expect(sql31).not.toMatch(/\bPREPARE\b/i);
    expect(sql31).not.toMatch(/\bEXECUTE\b/i);
    expect(sql31).not.toMatch(/\bDO\s+\$\$/i);

    const db = await createPgliteDatabase();
    try {
      const before0031 = files.filter((f) => f < "0031_bot_dm_sandbox_uploads.sql");
      for (const file of before0031) {
        const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
        await db.exec!(sql);
      }
      // 重复执行 0031 两次验证幂等性
      await db.exec!(sql31);
      await db.exec!(sql31);

      const tbl = await db.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'cc_bot_dm_sandbox_uploads'`
      );
      expect(tbl.rows).toHaveLength(1);
    } finally {
      await db.close();
    }
  }, 30_000);

  it("applies 0043_increase_attachment_upload_limit.sql statically and expands byte_size CHECK to 100 MB", async () => {
    const migrationsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../migrations"
    );
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toContain("0043_increase_attachment_upload_limit.sql");

    const sql43 = await fs.readFile(
      path.join(migrationsDir, "0043_increase_attachment_upload_limit.sql"),
      "utf8"
    );
    expect(sql43).toContain("ding.shichen");
    expect(sql43).toContain("104857600");
    expect(sql43).not.toMatch(/\bPREPARE\b/i);
    expect(sql43).not.toMatch(/\bEXECUTE\b/i);
    expect(sql43).not.toMatch(/\bDO\s+\$\$/i);

    const db = await createPgliteDatabase();
    try {
      const before0043 = files.filter((f) => f < "0043_increase_attachment_upload_limit.sql");
      for (const file of before0043) {
        const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
        await db.exec!(sql);
      }
      // 幂等执行 0043 两次
      await db.exec!(sql43);
      await db.exec!(sql43);

      // 构造最小外键行以验证 100 MB 边界与 >100 MB 拒绝
      await db.query(
        "INSERT INTO cc_organizations (id, name, slug) VALUES ('org_43', 'Org 43', 'org-43')"
      );
      await db.query(
        "INSERT INTO cc_users (id, email, display_name, password_hash) VALUES ('usr_43', 'u43@test.local', 'U43', 'hash')"
      );
      await db.query(
        "INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, kind, title) VALUES ('sess_43', 'org_43', 'usr_43', 'group', 'S43')"
      );

      // 允许恰好 100 MB (104857600)
      await db.query(
        `INSERT INTO cc_chat_attachments (id, org_id, session_id, uploader_user_id, name, mime_type, kind, byte_size, data_base64)
         VALUES ('att_ok_100m', 'org_43', 'sess_43', 'usr_43', 'ok.bin', 'application/octet-stream', 'file', 104857600, 'AA==')`
      );
      await db.query(
        `INSERT INTO cc_bot_dm_sandbox_uploads (id, org_id, session_id, uploader_user_id, name, path, mime_type, kind, byte_size)
         VALUES ('att_sb_100m', 'org_43', 'sess_43', 'usr_43', 'ok.bin', '/.tracking-harness/uploads/ok.bin', 'application/octet-stream', 'file', 104857600)`
      );

      // 拒绝 100 MB + 1 B (104857601)
      await expect(
        db.query(
          `INSERT INTO cc_chat_attachments (id, org_id, session_id, uploader_user_id, name, mime_type, kind, byte_size, data_base64)
           VALUES ('att_over_100m', 'org_43', 'sess_43', 'usr_43', 'over.bin', 'application/octet-stream', 'file', 104857601, 'AA==')`
        )
      ).rejects.toThrow();
      await expect(
        db.query(
          `INSERT INTO cc_bot_dm_sandbox_uploads (id, org_id, session_id, uploader_user_id, name, path, mime_type, kind, byte_size)
           VALUES ('att_sb_over_100m', 'org_43', 'sess_43', 'usr_43', 'over.bin', '/.tracking-harness/uploads/over.bin', 'application/octet-stream', 'file', 104857601)`
        )
      ).rejects.toThrow();
    } finally {
      await db.close();
    }
  }, 30_000);

  it("persists bot_dm sandbox upload records across blue-green slot switch, restart, and >2000 uploads while enforcing session/uploader isolation (#503)", async () => {
    const { cp, baseUrl, db, org, sandboxManager, alice, bob } = await setupSuperagentCluster();

    const botA = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "持久化附件BotA",
        instructions: "验证跨槽与重启后发送未发送的私聊附件"
      })
    ).bot;
    const botB = (
      await rpcCall<{ bot: BotDetail }>(baseUrl, alice.accessToken, "bot.create", {
        name: "对照隔离BotB",
        instructions: "验证跨会话附件隔离与删除级联清理"
      })
    ).bot;
    const group = await rpcCall<SessionSummary>(baseUrl, alice.accessToken, "session.create", {
      kind: "group",
      title: "跨会话隔离群503",
      participantUserIds: [bob.user.id],
      participantBotIds: [botA.id]
    });

    const uploadTo = async (
      targetBaseUrl: string,
      token: string,
      sessionId: string,
      name: string,
      content: string
    ): Promise<AttachmentRef> => {
      const res = await fetch(`${targetBaseUrl}/upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          sessionId,
          name,
          mimeType: "text/plain",
          contentBase64: Buffer.from(content, "utf8").toString("base64")
        })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as AttachmentRef;
    };

    // 1. 在初始槽位（Slot A）上传 3 个未发送的 Bot 私聊沙箱附件
    const attForSlotSwitch = await uploadTo(
      baseUrl,
      alice.accessToken,
      botA.dmSessionId,
      "slot-switch-503.txt",
      "SLOT_SWITCH_PAYLOAD_503"
    );
    const attForRestart = await uploadTo(
      baseUrl,
      alice.accessToken,
      botA.dmSessionId,
      "restart-503.txt",
      "RESTART_PAYLOAD_503"
    );
    const attForEvictionCheck = await uploadTo(
      baseUrl,
      alice.accessToken,
      botA.dmSessionId,
      "eviction-503.txt",
      "EVICTION_SURVIVOR_503"
    );
    const attInBotB = await uploadTo(
      baseUrl,
      alice.accessToken,
      botB.dmSessionId,
      "bot-b-only-503.txt",
      "BOT_B_ONLY_503"
    );

    for (const att of [attForSlotSwitch, attForRestart, attForEvictionCheck, attInBotB]) {
      expect(att.path).toContain("/.tracking-harness/uploads/");
    }

    // 确认元数据已落入 cc_bot_dm_sandbox_uploads，且未把文件内容冗余写入 cc_chat_attachments
    const persistedRes = await db.query<{ id: string; session_id: string }>(
      "SELECT id, session_id FROM cc_bot_dm_sandbox_uploads WHERE id = ANY($1::text[])",
      [[attForSlotSwitch.id, attForRestart.id, attForEvictionCheck.id, attInBotB.id]]
    );
    expect(persistedRes.rows).toHaveLength(4);
    const fallbackAttRes = await db.query<{ cnt: string | number }>(
      "SELECT COUNT(*)::int AS cnt FROM cc_chat_attachments"
    );
    expect(Number(fallbackAttRes.rows[0]?.cnt ?? -1)).toBe(0);

    // 2. 蓝绿换槽：启动共享同一数据库与沙箱管理器的第二槽位实例（完全无 Slot A 进程内存）
    const cpSlotB = await createControlPlaneServer({
      db,
      sandboxManager,
      jwtSecret: TEST_JWT_SECRET,
      encryptionKey: TEST_ENCRYPTION_KEY,
      autoSyncModelCatalog: false,
      superagentPassIntervalMs: 120,
      superagentEffectPollIntervalMs: 80
    });
    const slotBUrl = await cpSlotB.listen(0, "127.0.0.1");
    try {
      const sendViaSlotB = await rpcCall<{ accepted: boolean; messageId: string }>(
        slotBUrl,
        alice.accessToken,
        "session.send",
        {
          sessionId: botA.dmSessionId,
          content: "蓝绿换槽后发送先前上传的附件",
          attachments: [attForSlotSwitch]
        }
      );
      expect(sendViaSlotB.accepted).toBe(true);

      const previewViaSlotB = await rpcCall<{ kind: string; textContent?: string }>(
        slotBUrl,
        alice.accessToken,
        "workspace.previewFile",
        { sessionId: botA.dmSessionId, path: attForSlotSwitch.path }
      );
      expect(previewViaSlotB.kind).toBe("text");
      expect(previewViaSlotB.textContent).toContain("SLOT_SWITCH_PAYLOAD_503");

      // 3. 超过原全局 2000 条上限与 24h TTL 校验：批量插入 2100 条其他上传并把旧记录拨回 36 小时前
      await db.query(
        `INSERT INTO cc_bot_dm_sandbox_uploads (
           id, org_id, session_id, uploader_user_id, name, path, mime_type, kind, byte_size
         )
         SELECT
           'att_bulk_503_' || gs::text,
           $1,
           $2,
           $3,
           'bulk-' || gs::text || '.txt',
           '/.tracking-harness/uploads/bulk-' || gs::text || '.txt',
           'text/plain',
           'file',
           16
         FROM generate_series(1, 2100) AS gs`,
        [org.id, botB.dmSessionId, alice.user.id]
      );
      await db.query(
        `UPDATE cc_bot_dm_sandbox_uploads
         SET created_at = NOW() - INTERVAL '36 hours'
         WHERE session_id = $1 AND id = $2`,
        [botA.dmSessionId, attForEvictionCheck.id]
      );

      // 再执行一次真实上传，确认不会被任何全局计数或 TTL 逻辑淘汰
      const freshAtt = await uploadTo(
        slotBUrl,
        alice.accessToken,
        botA.dmSessionId,
        "fresh-after-2100.txt",
        "FRESH_AFTER_2100"
      );
      expect(freshAtt.path).toContain("/.tracking-harness/uploads/");

      const sendOldSurvivor = await rpcCall<{ accepted: boolean }>(
        slotBUrl,
        alice.accessToken,
        "session.send",
        {
          sessionId: botA.dmSessionId,
          content: "超过 2000 条上传与 24h 后发送最早未发送附件",
          attachments: [attForEvictionCheck]
        }
      );
      expect(sendOldSurvivor.accepted).toBe(true);

      // 4. 严格隔离校验：跨会话、群聊、非当前上传者、篡改 id/path 一律返回 400 INVALID_ATTACHMENT
      // 4a. 跨 bot_dm 会话引用（拿 botB 的附件发到 botA）
      await expect(
        rpcCall(slotBUrl, alice.accessToken, "session.send", {
          sessionId: botA.dmSessionId,
          content: "跨 Bot 私聊盗用附件",
          attachments: [attInBotB]
        })
      ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

      // 4b. 在群聊里引用 bot_dm 沙箱上传附件
      await expect(
        rpcCall(slotBUrl, alice.accessToken, "session.send", {
          sessionId: group.id,
          content: "在群聊盗用私聊沙箱附件",
          attachments: [attForRestart]
        })
      ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

      // 4c. 同一 session 但属于其他上传者（bob）的记录，alice 发送时必须被拒
      const foreignAtt: AttachmentRef = {
        id: "att_foreign_uploader_503",
        kind: "file",
        name: "foreign-503.txt",
        path: "/.tracking-harness/uploads/1700000000_foreign-503.txt",
        mimeType: "text/plain",
        sizeBytes: 32
      };
      await db.query(
        `INSERT INTO cc_bot_dm_sandbox_uploads (
           id, org_id, session_id, uploader_user_id, name, path, mime_type, kind, byte_size
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          foreignAtt.id,
          org.id,
          botA.dmSessionId,
          bob.user.id,
          foreignAtt.name,
          foreignAtt.path,
          foreignAtt.mimeType,
          foreignAtt.kind,
          foreignAtt.sizeBytes
        ]
      );
      await expect(
        rpcCall(slotBUrl, alice.accessToken, "session.send", {
          sessionId: botA.dmSessionId,
          content: "尝试发送他人上传记录",
          attachments: [foreignAtt]
        })
      ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

      // 4d. 篡改已持久化记录的 path 或 id
      await expect(
        rpcCall(slotBUrl, alice.accessToken, "session.send", {
          sessionId: botA.dmSessionId,
          content: "篡改路径",
          attachments: [
            { ...attForRestart, path: "/.tracking-harness/uploads/tampered-503.txt" }
          ]
        })
      ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });

      await expect(
        rpcCall(slotBUrl, alice.accessToken, "session.send", {
          sessionId: botA.dmSessionId,
          content: "篡改附件 ID",
          attachments: [{ ...attForRestart, id: "att_tampered_503" }]
        })
      ).rejects.toMatchObject({ errorCode: "INVALID_ATTACHMENT", status: 400 });
    } finally {
      await cpSlotB.close();
    }

    // 5. 模拟进程完全重启：关闭原实例并拉起全新 control-plane 实例，再用重启前上传的附件发送
    await cp.close();
    const cpRestarted = await createControlPlaneServer({
      db,
      sandboxManager,
      jwtSecret: TEST_JWT_SECRET,
      encryptionKey: TEST_ENCRYPTION_KEY,
      autoSyncModelCatalog: false,
      superagentPassIntervalMs: 120,
      superagentEffectPollIntervalMs: 80
    });
    const restartedUrl = await cpRestarted.listen(0, "127.0.0.1");
    try {
      const sendAfterRestart = await rpcCall<{ accepted: boolean; messageId: string }>(
        restartedUrl,
        alice.accessToken,
        "session.send",
        {
          sessionId: botA.dmSessionId,
          content: "control-plane 重启后发送未发送附件",
          attachments: [attForRestart]
        }
      );
      expect(sendAfterRestart.accepted).toBe(true);

      const detail = await rpcCall<SessionDetail>(restartedUrl, alice.accessToken, "session.get", {
        sessionId: botA.dmSessionId
      });
      const sentMsg = detail.events.find(
        (e) => e.event.type === "message.user" && e.event.messageId === sendAfterRestart.messageId
      );
      expect(sentMsg?.event.type).toBe("message.user");
      if (sentMsg?.event.type === "message.user") {
        expect(sentMsg.event.attachments).toEqual([
          expect.objectContaining({
            id: attForRestart.id,
            name: attForRestart.name,
            path: attForRestart.path
          })
        ]);
      }

      // 6. 删除 Bot 时，关联 dmSession 的 cc_bot_dm_sandbox_uploads 记录通过外键级联清理
      const delRes = await rpcCall<{ deleted: boolean }>(
        restartedUrl,
        alice.accessToken,
        "bot.delete",
        { botId: botB.id }
      );
      expect(delRes.deleted).toBe(true);
      const remainingBotB = await db.query<{ cnt: string | number }>(
        "SELECT COUNT(*)::int AS cnt FROM cc_bot_dm_sandbox_uploads WHERE session_id = $1",
        [botB.dmSessionId]
      );
      expect(Number(remainingBotB.rows[0]?.cnt ?? -1)).toBe(0);
    } finally {
      await cpRestarted.close();
    }
  }, 60_000);
});
