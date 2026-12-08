import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createPgliteDatabase } from "../db/client.js";
import { WS_CLOSE_CODE_SPACE_IDLE_STOPPED } from "../routes/gateway-proxy-routes.js";
import { LocalProcessSandboxLifecycleManager } from "../sandbox-manager.js";
import { createControlPlaneServer } from "../server.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

async function createIsolatedControlPlane(options: {
  sandboxIdleTimeoutMs?: number;
  autoSandboxIdleReapLoop?: boolean;
  sandboxIdleScanIntervalMs?: number;
} = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-idle-reaper-"));
  const db = await createPgliteDatabase(path.join(tmpDir, "pglite"));
  const sandboxManager = new LocalProcessSandboxLifecycleManager(path.join(tmpDir, "sandboxes"));
  const cp = await createControlPlaneServer({
    db,
    sandboxManager,
    jwtSecret: "test-jwt-secret-for-idle-reaper-tests-12345",
    encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    autoSandboxUpgradeLoop: false,
    autoSandboxIdleReapLoop: options.autoSandboxIdleReapLoop ?? false,
    sandboxIdleTimeoutMs: options.sandboxIdleTimeoutMs,
    sandboxIdleScanIntervalMs: options.sandboxIdleScanIntervalMs
  });
  const baseUrl = await cp.listen(0, "127.0.0.1");
  cleanups.push(async () => {
    await cp.close();
    await db.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });
  return { cp, baseUrl, sandboxManager };
}

async function bootstrapAdmin(baseUrl: string) {
  const res = await fetch(`${baseUrl}/api/auth/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      orgName: "Idle Reaper Test Org",
      orgSlug: "idle-org",
      email: "admin@idle.test",
      displayName: "Admin",
      password: "Password123!"
    })
  });
  expect(res.status).toBe(201);
  return (await res.json()) as {
    accessToken: string;
    activeOrg: { id: string; sessionSpaceIdleTimeoutMinutes?: number };
    user: { id: string; email: string };
  };
}

async function rpcCall<T = unknown>(
  baseUrl: string,
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {}
): Promise<{ result?: T; error?: { code: number; message: string; data?: Record<string, unknown> } }> {
  const res = await fetch(`${baseUrl}/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      ...extraHeaders
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `req_${Date.now()}_${Math.random().toString(16).slice(2)}`,
      method,
      params
    })
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    result?: T;
    error?: { code: number; message: string; data?: Record<string, unknown> };
  };
}

