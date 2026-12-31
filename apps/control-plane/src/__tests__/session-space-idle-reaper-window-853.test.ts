/**
 * 闲置会话空间巡检候选窗口与分页防阻塞回归测试（Issue #853）：
 * 1. 验证存在 200 条以上旧共享例行任务记录（rtn_*）时，独立沙箱候选窗口自动排除共享记录，
 *    合格的独立云沙箱在首轮巡检即被正常回收；
 * 2. 验证存在 200 条以上会被重复跳过的独立会话（如升级中或未达各自组织超时阈值）时，
 *    Keyset 分页继续向后扫描，排在后面的合格独立沙箱不会被持续阻塞。
 *
 * @author ding.shichen
 */
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPgliteDatabase, runControlPlaneMigrations } from "../db/client.js";
import type { ISandboxLifecycleManager, SandboxEndpointInfo } from "../sandbox-manager.js";
import { AuditService } from "../services/audit-service.js";
import { SessionSpaceIdleReaper } from "../services/session-space-idle-reaper.js";

const teardownFns: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (teardownFns.length > 0) {
    const fn = teardownFns.pop()!;
    await fn().catch(() => {});
  }
});

async function startStubSandboxHttpServer(lastActivityAt: string) {
  const server = http.createServer((req, res) => {
    if (req.url === "/internal/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          draining: false,
          busy: false,
          activeRuns: 0,
          startingRuns: 0,
          activeBotInvocations: 0,
          pendingInterrupts: 0,
          activePtys: 0,
          activeSseStreams: 0,
          activeWsConnections: 0,
          activeBackgroundTasks: 0,
          startedAt: lastActivityAt,
          lastActivityAt,
          uptimeSec: 3600
        })
      );
      return;
    }
    if (req.url === "/internal/drain" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, drained: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  teardownFns.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      })
  );
  return { baseUrl: `http://127.0.0.1:${port}`, port };
}

