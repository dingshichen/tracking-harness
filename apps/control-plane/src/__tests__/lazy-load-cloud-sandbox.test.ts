import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SessionDetail, SessionExportResult } from "@tracking-harness/protocol";
import { describe, expect, it } from "vitest";
import { createPgliteDatabase } from "../db/client.js";
import { LocalProcessSandboxLifecycleManager } from "../sandbox-manager.js";
import { createControlPlaneServer } from "../server.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

async function createIsolatedControlPlane(options: { sandboxIdleTimeoutMs?: number } = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-lazy-sandbox-"));
  const db = await createPgliteDatabase(path.join(tmpDir, "pglite"));
  const sandboxManager = new LocalProcessSandboxLifecycleManager(path.join(tmpDir, "sandboxes"));
  const cp = await createControlPlaneServer({
    db,
    sandboxManager,
    jwtSecret: "test-jwt-secret-for-lazy-sandbox-tests-12345",
    encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    autoSandboxUpgradeLoop: false,
    autoSandboxIdleReapLoop: false,
    sandboxIdleTimeoutMs: options.sandboxIdleTimeoutMs ?? 120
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
      orgName: "Lazy Sandbox Org",
      orgSlug: "lazy-sandbox-org",
      email: "admin@lazy.test",
      displayName: "Admin",
      password: "Password123!"
    })
  });
  expect(res.status).toBe(201);
  return (await res.json()) as {
    accessToken: string;
    activeOrg: { id: string };
    user: { id: string; email: string };
  };
}

async function setupMockModel(baseUrl: string, accessToken: string) {
  const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      name: "Mock Provider",
      type: "mock",
      enabled: true
    })
  });
  expect(provRes.status).toBe(201);
  const prov = (await provRes.json()) as { id: string };

  const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      providerId: prov.id,
      modelKey: "mock-echo",
      label: "Mock Lazy Model",
      enabled: true
    })
  });
  expect(modelRes.status).toBe(200);
  return (await modelRes.json()) as { id: string };
}

