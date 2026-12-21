import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AuthSessionSummary,
  AuthTokensResponse,
  ModelCatalogResponse,
  ModelCatalogSyncStatus,
  OrgMemberSummary
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

/**
 * 中控回归测试：
 * - #616: OrgUserService.updateMember 防自锁校验（禁止停用/降级当前登录账号）与中文错误提示
 * - #624: GET /api/admin/users/:userId/sessions 多组织会话隔离与 canRevoke 权限契约对齐
 * - #626: GET /api/model-catalog 数据库层 LIMIT/OFFSET 服务端筛选分页与全源失败保留历史状态
 * @author ding.shichen
 */

registerControlPlaneCleanup();

describe("Control plane regressions (#616, #624, #626)", () => {
  async function setupEnv(options?: { fetchImpl?: typeof fetch }) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-616-624-626-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({
      sandboxManager: manager,
      autoSyncModelCatalog: false,
      fetchImpl: options?.fetchImpl
    });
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
        email: "padmin@alpha.test",
        displayName: "Platform Admin",
        password: "PlatformPassword123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const platformAdmin = (await bootRes.json()) as AuthTokensResponse;
    return { cp, baseUrl, platformAdmin };
  }

  it("blocks self-disable/self-demote and returns Chinese error messages for self lockout and last org admin (#616)", async () => {
    const { baseUrl, platformAdmin } = await setupEnv();

    // 1. 创建第二名组织管理员 Admin 2
    const createAdmin2Res = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${platformAdmin.accessToken}`
      },
      body: JSON.stringify({
        email: "admin2@alpha.test",
        displayName: "Second Admin",
        password: "Admin2Password123!",
        orgRole: "org_admin"
      })
    });
    expect(createAdmin2Res.status).toBe(201);
    const admin2 = (await createAdmin2Res.json()) as OrgMemberSummary;

    const admin2LoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "admin2@alpha.test",
        password: "Admin2Password123!"
      })
    });
    expect(admin2LoginRes.status).toBe(200);
    const admin2Tokens = (await admin2LoginRes.json()) as AuthTokensResponse;

    // 2. 即使组织有 2 名活跃管理员，Admin 2 也不能禁用或降级自己
    const selfDisableRes = await fetch(`${baseUrl}/api/admin/users/${admin2.userId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin2Tokens.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(selfDisableRes.status).toBe(400);
    const selfDisableBody = (await selfDisableRes.json()) as {
      code?: string;
      error?: string;
    };
    expect(selfDisableBody.code).toBe("SELF_LOCKOUT_FORBIDDEN");
    expect(selfDisableBody.error).toContain("不允许停用或调整当前登录账号");

    const selfDemoteRes = await fetch(`${baseUrl}/api/admin/users/${admin2.userId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin2Tokens.accessToken}`
      },
      body: JSON.stringify({ orgRole: "member" })
    });
    expect(selfDemoteRes.status).toBe(400);
    const selfDemoteBody = (await selfDemoteRes.json()) as {
      code?: string;
      error?: string;
    };
    expect(selfDemoteBody.code).toBe("SELF_LOCKOUT_FORBIDDEN");
    expect(selfDemoteBody.error).toContain("不允许停用或调整当前登录账号");

    // 3. 当组织只剩唯一一名活跃组织管理员（将 platformAdmin 先降为 member 后仅剩 admin2）时，
    //    或通过平台管理员在另一组织中测试 LAST_ORG_ADMIN 中文报错
    const { cp } = await setupEnv();
    const orgBId = "org_last_admin_check";
    await cp.db.query(
      "INSERT INTO cc_organizations (id, slug, name) VALUES ($1, $2, $3)",
      [orgBId, "org-last-admin", "Org Last Admin"]
    );
    await cp.db.query(
      "INSERT INTO cc_users (id, email, display_name, password_hash, platform_role, status) VALUES ($1, $2, $3, $4, 'user', 'active')",
      ["usr_sole_admin", "sole@beta.test", "Sole Admin", "hash"]
    );
    await cp.db.query(
      "INSERT INTO cc_org_memberships (id, org_id, user_id, role, status) VALUES ($1, $2, $3, 'org_admin', 'active')",
      ["mem_sole_admin", orgBId, "usr_sole_admin"]
    );

    await expect(
      cp.orgUserService.updateMember(
        orgBId,
        "usr_sole_admin",
        { status: "disabled" },
        { userId: "usr_platform_actor", email: "padmin@alpha.test", platformRole: "platform_admin" }
      )
    ).rejects.toThrow("不允许停用或降级组织内最后一个活跃管理员。");
  }, 30_000);

  it("isolates cross-org user sessions and annotates canRevoke consistently with revoke policy (#624)", async () => {
    const { cp, baseUrl, platformAdmin } = await setupEnv();
    const orgAId = platformAdmin.activeOrg.id;

    // 创建 Org A 的普通组织管理员、审计员、多组织成员
    const createUser = async (
      token: string,
      payload: { email: string; displayName: string; password: string; orgRole: string }
    ) => {
      const res = await fetch(`${baseUrl}/api/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify(payload)
      });
      expect(res.status).toBe(201);
      return (await res.json()) as OrgMemberSummary;
    };

    const orgAdminA = await createUser(platformAdmin.accessToken, {
      email: "admin-a@alpha.test",
      displayName: "OrgA Admin",
      password: "Password123!",
      orgRole: "org_admin"
    });
    const auditorA = await createUser(platformAdmin.accessToken, {
      email: "auditor-a@alpha.test",
      displayName: "OrgA Auditor",
      password: "Password123!",
      orgRole: "auditor"
    });
    const multiUser = await createUser(platformAdmin.accessToken, {
      email: "multi@shared.test",
      displayName: "Multi User",
      password: "Password123!",
      orgRole: "member"
    });
    expect(orgAdminA.userId).toBeTruthy();
    expect(auditorA.userId).toBeTruthy();

    // 创建 Org B 并将 multiUser 加入 Org B
    const orgBId = "org_beta_iso_624";
    await cp.db.query(
      "INSERT INTO cc_organizations (id, slug, name) VALUES ($1, $2, $3)",
      [orgBId, "org-beta-624", "Org Beta 624"]
    );
    await cp.db.query(
      "INSERT INTO cc_org_memberships (id, org_id, user_id, role, status) VALUES ($1, $2, $3, 'member', 'active')",
      ["mem_multi_orgb_624", orgBId, multiUser.userId]
    );

    const login = async (email: string, password: string, deviceLabel: string, orgSlug?: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          password,
          deviceLabel,
          ...(orgSlug ? { orgSlug } : {})
        })
      });
      expect(res.status).toBe(200);
      return (await res.json()) as AuthTokensResponse;
    };

    const adminATokens = await login("admin-a@alpha.test", "Password123!", "AdminA-Browser");
    const auditorATokens = await login("auditor-a@alpha.test", "Password123!", "AuditorA-Browser");
    await login("multi@shared.test", "Password123!", "Multi-OrgA-Mac", platformAdmin.activeOrg.slug);
    await login("multi@shared.test", "Password123!", "Multi-OrgB-Linux", "org-beta-624");

    // 1. Org A 的普通 org_admin 分页查询 multiUser 会话：仅见 Org A 会话，不泄漏 Org B 设备
    const adminPaginatedRes = await fetch(
      `${baseUrl}/api/admin/users/${multiUser.userId}/sessions?limit=20&offset=0`,
      { headers: { Authorization: `Bearer ${adminATokens.accessToken}` } }
    );
    expect(adminPaginatedRes.status).toBe(200);
    const adminPaginated = (await adminPaginatedRes.json()) as {
      items: AuthSessionSummary[];
      total: number;
    };
    expect(adminPaginated.total).toBe(1);
    expect(adminPaginated.items).toHaveLength(1);
    expect(adminPaginated.items[0]!.activeOrgId).toBe(orgAId);
    expect(adminPaginated.items[0]!.deviceLabel).toBe("Multi-OrgA-Mac");
    expect(adminPaginated.items[0]!.canRevoke).toBe(true);

    // 非分页接口同样强制按组织隔离
    const adminListRes = await fetch(
      `${baseUrl}/api/admin/users/${multiUser.userId}/sessions`,
      { headers: { Authorization: `Bearer ${adminATokens.accessToken}` } }
    );
    expect(adminListRes.status).toBe(200);
    const adminList = (await adminListRes.json()) as AuthSessionSummary[];
    expect(adminList).toHaveLength(1);
    expect(adminList[0]!.deviceLabel).toBe("Multi-OrgA-Mac");

    // 2. Org A 的 auditor 查询 multiUser 会话：同样隔离 Org B，且 canRevoke 为 false
    const auditorRes = await fetch(
      `${baseUrl}/api/admin/users/${multiUser.userId}/sessions?limit=20&offset=0`,
      { headers: { Authorization: `Bearer ${auditorATokens.accessToken}` } }
    );
    expect(auditorRes.status).toBe(200);
    const auditorData = (await auditorRes.json()) as { items: AuthSessionSummary[]; total: number };
    expect(auditorData.total).toBe(1);
    expect(auditorData.items[0]!.canRevoke).toBe(false);

    // 3. Org A 的普通 org_admin 查看 platform_admin 会话：canRevoke 必须为 false（对齐 DELETE 403 策略）
    const padminSessionsRes = await fetch(
      `${baseUrl}/api/admin/users/${platformAdmin.user.id}/sessions?limit=20&offset=0`,
      { headers: { Authorization: `Bearer ${adminATokens.accessToken}` } }
    );
    expect(padminSessionsRes.status).toBe(200);
    const padminSessions = (await padminSessionsRes.json()) as {
      items: AuthSessionSummary[];
      total: number;
    };
    expect(padminSessions.items.length).toBeGreaterThanOrEqual(1);
    expect(padminSessions.items.every((s) => s.canRevoke === false)).toBe(true);

    // 4. platform_admin 可见 multiUser 跨组织会话且 canRevoke === true
    const platformRes = await fetch(
      `${baseUrl}/api/admin/users/${multiUser.userId}/sessions?limit=20&offset=0`,
      { headers: { Authorization: `Bearer ${platformAdmin.accessToken}` } }
    );
    expect(platformRes.status).toBe(200);
    const platformData = (await platformRes.json()) as {
      items: AuthSessionSummary[];
      total: number;
    };
    expect(platformData.total).toBe(2);
    expect(platformData.items.map((s) => s.deviceLabel).sort()).toEqual([
      "Multi-OrgA-Mac",
      "Multi-OrgB-Linux"
    ]);
    expect(platformData.items.every((s) => s.canRevoke === true)).toBe(true);
  }, 30_000);

  it("supports DB-level LIMIT/OFFSET catalog pagination and preserves lastSyncedAt/total on full sync failure (#626)", async () => {
    let mode: "ok" | "partial" | "error" = "ok";
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (mode === "error") {
        throw new Error("network down");
      }
      if (url.includes("models.dev")) {
        if (mode === "partial") {
          throw new Error("models.dev timeout");
        }
        return new Response(
          JSON.stringify({
            zhipu: {
              name: "Zhipu AI",
              models: {
                "glm-5-pro": {
                  id: "glm-5-pro",
                  name: "GLM 5 Pro",
                  reasoning: true,
                  limit: { context: 256000, output: 16384 },
                  modalities: { input: ["text", "image"], output: ["text"] }
                }
              }
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "qwen/qwen3-max-vision",
              name: "Qwen3 Max Vision",
              context_length: 131072,
              architecture: {
                input_modalities: ["text", "image"],
                output_modalities: ["text"]
              },
              pricing: { prompt: "0.000001", completion: "0.000004" }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const { baseUrl, platformAdmin } = await setupEnv({ fetchImpl: mockFetch });
    const headers = { Authorization: `Bearer ${platformAdmin.accessToken}` };

    // 1. 首次全源同步成功
    const okSyncRes = await fetch(`${baseUrl}/api/admin/model-catalog/sync`, {
      method: "POST",
      headers
    });
    expect(okSyncRes.status).toBe(200);
    const okSync = (await okSyncRes.json()) as { syncStatus: ModelCatalogSyncStatus; total: number };
    expect(okSync.syncStatus.status).toBe("ok");
    expect(okSync.syncStatus.lastSyncedAt).toBeTruthy();
    const savedSyncedAt = okSync.syncStatus.lastSyncedAt;
    const savedTotal = okSync.total;
    expect(savedTotal).toBeGreaterThan(2);

    // 2. 验证数据库层 LIMIT/OFFSET 服务端分页：第 1 页与第 2 页无重复，且支持 query 精准搜索靠后厂商
    const page1Res = await fetch(`${baseUrl}/api/model-catalog?limit=5&offset=0`, { headers });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as ModelCatalogResponse;
    expect(page1.items).toHaveLength(5);
    expect(page1.total).toBe(savedTotal);

    const page2Res = await fetch(`${baseUrl}/api/model-catalog?limit=5&offset=5`, { headers });
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as ModelCatalogResponse;
    expect(page2.items).toHaveLength(5);
    expect(page2.total).toBe(savedTotal);
    const p1Ids = new Set(page1.items.map((item) => item.id));
    expect(page2.items.every((item) => !p1Ids.has(item.id))).toBe(true);

    const searchZhipuRes = await fetch(`${baseUrl}/api/model-catalog?query=glm-5-pro&limit=10&offset=0`, {
      headers
    });
    const searchZhipu = (await searchZhipuRes.json()) as ModelCatalogResponse;
    expect(searchZhipu.total).toBe(1);
    expect(searchZhipu.items[0]!.modelKey).toBe("glm-5-pro");

    // 3. 模拟双外源均失败：不覆盖历史 lastSyncedAt 与有效 totalModels，也不清空同步过的 glm-5-pro
    mode = "error";
    const failSyncRes = await fetch(`${baseUrl}/api/admin/model-catalog/sync`, {
      method: "POST",
      headers
    });
    expect(failSyncRes.status).toBe(200);
    const failSync = (await failSyncRes.json()) as {
      syncStatus: ModelCatalogSyncStatus;
      total: number;
    };
    expect(failSync.syncStatus.status).toBe("error");
    expect(failSync.syncStatus.lastSyncedAt).toBe(savedSyncedAt);
    expect(failSync.syncStatus.totalModels).toBe(savedTotal);
    expect(failSync.total).toBe(savedTotal);
    expect(failSync.syncStatus.error).toContain("network down");

    // 确认历史同步条目仍存在
    const afterFailSearch = (await (
      await fetch(`${baseUrl}/api/model-catalog?query=glm-5-pro`, { headers })
    ).json()) as ModelCatalogResponse;
    expect(afterFailSearch.total).toBe(1);

    // 4. 模拟单源失败（partial）
    mode = "partial";
    const partialSyncRes = await fetch(`${baseUrl}/api/admin/model-catalog/sync`, {
      method: "POST",
      headers
    });
    expect(partialSyncRes.status).toBe(200);
    const partialSync = (await partialSyncRes.json()) as {
      syncStatus: ModelCatalogSyncStatus;
      total: number;
    };
    expect(partialSync.syncStatus.status).toBe("partial");
    expect(partialSync.syncStatus.error).toContain("models.dev timeout");
  }, 30_000);
});
