import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import type {
  AuthTokensResponse,
  CloudSessionSpaceRuntimeDetail,
  ControlProviderSummary,
  HarnessEventEnvelope,
  JsonRpcResponse,
  UsageDashboardStats,
  WorkspaceSummary
} from "@tracking-harness/protocol";
import { createControlPlaneServer, LocalProcessSandboxLifecycleManager } from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("apps/control-plane auth, SSO PKCE, org isolation & pagination", () => {
  it("enforces auth, workspace isolation, webhook secret, ticket WS replay, and realtime user disablement", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-auth-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. 未认证请求及 x-user-id 冒充请求必须被拦截
    const unauthRpc = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-user-id": "forev" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.list", params: {} })
    });
    expect(unauthRpc.status).toBe(401);

    const statusBefore = (await (await fetch(`${baseUrl}/api/auth/status`)).json()) as {
      initialized: boolean;
      portalUrl?: string;
    };
    expect(statusBefore.initialized).toBe(false);
    if (!process.env.CONTROL_PLANE_PORTAL_URL) {
      expect(statusBefore.portalUrl).toBe("http://127.0.0.1:17722");
      expect(cp.authService.resolvePortalUrl()).toBe("http://127.0.0.1:17722");
    }

    // 2. 初始化首个管理员账号，并创建一个普通用户 Alice 与 Bob
    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Acme Corp",
        email: "admin@acme.test",
        displayName: "Admin",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;
    expect(adminAuth.user.platformRole).toBe("platform_admin");

    // 重复 bootstrap 必须返回 409
    const secondBoot = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Other",
        email: "other@acme.test",
        displayName: "Other",
        password: "Password123!"
      })
    });
    expect(secondBoot.status).toBe(409);

    // 管理员创建 Alice 与 Bob
    const createUser = async (email: string, name: string) => {
      const r = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminAuth.accessToken}`
        },
        body: JSON.stringify({ email, displayName: name, password: "UserPass123!", orgRole: "member" })
      });
      expect(r.status).toBe(201);
      return (await r.json()) as { userId: string };
    };
    const aliceMember = await createUser("alice@acme.test", "Alice");
    await createUser("bob@acme.test", "Bob");

    // 管理员配置组织级 mock 供应商与模型
    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ name: "Org Mock", type: "mock", enabled: true })
    });
    const orgMockProv = (await provRes.json()) as ControlProviderSummary;

    await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: orgMockProv.id,
        modelKey: "mock-echo-agent",
        label: "Mock Echo",
        enabled: true
      })
    });

    // Alice 与 Bob 登录
    const loginUser = async (email: string) => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "UserPass123!" })
      });
      expect(r.status).toBe(200);
      return (await r.json()) as AuthTokensResponse;
    };
    const aliceAuth = await loginUser("alice@acme.test");
    const bobAuth = await loginUser("bob@acme.test");

    const aliceWorkspaces = (await (
      await fetch(`${baseUrl}/api/me/workspaces`, {
        headers: { Authorization: `Bearer ${aliceAuth.accessToken}` }
      })
    ).json()) as WorkspaceSummary[];
    expect(aliceWorkspaces).toHaveLength(0);

    // Alice 创建一个隔离云端会话
    const aliceCreateSess = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "alice_sess_init",
          method: "session.create",
          params: { title: "Alice Isolated Space" }
        })
      })
    ).json()) as JsonRpcResponse;
    const aliceSessId = (aliceCreateSess.result as { id: string }).id;

    // 3. Bob 越权访问 Alice 的会话或管理端 API 必须被拒绝 403
    const bobStealWs = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bobAuth.accessToken}`,
        "X-Session-Id": aliceSessId
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session.get",
        params: { sessionId: aliceSessId }
      })
    });
    expect(bobStealWs.status).toBe(403);

    const bobAdminReq = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Authorization: `Bearer ${bobAuth.accessToken}` }
    });
    expect(bobAdminReq.status).toBe(403);

    // 4. Alice 注册 Webhook Routine 并验证 webhookSecret 鉴权与离线事件回放
    const routineRes = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceAuth.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "routine.upsert",
          params: {
            id: "rtn-alice-1",
            name: "Daily Scan",
            prompt: "Summarize workspace status",
            webhookEnabled: true,
            webhookSecret: "my-hook-secret",
            enabled: true,
            workspaceId: "cloud",
            lastStatus: "idle"
          }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(routineRes.error).toBeUndefined();

    // 等待异步 routine 同步落库
    await new Promise((r) => setTimeout(r, 150));

    // 错误的 webhook secret 必须返回 401
    const badHook = await fetch(`${baseUrl}/webhooks/rtn-alice-1`, {
      method: "POST",
      headers: { "x-webhook-secret": "wrong" }
    });
    expect(badHook.status).toBe(401);

    // 正确 secret 触发
    const goodHook = await fetch(`${baseUrl}/webhooks/rtn-alice-1`, {
      method: "POST",
      headers: { "x-webhook-secret": "my-hook-secret" }
    });
    expect(goodHook.status).toBe(200);
    const hookJson = (await goodHook.json()) as { ok: boolean; sessionId: string };
    expect(hookJson.ok).toBe(true);
    expect(hookJson.sessionId).toMatch(/^sess_/);

    await new Promise((r) => setTimeout(r, 350));

    // 5. 申请一次性 WS Ticket，并验证不可重复消费
    const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceAuth.accessToken}`
      },
      body: JSON.stringify({ purpose: "ws", sessionId: hookJson.sessionId })
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws?ticket=${ticket}`);
    const replayed: HarnessEventEnvelope[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", sessionId: hookJson.sessionId, afterSeq: 0 }));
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
    expect(replayed.some((e) => e.event.type === "routine.triggered")).toBe(true);

    // 二次使用同一张 ticket 必须失败
    await expect(
      new Promise<void>((resolve, reject) => {
        const wsDup = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws?ticket=${ticket}`);
        wsDup.once("open", () => {
          wsDup.close();
          resolve();
        });
        wsDup.once("close", (code) => {
          if (code === 4401) reject(new Error("rejected"));
        });
        wsDup.once("error", reject);
      })
    ).rejects.toThrow();

    // 6. 管理员经中控运行数据 API 查看 Alice 会话空间元数据（会话状态与存储统计）
    const runtimeDetail = (await (
      await fetch(`${baseUrl}/api/admin/runtime/session-spaces/${hookJson.sessionId}`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      })
    ).json()) as CloudSessionSpaceRuntimeDetail;
    expect(runtimeDetail.sessions.some((s) => s.id === hookJson.sessionId)).toBe(true);
    expect(runtimeDetail.storageStats).toBeDefined();
    expect(runtimeDetail.storageStats!.dbBytes).toBeGreaterThan(0);
    expect(runtimeDetail.storageStats!.dataBytes).toBeGreaterThan(0);
    expect(runtimeDetail.storageStats!.workspaceBytes).toBeGreaterThan(0);
    expect(runtimeDetail.storageStats!.fileCount).toBeGreaterThan(0);
    expect(runtimeDetail.storageStats!.dbPath).toBe(".tracking-harness/harness.db");

    // 7. 管理员停用 Alice：活跃 WS 立即被关闭，且原 Access Token 立即失效 403
    const wsClosedPromise = new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) resolve();
      else ws.once("close", () => resolve());
    });
    const disableRes = await fetch(`${baseUrl}/api/admin/users/${aliceMember.userId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(disableRes.status).toBe(200);
    await wsClosedPromise;

    const aliceMeAfterDisable = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${aliceAuth.accessToken}` }
    });
    expect(aliceMeAfterDisable.status).toBe(401);

    const aliceReloginAfterDisable = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@acme.test", password: "UserPass123!" })
    });
    expect(aliceReloginAfterDisable.status).toBe(403);

    // 8. 验证审计日志写入且没有对外删除途径
    const auditList = (await (
      await fetch(`${baseUrl}/api/admin/audit-logs`, {
        headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
      })
    ).json()) as { items: Array<{ action: string }> };
    expect(auditList.items.some((a) => a.action === "user.update")).toBe(true);
    expect(auditList.items.some((a) => a.action === "runtime.session_space.inspect")).toBe(true);
  }, 15_000);

  it("supports PKCE S256 browser SSO authorize/exchange, single-session logout isolation, and member self-service endpoints", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-sso-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({
      sandboxManager: manager,
      portalUrl: "http://127.0.0.1:17722",
      allowedRedirectOrigins: ["http://127.0.0.1:17723"]
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. status 返回 portalUrl，初始化平台管理员并创建普通 member
    const statusRes = await fetch(`${baseUrl}/api/auth/status`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { initialized: boolean; portalUrl?: string };
    expect(statusJson.initialized).toBe(false);
    expect(statusJson.portalUrl).toBe("http://127.0.0.1:17722");

    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "SSO Org",
        email: "admin@sso.dev",
        displayName: "SSO Admin",
        password: "AdminPassword123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminTokens = (await bootRes.json()) as AuthTokensResponse;

    const createMemberRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminTokens.accessToken}`
      },
      body: JSON.stringify({
        email: "member@sso.dev",
        displayName: "Regular Member",
        password: "MemberPassword123!",
        orgRole: "member"
      })
    });
    expect(createMemberRes.status).toBe(201);
    const memberSummary = (await createMemberRes.json()) as { userId: string };

    // 管理员为普通成员与组织分别配置配额
    await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminTokens.accessToken}`
      },
      body: JSON.stringify({
        targetType: "user",
        targetId: memberSummary.userId,
        period: "monthly",
        maxCostUsd: 25,
        maxTotalTokens: 100000
      })
    });

    // 2. 普通成员先在浏览器登录中控门户，然后完成 Desktop 回环 SSO PKCE 授权与换取
    const portalLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "member@sso.dev",
        password: "MemberPassword123!",
        deviceLabel: "Control Center Portal"
      })
    });
    expect(portalLoginRes.status).toBe(200);
    const portalTokens = (await portalLoginRes.json()) as AuthTokensResponse;

    // 2a. 拦截非法 redirectUri（Open Redirect 防护）
    const codeVerifier = "verifier_" + "a".repeat(55);
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
    const badRedirectRes = await fetch(`${baseUrl}/api/auth/sso/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${portalTokens.accessToken}`
      },
      body: JSON.stringify({
        clientType: "web",
        redirectUri: "https://evil.example.com/auth/callback",
        codeChallenge,
        codeChallengeMethod: "S256",
        state: "state-evil-check"
      })
    });
    expect(badRedirectRes.status).toBe(400);

    // 2b. 合法 Desktop loopback 授权码签发
    const desktopRedirect = "http://127.0.0.1:54321/auth/callback";
    const ssoAuthRes = await fetch(`${baseUrl}/api/auth/sso/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${portalTokens.accessToken}`
      },
      body: JSON.stringify({
        clientType: "desktop",
        redirectUri: desktopRedirect,
        codeChallenge,
        codeChallengeMethod: "S256",
        state: "state-desktop-1234",
        deviceLabel: "Desktop (windows)"
      })
    });
    expect(ssoAuthRes.status).toBe(200);
    const ssoAuth = (await ssoAuthRes.json()) as { code: string; state: string; redirectUri: string };
    expect(ssoAuth.code).toMatch(/^sso_/);

    // 2c. 正确 codeVerifier 换取独立客户端令牌
    const exchangeRes = await fetch(`${baseUrl}/api/auth/sso/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: ssoAuth.code,
        codeVerifier,
        redirectUri: desktopRedirect,
        clientType: "desktop",
        deviceLabel: "Desktop (windows)"
      })
    });
    expect(exchangeRes.status).toBe(200);
    const desktopTokens = (await exchangeRes.json()) as AuthTokensResponse;
    expect(desktopTokens.user.email).toBe("member@sso.dev");
    expect(desktopTokens.refreshToken).not.toBe(portalTokens.refreshToken);

    // 2d. 一次性授权码严禁重放
    const replayRes = await fetch(`${baseUrl}/api/auth/sso/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: ssoAuth.code,
        codeVerifier,
        redirectUri: desktopRedirect,
        clientType: "desktop"
      })
    });
    expect(replayRes.status).toBe(401);

    // 2e. 错误 codeVerifier 拒绝且销毁授权码
    const webVerifier = "web_verifier_" + "b".repeat(52);
    const webChallenge = crypto.createHash("sha256").update(webVerifier, "ascii").digest("base64url");
    const webAuthRes = await fetch(`${baseUrl}/api/auth/sso/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${portalTokens.accessToken}`
      },
      body: JSON.stringify({
        clientType: "web",
        redirectUri: "http://127.0.0.1:17723/auth/callback",
        codeChallenge: webChallenge,
        codeChallengeMethod: "S256",
        state: "state-web-9999"
      })
    });
    const webAuth = (await webAuthRes.json()) as { code: string };
    const wrongVerifierRes = await fetch(`${baseUrl}/api/auth/sso/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: webAuth.code,
        codeVerifier: "wrong_verifier_" + "x".repeat(50),
        redirectUri: "http://127.0.0.1:17723/auth/callback",
        clientType: "web"
      })
    });
    expect(wrongVerifierRes.status).toBe(401);

    // 3. 单端退出仅吊销桌面客户端会话，浏览器中控门户会话保持有效
    const logoutDesktopRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${desktopTokens.accessToken}` }
    });
    expect(logoutDesktopRes.status).toBe(200);

    const desktopMeAfterLogout = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${desktopTokens.accessToken}` }
    });
    expect(desktopMeAfterLogout.status).toBe(401);

    const portalMeStillAlive = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${portalTokens.accessToken}` }
    });
    expect(portalMeStillAlive.status).toBe(200);
    const portalMeJson = (await portalMeStillAlive.json()) as { currentSessionId?: string };
    expect(portalMeJson.currentSessionId).toBeTruthy();

    // 4. 普通成员个人中心接口（资料更新、个人配额、修改密码）可用，且 CORS preflight 放行 PATCH，/api/admin/* 仍严格 403
    const preflightPatch = await fetch(`${baseUrl}/api/me/profile`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://127.0.0.1:17722",
        "Access-Control-Request-Method": "PATCH",
        "Access-Control-Request-Headers": "authorization,content-type"
      }
    });
    expect([200, 204]).toContain(preflightPatch.status);
    expect(preflightPatch.headers.get("access-control-allow-methods") ?? "").toContain("PATCH");

    const patchProfileRes = await fetch(`${baseUrl}/api/me/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${portalTokens.accessToken}`
      },
      body: JSON.stringify({ displayName: "Updated Member Name" })
    });
    expect(patchProfileRes.status).toBe(200);
    const updatedUser = (await patchProfileRes.json()) as { displayName: string };
    expect(updatedUser.displayName).toBe("Updated Member Name");

    const myQuotasRes = await fetch(`${baseUrl}/api/me/quotas`, {
      headers: { Authorization: `Bearer ${portalTokens.accessToken}` }
    });
    expect(myQuotasRes.status).toBe(200);
    const myQuotas = (await myQuotasRes.json()) as Array<{ targetType: string; maxCostUsd: number }>;
    expect(myQuotas.some((q) => q.targetType === "user" && q.maxCostUsd === 25)).toBe(true);

    const badPwdRes = await fetch(`${baseUrl}/api/me/password`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${portalTokens.accessToken}`
      },
      body: JSON.stringify({
        currentPassword: "WrongPassword!",
        newPassword: "NewMemberPassword456!"
      })
    });
    expect(badPwdRes.status).toBe(400);

    const changePwdRes = await fetch(`${baseUrl}/api/me/password`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${portalTokens.accessToken}`
      },
      body: JSON.stringify({
        currentPassword: "MemberPassword123!",
        newPassword: "NewMemberPassword456!",
        revokeOtherSessions: false
      })
    });
    expect(changePwdRes.status).toBe(200);

    const adminOverviewAsMember = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${portalTokens.accessToken}` }
    });
    expect(adminOverviewAsMember.status).toBe(403);
  }, 15_000);

  it("allows same-host same-protocol web SSO redirect_uri for LAN HTTP portal while blocking different hosts and HTTPS downgrades", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-sso-lan-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cpLan = await createControlPlaneServer({
      sandboxManager: manager,
      portalUrl: "http://172.31.128.29:17722"
    });
    const lanBaseUrl = await cpLan.listen(0, "127.0.0.1");

    const tmpDirHttps = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-sso-https-"));
    const managerHttps = new LocalProcessSandboxLifecycleManager(tmpDirHttps);
    const cpHttps = await createControlPlaneServer({
      sandboxManager: managerHttps,
      portalUrl: "https://portal.example.com"
    });
    const httpsBaseUrl = await cpHttps.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cpLan.close();
      await cpHttps.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await fs.rm(tmpDirHttps, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const bootstrapAndGetToken = async (url: string, email: string) => {
      const res = await fetch(`${url}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Test Org",
          email,
          displayName: "Admin",
          password: "AdminPassword123!"
        })
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as AuthTokensResponse).accessToken;
    };

    const lanToken = await bootstrapAndGetToken(lanBaseUrl, "lan@example.com");
    const challenge = crypto.createHash("sha256").update("verifier_" + "a".repeat(55), "ascii").digest("base64url");

    // 内网 HTTP 门户允许同主机同协议 Web 回调
    const sameHostHttpRes = await fetch(`${lanBaseUrl}/api/auth/sso/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${lanToken}`
      },
      body: JSON.stringify({
        clientType: "web",
        redirectUri: "http://172.31.128.29:17723/auth/callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        state: "state-lan-ok"
      })
    });
    expect(sameHostHttpRes.status).toBe(200);

    // 不同内网主机必须拒绝（防 Open Redirect）
    const otherHostRes = await fetch(`${lanBaseUrl}/api/auth/sso/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${lanToken}`
      },
      body: JSON.stringify({
        clientType: "web",
        redirectUri: "http://172.31.128.99:17723/auth/callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        state: "state-lan-other"
      })
    });
    expect(otherHostRes.status).toBe(400);

    // HTTPS 门户允许同主机 HTTPS 回调，但拒绝降级为 HTTP
    const httpsToken = await bootstrapAndGetToken(httpsBaseUrl, "https@example.com");
    const sameHostHttpsRes = await fetch(`${httpsBaseUrl}/api/auth/sso/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${httpsToken}`
      },
      body: JSON.stringify({
        clientType: "web",
        redirectUri: "https://portal.example.com/auth/callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        state: "state-https-ok"
      })
    });
    expect(sameHostHttpsRes.status).toBe(200);

    const downgradeHttpRes = await fetch(`${httpsBaseUrl}/api/auth/sso/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${httpsToken}`
      },
      body: JSON.stringify({
        clientType: "web",
        redirectUri: "http://portal.example.com/auth/callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        state: "state-https-downgrade"
      })
    });
    expect(downgradeHttpRes.status).toBe(400);
  }, 15_000);

  it("isolates /api/me/usage, /api/me/quotas, and /api/auth/sessions across switched organizations and rejects cross-user revocations (#96)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-orgswitch-"));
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
        orgName: "Org Alpha",
        email: "alpha-admin@acme.dev",
        displayName: "Alpha Admin",
        password: "AdminPassword123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminTokens = (await bootRes.json()) as AuthTokensResponse;
    const orgAlphaId = adminTokens.activeOrg.id;

    // 创建普通成员（归属 Org Alpha）并为其配置 Org Alpha 专属月度配额
    const memberRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminTokens.accessToken}`
      },
      body: JSON.stringify({
        email: "switch-member@acme.dev",
        displayName: "Switch Member",
        password: "MemberPassword123!",
        orgRole: "member"
      })
    });
    expect(memberRes.status).toBe(201);
    const memberCreated = (await memberRes.json()) as { userId: string };

    await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminTokens.accessToken}`
      },
      body: JSON.stringify({
        targetType: "user",
        targetId: memberCreated.userId,
        period: "monthly",
        maxCostUsd: 12,
        maxTotalTokens: 100_000,
        action: "block"
      })
    });

    // 为同一用户构造第二个组织 Org Beta（含独立成员关系、配额与网关用量日志）以及另一名无关成员日志
    const orgBetaId = "org-beta-e2e";
    await cp.db.query(
      `INSERT INTO cc_organizations (id, slug, name) VALUES ($1, $2, $3)`,
      [orgBetaId, "org-beta", "Org Beta"]
    );
    await cp.db.query(
      `INSERT INTO cc_org_memberships (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)`,
      ["mem-beta-1", orgBetaId, memberCreated.userId, "member"]
    );
    await cp.db.query(
      `INSERT INTO cc_quotas (id, org_id, target_type, target_id, period, max_cost_usd, max_total_tokens, enabled)
       VALUES ($1, $2, 'user', $3, 'daily', 4.5, 25000, true)`,
      ["quota-beta-member", orgBetaId, memberCreated.userId]
    );
    await cp.db.query(
      `INSERT INTO cc_llm_usage_logs (id, request_id, org_id, user_id, workspace_id, provider_id, model_id, provider_type, model_key, billing_source, call_source, input_tokens, output_tokens, total_tokens, cost_usd, latency_ms, http_status, status)
       VALUES
         ('log-alpha-member', 'req-alpha-m', $1, $2, 'ws-a', 'p1', 'm1', 'openai', 'gpt-4o-alpha', 'org', 'interactive', 100, 50, 150, 0.05, 100, 200, 'ok'),
         ('log-alpha-other', 'req-alpha-admin', $1, $3, 'ws-a', 'p1', 'm1', 'openai', 'gpt-secret-admin', 'org', 'interactive', 900, 100, 1000, 0.99, 100, 200, 'ok'),
         ('log-beta-member', 'req-beta-m', $4, $2, 'ws-b', 'p2', 'm2', 'anthropic', 'claude-beta', 'org', 'interactive', 300, 200, 500, 0.25, 120, 200, 'ok')`,
      [orgAlphaId, memberCreated.userId, adminTokens.user.id, orgBetaId]
    );

    const memberLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "switch-member@acme.dev",
        password: "MemberPassword123!",
        deviceLabel: "Desktop Probe"
      })
    });
    expect(memberLoginRes.status).toBe(200);
    const alphaSession = (await memberLoginRes.json()) as AuthTokensResponse;
    expect(alphaSession.activeOrg.id).toBe(orgAlphaId);
    expect(alphaSession.organizations.map((o) => o.orgId)).toContain(orgBetaId);

    // 仅能看到自己在 Org Alpha 的用量与配额（不泄露 admin 日志也不泄露 Org Beta）
    const alphaUsage = (await (
      await fetch(`${baseUrl}/api/me/usage?range=30d`, {
        headers: { Authorization: `Bearer ${alphaSession.accessToken}` }
      })
    ).json()) as { dashboard: UsageDashboardStats; logs: Array<{ modelKey: string; userId: string }> };
    expect(alphaUsage.dashboard.totals.totalTokens).toBe(150);
    expect(alphaUsage.logs.map((l) => l.modelKey)).toEqual(["gpt-4o-alpha"]);

    const alphaQuotas = (await (
      await fetch(`${baseUrl}/api/me/quotas`, {
        headers: { Authorization: `Bearer ${alphaSession.accessToken}` }
      })
    ).json()) as Array<{ period: string; maxCostUsd: number }>;
    expect(alphaQuotas).toHaveLength(1);
    expect(alphaQuotas[0]?.maxCostUsd).toBe(12);

    // 切换活跃组织到未授权组织时拒绝 403
    const forbiddenSwitch = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: alphaSession.refreshToken, orgId: "org-non-member" })
    });
    expect(forbiddenSwitch.status).toBe(403);

    // 切换活跃组织到 Org Beta 后，/api/me/usage 与 /api/me/quotas 严格隔离为 Org Beta 数据
    const betaSwitchRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: alphaSession.refreshToken, orgId: orgBetaId })
    });
    expect(betaSwitchRes.status).toBe(200);
    const betaSession = (await betaSwitchRes.json()) as AuthTokensResponse;
    expect(betaSession.activeOrg.id).toBe(orgBetaId);

    const betaUsage = (await (
      await fetch(`${baseUrl}/api/me/usage?range=30d`, {
        headers: { Authorization: `Bearer ${betaSession.accessToken}` }
      })
    ).json()) as { dashboard: UsageDashboardStats; logs: Array<{ modelKey: string }> };
    expect(betaUsage.dashboard.totals.totalTokens).toBe(500);
    expect(betaUsage.logs.map((l) => l.modelKey)).toEqual(["claude-beta"]);

    const betaQuotas = (await (
      await fetch(`${baseUrl}/api/me/quotas`, {
        headers: { Authorization: `Bearer ${betaSession.accessToken}` }
      })
    ).json()) as Array<{ period: string; maxCostUsd: number }>;
    expect(betaQuotas).toHaveLength(1);
    expect(betaQuotas[0]?.maxCostUsd).toBe(4.5);

    // /api/auth/sessions 不返回令牌哈希，且尝试吊销他人会话不会成功
    const mySessions = (await (
      await fetch(`${baseUrl}/api/auth/sessions`, {
        headers: { Authorization: `Bearer ${betaSession.accessToken}` }
      })
    ).json()) as Array<Record<string, unknown>>;
    expect(mySessions.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(mySessions)).not.toContain("refreshTokenHash");
    expect(JSON.stringify(mySessions)).not.toContain("refresh_token_hash");

    const adminSessions = (await (
      await fetch(`${baseUrl}/api/auth/sessions`, {
        headers: { Authorization: `Bearer ${adminTokens.accessToken}` }
      })
    ).json()) as Array<{ id: string }>;
    const crossRevokeRes = await fetch(`${baseUrl}/api/auth/sessions/${adminSessions[0]!.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${betaSession.accessToken}` }
    });
    expect(crossRevokeRes.status).toBe(404);

    const adminMeAfterCrossAttempt = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${adminTokens.accessToken}` }
    });
    expect(adminMeAfterCrossAttempt.status).toBe(200);
  }, 15_000);

  it("supports server-side pagination, filtering, and newest-first ordering across control-plane list endpoints (#283)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-pagination-"));
    const manager = new LocalProcessSandboxLifecycleManager(path.join(tmpDir, "sandboxes"));
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    // 1. 初始化管理员并创建多名成员、多个会话
    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Pagination Org",
        email: "owner@pag.test",
        displayName: "Owner",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const ownerBoot = (await bootRes.json()) as { accessToken: string; activeOrg: { id: string } };
    const adminAuth = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerBoot.accessToken}`
    };

    const aliceCreateRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({
        email: "alice.alpha@pag.test",
        displayName: "Alice Alpha",
        password: "Password123!",
        orgRole: "auditor"
      })
    });
    expect(aliceCreateRes.status).toBe(201);
    const aliceMember = (await aliceCreateRes.json()) as { userId: string };

    const bobCreateRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({
        email: "bob.beta@pag.test",
        displayName: "Bob Beta",
        password: "Password123!",
        orgRole: "member"
      })
    });
    expect(bobCreateRes.status).toBe(201);
    const bobMember = (await bobCreateRes.json()) as { userId: string };

    // 2. 验证 /api/admin/users 服务端分页（按最新倒序）、搜索、角色与状态过滤，以及普通成员 403 拦截
    const usersPage1Res = await fetch(`${baseUrl}/api/admin/users?limit=2&offset=0`, {
      headers: adminAuth
    });
    expect(usersPage1Res.status).toBe(200);
    const usersPage1 = (await usersPage1Res.json()) as {
      items: Array<{ email: string; userId: string }>;
      total: number;
    };
    expect(usersPage1.total).toBe(3);
    expect(usersPage1.items).toHaveLength(2);
    expect(usersPage1.items[0]?.email).toBe("bob.beta@pag.test");
    expect(usersPage1.items[1]?.email).toBe("alice.alpha@pag.test");

    const usersPage2Res = await fetch(`${baseUrl}/api/admin/users?limit=2&offset=2`, {
      headers: adminAuth
    });
    const usersPage2 = (await usersPage2Res.json()) as {
      items: Array<{ email: string }>;
      total: number;
    };
    expect(usersPage2.total).toBe(3);
    expect(usersPage2.items).toHaveLength(1);
    expect(usersPage2.items[0]?.email).toBe("owner@pag.test");

    const usersFilteredRes = await fetch(
      `${baseUrl}/api/admin/users?query=alice&role=auditor&status=active&limit=10&offset=0`,
      { headers: adminAuth }
    );
    const usersFiltered = (await usersFilteredRes.json()) as {
      items: Array<{ email: string }>;
      total: number;
    };
    expect(usersFiltered.total).toBe(1);
    expect(usersFiltered.items[0]?.email).toBe("alice.alpha@pag.test");

    // 无参调用仍向下兼容数组格式
    const usersLegacyRes = await fetch(`${baseUrl}/api/admin/users`, { headers: adminAuth });
    expect(Array.isArray(await usersLegacyRes.json())).toBe(true);

    // 3. 为 Bob 登录 3 个设备会话并测试 /api/auth/sessions 与 /api/admin/users/:userId/sessions 分页与吊销
    let bobLatestToken = "";
    for (const label of ["Device One", "Device Two", "Device Three"]) {
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "bob.beta@pag.test",
          password: "Password123!",
          deviceLabel: label
        })
      });
      expect(loginRes.status).toBe(200);
      bobLatestToken = ((await loginRes.json()) as { accessToken: string }).accessToken;
    }

    // 普通成员不可访问 /api/admin/users
    const memberForbiddenRes = await fetch(`${baseUrl}/api/admin/users?limit=10&offset=0`, {
      headers: { Authorization: `Bearer ${bobLatestToken}` }
    });
    expect(memberForbiddenRes.status).toBe(403);

    const mySessPage1Res = await fetch(`${baseUrl}/api/auth/sessions?limit=2&offset=0`, {
      headers: { Authorization: `Bearer ${bobLatestToken}` }
    });
    const mySessPage1 = (await mySessPage1Res.json()) as {
      items: Array<{ id: string; deviceLabel: string }>;
      total: number;
    };
    expect(mySessPage1.total).toBe(3);
    expect(mySessPage1.items.map((s) => s.deviceLabel)).toEqual(["Device Three", "Device Two"]);

    const mySessPage2Res = await fetch(`${baseUrl}/api/auth/sessions?limit=2&offset=2`, {
      headers: { Authorization: `Bearer ${bobLatestToken}` }
    });
    const mySessPage2 = (await mySessPage2Res.json()) as {
      items: Array<{ id: string; deviceLabel: string }>;
      total: number;
    };
    expect(mySessPage2.total).toBe(3);
    expect(mySessPage2.items.map((s) => s.deviceLabel)).toEqual(["Device One"]);

    // 吊销第 2 页中的旧会话，并验证 status=revoked 筛选生效
    const revokeOldRes = await fetch(`${baseUrl}/api/auth/sessions/${mySessPage2.items[0]!.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${bobLatestToken}` }
    });
    expect(revokeOldRes.status).toBe(200);

    const adminUserSessFilteredRes = await fetch(
      `${baseUrl}/api/admin/users/${bobMember.userId}/sessions?query=One&status=revoked&limit=10&offset=0`,
      { headers: adminAuth }
    );
    expect(adminUserSessFilteredRes.status).toBe(200);
    const adminUserSessFiltered = (await adminUserSessFilteredRes.json()) as {
      items: Array<{ deviceLabel: string; revokedAt: string | null }>;
      total: number;
    };
    expect(adminUserSessFiltered.total).toBe(1);
    expect(adminUserSessFiltered.items[0]?.deviceLabel).toBe("Device One");
    expect(adminUserSessFiltered.items[0]?.revokedAt).toBeTruthy();

    // 4. 审计日志模糊动作筛选与翻页
    const auditPage1Res = await fetch(`${baseUrl}/api/admin/audit-logs?action=user&limit=1&offset=0`, {
      headers: adminAuth
    });
    const auditPage1 = (await auditPage1Res.json()) as {
      items: Array<{ id: string; action: string }>;
      total: number;
    };
    expect(auditPage1.total).toBe(2);
    expect(auditPage1.items).toHaveLength(1);
    expect(auditPage1.items[0]?.action).toBe("user.create");

    const auditPage2Res = await fetch(`${baseUrl}/api/admin/audit-logs?action=user&limit=1&offset=1`, {
      headers: adminAuth
    });
    const auditPage2 = (await auditPage2Res.json()) as {
      items: Array<{ id: string; action: string }>;
      total: number;
    };
    expect(auditPage2.total).toBe(2);
    expect(auditPage2.items).toHaveLength(1);
    expect(auditPage2.items[0]?.id).not.toBe(auditPage1.items[0]?.id);

    // 5. 网关调用流水按关键词、计费来源与状态服务端分页过滤
    await cp.quotaUsageService.recordUsage({
      requestId: "req-pag-1",
      orgId: ownerBoot.activeOrg.id,
      userId: bobMember.userId,
      workspaceId: "ws-pag-1",
      providerId: "prov-1",
      modelId: "mod-1",
      providerType: "openai",
      modelKey: "gpt-4o-mini",
      billingSource: "org",
      callSource: "interactive",
      inputTokens: 100,
      outputTokens: 50,
      latencyMs: 120,
      httpStatus: 200,
      status: "ok"
    });
    await cp.quotaUsageService.recordUsage({
      requestId: "req-pag-2",
      orgId: ownerBoot.activeOrg.id,
      userId: aliceMember.userId,
      workspaceId: "ws-pag-1",
      providerId: "prov-2",
      modelId: "mod-2",
      providerType: "anthropic",
      modelKey: "claude-sonnet",
      billingSource: "personal_byok",
      callSource: "interactive",
      inputTokens: 200,
      outputTokens: 80,
      latencyMs: 140,
      httpStatus: 500,
      status: "error",
      errorCode: "UPSTREAM_FAIL"
    });
    await cp.quotaUsageService.recordUsage({
      requestId: "req-pag-3",
      orgId: ownerBoot.activeOrg.id,
      userId: bobMember.userId,
      workspaceId: "ws-pag-1",
      providerId: "prov-1",
      modelId: "mod-1",
      providerType: "openai",
      modelKey: "gpt-4o",
      billingSource: "org",
      callSource: "interactive",
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 10,
      httpStatus: 402,
      status: "quota_rejected",
      errorCode: "QUOTA_EXCEEDED"
    });

    const usageFilteredRes = await fetch(
      `${baseUrl}/api/admin/usage/logs?query=bob&billingSource=org&status=quota_rejected&limit=10&offset=0`,
      { headers: adminAuth }
    );
    expect(usageFilteredRes.status).toBe(200);
    const usageFiltered = (await usageFilteredRes.json()) as {
      items: Array<{ requestId: string; modelKey: string }>;
      total: number;
    };
    expect(usageFiltered.total).toBe(1);
    expect(usageFiltered.items[0]?.requestId).toBe("req-pag-3");

    const usagePagedRes = await fetch(`${baseUrl}/api/admin/usage/logs?limit=2&offset=1`, {
      headers: adminAuth
    });
    const usagePaged = (await usagePagedRes.json()) as {
      items: Array<{ requestId: string }>;
      total: number;
    };
    expect(usagePaged.total).toBe(3);
    expect(usagePaged.items).toHaveLength(2);
  }, 25_000);

  it("/api/me/usage/heatmap 与 /api/me/usage/logs 支持按时区聚合、真实消耗/缓存统计与单日明细隔离 (#418)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-hm-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "heatmap-owner@acme.dev",
          displayName: "Heatmap Owner",
          password: "AdminPassword123!",
          orgName: "Heatmap Org"
        })
      })
    ).json()) as AuthTokensResponse;

    const peerRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        email: "heatmap-peer@acme.dev",
        displayName: "Peer",
        password: "MemberPassword123!",
        orgRole: "member"
      })
    });
    expect(peerRes.status).toBe(201);
    const peerMember = (await peerRes.json()) as { userId: string };

    // 2026-12-07T18:00:00Z 在 UTC 为 2026-12-07，在 Asia/Shanghai 为 2026-12-08 02:00
    await cp.db.query(
      `INSERT INTO cc_llm_usage_logs
       (id, request_id, org_id, user_id, workspace_id, provider_id, model_id, provider_type, model_key, billing_source, call_source,
        input_tokens, output_tokens, cached_input_tokens, reasoning_tokens, total_tokens, cost_usd, latency_ms, http_status, status, created_at)
       VALUES
         ('hm-1', 'req-hm-1', $1, $2, 'ws-1', 'p1', 'm1', 'openai', 'gpt-5', 'org', 'interactive', 1000, 500, 600, 50, 1500, 0.05, 100, 200, 'ok', '2026-12-07T18:00:00Z'),
         ('hm-2', 'req-hm-2', $1, $2, 'ws-1', 'p1', 'm1', 'openai', 'gpt-5', 'org', 'interactive', 400, 100, 100, 0, 500, 0.02, 90, 200, 'ok', '2026-12-07T10:00:00Z'),
         ('hm-err', 'req-hm-err', $1, $2, 'ws-1', 'p1', 'm1', 'openai', 'gpt-5', 'org', 'interactive', 999, 999, 0, 0, 1998, 9.99, 90, 500, 'error', '2026-12-07T12:00:00Z'),
         ('hm-peer', 'req-hm-peer', $1, $3, 'ws-1', 'p1', 'm1', 'openai', 'gpt-5', 'org', 'interactive', 8000, 1000, 0, 0, 9000, 5.00, 90, 200, 'ok', '2026-12-07T18:00:00Z')`,
      [boot.activeOrg.id, boot.user.id, peerMember.userId]
    );

    // 1. Asia/Shanghai 时区拆分为 2026-12-07 与 2026-12-08 两天，且剔除失败与他人的记录
    const shRes = await fetch(`${baseUrl}/api/me/usage/heatmap?tz=Asia/Shanghai`, {
      headers: { Authorization: `Bearer ${boot.accessToken}` }
    });
    expect(shRes.status).toBe(200);
    const shData = (await shRes.json()) as {
      timezone: string;
      earliestDate: string | null;
      days: Array<{
        date: string;
        requests: number;
        inputTokens: number;
        cachedInputTokens: number;
        totalTokens: number;
        realTokens: number;
        costUsd: number;
      }>;
    };
    expect(shData.timezone).toBe("Asia/Shanghai");
    expect(shData.earliestDate).toBe("2026-12-07");
    expect(shData.days).toHaveLength(2);
    expect(shData.days[0]).toMatchObject({
      date: "2026-12-07",
      requests: 1,
      inputTokens: 400,
      cachedInputTokens: 100,
      totalTokens: 500,
      realTokens: 400,
      costUsd: 0.02
    });
    expect(shData.days[1]).toMatchObject({
      date: "2026-12-08",
      requests: 1,
      inputTokens: 1000,
      cachedInputTokens: 600,
      totalTokens: 1500,
      realTokens: 900,
      costUsd: 0.05
    });

    // 2. 非法时区安全回退为 UTC（两天在 UTC 合并为 2026-12-07）
    const utcFallbackRes = await fetch(`${baseUrl}/api/me/usage/heatmap?tz=Invalid%2FZone`, {
      headers: { Authorization: `Bearer ${boot.accessToken}` }
    });
    expect(utcFallbackRes.status).toBe(200);
    const utcData = (await utcFallbackRes.json()) as typeof shData;
    expect(utcData.timezone).toBe("UTC");
    expect(utcData.days).toHaveLength(1);
    expect(utcData.days[0]?.date).toBe("2026-12-07");
    expect(utcData.days[0]?.totalTokens).toBe(2000);
    expect(utcData.days[0]?.realTokens).toBe(1300);

    // 3. 按具体日期 + 时区筛选本人网关请求明细（不泄露他人记录）
    const dayLogsRes = await fetch(
      `${baseUrl}/api/me/usage/logs?date=2026-12-08&tz=Asia/Shanghai`,
      { headers: { Authorization: `Bearer ${boot.accessToken}` } }
    );
    expect(dayLogsRes.status).toBe(200);
    const dayLogs = (await dayLogsRes.json()) as {
      items: Array<{ requestId: string; userId: string }>;
      total: number;
    };
    expect(dayLogs.total).toBe(1);
    expect(dayLogs.items.map((i) => i.requestId)).toEqual(["req-hm-1"]);
  }, 20_000);
});
