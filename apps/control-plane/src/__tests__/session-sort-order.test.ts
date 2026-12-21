import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createPgliteDatabase } from "../db/client.js";
import { AuditService } from "../services/audit-service.js";
import { CloudSessionSpaceService } from "../services/cloud-session-space-service.js";
import { ChatSessionService } from "../chat/chat-session-service.js";

/**
 * 验证中控数据库迁移 `0038_session_last_user_message_at.sql` 的静态 DDL 合规性、
 * 存量快照回填，以及普通会话按 `last_user_message_at || created_at` 降序、
 * IM 会话保留按 `updated_at` 降序的排序口径。
 * @author ding.shichen
 */
describe("control-plane session sort order & migration 0038 (#735)", () => {
  it("applies 0038_session_last_user_message_at.sql statically, idempotently, and backfills from snapshots", async () => {
    const migrationsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../migrations"
    );
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toContain("0038_session_last_user_message_at.sql");

    const sql38 = await fs.readFile(
      path.join(migrationsDir, "0038_session_last_user_message_at.sql"),
      "utf8"
    );
    expect(sql38).toContain("ding.shichen");
    expect(sql38).not.toMatch(/\bPREPARE\b/i);
    expect(sql38).not.toMatch(/\bEXECUTE\b/i);
    expect(sql38).not.toMatch(/\bDO\s+\$\$/i);

    const db = await createPgliteDatabase();
    try {
      const before0038 = files.filter((f) => f < "0038_session_last_user_message_at.sql");
      for (const file of before0038) {
        const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
        await db.exec!(sql);
      }

      // 构造组织与用户
      await db.query("INSERT INTO cc_organizations (id, slug, name) VALUES ('org-1', 'org-1', '测试组织')");
      await db.query(
        `INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status)
         VALUES ('usr-1', 'alice@example.com', 'Alice', 'hash', 'user', 'active')`
      );
      await db.query(
        `INSERT INTO cc_org_memberships (id, org_id, user_id, role, status)
         VALUES ('mem-1', 'org-1', 'usr-1', 'org_admin', 'active')`
      );

      // 存量普通会话 A：创建早、用户消息早，但 updated_at 很晚
      await db.query(
        `INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, kind, title, created_at, updated_at)
         VALUES ('cs-a', 'org-1', 'usr-1', 'direct', '会话 A', '2026-12-20T01:00:00Z', '2026-12-20T23:00:00Z')`
      );
      await db.query(
        `INSERT INTO cc_cloud_session_snapshots (session_id, org_id, last_seq, detail_json)
         VALUES ('cs-a', 'org-1', 2, $1::jsonb)`,
        [
          JSON.stringify({
            session: { id: "cs-a", lastSeq: 2 },
            events: [
              {
                seq: 1,
                timestamp: "2026-12-20T02:00:00.000Z",
                event: { type: "message.user", messageId: "u1", content: "早" }
              },
              {
                seq: 2,
                timestamp: "2026-12-20T22:00:00.000Z",
                event: { type: "message.completed", messageId: "a1", content: "晚回复" }
              }
            ]
          })
        ]
      );

      // 存量普通会话 B：快照包含 session.lastUserMessageAt
      await db.query(
        `INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, kind, title, created_at, updated_at)
         VALUES ('cs-b', 'org-1', 'usr-1', 'direct', '会话 B', '2026-12-20T01:30:00Z', '2026-12-20T06:00:00Z')`
      );
      await db.query(
        `INSERT INTO cc_cloud_session_snapshots (session_id, org_id, last_seq, detail_json)
         VALUES ('cs-b', 'org-1', 1, $1::jsonb)`,
        [
          JSON.stringify({
            session: { id: "cs-b", lastUserMessageAt: "2026-12-20T05:00:00.000Z" },
            events: []
          })
        ]
      );

      // 存量普通会话 C：无快照，应保持 NULL，排序时回退至 created_at
      await db.query(
        `INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, kind, title, created_at, updated_at)
         VALUES ('cs-c', 'org-1', 'usr-1', 'direct', '会话 C', '2026-12-20T04:00:00Z', '2026-12-20T04:00:00Z')`
      );

      // 重复执行 0038 验证幂等
      await db.exec!(sql38);
      await db.exec!(sql38);

      const spaceSvc = new CloudSessionSpaceService(
        db,
        {} as never,
        new AuditService(db)
      );
      const listed = await spaceSvc.listUserSessions("org-1", "usr-1");
      expect(listed.map((s) => s.id)).toEqual(["cs-b", "cs-c", "cs-a"]);
      expect(listed[0]?.lastUserMessageAt).toBe("2026-12-20T05:00:00.000Z");
      expect(listed[1]?.lastUserMessageAt).toBeUndefined();
      expect(listed[2]?.lastUserMessageAt).toBe("2026-12-20T02:00:00.000Z");

      // markSessionRunning 和 updateCloudSessionMetadata 不得改变 last_user_message_at 或排序
      await spaceSvc.markSessionRunning("cs-a");
      await spaceSvc.updateCloudSessionMetadata(
        "cs-a",
        { title: "会话 A 重命名" },
        { orgId: "org-1", userId: "usr-1" }
      );
      const afterMeta = await spaceSvc.listUserSessions("org-1", "usr-1");
      expect(afterMeta.map((s) => s.id)).toEqual(["cs-b", "cs-c", "cs-a"]);

      // recordUserMessageSent 更新 cs-a 后，cs-a 跃升至首位
      await spaceSvc.recordUserMessageSent("cs-a", "2026-12-20T12:00:00.000Z");
      const afterSend = await spaceSvc.listUserSessions("org-1", "usr-1");
      expect(afterSend.map((s) => s.id)).toEqual(["cs-a", "cs-b", "cs-c"]);

      // 群聊/IM 会话保留按 p.is_pinned DESC, s.updated_at DESC 排序
      await db.query(
        `INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, kind, title, created_at, updated_at, last_user_message_at)
         VALUES
           ('grp-old', 'org-1', 'usr-1', 'group', '旧消息群', '2026-12-20T01:00:00Z', '2026-12-20T03:00:00Z', '2026-12-20T09:00:00Z'),
           ('grp-new', 'org-1', 'usr-1', 'group', '新消息群', '2026-12-20T01:00:00Z', '2026-12-20T10:00:00Z', '2026-12-20T02:00:00Z')`
      );
      await db.query(
        `INSERT INTO cc_session_participants (session_id, participant_type, participant_id, is_pinned, is_hidden)
         VALUES
           ('grp-old', 'user', 'usr-1', FALSE, FALSE),
           ('grp-new', 'user', 'usr-1', FALSE, FALSE)`
      );

      const chatSvc = new ChatSessionService(
        db,
        {} as never,
        spaceSvc,
        new AuditService(db),
        {} as never,
        {} as never
      );
      const imList = await chatSvc.listUserChatSessions("org-1", "usr-1");
      expect(imList.map((s) => s.id)).toEqual(["grp-new", "grp-old"]);
    } finally {
      await db.close();
    }
  });
});
