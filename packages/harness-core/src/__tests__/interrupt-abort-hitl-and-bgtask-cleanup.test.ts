import { Command } from "@langchain/langgraph";
import type {
  HarnessEventEnvelope,
  IHarnessDriver,
  IShellDriver,
  ITraceRepository,
  TraceRunSummary,
  TraceSpanSummary
} from "@tracking-harness/protocol";
import { describe, expect, it, vi } from "vitest";
import { AgentRunExecutor } from "../engine/agent-run-executor.js";
import { SessionBackgroundTaskManager } from "../engine/background-task-manager.js";
import { SessionControlAndInterruptManager } from "../engine/session-control-and-interrupts.js";
import { SessionRuntimeState } from "../engine/session-runtime-state.js";
import { SettingsAndPolicyService } from "../engine/settings-and-policy-service.js";
import { HarnessEngine } from "../index.js";
import { SuperagentBackgroundJobManager } from "../superagent/background-jobs.js";
import {
  createInMemoryDriver,
  enableMockProviderAndModel,
  waitForStatus
} from "./helpers/harness-core-helpers.js";

function createInMemoryTraceRepo(): {
  repo: ITraceRepository;
  runs: Map<string, TraceRunSummary>;
} {
  const runs = new Map<string, TraceRunSummary>();
  const spans = new Map<string, TraceSpanSummary[]>();
  const repo: ITraceRepository = {
    upsertRun: async (run) => {
      runs.set(`${run.sessionId}:${run.runId}`, { ...run });
    },
    upsertSpan: async (span) => {
      const key = `${span.sessionId}:${span.runId}`;
      const list = spans.get(key) ?? [];
      const idx = list.findIndex((s) => s.spanId === span.spanId);
      if (idx >= 0) {
        list[idx] = { ...span };
      } else {
        list.push({ ...span });
      }
      spans.set(key, list);
    },
    listRunsBySession: async (sessionId) =>
      Array.from(runs.values()).filter((r) => r.sessionId === sessionId),
    getRunDetail: async (sessionId, runId) => {
      const run = runs.get(`${sessionId}:${runId}`);
      if (!run) return null;
      return { run, spans: spans.get(`${sessionId}:${runId}`) ?? [] };
    },
    getSpanPayload: async () => null,
    getStorageStats: async () => ({
      runCount: runs.size,
      spanCount: 0,
      fullSpanCount: 0,
      payloadBytes: 0,
      maxStorageBytes: 100 * 1024 * 1024
    }),
    prunePayloads: async () => ({ clearedSpans: 0, freedBytes: 0 })
  };
  return { repo, runs };
}

