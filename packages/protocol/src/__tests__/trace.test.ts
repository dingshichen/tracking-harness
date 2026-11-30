import { describe, expect, it } from "vitest";
import {
  DEFAULT_TRACE_AUTO_RESET_HOURS,
  DEFAULT_TRACE_MAX_STORAGE_MB,
  HarnessEventEnvelopeSchema,
  HarnessSettingsSchema,
  normalizeHarnessSettings,
  normalizeTracePolicy,
  resolveEffectiveTraceLevel,
  RpcMethodSchemas,
  TracePolicySchema,
  TraceRunSummarySchema,
  TraceSpanPayloadSchema,
  TraceSpanSummarySchema
} from "../index.js";

describe("trace protocol contracts and policy", () => {
  it("defaults to summary level and normalizes trace policy safely", () => {
    const parsed = TracePolicySchema.parse({});
    expect(parsed.enabled).toBe(false);
    expect(parsed.autoResetHours).toBe(DEFAULT_TRACE_AUTO_RESET_HOURS);
    expect(parsed.maxStorageMb).toBe(DEFAULT_TRACE_MAX_STORAGE_MB);
    expect(parsed.echoDetailToStdout).toBe(false);

    const normalized = normalizeTracePolicy({
      enabled: true,
      maxStorageMb: 99999,
      maxPayloadChars: 100
    });
    expect(normalized.maxStorageMb).toBe(1024);
    expect(normalized.maxPayloadChars).toBe(8192);
    expect(normalized.autoResetHours).toBe(24);
  });

  it("auto-expires full trace mode when autoResetHours has elapsed", () => {
    const enabledAt = "2026-11-30T00:00:00.000Z";
    const beforeExpire = Date.parse("2026-11-30T12:00:00.000Z");
    const afterExpire = Date.parse("2026-12-01T00:00:01.000Z");

    const active = resolveEffectiveTraceLevel(
      { enabled: true, enabledAt, autoResetHours: 24 },
      undefined,
      beforeExpire
    );
    expect(active.level).toBe("full");
    expect(active.expired).toBe(false);
    expect(active.source).toBe("user_enabled");

    const expired = resolveEffectiveTraceLevel(
      { enabled: true, enabledAt, autoResetHours: 24 },
      undefined,
      afterExpire
    );
    expect(expired.level).toBe("summary");
    expect(expired.expired).toBe(true);
    expect(expired.source).toBe("auto_expired");

    const envForced = resolveEffectiveTraceLevel(
      { enabled: false },
      "full",
      afterExpire
    );
    expect(envForced.level).toBe("full");
    expect(envForced.source).toBe("env_override");
  });

  it("validates trace summaries, payloads, events and RPC schemas", () => {
    const run = TraceRunSummarySchema.parse({
      runId: "run_1",
      sessionId: "sess_1",
      traceLevel: "summary",
      status: "completed",
      userPromptPreview: "hello",
      startedAt: "2026-11-30T00:00:00.000Z",
      totalDurationMs: 1200,
      activeDurationMs: 1200,
      waitDurationMs: 0,
      llmCallCount: 2,
      llmDurationMs: 900,
      toolCallCount: 1,
      toolDurationMs: 250
    });
    const span = TraceSpanSummarySchema.parse({
      spanId: "spn_1",
      runId: "run_1",
      sessionId: "sess_1",
      seq: 1,
      kind: "llm",
      actor: "root",
      name: "Claude Sonnet",
      stepIndex: 1,
      startedAt: "2026-11-30T00:00:00.000Z",
      durationMs: 450,
      ttftMs: 120,
      status: "ok"
    });
    const payload = TraceSpanPayloadSchema.parse({
      kind: "llm",
      systemPrompt: "sys",
      messages: [{ index: 0, role: "user", content: "hi" }],
      tools: [{ name: "read_file" }],
      responseText: "ok"
    });
    expect(payload.kind).toBe("llm");

    const ev = HarnessEventEnvelopeSchema.parse({
      seq: 1,
      sessionId: "sess_1",
      runId: "run_1",
      timestamp: "2026-11-30T00:00:00.000Z",
      event: { type: "trace.run.updated", run }
    });
    expect(ev.event.type).toBe("trace.run.updated");

    expect(
      RpcMethodSchemas["trace.getRun"].result.parse({ run, spans: [span] }).spans
    ).toHaveLength(1);

    const settings = normalizeHarnessSettings({
      tracePolicy: { enabled: true, autoResetHours: 2 }
    });
    expect(HarnessSettingsSchema.parse(settings).tracePolicy?.autoResetHours).toBe(2);
  });
});
