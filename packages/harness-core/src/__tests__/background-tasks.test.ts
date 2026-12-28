import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  HarnessEventEnvelope,
  IHarnessDriver,
  IShellDriver
} from "@tracking-harness/protocol";
import { HarnessEngine } from "../index.js";
import { createBackgroundTaskMiddleware } from "../middleware/background-tasks.js";
import { SessionBackgroundTaskManager } from "../engine/background-task-manager.js";
import {
  createInMemoryDriver,
  enableMockProviderAndModel
} from "./helpers/harness-core-helpers.js";

const tempDirs: string[] = [];

async function makeTempWorkspaceAndDataDir() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-bg-tasks-"));
  tempDirs.push(base);
  const workspaceRoot = path.join(base, "workspace");
  const dataDir = path.join(base, "data");
  await fs.mkdir(workspaceRoot, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  return { base, workspaceRoot, dataDir };
}

function createRealShellTestDriver(workspaceRoot: string, dataDir: string): IHarnessDriver {
  const base = createInMemoryDriver();
  void base.fs.setRootPath(workspaceRoot);
  const realShell: IShellDriver = {
    id: "test-real-shell",
    execute: (command, options = {}) =>
      new Promise((resolve) => {
        if (options.signal?.aborted) {
          resolve({ output: "[Aborted]", exitCode: 130, truncated: false });
          return;
        }
        const child = spawn(command, {
          cwd: options.cwd ?? workspaceRoot,
          shell: true,
          windowsHide: true
        });
        let output = "";
        let settled = false;
        const finish = (exitCode: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          resolve({ output, exitCode, truncated: false });
        };
        const onAbort = () => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          finish(130);
        };
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          finish(124);
        }, options.timeoutMs ?? 60_000);
        options.signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout?.on("data", (buf: Buffer) => {
          const text = buf.toString("utf8");
          output += text;
          options.onOutput?.("stdout", text);
        });
        child.stderr?.on("data", (buf: Buffer) => {
          const text = buf.toString("utf8");
          output += text;
          options.onOutput?.("stderr", text);
        });
        child.on("close", (code) => finish(code));
        child.on("error", (err) => {
          output += err.message;
          finish(1);
        });
      })
  };

  return {
    ...base,
    shell: realShell,
    env: {
      ...base.env,
      getDataDir: () => dataDir
    }
  };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("interactive session background tasks", () => {
  it(
    "runs explicit background shell command, writes log to private dataDir without polluting workspace, and auto-wakes idle session",
    async () => {
      const { workspaceRoot, dataDir } = await makeTempWorkspaceAndDataDir();
      const driver = createRealShellTestDriver(workspaceRoot, dataDir);
      const engine = new HarnessEngine({ driver });
      try {
        await enableMockProviderAndModel(engine);
        const session = await engine.createSession({
          title: "bg-shell-test",
          permissionMode: "bypass_permissions"
        });

        const events: HarnessEventEnvelope[] = [];
        const unsub = engine.subscribeSessionEvents(session.id, (env) => {
          events.push(env);
        });

        // 耗时 900ms 确保第一轮先自然结束进入 idle，再由后台任务完成事件自动唤醒第二轮
        await engine.sendMessage({
          sessionId: session.id,
          content: `[bg-shell:node -e "console.log('line-one'); setTimeout(() => console.log('line-two'), 900);"]`
        });

        // 先确认第一轮结束并进入 idle，此时后台任务仍在运行
        await waitUntil(() => {
          const astCount = events.filter((e) => e.event.type === "message.completed").length;
          return astCount >= 1;
        }, 6_000);

        // 再等待后台任务完成 + 自动唤醒第二轮结束
        await waitUntil(() => {
          const completedBg = events.some((e) => e.event.type === "background_task.completed");
          const astMsgs = events.filter((e) => e.event.type === "message.completed");
          return completedBg && astMsgs.length >= 2;
        }, 10_000);
        unsub();

        const startedEv = events.find((e) => e.event.type === "background_task.started");
        const completedEv = events.find((e) => e.event.type === "background_task.completed");
        expect(startedEv).toBeTruthy();
        expect(completedEv).toBeTruthy();
        const taskId =
          startedEv!.event.type === "background_task.started" ? startedEv!.event.task.taskId : "";

        // 不插入伪用户消息（整个流程只有最初 1 条 message.user）
        const userEvents = events.filter((e) => e.event.type === "message.user");
        expect(userEvents).toHaveLength(1);

        // 自动唤醒后的第二条助手消息收到了后台任务结果
        const completedMsgs = events
          .filter((e) => e.event.type === "message.completed")
          .map((e) => (e.event.type === "message.completed" ? e.event.content : ""));
        expect(completedMsgs.some((text) => text.includes(taskId))).toBe(true);

        // 完整日志可读，且工作区目录完全干净无脏文件
        const outputPage = await engine.readBackgroundTaskOutput({
          sessionId: session.id,
          taskId
        });
        expect(outputPage.content).toContain("line-one");
        expect(outputPage.content).toContain("line-two");
        expect(outputPage.status).toBe("completed");

        const workspaceEntries = await fs.readdir(workspaceRoot);
        expect(workspaceEntries).toEqual([]);

        const dataLogFiles = await fs.readdir(path.join(dataDir, "background-tasks", session.id));
        expect(dataLogFiles).toContain(`${taskId}.log`);
      } finally {
        await engine.disposeBackgroundTasks();
        await driver.close();
      }
    },
    15_000
  );

  it("promotes slow command with wait_ms to background while returning fast command synchronously", async () => {
    const { workspaceRoot, dataDir } = await makeTempWorkspaceAndDataDir();
    const driver = createRealShellTestDriver(workspaceRoot, dataDir);
    const emitted: HarnessEventEnvelope["event"][] = [];
    const manager = new SessionBackgroundTaskManager({
      driver,
      emitEvent: async (_sid, _rid, ev) => {
        emitted.push(ev);
      }
    });
    try {
      // 快命令在 wait_ms 内直接同步返回，不产生后台任务
      const fastRes = await manager.executeOrStartShellTask({
        sessionId: "s-fast",
        command: `node -e "console.log('instant-ok')"`,
        cwd: workspaceRoot,
        waitMs: 5_000
      });
      expect(fastRes.mode).toBe("sync");
      if (fastRes.mode === "sync") {
        expect(fastRes.result.output).toContain("instant-ok");
      }
      expect(manager.listTasks("s-fast")).toHaveLength(0);

      // 慢命令超出 wait_ms 自动晋升后台任务
      const slowRes = await manager.executeOrStartShellTask({
        sessionId: "s-slow",
        command: `node -e "console.log('slow-begin'); setTimeout(() => console.log('slow-end'), 600);"`,
        cwd: workspaceRoot,
        waitMs: 200,
        label: "慢任务测试"
      });
      expect(slowRes.mode).toBe("background");
      if (slowRes.mode === "background") {
        expect(slowRes.task.autoBackgrounded).toBe(true);
        expect(manager.getActiveTaskCount()).toBe(1);
        await waitUntil(
          () => manager.getTask("s-slow", slowRes.task.taskId)?.status === "completed",
          6_000
        );
        const page = await manager.readOutput("s-slow", slowRes.task.taskId);
        expect(page.content).toContain("slow-begin");
        expect(page.content).toContain("slow-end");
      }
      expect(emitted.some((e) => e.type === "background_task.started")).toBe(true);
      expect(emitted.some((e) => e.type === "background_task.completed")).toBe(true);
    } finally {
      await manager.disposeAll();
      await driver.close();
    }
  });

  it("keeps background task running when main run aborts, and stops without wakeup when user stops task", async () => {
    const { workspaceRoot, dataDir } = await makeTempWorkspaceAndDataDir();
    const driver = createRealShellTestDriver(workspaceRoot, dataDir);
    const engine = new HarnessEngine({ driver });
    try {
      await enableMockProviderAndModel(engine);
      const session = await engine.createSession({
        title: "independent-stop",
        permissionMode: "bypass_permissions"
      });

      const events: HarnessEventEnvelope[] = [];
      const unsub = engine.subscribeSessionEvents(session.id, (env) => events.push(env));

      // 启动一个常驻后台命令
      await engine.sendMessage({
        sessionId: session.id,
        content: `[bg-shell:node -e "console.log('daemon-ready'); setInterval(() => {}, 1000);"]`
      });

      await waitUntil(() => engine.listBackgroundTasks(session.id).length === 1, 6_000);
      const [task] = engine.listBackgroundTasks(session.id);
      expect(task!.status).toBe("running");

      // 中止主对话时，后台任务互不连带继续运行，会话列表与详情摘要仍报告 runningBackgroundTaskCount=1 (#766)
      await engine.abortRun(session.id);
      expect(engine.listBackgroundTasks(session.id)[0]?.status).toBe("running");
      expect(engine.getActivitySnapshot().activeBackgroundTasks).toBe(1);
      expect(engine.getActivitySnapshot().busy).toBe(true);
      const listWhileRunning = await engine.listSessions();
      expect(listWhileRunning.find((s) => s.id === session.id)?.runningBackgroundTaskCount).toBe(1);
      const detailWhileRunning = await engine.getSessionDetail(session.id);
      expect(detailWhileRunning.session.runningBackgroundTaskCount).toBe(1);

      const completedCountBeforeStop = events.filter((e) => e.event.type === "message.completed").length;

      // 用户手动停止该后台任务后，会话摘要的 runningBackgroundTaskCount 立即收敛为 0
      const stopRes = await engine.stopBackgroundTask({
        sessionId: session.id,
        taskId: task!.taskId
      });
      expect(stopRes.stopped).toBe(true);
      expect(stopRes.task?.status).toBe("stopped");
      expect(engine.getActivitySnapshot().activeBackgroundTasks).toBe(0);
      const listAfterStop = await engine.listSessions();
      expect(listAfterStop.find((s) => s.id === session.id)?.runningBackgroundTaskCount).toBe(0);
      const detailAfterStop = await engine.getSessionDetail(session.id);
      expect(detailAfterStop.session.runningBackgroundTaskCount).toBe(0);

      // 等待超过防抖唤醒窗口，确认手动停止不会触发额外自动唤醒回复
      await new Promise((r) => setTimeout(r, 450));
      const completedCountAfterStop = events.filter((e) => e.event.type === "message.completed").length;
      expect(completedCountAfterStop).toBe(completedCountBeforeStop);

      const stoppedEv = events.find(
        (e) =>
          e.event.type === "background_task.completed" && e.event.task.taskId === task!.taskId
      );
      expect(
        stoppedEv?.event.type === "background_task.completed" && stoppedEv.event.stoppedByUser
      ).toBe(true);
      unsub();
    } finally {
      await engine.disposeBackgroundTasks();
      await driver.close();
    }
  });

  it("runs background explore subagent and blocks non-explore bg_subagent in plan mode", async () => {
    const { workspaceRoot, dataDir } = await makeTempWorkspaceAndDataDir();
    const driver = createRealShellTestDriver(workspaceRoot, dataDir);
    const engine = new HarnessEngine({ driver });
    try {
      await enableMockProviderAndModel(engine);
      const session = await engine.createSession({
        title: "bg-subagent-test",
        permissionMode: "auto"
      });

      const events: HarnessEventEnvelope[] = [];
      const unsub = engine.subscribeSessionEvents(session.id, (env) => events.push(env));

      await engine.sendMessage({
        sessionId: session.id,
        content: "[bg-subagent:explore:调研项目入口]"
      });

      await waitUntil(
        () =>
          events.some(
            (e) =>
              e.event.type === "background_task.completed" && e.event.task.kind === "subagent"
          ),
        10_000
      );
      unsub();

      const tasks = engine.listBackgroundTasks(session.id);
      expect(tasks.some((t) => t.kind === "subagent" && t.subagentType === "explore")).toBe(true);

      // 验证 plan 模式下 bg_subagent 中间件阻断非只读 general-purpose
      const manager = new SessionBackgroundTaskManager({
        driver,
        emitEvent: async () => {}
      });
      const mw = createBackgroundTaskMiddleware({
        sessionId: "plan-sess",
        manager,
        getPermissionMode: () => "plan",
        runSubagent: async () => "ok"
      });
      const bgSubTool = (mw.tools ?? []).find((t) => t.name === "bg_subagent")!;
      const blockedRaw = await bgSubTool.invoke({
        description: "修改代码",
        prompt: "编辑文件",
        subagent_type: "general-purpose"
      });
      expect(String(blockedRaw)).toContain("规划");
      expect(manager.listTasks("plan-sess")).toHaveLength(0);
    } finally {
      await engine.disposeBackgroundTasks();
      await driver.close();
    }
  });
});
