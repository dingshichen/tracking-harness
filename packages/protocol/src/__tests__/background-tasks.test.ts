import { describe, expect, it } from "vitest";
import {
  BackgroundTaskOutputPageSchema,
  BackgroundTaskRecordSchema,
  HarnessEventSchema,
  resolveToolPermissionDecision,
  RpcMethodSchemas,
  SandboxRuntimeStatusSchema
} from "../index.js";

describe("background tasks protocol contracts", () => {
  it("validates background_task.* event schemas", () => {
    const task = BackgroundTaskRecordSchema.parse({
      taskId: "bgt_1",
      sessionId: "sess_1",
      kind: "shell",
      label: "运行单测",
      command: "pnpm test",
      toolCallId: "tc_1",
      autoBackgrounded: false,
      status: "running",
      startedAt: "2026-12-19T05:00:00.000Z",
      totalOutputChars: 0,
      logAvailable: true
    });

    expect(
      HarnessEventSchema.parse({
        type: "background_task.started",
        task
      }).type
    ).toBe("background_task.started");

    expect(
      HarnessEventSchema.parse({
        type: "background_task.updated",
        taskId: "bgt_1",
        latestLine: "PASS src/index.test.ts",
        stepCount: 2,
        totalOutputChars: 512,
        truncatedInStream: false
      }).type
    ).toBe("background_task.updated");

    expect(
      HarnessEventSchema.parse({
        type: "background_task.output",
        taskId: "bgt_1",
        stream: "stdout",
        chunk: "hello\n",
        totalOutputChars: 6
      }).type
    ).toBe("background_task.output");

    expect(
      HarnessEventSchema.parse({
        type: "background_task.completed",
        task: {
          ...task,
          status: "completed",
          exitCode: 0,
          endedAt: "2026-12-19T05:00:05.000Z",
          durationMs: 5000
        },
        stoppedByUser: false
      }).type
    ).toBe("background_task.completed");
  });

  it("validates backgroundTask.* RPC schemas and SandboxRuntimeStatus backwards compatibility", () => {
    expect(
      RpcMethodSchemas["backgroundTask.list"].params.parse({ sessionId: "sess_1" })
    ).toEqual({ sessionId: "sess_1" });

    expect(
      RpcMethodSchemas["backgroundTask.readOutput"].params.parse({
        sessionId: "sess_1",
        taskId: "bgt_1",
        tailChars: 4096
      })
    ).toEqual({ sessionId: "sess_1", taskId: "bgt_1", tailChars: 4096 });

    expect(
      BackgroundTaskOutputPageSchema.parse({
        taskId: "bgt_1",
        content: "ok\n",
        totalChars: 3,
        startOffset: 0,
        endOffset: 3,
        availableStartOffset: 0,
        hasMore: false,
        status: "completed"
      }).totalChars
    ).toBe(3);

    expect(
      BackgroundTaskOutputPageSchema.parse({
        taskId: "bgt_2",
        content: "tail\n",
        totalChars: 1_048_585,
        startOffset: 9,
        endOffset: 14,
        availableStartOffset: 9,
        hasMore: true,
        status: "unknown"
      })
    ).toMatchObject({
      availableStartOffset: 9,
      status: "unknown"
    });

    expect(
      RpcMethodSchemas["backgroundTask.stop"].params.parse({
        sessionId: "sess_1",
        taskId: "bgt_1"
      })
    ).toEqual({ sessionId: "sess_1", taskId: "bgt_1" });

    expect(
      RpcMethodSchemas["backgroundTask.stopAll"].params.parse({ sessionId: "sess_1" })
    ).toEqual({ sessionId: "sess_1" });

    // 旧沙箱未返回 activeBackgroundTasks 时兼容通过
    const legacyStatus = SandboxRuntimeStatusSchema.parse({
      ok: true,
      draining: false,
      busy: false,
      activeRuns: 0,
      startingRuns: 0,
      activeBotInvocations: 0,
      pendingInterrupts: 0,
      activePtys: 0,
      activeSseStreams: 0,
      activeWsConnections: 0,
      startedAt: "2026-12-19T05:00:00.000Z",
      uptimeSec: 12
    });
    expect(legacyStatus.activeBackgroundTasks).toBe(0);
  });

  it("keeps execute under permission gates while allowing bg_output/bg_list/bg_stop unless denied", () => {
    expect(resolveToolPermissionDecision("execute", "manual").decision).toBe("ask");
    expect(resolveToolPermissionDecision("execute", "plan").decision).toBe("ask");
    expect(resolveToolPermissionDecision("bg_list", "manual").decision).toBe("allow");
    expect(resolveToolPermissionDecision("bg_output", "plan").decision).toBe("allow");
    expect(resolveToolPermissionDecision("bg_stop", "manual").decision).toBe("allow");
    expect(resolveToolPermissionDecision("bg_output", "auto", null, ["bg_output"]).decision).toBe(
      "deny"
    );
    expect(
      resolveToolPermissionDecision("bg_subagent", "auto", { deny: ["bg_subagent"] }).decision
    ).toBe("deny");
  });
});
