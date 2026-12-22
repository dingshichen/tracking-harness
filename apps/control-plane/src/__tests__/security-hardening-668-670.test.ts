import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { decodeJwt } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthTokensResponse } from "@tracking-harness/protocol";
import { LocalProcessSandboxLifecycleManager } from "../sandbox-manager.js";
import { createControlPlaneServer } from "../server.js";
import { validateSandboxImage } from "../services/org-user-service.js";

/**
 * 中控安全加固回归测试：覆盖 GitHub Issue #668 / #669 / #670 全部安全验收标准。
 * @author ding.shichen
 */
describe("Control Plane Security Hardening (#668, #669, #670)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function createTestCp(
    options: Parameters<typeof createControlPlaneServer>[0] = {}
  ) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-sec-668-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({
      sandboxManager: manager,
      ...options
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    return { cp, baseUrl };
  }

  async function bootstrapPlatformAdmin(baseUrl: string, email = "platform@sec.test") {
    const res = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Org Alpha",
        email,
        displayName: "Platform Admin",
        password: "PlatformPassword123!"
      })
    });
    expect(res.status).toBe(201);
    return (await res.json()) as AuthTokensResponse;
  }

  it("#668 blocks non-platform_admin org_admin from /internal/ops/* and privileged org fields while allowing platform_admin and ops token", async () => {
    const { cp, baseUrl } = await createTestCp({ opsToken: "super-secret-ops-token" });
    const platformAuth = await bootstrapPlatformAdmin(baseUrl);

    // 创建一个普通组织管理员（platformRole = "user", orgRole = "org_admin"）
    const createRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${platformAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "tenant-admin@sec.test",
        displayName: "Tenant Admin",
        password: "TenantPassword123!",
        orgRole: "org_admin"
      })
    });
    expect(createRes.status).toBe(201);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "tenant-admin@sec.test",
        password: "TenantPassword123!"
      })
    });
    expect(loginRes.status).toBe(200);
    const tenantAdmin = (await loginRes.json()) as AuthTokensResponse;
    expect(tenantAdmin.user.platformRole).toBe("user");
    expect(tenantAdmin.orgRole).toBe("org_admin");

    // 1. 普通 org_admin 调用 /internal/ops/* 全部返回 403 且不会触发 drain
    for (const [method, url, body] of [
      ["GET", "/internal/ops/status", undefined],
      ["POST", "/internal/ops/drain", { wait: false }],
      ["POST", "/internal/ops/sandbox-rollout", {}]
    ] as const) {
      const res = await fetch(`${baseUrl}${url}`, {
        method,
        headers: {
          Authorization: `Bearer ${tenantAdmin.accessToken}`,
          ...(body ? { "Content-Type": "application/json" } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      expect(res.status).toBe(403);
    }

    // /health/ready 保持 200（未被普通 org_admin 恶意 drain 瘫痪）
    const readyRes = await fetch(`${baseUrl}/health/ready`);
    expect(readyRes.status).toBe(200);

    // 审计日志已记录 ops.access denied
    const auditRes = await cp.db.query<{ action: string; result: string }>(
      "SELECT action, result FROM cc_audit_logs WHERE actor_user_id = $1 AND action = 'ops.access'",
      [tenantAdmin.user.id]
    );
    expect(auditRes.rows.length).toBeGreaterThanOrEqual(3);
    expect(auditRes.rows.every((r) => r.result === "denied")).toBe(true);

    // 2. 平台管理员与合法 opsToken 仍可正常访问 /internal/ops/status
    const platformOpsRes = await fetch(`${baseUrl}/internal/ops/status`, {
      headers: { Authorization: `Bearer ${platformAuth.accessToken}` }
    });
    expect(platformOpsRes.status).toBe(200);
    const tokenOpsRes = await fetch(`${baseUrl}/internal/ops/status`, {
      headers: { "X-Control-Plane-Ops-Token": "super-secret-ops-token" }
    });
    expect(tokenOpsRes.status).toBe(200);

    // 3. 普通 org_admin 禁止篡改 sandboxImage 或调高宿主机容器/会话空间/Bot并发/浏览器槽位配额
    const evilImagePatch = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tenantAdmin.accessToken}`
      },
      body: JSON.stringify({ sandboxImage: "evil/image:latest" })
    });
    expect(evilImagePatch.status).toBe(403);

    const raiseQuotasPatch = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tenantAdmin.accessToken}`
      },
      body: JSON.stringify({
        maxRunningSessionSpaces: 1000,
        maxRetainedSessionSpaces: 1000,
        maxSandboxes: 1000,
        maxRunningSandboxes: 1000,
        botMaxWorkers: 16
      })
    });
    expect(raiseQuotasPatch.status).toBe(403);

    // 普通 org_admin 仍可修改普通治理字段或维持/调低配额
    const safePatch = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tenantAdmin.accessToken}`
      },
      body: JSON.stringify({
        name: "Org Alpha Renamed",
        maxRunningSessionSpaces: 1,
        botMaxWorkers: 2
      })
    });
    expect(safePatch.status).toBe(200);

    // 4. 平台管理员可修改合法 sandboxImage，但非法格式镜像仍被拒绝 400
    const badFormatRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${platformAuth.accessToken}`
      },
      body: JSON.stringify({ sandboxImage: "evil/image; rm -rf /" })
    });
    expect(badFormatRes.status).toBe(400);

    const validPlatformPatch = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${platformAuth.accessToken}`
      },
      body: JSON.stringify({
        sandboxImage: "registry.example.com/tracking-harness/sandbox:v1.2.3",
        maxRunningSessionSpaces: 10,
        botMaxWorkers: 6
      })
    });
    expect(validPlatformPatch.status).toBe(200);

    // 白名单前缀校验
    expect(
      validateSandboxImage(
        "registry.example.com/th/sandbox:latest",
        "registry.example.com/th,ghcr.io/myorg"
      )
    ).toBe("registry.example.com/th/sandbox:latest");
    expect(() =>
      validateSandboxImage("evil.io/sandbox:latest", "registry.example.com/th")
    ).toThrow(/白名单/);
  }, 15_000);

  it("#669 enforces org/membership active checks on llmToken & wsTicket, preserves immutable rootIat on refresh, validates runtime-context workspaceId, and broadcasts selective session revocation on password change", async () => {
    const { cp, baseUrl } = await createTestCp();
    const admin = await bootstrapPlatformAdmin(baseUrl);

    // 创建普通成员（同时模拟加入第二个组织，停用 Org A 成员关系但保持 cc_users.status='active'）
    const createMemberRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin.accessToken}`
      },
      body: JSON.stringify({
        email: "multi@sec.test",
        displayName: "Multi Org User",
        password: "MemberPassword123!",
        orgRole: "member"
      })
    });
    expect(createMemberRes.status).toBe(201);
    const memberCreated = (await createMemberRes.json()) as { userId: string };

    // 直接插入第二个组织和成员关系
    await cp.db.query(
      "INSERT INTO cc_organizations (id, slug, name) VALUES ('org_beta', 'org-beta', 'Org Beta')"
    );
    await cp.db.query(
      "INSERT INTO cc_org_memberships (id, org_id, user_id, role, status) VALUES ('mem_beta', 'org_beta', $1, 'member', 'active')",
      [memberCreated.userId]
    );

    // 登录两个独立设备会话（session1 和 session2）
    const login1 = (await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "multi@sec.test", password: "MemberPassword123!" })
      })
    ).json()) as AuthTokensResponse;
    const login2 = (await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "multi@sec.test", password: "MemberPassword123!" })
      })
    ).json()) as AuthTokensResponse;

    const me1 = (await (
      await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${login1.accessToken}` }
      })
    ).json()) as { currentSessionId: string };
    const me2 = (await (
      await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${login2.accessToken}` }
      })
    ).json()) as { currentSessionId: string };

    // 1. GET /api/me/runtime-context 拦截任意伪造 workspaceId，放行默认与 local-desktop
    const forgedWsRes = await fetch(`${baseUrl}/api/me/runtime-context?workspaceId=victim_ws_123`, {
      headers: { Authorization: `Bearer ${login1.accessToken}` }
    });
    expect(forgedWsRes.status).toBe(403);

    const desktopCtxRes = await fetch(`${baseUrl}/api/me/runtime-context?workspaceId=local-desktop`, {
      headers: { Authorization: `Bearer ${login1.accessToken}` }
    });
    expect(desktopCtxRes.status).toBe(200);
    const desktopCtx = (await desktopCtxRes.json()) as { llmToken: string };
    const initialClaims = decodeJwt(desktopCtx.llmToken) as {
      workspaceId: string;
      iat: number;
      rootIat: number;
    };
    expect(initialClaims.workspaceId).toBe("local-desktop");
    expect(typeof initialClaims.rootIat).toBe("number");

    // 2. LLM 令牌续期必须继承初始 rootIat，超过 maxAgeSec 禁止无限续命
    const oldRootIat = Math.floor(Date.now() / 1000) - 7_200;
    const chainToken = await cp.authService.issueLlmExecutionToken(
      {
        orgId: admin.activeOrg.id,
        userId: memberCreated.userId,
        workspaceId: "local-desktop",
        authSessionId: me1.currentSessionId,
        rootIat: oldRootIat
      },
      900
    );
    const refreshedRes = await fetch(`${baseUrl}/api/auth/llm-token/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentLlmToken: chainToken })
    });
    expect(refreshedRes.status).toBe(200);
    const refreshedBody = (await refreshedRes.json()) as { llmToken: string };
    const refreshedJwt = decodeJwt(refreshedBody.llmToken) as { rootIat: number; iat: number };
    expect(refreshedJwt.rootIat).toBe(oldRootIat);
    expect(refreshedJwt.iat).toBeGreaterThanOrEqual(oldRootIat);

    // 距离 rootIat 超过 24h 后即使 iat 是刚刚签发的也必须拒绝续期
    const expiredChainToken = await cp.authService.issueLlmExecutionToken(
      {
        orgId: admin.activeOrg.id,
        userId: memberCreated.userId,
        workspaceId: "local-desktop",
        authSessionId: me1.currentSessionId,
        rootIat: Math.floor(Date.now() / 1000) - 90_000
      },
      900
    );
    const expiredRefreshRes = await fetch(`${baseUrl}/api/auth/llm-token/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentLlmToken: expiredChainToken })
    });
    expect(expiredRefreshRes.status).toBe(401);

    // 3. changeMyPassword(revokeOtherSessions: true) 广播跨实例事件、清其他会话 wsTicket 且保留当前会话连接
    const wsTicket1 = await cp.authService.issueWsTicket(
      await cp.authService.verifyAccessToken(login1.accessToken),
      { purpose: "ws" }
    );
    const wsTicket2 = await cp.authService.issueWsTicket(
      await cp.authService.verifyAccessToken(login2.accessToken),
      { purpose: "ws" }
    );
    const publishedEvents: Array<[string, string]> = [];
    const origPublish = cp.db.publishChannel?.bind(cp.db);
    cp.db.publishChannel = async (channel: string, payload: string) => {
      publishedEvents.push([channel, payload]);
      await origPublish?.(channel, payload);
    };
    const closedEvents: string[] = [];
    // 监听 onSessionRevoked 确认仅针对 session2 触发而不含 session1
    const revokedSessions: Array<string | undefined> = [];
    cp.authService.setSessionRevokedHandler((_uid, sid) => {
      revokedSessions.push(sid);
    });

    const changePwdRes = await fetch(`${baseUrl}/api/me/password`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${login1.accessToken}`
      },
      body: JSON.stringify({
        currentPassword: "MemberPassword123!",
        newPassword: "MemberPassword456!",
        revokeOtherSessions: true
      })
    });
    expect(changePwdRes.status).toBe(200);
    expect(revokedSessions).toEqual([me2.currentSessionId]);
    expect(closedEvents).toEqual([]);
    expect(
      publishedEvents.some(
        ([channel, payload]) =>
          channel === "th_cp_events" &&
          payload.includes(me2.currentSessionId) &&
          !payload.includes(me1.currentSessionId)
      )
    ).toBe(true);

    // session2 的 wsTicket 已被清理，session1 的 wsTicket 仍可消费
    await expect(cp.authService.consumeWsTicket(wsTicket2.ticket, "ws")).rejects.toThrow();
    const consumed1 = await cp.authService.consumeWsTicket(wsTicket1.ticket, "ws");
    expect(consumed1.authSessionId).toBe(me1.currentSessionId);

    // 4. 单组织停用成员（cc_users.status 仍为 active）后，verifyLlmExecutionToken 与 consumeWsTicket 实时拦截
    const unboundOrgALlmToken = await cp.authService.issueLlmExecutionToken({
      orgId: admin.activeOrg.id,
      userId: memberCreated.userId,
      workspaceId: "ws_cloud_test"
    });
    const pendingTicketOrgA = await cp.authService.issueWsTicket(
      await cp.authService.verifyAccessToken(login1.accessToken),
      { purpose: "ws" }
    );

    // 仅停用 Org A 成员关系（保持 cc_users.status='active'）
    await cp.db.query(
      "UPDATE cc_org_memberships SET status = 'disabled' WHERE org_id = $1 AND user_id = $2",
      [admin.activeOrg.id, memberCreated.userId]
    );
    await expect(cp.authService.verifyLlmExecutionToken(unboundOrgALlmToken)).rejects.toThrow(
      /membership is not active/i
    );
    await expect(cp.authService.consumeWsTicket(pendingTicketOrgA.ticket, "ws")).rejects.toThrow(
      /membership is not active/i
    );

    // 恢复成员但挂起整个组织，同样拦截
    await cp.db.query(
      "UPDATE cc_org_memberships SET status = 'active' WHERE org_id = $1 AND user_id = $2",
      [admin.activeOrg.id, memberCreated.userId]
    );
    const pendingTicket2 = await cp.authService.issueWsTicket(
      await cp.authService.verifyAccessToken(login1.accessToken),
      { purpose: "ws" }
    );
    await cp.db.query("UPDATE cc_organizations SET status = 'suspended' WHERE id = $1", [
      admin.activeOrg.id
    ]);
    await expect(cp.authService.verifyLlmExecutionToken(unboundOrgALlmToken)).rejects.toThrow(
      /suspended/i
    );
    await expect(cp.authService.consumeWsTicket(pendingTicket2.ticket, "ws")).rejects.toThrow(
      /suspended/i
    );
  }, 15_000);

  it("#670 enforces rate limiting & lockout, ignores spoofed X-Forwarded-For by default, and rejects forged Host header or unconfigured production web origins", async () => {
    const { cp, baseUrl } = await createTestCp({
      rateLimit: {
        loginIp: { windowMs: 60_000, maxRequests: 20 },
        loginFailure: {
          windowMs: 60_000,
          maxFailures: 3,
          baseLockoutMs: 30_000,
          maxLockoutMs: 60_000
        },
        ssoExchangeIp: { windowMs: 60_000, maxRequests: 2 },
        refreshIp: { windowMs: 60_000, maxRequests: 2 },
        passwordChange: { windowMs: 60_000, maxRequests: 2 },
        webhookIp: { windowMs: 60_000, maxRequests: 2 }
      }
    });
    const admin = await bootstrapPlatformAdmin(baseUrl);

    // 1. 伪造 X-Forwarded-For 不得污染审计 source_ip，也不得绕过登录失败锁定
    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": `203.0.113.${10 + i}`
        },
        body: JSON.stringify({
          email: "platform@sec.test",
          password: "WrongPassword!"
        })
      });
      expect(res.status).toBe(401);
    }

    // 第 4 次即使继续伪造新 XFF，依然触发 429 锁定并带 Retry-After
    const lockedRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "198.51.100.200"
      },
      body: JSON.stringify({
        email: "platform@sec.test",
        password: "PlatformPassword123!"
      })
    });
    expect(lockedRes.status).toBe(429);
    expect(Number(lockedRes.headers.get("retry-after"))).toBeGreaterThan(0);

    // 检查审计日志 source_ip 均为真实回环地址 127.0.0.1，绝不含伪造 XFF
    const auditIps = await cp.db.query<{ source_ip: string | null }>(
      "SELECT source_ip FROM cc_audit_logs WHERE action = 'auth.login'"
    );
    expect(auditIps.rows.length).toBeGreaterThanOrEqual(4);
    for (const row of auditIps.rows) {
      expect(row.source_ip).toBe("127.0.0.1");
    }

    // 2. sso/exchange、refresh、/api/me/password、/webhooks/:routineId 均触发 429 限流
    for (let i = 0; i < 2; i += 1) {
      await fetch(`${baseUrl}/api/auth/sso/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: "sso_fake",
          codeVerifier: "v".repeat(50),
          redirectUri: "http://127.0.0.1:17723/auth/callback",
          clientType: "web"
        })
      });
    }
    const sso429 = await fetch(`${baseUrl}/api/auth/sso/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: "sso_fake",
        codeVerifier: "v".repeat(50),
        redirectUri: "http://127.0.0.1:17723/auth/callback",
        clientType: "web"
      })
    });
    expect(sso429.status).toBe(429);

    for (let i = 0; i < 2; i += 1) {
      await fetch(`${baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: "fake_refresh_token" })
      });
    }
    const refresh429 = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: "fake_refresh_token" })
    });
    expect(refresh429.status).toBe(429);

    for (let i = 0; i < 2; i += 1) {
      await fetch(`${baseUrl}/api/me/password`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${admin.accessToken}`
        },
        body: JSON.stringify({
          currentPassword: "WrongPassword!",
          newPassword: "NewPassword123!"
        })
      });
    }
    const pwd429 = await fetch(`${baseUrl}/api/me/password`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin.accessToken}`
      },
      body: JSON.stringify({
        currentPassword: "WrongPassword!",
        newPassword: "NewPassword123!"
      })
    });
    expect(pwd429.status).toBe(429);

    for (let i = 0; i < 2; i += 1) {
      await fetch(`${baseUrl}/webhooks/rt_nonexistent`, {
        method: "POST",
        headers: { "X-Webhook-Secret": "bad-secret" }
      });
    }
    const webhook429 = await fetch(`${baseUrl}/webhooks/rt_nonexistent`, {
      method: "POST",
      headers: { "X-Webhook-Secret": "bad-secret" }
    });
    expect(webhook429.status).toBe(429);

    // 3. 显式开启 trustProxy=1 时，按最右侧受信任跳数解析真实 IP，仍免疫左侧伪造 XFF
    const { cp: cpProxy } = await createTestCp({ trustProxy: 1 });
    const injectedLogin = await cpProxy.app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: {
        "x-forwarded-for": "203.0.113.99, 198.51.100.7"
      },
      payload: {
        email: "nobody@sec.test",
        password: "WrongPassword!"
      }
    });
    expect(injectedLogin.statusCode).toBe(401);
    const proxyAudit = await cpProxy.db.query<{ source_ip: string | null }>(
      "SELECT source_ip FROM cc_audit_logs WHERE action = 'auth.login' ORDER BY created_at DESC LIMIT 1"
    );
    expect(proxyAudit.rows[0]?.source_ip).toBe("198.51.100.7");

    // 4. 伪造 Host: evil.example 不得通过 SSO redirectUri 或 openerOrigin 白名单
    const challenge = crypto
      .createHash("sha256")
      .update("verifier_" + "c".repeat(55), "ascii")
      .digest("base64url");
    const forgedHostSso = await cp.app.inject({
      method: "POST",
      url: "/api/auth/sso/authorize",
      headers: {
        host: "evil.example",
        authorization: `Bearer ${admin.accessToken}`
      },
      payload: {
        clientType: "web",
        redirectUri: "https://evil.example/auth/callback",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        state: "state-forged-host"
      }
    });
    expect(forgedHostSso.statusCode).toBe(400);

    expect(() =>
      cp.authService.validateAllowedClientOrigin("https://evil.example", "web", {
        host: "evil.example",
        proto: "https"
      })
    ).toThrow();

    // 5. 生产环境未显式配置允许源时，禁止隐式放行任何 web loopback 端口
    const { cp: cpProd } = await createTestCp({
      nodeEnv: "production",
      jwtSecret: "prod-strong-jwt-secret-at-least-32-bytes-long!"
    });
    expect(() =>
      cpProd.authService.validateSsoRedirectUri("web", "http://127.0.0.1:17723/auth/callback")
    ).toThrow();
    expect(() =>
      cpProd.authService.validateAllowedClientOrigin("http://127.0.0.1:17723", "web")
    ).toThrow();
  }, 30_000);
});
