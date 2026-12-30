import { describe, expect, it, vi } from "vitest";
import { HarnessEngine } from "../engine/harness-engine.js";
import { createInMemoryDriver } from "./helpers/harness-core-helpers.js";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("Issue #838: 会话已持久化为 running 时启动窗口内 session.abort 必须生效", () => {
  it("session.status: running 事件写入被暂缓时，abortRun 返回 aborted: true 且放行后不再启动模型或产出 message.completed", async () => {
    const driver = createInMemoryDriver();
    const engine = new HarnessEngine({ driver });
    await engine.updateSettings({
      activeModelId: "mock-default",
      models: [
        {
          id: "mock-default",
          label: "Mock Model",
          provider: "mock",
          model: "mock-default",
          enabled: true,
          reasoningEffort: "high",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModels: []
        }
      ]
    });

    const session = await engine.createSession({
      title: "启动窗口中止测试",
      modelId: "mock-default",
      permissionMode: "auto"
    });

    const originalAppend = driver.persistence.events.append.bind(driver.persistence.events);
    const runningEventBlocked = createDeferred<void>();
    const releaseRunningEvent = createDeferred<void>();
    let interceptedRunningEvent = false;

    driver.persistence.events.append = async (sessionId, runId, event) => {
      if (
        !interceptedRunningEvent &&
        sessionId === session.id &&
        event.type === "session.status" &&
        event.status === "running"
      ) {
        interceptedRunningEvent = true;
        runningEventBlocked.resolve();
        await releaseRunningEvent.promise;
      }
      return await originalAppend(sessionId, runId, event);
    };

    const runExecutor = (
      engine as unknown as {
        runExecutor: {
          executeAgentGraph: (...args: unknown[]) => Promise<void>;
        };
      }
    ).runExecutor;
    const executeGraphSpy = vi.spyOn(runExecutor, "executeAgentGraph");

    // 1. 发起普通对话，等待进入 running 持久化后、session.status: running 事件写入挂起
    const sendPromise = engine.sendMessage({
      sessionId: session.id,
      content: "测试启动窗口内中止"
    });
    await runningEventBlocked.promise;

    // 2. 此时持久化会话已对外暴露为 running，立即调用 abortRun 必须成功中止且不死锁
    const persisted = await driver.persistence.sessions.get(session.id);
    expect(persisted?.status).toBe("running");

    const abortRes = await engine.abortRun(session.id);
    expect(abortRes).toEqual({ aborted: true });

    // 3. 放行事件写入，等待 sendMessage 与引擎完全空闲
    releaseRunningEvent.resolve();
    const sendRes = await sendPromise;
    expect(sendRes.accepted).toBe(true);
    expect(await engine.waitForIdle(5_000)).toBe(true);

    // 4. 验证未启动模型执行，且该 runId 不产生任何 message.completed 事件
    expect(executeGraphSpy).not.toHaveBeenCalled();

    const finalSession = await driver.persistence.sessions.get(session.id);
    expect(finalSession?.status).toBe("paused");

    const events = await driver.persistence.events.readAfter(session.id, 0);
    const completedForRun = events.filter(
      (e) => e.runId === sendRes.runId && e.event.type === "message.completed"
    );
    expect(completedForRun).toHaveLength(0);
  });
});
