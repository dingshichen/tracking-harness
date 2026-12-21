import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  createTrackedDriver,
  makeTempWorkspace,
  registerDriverCleanup,
  trackSqliteDb
} from "./helpers/driver-local-helpers.js";

registerDriverCleanup();

/**
 * 验证本地 SQLite 持久化层对普通会话按 `last_user_message_at || created_at` 降序排列、
 * 存量库静态 DDL 迁移与回填、以及事件截断后时间戳重算。
 * @author ding.shichen
 */
describe("session sort order by lastUserMessageAt (#735)", () => {
  it("lists sessions by COALESCE(last_user_message_at, created_at) DESC and persists across reopen", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "sort-order.db");

    const driver1 = createTrackedDriver({
      workspaceRoot: root,
      dbPath,
      enableBrowser: false
    });

    // A：创建最早、发消息较早，但 updatedAt 最新（模拟 Agent 输出/重命名/取消归档刷新 updatedAt）
    await driver1.persistence.sessions.create({
      id: "sess-a",
      title: "会话 A",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: root,
      lastSeq: 0,
      createdAt: "2026-12-20T01:00:00.000Z",
      updatedAt: "2026-12-20T12:00:00.000Z",
      lastUserMessageAt: "2026-12-20T02:00:00.000Z"
    });
    // B：发消息最新
    await driver1.persistence.sessions.create({
      id: "sess-b",
      title: "会话 B",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: root,
      lastSeq: 0,
      createdAt: "2026-12-20T01:30:00.000Z",
      updatedAt: "2026-12-20T05:00:00.000Z",
      lastUserMessageAt: "2026-12-20T05:00:00.000Z"
    });
    // C：新建但未发过消息，回退使用 createdAt（介于 B 和 A 之间）
    await driver1.persistence.sessions.create({
      id: "sess-c",
      title: "会话 C（空会话）",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: root,
      lastSeq: 0,
      createdAt: "2026-12-20T04:00:00.000Z",
      updatedAt: "2026-12-20T04:00:00.000Z"
    });

    // 重命名/置顶/取消归档仅刷新 updatedAt，不改变 lastUserMessageAt 与排序
    await driver1.persistence.sessions.update("sess-a", {
      title: "会话 A（已重命名）",
      updatedAt: "2026-12-20T23:00:00.000Z"
    });

    const list1 = await driver1.persistence.sessions.list();
    expect(list1.map((s) => s.id)).toEqual(["sess-b", "sess-c", "sess-a"]);
    expect(list1.find((s) => s.id === "sess-a")?.lastUserMessageAt).toBe(
      "2026-12-20T02:00:00.000Z"
    );
    expect(list1.find((s) => s.id === "sess-c")?.lastUserMessageAt).toBeUndefined();

    await driver1.persistence.close();

    // 重启打开同一个 SQLite 文件后顺序不回退
    const driver2 = createTrackedDriver({
      workspaceRoot: root,
      dbPath,
      enableBrowser: false
    });
    const list2 = await driver2.persistence.sessions.list();
    expect(list2.map((s) => s.id)).toEqual(["sess-b", "sess-c", "sess-a"]);
  });

  it("backfills last_user_message_at from event_log when migrating legacy sessions table", async () => {
    const root = await makeTempWorkspace();
    const dbPath = path.join(root, ".tracking-harness", "legacy-sort.db");
    await (await import("node:fs/promises")).mkdir(path.dirname(dbPath), { recursive: true });

    const rawDb = trackSqliteDb(new Database(dbPath));
    rawDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        model_id TEXT,
        last_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE event_log (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        run_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
    `);

    rawDb
      .prepare(
        `INSERT INTO sessions (id, title, status, permission_mode, workspace_root, last_seq, created_at, updated_at)
         VALUES (?, ?, 'idle', 'auto', ?, 2, ?, ?)`
      )
      .run(
        "legacy-old-user",
        "老用户消息但晚回复",
        root,
        "2026-12-19T01:00:00.000Z",
        "2026-12-19T20:00:00.000Z"
      );
    rawDb
      .prepare(
        `INSERT INTO sessions (id, title, status, permission_mode, workspace_root, last_seq, created_at, updated_at)
         VALUES (?, ?, 'idle', 'auto', ?, 1, ?, ?)`
      )
      .run(
        "legacy-new-user",
        "新用户消息",
        root,
        "2026-12-19T02:00:00.000Z",
        "2026-12-19T06:00:00.000Z"
      );

    rawDb
      .prepare(
        `INSERT INTO event_log (session_id, seq, run_id, timestamp, event_json)
         VALUES (?, ?, 'r1', ?, ?)`
      )
      .run(
        "legacy-old-user",
        1,
        "2026-12-19T03:00:00.000Z",
        JSON.stringify({ type: "message.user", messageId: "u1", content: "早", attachments: [] })
      );
    rawDb
      .prepare(
        `INSERT INTO event_log (session_id, seq, run_id, timestamp, event_json)
         VALUES (?, ?, 'r1', ?, ?)`
      )
      .run(
        "legacy-old-user",
        2,
        "2026-12-19T20:00:00.000Z",
        JSON.stringify({ type: "message.completed", messageId: "a1", content: "晚回复" })
      );
    rawDb
      .prepare(
        `INSERT INTO event_log (session_id, seq, run_id, timestamp, event_json)
         VALUES (?, ?, 'r2', ?, ?)`
      )
      .run(
        "legacy-new-user",
        1,
        "2026-12-19T06:00:00.000Z",
        JSON.stringify({ type: "message.user", messageId: "u2", content: "晚", attachments: [] })
      );
    rawDb.close();

    const driver = createTrackedDriver({
      workspaceRoot: root,
      dbPath,
      enableBrowser: false
    });
    const list = await driver.persistence.sessions.list();
    expect(list.map((s) => s.id)).toEqual(["legacy-new-user", "legacy-old-user"]);
    expect(list[0]?.lastUserMessageAt).toBe("2026-12-19T06:00:00.000Z");
    expect(list[1]?.lastUserMessageAt).toBe("2026-12-19T03:00:00.000Z");
  });

  it("recalculates last_user_message_at after truncateAfter", async () => {
    const root = await makeTempWorkspace();
    const driver = createTrackedDriver({
      workspaceRoot: root,
      dbPath: ":memory:",
      enableBrowser: false
    });

    await driver.persistence.sessions.create({
      id: "sess-trunc",
      title: "回退测试",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: root,
      lastSeq: 0,
      createdAt: "2026-12-20T01:00:00.000Z",
      updatedAt: "2026-12-20T01:00:00.000Z"
    });
    const e1 = await driver.persistence.events.append("sess-trunc", "r1", {
      type: "message.user",
      messageId: "u1",
      content: "第一句",
      attachments: []
    });
    await driver.persistence.sessions.update("sess-trunc", {
      lastSeq: e1.seq,
      lastUserMessageAt: e1.timestamp
    });
    const e2 = await driver.persistence.events.append("sess-trunc", "r2", {
      type: "message.user",
      messageId: "u2",
      content: "第二句",
      attachments: []
    });
    await driver.persistence.sessions.update("sess-trunc", {
      lastSeq: e2.seq,
      lastUserMessageAt: e2.timestamp
    });

    await driver.persistence.events.truncateAfter!("sess-trunc", e1.seq);
    const afterTrunc1 = await driver.persistence.sessions.get("sess-trunc");
    expect(afterTrunc1?.lastUserMessageAt).toBe(e1.timestamp);

    await driver.persistence.events.truncateAfter!("sess-trunc", 0);
    const afterTrunc0 = await driver.persistence.sessions.get("sess-trunc");
    expect(afterTrunc0?.lastUserMessageAt).toBeUndefined();
  });
});
