import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthTokensResponse } from "@tracking-harness/protocol";
import { createPgliteDatabase, runControlPlaneMigrations } from "../db/client.js";
import type { ISandboxLifecycleManager, SandboxEndpointInfo } from "../sandbox-manager.js";
import { createControlPlaneServer } from "../server.js";
import { AuditService } from "../services/audit-service.js";
import {
  BrowserPoolService,
  DockerBrowserPoolManager,
  type BrowserSlotDescriptor,
  type IBrowserPoolManager
} from "../services/browser-pool-manager.js";
import { SandboxUpgradeService } from "../services/sandbox-upgrade-service.js";
import { SuperagentEffectsQueue } from "../superagent/effects.js";
import { SuperagentOutboxService } from "../superagent/outbox.js";
import { SuperagentSandboxClient } from "../superagent/sandbox-client.js";
import { LaterError, signSuperagentCallbackToken } from "../superagent/types.js";
import type { BotRow } from "../chat/types.js";
import { MockBrowserPoolManager } from "./helpers/mock-browser-pool-manager.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

describe("Reliability Guards (#649, #650, #651)", () => {
  it("#649: isolates auxiliary spaces by orgId during rollout and cancels drain on recreateSandbox failure", async () => {
    const db = await createPgliteDatabase();
    await runControlPlaneMigrations(db);
    cleanups.push(() => db.close());
    const audit = new AuditService(db);

    await db.query(
      `INSERT INTO cc_organizations (id, slug, name) VALUES ('org_a', 'org-a', 'Org A'), ('org_b', 'org-b', 'Org B')`
    );
    await db.query(
      `INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status)
       VALUES ('u_a', 'a@test.dev', 'A', 'h', 'user', 'active'), ('u_b', 'b@test.dev', 'B', 'h', 'user', 'active')`
    );
    await db.query(
      `INSERT INTO cc_bots (id, org_id, owner_user_id, name, dm_session_id, runtime_space_id)
       VALUES ('bot_a', 'org_a', 'u_a', 'Bot A', 'dm_bot_a', 'bot_space_a'),
              ('bot_b', 'org_b', 'u_b', 'Bot B', 'dm_bot_b', 'bot_space_b')`
    );

    // 模拟两个例行任务容器与两个 Bot 容器的 HTTP /internal/drain & /internal/drain/cancel 端点
    const drainCalls: string[] = [];
    const cancelDrainCalls: string[] = [];
    const mockSrv = http.createServer((req, res) => {
      const url = req.url ?? "";
      const spaceHeader = String(req.headers["x-space"] ?? url);
      res.setHeader("Content-Type", "application/json");
      if (url.startsWith("/internal/status")) {
        res.end(JSON.stringify({ busy: false, activeRuns: 0, draining: false }));
        return;
      }
      if (url.startsWith("/internal/drain/cancel")) {
        cancelDrainCalls.push(spaceHeader);
        res.end(JSON.stringify({ draining: false }));
        return;
      }
      if (url.startsWith("/internal/drain")) {
        drainCalls.push(spaceHeader);
        res.end(JSON.stringify({ drained: true, busy: false }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((resolve) => mockSrv.listen(0, "127.0.0.1", resolve));
    const port = (mockSrv.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => mockSrv.close(() => resolve())));

    const stoppedSpaces: string[] = [];
    const recreatedSpaces: string[] = [];

    const nowIso = new Date().toISOString();
    const sandboxes: SandboxEndpointInfo[] = [
      {
        sandboxId: "sbx_bot_a",
        workspaceId: "bot_space_a",
        userId: "u_a",
        serverUrl: `http://127.0.0.1:${port}`,
        vncWsUrl: "",
        createdAt: nowIso,
        status: "running",
        image: "sandbox:old",
        imageId: "img_old",
        internalToken: "tok_a"
      },
      {
        sandboxId: "sbx_bot_b",
        workspaceId: "bot_space_b",
        userId: "u_b",
        serverUrl: `http://127.0.0.1:${port}`,
        vncWsUrl: "",
        createdAt: nowIso,
        status: "running",
        image: "sandbox:old",
        imageId: "img_old",
        internalToken: "tok_b"
      },
      {
        sandboxId: "sbx_rtn_a",
        workspaceId: "rtn_org_a_u_a",
        userId: "u_a",
        serverUrl: `http://127.0.0.1:${port}`,
        vncWsUrl: "",
        createdAt: nowIso,
        status: "running",
        image: "sandbox:old",
        imageId: "img_old",
        internalToken: "tok_ra"
      },
      {
        sandboxId: "sbx_rtn_b",
        workspaceId: "rtn_org_b_u_b",
        userId: "u_b",
        serverUrl: `http://127.0.0.1:${port}`,
        vncWsUrl: "",
        createdAt: nowIso,
        status: "running",
        image: "sandbox:old",
        imageId: "img_old",
        internalToken: "tok_rb"
      }
    ];

    const fakeManager: ISandboxLifecycleManager = {
      ensureSandbox: async () => sandboxes[0]!,
      getSandbox: async (wsId) => sandboxes.find((s) => s.workspaceId === wsId) ?? null,
      listSandboxes: async () => sandboxes,
      stopSandbox: async (wsId) => {
        stoppedSpaces.push(wsId);
        return true;
      },
      removeSandbox: async () => true,
      recreateSandbox: async (_u, wsId) => {
        recreatedSpaces.push(wsId);
        // 模拟 rtn_org_a_u_a 重建失败，验证必须触发 cancelDrainBestEffort 避免永久 draining 死锁
        throw new Error("docker create failed");
      },
      getTargetImageInfo: async (img) => ({ image: img ?? "sandbox:new", imageId: "img_new" }),
      close: async () => {}
    };

    const upgradeSvc = new SandboxUpgradeService(db, fakeManager, audit);

    // 1. org_a 汇总只统计 org_a 的 2 个过期辅助空间，不含 org_b
    const summaryA = await upgradeSvc.getRolloutSummary("org_a");
    expect(summaryA.botSpacesOutdatedCount).toBe(2);

    // 2. org_a 触发滚动升级，严禁触碰 org_b 的 bot_space_b 或 rtn_org_b_u_b
    await upgradeSvc.triggerRollout({ orgId: "org_a" });
    expect(stoppedSpaces).toEqual(["bot_space_a"]);
    expect(recreatedSpaces).toEqual(["rtn_org_a_u_a"]);
    expect(stoppedSpaces).not.toContain("bot_space_b");
    expect(recreatedSpaces).not.toContain("rtn_org_b_u_b");

    // 3. rtn_org_a_u_a 重建失败后必须调用 /internal/drain/cancel 解除 draining 锁死
    expect(drainCalls.length).toBeGreaterThanOrEqual(2);
    expect(cancelDrainCalls.length).toBeGreaterThanOrEqual(1);
  }, 25_000);

  it("#650: prevents worker slot leaks, fences onExhausted on stale generation, orders same-tx outbox by seq, and terminates exhausted outbox items", async () => {
    const db = await createPgliteDatabase();
    await runControlPlaneMigrations(db);
    cleanups.push(() => db.close());

    await db.query(`INSERT INTO cc_organizations (id, slug, name) VALUES ('org_sa', 'org-sa', 'SA Org')`);
    await db.query(
      `INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status)
       VALUES ('u_sa', 'sa@test.dev', 'SA', 'h', 'user', 'active')`
    );
    await db.query(
      `INSERT INTO cc_bots (id, org_id, owner_user_id, name, dm_session_id, runtime_space_id)
       VALUES ('bot_sa', 'org_sa', 'u_sa', 'Bot SA', 'dm_bot_sa', 'bot_space_sa')`
    );

    const botRow: BotRow = {
      id: "bot_sa",
      org_id: "org_sa",
      owner_user_id: "u_sa",
      name: "Bot SA",
      runtime_space_id: "bot_space_sa"
    } as BotRow;

    // 1. 测试 deliverToWorker 失败释放槽位 & stopWorker 在沙箱停机 / stopped:false 时释放槽位
    let sandboxRunning = true;
    const stopServer = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/internal/superagent/worker/deliver") {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: "sandbox overloaded" }));
        return;
      }
      if (req.url === "/internal/superagent/worker/stop") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          const body = JSON.parse(raw || "{}") as { assignmentId?: string };
          if (body.assignmentId === "asg_mismatch") {
            res.end(JSON.stringify({ stopped: false, reason: "assignment_mismatch" }));
          } else {
            res.end(JSON.stringify({ stopped: false, reason: "not_running" }));
          }
        });
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((resolve) => stopServer.listen(0, "127.0.0.1", resolve));
    const stopPort = (stopServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => stopServer.close(() => resolve())));

    const nowSaIso = new Date().toISOString();
    const fakeSandboxMgr: ISandboxLifecycleManager = {
      ensureSandbox: async () => ({
        sandboxId: "sbx_sa",
        workspaceId: "bot_space_sa",
        userId: "u_sa",
        serverUrl: `http://127.0.0.1:${stopPort}`,
        vncWsUrl: "",
        createdAt: nowSaIso,
        status: "running",
        internalToken: "tok_sa"
      }),
      getSandbox: async () =>
        sandboxRunning
          ? {
              sandboxId: "sbx_sa",
              workspaceId: "bot_space_sa",
              userId: "u_sa",
              serverUrl: `http://127.0.0.1:${stopPort}`,
              vncWsUrl: "",
              createdAt: nowSaIso,
              status: "running",
              internalToken: "tok_sa"
            }
          : null,
      listSandboxes: async () => [],
      stopSandbox: async () => true,
      close: async () => {}
    };

    const client = new SuperagentSandboxClient({
      sandboxManager: fakeSandboxMgr,
      callbackSecret: "secret_sa",
      resolveControlPlaneCallbackUrl: () => "http://127.0.0.1:17721",
      buildRuntimeContextHeader: async () => "ctx_b64",
      resolveBotRoleModels: async () => ({
        router: { modelId: "m1" },
        worker: { modelId: "m1" },
        maxWorkers: 1
      })
    });

    // deliverToWorker 失败不得泄漏槽位（maxWorkers=1，失败后另一 ticket 仍可获取槽位）
    await expect(
      client.deliverToWorker(botRow, "u_sa", {
        ticketId: "tkt_fail",
        assignmentId: "asg_fail",
        sessionId: "sa-worker-tkt_fail",
        messages: []
      })
    ).rejects.toThrow();
    expect(client.hasFreeWorkerSlot("bot_sa", "tkt_other", 1)).toBe(true);

    // stopWorker 对已崩溃退出（stopped: false, reason: not_running）的 Worker 释放槽位
    client.markWorkerSlotHeld("bot_sa", "tkt_dead");
    expect(client.hasFreeWorkerSlot("bot_sa", "tkt_other", 1)).toBe(false);
    await client.stopWorker(botRow, {
      ticketId: "tkt_dead",
      assignmentId: "asg_dead",
      sessionId: "sa-worker-tkt_dead",
      reason: "cancelled"
    });
    expect(client.hasFreeWorkerSlot("bot_sa", "tkt_other", 1)).toBe(true);

    // stopWorker 对 assignment_mismatch 不误释放新 assignment 槽位
    client.markWorkerSlotHeld("bot_sa", "tkt_live");
    await client.stopWorker(botRow, {
      ticketId: "tkt_live",
      assignmentId: "asg_mismatch",
      sessionId: "sa-worker-tkt_live",
      reason: "stale"
    });
    expect(client.hasFreeWorkerSlot("bot_sa", "tkt_other", 1)).toBe(false);

    // 沙箱已停机时，带 assignmentId 的 stopWorker 也必须释放槽位
    sandboxRunning = false;
    await client.stopWorker(botRow, {
      ticketId: "tkt_live",
      assignmentId: "asg_1",
      sessionId: "sa-worker-tkt_live",
      reason: "stopped"
    });
    expect(client.hasFreeWorkerSlot("bot_sa", "tkt_other", 1)).toBe(true);

    // 2. 测试 sa_effects fencing 保护 onExhausted：旧 generation 失败不得触发 onExhausted
    const queue = new SuperagentEffectsQueue(db, { instanceId: "inst-1" });
    cleanups.push(async () => {
      queue.stop();
    });
    const exhaustedKeys: string[] = [];
    let releaseFirstRun!: () => void;
    const firstRunGate = new Promise<void>((r) => {
      releaseFirstRun = r;
    });
    let firstRunStartedResolve!: () => void;
    const firstRunStarted = new Promise<void>((r) => {
      firstRunStartedResolve = r;
    });
    let runCount = 0;

    queue.register("launch", {
      limit: () => 2,
      initialBackoffMs: 10,
      maxBackoffMs: 50,
      maxAttempts: 1,
      run: async () => {
        runCount += 1;
        if (runCount === 1) {
          firstRunStartedResolve();
          await firstRunGate;
          throw new Error("stale failure");
        }
        // 第 2 次（新 generation）成功完成
      },
      onExhausted: async (_botId, key) => {
        exhaustedKeys.push(key);
      }
    });

    await queue.enqueue(db, "bot_sa", "launch", "asg_fence", {
      ticketId: "tkt_f",
      assignmentId: "asg_fence"
    });
    queue.start();
    await firstRunStarted;

    // 在旧任务运行期间，新事件重新 enqueue 推进 generation + 1
    await queue.enqueue(db, "bot_sa", "launch", "asg_fence", {
      ticketId: "tkt_f",
      assignmentId: "asg_fence"
    });
    // 放行旧任务失败：因 generation 已被推进，UPDATE rowCount === 0，绝不误触发 onExhausted
    releaseFirstRun();
    await new Promise((r) => setTimeout(r, 120));
    expect(exhaustedKeys).toEqual([]);
    await queue.stop();

    // 3. 测试 sa_outbox 同事务单调 seq 保序与重试耗尽终结状态
    const delivered: string[] = [];
    const effects2 = new SuperagentEffectsQueue(db, { instanceId: "inst-2" });
    const outbox = new SuperagentOutboxService(db, effects2, async (msg) => {
      delivered.push(msg.outboxId);
      return { ok: true };
    });

    // 同一事务内写入两条同 order_key 消息（created_at 完全相同，仅靠 seq 区分先后）
    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO sa_outbox (id, bot_id, ticket_id, channel, kind, text, status, order_key)
         VALUES ('ob_first', 'bot_sa', 'tkt_ord', '{"source":"chat","thread":"c1","address":{}}'::jsonb, 'reply', 'first', 'pending', 'tkt_ord::c1'),
                ('ob_second', 'bot_sa', 'tkt_ord', '{"source":"chat","thread":"c1","address":{}}'::jsonb, 'reply', 'second', 'pending', 'tkt_ord::c1')`
      );
    });

    // 先尝试派发第二条：因第一条 seq 更小，必须抛 LaterError 等待保序
    await expect(outbox.dispatchOutboxItem("bot_sa", "ob_second")).rejects.toBeInstanceOf(LaterError);
    expect(delivered).toEqual([]);

    // 若第一条重试耗尽终结为 dropped，第二条立刻顺利投递且第一条不再滞留 pending
    await outbox.markExhausted("bot_sa", "ob_first", "channel failed 5 times");
    const firstRow = await db.query<{ status: string; dropped_reason: string | null }>(
      `SELECT status, dropped_reason FROM sa_outbox WHERE id = 'ob_first'`
    );
    expect(firstRow.rows[0]?.status).toBe("dropped");
    expect(firstRow.rows[0]?.dropped_reason).toContain("channel failed 5 times");

    await outbox.dispatchOutboxItem("bot_sa", "ob_second");
    expect(delivered).toEqual(["ob_second"]);
  }, 25_000);

  it("#651: rejects ended JSONB bot ticket with 409, awaits destroySlot on maxSessionsPerSlot, and destroys dirty slot when closeSession fails", async () => {
    const callbackSecret = "bp-651-secret";
    const mockPool = new MockBrowserPoolManager();
    const cp = await createControlPlaneServer({
      browserPoolManager: mockPool,
      superagentCallbackSecret: callbackSecret
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(() => cp.close());

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "BP 651 Org",
        email: "bp651@test.dev",
        displayName: "Admin",
        password: "Password123!"
      })
    });
    const auth = (await bootRes.json()) as AuthTokensResponse;

    await cp.db.query(
      `INSERT INTO cc_bots (id, org_id, owner_user_id, name, dm_session_id, runtime_space_id)
       VALUES ('bot_651', $1, $2, 'Bot 651', 'dm_bot_651', 'bot_space_651')`,
      [auth.activeOrg.id, auth.user.id]
    );
    await cp.db.query(
      `INSERT INTO sa_tickets (id, bot_id, title, short_name, decision_id, mandate, origin, ended, created_at, updated_at)
       VALUES ('tkt_ended_651', 'bot_651', 'Done', 'done-651', 'dec_651', '{"goal":"Goal"}'::jsonb, '{"source":"chat","thread":"th1","address":{}}'::jsonb, '{"at":"2026-12-21T00:00:00Z","by":"worker","outcome":"completed"}'::jsonb, NOW(), NOW())`
    );

    // 1. 已结束工单（JSONB 对象 ended）申请浏览器租约必须稳定返回 409 TICKET_NOT_ACTIVE
    const cbToken = signSuperagentCallbackToken(callbackSecret, "bot_651", "bot_space_651");
    const acquireRes = await fetch(`${baseUrl}/internal/browser/leases/acquire`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-superagent-callback-token": cbToken
      },
      body: JSON.stringify({
        scopeKind: "bot",
        scopeId: "bot_651",
        ticketId: "tkt_ended_651"
      })
    });
    expect(acquireRes.status).toBe(409);
    const acquireErr = (await acquireRes.json()) as { code?: string };
    expect(acquireErr.code).toBe("TICKET_NOT_ACTIVE");

    // 2. DockerBrowserPoolManager.closeSession 达到 maxSessionsPerSlot 时同步标记 draining 并 await destroySlot
    const events: string[] = [];
    const dockerPool = new DockerBrowserPoolManager({
      maxSessionsPerSlot: 2,
      fetchImpl: async () =>
        new Response(JSON.stringify({ closed: true, sessionsServed: 2 }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        })
    });
    vi.spyOn(dockerPool, "destroySlot").mockImplementation(async (slotId) => {
      await new Promise((r) => setTimeout(r, 30));
      events.push(`destroyed:${slotId}`);
      return true;
    });
    const slot: BrowserSlotDescriptor = {
      slotId: "slot_max_1",
      containerId: "cid_1",
      internalUrl: "http://127.0.0.1:19999",
      token: "tok",
      status: "leased",
      sessionsServed: 1,
      activeLeaseId: "lease_1",
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString()
    };
    await dockerPool.closeSession(slot, "lease_1");
    // closeSession 返回前容器已同步销毁且状态从未切为 idle
    expect(slot.status).toBe("draining");
    expect(events).toEqual(["destroyed:slot_max_1"]);

    // 3. BrowserPoolService.releaseLease 在 closeSession 抛错时必须主动销毁故障槽位
    const destroyedSlots: string[] = [];
    const failingManager: IBrowserPoolManager = {
      mode: "local",
      listSlots: async () => [],
      allocateSlot: async () => ({
        slotId: "slot_dirty_1",
        containerId: "cid_dirty",
        internalUrl: "http://127.0.0.1:19998",
        token: "tok_dirty",
        status: "idle",
        sessionsServed: 0,
        activeLeaseId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString()
      }),
      openSession: async (_slot, input) => ({
        leaseId: input.leaseId,
        status: "leased",
        cdpWsUrl: "ws://127.0.0.1:19998/cdp",
        vncWsUrl: "ws://127.0.0.1:19998/vnc",
        sessionsServed: 1
      }),
      openTakeover: async (_slot, leaseId) => ({
        leaseId,
        vncActive: true,
        vncWsUrl: "ws://127.0.0.1:19998/vnc"
      }),
      closeTakeover: async (_slot, leaseId) => ({ leaseId, vncActive: false }),
      closeSession: async () => {
        throw new Error("slot unresponsive");
      },
      destroySlot: async (slotId) => {
        destroyedSlots.push(slotId);
        return true;
      },
      ensureWarmPool: async () => 0,
      close: async () => {}
    };

    const bpSvc = new BrowserPoolService(cp.db, failingManager, cp.auditService, { enabled: true });
    const lease = await bpSvc.acquireLease({
      orgId: auth.activeOrg.id,
      userId: auth.user.id,
      scopeKind: "session_space",
      scopeId: "sess_dirty_1",
      cdpProxyBaseUrl: baseUrl,
      vncPublicBaseUrl: baseUrl
    });
    const rel = await bpSvc.releaseLease(lease.leaseId, "released");
    expect(rel.released).toBe(true);
    expect(destroyedSlots).toEqual(["slot_dirty_1"]);
  }, 25_000);
});