function createAbortObservableShellDriver(): {
  shell: IShellDriver;
  signals: AbortSignal[];
} {
  const signals: AbortSignal[] = [];
  const shell: IShellDriver = {
    id: "observable-shell",
    execute: (command, options = {}) =>
      new Promise((resolve) => {
        if (options.signal) {
          signals.push(options.signal);
        }
        if (options.signal?.aborted) {
          resolve({ output: "[Aborted]", exitCode: 130, truncated: false });
          return;
        }
        const onAbort = () => {
          resolve({ output: "[Aborted]", exitCode: 130, truncated: false });
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        if (command.includes("instant")) {
          options.signal?.removeEventListener("abort", onAbort);
          resolve({ output: "instant-ok", exitCode: 0, truncated: false });
        }
      })
  };
  return { shell, signals };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 6_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe("Issue #652: interrupt abort, restart HITL metadata persistence & background task cleanup", () => {
  it("aborts awaiting_approval and awaiting_clarification, finalizes tracers, returns to idle, and allows new messages", async () => {
    const baseDriver = createInMemoryDriver();
    const { repo: traceRepo } = createInMemoryTraceRepo();
    const driver: IHarnessDriver = {
      ...baseDriver,
      persistence: {
        ...baseDriver.persistence,
        traces: traceRepo
      }
    };
    const engine = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engine);

    // 1. awaiting_approval -> abortRun -> idle -> sendMessage
    const approvalSess = await engine.createSession({
      title: "Abort Approval Session",
      permissionMode: "manual"
    });
    await engine.sendMessage({
      sessionId: approvalSess.id,
      content: "[write:/guarded.txt] test"
    });
    await waitForStatus(engine, approvalSess.id, "awaiting_approval");
    expect(engine.getActivitySnapshot().pendingInterrupts).toBe(1);

    const abortApprovalRes = await engine.abortRun(approvalSess.id);
    expect(abortApprovalRes).toEqual({ aborted: true });
    expect(engine.getActivitySnapshot().pendingInterrupts).toBe(0);

    const afterApprovalAbort = await engine.getSessionDetail(approvalSess.id);
    expect(afterApprovalAbort.session.status).toBe("idle");
    expect(
      afterApprovalAbort.events.some(
        (e) =>
          e.event.type === "session.status" &&
          e.event.status === "idle" &&
          e.event.previousStatus === "awaiting_approval"
      )
    ).toBe(true);

    const approvalRuns = await traceRepo.listRunsBySession(approvalSess.id);
    expect(approvalRuns.some((r) => r.status === "aborted")).toBe(true);

    // 幂等：已切回 idle 后再次 abortRun 返回 false
    expect(await engine.abortRun(approvalSess.id)).toEqual({ aborted: false });

    // 解锁后可以继续发送新消息并顺利回到 idle
    await engine.sendMessage({
      sessionId: approvalSess.id,
      content: "继续普通对话"
    });
    await waitForStatus(engine, approvalSess.id, "idle");

    // 2. awaiting_clarification -> abortRun -> idle -> sendMessage
    const clarifySess = await engine.createSession({
      title: "Abort Clarification Session",
      permissionMode: "auto"
    });
    await engine.sendMessage({
      sessionId: clarifySess.id,
      content: "[clarify] 需要澄清"
    });
    await waitForStatus(engine, clarifySess.id, "awaiting_clarification");
    expect(engine.getActivitySnapshot().pendingInterrupts).toBe(1);

    const abortClarifyRes = await engine.abortRun(clarifySess.id);
    expect(abortClarifyRes).toEqual({ aborted: true });
    expect(engine.getActivitySnapshot().pendingInterrupts).toBe(0);

    const afterClarifyAbort = await engine.getSessionDetail(clarifySess.id);
    expect(afterClarifyAbort.session.status).toBe("idle");
    const clarifyRuns = await traceRepo.listRunsBySession(clarifySess.id);
    expect(clarifyRuns.some((r) => r.status === "aborted")).toBe(true);

    await engine.sendMessage({
      sessionId: clarifySess.id,
      content: "中止澄清后继续发送"
    });
    await waitForStatus(engine, clarifySess.id, "idle");
  });

  it("aborts awaiting_takeover after engine restart by restoring pending interrupt, releasing takeover VNC and returning to idle", async () => {
    const baseDriver = createInMemoryDriver();
    let takeoverActive = false;
    const endTakeoverCalls: Array<"resumed" | "aborted"> = [];
    const driver: IHarnessDriver = {
      ...baseDriver,
      browser: {
        ...baseDriver.browser!,
        isTakeoverActive: () => takeoverActive,
        beginTakeover: async () => {
          takeoverActive = true;
          return {
            leaseId: "lease_restart_652",
            vncUrl: "ws://localhost:6080/websockify",
            channel: "vnc"
          };
        },
        endTakeover: async (resolution) => {
          takeoverActive = false;
          endTakeoverCalls.push(resolution);
        }
      }
    };

    const engineBeforeRestart = new HarnessEngine({ driver });
    await enableMockProviderAndModel(engineBeforeRestart);

    const session = await engineBeforeRestart.createSession({
      title: "Restart Takeover Abort"
    });
    await engineBeforeRestart.sendMessage({
      sessionId: session.id,
      content: "[takeover] 触发接管后重启"
    });
    await waitForStatus(engineBeforeRestart, session.id, "awaiting_takeover");
    expect(takeoverActive).toBe(true);

    // 模拟进程重启：新建引擎实例共享同一持久化驱动，内存 pendingInterrupts 为空
    const engineAfterRestart = new HarnessEngine({ driver });
    expect(engineAfterRestart.getActivitySnapshot().pendingInterrupts).toBe(0);

    const abortRes = await engineAfterRestart.abortRun(session.id);
    expect(abortRes).toEqual({ aborted: true });
    expect(endTakeoverCalls).toEqual(["aborted"]);
    expect(takeoverActive).toBe(false);

    const detail = await engineAfterRestart.getSessionDetail(session.id);
    expect(detail.session.status).toBe("idle");
    expect(
      detail.events.some(
        (e) => e.event.type === "takeover.resolved" && e.event.resolution === "aborted"
      )
    ).toBe(true);

    // 确认重启中止后可以继续正常发消息
    await engineAfterRestart.sendMessage({
      sessionId: session.id,
      content: "重启中止接管后的新消息"
    });
    await waitForStatus(engineAfterRestart, session.id, "idle");
  });

  it("persists approvalSource, interruptIds and hitlToolCount across restart and sends accurate resumeApproval payloads", async () => {
    const driver = createInMemoryDriver();
    const settingsService1 = new SettingsAndPolicyService({
      driver,
      runtimeState: new SessionRuntimeState(driver)
    });
    const runtimeState1 = new SessionRuntimeState(driver);
    const controlManager1 = new SessionControlAndInterruptManager({
      driver,
      runtimeState: runtimeState1,
      settingsService: settingsService1
    });

    // 1. 标准 HITLRequest 多工具并行审批持久化与重启恢复
    const hitlSession = await driver.persistence.sessions.create({
      id: "sess_hitl_restart",
      title: "HITL Multi-Tool Restart",
      status: "running",
      permissionMode: "manual",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    await controlManager1.handleLangGraphInterrupt(
      hitlSession.id,
      "run_hitl_1",
      [
        {
          id: "int_hitl_main",
          value: {
            actionRequests: [
              { name: "execute", args: { command: "echo 1" }, description: "Run cmd 1" },
              { name: "write_file", args: { path: "/a.txt", content: "x" }, description: "Write a" }
            ],
            reviewConfigs: []
          }
        }
      ],
      {
        assistantMessageId: "msg_ast_hitl",
        activeSkillId: "skill_demo",
        emittedAiMessageIds: ["ai_1"]
      }
    );

    // 模拟进程重启：构造全新 runtimeState & controlManager
    const runtimeState2 = new SessionRuntimeState(driver);
    const settingsService2 = new SettingsAndPolicyService({
      driver,
      runtimeState: runtimeState2
    });
    const controlManager2 = new SessionControlAndInterruptManager({
      driver,
      runtimeState: runtimeState2,
      settingsService: settingsService2
    });

    const restoredHitl = await controlManager2.ensurePendingInterrupt(
      hitlSession.id,
      "approval",
      "int_hitl_main"
    );
    expect(restoredHitl.approvalSource).toBe("hitl");
    expect(restoredHitl.hitlToolCount).toBe(2);
    expect(restoredHitl.hitlToolNames).toEqual(["execute", "write_file"]);
    expect(restoredHitl.interruptIds).toEqual(["int_hitl_main"]);
    expect(restoredHitl.assistantMessageId).toBe("msg_ast_hitl");
    expect(restoredHitl.activeSkillId).toBe("skill_demo");
    expect(restoredHitl.emittedAiMessageIds).toEqual(["ai_1"]);

    // 验证重启后 resumeApproval 发出正确的 HITL decisions 数组载荷
    const capturedCommands: Command[] = [];
    const executor2 = new AgentRunExecutor({
      driver,
      runtimeState: runtimeState2,
      usageAndTraceService: {} as never,
      settingsService: settingsService2,
      modelService: {} as never,
      controlManager: controlManager2,
      agentBuilder: {} as never,
      sessionService: {} as never
    });
    vi.spyOn(executor2, "executeAgentGraph").mockImplementation(async (_sid, _rid, input) => {
      if (input instanceof Command) {
        capturedCommands.push(input);
      }
    });

    // 清空内存缓存强迫 resumeApproval 走 ensurePendingInterrupt 冷恢复
    controlManager2.deletePendingInterrupt(hitlSession.id);
    // 重新写入持久化记录模拟刚重启状态
    await controlManager1.handleLangGraphInterrupt(hitlSession.id, "run_hitl_2", [
      {
        id: "int_hitl_edit",
        value: {
          actionRequests: [
            { name: "execute", args: { command: "ls" }, description: "Run ls" },
            { name: "write_file", args: { path: "/b.txt", content: "y" }, description: "Write b" }
          ],
          reviewConfigs: []
        }
      }
    ]);

    await executor2.resumeApproval({
      sessionId: hitlSession.id,
      interruptId: "int_hitl_edit",
      decision: "edit",
      editedArgs: { command: "ls -la" }
    });

    expect(capturedCommands).toHaveLength(1);
    expect(capturedCommands[0]!.resume).toEqual({
      decisions: [
        { type: "edit", editedAction: { name: "execute", args: { command: "ls -la" } } },
        { type: "edit", editedAction: { name: "write_file", args: { command: "ls -la" } } }
      ]
    });

    // 恢复后 kvStore 中的挂起中断记录应已清理
    const kvAfterHitl = await driver.persistence.kvStore.get(
      ["engine", "pending_interrupt_v1"],
      hitlSession.id
    );
    expect(kvAfterHitl).toBeNull();

    // 2. Custom 多工具并行审批持久化与重启恢复
    const customSession = await driver.persistence.sessions.create({
      id: "sess_custom_multi_restart",
      title: "Custom Multi-Tool Restart",
      status: "running",
      permissionMode: "manual",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    await controlManager1.handleLangGraphInterrupt(customSession.id, "run_custom_1", [
      {
        id: "int_custom_1",
        value: {
          kind: "tool_approval",
          toolName: "execute",
          args: { command: "echo 1" },
          description: "Approve execute 1",
          riskSource: "mode_policy",
          canAllowForSession: true
        }
      },
      {
        id: "int_custom_2",
        value: {
          kind: "tool_approval",
          toolName: "write_file",
          args: { path: "/c.txt" },
          description: "Approve write_file 2",
          riskSource: "mode_policy",
          canAllowForSession: true
        }
      }
    ]);

    const runtimeState3 = new SessionRuntimeState(driver);
    const settingsService3 = new SettingsAndPolicyService({
      driver,
      runtimeState: runtimeState3
    });
    const controlManager3 = new SessionControlAndInterruptManager({
      driver,
      runtimeState: runtimeState3,
      settingsService: settingsService3
    });
    const executor3 = new AgentRunExecutor({
      driver,
      runtimeState: runtimeState3,
      usageAndTraceService: {} as never,
      settingsService: settingsService3,
      modelService: {} as never,
      controlManager: controlManager3,
      agentBuilder: {} as never,
      sessionService: {} as never
    });
    const customCommands: Command[] = [];
    vi.spyOn(executor3, "executeAgentGraph").mockImplementation(async (_sid, _rid, input) => {
      if (input instanceof Command) {
        customCommands.push(input);
      }
    });

    await executor3.resumeApproval({
      sessionId: customSession.id,
      interruptId: "int_custom_1",
      decision: "approve",
      rememberForSession: true
    });

    expect(customCommands).toHaveLength(1);
    expect(customCommands[0]!.resume).toEqual({
      int_custom_1: { decision: "approve", rememberForSession: true },
      int_custom_2: { decision: "approve", rememberForSession: true }
    });
  });

  it("stops all active background tasks and child processes on deleteSession and purgeEphemeralSessions without blocking waitForIdle", async () => {
    const baseDriver = createInMemoryDriver();
    const { shell, signals } = createAbortObservableShellDriver();
    const driver: IHarnessDriver = {
      ...baseDriver,
      shell
    };
    const engine = new HarnessEngine({ driver });
    try {
      await enableMockProviderAndModel(engine);

      // 1. deleteSession 显式停止后台进程并解除 waitForIdle 阻塞
      const regularSess = await engine.createSession({
        title: "Delete Stops BgTask",
        permissionMode: "bypass_permissions"
      });
      await engine.sendMessage({
        sessionId: regularSess.id,
        content: `[bg-shell:sleep 999]`
      });
      await waitUntil(() => engine.listBackgroundTasks(regularSess.id).length === 1);
      await waitUntil(() => signals.length >= 1);
      const regularSignal = signals[signals.length - 1]!;
      expect(regularSignal.aborted).toBe(false);
      expect(engine.getActivitySnapshot().activeBackgroundTasks).toBe(1);
      expect(engine.hasInFlightExecution()).toBe(true);

      const deleteRes = await engine.deleteSession(regularSess.id);
      expect(deleteRes.deleted).toBe(true);
      expect(regularSignal.aborted).toBe(true);
      expect(engine.getActivitySnapshot().activeBackgroundTasks).toBe(0);
      expect(engine.hasInFlightExecution()).toBe(false);
      expect(await engine.waitForIdle(500)).toBe(true);

      // 2. purgeEphemeralSessions 同样显式停止临时会话的后台进程
      const ephemeralSess = await engine.createSession({
        title: "Ephemeral BgTask",
        permissionMode: "bypass_permissions",
        isEphemeral: true
      });
      await engine.sendMessage({
        sessionId: ephemeralSess.id,
        content: `[bg-shell:sleep 888]`
      });
      await waitUntil(() => engine.listBackgroundTasks(ephemeralSess.id).length === 1);
      await waitUntil(() => signals.length >= 2);
      const ephemeralSignal = signals[signals.length - 1]!;
      expect(ephemeralSignal.aborted).toBe(false);
      expect(engine.getActivitySnapshot().activeBackgroundTasks).toBe(1);

      const purgedCount = await engine.purgeEphemeralSessions();
      expect(purgedCount).toBeGreaterThanOrEqual(1);
      expect(ephemeralSignal.aborted).toBe(true);
      expect(engine.getActivitySnapshot().activeBackgroundTasks).toBe(0);
      expect(engine.hasInFlightExecution()).toBe(false);
      expect(await engine.waitForIdle(500)).toBe(true);
    } finally {
      await engine.disposeBackgroundTasks();
      await driver.close();
    }
  });

  it("aborts already-spawned child process when promoteToBackground exceeds concurrency limit", async () => {
    const baseDriver = createInMemoryDriver();
    const { shell, signals } = createAbortObservableShellDriver();
    const driver: IHarnessDriver = {
      ...baseDriver,
      shell
    };
    const emitted: HarnessEventEnvelope["event"][] = [];
    const manager = new SessionBackgroundTaskManager({
      driver,
      maxRunningPerSession: 2,
      emitEvent: async (_sid, _rid, ev) => {
        emitted.push(ev);
      }
    });

    try {
      // 先占用 1/2 并发槽
      const bg1 = await manager.executeOrStartShellTask({
        sessionId: "sess_limit",
        command: "daemon-1",
        cwd: "/workspace",
        runInBackground: true
      });
      expect(bg1.mode).toBe("background");
      expect(manager.getActiveTaskCount()).toBe(1);

      // 启动一个混合等待命令（此时仅 1/2，允许先拉起子进程并等待 200ms 晋升）
      const disposeSpy = vi.fn(async () => {});
      let slowSignal: AbortSignal | undefined;
      const slowPromise = manager.executeOrStartShellTask({
        sessionId: "sess_limit",
        command: "slow-promote-overflow",
        cwd: "/workspace",
        waitMs: 200,
        prepareShell: async () => ({
          shellDriver: {
            id: "slow-spy-shell",
            execute: (_cmd, opts = {}) =>
              new Promise((resolve) => {
                slowSignal = opts.signal;
                opts.signal?.addEventListener(
                  "abort",
                  () => resolve({ output: "[Aborted]", exitCode: 130, truncated: false }),
                  { once: true }
                );
              })
          },
          dispose: disposeSpy
        })
      });

      // 等待慢命令子进程实际启动后，在 200ms 晋升前把并发槽填满到 2/2
      await waitUntil(() => slowSignal !== undefined, 2_000);
      expect(slowSignal!.aborted).toBe(false);

      const bg2 = await manager.executeOrStartShellTask({
        sessionId: "sess_limit",
        command: "daemon-2",
        cwd: "/workspace",
        runInBackground: true
      });
      expect(bg2.mode).toBe("background");
      expect(manager.getActiveTaskCount()).toBe(2);

      // 200ms 到期尝试晋升时达到上限抛错，且必须立即 abort 已启动的孤儿进程并释放 shell 资源
      await expect(slowPromise).rejects.toThrow(/上限/);
      expect(slowSignal!.aborted).toBe(true);
      await waitUntil(() => disposeSpy.mock.calls.length === 1, 2_000);
      expect(manager.getActiveTaskCount()).toBe(2);
      expect(signals.length).toBeGreaterThanOrEqual(2);
    } finally {
      await manager.disposeAll();
      await driver.close();
    }
  });

  it("triggers params.onComplete exactly once when Bot background subagent times out and suppresses onComplete on manual stop", async () => {
    const driver = createInMemoryDriver();
    const bgJobs = new SuperagentBackgroundJobManager();

    // 1. 子代理超时且响应 AbortSignal 抛错 -> 触发 onComplete 恰好 1 次，唤醒 settling Worker
    const timeoutCompletions: Array<{ status: string; messageText: string; error?: string }> = [];
    let abortObserved = false;
    const job1 = bgJobs.startSubagentJob({
      sessionId: "bot_worker_1",
      workDirRelative: "/work/t1",
      description: "长耗时调查子任务",
      prompt: "调查根因",
      driver,
      timeoutMs: 40,
      runSubagent: async (_prompt, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              abortObserved = true;
              reject(new Error("AbortError"));
            },
            { once: true }
          );
        }),
      onComplete: (completion) => {
        timeoutCompletions.push({
          status: completion.job.status,
          messageText: completion.messageText,
          error: completion.job.error
        });
      }
    });

    await waitUntil(() => timeoutCompletions.length >= 1, 2_000);
    // 再等片刻确认不会因为 catch 分支重复触发第二次 onComplete
    await new Promise((r) => setTimeout(r, 60));

    expect(abortObserved).toBe(true);
    expect(timeoutCompletions).toHaveLength(1);
    expect(timeoutCompletions[0]!.status).toBe("stopped");
    expect(timeoutCompletions[0]!.error).toContain("超时");
    const parsed1 = JSON.parse(timeoutCompletions[0]!.messageText) as Record<string, unknown>;
    expect(parsed1).toMatchObject({
      kind: "background_job_completed",
      job_id: job1.jobId,
      job_kind: "subagent",
      status: "stopped",
      timed_out: true
    });
    expect(bgJobs.hasRunningJobs("bot_worker_1")).toBe(false);

    // 2. 子代理超时且完全忽略 AbortSignal（永不 settle）-> 依然能准时触发 onComplete 唤醒 Worker
    const hungCompletions: number[] = [];
    bgJobs.startSubagentJob({
      sessionId: "bot_worker_2",
      workDirRelative: "/work/t2",
      description: "无响应子任务",
      prompt: "卡死任务",
      driver,
      timeoutMs: 40,
      runSubagent: () => new Promise<string>(() => {}),
      onComplete: () => {
        hungCompletions.push(1);
      }
    });
    await waitUntil(() => hungCompletions.length === 1, 2_000);
    await new Promise((r) => setTimeout(r, 50));
    expect(hungCompletions).toHaveLength(1);
    expect(bgJobs.hasRunningJobs("bot_worker_2")).toBe(false);

    // 3. 调用方显式 stopJob / stopAllJobs 停止子代理 -> 不触发 onComplete
    const manualStopCompletions: number[] = [];
    const job3 = bgJobs.startSubagentJob({
      sessionId: "bot_worker_3",
      workDirRelative: "/work/t3",
      description: "手动停止子任务",
      prompt: "测试手动停止",
      driver,
      timeoutMs: 5_000,
      runSubagent: (_prompt, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
      onComplete: () => {
        manualStopCompletions.push(1);
      }
    });
    const stopRes = bgJobs.stopJob("bot_worker_3", job3.jobId);
    expect(stopRes).toEqual({ stopped: true, status: "stopped" });
    await new Promise((r) => setTimeout(r, 60));
    expect(manualStopCompletions).toHaveLength(0);
    expect(bgJobs.hasRunningJobs("bot_worker_3")).toBe(false);
  });
});
