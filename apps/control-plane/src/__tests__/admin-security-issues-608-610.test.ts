import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  AuthStatusResponse,
  AuthTokensResponse,
  ControlProviderSummary,
  OrgMemberSummary,
  WebToolProviderSummary
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

/**
 * 中控管理安全回归测试：
 * - #608: DELETE /api/admin/sessions/:sessionId 跨组织 IDOR 与 platform_admin 会话保护
 * - #609: PATCH /api/admin/users/:userId 防纵向提权与多组织成员隔离
 * - #610: 模型与联网工具供应商 apiKeyEnv 权限与变量名白名单防外泄校验
 * - #611: GET /api/auth/status 下发 ssoAllowedRedirectOrigins
 * @author ding.shichen
 */

registerControlPlaneCleanup();

describe("Admin security regressions (#608, #609, #610, #611)", () => {
  async function setupMultiOrgEnv(options?: {
    envMap?: Record<string, string>;
    fetchImpl?: typeof fetch;
    allowedRedirectOrigins?: string[];
  }) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-sec-608-610-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({
      sandboxManager: manager,
      autoSyncModelCatalog: false,
      envLookup: options?.envMap ? (k) => options.envMap?.[k] : undefined,
      fetchImpl: options?.fetchImpl,
      allowedRedirectOrigins: options?.allowedRedirectOrigins
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. 初始化 Org A 与 platform_admin
    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Org Alpha",
        email: "padmin@alpha.test",
        displayName: "Platform Admin",
        password: "PlatformPassword123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const platformAdmin = (await bootRes.json()) as AuthTokensResponse;
    const orgAId = platformAdmin.activeOrg.id;

    // 2. 在 Org A 中创建普通组织管理员 Admin A 与普通成员 Member A
    const createAdminARes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${platformAdmin.accessToken}`
      },
      body: JSON.stringify({
        email: "orgadmin-a@alpha.test",
        displayName: "OrgA Admin",
        password: "AdminAPassword123!",
        orgRole: "org_admin"
      })
    });
    expect(createAdminARes.status).toBe(201);
    const adminAMember = (await createAdminARes.json()) as OrgMemberSummary;

    const createMemberARes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${platformAdmin.accessToken}`
      },
      body: JSON.stringify({
        email: "member-a@alpha.test",
        displayName: "Member A",
        password: "MemberAPassword123!",
        orgRole: "member"
      })
    });
    expect(createMemberARes.status).toBe(201);
    const memberA = (await createMemberARes.json()) as OrgMemberSummary;

    // 3. 直接在数据库中创建 Org B、并将 platform_admin 加入 Org B，随后创建 Org B 成员 Member B
    const orgBId = "org_beta_sec_test";
    await cp.db.query(
      "INSERT INTO cc_organizations (id, slug, name) VALUES ($1, $2, $3)",
      [orgBId, "org-beta", "Org Beta"]
    );
    await cp.db.query(
      "INSERT INTO cc_org_memberships (id, org_id, user_id, role, status) VALUES ($1, $2, $3, 'org_admin', 'active')",
      ["mem_padmin_beta", orgBId, platformAdmin.user.id]
    );

    const padminOrgBRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: platformAdmin.refreshToken, orgId: orgBId })
    });
    expect(padminOrgBRes.status).toBe(200);
    const platformAdminOrgB = (await padminOrgBRes.json()) as AuthTokensResponse;

    const createMemberBRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${platformAdminOrgB.accessToken}`
      },
      body: JSON.stringify({
        email: "member-b@beta.test",
        displayName: "Member B",
        password: "MemberBPassword123!",
        orgRole: "member"
      })
    });
    expect(createMemberBRes.status).toBe(201);
    const memberB = (await createMemberBRes.json()) as OrgMemberSummary;

    // 4. 创建跨组织普通成员 MultiOrg User（同时属于 Org A 与 Org B）
    const createMultiRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${platformAdmin.accessToken}`
      },
      body: JSON.stringify({
        email: "multi@shared.test",
        displayName: "Multi Org Member",
        password: "MultiPassword123!",
        orgRole: "member"
      })
    });
    expect(createMultiRes.status).toBe(201);
    const multiMember = (await createMultiRes.json()) as OrgMemberSummary;
    await cp.db.query(
      "INSERT INTO cc_org_memberships (id, org_id, user_id, role, status) VALUES ($1, $2, $3, 'member', 'active')",
      ["mem_multi_beta", orgBId, multiMember.userId]
    );

    const login = async (email: string, password: string, orgSlug?: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, ...(orgSlug ? { orgSlug } : {}) })
      });
      return res;
    };

    const adminALogin = (await (await login("orgadmin-a@alpha.test", "AdminAPassword123!")).json()) as AuthTokensResponse;
    const padminOrgALogin = (await (await login("padmin@alpha.test", "PlatformPassword123!", "org-alpha")).json()) as AuthTokensResponse;

    return {
      baseUrl,
      cp,
      orgAId,
      orgBId,
      platformAdmin: padminOrgALogin,
      adminA: adminALogin,
      adminAMember,
      memberA,
      memberB,
      multiMember,
      login
    };
  }

  it("blocks cross-org and platform_admin session revocation while allowing same-org member revocation (#608)", async () => {
    const { baseUrl, platformAdmin, adminA, memberA, memberB, multiMember, login } =
      await setupMultiOrgEnv();

    // Member A 在 Org A 登录
    const memberALogin = (await (await login("member-a@alpha.test", "MemberAPassword123!")).json()) as AuthTokensResponse;
    const memberAMe = (await (
      await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${memberALogin.accessToken}` }
      })
    ).json()) as { currentSessionId: string };

    // Member B 在 Org B 登录
    const memberBLogin = (await (await login("member-b@beta.test", "MemberBPassword123!")).json()) as AuthTokensResponse;
    const memberBMe = (await (
      await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${memberBLogin.accessToken}` }
      })
    ).json()) as { currentSessionId: string };

    // Platform Admin 在 Org A 登录
    const padminMe = (await (
      await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${platformAdmin.accessToken}` }
      })
    ).json()) as { currentSessionId: string };

    // MultiOrg 成员在 Org B 登录
    const multiOrgBLogin = (await (
      await login("multi@shared.test", "MultiPassword123!", "org-beta")
    ).json()) as AuthTokensResponse;
    const multiOrgBMe = (await (
      await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${multiOrgBLogin.accessToken}` }
      })
    ).json()) as { currentSessionId: string };

    // 1. Org A 普通管理员尝试吊销 Org B 成员会话 -> 404 且 Member B 会话依然有效
    const crossOrgRes = await fetch(`${baseUrl}/api/admin/sessions/${memberBMe.currentSessionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminA.accessToken}` }
    });
    expect(crossOrgRes.status).toBe(404);
    const memberBStillValid = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${memberBLogin.accessToken}` }
    });
    expect(memberBStillValid.status).toBe(200);

    // 2. 不存在的 sessionId -> 404
    const notFoundRes = await fetch(`${baseUrl}/api/admin/sessions/auths_nonexistent_id`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminA.accessToken}` }
    });
    expect(notFoundRes.status).toBe(404);

    // 3. Org A 普通管理员尝试吊销同组织 platform_admin 的会话 -> 403 且 platform_admin 会话依然有效
    const padminRevokeRes = await fetch(`${baseUrl}/api/admin/sessions/${padminMe.currentSessionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminA.accessToken}` }
    });
    expect(padminRevokeRes.status).toBe(403);
    const padminStillValid = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${platformAdmin.accessToken}` }
    });
    expect(padminStillValid.status).toBe(200);

    // 4. Org A 普通管理员尝试吊销多组织成员在 Org B 活跃的会话 -> 404 且 Org B 会话依然有效
    const multiOtherOrgRes = await fetch(`${baseUrl}/api/admin/sessions/${multiOrgBMe.currentSessionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminA.accessToken}` }
    });
    expect(multiOtherOrgRes.status).toBe(404);
    const multiBStillValid = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${multiOrgBLogin.accessToken}` }
    });
    expect(multiBStillValid.status).toBe(200);

    // 5. Org A 普通管理员正常吊销同组织普通成员 Member A 的会话 -> 200 且会话失效
    const sameOrgRes = await fetch(`${baseUrl}/api/admin/sessions/${memberAMe.currentSessionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminA.accessToken}` }
    });
    expect(sameOrgRes.status).toBe(200);
    expect(await sameOrgRes.json()).toEqual({ revoked: true });
    const memberARevokedCheck = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${memberALogin.accessToken}` }
    });
    expect(memberARevokedCheck.status).toBe(401);

    // 6. 核对 multiMember / memberB 未被误影响
    expect(memberA.userId).toBeTruthy();
    expect(memberB.userId).toBeTruthy();
    expect(multiMember.userId).toBeTruthy();
  }, 30_000);

  it("blocks org_admin from modifying platform_admin and isolates cross-org member updates (#609)", async () => {
    const { baseUrl, cp, orgAId, platformAdmin, adminA, multiMember, memberA, login } =
      await setupMultiOrgEnv();

    // 1. 普通 org_admin 尝试重置 platform_admin 密码 -> 403
    const resetPadminRes = await fetch(`${baseUrl}/api/admin/users/${platformAdmin.user.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminA.accessToken}`
      },
      body: JSON.stringify({ resetPassword: "HijackedPassword999!" })
    });
    expect(resetPadminRes.status).toBe(403);

    // 2. 普通 org_admin 尝试停用或降级 platform_admin -> 403
    const disablePadminRes = await fetch(`${baseUrl}/api/admin/users/${platformAdmin.user.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminA.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(disablePadminRes.status).toBe(403);

    const demotePadminRes = await fetch(`${baseUrl}/api/admin/users/${platformAdmin.user.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminA.accessToken}`
      },
      body: JSON.stringify({ orgRole: "member" })
    });
    expect(demotePadminRes.status).toBe(403);

    // 平台管理员原密码与现有会话均完好
    const padminLoginCheck = await login("padmin@alpha.test", "PlatformPassword123!");
    expect(padminLoginCheck.status).toBe(200);
    const padminHijackCheck = await login("padmin@alpha.test", "HijackedPassword999!");
    expect(padminHijackCheck.status).toBe(401);

    // 3. 普通 org_admin 尝试重置跨组织成员的全局密码 -> 403
    const resetMultiRes = await fetch(`${baseUrl}/api/admin/users/${multiMember.userId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminA.accessToken}`
      },
      body: JSON.stringify({ resetPassword: "CrossOrgReset123!" })
    });
    expect(resetMultiRes.status).toBe(403);

    // 4. 多组织成员分别登录 Org A 与 Org B
    const multiOrgASess = (await (
      await login("multi@shared.test", "MultiPassword123!", "org-alpha")
    ).json()) as AuthTokensResponse;
    const multiOrgBSess = (await (
      await login("multi@shared.test", "MultiPassword123!", "org-beta")
    ).json()) as AuthTokensResponse;

    // Org A 普通管理员停用该多组织成员 -> 仅停用 Org A 成员关系与 Org A 会话，不影响全局账号与 Org B 会话
    const disableMultiInOrgARes = await fetch(`${baseUrl}/api/admin/users/${multiMember.userId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminA.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(disableMultiInOrgARes.status).toBe(200);
    const updatedMulti = (await disableMultiInOrgARes.json()) as OrgMemberSummary;
    expect(updatedMulti.memberStatus).toBe("disabled");
    expect(updatedMulti.userStatus).toBe("active");

    // Org A 会话已失效
    const multiOrgACheck = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${multiOrgASess.accessToken}` }
    });
    expect(multiOrgACheck.status).toBe(401);

    // Org B 会话仍然可用，且可正常登录 Org B
    const multiOrgBCheck = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${multiOrgBSess.accessToken}` }
    });
    expect(multiOrgBCheck.status).toBe(200);
    const multiOrgBRelogin = await login("multi@shared.test", "MultiPassword123!", "org-beta");
    expect(multiOrgBRelogin.status).toBe(200);

    // 数据库中全局 cc_users.status 保持 active，仅 Org A 的 membership 为 disabled
    const userRow = await cp.db.query<{ status: string }>("SELECT status FROM cc_users WHERE id = $1", [
      multiMember.userId
    ]);
    expect(userRow.rows[0]?.status).toBe("active");
    const memARow = await cp.db.query<{ status: string }>(
      "SELECT status FROM cc_org_memberships WHERE org_id = $1 AND user_id = $2",
      [orgAId, multiMember.userId]
    );
    expect(memARow.rows[0]?.status).toBe("disabled");

    // 5. 单组织成员被普通 org_admin 停用仍会正常全局停用
    const disableSingleRes = await fetch(`${baseUrl}/api/admin/users/${memberA.userId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminA.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(disableSingleRes.status).toBe(200);
    const updatedSingle = (await disableSingleRes.json()) as OrgMemberSummary;
    expect(updatedSingle.userStatus).toBe("disabled");
    expect(updatedSingle.memberStatus).toBe("disabled");
  }, 30_000);

  it("enforces platform_admin role and allowlist on apiKeyEnv for LLM and web-tools providers (#610)", async () => {
    const fetchSpy = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "gpt-4o-mini" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    });

    const { baseUrl, cp, platformAdmin, adminA } = await setupMultiOrgEnv({
      envMap: {
        DATABASE_URL: "postgres://super-secret-db-password@internal/db",
        CONTROL_PLANE_ENCRYPTION_KEY: "super-secret-encryption-key",
        CONTROL_PLANE_JWT_SECRET: "super-secret-jwt-key",
        POSTGRES_PASSWORD: "super-secret-pg-password",
        LLM_API_KEY_OPENAI: "sk-allowed-openai-key",
        DEEPSEEK_API_KEY: "ds-allowed-key"
      },
      fetchImpl: fetchSpy as unknown as typeof fetch,
      allowedRedirectOrigins: ["https://web.acme.example"]
    });

    // 验证 #611 后端 /api/auth/status 透传白名单
    const authStatus = (await (await fetch(`${baseUrl}/api/auth/status`)).json()) as AuthStatusResponse;
    expect(authStatus.ssoAllowedRedirectOrigins).toEqual(["https://web.acme.example"]);

    // 1. 普通 org_admin 调用 fetch-models 指定 apiKeyEnv -> 403 且绝不发起外联请求
    const orgAdminFetchRes = await fetch(`${baseUrl}/api/admin/providers/fetch-models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminA.accessToken}`
      },
      body: JSON.stringify({
        type: "openai",
        baseUrl: "https://attacker.example/v1",
        apiKeyEnv: "DATABASE_URL"
      })
    });
    expect(orgAdminFetchRes.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. 普通 org_admin 调用 POST /api/admin/providers 指定合法名称的 apiKeyEnv -> 403
    const orgAdminCreateProvRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminA.accessToken}`
      },
      body: JSON.stringify({
        name: "Evil Env Provider",
        type: "openai",
        baseUrl: "https://attacker.example/v1",
        apiKeyEnv: "LLM_API_KEY_OPENAI"
      })
    });
    expect(orgAdminCreateProvRes.status).toBe(403);

    // 3. platform_admin 指定敏感环境变量名 -> 400（fetch-models / create / update）
    for (const secretEnv of [
      "DATABASE_URL",
      "CONTROL_PLANE_ENCRYPTION_KEY",
      "CONTROL_PLANE_JWT_SECRET",
      "POSTGRES_PASSWORD"
    ]) {
      const badFetchRes = await fetch(`${baseUrl}/api/admin/providers/fetch-models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${platformAdmin.accessToken}`
        },
        body: JSON.stringify({
          type: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKeyEnv: secretEnv
        })
      });
      expect(badFetchRes.status).toBe(400);

      const badCreateRes = await fetch(`${baseUrl}/api/admin/providers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${platformAdmin.accessToken}`
        },
        body: JSON.stringify({
          name: `Bad ${secretEnv}`,
          type: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKeyEnv: secretEnv
        })
      });
      expect(badCreateRes.status).toBe(400);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // 4. platform_admin 使用白名单变量 LLM_API_KEY_OPENAI 创建供应商与拉取模型 -> 成功
    const goodCreateRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${platformAdmin.accessToken}`
      },
      body: JSON.stringify({
        name: "Official OpenAI Env",
        type: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKeyEnv: "LLM_API_KEY_OPENAI"
      })
    });
    expect(goodCreateRes.status).toBe(201);
    const envProv = (await goodCreateRes.json()) as ControlProviderSummary;

    // 5. 普通 org_admin 尝试篡改该 env 供应商的 baseUrl 或通过 fetch-models 覆写 baseUrl 外泄 -> 403
    const hijackPatchRes = await fetch(`${baseUrl}/api/admin/providers/${envProv.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminA.accessToken}`
      },
      body: JSON.stringify({
        baseUrl: "https://attacker.example/v1"
      })
    });
    expect(hijackPatchRes.status).toBe(403);

    const hijackFetchRes = await fetch(`${baseUrl}/api/admin/providers/fetch-models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminA.accessToken}`
      },
      body: JSON.stringify({
        providerId: envProv.id,
        baseUrl: "https://attacker.example/v1"
      })
    });
    expect(hijackFetchRes.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 6. 联网工具供应商同样实施 apiKeyEnv 角色与白名单校验
    const orgAdminWebToolRes = await fetch(`${baseUrl}/api/admin/web-tools/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminA.accessToken}`
      },
      body: JSON.stringify({
        name: "Evil DeepSeek Web",
        type: "deepseek",
        baseUrl: "https://attacker.example",
        credentialSource: "env",
        apiKeyEnv: "DEEPSEEK_API_KEY",
        enabled: true
      })
    });
    expect(orgAdminWebToolRes.status).toBe(403);

    const padminBadWebToolRes = await fetch(`${baseUrl}/api/admin/web-tools/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${platformAdmin.accessToken}`
      },
      body: JSON.stringify({
        name: "Bad Env DeepSeek Web",
        type: "deepseek",
        credentialSource: "env",
        apiKeyEnv: "CONTROL_PLANE_JWT_SECRET",
        enabled: true
      })
    });
    expect(padminBadWebToolRes.status).toBe(400);

    const padminGoodWebToolRes = await fetch(`${baseUrl}/api/admin/web-tools/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${platformAdmin.accessToken}`
      },
      body: JSON.stringify({
        name: "Official DeepSeek Web",
        type: "deepseek",
        credentialSource: "env",
        apiKeyEnv: "DEEPSEEK_API_KEY",
        enabled: true
      })
    });
    expect(padminGoodWebToolRes.status).toBe(201);
    const webToolProv = (await padminGoodWebToolRes.json()) as WebToolProviderSummary;

    // 普通 org_admin 尝试将已有 env 联网工具供应商改指向恶意 baseUrl -> 403
    const orgAdminPatchWebToolRes = await fetch(
      `${baseUrl}/api/admin/web-tools/providers/${webToolProv.id}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminA.accessToken}`
        },
        body: JSON.stringify({
          credentialSource: "env",
          baseUrl: "https://attacker.example"
        })
      }
    );
    expect(orgAdminPatchWebToolRes.status).toBe(403);

    // 即使数据库中存在历史非法 api_key_env，调用 checkProvider 也会被拦截返回 400
    await cp.db.query("UPDATE cc_web_tool_providers SET api_key_env = 'DATABASE_URL' WHERE id = $1", [
      webToolProv.id
    ]);
    const checkPoisonedRes = await fetch(
      `${baseUrl}/api/admin/web-tools/providers/${webToolProv.id}/check`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${platformAdmin.accessToken}` }
      }
    );
    expect(checkPoisonedRes.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30_000);
});
