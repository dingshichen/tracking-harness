import { afterEach, describe, expect, it } from "vitest";
import type { HarnessSettings, RoutineDefinition } from "@tracking-harness/protocol";
import { HarnessEngine } from "../index.js";
import { SteeringMailbox } from "../middleware/steering.js";
import type { BackgroundTaskCompletionEvent } from "../engine/background-task-manager.js";
import type { SessionRuntimeState } from "../engine/session-runtime-state.js";
import type { AgentRunExecutor } from "../engine/agent-run-executor.js";
import {
  createInMemoryDriver,
  enableMockProviderAndModel,
  waitForStatus
} from "./helpers/harness-core-helpers.js";

let sseSeq = 0;

function createSseChatResponse(content: string): Response {
  const completionId = `chatcmpl-825-827-${++sseSeq}`;
  const chunks = [
    `data: ${JSON.stringify({
      id: completionId,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }]
    })}\n\n`,
    `data: ${JSON.stringify({
      id: completionId,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 }
    })}\n\n`,
    "data: [DONE]\n\n"
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

function makeOpenAiSettings(modelId = "prov-openai::gpt-5-mini"): Partial<HarnessSettings> {
  return {
    activeModelId: modelId,
    providers: [
      {
        id: "prov-openai",
        name: "Mock OpenAI",
        type: "openai",
        enabled: true,
        baseUrl: "http://127.0.0.1:19991/v1",
        apiKey: "sk-test-825-827"
      }
    ],
    models: [
      {
        id: modelId,
        providerId: "prov-openai",
        provider: "openai",
        model: "gpt-5-mini",
        label: "GPT-5 Mini",
        enabled: true,
        supportsVision: false,
        reasoningEffort: "medium",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
        temperature: 0.2,
        fallbackModels: []
      }
    ]
  };
}

function makeRoutine(overrides?: Partial<RoutineDefinition>): RoutineDefinition {
  return {
    id: overrides?.id ?? "rtn-local-1",
    name: overrides?.name ?? "本地巡检任务",
    prompt: overrides?.prompt ?? "请执行每日构建巡检",
    workspaceId: overrides?.workspaceId ?? "default",
    enabled: overrides?.enabled ?? true,
    webhookEnabled: overrides?.webhookEnabled ?? false,
    lastStatus: overrides?.lastStatus ?? "idle",
    ...(overrides?.lastRunAt ? { lastRunAt: overrides.lastRunAt } : {})
  };
}

function getEngineInternals(engine: HarnessEngine): {
  runExecutor: AgentRunExecutor;
  runtimeState: SessionRuntimeState;
} {
  return engine as unknown as {
    runExecutor: AgentRunExecutor;
    runtimeState: SessionRuntimeState;
  };
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("本地例行任务终态回写 (#825) 与后台唤醒插话保留 (#827)", () => {
  const engines: HarnessEngine[] = [];

  afterEach(async () => {
    for (const eng of engines.splice(0)) {
      await eng.disposeBackgroundTasks().catch(() => {});
    }
  });

  it("#825 本地例行任务执行成功后将 lastStatus 从 running 回写为 success", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    engines.push(engine);
    await enableMockProviderAndModel(engine);

    const routine = makeRoutine({ id: "rtn-success-1", name: "成功巡检" });
    await driver.persistence.routines.upsert(routine);

    const { sessionId } = await engine.triggerRoutine(routine, "manual");
    await waitForStatus(engine, sessionId, "idle");

    const events = await driver.persistence.events.readAfter(sessionId, 0);
    expect(events.some((e) => e.event.type === "message.completed")).toBe(true);

    const listed = await driver.persistence.routines.list();
    const updated = listed.find((r) => r.id === routine.id);
    expect(updated?.lastStatus).toBe("success");
    expect(updated?.lastRunAt).toBeTruthy();
  });

  it("#825 本地例行任务模型调用失败后将 lastStatus 回写为 error", async () => {
    const driver = createInMemoryDriver();
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({ error: { type: "invalid_request_error", message: "Model rejected request" } }),
        {
          status: 400,
          headers: { "content-type": "application/json" }
        }
      );

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl }
    });
    engines.push(engine);
    await engine.updateSettings(makeOpenAiSettings());

    const routine = makeRoutine({ id: "rtn-error-1", name: "失败巡检" });
    await driver.persistence.routines.upsert(routine);

    const { sessionId } = await engine.triggerRoutine(routine, "manual");
    await waitForStatus(engine, sessionId, "error");

    const updated = await driver.persistence.routines.get(routine.id);
    expect(updated?.lastStatus).toBe("error");
  });

  it("#825 旧一次例行任务晚于新一次运行收尾时，不会覆盖更新一次运行的状态", async () => {
    const driver = createInMemoryDriver();
    let callIndex = 0;
    const firstRunControl: {
      release: ((ok: boolean) => void) | null;
      notifyEntered: (() => void) | null;
    } = {
      release: null,
      notifyEntered: null
    };
    const firstRunEntered = new Promise<void>((resolve) => {
      firstRunControl.notifyEntered = resolve;
    });

    const fetchImpl: typeof fetch = async () => {
      callIndex += 1;
      if (callIndex === 1) {
        firstRunControl.notifyEntered?.();
        const ok = await new Promise<boolean>((resolve) => {
          firstRunControl.release = resolve;
        });
        if (!ok) {
          return new Response(
            JSON.stringify({ error: { type: "invalid_request_error", message: "Old run late failure" } }),
            {
              status: 400,
              headers: { "content-type": "application/json" }
            }
          );
        }
        return createSseChatResponse("旧运行延迟完成");
      }
      return createSseChatResponse("新运行快速完成");
    };

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl }
    });
    engines.push(engine);
    await engine.updateSettings(makeOpenAiSettings());

    const routine = makeRoutine({ id: "rtn-race-1", name: "防乱序覆盖任务" });
    await driver.persistence.routines.upsert(routine);

    // 触发第 1 次运行（挂起在模型响应前）
    const run1 = await engine.triggerRoutine(routine, "manual");
    await firstRunEntered;
    expect((await driver.persistence.routines.get(routine.id))?.lastStatus).toBe("running");

    // 触发第 2 次运行（快速完成，将状态更新为 success）
    const run2 = await engine.triggerRoutine(routine, "manual");
    await waitForStatus(engine, run2.sessionId, "idle");
    expect((await driver.persistence.routines.get(routine.id))?.lastStatus).toBe("success");

    // 现在释放第 1 次运行，让它以失败结束，验证它不会把最新状态改回 error
    firstRunControl.release?.(false);
    await waitForStatus(engine, run1.sessionId, "error");
    expect((await driver.persistence.routines.get(routine.id))?.lastStatus).toBe("success");
  });

  it("#825 运行期间被删除的例行任务在回合结束时不会被重新写回", async () => {
    const driver = createInMemoryDriver();
    const runControl: {
      release: (() => void) | null;
      notifyEntered: (() => void) | null;
    } = {
      release: null,
      notifyEntered: null
    };
    const entered = new Promise<void>((resolve) => {
      runControl.notifyEntered = resolve;
    });

    const fetchImpl: typeof fetch = async () => {
      runControl.notifyEntered?.();
      await new Promise<void>((resolve) => {
        runControl.release = resolve;
      });
      return createSseChatResponse("已完成");
    };

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl }
    });
    engines.push(engine);
    await engine.updateSettings(makeOpenAiSettings());

    const routine = makeRoutine({ id: "rtn-deleted-1", name: "中途删除任务" });
    await driver.persistence.routines.upsert(routine);

    const { sessionId } = await engine.triggerRoutine(routine, "manual");
    await entered;
    await driver.persistence.routines.delete(routine.id);

    runControl.release?.();
    await waitForStatus(engine, sessionId, "idle");
    expect(await driver.persistence.routines.get(routine.id)).toBeNull();
  });

  it("#827 SteeringMailbox.drainMatching 仅取出匹配项并原序保留用户插话", () => {
    const mailbox = new SteeringMailbox();
    mailbox.enqueue("s1", { steerId: "steer_u1", content: "先检查类型" });
    mailbox.enqueue("s1", {
      steerId: "bg_done_t1",
      content: "后台任务已完成",
      source: "superagent",
      rawMessage: true
    });
    mailbox.enqueue("s1", { steerId: "steer_u2", content: "再补充单测" });

    const bgOnly = mailbox.drainMatching("s1", (item) => item.steerId.startsWith("bg_done_"));
    expect(bgOnly.map((i) => i.steerId)).toEqual(["bg_done_t1"]);
    expect(mailbox.hasPendingStepMatching("s1", (item) => item.steerId.startsWith("bg_done_"))).toBe(
      false
    );
    expect(mailbox.has("s1", "steer_u1")).toBe(true);
    expect(mailbox.has("s1", "steer_u2")).toBe(true);

    const remaining = mailbox.drain("s1");
    expect(remaining.map((i) => i.steerId)).toEqual(["steer_u1", "steer_u2"]);
  });

  it("#827 空闲会话先入队用户插话再触发后台任务自动唤醒时，插话不被吞掉且准确发射一次 steer.accepted", async () => {
    const driver = createInMemoryDriver();
    const seenPayloads: string[] = [];

    const fetchImpl: typeof fetch = async (_url, init) => {
      seenPayloads.push(typeof init?.body === "string" ? init.body : "");
      return createSseChatResponse("已结合后台结果与用户插话处理完毕");
    };

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl }
    });
    engines.push(engine);
    await engine.updateSettings(makeOpenAiSettings());

    const session = await engine.createSession({ title: "后台唤醒保留插话" });
    const steerRes = await engine.steerTurn(session.id, "请顺便核对构建产物");
    expect(steerRes.queued).toBe(true);

    const { runExecutor, runtimeState } = getEngineInternals(engine);
    const completion: BackgroundTaskCompletionEvent = {
      sessionId: session.id,
      task: {
        taskId: "bgtask_827_1",
        sessionId: session.id,
        kind: "shell",
        label: "npm test",
        command: "npm test",
        status: "completed",
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        exitCode: 0
      },
      stoppedByUser: false,
      notificationText: "[后台任务已完成] bgtask_827_1: all tests green"
    };
    runExecutor.handleBackgroundTaskCompletion(completion);

    // 等待自动唤醒触发并完整执行结束
    await waitForCondition(async () => {
      const events = await driver.persistence.events.readAfter(session.id, 0);
      const sess = await driver.persistence.sessions.get(session.id);
      return (
        sess?.status === "idle" &&
        events.some((e) => e.event.type === "message.completed")
      );
    }, 5000);

    const events = await driver.persistence.events.readAfter(session.id, 0);
    const acceptedSteers = events.filter(
      (e) => e.event.type === "steer.accepted" && e.event.steerId === steerRes.steerId
    );
    expect(acceptedSteers).toHaveLength(1);
    expect(runtimeState.steeringMailbox.has(session.id, steerRes.steerId)).toBe(false);
    expect(seenPayloads.some((body) => body.includes("请顺便核对构建产物"))).toBe(true);
    expect(seenPayloads.some((body) => body.includes("bgtask_827_1"))).toBe(true);
  });

  it("#827 自动唤醒与用户正常发起回合交错时，用户插话最多被消费一次且两项输入均不丢失", async () => {
    const driver = createInMemoryDriver();
    const seenBodies: string[] = [];

    const fetchImpl: typeof fetch = async (_url, init) => {
      seenBodies.push(typeof init?.body === "string" ? init.body : "");
      return createSseChatResponse("本轮处理完成");
    };

    const engine = new HarnessEngine({
      driver,
      modelFactoryOptions: { fetchImpl }
    });
    engines.push(engine);
    await engine.updateSettings(makeOpenAiSettings());

    const session = await engine.createSession({ title: "自动唤醒与普通回合交错" });
    const steerRes = await engine.steerTurn(session.id, "关键插话：保留兼容性");
    expect(steerRes.queued).toBe(true);

    const { runExecutor } = getEngineInternals(engine);
    // 先触发后台完成（进入 250ms 防抖窗口）
    runExecutor.handleBackgroundTaskCompletion({
      sessionId: session.id,
      task: {
        taskId: "bgtask_827_race",
        sessionId: session.id,
        kind: "shell",
        label: "lint",
        command: "pnpm lint",
        status: "completed",
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        exitCode: 0
      },
      stoppedByUser: false,
      notificationText: "[后台任务已完成] bgtask_827_race: lint passed"
    });

    // 在防抖窗口内，用户立即发起正常对话回合
    await engine.sendMessage({
      sessionId: session.id,
      content: "请总结当前进展"
    });

    // 等待普通回合以及随后的自动唤醒回合全部执行完毕
    await waitForCondition(async () => {
      const events = await driver.persistence.events.readAfter(session.id, 0);
      const completedCount = events.filter((e) => e.event.type === "message.completed").length;
      const sess = await driver.persistence.sessions.get(session.id);
      return sess?.status === "idle" && completedCount >= 2;
    }, 6000);

    const events = await driver.persistence.events.readAfter(session.id, 0);
    const acceptedSteers = events.filter(
      (e) => e.event.type === "steer.accepted" && e.event.steerId === steerRes.steerId
    );
    // 关键断言：无论交错顺序如何，用户插话恰好消费一次，不会重复消费也不会被吞
    expect(acceptedSteers).toHaveLength(1);
    expect(seenBodies.some((body) => body.includes("关键插话：保留兼容性"))).toBe(true);
    expect(seenBodies.some((body) => body.includes("bgtask_827_race"))).toBe(true);
  });
});
