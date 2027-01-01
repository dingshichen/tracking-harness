import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SqlitePersistenceDriver } from "../sqlite-persistence.js";

/**
 * 回归测试（#846 & #847）：
 * - 验证 event_log 表达式索引命中与批量读取最新同类型事件（兼容旧库与损坏 JSON）；
 * - 验证 trace_spans 全库载荷计数表与触发器一致性、低于上限免全表重算、超限仅按需 FIFO 淘汰，
 *   以及更新/清理/删会话/旧库升级/重启后的空间记账一致性。
 * @author ding.shichen
 */

const drivers: SqlitePersistenceDriver[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (drivers.length > 0) {
    const d = drivers.pop();
    if (d) await d.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("SqlitePersistenceDriver event type index (#846) and trace payload accounting (#847)", () => {
  it("uses expression index for readLatestByType/readLatestByTypeBatch and tolerates malformed event JSON (#846)", async () => {
    const persistence = new SqlitePersistenceDriver(":memory:");
    drivers.push(persistence);

    for (let i = 0; i < 5; i += 1) {
      const sid = `sess_idx_${i}`;
      await persistence.sessions.create({
        id: sid,
        title: `Session ${i}`,
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/workspace",
        lastSeq: 0,
        createdAt: "2026-12-30T00:00:00.000Z",
        updatedAt: "2026-12-30T00:00:00.000Z"
      });
      for (let seq = 1; seq <= 20; seq += 1) {
        await persistence.events.append(sid, "run_1", {
          type: "token.delta",
          messageId: `m_${i}`,
          delta: `chunk_${seq}`
        });
      }
      if (i % 2 === 0) {
        await persistence.events.append(sid, "ctrl_1", {
          type: "control.transferred",
          controllerClientId: `client_${i}_v1`,
          controlEpoch: 1,
          allowRemoteControl: true,
          reason: "session_started"
        });
        await persistence.events.append(sid, "ctrl_2", {
          type: "control.transferred",
          controllerClientId: `client_${i}_v2`,
          controllerDeviceLabel: `Device ${i}`,
          controlEpoch: 2,
          allowRemoteControl: false,
          reason: "remote_takeover"
        });
      }
    }

    // 注入一条损坏的 JSON 行，确认不会破坏表达式索引查询
    persistence.db
      .prepare(
        "INSERT INTO event_log (session_id, seq, run_id, timestamp, event_json) VALUES (?, ?, ?, ?, ?)"
      )
      .run("sess_idx_0", 999, "bad_run", "2026-12-30T01:00:00.000Z", "{malformed-json");

    const plan = persistence.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT session_id, seq, run_id, timestamp, event_json
         FROM event_log
         WHERE session_id = ?
           AND (CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.type') END) = ?
         ORDER BY seq DESC
         LIMIT 1`
      )
      .all("sess_idx_0", "control.transferred") as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes("idx_event_log_session_type_seq"))).toBe(true);
    expect(plan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false);

    const single = await persistence.events.readLatestByType!("sess_idx_0", "control.transferred");
    expect(single?.event.type).toBe("control.transferred");
    if (single?.event.type === "control.transferred") {
      expect(single.event.controllerClientId).toBe("client_0_v2");
      expect(single.event.controlEpoch).toBe(2);
      expect(single.event.allowRemoteControl).toBe(false);
    }

    const batch = await persistence.events.readLatestByTypeBatch!(
      ["sess_idx_0", "sess_idx_1", "sess_idx_2", "sess_idx_3", "sess_idx_4"],
      "control.transferred"
    );
    expect(Array.from(batch.keys()).sort()).toEqual(["sess_idx_0", "sess_idx_2", "sess_idx_4"]);
    const s4 = batch.get("sess_idx_4");
    expect(s4?.event.type === "control.transferred" && s4.event.controllerClientId).toBe(
      "client_4_v2"
    );
    expect(batch.has("sess_idx_1")).toBe(false);
  });

  it("maintains O(1) trace payload accounting across updates, FIFO pruning, session deletion, and restarts (#847)", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-trace-847-"));
    tempDirs.push(tempDir);
    const dbPath = path.join(tempDir, "harness.db");

    const persistence = new SqlitePersistenceDriver(dbPath);
    drivers.push(persistence);

    // 验证 FIFO 索引无 TEMP B-TREE
    const fifoPlan = persistence.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT span_id, run_id, payload_bytes
         FROM trace_spans
         WHERE has_full_payload = 1
         ORDER BY started_at ASC, seq ASC, span_id ASC`
      )
      .all() as Array<{ detail: string }>;
    expect(fifoPlan.some((row) => row.detail.includes("idx_trace_spans_payload_fifo"))).toBe(true);
    expect(fifoPlan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false);

    const assertAccountingMatchesActual = async (drv: SqlitePersistenceDriver) => {
      const actual = drv.db
        .prepare(
          `SELECT COUNT(*) as full_cnt, COALESCE(SUM(payload_bytes), 0) as total_bytes
           FROM trace_spans WHERE has_full_payload = 1`
        )
        .get() as { full_cnt: number; total_bytes: number };
      const stats = await drv.traces.getStorageStats();
      expect(stats.fullSpanCount).toBe(actual.full_cnt);
      expect(stats.payloadBytes).toBe(actual.total_bytes);

      const runs = drv.db
        .prepare("SELECT run_id, payload_bytes FROM trace_runs")
        .all() as Array<{ run_id: string; payload_bytes: number }>;
      for (const r of runs) {
        const actualRun = drv.db
          .prepare(
            "SELECT COALESCE(SUM(payload_bytes), 0) as total FROM trace_spans WHERE run_id = ? AND has_full_payload = 1"
          )
          .get(r.run_id) as { total: number };
        expect(r.payload_bytes).toBe(actualRun.total);
      }
    };

    await persistence.sessions.create({
      id: "sess_a",
      title: "Session A",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z"
    });
    await persistence.sessions.create({
      id: "sess_b",
      title: "Session B",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z"
    });

    const mkRun = (runId: string, sessionId: string, startedAt: string) => ({
      runId,
      sessionId,
      traceLevel: "full" as const,
      status: "completed" as const,
      userPromptPreview: runId,
      startedAt,
      totalDurationMs: 100,
      activeDurationMs: 100,
      waitDurationMs: 0,
      llmCallCount: 1,
      llmDurationMs: 80,
      toolCallCount: 0,
      toolDurationMs: 0,
      payloadBytes: 0
    });

    const mkPayload = (text: string) => ({
      kind: "llm" as const,
      systemPrompt: text,
      messages: [{ index: 0, role: "user", content: "q" }],
      tools: [],
      truncated: false,
      originalBytes: text.length
    });

    await persistence.traces.upsertRun(mkRun("run_a1", "sess_a", "2026-12-30T00:01:00.000Z"));
    await persistence.traces.upsertRun(mkRun("run_b1", "sess_b", "2026-12-30T00:02:00.000Z"));

    // 预存 500 个带载荷 Span，均在上限之内
    const onePayload = mkPayload("X".repeat(200));
    const onePayloadBytes = Buffer.byteLength(JSON.stringify(onePayload), "utf8");
    const highCap = onePayloadBytes * 1000;

    for (let i = 0; i < 500; i += 1) {
      await persistence.traces.upsertSpan(
        {
          spanId: `spn_a_${String(i).padStart(4, "0")}`,
          runId: "run_a1",
          sessionId: "sess_a",
          seq: i + 1,
          kind: "llm",
          actor: "root",
          name: "Model",
          startedAt: `2026-12-30T00:01:${String(Math.floor(i / 10)).padStart(2, "0")}.${String((i % 10) * 100).padStart(3, "0")}Z`,
          durationMs: 10,
          status: "ok",
          hasFullPayload: true,
          payloadBytes: 0
        },
        onePayload,
        { maxStorageBytes: highCap }
      );
    }
    await assertAccountingMatchesActual(persistence);

    // 覆盖更新已有 span（增大、缩小、置空 payload）均保持精确记账
    const biggerPayload = mkPayload("Y".repeat(600));
    const smallerPayload = mkPayload("Z".repeat(50));
    await persistence.traces.upsertSpan(
      {
        spanId: "spn_a_0010",
        runId: "run_a1",
        sessionId: "sess_a",
        seq: 11,
        kind: "llm",
        actor: "root",
        name: "Model",
        startedAt: "2026-12-30T00:01:01.000Z",
        durationMs: 12,
        status: "ok",
        hasFullPayload: true,
        payloadBytes: 0
      },
      biggerPayload,
      { maxStorageBytes: highCap }
    );
    await assertAccountingMatchesActual(persistence);

    await persistence.traces.upsertSpan(
      {
        spanId: "spn_a_0010",
        runId: "run_a1",
        sessionId: "sess_a",
        seq: 11,
        kind: "llm",
        actor: "root",
        name: "Model",
        startedAt: "2026-12-30T00:01:01.000Z",
        durationMs: 15,
        status: "ok",
        hasFullPayload: true,
        payloadBytes: 0
      },
      smallerPayload,
      { maxStorageBytes: highCap }
    );
    await assertAccountingMatchesActual(persistence);

    await persistence.traces.upsertSpan(
      {
        spanId: "spn_a_0010",
        runId: "run_a1",
        sessionId: "sess_a",
        seq: 11,
        kind: "llm",
        actor: "root",
        name: "Model",
        startedAt: "2026-12-30T00:01:01.000Z",
        durationMs: 18,
        status: "ok",
        hasFullPayload: false,
        payloadBytes: 0
      },
      null,
      { maxStorageBytes: highCap }
    );
    await assertAccountingMatchesActual(persistence);

    // 写入一个新 span 使总大小刚好超出 cap 一条的量：仅淘汰最旧 1 条（spn_a_0000），spn_a_0001 保留
    const statsBeforeOverflow = await persistence.traces.getStorageStats();
    const tightCap = statsBeforeOverflow.payloadBytes; // 刚好等于当前总量
    await persistence.traces.upsertSpan(
      {
        spanId: "spn_b_0001",
        runId: "run_b1",
        sessionId: "sess_b",
        seq: 1,
        kind: "llm",
        actor: "root",
        name: "Model B",
        startedAt: "2026-12-30T00:05:00.000Z",
        durationMs: 20,
        status: "ok",
        hasFullPayload: true,
        payloadBytes: 0
      },
      onePayload,
      { maxStorageBytes: tightCap }
    );
    expect(await persistence.traces.getSpanPayload("sess_a", "spn_a_0000")).toBeNull();
    expect(await persistence.traces.getSpanPayload("sess_a", "spn_a_0001")).not.toBeNull();
    expect(await persistence.traces.getSpanPayload("sess_b", "spn_b_0001")).not.toBeNull();
    await assertAccountingMatchesActual(persistence);

    // 删除 sess_a 后，记账精确扣减至仅剩 sess_b
    await persistence.sessions.delete("sess_a");
    await assertAccountingMatchesActual(persistence);
    const afterDeleteStats = await persistence.traces.getStorageStats();
    expect(afterDeleteStats.fullSpanCount).toBe(1);
    expect(afterDeleteStats.payloadBytes).toBe(onePayloadBytes);

    // 重启打开同一文件库后，记账一致且继续增删正常
    await persistence.close();
    drivers.pop();

    const reopened = new SqlitePersistenceDriver(dbPath);
    drivers.push(reopened);
    await assertAccountingMatchesActual(reopened);

    const clearRes = await reopened.traces.prunePayloads({ clearAll: true });
    expect(clearRes.clearedSpans).toBe(1);
    expect(clearRes.freedBytes).toBe(onePayloadBytes);
    await assertAccountingMatchesActual(reopened);
  });

  it("backfills trace_storage_meta and upgrades legacy FIFO index on existing SQLite DB (#847)", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-trace-legacy-847-"));
    tempDirs.push(tempDir);
    const dbPath = path.join(tempDir, "legacy.db");

    // 模拟旧版库：有 trace_spans 和单列 idx_trace_spans_payload_fifo，没有 trace_storage_meta 和触发器
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE trace_runs (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        trace_level TEXT NOT NULL DEFAULT 'full',
        status TEXT NOT NULL,
        user_prompt_preview TEXT NOT NULL DEFAULT '',
        started_at TEXT NOT NULL,
        completed_at TEXT,
        total_duration_ms INTEGER NOT NULL DEFAULT 0,
        active_duration_ms INTEGER NOT NULL DEFAULT 0,
        wait_duration_ms INTEGER NOT NULL DEFAULT 0,
        llm_call_count INTEGER NOT NULL DEFAULT 0,
        llm_duration_ms INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        tool_duration_ms INTEGER NOT NULL DEFAULT 0,
        usage_json TEXT,
        payload_bytes INTEGER NOT NULL DEFAULT 0,
        error_message TEXT
      );
      CREATE TABLE trace_spans (
        span_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        parent_span_id TEXT,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT 'root',
        name TEXT NOT NULL,
        step_index INTEGER,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        ttft_ms INTEGER,
        approval_wait_ms INTEGER,
        status TEXT NOT NULL,
        has_full_payload INTEGER NOT NULL DEFAULT 0,
        payload_bytes INTEGER NOT NULL DEFAULT 0,
        summary_json TEXT NOT NULL,
        payload_json TEXT
      );
      CREATE INDEX idx_trace_spans_payload_fifo
        ON trace_spans (started_at ASC)
        WHERE has_full_payload = 1;
      INSERT INTO trace_runs (run_id, session_id, status, started_at, payload_bytes)
      VALUES ('run_legacy', 'sess_legacy', 'completed', '2026-12-01T00:00:00.000Z', 1024);
      INSERT INTO trace_spans (
        span_id, run_id, session_id, seq, kind, name, started_at, status,
        has_full_payload, payload_bytes, summary_json, payload_json
      ) VALUES (
        'spn_legacy_1', 'run_legacy', 'sess_legacy', 1, 'llm', 'Legacy', '2026-12-01T00:00:01.000Z',
        'ok', 1, 1024, '{}', '{"kind":"llm","truncated":false,"originalBytes":1024}'
      );
    `);
    legacyDb.close();

    const migrated = new SqlitePersistenceDriver(dbPath);
    drivers.push(migrated);

    const stats = await migrated.traces.getStorageStats();
    expect(stats.fullSpanCount).toBe(1);
    expect(stats.payloadBytes).toBe(1024);

    const idxCols = (
      migrated.db.prepare("PRAGMA index_info('idx_trace_spans_payload_fifo')").all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);
    expect(idxCols).toEqual(["started_at", "seq", "span_id"]);
  });
});
