import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  ActiveCloudSessionItem,
  AuthTokensResponse,
  JsonRpcResponse,
  SessionSummary
} from "@tracking-harness/protocol";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { HarnessEngine } from "@tracking-harness/harness-core";
import { createHarnessServer } from "@tracking-harness/harness-server";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager,
  type SandboxEndpointInfo
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("Issue #842: 活跃会话轮询走轻量 session.getSummary，不扫描或传输完整事件历史", () => {
  it("三个各有 1,000 条大工具事件的空闲云沙箱轮询时零事件扫描、传输体积极小，且运行中后台任务与待处理中断准确展示", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-active-842-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    const sandboxServers: Array<{ close: () => Promise<void> }> = [];
    cleanups.push(async () => {
      for (const s of sandboxServers) {
        await s.close().catch(() => {});
      }
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Active Sessions Org",
        email: "admin@active842.test",
        displayName: "Admin",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const createSessionSpace = async (title: string) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `create_${title}`,
          method: "session.create",
          params: { title }
        })
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as JsonRpcResponse;
      return (json.result as SessionSummary).id;
    };

    // 准备 3 个空闲沙箱（各写入 1,000 条大工具事件）+ 1 个运行中后台任务沙箱 + 1 个待处理中断沙箱
    const idleIds = [
      await createSessionSpace("Idle Sandbox 1"),
      await createSessionSpace("Idle Sandbox 2"),
      await createSessionSpace("Idle Sandbox 3")
    ];
    const bgTaskSessionId = await createSessionSpace("Background Task Sandbox");
    const interruptSessionId = await createSessionSpace("Pending Interrupt Sandbox");

    const endpointMap = new Map<string, SandboxEndpointInfo>();
    const idleReadAfterSpies: Array<{ mock: { calls: unknown[][] } }> = [];

    const startRealSqliteSandbox = async (
      sessionId: string,
      setup: (driver: ReturnType<typeof createLocalDriver>, engine: HarnessEngine) => Promise<void>
    ) => {
      const sandboxDir = path.join(tmpDir, `sbx_${sessionId}`);
      await fs.mkdir(sandboxDir, { recursive: true });
      const driver = createLocalDriver({
        workspaceRoot: sandboxDir,
        dbPath: path.join(sandboxDir, "harness.db"),
        enableBrowser: false
      });
      const engine = new HarnessEngine({ driver });
      await engine.createSession({
        id: sessionId,
        title: sessionId,
        workspaceRoot: sandboxDir,
        modelId: "mock-default",
        permissionMode: "auto"
      });
      await setup(driver, engine);
      const token = `tok_${sessionId}`;
      const server = await createHarnessServer({
        driver,
        engine,
        internalToken: token
      });
      const serverUrl = await server.listen(0, "127.0.0.1");
      sandboxServers.push({
        close: async () => {
          await server.close();
          await driver.persistence.close?.();
        }
      });
      endpointMap.set(sessionId, {
        sandboxId: `sbx_${sessionId}`,
        workspaceId: `csp_${sessionId}`,
        userId: adminAuth.user.id,
        status: "running",
        serverUrl,
        vncWsUrl: "",
        internalToken: token,
        createdAt: new Date().toISOString()
      });
      await cp.db.query(
        `UPDATE cc_cloud_sessions
         SET space_status = 'running', sandbox_id = $2
         WHERE id = $1`,
        [sessionId, `sbx_${sessionId}`]
      );
      return { driver, engine };
    };

    const largeOutput = "X".repeat(1_024);
    for (const sid of idleIds) {
      const { driver } = await startRealSqliteSandbox(sid, async (drv) => {
        for (let i = 0; i < 1_000; i += 1) {
          await drv.persistence.events.append(sid, "run_hist", {
            type: "tool.completed",
            toolCallId: `tc_${i}`,
            toolName: "execute",
            result: `${largeOutput}_${i}`,
            durationMs: 12,
            isError: false
          });
        }
        await drv.persistence.sessions.update(sid, { lastSeq: 1_000 });
      });
      idleReadAfterSpies.push(vi.spyOn(driver.persistence.events, "readAfter"));
    }

    // 活跃场景 1：会话状态 idle 但存在运行中后台任务
    await startRealSqliteSandbox(bgTaskSessionId, async (_drv, engine) => {
      const runtimeState = (
        engine as unknown as {
          runtimeState: { getSessionActiveBackgroundTaskCount: (id: string) => number };
        }
      ).runtimeState;
      runtimeState.getSessionActiveBackgroundTaskCount = (id: string) =>
        id === bgTaskSessionId ? 2 : 0;
    });

    // 活跃场景 2：会话处于 awaiting_approval 且带控制权
    await startRealSqliteSandbox(interruptSessionId, async (drv, engine) => {
      await drv.persistence.events.append(interruptSessionId, "run_ctrl", {
        type: "control.transferred",
        controllerClientId: "dev-client-a",
        controlEpoch: 1,
        allowRemoteControl: true,
        reason: "session_started"
      });
      await drv.persistence.sessions.update(interruptSessionId, { lastSeq: 1 });
      await drv.persistence.sessions.setStatus(interruptSessionId, "awaiting_approval");
      // 确认冷启动后不读全量事件也能通过 readLatestByType 还原控制权
      const controlManager = (
        engine as unknown as {
          controlManager: { clearControlStateForSession: (id: string) => void };
        }
      ).controlManager;
      controlManager.clearControlStateForSession(interruptSessionId);
    });

    // 覆盖 getRunningSessionSpaceEndpoint 指向上述 5 个真实 SQLite 沙箱 HTTP 服务
    const spaceService = cp.cloudSessionSpaceService;
    vi.spyOn(spaceService, "getRunningSessionSpaceEndpoint").mockImplementation(
      async (sessionId: string) => endpointMap.get(sessionId) ?? null
    );

    // 拦截内部 fetch 记录所有发往沙箱 /rpc 的方法名与响应体总字节数
    const realFetch = globalThis.fetch;
    const rpcMethods: string[] = [];
    let totalSandboxRpcBytes = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await realFetch(input, init);
      if (url.endsWith("/rpc") && !url.startsWith(baseUrl)) {
        try {
          const parsedBody = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
          if (parsedBody.method) rpcMethods.push(parsedBody.method);
        } catch {
          // ignore
        }
        const cloneText = await res.clone().text();
        totalSandboxRpcBytes += Buffer.byteLength(cloneText, "utf8");
      }
      return res;
    });

    try {
      const activeRes = await realFetch(`${baseUrl}/api/me/active-sessions`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      });
      expect(activeRes.status).toBe(200);
      const activeItems = (await activeRes.json()) as ActiveCloudSessionItem[];

      // 1. 仅使用轻量 session.getSummary，不发起 session.get
      expect(rpcMethods).toHaveLength(5);
      expect(rpcMethods.every((m) => m === "session.getSummary")).toBe(true);

      // 2. 3 个各有 1,000 条事件的空闲沙箱零事件读取，且总内部传输体积极小（与事件历史长度无关）
      for (const spy of idleReadAfterSpies) {
        expect(spy.mock.calls).toHaveLength(0);
      }
      expect(totalSandboxRpcBytes).toBeLessThan(8_192);

      // 3. 返回结果不含 3 个空闲沙箱，且准确包含后台任务沙箱与待处理中断沙箱（含 control）
      const activeIds = activeItems.map((item) => item.session.id).sort();
      expect(activeIds).toEqual([bgTaskSessionId, interruptSessionId].sort());

      const bgItem = activeItems.find((item) => item.session.id === bgTaskSessionId);
      expect(bgItem?.session.runningBackgroundTaskCount).toBe(2);

      const interruptItem = activeItems.find((item) => item.session.id === interruptSessionId);
      expect(interruptItem?.session.status).toBe("awaiting_approval");
      expect(interruptItem?.session.control?.controllerClientId).toBe("dev-client-a");
    } finally {
      fetchSpy.mockRestore();
    }
  }, 30_000);

  it("旧版沙箱返回 -32601 Method not found 时，自动降级至 session.list 避免拉取全量事件历史", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-active-fallback-842-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Fallback Org",
        email: "admin@fallback842.test",
        displayName: "Admin",
        password: "Password123!"
      })
    });
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const createRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "create_legacy",
        method: "session.create",
        params: { title: "Legacy Sandbox Session" }
      })
    });
    const legacyId = ((await createRes.json()) as JsonRpcResponse & { result: SessionSummary })
      .result.id;

    await cp.db.query(
      `UPDATE cc_cloud_sessions SET space_status = 'running', sandbox_id = 'sbx_legacy' WHERE id = $1`,
      [legacyId]
    );

    vi.spyOn(cp.cloudSessionSpaceService, "getRunningSessionSpaceEndpoint").mockResolvedValue({
      sandboxId: "sbx_legacy",
      workspaceId: `csp_${legacyId}`,
      userId: adminAuth.user.id,
      status: "running",
      serverUrl: "http://legacy-sandbox.internal",
      vncWsUrl: "",
      internalToken: "tok_legacy",
      createdAt: new Date().toISOString()
    });

    const realFetch = globalThis.fetch;
    const calledMethods: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "http://legacy-sandbox.internal/rpc") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { id: string; method: string };
        calledMethods.push(body.method);
        if (body.method === "session.getSummary") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32601, message: "Method not found: session.getSummary" }
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (body.method === "session.list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: [
                {
                  id: legacyId,
                  title: "Legacy Sandbox Session",
                  status: "running",
                  permissionMode: "auto",
                  workspaceRoot: "/workspace",
                  lastSeq: 5,
                  isUnread: false,
                  isPinned: false,
                  isArchived: false,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString()
                }
              ]
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
      }
      return realFetch(input, init);
    });

    try {
      const res = await realFetch(`${baseUrl}/api/me/active-sessions`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      });
      expect(res.status).toBe(200);
      const items = (await res.json()) as ActiveCloudSessionItem[];
      expect(calledMethods).toEqual(["session.getSummary", "session.list"]);
      expect(items).toHaveLength(1);
      expect(items[0]?.session.id).toBe(legacyId);
      expect(items[0]?.session.status).toBe("running");
    } finally {
      fetchSpy.mockRestore();
    }
  }, 30_000);
});