async function rpcCall<T = unknown>(
  baseUrl: string,
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {}
): Promise<{
  result?: T;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}> {
  const res = await fetch(`${baseUrl}/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`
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

async function waitForSessionIdle(
  baseUrl: string,
  accessToken: string,
  sessionId: string,
  timeoutMs = 8000
): Promise<SessionDetail> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await rpcCall<SessionDetail>(baseUrl, accessToken, "session.get", { sessionId });
    if (
      res.result &&
      res.result.session.status === "idle" &&
      res.result.events.some((ev) => ev.event.type === "message.completed")
    ) {
      return res.result;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for session ${sessionId} to complete`);
}

describe("Lazy Load Cloud Sandbox", () => {
  it("captures offline snapshot before idle stop, serves dormant history & export without waking sandbox, and wakes only on dialogue or explicit wake", async () => {
    const { cp, baseUrl, sandboxManager } = await createIsolatedControlPlane({
      sandboxIdleTimeoutMs: 120
    });
    const admin = await bootstrapAdmin(baseUrl);
    const model = await setupMockModel(baseUrl, admin.accessToken);

    // 1. 创建云端会话并完成一轮对话
    const createRes = await rpcCall<{ id: string }>(baseUrl, admin.accessToken, "session.create", {
      title: "历史懒加载测试",
      modelId: model.id
    });
    const sessionId = createRes.result!.id;
    const spaceId = `csp_${sessionId}`;
    expect((await sandboxManager.getSandbox(spaceId))?.status).toBe("running");

    const sendRes = await rpcCall<{ accepted: boolean }>(
      baseUrl,
      admin.accessToken,
      "session.send",
      {
        sessionId,
        content: "请记住暗号：懒加载沙箱",
        attachments: []
      }
    );
    expect(sendRes.error).toBeUndefined();
    expect(sendRes.result?.accepted).toBe(true);

    const liveDetail = await waitForSessionIdle(baseUrl, admin.accessToken, sessionId);
    expect(liveDetail.spaceStatus).toBe("running");
    expect(liveDetail.snapshotUnavailable).toBeUndefined();
    expect(liveDetail.events.some((e) => e.event.type === "message.user")).toBe(true);
    expect(liveDetail.events.some((e) => e.event.type === "message.completed")).toBe(true);

    // 删除已生成的在线快照以专门验证停机前自动采集
    await cp.db.query("DELETE FROM cc_cloud_session_snapshots WHERE session_id = $1", [sessionId]);

    // 2. 触发闲置自动停机：验证停机前自动补写离线快照且 last_active_at 不被篡改
    await new Promise((r) => setTimeout(r, 200));
    const originalActiveIso = new Date(Date.now() - 600_000).toISOString();
    await cp.db.query("UPDATE cc_cloud_sessions SET last_active_at = $1::timestamptz WHERE id = $2", [
      originalActiveIso,
      sessionId
    ]);
    const tick = await cp.sessionSpaceIdleReaper.runIdleReapTick({ forceIgnoreLeader: true });
    expect(tick.stoppedSessions).toBe(1);
    expect(await sandboxManager.getSandbox(spaceId)).toBeNull();

    const rowAfterStop = await cp.db.query<{ space_status: string; last_active_at: Date | string }>(
      "SELECT space_status, last_active_at FROM cc_cloud_sessions WHERE id = $1",
      [sessionId]
    );
    expect(rowAfterStop.rows[0]?.space_status).toBe("stopped");
    expect(new Date(rowAfterStop.rows[0]!.last_active_at).toISOString()).toBe(originalActiveIso);

    // 3. 休眠态只读浏览：session.get、只读辅助 RPC 与离线导出均不得唤醒容器
    const dormantDetailRes = await rpcCall<SessionDetail>(
      baseUrl,
      admin.accessToken,
      "session.get",
      { sessionId }
    );
    expect(dormantDetailRes.error).toBeUndefined();
    expect(dormantDetailRes.result?.spaceStatus).toBe("stopped");
    expect(dormantDetailRes.result?.snapshotUnavailable).toBeUndefined();
    expect(
      dormantDetailRes.result?.events.some(
        (e) => e.event.type === "message.user" && e.event.content.includes("懒加载沙箱")
      )
    ).toBe(true);
    expect(await sandboxManager.getSandbox(spaceId)).toBeNull();

    // 休眠期间重命名与置顶，应即时反映在只读详情中且不唤醒容器
    await rpcCall(baseUrl, admin.accessToken, "session.update", {
      sessionId,
      title: "休眠后改名",
      isPinned: true
    });
    const renamedDetail = await rpcCall<SessionDetail>(baseUrl, admin.accessToken, "session.get", {
      sessionId
    });
    expect(renamedDetail.result?.session.title).toBe("休眠后改名");
    expect(renamedDetail.result?.session.isPinned).toBe(true);
    expect(await sandboxManager.getSandbox(spaceId)).toBeNull();

    // 伴随的只读检查器 RPC 全部免唤醒返回兜底数据
    const [envRes, treeRes, searchRes, traceRes, statsRes, termRes] = await Promise.all([
      rpcCall<{ mode: string; hostLabel: string }>(baseUrl, admin.accessToken, "workspace.env", {
        sessionId
      }),
      rpcCall<unknown[]>(baseUrl, admin.accessToken, "workspace.tree", { sessionId, maxDepth: 3 }),
      rpcCall<{ paths: string[]; truncated: boolean }>(
        baseUrl,
        admin.accessToken,
        "workspace.searchFiles",
        { sessionId, query: "hello" }
      ),
      rpcCall<{ runs: unknown[] }>(baseUrl, admin.accessToken, "trace.listRuns", { sessionId }),
      rpcCall<{ totalRuns: number }>(baseUrl, admin.accessToken, "trace.stats", { sessionId }),
      rpcCall<unknown[]>(baseUrl, admin.accessToken, "terminal.list", { sessionId })
    ]);
    expect(envRes.result?.mode).toBe("sandbox");
    expect(treeRes.result).toEqual([]);
    expect(searchRes.result).toEqual({ paths: [], truncated: false });
    expect(traceRes.result).toEqual({ runs: [] });
    expect(statsRes.result?.totalRuns).toBe(0);
    expect(termRes.result).toEqual([]);
    expect(await sandboxManager.getSandbox(spaceId)).toBeNull();

    // 离线导出历史会话同样不唤醒容器
    const exportRes = await rpcCall<SessionExportResult>(
      baseUrl,
      admin.accessToken,
      "session.export",
      { sessionId, format: "markdown" }
    );
    expect(exportRes.error).toBeUndefined();
    expect(exportRes.result?.content).toContain("懒加载沙箱");
    expect(await sandboxManager.getSandbox(spaceId)).toBeNull();

    // 4. 用户继续发送消息：此时才真正唤醒容器并延续上下文
    const followUpSend = await rpcCall<{ accepted: boolean }>(
      baseUrl,
      admin.accessToken,
      "session.send",
      {
        sessionId,
        content: "继续第二轮对话",
        attachments: []
      }
    );
    expect(followUpSend.error).toBeUndefined();
    expect(followUpSend.result?.accepted).toBe(true);
    expect((await sandboxManager.getSandbox(spaceId))?.status).toBe("running");

    const wokenDetail = await waitForSessionIdle(baseUrl, admin.accessToken, sessionId);
    expect(wokenDetail.spaceStatus).toBe("running");
    expect(
      wokenDetail.events.some(
        (e) => e.event.type === "message.user" && e.event.content.includes("继续第二轮对话")
      )
    ).toBe(true);
  }, 25_000);

  it("strictly does not wake legacy stopped sessions without snapshots until explicitly woken, then caches snapshot", async () => {
    const { cp, baseUrl, sandboxManager } = await createIsolatedControlPlane();
    const admin = await bootstrapAdmin(baseUrl);
    const model = await setupMockModel(baseUrl, admin.accessToken);

    const createRes = await rpcCall<{ id: string }>(baseUrl, admin.accessToken, "session.create", {
      title: "存量无快照会话",
      modelId: model.id
    });
    const sessionId = createRes.result!.id;
    const spaceId = `csp_${sessionId}`;

    await rpcCall(baseUrl, admin.accessToken, "session.send", {
      sessionId,
      content: "存量历史内容",
      attachments: []
    });
    await waitForSessionIdle(baseUrl, admin.accessToken, sessionId);

    // 手动停机后删除快照行，模拟改版前已停机的存量会话
    await cp.cloudSessionSpaceService.stopSessionSpace(sessionId);
    expect(await sandboxManager.getSandbox(spaceId)).toBeNull();
    // 先确认 stopSessionSpace 本身会自动采样保存快照
    const snapCountBeforeDelete = await cp.db.query<{ cnt: string | number }>(
      "SELECT COUNT(*)::int AS cnt FROM cc_cloud_session_snapshots WHERE session_id = $1",
      [sessionId]
    );
    expect(Number(snapCountBeforeDelete.rows[0]?.cnt ?? 0)).toBe(1);

    await cp.db.query("DELETE FROM cc_cloud_session_snapshots WHERE session_id = $1", [sessionId]);

    // 1. 点击存量会话（不传 wake）：严格不唤醒容器，返回 snapshotUnavailable: true
    const legacyDetail = await rpcCall<SessionDetail>(baseUrl, admin.accessToken, "session.get", {
      sessionId
    });
    expect(legacyDetail.error).toBeUndefined();
    expect(legacyDetail.result?.spaceStatus).toBe("stopped");
    expect(legacyDetail.result?.snapshotUnavailable).toBe(true);
    expect(legacyDetail.result?.events).toEqual([]);
    expect(await sandboxManager.getSandbox(spaceId)).toBeNull();

    // 2. 用户点击「唤醒并加载」（wake: true）：唤醒容器、拉回完整历史并补写离线快照
    const wokenDetail = await rpcCall<SessionDetail>(baseUrl, admin.accessToken, "session.get", {
      sessionId,
      wake: true
    });
    expect(wokenDetail.error).toBeUndefined();
    expect(wokenDetail.result?.spaceStatus).toBe("running");
    expect(wokenDetail.result?.snapshotUnavailable).toBeUndefined();
    expect(
      wokenDetail.result?.events.some(
        (e) => e.event.type === "message.user" && e.event.content.includes("存量历史内容")
      )
    ).toBe(true);
    expect((await sandboxManager.getSandbox(spaceId))?.status).toBe("running");

    // 3. 再次停机后访问：已经命中离线快照，免唤醒即可看到完整历史
    await cp.cloudSessionSpaceService.stopSessionSpace(sessionId);
    expect(await sandboxManager.getSandbox(spaceId)).toBeNull();
    const cachedAfterStop = await rpcCall<SessionDetail>(
      baseUrl,
      admin.accessToken,
      "session.get",
      { sessionId }
    );
    expect(cachedAfterStop.result?.spaceStatus).toBe("stopped");
    expect(cachedAfterStop.result?.snapshotUnavailable).toBeUndefined();
    expect(
      cachedAfterStop.result?.events.some(
        (e) => e.event.type === "message.user" && e.event.content.includes("存量历史内容")
      )
    ).toBe(true);
    expect(await sandboxManager.getSandbox(spaceId)).toBeNull();
  }, 25_000);
});