describe("Cloud Session Space Idle Reaper", () => {
  it("automatically stops idle session space while preserving volume, disconnects WS with 4408, and seamlessly wakes up on next interaction", async () => {
    const { cp, baseUrl, sandboxManager } = await createIsolatedControlPlane({
      sandboxIdleTimeoutMs: 120
    });
    const admin = await bootstrapAdmin(baseUrl);
    expect(admin.activeOrg.sessionSpaceIdleTimeoutMinutes).toBe(30);

    // 1. 创建云端会话并写入一个工作区文件
    const createRes = await rpcCall<{ id: string }>(baseUrl, admin.accessToken, "session.create", {
      title: "长期闲置测试会话"
    });
    const sessionId = createRes.result!.id;
    const spaceId = `csp_${sessionId}`;
    expect((await sandboxManager.getSandbox(spaceId))?.status).toBe("running");

    const writeRes = await rpcCall(baseUrl, admin.accessToken, "workspace.writeFile", {
      sessionId,
      path: "notes.txt",
      content: "persist-after-idle-stop"
    });
    expect(writeRes.error).toBeUndefined();

    // 2. 模拟用户页签挂着 WS 订阅不动
    const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin.accessToken}`
      },
      body: JSON.stringify({ purpose: "ws", sessionId })
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const wsClosePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(ticket)}`);
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", sessionId, afterSeq: 0 }));
      });
      ws.on("close", (code, reasonBuf) => {
        resolve({ code, reason: reasonBuf.toString("utf8") });
      });
    });

    // 等订阅完成并超过 120ms 闲置阈值
    await new Promise((r) => setTimeout(r, 220));
    // 把 DB last_active_at 设为更早时间，验证停机后 last_active_at 不被篡改
    const originalActiveIso = new Date(Date.now() - 600_000).toISOString();
    await cp.db.query("UPDATE cc_cloud_sessions SET last_active_at = $1::timestamptz WHERE id = $2", [
      originalActiveIso,
      sessionId
    ]);

    const tick = await cp.sessionSpaceIdleReaper.runIdleReapTick({ forceIgnoreLeader: true });
    expect(tick.stoppedSessions).toBe(1);

    // 验证 WS 收到专用关闭码 4408（防止前端自动重连复活）
    const closed = await wsClosePromise;
    expect(closed.code).toBe(WS_CLOSE_CODE_SPACE_IDLE_STOPPED);

    // 验证容器已停、DB 状态为 stopped 且保留原始 last_active_at
    expect(await sandboxManager.getSandbox(spaceId)).toBeNull();
    const rowRes = await cp.db.query<{ space_status: string; last_active_at: Date | string }>(
      "SELECT space_status, last_active_at FROM cc_cloud_sessions WHERE id = $1",
      [sessionId]
    );
    expect(rowRes.rows[0]?.space_status).toBe("stopped");
    expect(new Date(rowRes.rows[0]!.last_active_at).toISOString()).toBe(originalActiveIso);

    // 验证写入了 session_space.auto_stop 审计日志
    const auditRes = await cp.db.query<{ action: string; target_id: string }>(
      "SELECT action, target_id FROM cc_audit_logs WHERE action = 'session_space.auto_stop' AND target_id = $1",
      [sessionId]
    );
    expect(auditRes.rows.length).toBe(1);

    // 3. 仅改会话标题/置顶/归档（metadata-only）不应唤醒已停止的容器
    const metaUpdateRes = await rpcCall<{ title: string; isPinned: boolean }>(
      baseUrl,
      admin.accessToken,
      "session.update",
      { sessionId, title: "休眠中改名", isPinned: true }
    );
    expect(metaUpdateRes.error).toBeUndefined();
    expect(metaUpdateRes.result?.title).toBe("休眠中改名");
    expect(metaUpdateRes.result?.isPinned).toBe(true);
    expect(await sandboxManager.getSandbox(spaceId)).toBeNull();

    // 4. 用户重新打开并读取文件：自动无缝唤醒，数据卷文件完好无损
    const readRes = await rpcCall<{ content: string }>(
      baseUrl,
      admin.accessToken,
      "workspace.readFile",
      { sessionId, path: "notes.txt" }
    );
    expect(readRes.error).toBeUndefined();
    expect(readRes.result?.content).toBe("persist-after-idle-stop");
    expect((await sandboxManager.getSandbox(spaceId))?.status).toBe("running");
  }, 20_000);

  it("reclaims idle spaces on demand when maxRunningSessionSpaces is reached, and cleans up orphaned ephemeral spaces", async () => {
    const { cp, baseUrl, sandboxManager } = await createIsolatedControlPlane({
      sandboxIdleTimeoutMs: 120
    });
    const admin = await bootstrapAdmin(baseUrl);

    // 将组织并发运行会话空间上限调为 1，并测试组织级 idleTimeoutMinutes 配置接口
    const patchRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin.accessToken}`
      },
      body: JSON.stringify({
        maxRunningSessionSpaces: 1,
        sessionSpaceIdleTimeoutMinutes: 15
      })
    });
    expect(patchRes.status).toBe(200);
    const updatedOrg = (await patchRes.json()) as {
      maxRunningSessionSpaces: number;
      sessionSpaceIdleTimeoutMinutes: number;
    };
    expect(updatedOrg.maxRunningSessionSpaces).toBe(1);
    expect(updatedOrg.sessionSpaceIdleTimeoutMinutes).toBe(15);

    // 创建会话 1（占满 1/1 名额）
    const s1 = (await rpcCall<{ id: string }>(baseUrl, admin.accessToken, "session.create", {
      title: "会话一"
    })).result!.id;

    // 趁会话 1 仍活跃时创建会话 2：应该被 429 限额拦截
    const blocked = await rpcCall(baseUrl, admin.accessToken, "session.create", { title: "会话二" });
    expect(blocked.error?.message).toContain("上限");

    // 等待超过 120ms 闲置阈值后，无需等定时巡检，直接创建会话 2 应自动先回收会话 1 再放行
    await new Promise((r) => setTimeout(r, 200));
    await cp.db.query(
      "UPDATE cc_cloud_sessions SET last_active_at = NOW() - INTERVAL '5 minutes' WHERE id = $1",
      [s1]
    );
    const s2Res = await rpcCall<{ id: string }>(baseUrl, admin.accessToken, "session.create", {
      title: "会话二"
    });
    expect(s2Res.error).toBeUndefined();
    const s2 = s2Res.result!.id;
    expect(await sandboxManager.getSandbox(`csp_${s1}`)).toBeNull();
    expect((await sandboxManager.getSandbox(`csp_${s2}`))?.status).toBe("running");

    // 放开并发上限至 5，验证孤儿临时会话超期自动彻底清理，且 DB 状态漂移自动对账
    await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin.accessToken}`
      },
      body: JSON.stringify({ maxRunningSessionSpaces: 5 })
    });

    const ephId = (await rpcCall<{ id: string }>(baseUrl, admin.accessToken, "session.create", {
      title: "孤儿临时对话",
      isEphemeral: true
    })).result!.id;
    const ghostId = (await rpcCall<{ id: string }>(baseUrl, admin.accessToken, "session.create", {
      title: "状态漂移会话"
    })).result!.id;
    // 模拟底层容器已意外退出但 DB 仍是 running
    await sandboxManager.stopSandbox(`csp_${ghostId}`);

    await new Promise((r) => setTimeout(r, 200));
    await cp.db.query(
      "UPDATE cc_cloud_sessions SET last_active_at = NOW() - INTERVAL '5 minutes' WHERE id IN ($1, $2)",
      [ephId, s2]
    );

    const tick = await cp.sessionSpaceIdleReaper.runIdleReapTick({ forceIgnoreLeader: true });
    expect(tick.cleanedEphemeral).toBe(1);
    expect(tick.reconciledSessions).toBe(1);
    expect(tick.stoppedSessions).toBe(1);

    // 孤儿临时会话记录已被删除
    const ephRow = await cp.db.query("SELECT id FROM cc_cloud_sessions WHERE id = $1", [ephId]);
    expect(ephRow.rows.length).toBe(0);
    // 状态漂移会话已被对账修正为 stopped
    const ghostRow = await cp.db.query<{ space_status: string }>(
      "SELECT space_status FROM cc_cloud_sessions WHERE id = $1",
      [ghostId]
    );
    expect(ghostRow.rows[0]?.space_status).toBe("stopped");
  }, 20_000);

  it("does not stop a space when sandbox reports recent activity even if DB last_active_at is stale, and syncs DB timestamp", async () => {
    const { cp, baseUrl, sandboxManager } = await createIsolatedControlPlane({
      sandboxIdleTimeoutMs: 5_000
    });
    const admin = await bootstrapAdmin(baseUrl);

    const sessionId = (await rpcCall<{ id: string }>(baseUrl, admin.accessToken, "session.create", {
      title: "沙箱内近期活跃会话"
    })).result!.id;
    const spaceId = `csp_${sessionId}`;

    // 故意把 DB last_active_at 改旧，但沙箱自身刚刚启动（lastActivityAt 距今 < 5s）
    const staleIso = new Date(Date.now() - 3_600_000).toISOString();
    await cp.db.query("UPDATE cc_cloud_sessions SET last_active_at = $1::timestamptz WHERE id = $2", [
      staleIso,
      sessionId
    ]);

    const tick = await cp.sessionSpaceIdleReaper.runIdleReapTick({ forceIgnoreLeader: true });
    expect(tick.stoppedSessions).toBe(0);
    expect((await sandboxManager.getSandbox(spaceId))?.status).toBe("running");

    // 验证 DB last_active_at 已被沙箱真实活跃时间回写刷新
    const rowRes = await cp.db.query<{ last_active_at: Date | string }>(
      "SELECT last_active_at FROM cc_cloud_sessions WHERE id = $1",
      [sessionId]
    );
    expect(new Date(rowRes.rows[0]!.last_active_at).getTime()).toBeGreaterThan(Date.parse(staleIso));
  }, 15_000);

  it("sends space_idle SSE event before closing stream on idle stop", async () => {
    const { cp, baseUrl } = await createIsolatedControlPlane({
      sandboxIdleTimeoutMs: 120
    });
    const admin = await bootstrapAdmin(baseUrl);

    const sessionId = (await rpcCall<{ id: string }>(baseUrl, admin.accessToken, "session.create", {
      title: "SSE 休眠通知测试"
    })).result!.id;

    const sseRes = await fetch(`${baseUrl}/events/${sessionId}?afterSeq=0`, {
      headers: { Authorization: `Bearer ${admin.accessToken}` }
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    await new Promise((r) => setTimeout(r, 200));
    await cp.db.query(
      "UPDATE cc_cloud_sessions SET last_active_at = NOW() - INTERVAL '5 minutes' WHERE id = $1",
      [sessionId]
    );

    const tickPromise = cp.sessionSpaceIdleReaper.runIdleReapTick({ forceIgnoreLeader: true });
    let collected = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
      if (collected.includes("event: space_idle")) break;
    }
    const tick = await tickPromise;
    expect(tick.stoppedSessions).toBe(1);
    expect(collected).toContain("event: space_idle");
  }, 15_000);
});
