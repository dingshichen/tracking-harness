import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { HarnessEventEnvelope, JsonRpcResponse, RoutineDefinition } from "@tracking-harness/protocol";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createHarnessServer } from "@tracking-harness/harness-server";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager,
  RoutineScheduler
} from "../index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("apps/control-plane", () => {
  it("routes sessions to persistent sandbox, triggers Webhook Routine, and replays offline events", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. 注册 Routine，并通过 gateway RPC 配置已启用的 provider/model
    const settingsRes = (await (
      await fetch(`${baseUrl}/rpc?workspaceId=bot-ws`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          method: "settings.update",
          params: {
            activeModelId: "prov-mock::mock-echo-agent",
            providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
            models: [
              {
                id: "prov-mock::mock-echo-agent",
                providerId: "prov-mock",
                provider: "mock",
                model: "mock-echo-agent",
                label: "Mock Agent",
                enabled: true
              }
            ]
          }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(settingsRes.error).toBeUndefined();

    const routineRes = (await (
      await fetch(`${baseUrl}/rpc?workspaceId=bot-ws`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "routine.upsert",
          params: {
            id: "rtn-webhook-1",
            name: "Nightly Market Scan",
            prompt: "Summarize daily logs",
            webhookEnabled: true,
            enabled: true,
            workspaceId: "bot-ws",
            lastStatus: "idle"
          }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(routineRes.error).toBeUndefined();

    // 2. 用户离线时通过 Webhook 触发 Routine！
    const hookRes = (await (
      await fetch(`${baseUrl}/webhooks/rtn-webhook-1?workspaceId=bot-ws`, {
        method: "POST"
      })
    ).json()) as { ok: boolean; sessionId: string; runId: string };
    expect(hookRes.ok).toBe(true);
    expect(hookRes.sessionId).toMatch(/^sess_/);

    // 等待后台 Routine 在用户离线时完成本轮处理
    await new Promise((r) => setTimeout(r, 350));

    // 3. 通过 WS gateway 重新连接客户端，并从 seq 0 回放离线事件
    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws?workspaceId=bot-ws`);
    const replayed: HarnessEventEnvelope[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", sessionId: hookRes.sessionId, afterSeq: 0 }));
      });
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString()) as { type?: string; envelope?: HarnessEventEnvelope };
        if (msg.type === "event" && msg.envelope) {
          replayed.push(msg.envelope);
          if (msg.envelope.event.type === "message.completed") {
            resolve();
          }
        }
      });
      ws.once("error", reject);
    });
    ws.close();

    expect(replayed.some((e) => e.event.type === "routine.triggered")).toBe(true);
    expect(replayed.some((e) => e.event.type === "message.completed" && e.replay === true)).toBe(true);
  });

  it("skips legacy invalid cron routines in RoutineScheduler without interrupting valid routines", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-sched-"));
    const driver = createLocalDriver({
      workspaceRoot: tmpDir,
      dbPath: ":memory:",
      enableBrowser: false
    });
    const legacyInvalid: RoutineDefinition = {
      id: "rtn-legacy-bad",
      name: "Legacy Bad Cron",
      prompt: "Should be skipped",
      scheduleCron: "not a cron at all",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "ws-legacy",
      lastStatus: "idle"
    };
    const validRoutine: RoutineDefinition = {
      id: "rtn-valid-daily",
      name: "Valid Daily",
      prompt: "Run daily check",
      scheduleCron: "0 9 * * *",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "ws-legacy",
      lastStatus: "idle"
    };
    // 模拟升级前已直接落库的非法 Cron 存量记录
    await driver.persistence.routines.upsert(legacyInvalid);
    await driver.persistence.routines.upsert(validRoutine);

    const srv = await createHarnessServer({ driver });
    const srvUrl = await srv.listen(0, "127.0.0.1");
    const scheduler = new RoutineScheduler({
      ensureSandbox: async (userId, workspaceId) => ({
        sandboxId: "stub-sbx",
        userId,
        workspaceId,
        status: "running",
        serverUrl: srvUrl,
        vncWsUrl: "ws://127.0.0.1:6080",
        createdAt: new Date().toISOString()
      }),
      stopSandbox: async () => true,
      listSandboxes: async () => [],
      getSandbox: async () => null,
      close: async () => {}
    });

    cleanups.push(async () => {
      scheduler.stopAll();
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    await expect(scheduler.syncWorkspaceRoutines("forev", "ws-legacy")).resolves.toBeUndefined();

    expect(scheduler.hasScheduledJob("rtn-legacy-bad")).toBe(false);
    expect(scheduler.getRoutine("rtn-legacy-bad")?.lastStatus).toBe("error");
    expect(scheduler.getRegistrationError("rtn-legacy-bad")).toContain("Invalid cron expression");

    expect(scheduler.hasScheduledJob("rtn-valid-daily")).toBe(true);
    expect(scheduler.getRoutine("rtn-valid-daily")?.lastStatus).toBe("idle");
    expect(scheduler.getRegistrationError("rtn-valid-daily")).toBeUndefined();
  });

  it("rejects invalid cron routine.upsert with -32602 and survives legacy invalid data across RPC & webhook syncs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-resilient-"));
    const wsDir = path.join(tmpDir, "ws-resilient");
    await fs.mkdir(path.join(wsDir, ".tracking-harness"), { recursive: true });

    // 预置一条存量非法 Cron 与一条正常 Webhook Routine 到工作区 SQLite
    const seedDriver = createLocalDriver({
      workspaceRoot: wsDir,
      dbPath: path.join(wsDir, ".tracking-harness", "sandbox.db"),
      enableBrowser: false
    });
    await seedDriver.persistence.routines.upsert({
      id: "rtn-legacy-corrupt",
      name: "Corrupt Legacy Cron",
      prompt: "Broken cron",
      scheduleCron: "not a cron at all",
      webhookEnabled: false,
      enabled: true,
      workspaceId: "ws-resilient",
      lastStatus: "idle"
    });
    await seedDriver.persistence.routines.upsert({
      id: "rtn-healthy-hook",
      name: "Healthy Webhook",
      prompt: "Ping",
      scheduleCron: "0 9 * * *",
      webhookEnabled: true,
      enabled: true,
      workspaceId: "ws-resilient",
      lastStatus: "idle"
    });
    await seedDriver.close();

    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    await fetch(`${baseUrl}/rpc?workspaceId=ws-resilient`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "settings.update",
        params: {
          activeModelId: "prov-mock::mock-echo-agent",
          providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
          models: [
            {
              id: "prov-mock::mock-echo-agent",
              providerId: "prov-mock",
              provider: "mock",
              model: "mock-echo-agent",
              label: "Mock Agent",
              enabled: true
            }
          ]
        }
      })
    });

    // 1. 直接提交非法 Cron 应被协议层返回 -32602 拒绝，且网关不崩溃
    const rejectedRes = (await (
      await fetch(`${baseUrl}/rpc?workspaceId=ws-resilient`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "routine.upsert",
          params: {
            id: "rtn-bad-rpc",
            name: "Bad RPC Routine",
            prompt: "Should fail",
            scheduleCron: "not a cron at all",
            webhookEnabled: true,
            enabled: true,
            workspaceId: "ws-resilient",
            lastStatus: "idle"
          }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(rejectedRes.error?.code).toBe(-32602);

    // 等待异步 sync 完成，验证网关仍然健康存活
    await new Promise((r) => setTimeout(r, 150));
    const healthAfterRpc = await fetch(`${baseUrl}/health`);
    expect(healthAfterRpc.ok).toBe(true);

    // 2. 即使库中存量存在非法 Cron，Webhook 同步路径依然稳定执行不崩溃
    const hookRes = await fetch(`${baseUrl}/webhooks/rtn-healthy-hook?workspaceId=ws-resilient`, {
      method: "POST"
    });
    expect(hookRes.ok).toBe(true);
    const hookJson = (await hookRes.json()) as { ok: boolean; sessionId?: string };
    expect(hookJson.ok).toBe(true);
    expect(cp.scheduler.hasScheduledJob("rtn-legacy-corrupt")).toBe(false);
    expect(cp.scheduler.hasScheduledJob("rtn-healthy-hook")).toBe(true);

    // 3. 触发不存在的 webhook id 仅返回 404 JSON，不触发未捕获异常
    const missingHookRes = await fetch(`${baseUrl}/webhooks/rtn-does-not-exist?workspaceId=ws-resilient`, {
      method: "POST"
    });
    expect(missingHookRes.status).toBe(404);
    expect((await fetch(`${baseUrl}/health`)).ok).toBe(true);
  });
});
