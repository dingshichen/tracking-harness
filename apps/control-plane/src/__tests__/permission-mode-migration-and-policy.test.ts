import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AuthTokensResponse, JsonRpcResponse, OrganizationSummary } from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  createPgliteDatabase,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../../migrations");

describe("apps/control-plane 5 permission modes migration & policy guardrails (#414)", () => {
  it("migrates legacy ask/code values cleanly via static SQL 0021_claude_permission_modes.sql", async () => {
    const db = await createPgliteDatabase();
    cleanups.push(() => db.close());

    const files = (await fs.readdir(MIGRATIONS_DIR))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const before0021 = files.filter((f) => f < "0021_claude_permission_modes.sql");
    const migration0021 = await fs.readFile(
      path.join(MIGRATIONS_DIR, "0021_claude_permission_modes.sql"),
      "utf8"
    );

    // 1. 先执行 0001~0020 模拟旧版本生产库结构，并插入遗留 ask/code 存量数据
    for (const file of before0021) {
      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      await db.exec!(sql);
    }

    await db.query(
      `INSERT INTO cc_organizations (id, slug, name, default_permission_mode, allowed_permission_modes)
       VALUES ($1, $2, $3, 'ask', ARRAY['ask', 'code', 'plan', 'auto']::TEXT[])`,
      ["org_legacy_1", "legacy-1", "Legacy Org 1"]
    );
    await db.query(
      `INSERT INTO cc_organizations (id, slug, name, default_permission_mode, allowed_permission_modes)
       VALUES ($1, $2, $3, 'code', ARRAY['code', 'plan']::TEXT[])`,
      ["org_legacy_2", "legacy-2", "Legacy Org 2"]
    );
    await db.query(
      `INSERT INTO cc_users (id, email, display_name, password_hash)
       VALUES ('u_legacy_1', 'legacy@test.local', 'Legacy User', 'hash')`
    );
    await db.query(
      `INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, permission_mode, space_id, internal_token_encrypted)
       VALUES
         ('sess_leg_ask', 'org_legacy_1', 'u_legacy_1', 'ask', 'csp_leg_ask', 'enc'),
         ('sess_leg_code', 'org_legacy_2', 'u_legacy_1', 'code', 'csp_leg_code', 'enc')`
    );

    // 2. 应用 0021 静态迁移脚本，核对旧值精确回填且新增约束生效
    await db.exec!(migration0021);

    const org1 = await db.query<{
      default_permission_mode: string;
      allowed_permission_modes: string[];
    }>(
      "SELECT default_permission_mode, allowed_permission_modes FROM cc_organizations WHERE id = 'org_legacy_1'"
    );
    expect(org1.rows[0]?.default_permission_mode).toBe("manual");
    expect(org1.rows[0]?.allowed_permission_modes).toEqual([
      "auto",
      "manual",
      "accept_edits",
      "plan",
      "bypass_permissions"
    ]);

    const org2 = await db.query<{
      default_permission_mode: string;
      allowed_permission_modes: string[];
    }>(
      "SELECT default_permission_mode, allowed_permission_modes FROM cc_organizations WHERE id = 'org_legacy_2'"
    );
    expect(org2.rows[0]?.default_permission_mode).toBe("accept_edits");
    expect(org2.rows[0]?.allowed_permission_modes).toEqual(["accept_edits", "plan"]);

    const sessions = await db.query<{ id: string; permission_mode: string }>(
      "SELECT id, permission_mode FROM cc_cloud_sessions ORDER BY id ASC"
    );
    expect(sessions.rows).toEqual([
      { id: "sess_leg_ask", permission_mode: "manual" },
      { id: "sess_leg_code", permission_mode: "accept_edits" }
    ]);

    // 3. 验证新 CHECK 约束拒绝写入已废弃的 ask/code 字符串
    await expect(
      db.query(
        "UPDATE cc_organizations SET default_permission_mode = 'ask' WHERE id = 'org_legacy_1'"
      )
    ).rejects.toThrow();
    await expect(
      db.query(
        "UPDATE cc_cloud_sessions SET permission_mode = 'code' WHERE id = 'sess_leg_ask'"
      )
    ).rejects.toThrow();
  }, 30_000);

  it("enforces org policy disabling bypass_permissions with Chinese error messages on settings.update and session.create", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-perm-414-"));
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
          orgName: "Perm Org",
          email: "admin@perm.test",
          displayName: "Admin",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    // 默认新组织仅启用 4 种常规执行模式，高危的 bypass_permissions 默认关闭 (#748)
    expect(boot.activeOrg.defaultPermissionMode).toBe("auto");
    expect(boot.activeOrg.allowedPermissionModes).toEqual([
      "auto",
      "manual",
      "accept_edits",
      "plan"
    ]);

    // 未携带高危风险确认直接开启 bypass_permissions 必须被拒绝（400）并记录 denied 审计日志
    const deniedRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["auto", "manual", "accept_edits", "plan", "bypass_permissions"]
      })
    });
    expect(deniedRes.status).toBe(400);
    const deniedBody = (await deniedRes.json()) as { code?: string; error?: string };
    expect(deniedBody.code).toBe("BYPASS_PERMISSIONS_CONFIRMATION_REQUIRED");
    expect(deniedBody.error).toContain("跳过权限");

    // 尝试通过 settings.update 启用 bypass_permissions 被中控拒绝且提示简体中文名称
    const updateRes = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "rpc_1",
          method: "settings.update",
          params: { permissionMode: "bypass_permissions" }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(updateRes.error?.message).toContain("跳过权限");
    expect(updateRes.error?.message).not.toContain("bypass_permissions");

    // 尝试创建 bypass_permissions 云端会话同样被中控拦截
    const createRes = (await (
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "rpc_2",
          method: "session.create",
          params: { title: "Blocked Bypass", permissionMode: "bypass_permissions" }
        })
      })
    ).json()) as JsonRpcResponse;
    expect(createRes.error?.message).toContain("跳过权限");

    // 显式携带 confirmBypassPermissions: true 开启成功，并写入包含操作者、旧值、新值和确认结果的审计日志
    const confirmedOrgRes = await fetch(`${baseUrl}/api/admin/organization`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["auto", "manual", "accept_edits", "plan", "bypass_permissions"],
        confirmBypassPermissions: true
      })
    });
    expect(confirmedOrgRes.status).toBe(200);
    const confirmedOrg = (await confirmedOrgRes.json()) as OrganizationSummary;
    expect(confirmedOrg.allowedPermissionModes).toContain("bypass_permissions");

    const auditPage = (await (
      await fetch(`${baseUrl}/api/admin/audit-logs?action=org.update&limit=20`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as {
      items: Array<{
        action: string;
        result: string;
        actorEmail?: string | null;
        detailJson?: Record<string, unknown>;
      }>;
    };
    const deniedLog = auditPage.items.find((item) => item.result === "denied");
    expect(deniedLog?.actorEmail).toBe("admin@perm.test");
    expect(deniedLog?.detailJson?.confirmationResult).toBe("rejected");
    expect(deniedLog?.detailJson?.bypassPermissionsConfirmed).toBe(false);
    expect(deniedLog?.detailJson?.previousAllowedPermissionModes).toEqual([
      "auto",
      "manual",
      "accept_edits",
      "plan"
    ]);

    const successLog = auditPage.items.find((item) => item.result === "success");
    expect(successLog?.actorEmail).toBe("admin@perm.test");
    expect(successLog?.detailJson?.confirmationResult).toBe("confirmed");
    expect(successLog?.detailJson?.bypassPermissionsConfirmed).toBe(true);
    expect(successLog?.detailJson?.previousAllowedPermissionModes).toEqual([
      "auto",
      "manual",
      "accept_edits",
      "plan"
    ]);
    expect(successLog?.detailJson?.allowedPermissionModes).toEqual([
      "auto",
      "manual",
      "accept_edits",
      "plan",
      "bypass_permissions"
    ]);
  }, 30_000);
});
