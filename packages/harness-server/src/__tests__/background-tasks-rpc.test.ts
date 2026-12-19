import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { HarnessEngine } from "@tracking-harness/harness-core";
import { createHarnessServer } from "../server.js";

const tempDirs: string[] = [];

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 6_000): Promise<void> {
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

describe("harness-server backgroundTask.* RPC and drain protection", () => {
  it("lists, reads output, stops background tasks via RPC and blocks /internal/drain while active", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "th-srv-bg-"));
    tempDirs.push(base);
    const workspaceRoot = path.join(base, "ws");
    const dataDir = path.join(base, "data");
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    const driver = createLocalDriver({
      workspaceRoot,
      dataDir,
      dbPath: path.join(dataDir, "harness.db"),
      enableBrowser: false
    });
    const engine = new HarnessEngine({ driver });
    const internalToken = "bg-rpc-internal-token";
    const server = await createHarnessServer({
      driver,
      engine,
      internalToken,
      allowLocalCustomProviders: true
    });

    const rpcCall = async <T>(baseUrl: string, method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-harness-internal-token": internalToken
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
      });
      const json = (await res.json()) as { result?: T; error?: { message: string } };
      if (json.error) throw new Error(json.error.message);
      return json.result as T;
    };

    try {
      await engine.updateSettings({
        providers: [{ id: "p-mock", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "p-mock::m1",
            providerId: "p-mock",
            provider: "mock",
            model: "m1",
            label: "Mock",
            enabled: true,
            reasoningEffort: "off",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0,
            fallbackModels: []
          }
        ],
        activeModelId: "p-mock::m1"
      });

      const baseUrl = await server.listen(0, "127.0.0.1");
      const authHeaders = {
        "Content-Type": "application/json",
        "x-harness-internal-token": internalToken
      };

      const session = await engine.createSession({
        title: "rpc-bg-session",
        permissionMode: "bypass_permissions"
      });

      await rpcCall(baseUrl, "session.send", {
        sessionId: session.id,
        content: `[bg-shell:node -e "console.log('srv-bg-ready'); setInterval(() => {}, 1000);"]`
      });

      await waitUntil(async () => {
        const list = await rpcCall<Array<{ taskId: string; status: string }>>(
          baseUrl,
          "backgroundTask.list",
          { sessionId: session.id }
        );
        return list.length === 1 && list[0]!.status === "running";
      });

      const tasks = await rpcCall<Array<{ taskId: string; status: string }>>(
        baseUrl,
        "backgroundTask.list",
        { sessionId: session.id }
      );
      const taskId = tasks[0]!.taskId;

      // 等待日志首行落盘后通过 backgroundTask.readOutput 读取
      await waitUntil(async () => {
        const page = await rpcCall<{ content: string }>(baseUrl, "backgroundTask.readOutput", {
          sessionId: session.id,
          taskId
        });
        return page.content.includes("srv-bg-ready");
      });

      // 后台任务运行中时，/internal/status 报忙，/internal/drain 拒绝排空
      const busyStatus = (await fetch(`${baseUrl}/internal/status`, {
        headers: authHeaders
      }).then((r) => r.json())) as {
        busy: boolean;
        busyReasons: string[];
        activeBackgroundTasks: number;
      };
      expect(busyStatus.busy).toBe(true);
      expect(busyStatus.activeBackgroundTasks).toBe(1);
      expect(busyStatus.busyReasons).toContain("background_task");

      const drainBlocked = (await fetch(`${baseUrl}/internal/drain`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ waitMs: 50, revertIfBusy: true })
      }).then((r) => r.json())) as { drained: boolean };
      expect(drainBlocked.drained).toBe(false);

      // 通过 backgroundTask.stop 停止后，/internal/drain 顺利放行
      const stopRes = await rpcCall<{ stopped: boolean; task?: { status: string } }>(
        baseUrl,
        "backgroundTask.stop",
        { sessionId: session.id, taskId }
      );
      expect(stopRes.stopped).toBe(true);
      expect(stopRes.task?.status).toBe("stopped");

      await engine.waitForIdle(3_000);
      const drainOk = (await fetch(`${baseUrl}/internal/drain`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ waitMs: 50 })
      }).then((r) => r.json())) as { drained: boolean };
      expect(drainOk.drained).toBe(true);
    } finally {
      await server.close();
    }
  });
});
