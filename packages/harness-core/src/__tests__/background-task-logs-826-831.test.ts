/**
 * 后台任务日志重启终态恢复（Issue #826）与内存回退滚动游标（Issue #831）回归测试。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { IHarnessDriver, IShellDriver } from "@tracking-harness/protocol";
import { SessionBackgroundTaskManager } from "../engine/background-task-manager.js";
import { createInMemoryDriver } from "./helpers/harness-core-helpers.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "th-bg-logs-826-831-"));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function createStubShellDriver(
  dataDir: string | undefined,
  executeImpl: IShellDriver["execute"]
): IHarnessDriver {
  const base = createInMemoryDriver();
  return {
    ...base,
    shell: {
      id: "stub-shell-826",
      execute: executeImpl
    },
    env: {
      ...base.env,
      getDataDir: dataDir ? () => dataDir : undefined
    }
  };
}

describe("Issue #826: 重启后读取后台任务历史日志恢复持久化任务的真实终态", () => {
  it("分别恢复 failed、stopped、completed 终态，并在状态不可恢复时明确返回 unknown", async () => {
    const dataDir = await makeTempDataDir();
    const sessionId = "sess_restart_826";

    let mode: "fail" | "stop" | "ok" = "fail";
    let releaseStoppable: (() => void) | null = null;

    const driver = createStubShellDriver(dataDir, async (_command, options = {}) => {
      if (mode === "fail") {
        options.onOutput?.("stdout", "fatal error line\n");
        return { output: "fatal error line\n", exitCode: 7, truncated: false };
      }
      if (mode === "ok") {
        options.onOutput?.("stdout", "all good\n");
        return { output: "all good\n", exitCode: 0, truncated: false };
      }
      options.onOutput?.("stdout", "running before stop\n");
      await new Promise<void>((resolve) => {
        releaseStoppable = resolve;
        options.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { output: "running before stop\n", exitCode: 130, truncated: false };
    });

    const emitToPersistence = async (
      sid: string,
      runId: string,
      event: Parameters<IHarnessDriver["persistence"]["events"]["append"]>[2]
    ) => driver.persistence.events.append(sid, runId, event);

    const manager1 = new SessionBackgroundTaskManager({
      driver,
      emitEvent: emitToPersistence
    });

    // 1. 失败任务（退出码 7）
    mode = "fail";
    const failStart = await manager1.executeOrStartShellTask({
      sessionId,
      command: "exit 7",
      cwd: "/",
      runInBackground: true
    });
    expect(failStart.mode).toBe("background");
    const failedTaskId = failStart.mode === "background" ? failStart.task.taskId : "";
    await waitUntil(() => manager1.getTask(sessionId, failedTaskId)?.status === "failed");

    // 2. 手动停止任务
    mode = "stop";
    const stopStart = await manager1.executeOrStartShellTask({
      sessionId,
      command: "sleep 60",
      cwd: "/",
      runInBackground: true
    });
    expect(stopStart.mode).toBe("background");
    const stoppedTaskId = stopStart.mode === "background" ? stopStart.task.taskId : "";
    await waitUntil(() => Boolean(releaseStoppable));
    await manager1.stopTask(sessionId, stoppedTaskId, { stoppedByUser: true });

    // 3. 正常完成任务
    mode = "ok";
    const okStart = await manager1.executeOrStartShellTask({
      sessionId,
      command: "echo ok",
      cwd: "/",
      runInBackground: true
    });
    expect(okStart.mode).toBe("background");
    const okTaskId = okStart.mode === "background" ? okStart.task.taskId : "";
    await waitUntil(() => manager1.getTask(sessionId, okTaskId)?.status === "completed");

    // 4. 仅存在磁盘日志但无终态事件的孤立任务（模拟崩溃或丢失事件）
    const orphanTaskId = "bgt_orphan_no_event";
    const orphanLogPath = path.join(dataDir, "background-tasks", sessionId, `${orphanTaskId}.log`);
    await fs.mkdir(path.dirname(orphanLogPath), { recursive: true });
    await fs.writeFile(orphanLogPath, "orphan log content\n", "utf8");

    // 5. 仅有 started 事件但没有 completed 事件的异常崩溃任务
    const crashedTaskId = "bgt_crashed_started_only";
    const crashedLogPath = path.join(dataDir, "background-tasks", sessionId, `${crashedTaskId}.log`);
    await fs.writeFile(crashedLogPath, "partial before crash\n", "utf8");
    await driver.persistence.events.append(sessionId, `bg_${crashedTaskId}`, {
      type: "background_task.started",
      task: {
        taskId: crashedTaskId,
        sessionId,
        kind: "shell",
        label: "crashed",
        status: "running",
        startedAt: new Date().toISOString(),
        totalOutputChars: 21,
        logAvailable: true
      }
    });

    await manager1.disposeAll();

    // 模拟 Harness 进程重启：保留磁盘日志与持久化事件，重新实例化后台任务管理器
    const manager2 = new SessionBackgroundTaskManager({
      driver,
      emitEvent: emitToPersistence
    });
    try {
      expect(manager2.getTask(sessionId, failedTaskId)).toBeNull();

      const failedPage = await manager2.readOutput(sessionId, failedTaskId);
      expect(failedPage.content).toContain("fatal error line");
      expect(failedPage.status).toBe("failed");

      const stoppedPage = await manager2.readOutput(sessionId, stoppedTaskId);
      expect(stoppedPage.content).toContain("running before stop");
      expect(stoppedPage.status).toBe("stopped");

      const okPage = await manager2.readOutput(sessionId, okTaskId);
      expect(okPage.content).toContain("all good");
      expect(okPage.status).toBe("completed");

      const orphanPage = await manager2.readOutput(sessionId, orphanTaskId);
      expect(orphanPage.content).toBe("orphan log content\n");
      expect(orphanPage.status).toBe("unknown");

      const crashedPage = await manager2.readOutput(sessionId, crashedTaskId);
      expect(crashedPage.content).toBe("partial before crash\n");
      expect(crashedPage.status).toBe("unknown");
    } finally {
      await manager2.disposeAll();
      await driver.close();
    }
  });
});

describe("Issue #831: 内存回退缓冲区滚动后仍按绝对游标增量读取并暴露最早可读位置", () => {
  it("缓冲区写满 1 MiB 后追加新内容，上一页 endOffset 可读到增量，请求已淘汰区间给出最早可读位置", async () => {
    const driver = createStubShellDriver(undefined, async () => ({
      output: "",
      exitCode: 0,
      truncated: false
    }));
    const manager = new SessionBackgroundTaskManager({
      driver,
      emitEvent: async () => {}
    });

    const state: {
      emitOutput: ((stream: "stdout" | "stderr" | "info", chunk: string) => void) | null;
      finishTask: (() => void) | null;
    } = {
      emitOutput: null,
      finishTask: null
    };

    const task = manager.startSubagentTask({
      sessionId: "sess_mem_831",
      description: "内存滚动缓冲测试",
      prompt: "emit over 1 MiB",
      subagentType: "explore",
      runSubagent: async (_prompt, _signal, hooks) => {
        state.emitOutput = hooks.onOutput;
        await new Promise<void>((resolve) => {
          state.finishTask = resolve;
        });
        return "";
      }
    });

    await waitUntil(() => Boolean(state.emitOutput));

    try {
      // 1. 先写入恰好 1,048,576 个字符填满内存环形缓冲
      const initialLen = 1024 * 1024;
      state.emitOutput!("stdout", "A".repeat(initialLen));

      const tail1 = await manager.readOutput("sess_mem_831", task.taskId, { tailChars: 256 });
      expect(tail1.totalChars).toBe(initialLen);
      expect(tail1.startOffset).toBe(initialLen - 256);
      expect(tail1.endOffset).toBe(initialLen);
      expect(tail1.availableStartOffset).toBe(0);
      expect(tail1.content).toBe("A".repeat(256));

      // 2. 追加 "new-line\n"（9 字符），触发环形缓冲滚动淘汰最前面 9 个字符
      const delta = "new-line\n";
      state.emitOutput!("stdout", delta);

      const incremental = await manager.readOutput("sess_mem_831", task.taskId, {
        offsetChars: tail1.endOffset
      });
      expect(incremental.content).toBe(delta);
      expect(incremental.startOffset).toBe(initialLen);
      expect(incremental.endOffset).toBe(initialLen + delta.length);
      expect(incremental.totalChars).toBe(initialLen + delta.length);
      expect(incremental.availableStartOffset).toBe(delta.length);
      expect(incremental.hasMore).toBe(false);

      // 对照尾部读取，应包含新的一行且绝对坐标一致
      const tail2 = await manager.readOutput("sess_mem_831", task.taskId, { tailChars: 256 });
      expect(tail2.totalChars).toBe(initialLen + delta.length);
      expect(tail2.endOffset).toBe(initialLen + delta.length);
      expect(tail2.content.endsWith(delta)).toBe(true);

      // 3. 请求已被淘汰的早期区间（offsetChars = 0 < availableStartOffset = 9）
      const evictedRead = await manager.readOutput("sess_mem_831", task.taskId, {
        offsetChars: 0,
        limitChars: 256
      });
      expect(evictedRead.availableStartOffset).toBe(delta.length);
      expect(evictedRead.startOffset).toBe(delta.length);
      expect(evictedRead.endOffset).toBe(delta.length + 256);
      expect(evictedRead.totalChars).toBe(initialLen + delta.length);
      expect(evictedRead.hasMore).toBe(true);
      expect(evictedRead.content).toBe("A".repeat(256));

      // 4. 大幅推进超过整块缓冲区容量后，旧游标应自动对齐到最新的 availableStartOffset
      const burst = "B".repeat(initialLen + 500);
      state.emitOutput!("stdout", burst);
      const expectedTotal = initialLen + delta.length + burst.length;
      const expectedEarliest = expectedTotal - initialLen;

      const staleCursorRead = await manager.readOutput("sess_mem_831", task.taskId, {
        offsetChars: incremental.endOffset,
        limitChars: 512
      });
      expect(staleCursorRead.totalChars).toBe(expectedTotal);
      expect(staleCursorRead.availableStartOffset).toBe(expectedEarliest);
      expect(staleCursorRead.startOffset).toBe(expectedEarliest);
      expect(staleCursorRead.endOffset).toBe(expectedEarliest + 512);
      expect(staleCursorRead.content).toBe("B".repeat(512));
    } finally {
      state.finishTask?.();
      await manager.disposeAll();
      await driver.close();
    }
  });
});