describe("Issue #853: 闲置沙箱巡检窗口排除共享例行记录且不被重复跳过候选阻塞", () => {
  it("当存在 250 条更早活跃的 rtn_* 共享例行会话记录时，首轮巡检仍立即回收合格的独立云沙箱", async () => {
    const db = await createPgliteDatabase();
    teardownFns.push(() => db.close());
    await runControlPlaneMigrations(db);

    const orgId = "org_reap_853";
    const userId = "usr_reap_853";
    await db.query(
      `INSERT INTO cc_organizations (id, slug, name, session_space_idle_timeout_minutes)
       VALUES ($1, 'reap-853', 'Reap 853 Org', 10)`,
      [orgId]
    );
    await db.query(
      `INSERT INTO cc_users (id, email, display_name, password_hash)
       VALUES ($1, 'u853@test.local', 'U853', 'hash')`,
      [userId]
    );

    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const oneDayAgo = new Date(Date.now() - 86_400_000).toISOString();
    const freshRoutineActivity = new Date().toISOString();

    const sharedStub = await startStubSandboxHttpServer(freshRoutineActivity);
    const independentStub = await startStubSandboxHttpServer(oneDayAgo);

    // 写入 250 条旧的共享例行任务会话记录（last_active_at 早于独立会话，原 SQL LIMIT 200 会被其完全占满）
    await db.query(
      `INSERT INTO cc_cloud_sessions
       (id, org_id, owner_user_id, title, session_status, permission_mode, is_ephemeral,
        space_id, space_status, sandbox_id, last_active_at)
       SELECT
         'sess_rtn_' || LPAD(g::text, 4, '0'),
         $1, $2, '例行会话 ' || g, 'idle', 'auto', FALSE,
         'rtn_shared_space_' || LPAD(g::text, 4, '0'), 'running', 'sbx_rtn_' || g,
         $3::timestamptz + (g * INTERVAL '1 second')
       FROM generate_series(1, 250) AS g`,
      [orgId, userId, twoDaysAgo]
    );

    // 写入 1 条较新的独立云会话（已空闲 1 天，超过 10 分钟阈值）
    const independentSessionId = "sess_indep_target";
    const independentSpaceId = `csp_${independentSessionId}`;
    await db.query(
      `INSERT INTO cc_cloud_sessions
       (id, org_id, owner_user_id, title, session_status, permission_mode, is_ephemeral,
        space_id, space_status, sandbox_id, last_active_at)
       VALUES ($1, $2, $3, '目标独立会话', 'idle', 'auto', FALSE, $4, 'running', 'sbx_indep_1', $5::timestamptz)`,
      [independentSessionId, orgId, userId, independentSpaceId, oneDayAgo]
    );

    const stoppedSpaceIds: string[] = [];
    const liveSandboxes = new Map<string, SandboxEndpointInfo>([
      [
        "rtn_shared_space_1",
        {
          workspaceId: "rtn_shared_space_1",
          sandboxId: "sbx_rtn_1",
          userId,
          status: "running",
          serverUrl: sharedStub.baseUrl,
          vncWsUrl: sharedStub.baseUrl.replace("http", "ws"),
          internalToken: "tok-rtn",
          createdAt: twoDaysAgo
        }
      ],
      [
        independentSpaceId,
        {
          workspaceId: independentSpaceId,
          sandboxId: "sbx_indep_1",
          userId,
          status: "running",
          serverUrl: independentStub.baseUrl,
          vncWsUrl: independentStub.baseUrl.replace("http", "ws"),
          internalToken: "tok-indep",
          createdAt: oneDayAgo
        }
      ]
    ]);

    const sandboxManager: ISandboxLifecycleManager = {
      listSandboxes: vi.fn(async () => Array.from(liveSandboxes.values())),
      getSandbox: vi.fn(async (spaceId: string) => liveSandboxes.get(spaceId) ?? null),
      ensureSandbox: vi.fn(async () => {
        throw new Error("not expected");
      }),
      stopSandbox: vi.fn(async (spaceId: string) => {
        stoppedSpaceIds.push(spaceId);
        liveSandboxes.delete(spaceId);
        return true;
      }),
      close: vi.fn(async () => {})
    };

    const reaper = new SessionSpaceIdleReaper(db, sandboxManager, new AuditService(db), {
      defaultIdleTimeoutMs: 10 * 60_000
    });

    const tick = await reaper.runIdleReapTick({ forceIgnoreLeader: true });
    expect(tick.stoppedSessions).toBe(1);
    expect(stoppedSpaceIds).toEqual([independentSpaceId]);

    const targetRow = await db.query<{ space_status: string }>(
      "SELECT space_status FROM cc_cloud_sessions WHERE id = $1",
      [independentSessionId]
    );
    expect(targetRow.rows[0]?.space_status).toBe("stopped");
  }, 20_000);

  it("当超过 200 条更早的独立会话因正在升级被跳过时，单轮分页扫描仍会继续回收排在后面的合格独立沙箱", async () => {
    const db = await createPgliteDatabase();
    teardownFns.push(() => db.close());
    await runControlPlaneMigrations(db);

    const orgId = "org_reap_853_skip";
    const userId = "usr_reap_853_skip";
    await db.query(
      `INSERT INTO cc_organizations (id, slug, name, session_space_idle_timeout_minutes)
       VALUES ($1, 'reap-853-skip', 'Reap 853 Skip Org', 10)`,
      [orgId]
    );
    await db.query(
      `INSERT INTO cc_users (id, email, display_name, password_hash)
       VALUES ($1, 'u853-skip@test.local', 'U853Skip', 'hash')`,
      [userId]
    );

    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const oneDayAgo = new Date(Date.now() - 86_400_000).toISOString();
    const targetStub = await startStubSandboxHttpServer(oneDayAgo);

    // 写入 220 条排在前部且处于升级中（会被跳过）的独立会话
    await db.query(
      `INSERT INTO cc_cloud_sessions
       (id, org_id, owner_user_id, title, session_status, permission_mode, is_ephemeral,
        space_id, space_status, sandbox_id, last_active_at)
       SELECT
         'sess_upgrading_' || LPAD(g::text, 4, '0'),
         $1, $2, '升级中会话 ' || g, 'idle', 'auto', FALSE,
         'csp_upgrading_' || LPAD(g::text, 4, '0'), 'running', 'sbx_up_' || g,
         $3::timestamptz + (g * INTERVAL '1 second')
       FROM generate_series(1, 220) AS g`,
      [orgId, userId, twoDaysAgo]
    );

    // 第 221 条是合格的闲置独立会话
    const targetSessionId = "sess_indep_after_220";
    const targetSpaceId = `csp_${targetSessionId}`;
    await db.query(
      `INSERT INTO cc_cloud_sessions
       (id, org_id, owner_user_id, title, session_status, permission_mode, is_ephemeral,
        space_id, space_status, sandbox_id, last_active_at)
       VALUES ($1, $2, $3, '后续独立会话', 'idle', 'auto', FALSE, $4, 'running', 'sbx_after_220', $5::timestamptz)`,
      [targetSessionId, orgId, userId, targetSpaceId, oneDayAgo]
    );

    const stoppedSpaceIds: string[] = [];
    const liveSandboxes = new Map<string, SandboxEndpointInfo>([
      [
        targetSpaceId,
        {
          workspaceId: targetSpaceId,
          sandboxId: "sbx_after_220",
          userId,
          status: "running",
          serverUrl: targetStub.baseUrl,
          vncWsUrl: targetStub.baseUrl.replace("http", "ws"),
          internalToken: "tok-after-220",
          createdAt: oneDayAgo
        }
      ]
    ]);

    const sandboxManager: ISandboxLifecycleManager = {
      listSandboxes: vi.fn(async () => Array.from(liveSandboxes.values())),
      getSandbox: vi.fn(async (spaceId: string) => liveSandboxes.get(spaceId) ?? null),
      ensureSandbox: vi.fn(async () => {
        throw new Error("not expected");
      }),
      stopSandbox: vi.fn(async (spaceId: string) => {
        stoppedSpaceIds.push(spaceId);
        liveSandboxes.delete(spaceId);
        return true;
      }),
      close: vi.fn(async () => {})
    };

    const reaper = new SessionSpaceIdleReaper(db, sandboxManager, new AuditService(db), {
      defaultIdleTimeoutMs: 10 * 60_000,
      isSpaceUpgrading: (spaceId) => spaceId.startsWith("csp_upgrading_")
    });

    const tick = await reaper.runIdleReapTick({ forceIgnoreLeader: true });
    expect(tick.stoppedSessions).toBe(1);
    expect(stoppedSpaceIds).toEqual([targetSpaceId]);
  }, 20_000);
});
