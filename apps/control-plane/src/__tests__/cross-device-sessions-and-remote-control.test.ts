import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import type {
  ActiveCloudSessionItem,
  AuthTokensResponse,
  CloudPreferences,
  ControlProviderSummary,
  HarnessEventEnvelope,
  JsonRpcResponse
} from "@tracking-harness/protocol";
import { createControlPlaneServer, LocalProcessSandboxLifecycleManager } from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("apps/control-plane cross-device sessions, deep links & remote control", () => {
  it("persists workspace lastActiveSessionId across devices, enforces deep-link RBAC isolation, and audits denied access (#169)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-resume-169-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 验证 0008_workspace_last_session.sql 迁移已幂等应用
    const migRes = await cp.db.query<{ version: string }>(
      "SELECT version FROM cc_schema_migrations WHERE version = $1",
      ["0008_workspace_last_session.sql"]
    );
    expect(migRes.rows).toHaveLength(1);

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Resume Org",
        email: "admin@resume.test",
        displayName: "Admin",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const createMember = async (email: string, displayName: string) => {
      const res = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          email,
          displayName,
          password: "UserPass123!",
          orgRole: "member"
        })
      });
      expect(res.status).toBe(201);
    };
    await createMember("alice@resume.test", "Alice");
    await createMember("bob@resume.test", "Bob");

    const loginAs = async (email: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "UserPass123!" })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as AuthTokensResponse;
    };
    const aliceAuth = await loginAs("alice@resume.test");
    const bobAuth = await loginAs("bob@resume.test");

    // 1. Alice 创建两个普通隔离会话 s1、s2 与临时会话 sTmp
    const createCloudSession = async (
      title: string,
      isEphemeral = false
    ) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `create_${title}`,
          method: "session.create",
          params: { title, ...(isEphemeral ? { isEphemeral: true } : {}) }
        })
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as JsonRpcResponse;
      return (json.result as { id: string }).id;
    };

    const s1 = await createCloudSession("Cross Device S1");
    const s2 = await createCloudSession("Session2 S2");
    const sTmp = await createCloudSession("Ephemeral Temp", true);

    // 非临时会话自动写入个人云端最近会话偏好，临时会话不覆盖 s2
    const afterCreatePref = (await (
      await fetch(`${baseUrl}/api/me/cloud-preferences`, {
        headers: { Authorization: `Bearer ${aliceAuth.accessToken}` }
      })
    ).json()) as CloudPreferences;
    expect(afterCreatePref.lastActiveSessionId).toBe(s2);

    // 2. PATCH /api/me/cloud-preferences 更新并校验格式
    const s1b = await createCloudSession("Cross Device S1B");
    const prefRes = await fetch(`${baseUrl}/api/me/cloud-preferences`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceAuth.accessToken}`
      },
      body: JSON.stringify({ lastActiveSessionId: s1 })
    });
    expect(prefRes.status).toBe(200);
    const updatedPref = (await prefRes.json()) as CloudPreferences;
    expect(updatedPref.lastActiveSessionId).toBe(s1);
    expect(updatedPref.lastSessionUpdatedAt).toBeTruthy();

    // 非法 sessionId 返回 400
    const badPrefRes = await fetch(`${baseUrl}/api/me/cloud-preferences`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceAuth.accessToken}`
      },
      body: JSON.stringify({ lastActiveSessionId: "../bad/id" })
    });
    expect(badPrefRes.status).toBe(400);

    // 3. 深链定位：仅凭 sessionId 精确定位到 s2；临时会话不允许通过深链解析
    const resolveS2 = await fetch(
      `${baseUrl}/api/me/cloud-sessions/resolve?sessionId=${encodeURIComponent(s2)}`,
      { headers: { Authorization: `Bearer ${aliceAuth.accessToken}` } }
    );
    expect(resolveS2.status).toBe(200);
    const resolvedS2Body = (await resolveS2.json()) as {
      sessionId: string;
      title: string;
    };
    expect(resolvedS2Body.sessionId).toBe(s2);
    expect(resolvedS2Body.title).toBe("Session2 S2");

    const resolveTmp = await fetch(
      `${baseUrl}/api/me/cloud-sessions/resolve?sessionId=${encodeURIComponent(sTmp)}`,
      { headers: { Authorization: `Bearer ${aliceAuth.accessToken}` } }
    );
    expect(resolveTmp.status).toBe(404);

    // 4. Bob 越权绑定或访问 Alice 会话必须被拒绝，不泄露标题，且写审计日志
    const bobPatchRes = await fetch(`${baseUrl}/api/me/cloud-preferences`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bobAuth.accessToken}`
      },
      body: JSON.stringify({ lastActiveSessionId: s1b })
    });
    expect(bobPatchRes.status).toBe(403);

    const bobResolveS2 = await fetch(
      `${baseUrl}/api/me/cloud-sessions/resolve?sessionId=${encodeURIComponent(s2)}`,
      { headers: { Authorization: `Bearer ${bobAuth.accessToken}` } }
    );
    expect(bobResolveS2.status).toBe(403);
    const bobErrText = await bobResolveS2.text();
    expect(bobErrText).not.toContain("Session2 S2");

    // 审计日志必须记录 cloud_session.deeplink.denied
    const auditRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?action=cloud_session.deeplink.denied`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as { items: Array<{ action: string; targetId?: string }> };
    expect(auditBody.items.some((item) => item.targetId === s2)).toBe(true);

    // 5. 删除当前记录的 lastActiveSessionId 后服务端应自动清理
    const delRes = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceAuth.accessToken}`,
        "X-Session-Id": s1
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "del_s1",
        method: "session.delete",
        params: { sessionId: s1 }
      })
    });
    expect(delRes.status).toBe(200);
    const afterDelPref = (await (
      await fetch(`${baseUrl}/api/me/cloud-preferences`, {
        headers: { Authorization: `Bearer ${aliceAuth.accessToken}` }
      })
    ).json()) as CloudPreferences;
    expect(afterDelPref.lastActiveSessionId).toBeNull();
  }, 20_000);

  it("covers #172 lastActiveSessionId clear, malformed/cross-user deep-link authz without leakage, and suspended session resolution", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-resume-172-"));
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
        orgName: "Resume Gate 172 Org",
        email: "admin@gate172.test",
        displayName: "Admin 172",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ name: "Gate 172 Mock", type: "mock", enabled: true })
    });
    expect(provRes.status).toBe(201);
    const prov = (await provRes.json()) as ControlProviderSummary;

    const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-echo-agent",
        label: "Mock Gate 172 Agent",
        enabled: true,
        supportsReasoning: true,
        isDefault: true
      })
    });
    expect(modelRes.status).toBe(200);

    for (const [email, displayName] of [
      ["alice@gate172.test", "Alice 172"],
      ["bob@gate172.test", "Bob 172"]
    ] as const) {
      const res = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          email,
          displayName,
          password: "UserPass123!",
          orgRole: "member"
        })
      });
      expect(res.status).toBe(201);
    }

    const loginAs = async (email: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "UserPass123!" })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as AuthTokensResponse;
    };
    const aliceAuth = await loginAs("alice@gate172.test");
    const bobAuth = await loginAs("bob@gate172.test");

    const aliceRpc = async (method: string, params: Record<string, unknown>, id: string) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceAuth.accessToken}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as JsonRpcResponse;
      expect(json.error).toBeUndefined();
      return json.result;
    };

    // 1. 创建 ask 模式会话并触发 awaiting_approval 挂起态
    const createdApproval = (await aliceRpc(
      "session.create",
      { title: "SecretApproval172", permissionMode: "manual" },
      "172-create-approval"
    )) as { id: string };
    await aliceRpc(
      "session.send",
      {
        sessionId: createdApproval.id,
        content: "[write:/secret-172.md] ConfidentialToken172 payload"
      },
      "172-send-approval"
    );

    const approvalDeadline = Date.now() + 10_000;
    let approvalStatus = "";
    while (Date.now() < approvalDeadline) {
      const detail = (await aliceRpc(
        "session.get",
        { sessionId: createdApproval.id },
        "172-poll-approval"
      )) as { session: { status: string } };
      approvalStatus = detail.session.status;
      if (approvalStatus === "awaiting_approval") break;
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(approvalStatus).toBe("awaiting_approval");

    // 2. PATCH /api/me/cloud-preferences 支持写入与置 null 清空 lastActiveSessionId
    const setPrefRes = await fetch(`${baseUrl}/api/me/cloud-preferences`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceAuth.accessToken}`
      },
      body: JSON.stringify({ lastActiveSessionId: createdApproval.id })
    });
    expect(setPrefRes.status).toBe(200);
    expect(((await setPrefRes.json()) as CloudPreferences).lastActiveSessionId).toBe(createdApproval.id);

    const clearPrefRes = await fetch(`${baseUrl}/api/me/cloud-preferences`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceAuth.accessToken}`
      },
      body: JSON.stringify({ lastActiveSessionId: null })
    });
    expect(clearPrefRes.status).toBe(200);
    const clearedPref = (await clearPrefRes.json()) as CloudPreferences;
    expect(clearedPref.lastActiveSessionId).toBeNull();
    expect(clearedPref.lastSessionUpdatedAt).toBeNull();

    // 3. 合法深链解析挂起态会话应保留 awaiting_approval（不得降级成 idle）
    const resolveApprovalRes = await fetch(
      `${baseUrl}/api/me/cloud-sessions/resolve?sessionId=${encodeURIComponent(createdApproval.id)}`,
      { headers: { Authorization: `Bearer ${aliceAuth.accessToken}` } }
    );
    expect(resolveApprovalRes.status).toBe(200);
    const resolvedApproval = (await resolveApprovalRes.json()) as {
      sessionId: string;
      status: string;
    };
    expect(resolvedApproval.sessionId).toBe(createdApproval.id);
    expect(resolvedApproval.status).toBe("awaiting_approval");

    // 4. 非法 / 路径遍历深链 ID 返回 400 与简体中文提示
    for (const badId of ["../escape-172", "   "]) {
      const badRes = await fetch(
        `${baseUrl}/api/me/cloud-sessions/resolve?sessionId=${encodeURIComponent(badId)}`,
        { headers: { Authorization: `Bearer ${aliceAuth.accessToken}` } }
      );
      expect(badRes.status).toBe(400);
      const badJson = (await badRes.json()) as { error: string; code: string };
      expect(badJson.code).toBe("INVALID_SESSION_ID");
      expect(badJson.error).toBe("无效的会话标识。");
    }

    // 5. Bob 越权访问 Alice 的会话返回 403 中文错误且不泄露任何敏感字段，并写审计
    const bobCrossRes = await fetch(
      `${baseUrl}/api/me/cloud-sessions/resolve?sessionId=${encodeURIComponent(createdApproval.id)}`,
      { headers: { Authorization: `Bearer ${bobAuth.accessToken}` } }
    );
    expect(bobCrossRes.status).toBe(403);
    const bobCrossText = await bobCrossRes.text();
    expect(bobCrossText).toContain("会话不存在或当前账号无权访问");
    expect(bobCrossText).not.toContain("SecretApproval172");
    expect(bobCrossText).not.toContain("ConfidentialToken172");

    const auditRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?action=cloud_session.deeplink.denied&limit=20`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      items: Array<{ action: string; targetId?: string; detailJson?: { sessionId?: string } }>;
    };
    expect(
      auditBody.items.some(
        (item) =>
          item.action === "cloud_session.deeplink.denied" &&
          item.targetId === createdApproval.id &&
          item.detailJson?.sessionId === createdApproval.id
      )
    ).toBe(true);
  }, 25_000);

  it("discovers active cloud sessions without waking stopped sandboxes, enforces single-user remote takeover with audit log, and blocks cross-user access with 403", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-remote-takeover-"));
    const innerManager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const ensuredWorkspaceIds: string[] = [];

    const cp = await createControlPlaneServer({ sandboxManager: innerManager });
    const origEnsureRunning = cp.cloudSessionSpaceService.ensureSessionSpaceRunning.bind(
      cp.cloudSessionSpaceService
    );
    cp.cloudSessionSpaceService.ensureSessionSpaceRunning = async (sid: string) => {
      ensuredWorkspaceIds.push(`csp_${sid}`);
      return origEnsureRunning(sid);
    };
    const baseUrl = await cp.listen(0, "127.0.0.1");

    const openSockets: WebSocket[] = [];
    cleanups.push(async () => {
      for (const ws of openSockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Remote Takeover Org",
        email: "admin@takeover.test",
        displayName: "Org Admin",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ name: "Takeover Mock", type: "mock", enabled: true })
    });
    expect(provRes.status).toBe(201);
    const prov = (await provRes.json()) as ControlProviderSummary;

    const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-echo-agent",
        label: "Mock Remote Agent",
        enabled: true,
        supportsReasoning: true,
        isDefault: true
      })
    });
    expect(modelRes.status).toBe(200);

    for (const [email, displayName] of [
      ["alice@takeover.test", "Alice"],
      ["bob@takeover.test", "Bob"]
    ] as const) {
      const userRes = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          email,
          displayName,
          password: "Password123!",
          orgRole: "member"
        })
      });
      expect(userRes.status).toBe(201);
    }

    const loginAs = async (email: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "Password123!" })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as AuthTokensResponse;
    };

    const aliceDeviceA = await loginAs("alice@takeover.test");
    const aliceDeviceB = await loginAs("alice@takeover.test");
    const bobAuth = await loginAs("bob@takeover.test");

    const callRpc = async (
      token: string,
      method: string,
      params: unknown,
      headers: Record<string, string> = {},
      id = 1
    ) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...headers
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      const json = (await res.json()) as JsonRpcResponse & { error?: { message: string } };
      return { status: res.status, json };
    };

    const devAHeaders = {
      "X-Harness-Client-Id": "alice-dev-a",
      "X-Harness-Device-Label": encodeURIComponent("Alice 桌面端 A")
    };
    const devBHeaders = {
      "X-Harness-Client-Id": "alice-dev-b",
      "X-Harness-Device-Label": encodeURIComponent("Alice 浏览器 B")
    };

    // 1. Alice 设备 A 创建运行中会话与另一个已停止会话空间
    const createdStopped = await callRpc(
      aliceDeviceA.accessToken,
      "session.create",
      { title: "Alice Stopped Session" },
      devAHeaders,
      10
    );
    expect(createdStopped.status).toBe(200);
    const stoppedSessionId = (createdStopped.json.result as { id: string }).id;
    await fetch(`${baseUrl}/api/admin/session-spaces/${stoppedSessionId}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });

    const created = await callRpc(
      aliceDeviceA.accessToken,
      "session.create",
      { title: "Cloud Remote Session" },
      devAHeaders
    );
    expect(created.status).toBe(200);
    const sessionId = (created.json.result as { id: string }).id;

    const sendRes = await callRpc(
      aliceDeviceA.accessToken,
      "session.send",
      { sessionId, content: "[slow-tool:1500] 跨设备跟随与接管" },
      devAHeaders,
      2
    );
    expect(sendRes.status).toBe(200);

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    // 2. Alice 设备 B 通过 /api/me/active-sessions 发现运行中会话，且不会唤醒已停止会话空间
    ensuredWorkspaceIds.length = 0;
    let discovered: ActiveCloudSessionItem[] = [];
    await waitUntil(async () => {
      const activeRes = await fetch(`${baseUrl}/api/me/active-sessions`, {
        headers: { Authorization: `Bearer ${aliceDeviceB.accessToken}` }
      });
      expect(activeRes.status).toBe(200);
      discovered = (await activeRes.json()) as ActiveCloudSessionItem[];
      return discovered.some(
        (item) =>
          item.session.id === sessionId &&
          item.session.status === "running" &&
          item.session.control?.controllerClientId === "alice-dev-a"
      );
    }, "device B discovers active cloud session");
    expect(ensuredWorkspaceIds).not.toContain(`csp_${stoppedSessionId}`);

    // 3. Alice 设备 B 订阅 /ws 实时事件流，未夺权前 steer 被拒
    const ticketB = (await (
      await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceDeviceB.accessToken}`
        },
        body: JSON.stringify({ purpose: "ws", sessionId })
      })
    ).json()) as { ticket: string };

    const wsB = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(ticketB.ticket)}`);
    openSockets.push(wsB);
    const eventsB: HarnessEventEnvelope[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("wsB subscribe timeout")), 5_000);
      wsB.once("open", () => {
        wsB.send(JSON.stringify({ type: "subscribe", sessionId, afterSeq: 0 }));
      });
      wsB.on("message", (buf) => {
        const msg = JSON.parse(String(buf)) as { type?: string; envelope?: HarnessEventEnvelope };
        if (msg.type === "subscribed") {
          clearTimeout(timer);
          resolve();
        } else if (msg.type === "event" && msg.envelope) {
          eventsB.push(msg.envelope);
        }
      });
      wsB.once("error", reject);
    });

    const preTakeoverSteer = await callRpc(
      aliceDeviceB.accessToken,
      "session.steer",
      { sessionId, content: "unauthorized steer" },
      devBHeaders,
      3
    );
    expect(preTakeoverSteer.json.error?.message).toMatch(/由其他设备控制|接管此会话/);

    // 4. 设备 B 接管控制权 -> 审计日志写入 session.control.takeover -> 设备 A 失去控制权 -> 设备 B steer 成功
    const takeoverRes = await callRpc(
      aliceDeviceB.accessToken,
      "session.takeoverControl",
      { sessionId, clientId: "alice-dev-b", deviceLabel: "Alice 浏览器 B" },
      devBHeaders,
      4
    );
    expect(takeoverRes.status).toBe(200);
    expect(takeoverRes.json.error).toBeUndefined();

    await waitUntil(
      () =>
        eventsB.some(
          (e) =>
            e.event.type === "control.transferred" &&
            e.event.controllerClientId === "alice-dev-b"
        ),
      "wsB sees control.transferred"
    );

    const staleSteerA = await callRpc(
      aliceDeviceA.accessToken,
      "session.steer",
      { sessionId, content: "stale A steer" },
      devAHeaders,
      5
    );
    expect(staleSteerA.json.error?.message).toMatch(/由其他设备控制|接管此会话/);

    const okSteerB = await callRpc(
      aliceDeviceB.accessToken,
      "session.steer",
      { sessionId, content: "只汇报最终检查结论" },
      devBHeaders,
      6
    );
    expect(okSteerB.status).toBe(200);
    expect(okSteerB.json.error).toBeUndefined();

    await waitUntil(
      () => eventsB.some((e) => e.event.type === "session.status" && e.event.status === "idle"),
      "session idle after device B steer"
    );

    const detailAfterSteer = await callRpc(
      aliceDeviceB.accessToken,
      "session.get",
      { sessionId },
      devBHeaders,
      7
    );
    const eventsDetail = (detailAfterSteer.json.result as { events: HarnessEventEnvelope[] }).events;
    const completedMsgs = eventsDetail
      .map((e) => e.event)
      .filter(
        (ev): ev is Extract<HarnessEventEnvelope["event"], { type: "message.completed" }> =>
          ev.type === "message.completed"
      );
    expect(completedMsgs[completedMsgs.length - 1]?.content).toContain("只汇报最终检查结论");

    // 审计日志必须记录 session.control.takeover
    const auditRes = await fetch(`${baseUrl}/api/admin/audit-logs?action=session.control.takeover&limit=50`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(auditRes.status).toBe(200);
    const auditLogs = (await auditRes.json()) as {
      items: Array<{ action: string; targetId?: string | null; detailJson?: { sessionId?: string } }>;
    };
    expect(
      auditLogs.items.some(
        (item) =>
          item.action === "session.control.takeover" &&
          item.targetId === sessionId &&
          item.detailJson?.sessionId === sessionId
      )
    ).toBe(true);

    // 5. 第二段：设备 B 接管 [slow:2500] 运行中会话并成功 abort
    const created2 = await callRpc(
      aliceDeviceA.accessToken,
      "session.create",
      { title: "Cloud Abort Session" },
      devAHeaders,
      8
    );
    const session2Id = (created2.json.result as { id: string }).id;
    await callRpc(
      aliceDeviceA.accessToken,
      "session.send",
      { sessionId: session2Id, content: "[slow:2500] 等待跨设备中止" },
      devAHeaders,
      9
    );
    await waitUntil(async () => {
      const activeRes = await fetch(`${baseUrl}/api/me/active-sessions`, {
        headers: { Authorization: `Bearer ${aliceDeviceB.accessToken}` }
      });
      const rows = (await activeRes.json()) as ActiveCloudSessionItem[];
      return rows.some((r) => r.session.id === session2Id && r.session.status === "running");
    }, "session2 running in active-sessions");

    await callRpc(
      aliceDeviceB.accessToken,
      "session.takeoverControl",
      { sessionId: session2Id, clientId: "alice-dev-b", deviceLabel: "Alice 浏览器 B" },
      devBHeaders,
      10
    );
    const abort2 = await callRpc(
      aliceDeviceB.accessToken,
      "session.abort",
      { sessionId: session2Id },
      devBHeaders,
      11
    );
    expect(abort2.status).toBe(200);
    expect(abort2.json.error).toBeUndefined();
    await waitUntil(async () => {
      const detail2 = await callRpc(
        aliceDeviceB.accessToken,
        "session.get",
        { sessionId: session2Id },
        devBHeaders,
        12
      );
      return (detail2.json.result as { session: { status: string } }).session.status === "paused";
    }, "session2 paused after remote abort");

    // 6. 跨用户安全边界校验：Bob 越权访问 Alice 会话全部返回 HTTP 403
    for (const method of ["session.get", "session.takeoverControl", "session.steer", "session.abort"]) {
      const bobRpc = await callRpc(
        bobAuth.accessToken,
        method,
        { sessionId, clientId: "bob-dev", content: "hijack" },
        { "X-Harness-Client-Id": "bob-dev" }
      );
      expect(bobRpc.status).toBe(403);
    }

    for (const purpose of ["ws", "sse"] as const) {
      const bobTicketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bobAuth.accessToken}`
        },
        body: JSON.stringify({ purpose, sessionId })
      });
      expect(bobTicketRes.status).toBe(403);
    }

    const bobSseRes = await fetch(
      `${baseUrl}/events/${encodeURIComponent(sessionId)}`,
      { headers: { Authorization: `Bearer ${bobAuth.accessToken}` } }
    );
    await bobSseRes.body?.cancel().catch(() => {});
    expect(bobSseRes.status).toBe(403);

    const bobSseHeaderRes = await fetch(`${baseUrl}/events/${encodeURIComponent(sessionId)}`, {
      headers: {
        Authorization: `Bearer ${bobAuth.accessToken}`,
        "X-Session-Id": sessionId
      }
    });
    await bobSseHeaderRes.body?.cancel().catch(() => {});
    expect(bobSseHeaderRes.status).toBe(403);
  }, 30_000);

  it("supports cross-device SSE afterSeq streaming, takeover resolution for awaiting_approval/awaiting_clarification, and rejects cross-user access without leaking content (#173)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-remote-gate-173-"));
    const innerManager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: innerManager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    const openSockets: WebSocket[] = [];
    const sseControllers: AbortController[] = [];
    const sseTasks: Array<Promise<void>> = [];

    cleanups.push(async () => {
      for (const ac of sseControllers) {
        ac.abort();
      }
      await Promise.allSettled(sseTasks);
      for (const ws of openSockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Remote Gate Org",
        email: "admin@gate173.test",
        displayName: "Org Admin",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ name: "Gate Mock", type: "mock", enabled: true })
    });
    expect(provRes.status).toBe(201);
    const prov = (await provRes.json()) as ControlProviderSummary;

    const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-echo-agent",
        label: "Mock Gate Agent",
        enabled: true,
        supportsReasoning: true,
        isDefault: true
      })
    });
    expect(modelRes.status).toBe(200);

    for (const [email, displayName] of [
      ["alice@gate173.test", "Alice"],
      ["bob@gate173.test", "Bob"]
    ] as const) {
      const userRes = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          email,
          displayName,
          password: "Password123!",
          orgRole: "member"
        })
      });
      expect(userRes.status).toBe(201);
    }

    const loginAs = async (email: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "Password123!" })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as AuthTokensResponse;
    };

    const aliceDevA = await loginAs("alice@gate173.test");
    const aliceDevB = await loginAs("alice@gate173.test");
    const bobAuth = await loginAs("bob@gate173.test");

    const callRpc = async (
      token: string,
      method: string,
      params: unknown,
      headers: Record<string, string> = {},
      id = 1
    ) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...headers
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      const text = await res.text();
      let json: (JsonRpcResponse & { error?: { message: string } }) | null = null;
      try {
        json = JSON.parse(text) as JsonRpcResponse & { error?: { message: string } };
      } catch {
        json = null;
      }
      return { status: res.status, text, json };
    };

    const issueTicket = async (
      token: string,
      purpose: "ws" | "sse",
      sessionId: string
    ) => {
      const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ purpose, sessionId })
      });
      return {
        status: res.status,
        body: (await res.json()) as { ticket?: string }
      };
    };

    const openWsSub = async (
      token: string,
      sessionId: string,
      headers: Record<string, string>
    ) => {
      const t = await issueTicket(token, "ws", sessionId);
      expect(t.status).toBe(200);
      const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws?ticket=${t.body.ticket}`, {
        headers
      });
      openSockets.push(ws);
      const events: HarnessEventEnvelope[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("ws subscribe timeout")), 5_000);
        ws.once("open", () => {
          ws.send(JSON.stringify({ type: "subscribe", sessionId, afterSeq: 0 }));
        });
        ws.on("message", (buf) => {
          const msg = JSON.parse(buf.toString()) as { type?: string; envelope?: HarnessEventEnvelope };
          if (msg.type === "subscribed") {
            clearTimeout(timer);
            resolve();
          } else if (msg.type === "event" && msg.envelope) {
            events.push(msg.envelope);
          }
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      return { ws, events };
    };

    const openSseSub = async (
      token: string,
      sessionId: string,
      afterSeq: number
    ) => {
      const t = await issueTicket(token, "sse", sessionId);
      expect(t.status).toBe(200);
      const ac = new AbortController();
      sseControllers.push(ac);
      const res = await fetch(
        `${baseUrl}/events/${encodeURIComponent(sessionId)}?ticket=${encodeURIComponent(t.body.ticket!)}&afterSeq=${afterSeq}`,
        { signal: ac.signal }
      );
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const events: HarnessEventEnvelope[] = [];
      let rawText = "";

      const task = (async () => {
        try {
          while (!ac.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            const chunk = decoder.decode(value, { stream: true });
            rawText += chunk;
            buf += chunk;
            let boundaryIdx = buf.indexOf("\n\n");
            while (boundaryIdx >= 0) {
              const rawFrame = buf.slice(0, boundaryIdx);
              buf = buf.slice(boundaryIdx + 2);
              boundaryIdx = buf.indexOf("\n\n");
              const dataLines = rawFrame
                .split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trim());
              if (dataLines.length === 0) continue;
              try {
                const parsed = JSON.parse(dataLines.join("\n")) as HarnessEventEnvelope;
                if (parsed && typeof parsed.seq === "number" && parsed.event) {
                  events.push(parsed);
                }
              } catch {
                // ignore heartbeat/non-JSON
              }
            }
          }
        } catch {
          // abort
        } finally {
          await reader.cancel().catch(() => {});
        }
      })();
      sseTasks.push(task);

      return { events, getRawText: () => rawText, abort: () => ac.abort() };
    };

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    const devAHeaders = {
      "X-Harness-Client-Id": "alice-gate-a",
      "X-Harness-Device-Label": encodeURIComponent("设备 A")
    };
    const devBHeaders = {
      "X-Harness-Client-Id": "alice-gate-b",
      "X-Harness-Device-Label": encodeURIComponent("设备 B")
    };

    // 1. awaiting_approval 跨设备接管、一次性 SSE 票据 afterSeq 增量跟随与审批恢复
    const createdApproval = await callRpc(
      aliceDevA.accessToken,
      "session.create",
      { title: "CP Approval Handoff", permissionMode: "manual" },
      devAHeaders,
      1
    );
    expect(createdApproval.status).toBe(200);
    const approvalSessionId = (createdApproval.json!.result as { id: string }).id;
    const wsA = await openWsSub(aliceDevA.accessToken, approvalSessionId, devAHeaders);

    await callRpc(
      aliceDevA.accessToken,
      "session.send",
      { sessionId: approvalSessionId, content: "[write:/cp-remote-approval-173.md] 中控审批接管验证" },
      devAHeaders,
      2
    );

    await waitUntil(async () => {
      const res = await fetch(`${baseUrl}/api/me/active-sessions`, {
        headers: { Authorization: `Bearer ${aliceDevB.accessToken}` }
      });
      const rows = (await res.json()) as ActiveCloudSessionItem[];
      return rows.some(
        (r) =>
          r.session.id === approvalSessionId &&
          r.session.status === "awaiting_approval"
      );
    }, "approvalSessionId awaiting_approval in active-sessions");

    const detailApprovalB = await callRpc(
      aliceDevB.accessToken,
      "session.get",
      { sessionId: approvalSessionId },
      devBHeaders,
      3
    );
    const approvalEventsB = (detailApprovalB.json!.result as { events: HarnessEventEnvelope[] }).events;
    const approvalBaseSeq = approvalEventsB[approvalEventsB.length - 1]?.seq ?? 0;
    const approvalReq = approvalEventsB.find((e) => e.event.type === "approval.requested");
    expect(approvalReq).toBeTruthy();
    const approvalInterruptId =
      approvalReq?.event.type === "approval.requested" ? approvalReq.event.interruptId : "";

    const sseB = await openSseSub(
      aliceDevB.accessToken,
      approvalSessionId,
      approvalBaseSeq
    );

    const rejectedApproveB = await callRpc(
      aliceDevB.accessToken,
      "session.resumeApproval",
      { sessionId: approvalSessionId, interruptId: approvalInterruptId, decision: "approve" },
      devBHeaders,
      4
    );
    expect(rejectedApproveB.json?.error?.message).toMatch(/由其他设备控制|接管此会话/);

    const takeoverApprovalRes = await callRpc(
      aliceDevB.accessToken,
      "session.takeoverControl",
      { sessionId: approvalSessionId, clientId: "alice-gate-b", deviceLabel: "设备 B" },
      devBHeaders,
      5
    );
    expect(takeoverApprovalRes.status).toBe(200);
    expect(takeoverApprovalRes.json?.error).toBeUndefined();

    await waitUntil(
      () =>
        sseB.events.some(
          (e) => e.event.type === "control.transferred" && e.event.controllerClientId === "alice-gate-b"
        ) &&
        wsA.events.some(
          (e) => e.event.type === "control.transferred" && e.event.controllerClientId === "alice-gate-b"
        ),
      "approval takeover control.transferred synced via SSE and WS"
    );

    const staleApproveA = await callRpc(
      aliceDevA.accessToken,
      "session.resumeApproval",
      { sessionId: approvalSessionId, interruptId: approvalInterruptId, decision: "approve" },
      devAHeaders,
      6
    );
    expect(staleApproveA.json?.error?.message).toMatch(/由其他设备控制|接管此会话/);

    const approveBRes = await callRpc(
      aliceDevB.accessToken,
      "session.resumeApproval",
      { sessionId: approvalSessionId, interruptId: approvalInterruptId, decision: "approve" },
      devBHeaders,
      7
    );
    expect(approveBRes.status).toBe(200);
    expect(approveBRes.json?.error).toBeUndefined();

    await waitUntil(
      () =>
        sseB.events.some((e) => e.event.type === "session.status" && e.event.status === "idle") &&
        wsA.events.some((e) => e.event.type === "session.status" && e.event.status === "idle"),
      "approvalSessionId idle on both devices"
    );
    expect(sseB.events.every((e) => e.seq > approvalBaseSeq)).toBe(true);
    sseB.abort();

    const readApprovedFile = await callRpc(
      aliceDevB.accessToken,
      "workspace.readFile",
      { sessionId: approvalSessionId, path: "/cp-remote-approval-173.md" },
      devBHeaders,
      8
    );
    expect((readApprovedFile.json?.result as { content?: string })?.content).toContain("中控审批接管验证");

    // 2. awaiting_clarification 跨设备接管与澄清恢复
    const createdClarify = await callRpc(
      aliceDevA.accessToken,
      "session.create",
      { title: "CP Clarify Handoff" },
      devAHeaders,
      9
    );
    const clarifySessionId = (createdClarify.json!.result as { id: string }).id;
    await callRpc(
      aliceDevA.accessToken,
      "session.send",
      { sessionId: clarifySessionId, content: "[clarify] 中控澄清接管验证" },
      devAHeaders,
      10
    );

    await waitUntil(async () => {
      const res = await fetch(`${baseUrl}/api/me/active-sessions`, {
        headers: { Authorization: `Bearer ${aliceDevB.accessToken}` }
      });
      const rows = (await res.json()) as ActiveCloudSessionItem[];
      return rows.some(
        (r) => r.session.id === clarifySessionId && r.session.status === "awaiting_clarification"
      );
    }, "clarifySessionId awaiting_clarification");

    const detailClarifyB = await callRpc(
      aliceDevB.accessToken,
      "session.get",
      { sessionId: clarifySessionId },
      devBHeaders,
      11
    );
    const clarifyEvents = (detailClarifyB.json!.result as { events: HarnessEventEnvelope[] }).events;
    const clarifyReq = clarifyEvents.find((e) => e.event.type === "clarification.requested");
    const clarifyInterruptId =
      clarifyReq?.event.type === "clarification.requested" ? clarifyReq.event.interruptId : "";
    expect(clarifyInterruptId).toBeTruthy();

    const rejectedClarifyB = await callRpc(
      aliceDevB.accessToken,
      "session.resumeClarification",
      { sessionId: clarifySessionId, interruptId: clarifyInterruptId, answers: { output_format: "md" } },
      devBHeaders,
      12
    );
    expect(rejectedClarifyB.json?.error?.message).toMatch(/由其他设备控制|接管此会话/);

    await callRpc(
      aliceDevB.accessToken,
      "session.takeoverControl",
      { sessionId: clarifySessionId, clientId: "alice-gate-b", deviceLabel: "设备 B" },
      devBHeaders,
      13
    );

    const staleClarifyA = await callRpc(
      aliceDevA.accessToken,
      "session.resumeClarification",
      { sessionId: clarifySessionId, interruptId: clarifyInterruptId, answers: { output_format: "md" } },
      devAHeaders,
      14
    );
    expect(staleClarifyA.json?.error?.message).toMatch(/由其他设备控制|接管此会话/);

    const okClarifyB = await callRpc(
      aliceDevB.accessToken,
      "session.resumeClarification",
      { sessionId: clarifySessionId, interruptId: clarifyInterruptId, answers: { output_format: "md" } },
      devBHeaders,
      15
    );
    expect(okClarifyB.status).toBe(200);
    expect(okClarifyB.json?.error).toBeUndefined();

    await waitUntil(async () => {
      const detail = await callRpc(
        aliceDevB.accessToken,
        "session.get",
        { sessionId: clarifySessionId },
        devBHeaders,
        16
      );
      return (detail.json?.result as { session?: { status?: string } })?.session?.status === "idle";
    }, "clarifySessionId restored to idle");

    // 3. 越权访问边界：Bob 访问 Alice 会话任意 RPC/SSE 均被 403 拦截且零内容泄漏
    for (const [method, params] of [
      ["session.get", { sessionId: approvalSessionId }],
      ["session.resumeApproval", { sessionId: approvalSessionId, interruptId: approvalInterruptId, decision: "approve" }],
      ["session.resumeClarification", { sessionId: clarifySessionId, interruptId: clarifyInterruptId, answers: { output_format: "md" } }]
    ] as const) {
      const forbidden = await callRpc(
        bobAuth.accessToken,
        method,
        params,
        { "X-Harness-Client-Id": "bob-intruder", "X-Session-Id": approvalSessionId },
        99
      );
      expect(forbidden.status).toBe(403);
      expect(forbidden.text).not.toContain("中控审批接管验证");
      expect(forbidden.text).not.toContain("中控澄清接管验证");
    }

    const bobSessRes = await callRpc(
      bobAuth.accessToken,
      "session.create",
      { title: "Bob Own Session" },
      { "X-Harness-Client-Id": "bob-own" },
      100
    );
    const bobSessId = (bobSessRes.json!.result as { id: string }).id;
    const bobCrossTicket = await issueTicket(bobAuth.accessToken, "sse", approvalSessionId);
    expect(bobCrossTicket.status).toBe(403);
    const bobOwnTicket = await issueTicket(bobAuth.accessToken, "sse", bobSessId);
    expect(bobOwnTicket.status).toBe(200);
    const bobReuseRes = await fetch(
      `${baseUrl}/events/${encodeURIComponent(approvalSessionId)}?ticket=${encodeURIComponent(bobOwnTicket.body.ticket!)}&afterSeq=0`
    );
    expect(bobReuseRes.status).toBe(403);
    const bobReuseText = await bobReuseRes.text();
    expect(bobReuseText).not.toContain("中控审批接管验证");
    expect(bobReuseText).not.toContain("CP Approval Handoff");
  }, 35_000);

  it("rejects workspaceId-only and cross-session SSE/Terminal tickets without waking sandboxes or leaking events (#457)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-ticket-bind-457-"));
    const innerManager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const ensuredSessionIds: string[] = [];

    const cp = await createControlPlaneServer({ sandboxManager: innerManager });
    const origEnsureRunning = cp.cloudSessionSpaceService.ensureSessionSpaceRunning.bind(
      cp.cloudSessionSpaceService
    );
    cp.cloudSessionSpaceService.ensureSessionSpaceRunning = async (sid: string) => {
      ensuredSessionIds.push(sid);
      return origEnsureRunning(sid);
    };
    const baseUrl = await cp.listen(0, "127.0.0.1");
    const wsBase = baseUrl.replace("http://", "ws://");

    const openSockets: WebSocket[] = [];
    const sseControllers: AbortController[] = [];

    cleanups.push(async () => {
      for (const ac of sseControllers) {
        ac.abort();
      }
      for (const ws of openSockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Ticket Binding Org",
        email: "admin@bind457.test",
        displayName: "Org Admin",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ name: "Bind Mock", type: "mock", enabled: true })
    });
    expect(provRes.status).toBe(201);
    const prov = (await provRes.json()) as ControlProviderSummary;

    const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "mock-echo-agent",
        label: "Mock Bind Agent",
        enabled: true,
        supportsReasoning: true,
        isDefault: true
      })
    });
    expect(modelRes.status).toBe(200);

    for (const [email, displayName] of [
      ["alice@bind457.test", "Alice"],
      ["bob@bind457.test", "Bob"]
    ] as const) {
      const userRes = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({
          email,
          displayName,
          password: "Password123!",
          orgRole: "member"
        })
      });
      expect(userRes.status).toBe(201);
    }

    const loginAs = async (email: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "Password123!" })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as AuthTokensResponse;
    };
    const aliceAuth = await loginAs("alice@bind457.test");
    const bobAuth = await loginAs("bob@bind457.test");

    const callRpc = async (token: string, method: string, params: unknown, id = 1) => {
      const res = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as JsonRpcResponse;
    };

    const waitUntil = async (cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    const issueRawTicket = async (
      token: string,
      payload: { purpose: "sse" | "terminal"; workspaceId?: string; sessionId?: string; terminalId?: string }
    ) => {
      const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify(payload)
      });
      const json = (await res.json()) as { ticket?: string; code?: string };
      return { status: res.status, ticket: json.ticket, json };
    };

    const expectWsReject = (url: string) =>
      new Promise<{ statusCode: number; bodyText: string; json: { code?: string; error?: string } | null }>(
        (resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`WS reject timeout: ${url}`)), 5_000);
          const ws = new WebSocket(url);
          openSockets.push(ws);
          ws.once("error", () => {});
          ws.once("unexpected-response", (_req, res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              clearTimeout(timer);
              const bodyText = Buffer.concat(chunks).toString("utf8");
              let json: { code?: string; error?: string } | null = null;
              try {
                json = JSON.parse(bodyText) as { code?: string; error?: string };
              } catch {
                json = null;
              }
              ws.terminate();
              resolve({ statusCode: res.statusCode ?? 0, bodyText, json });
            });
          });
          ws.once("open", () => {
            clearTimeout(timer);
            ws.close();
            reject(new Error(`Expected WS rejection but opened: ${url}`));
          });
        }
      );

    // 1. 准备受害者 Alice 的运行中直连会话、已停止会话与托管 Bot 私聊会话
    const aliceActiveCreated = await callRpc(aliceAuth.accessToken, "session.create", {
      title: "Alice Secret Active Space"
    });
    const aliceActiveSessionId = (aliceActiveCreated.result as { id: string }).id;
    await callRpc(
      aliceAuth.accessToken,
      "session.send",
      { sessionId: aliceActiveSessionId, content: "ALICE_SECRET_EVENT_457" },
      2
    );
    await waitUntil(async () => {
      const detail = await callRpc(
        aliceAuth.accessToken,
        "session.get",
        { sessionId: aliceActiveSessionId },
        3
      );
      const result = detail.result as { session: { status: string }; events: HarnessEventEnvelope[] };
      return (
        result.session.status === "idle" &&
        result.events.some(
          (e) => e.event.type === "message.completed" && e.event.content.includes("ALICE_SECRET_EVENT_457")
        )
      );
    }, "aliceActiveSessionId completed");

    const aliceStoppedCreated = await callRpc(
      aliceAuth.accessToken,
      "session.create",
      { title: "Alice Stopped Space" },
      4
    );
    const aliceStoppedSessionId = (aliceStoppedCreated.result as { id: string }).id;
    const stopRes = await fetch(`${baseUrl}/api/admin/session-spaces/${aliceStoppedSessionId}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(stopRes.status).toBe(200);

    const aliceBotCreated = await callRpc(
      aliceAuth.accessToken,
      "bot.create",
      { name: "机密助手457", instructions: "只给 Alice 回复" },
      5
    );
    const aliceBotSessionId = (aliceBotCreated.result as { bot: { dmSessionId: string } }).bot.dmSessionId;
    await cp.superagentOrchestrator.eventStore.append(aliceBotSessionId, "run_secret_457", {
      type: "message.completed",
      messageId: "msg_secret_457",
      content: "ALICE_BOT_SECRET_457"
    });

    // 2. 准备攻击者 Bob 自己的历史工作区记录与自己的云端会话
    const bobWs = await cp.workspaceService.createWorkspace(
      bobAuth.activeOrg.id,
      bobAuth.user.id,
      "Bob Own Workspace",
      { userId: bobAuth.user.id, email: bobAuth.user.email }
    );
    const bobWorkspaceId = bobWs.id;

    const bobSessCreated = await callRpc(
      bobAuth.accessToken,
      "session.create",
      { title: "Bob Own Space" },
      6
    );
    const bobSessionId = (bobSessCreated.result as { id: string }).id;

    // 3. SSE 跨会话拦截（含 workspaceId-only、混传受害者 workspaceId 与已带 sessionId）
    ensuredSessionIds.length = 0;
    const victimSseTargets = [aliceActiveSessionId, aliceStoppedSessionId, aliceBotSessionId];
    for (let i = 0; i < 4; i += 1) {
      const targetSessionId = victimSseTargets[i % victimSseTargets.length]!;
      const ticketRes = await issueRawTicket(bobAuth.accessToken, {
        purpose: "sse",
        ...(i === 0 ? { workspaceId: bobWorkspaceId } : {}),
        ...(i === 1 ? { workspaceId: bobSessionId } : {}),
        ...(i === 2 ? { sessionId: bobSessionId, workspaceId: targetSessionId } : {}),
        ...(i === 3 ? { sessionId: bobSessionId } : {})
      });
      expect(ticketRes.status).toBe(200);
      expect(ticketRes.ticket).toBeTruthy();

      const sseRes = await fetch(
        `${baseUrl}/events/${encodeURIComponent(targetSessionId)}?ticket=${encodeURIComponent(ticketRes.ticket!)}&afterSeq=0`
      );
      expect(sseRes.status).toBe(403);
      const bodyText = await sseRes.text();
      expect(JSON.parse(bodyText)).toMatchObject({ code: "TICKET_SESSION_MISMATCH" });
      expect(bodyText).not.toContain("ALICE_SECRET_EVENT_457");
      expect(bodyText).not.toContain("ALICE_BOT_SECRET_457");
      expect(bodyText).not.toContain("Alice Secret Active Space");
    }

    // 额外校验：workspaceId-only 票据（绑定工作区 ID）访问任何其它云端会话也均被 403 拒绝（含本人名下云端会话、他人托管聊天与已停止会话）
    for (const targetSessionId of [aliceActiveSessionId, aliceStoppedSessionId, aliceBotSessionId, bobSessionId]) {
      const wsOnlySse = await issueRawTicket(bobAuth.accessToken, {
        purpose: "sse",
        workspaceId: bobWorkspaceId
      });
      expect(wsOnlySse.status).toBe(200);
      const res = await fetch(
        `${baseUrl}/events/${encodeURIComponent(targetSessionId)}?ticket=${encodeURIComponent(wsOnlySse.ticket!)}&afterSeq=0`
      );
      expect(res.status).toBe(403);
      const bodyText = await res.text();
      expect(JSON.parse(bodyText)).toMatchObject({ code: "TICKET_SESSION_MISMATCH" });
      expect(bodyText).not.toContain("ALICE_SECRET_EVENT_457");
      expect(bodyText).not.toContain("ALICE_BOT_SECRET_457");
    }

    // 4. Terminal 跨会话拦截（workspaceId-only 与 sessionId 错配均在握手前 403 拒绝）
    const terminalAttackCases: Array<{
      ticketPayload: { purpose: "terminal"; workspaceId?: string; sessionId?: string };
      urlPath: string;
    }> = [
      {
        ticketPayload: { purpose: "terminal", workspaceId: bobWorkspaceId },
        urlPath: `/ws/terminal/${aliceActiveSessionId}`
      },
      {
        ticketPayload: { purpose: "terminal", workspaceId: bobWorkspaceId },
        urlPath: `/ws/terminal/${aliceStoppedSessionId}/term_1`
      },
      {
        ticketPayload: { purpose: "terminal", workspaceId: bobSessionId },
        urlPath: `/ws/terminal/${aliceActiveSessionId}`
      },
      {
        ticketPayload: { purpose: "terminal", workspaceId: bobSessionId },
        urlPath: `/ws/terminal/${aliceStoppedSessionId}/term_1`
      },
      {
        ticketPayload: { purpose: "terminal", sessionId: bobSessionId },
        urlPath: `/ws/terminal/${aliceActiveSessionId}`
      },
      {
        ticketPayload: { purpose: "terminal", sessionId: bobSessionId, workspaceId: aliceActiveSessionId },
        urlPath: `/ws/terminal/${aliceActiveSessionId}`
      }
    ];
    for (const { ticketPayload, urlPath } of terminalAttackCases) {
      const issued = await issueRawTicket(bobAuth.accessToken, ticketPayload);
      expect(issued.status).toBe(200);
      const rej = await expectWsReject(
        `${wsBase}${urlPath}?ticket=${encodeURIComponent(issued.ticket!)}`
      );
      expect(rej.statusCode).toBe(403);
      expect(rej.json?.code).toBe("TICKET_SESSION_MISMATCH");
    }

    // 严禁唤醒 Alice 的任何会话沙箱（尤其是已停止会话）
    expect(ensuredSessionIds).not.toContain(aliceActiveSessionId);
    expect(ensuredSessionIds).not.toContain(aliceStoppedSessionId);
    expect(ensuredSessionIds).not.toContain(aliceBotSessionId);

    // 5. AuthService.consumeWsTicket 直接校验：workspaceId-only 票据带不同 sessionId 必须抛 TICKET_SESSION_MISMATCH
    const directWsOnly = await issueRawTicket(bobAuth.accessToken, {
      purpose: "terminal",
      workspaceId: bobWorkspaceId
    });
    await expect(
      cp.authService.consumeWsTicket(directWsOnly.ticket!, "terminal", undefined, {
        sessionId: aliceActiveSessionId,
        terminalId: "term_1"
      })
    ).rejects.toMatchObject({ statusCode: 403, code: "TICKET_SESSION_MISMATCH" });

    // 6. 正向兼容回归：把本人合法 sessionId 放在 workspaceId 字段上打开本人对应会话仍保持兼容可用
    const compatSseTicket = await issueRawTicket(bobAuth.accessToken, {
      purpose: "sse",
      workspaceId: bobSessionId
    });
    expect(compatSseTicket.status).toBe(200);
    const compatAc = new AbortController();
    sseControllers.push(compatAc);
    const compatSseRes = await fetch(
      `${baseUrl}/events/${encodeURIComponent(bobSessionId)}?ticket=${encodeURIComponent(compatSseTicket.ticket!)}&afterSeq=0`,
      { signal: compatAc.signal }
    );
    expect(compatSseRes.status).toBe(200);
    compatAc.abort();
    await compatSseRes.body?.cancel().catch(() => {});

    const compatTermTicket = await issueRawTicket(bobAuth.accessToken, {
      purpose: "terminal",
      workspaceId: bobSessionId
    });
    expect(compatTermTicket.status).toBe(200);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("compat terminal open timeout")), 5_000);
      const ws = new WebSocket(
        `${wsBase}/ws/terminal/${encodeURIComponent(bobSessionId)}?ticket=${encodeURIComponent(compatTermTicket.ticket!)}`
      );
      openSockets.push(ws);
      ws.once("open", () => {
        clearTimeout(timer);
        ws.close();
        resolve();
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }, 35_000);
});
