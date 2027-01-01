import { afterEach, describe, expect, it } from "vitest";
import { SqlitePersistenceDriver } from "../sqlite-persistence.js";

/**
 * 回归测试（#851 & #855）：
 * - 验证 `events.readByTypes` 利用 `idx_event_log_session_type_seq` 表达式索引按类型与序号区间分页查询；
 * - 验证 `pruneThreadCheckpointsInDb` 通过可索引事件类型检索 `checkpoint.recorded`，
 *   避免全量扫描无关事件正文，并保留回退、分叉与父检查点 writes。
 *
 * @author ding.shichen
 */

const drivers: SqlitePersistenceDriver[] = [];

afterEach(async () => {
  while (drivers.length > 0) {
    const d = drivers.pop();
    if (d) await d.close();
  }
});

describe("SqlitePersistenceDriver indexed readByTypes (#851) and checkpoint prune (#855)", () => {
  it("uses idx_event_log_session_type_seq for readByTypes with range, order, limit and malformed JSON tolerance (#851)", async () => {
    const persistence = new SqlitePersistenceDriver(":memory:");
    drivers.push(persistence);

    const sessionId = "sess_read_by_types_851";
    await persistence.sessions.create({
      id: sessionId,
      title: "ReadByTypes Test",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z"
    });

    // 写入大量无关工具事件，穿插用户/助手消息与回退事件
    for (let i = 0; i < 200; i += 1) {
      await persistence.events.append(sessionId, "run_noise", {
        type: "tool.completed",
        toolCallId: `tc_${i}`,
        toolName: "read_file",
        result: "payload ".repeat(50),
        isError: false,
        durationMs: 5
      });
    }
    const u1 = await persistence.events.append(sessionId, "run_1", {
      type: "message.user",
      messageId: "u1",
      content: "hello 1",
      attachments: []
    });
    const a1 = await persistence.events.append(sessionId, "run_1", {
      type: "message.completed",
      messageId: "a1",
      content: "reply 1"
    });
    const u2 = await persistence.events.append(sessionId, "run_2", {
      type: "message.user",
      messageId: "u2",
      content: "hello 2",
      attachments: []
    });
    const a2 = await persistence.events.append(sessionId, "run_2", {
      type: "message.completed",
      messageId: "a2",
      content: "reply 2"
    });

    // 注入损坏 JSON 行，确认不会破坏查询
    persistence.db
      .prepare(
        "INSERT INTO event_log (session_id, seq, run_id, timestamp, event_json) VALUES (?, ?, ?, ?, ?)"
      )
      .run(sessionId, 99999, "bad_run", "2026-12-30T01:00:00.000Z", "{broken");

    const plan = persistence.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT session_id, seq, run_id, timestamp, event_json
         FROM event_log INDEXED BY idx_event_log_session_type_seq
         WHERE session_id = ?
           AND (CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.type') END) = ?
           AND seq > ?
           AND seq <= ?
         ORDER BY seq DESC
         LIMIT ?`
      )
      .all(sessionId, "message.user", 0, 99999, 30) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes("idx_event_log_session_type_seq"))).toBe(true);
    expect(plan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false);

    const descTail = await persistence.events.readByTypes!(
      sessionId,
      ["message.user", "message.completed"],
      { order: "desc", limit: 3 }
    );
    expect(descTail.map((e) => e.seq)).toEqual([a2.seq, u2.seq, a1.seq]);

    const bounded = await persistence.events.readByTypes!(
      sessionId,
      ["message.user", "message.completed"],
      { afterSeq: u1.seq, maxSeqInclusive: u2.seq, order: "asc" }
    );
    expect(bounded.map((e) => e.seq)).toEqual([a1.seq, u2.seq]);
  });

  it("prunes checkpoints via idx_event_log_session_type_seq without scanning unrelated event bodies and preserves rollback/fork writes (#855)", async () => {
    const persistence = new SqlitePersistenceDriver(":memory:");
    drivers.push(persistence);

    const sessionId = "sess_prune_855";
    const now = "2026-12-30T00:00:00.000Z";
    await persistence.sessions.create({
      id: sessionId,
      title: "Checkpoint Prune Index Test",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    });

    // 验证裁剪查询命中表达式索引而非全会话正文 LIKE 扫描
    const plan = persistence.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT event_json FROM event_log
         WHERE session_id = ?
           AND (CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.type') END) = ?`
      )
      .all(sessionId, "checkpoint.recorded") as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes("idx_event_log_session_type_seq"))).toBe(true);

    // 写入 6 条连续检查点（模拟多步骤回合）与 1 条子图检查点
    const cpIds = [
      "00000004-0000-6000-8000-000000000101",
      "00000004-0000-6000-8000-000000000102",
      "00000004-0000-6000-8000-000000000103",
      "00000004-0000-6000-8000-000000000104",
      "00000004-0000-6000-8000-000000000105",
      "00000004-0000-6000-8000-000000000106"
    ];
    let parentId: string | undefined;
    for (let i = 0; i < cpIds.length; i += 1) {
      const cpId = cpIds[i]!;
      await persistence.checkpointer.put(
        {
          configurable: {
            thread_id: sessionId,
            checkpoint_ns: "",
            ...(parentId ? { checkpoint_id: parentId } : {})
          }
        },
        {
          v: 4,
          id: cpId,
          ts: now,
          channel_values: { messages: [] },
          channel_versions: { messages: i + 1 },
          versions_seen: {}
        },
        { source: "loop", step: i, parents: {} }
      );
      await persistence.checkpointer.putWrites(
        { configurable: { thread_id: sessionId, checkpoint_ns: "", checkpoint_id: cpId } },
        [["messages", { step: i }]],
        `task_${i}`
      );
      parentId = cpId;
    }

    // 写入 1 条真实 checkpoint.recorded 事件（引用 cpIds[2] 及其父检查点 cpIds[1]）
    await persistence.events.append(sessionId, "run_1", {
      type: "checkpoint.recorded",
      checkpointId: cpIds[2]!,
      parentCheckpointId: cpIds[1]!
    });

    // 批量写入 10,000 条 4 KiB 工具事件（且故意包含字面量 "checkpoint.recorded" 字符串，验证不会被误匹配）
    const fillerBody = `noise containing "checkpoint.recorded" literal ${"X".repeat(4000)}`;
    const insertEv = persistence.db.prepare(
      "INSERT INTO event_log (session_id, seq, run_id, timestamp, event_json) VALUES (?, ?, ?, ?, ?)"
    );
    const bulkInsert = persistence.db.transaction(() => {
      for (let i = 0; i < 10_000; i += 1) {
        insertEv.run(
          sessionId,
          100 + i,
          "run_bulk",
          now,
          JSON.stringify({
            type: "tool.completed",
            toolCallId: `tc_${i}`,
            toolName: "read_file",
            result: fillerBody,
            durationMs: 1
          })
        );
      }
      // 插入损坏 JSON 行，确认安全忽略
      insertEv.run(sessionId, 200_000, "run_bad", now, "{corrupted-json");
    });
    bulkInsert();

    const startedAt = performance.now();
    const pruned = await persistence.pruneSessionCheckpoints(sessionId, {
      keepCheckpointIds: [cpIds[5]!],
      keepLatestCount: 1
    });
    const elapsedMs = performance.now() - startedAt;

    // 仅 cpIds[1], cpIds[2], cpIds[5] 保留；cpIds[0], cpIds[3], cpIds[4] 共 3 条被裁剪
    expect(pruned.deletedCheckpoints).toBe(3);
    // writes 中 cpIds[0]（cpIds[1] 的父检查点）与 cpIds[4]（cpIds[5] 的父检查点）均保留，仅 cpIds[3] 的 writes 被删除
    expect(pruned.deletedWrites).toBe(1);
    // 使用索引后 10,000 条 4 KiB 无关事件不应造成明显正文扫描延迟
    expect(elapsedMs).toBeLessThan(500);

    // 验证回退/分叉检查点与父 writes 完好
    const cp2 = await persistence.checkpointer.getTuple({
      configurable: { thread_id: sessionId, checkpoint_ns: "", checkpoint_id: cpIds[2]! }
    });
    expect(cp2?.checkpoint.id).toBe(cpIds[2]);
    const cp1 = await persistence.checkpointer.getTuple({
      configurable: { thread_id: sessionId, checkpoint_ns: "", checkpoint_id: cpIds[1]! }
    });
    expect(cp1?.checkpoint.id).toBe(cpIds[1]);
    const cp3 = await persistence.checkpointer.getTuple({
      configurable: { thread_id: sessionId, checkpoint_ns: "", checkpoint_id: cpIds[3]! }
    });
    expect(cp3).toBeUndefined();

    const remainingWriteIds = (
      persistence.db
        .prepare("SELECT DISTINCT checkpoint_id FROM writes WHERE thread_id = ? ORDER BY checkpoint_id ASC")
        .all(sessionId) as Array<{ checkpoint_id: string }>
    ).map((r) => r.checkpoint_id);
    expect(remainingWriteIds).toEqual([cpIds[0], cpIds[1], cpIds[2], cpIds[4], cpIds[5]]);
  });
});
