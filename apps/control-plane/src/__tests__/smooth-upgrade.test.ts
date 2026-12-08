import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPgliteDatabase, type ControlPlaneDatabase } from "../db/client.js";
import {
  LocalProcessSandboxLifecycleManager,
  type ISandboxLifecycleManager,
  type SandboxEndpointInfo
} from "../sandbox-manager.js";
import { createControlPlaneServer, type ControlPlaneInstance } from "../server.js";

const OPS_TOKEN = "test-ops-token-smooth-upgrade-123456";

async function bootstrapAdmin(cp: ControlPlaneInstance) {
  const res = await cp.app.inject({
    method: "POST",
    url: "/api/auth/bootstrap",
    payload: {
      orgName: "平滑升级测试组织",
      email: "admin@upgrade.test",
      displayName: "测试管理员",
      password: "Password123!"
    }
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    accessToken: string;
    refreshToken: string;
    user: { id: string; email: string };
    activeOrg: { id: string };
  };
}

describe("Control Plane blue/green smooth upgrade & zero-interruption sandbox rollout", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it("shares one-time WS tickets, hands off scheduler leadership, protects in-flight LLM streams, and coordinates blue/green SuperagentOrchestrator without duplicate execution", async () => {
    const sharedDb: ControlPlaneDatabase = await createPgliteDatabase();
    cleanups.push(() => sharedDb.close());

    let releaseLlm!: () => void;
    const llmGate = new Promise<void>((resolve) => {
      releaseLlm = resolve;
    });
    let llmStartedResolve!: () => void;
    const llmStarted = new Promise<void>((resolve) => {
      llmStartedResolve = resolve;
    });

    const slowFetch = (async () => {
      llmStartedResolve();
      await llmGate;
      return new Response(
        JSON.stringify({
          id: "chatcmpl-1",
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const sharedSandboxMgr = new LocalProcessSandboxLifecycleManager(
      await fs.mkdtemp(path.join(os.tmpdir(), "th-bg-sbx-"))
    );
    cleanups.push(() => sharedSandboxMgr.close());

    const cpBlue = await createControlPlaneServer({
      db: sharedDb,
      sandboxManager: sharedSandboxMgr,
      instanceId: "cp_blue_1",
      slot: "blue",
      opsToken: OPS_TOKEN,
      leaseTtlMs: 15_000,
      leaseHeartbeatMs: 2_000,
      fetchImpl: slowFetch,
      autoSyncModelCatalog: false,
      autoSandboxUpgradeLoop: false
    });
    cleanups.push(() => cpBlue.close());

    const auth = await bootstrapAdmin(cpBlue);

    // 1. 启动绿槽共享同一数据库，验证蓝绿探针与调度租约单活交接
    const cpGreen = await createControlPlaneServer({
      db: sharedDb,
      sandboxManager: sharedSandboxMgr,
      instanceId: "cp_green_1",
      slot: "green",
      opsToken: OPS_TOKEN,
      leaseTtlMs: 15_000,
      leaseHeartbeatMs: 2_000,
      autoSyncModelCatalog: false,
      autoSandboxUpgradeLoop: false
    });
    cleanups.push(() => cpGreen.close());

    expect((await cpBlue.app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(200);
    expect((await cpGreen.app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(200);
    expect(cpBlue.scheduler.isLeader()).toBe(true);
    expect(cpGreen.scheduler.isLeader()).toBe(false);

    // 2. 跨蓝绿实例共享一次性 WS 票据（Blue 签发 -> Green 原子消费 -> 再次消费被拒）
    const createSessRes = await cpBlue.app.inject({
      method: "POST",
      url: "/rpc",
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      payload: { jsonrpc: "2.0", id: 1, method: "session.create", params: { title: "跨槽测试" } }
    });
    const sessionId = (createSessRes.json() as { result: { id: string } }).result.id;

    const ticketRes = await cpBlue.app.inject({
      method: "POST",
      url: "/api/auth/ws-ticket",
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      payload: { purpose: "ws", sessionId }
    });
    expect(ticketRes.statusCode).toBe(200);
    const { ticket } = ticketRes.json() as { ticket: string };

    const consumed = await cpGreen.authService.consumeWsTicket(ticket, "ws", undefined, {
      sessionId
    });
    expect(consumed.userId).toBe(auth.user.id);
    expect(consumed.sessionId).toBe(sessionId);

    await expect(
      cpBlue.authService.consumeWsTicket(ticket, "ws", undefined, { sessionId })
    ).rejects.toThrow(/invalid or already used/i);

    // 3. 跨实例 Bot 事件实时推送 + 进行中 Super-agent 副作用租约不被新槽误抢占
    const { bot } = await cpBlue.superagentOrchestrator.botDirectory.createBot(
      auth.activeOrg.id,
      { userId: auth.user.id, email: auth.user.email, displayName: "测试管理员" },
      { name: "升级值守助手", instructions: "测试" }
    );
    const receivedOnGreen: Array<{ seq: number; type: string }> = [];
    const unsubGreen = cpGreen.superagentOrchestrator.eventStore.subscribeSessionEvents(
      bot.dmSessionId,
      auth.user.id,
      (env) => {
        receivedOnGreen.push({ seq: env.seq, type: env.event.type });
      }
    );

    // 模拟 Blue 正在处理一条未过期的 sa_effects 副作用租约
    await sharedDb.query(
      `INSERT INTO sa_effects (bot_id, kind, key, payload, due_at, generation, attempts, lease_owner, lease_expires_at)
       VALUES ($1, 'relay', 'relay_active_1', '{"requestId":"relay_active_1","text":"hi"}'::jsonb, NOW(), 0, 0, 'cp_blue_1', NOW() + INTERVAL '2 minutes')`,
      [bot.id]
    );
    await cpGreen.superagentOrchestrator.bootstrapRecovery();
    const effectRow = await sharedDb.query<{ lease_owner: string | null }>(
      "SELECT lease_owner FROM sa_effects WHERE bot_id = $1 AND kind = 'relay' AND key = 'relay_active_1'",
      [bot.id]
    );
    // 仍在有效租约内的副作用任务绝不被 Green 抢占或清空
    expect(effectRow.rows[0]?.lease_owner).toBe("cp_blue_1");

    // Blue 写入群/Bot 会话消息后，Green 上的订阅者通过跨实例通道实时收到
    await cpBlue.superagentOrchestrator.chatSessions.sendChatMessage(
      auth.activeOrg.id,
      { userId: auth.user.id, displayName: "测试管理员" },
      { sessionId: bot.dmSessionId, content: "蓝槽发出的消息" }
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(receivedOnGreen.some((e) => e.type === "message.user")).toBe(true);
    unsubGreen();

    // 4. 在途 LLM 请求受优雅排空保护：Blue 调用 drain 后 /health/ready 立即 503、释放租约给 Green，但等待 LLM 完成后才排空
    const provRes = await cpBlue.app.inject({
      method: "POST",
      url: "/api/admin/providers",
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      payload: {
        name: "OpenAI Test",
        type: "openai",
        baseUrl: "http://127.0.0.1:9999/v1",
        apiKey: "sk-test-secret-key",
        enabled: true
      }
    });
    expect(provRes.statusCode).toBe(201);
    const providerId = (provRes.json() as { id: string }).id;
    const modelRes = await cpBlue.app.inject({
      method: "POST",
      url: "/api/admin/models",
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      payload: {
        providerId,
        modelKey: "gpt-4o",
        label: "GPT-4o",
        enabled: true
      }
    });
    expect(modelRes.statusCode).toBe(200);
    const modelId = (modelRes.json() as { id: string }).id;
    const llmToken = await cpBlue.authService.issueLlmExecutionToken({
      orgId: auth.activeOrg.id,
      userId: auth.user.id,
      workspaceId: sessionId
    });

    const inFlightLlmPromise = cpBlue.app.inject({
      method: "POST",
      url: `/llm/openai/${modelId}/chat/completions`,
      headers: {
        Authorization: `Bearer ${llmToken}`,
        "Content-Type": "application/json"
      },
      payload: { model: "gpt-4o", messages: [{ role: "user", content: "hello" }] }
    });
    await llmStarted;

    // 鉴权校验：无 ops token 拒绝 /internal/ops/status
    expect((await cpBlue.app.inject({ method: "GET", url: "/internal/ops/status" })).statusCode).toBe(
      401
    );

    const statusBeforeDrain = await cpBlue.app.inject({
      method: "GET",
      url: "/internal/ops/status",
      headers: { "X-Control-Plane-Ops-Token": OPS_TOKEN }
    });
    expect(statusBeforeDrain.statusCode).toBe(200);
    expect(statusBeforeDrain.json().inFlightLlmStreams).toBe(1);
    expect(statusBeforeDrain.json().canStopSafely).toBe(false);

    // 触发 Blue 优雅排空（不立即阻塞）
    let drainFinished = false;
    const drainPromise = cpBlue.drain({ timeoutMs: 10_000 }).then((r) => {
      drainFinished = true;
      return r;
    });

    await new Promise((r) => setTimeout(r, 40));
    expect((await cpBlue.app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(503);
    expect(drainFinished).toBe(false);

    // Blue 已主动释放租约，Green 立即接管调度 Leader
    expect(await cpGreen.scheduler.tryAcquireLeadership()).toBe(true);
    expect(cpGreen.scheduler.isLeader()).toBe(true);

    // 放行在途 LLM 响应：响应成功返回 200，随后 Blue 排空完成
    releaseLlm();
    const llmHttpRes = await inFlightLlmPromise;
    expect(llmHttpRes.statusCode).toBe(200);

    const drainResult = await drainPromise;
    expect(drainResult.drained).toBe(true);
    expect(drainResult.status.inFlightLlmStreams).toBe(0);
    expect(drainResult.status.canStopSafely).toBe(true);
  }, 20_000);

  it("rolls out new sandbox image without interrupting busy agents and upgrades them automatically once idle", async () => {
    const db = await createPgliteDatabase();
    cleanups.push(() => db.close());

    // 构造一个可控忙碌态的沙箱管理器：模拟会话 A 空闲、会话 B 正在执行任务
    let targetImageId = "sha256:img-v1";
    let spaceBBusy = true;
    const recreatedSpaces: string[] = [];
    const spaceImageIds = new Map<string, string>();
    const spaceServers = new Map<string, { url: string; close: () => Promise<void> }>();

    const startFakeSandboxHttp = async (spaceId: string) => {
      const http = await import("node:http");
      let draining = false;
      const srv = http.createServer((req, res) => {
        const url = req.url ?? "/";
        if (url === "/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (url === "/internal/status") {
          const busy = spaceId.includes("busy") ? spaceBBusy : false;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              mode: "sandbox",
              draining,
              busy,
              busyReasons: busy ? ["agent_run"] : [],
              activeRuns: busy ? 1 : 0,
              startingRuns: 0,
              activeBotInvocations: 0,
              pendingInterrupts: 0,
              activePtys: 0,
              activeSseStreams: 0,
              activeWsConnections: 0,
              startedAt: new Date().toISOString(),
              uptimeSec: 12
            })
          );
          return;
        }
        if (url === "/internal/drain") {
          const busy = spaceId.includes("busy") ? spaceBBusy : false;
          if (busy) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                drained: false,
                status: {
                  ok: true,
                  draining: false,
                  busy: true,
                  busyReasons: ["agent_run"],
                  activeRuns: 1,
                  startingRuns: 0,
                  activeBotInvocations: 0,
                  pendingInterrupts: 0,
                  activePtys: 0,
                  activeSseStreams: 0,
                  activeWsConnections: 0,
                  startedAt: new Date().toISOString(),
                  uptimeSec: 12
                }
              })
            );
            return;
          }
          draining = true;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ drained: true }));
          return;
        }
        if (url === "/rpc") {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              id?: unknown;
              method?: string;
              params?: { id?: string; title?: string };
            };
            res.writeHead(200, { "Content-Type": "application/json" });
            if (body.method === "session.create") {
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    id: body.params?.id ?? "sess_x",
                    title: body.params?.title ?? "会话",
                    status: "idle",
                    permissionMode: "auto",
                    workspaceRoot: "/workspace",
                    lastSeq: 0,
                    isUnread: false,
                    isPinned: false,
                    isArchived: false,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString()
                  }
                })
              );
              return;
            }
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const entry = {
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
      };
      spaceServers.set(spaceId, entry);
      return entry;
    };

    const mockSandboxMgr: ISandboxLifecycleManager = {
      getTargetImageInfo: async () => ({
        image: "tracking-harness/sandbox:latest",
        imageId: targetImageId
      }),
      ensureSandbox: async (userId, workspaceId, opts) => {
        let srv = spaceServers.get(workspaceId);
        if (!srv) {
          srv = await startFakeSandboxHttp(workspaceId);
          spaceImageIds.set(workspaceId, targetImageId);
        }
        return {
          sandboxId: `th-sandbox-${workspaceId}`,
          workspaceId,
          userId,
          status: "running",
          image: "tracking-harness/sandbox:latest",
          imageId: spaceImageIds.get(workspaceId) ?? targetImageId,
          serverUrl: srv.url,
          vncWsUrl: "",
          internalToken: opts?.internalToken ?? "tok",
          createdAt: new Date().toISOString()
        };
      },
      recreateSandbox: async (userId, workspaceId, opts) => {
        recreatedSpaces.push(workspaceId);
        const old = spaceServers.get(workspaceId);
        if (old) {
          await old.close();
          spaceServers.delete(workspaceId);
        }
        const srv = await startFakeSandboxHttp(workspaceId);
        spaceImageIds.set(workspaceId, targetImageId);
        return {
          sandboxId: `th-sandbox-${workspaceId}`,
          workspaceId,
          userId,
          status: "running",
          image: "tracking-harness/sandbox:latest",
          imageId: targetImageId,
          serverUrl: srv.url,
          vncWsUrl: "",
          internalToken: opts?.internalToken ?? "tok",
          createdAt: new Date().toISOString()
        };
      },
      stopSandbox: async () => true,
      listSandboxes: async (): Promise<SandboxEndpointInfo[]> =>
        Array.from(spaceServers.entries()).map(([wsId, srv]) => ({
          sandboxId: `th-sandbox-${wsId}`,
          workspaceId: wsId,
          userId: "u1",
          status: "running",
          image: "tracking-harness/sandbox:latest",
          imageId: spaceImageIds.get(wsId) ?? targetImageId,
          serverUrl: srv.url,
          vncWsUrl: "",
          internalToken: "tok",
          createdAt: new Date().toISOString()
        })),
      getSandbox: async (workspaceId) => {
        const srv = spaceServers.get(workspaceId);
        if (!srv) return null;
        return {
          sandboxId: `th-sandbox-${workspaceId}`,
          workspaceId,
          userId: "u1",
          status: "running",
          image: "tracking-harness/sandbox:latest",
          imageId: spaceImageIds.get(workspaceId) ?? targetImageId,
          serverUrl: srv.url,
          vncWsUrl: "",
          internalToken: "tok",
          createdAt: new Date().toISOString()
        };
      },
      close: async () => {
        for (const srv of spaceServers.values()) {
          await srv.close();
        }
        spaceServers.clear();
      }
    };
    cleanups.push(() => mockSandboxMgr.close());

    const cp = await createControlPlaneServer({
      db,
      sandboxManager: mockSandboxMgr,
      instanceId: "cp_rollout_1",
      slot: "blue",
      opsToken: OPS_TOKEN,
      sandboxUpgradeIdleGraceMs: 0,
      autoSyncModelCatalog: false,
      autoSandboxUpgradeLoop: false
    });
    cleanups.push(() => cp.close());

    const auth = await bootstrapAdmin(cp);

    // 创建一个只读审计员用于验证 RBAC 权限隔离
    await cp.orgUserService.createUser(
      auth.activeOrg.id,
      {
        email: "auditor@upgrade.test",
        displayName: "只读审计员",
        password: "Password123!",
        orgRole: "auditor"
      },
      { userId: auth.user.id, email: auth.user.email, platformRole: "platform_admin" }
    );
    const auditorLogin = await cp.authService.login({
      email: "auditor@upgrade.test",
      password: "Password123!"
    });

    // 在 v1 镜像下建立两个会话空间：空闲空间与忙碌空间
    await db.query(
      `INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, title, space_id, space_status, sandbox_id, sandbox_image, sandbox_image_id, internal_token_encrypted, upgrade_state)
       VALUES
         ('sess_idle_1', $1, $2, '空闲会话', 'csp_idle_1', 'running', 'th-sandbox-csp_idle_1', 'tracking-harness/sandbox:latest', 'sha256:img-v1', 'enc_1', 'current'),
         ('sess_busy_1', $1, $2, '工作中会话', 'csp_busy_1', 'running', 'th-sandbox-csp_busy_1', 'tracking-harness/sandbox:latest', 'sha256:img-v1', 'enc_2', 'current')`,
      [auth.activeOrg.id, auth.user.id]
    );
    await mockSandboxMgr.ensureSandbox(auth.user.id, "csp_idle_1");
    await mockSandboxMgr.ensureSandbox(auth.user.id, "csp_busy_1");

    // 模拟服务器发布新版沙箱镜像 v2
    targetImageId = "sha256:img-v2";

    // RBAC 校验：auditor 只读可查状态但不能触发滚动升级
    const auditorStatus = await cp.app.inject({
      method: "GET",
      url: "/api/admin/session-spaces/rollout-status",
      headers: { Authorization: `Bearer ${auditorLogin.accessToken}` }
    });
    expect(auditorStatus.statusCode).toBe(200);
    const auditorRollout = await cp.app.inject({
      method: "POST",
      url: "/api/admin/session-spaces/rollout",
      headers: { Authorization: `Bearer ${auditorLogin.accessToken}` }
    });
    expect(auditorRollout.statusCode).toBe(403);

    // 管理员触发零打断滚动升级
    const rolloutRes = await cp.app.inject({
      method: "POST",
      url: "/api/admin/session-spaces/rollout",
      headers: { Authorization: `Bearer ${auth.accessToken}` }
    });
    expect(rolloutRes.statusCode).toBe(200);
    const summary = rolloutRes.json() as {
      upgradedCount: number;
      pendingBusyCount: number;
      currentCount: number;
    };
    expect(summary.upgradedCount).toBe(1);
    expect(summary.currentCount).toBe(1);
    expect(summary.pendingBusyCount).toBe(1);

    // 关键断言：仅空闲空间被重建，工作中的空间绝未被重启打断！
    expect(recreatedSpaces).toEqual(["csp_idle_1"]);
    expect(spaceImageIds.get("csp_idle_1")).toBe("sha256:img-v2");
    expect(spaceImageIds.get("csp_busy_1")).toBe("sha256:img-v1");

    // 校验管理台会话空间列表能清晰看到忙碌空间处于 pending 且附带忙碌原因
    const listRes = await cp.app.inject({
      method: "GET",
      url: "/api/admin/session-spaces",
      headers: { Authorization: `Bearer ${auth.accessToken}` }
    });
    const list = listRes.json() as Array<{
      sessionId: string;
      upgradeState: string;
      busyReasons: string[];
    }>;
    const idleItem = list.find((x) => x.sessionId === "sess_idle_1");
    const busyItem = list.find((x) => x.sessionId === "sess_busy_1");
    expect(idleItem?.upgradeState).toBe("current");
    expect(busyItem?.upgradeState).toBe("pending");
    expect(busyItem?.busyReasons).toContain("agent_run");

    // 模拟工作中 Agent 完成本轮工作进入空闲 -> 后台巡检自动完成平滑升级
    spaceBBusy = false;
    expect(await cp.sandboxUpgradeService.tryAcquireLeadership()).toBe(true);
    const upgradedLater = await cp.sandboxUpgradeService.runPendingUpgradeTick();
    expect(upgradedLater).toBe(1);
    expect(recreatedSpaces).toEqual(["csp_idle_1", "csp_busy_1"]);
    expect(spaceImageIds.get("csp_busy_1")).toBe("sha256:img-v2");

    const finalSummary = await cp.sandboxUpgradeService.getRolloutSummary(auth.activeOrg.id);
    expect(finalSummary.currentCount).toBe(2);
    expect(finalSummary.pendingBusyCount).toBe(0);
  }, 20_000);

  it("recovers missing internalToken via getSandbox when rolling out idle bot sandboxes after control-plane restart", async () => {
    const db = await createPgliteDatabase();
    cleanups.push(() => db.close());

    const botSpaceId = "bot_rt_bot_idle_restart";
    const expectedToken = "bot-internal-token-secret";
    let removed = false;

    const botSrv = http.createServer((req, res) => {
      if (req.headers["x-harness-internal-token"] !== expectedToken) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      if (req.url === "/internal/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            mode: "sandbox",
            draining: false,
            busy: false,
            busyReasons: [],
            activeRuns: 0,
            startingRuns: 0,
            activeBotInvocations: 0,
            pendingInterrupts: 0,
            activePtys: 0,
            activeSseStreams: 0,
            activeWsConnections: 0,
            startedAt: new Date().toISOString(),
            uptimeSec: 120
          })
        );
        return;
      }
      if (req.url === "/internal/drain" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ drained: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => botSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => botSrv.close(() => resolve())));
    const port = (botSrv.address() as { port: number }).port;
    const serverUrl = `http://127.0.0.1:${port}`;

    const mockMgr: ISandboxLifecycleManager = {
      getTargetImageInfo: async () => ({
        image: "tracking-harness/sandbox:latest",
        imageId: "sha256:new-bot-img"
      }),
      ensureSandbox: async (userId, workspaceId) => ({
        sandboxId: `th-sandbox-${workspaceId}`,
        workspaceId,
        userId,
        status: "running",
        image: "tracking-harness/sandbox:latest",
        imageId: "sha256:new-bot-img",
        serverUrl,
        vncWsUrl: "",
        internalToken: expectedToken,
        createdAt: new Date().toISOString()
      }),
      stopSandbox: async () => true,
      removeSandbox: async (workspaceId) => {
        if (workspaceId === botSpaceId) removed = true;
        return true;
      },
      // 模拟蓝绿新槽位刚启动时 listSandboxes 内存缓存为空，internalToken 为 undefined
      listSandboxes: async () =>
        removed
          ? []
          : [
              {
                sandboxId: `th-sandbox-${botSpaceId}`,
                workspaceId: botSpaceId,
                userId: "u_owner",
                status: "running",
                image: "tracking-harness/sandbox:latest",
                imageId: "sha256:old-bot-img",
                serverUrl,
                vncWsUrl: "",
                internalToken: undefined,
                createdAt: new Date().toISOString()
              }
            ],
      // getSandbox 懒检容器环境变量并恢复 internalToken
      getSandbox: async (workspaceId) =>
        workspaceId === botSpaceId && !removed
          ? {
              sandboxId: `th-sandbox-${botSpaceId}`,
              workspaceId: botSpaceId,
              userId: "u_owner",
              status: "running",
              image: "tracking-harness/sandbox:latest",
              imageId: "sha256:old-bot-img",
              serverUrl,
              vncWsUrl: "",
              internalToken: expectedToken,
              createdAt: new Date().toISOString()
            }
          : null,
      close: async () => {}
    };

    const cp = await createControlPlaneServer({
      db,
      sandboxManager: mockMgr,
      jwtSecret: "jwt-secret-bot-rollout-32-chars!!",
      encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      autoSyncModelCatalog: false,
      autoSandboxUpgradeLoop: false
    });
    cleanups.push(() => cp.close());

    const summary = await cp.sandboxUpgradeService.triggerRollout();
    expect(removed).toBe(true);
    expect(summary.botSpacesOutdatedCount).toBe(0);
  }, 15_000);
});
