import { afterEach, describe, expect, it } from "vitest";
import { SqlitePersistenceDriver } from "../sqlite-persistence.js";

const drivers: SqlitePersistenceDriver[] = [];

afterEach(async () => {
  while (drivers.length > 0) {
    const d = drivers.pop();
    if (d) await d.close();
  }
});

describe("SqlitePersistenceDriver trace repository", () => {
  it("persists runs/spans, enforces FIFO payload pruning while keeping summaries, and cascades session delete", async () => {
    const persistence = new SqlitePersistenceDriver(":memory:");
    drivers.push(persistence);

    await persistence.sessions.create({
      id: "sess_trace_1",
      title: "Trace Test",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: "2026-11-30T00:00:00.000Z",
      updatedAt: "2026-11-30T00:00:00.000Z"
    });

    await persistence.traces.upsertRun({
      runId: "run_old",
      sessionId: "sess_trace_1",
      traceLevel: "full",
      status: "completed",
      userPromptPreview: "first task",
      startedAt: "2026-11-30T00:00:00.000Z",
      totalDurationMs: 500,
      activeDurationMs: 500,
      waitDurationMs: 0,
      llmCallCount: 1,
      llmDurationMs: 400,
      toolCallCount: 0,
      toolDurationMs: 0,
      payloadBytes: 0
    });

    const bigTextA = "A".repeat(800);
    await persistence.traces.upsertSpan(
      {
        spanId: "spn_old",
        runId: "run_old",
        sessionId: "sess_trace_1",
        seq: 1,
        kind: "llm",
        actor: "root",
        name: "Model A",
        stepIndex: 1,
        startedAt: "2026-11-30T00:00:01.000Z",
        durationMs: 400,
        status: "ok",
        hasFullPayload: true,
        payloadBytes: 0
      },
      {
        kind: "llm",
        systemPrompt: bigTextA,
        messages: [{ index: 0, role: "user", content: "hi" }],
        tools: [],
        truncated: false,
        originalBytes: 800
      },
      { maxStorageBytes: 1200 }
    );

    await persistence.traces.upsertRun({
      runId: "run_new",
      sessionId: "sess_trace_1",
      traceLevel: "full",
      status: "completed",
      userPromptPreview: "second task",
      startedAt: "2026-11-30T00:01:00.000Z",
      totalDurationMs: 600,
      activeDurationMs: 600,
      waitDurationMs: 0,
      llmCallCount: 1,
      llmDurationMs: 500,
      toolCallCount: 0,
      toolDurationMs: 0,
      payloadBytes: 0
    });

    const bigTextB = "B".repeat(800);
    await persistence.traces.upsertSpan(
      {
        spanId: "spn_new",
        runId: "run_new",
        sessionId: "sess_trace_1",
        seq: 1,
        kind: "llm",
        actor: "root",
        name: "Model B",
        stepIndex: 1,
        startedAt: "2026-11-30T00:01:01.000Z",
        durationMs: 500,
        status: "ok",
        hasFullPayload: true,
        payloadBytes: 0
      },
      {
        kind: "llm",
        systemPrompt: bigTextB,
        messages: [{ index: 0, role: "user", content: "next" }],
        tools: [],
        truncated: false,
        originalBytes: 800
      },
      { maxStorageBytes: 1200 }
    );

    // 超过 1200 字节上限后，最旧的 spn_old payload 应被 FIFO 擦除，但 spn_old 摘要保留
    const oldPayload = await persistence.traces.getSpanPayload("sess_trace_1", "spn_old");
    const newPayload = await persistence.traces.getSpanPayload("sess_trace_1", "spn_new");
    expect(oldPayload).toBeNull();
    expect(newPayload?.kind).toBe("llm");

    const oldDetail = await persistence.traces.getRunDetail("sess_trace_1", "run_old");
    expect(oldDetail?.spans).toHaveLength(1);
    expect(oldDetail?.spans[0]?.durationMs).toBe(400);
    expect(oldDetail?.spans[0]?.hasFullPayload).toBe(false);

    const statsBeforeClear = await persistence.traces.getStorageStats({ maxStorageBytes: 1200 });
    expect(statsBeforeClear.runCount).toBe(2);
    expect(statsBeforeClear.fullSpanCount).toBe(1);
    expect(statsBeforeClear.payloadBytes).toBeGreaterThan(0);

    const cleared = await persistence.traces.prunePayloads({ clearAll: true });
    expect(cleared.clearedSpans).toBe(1);
    const statsAfterClear = await persistence.traces.getStorageStats();
    expect(statsAfterClear.payloadBytes).toBe(0);
    expect(statsAfterClear.runCount).toBe(2);

    // 删除会话时级联清理追踪记录
    await persistence.sessions.delete("sess_trace_1");
    expect(await persistence.traces.listRunsBySession("sess_trace_1")).toHaveLength(0);
  });
});
