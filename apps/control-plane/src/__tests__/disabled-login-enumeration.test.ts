import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AuthTokensResponse, OrgMemberSummary } from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

/**
 * 停用账号登录在密码校验通过前不得暴露 USER_DISABLED 状态的防枚举回归测试 (#507)。
 * @author ding.shichen
 */

registerControlPlaneCleanup();

describe("Disabled account login anti-enumeration (#507)", () => {
  async function setupServerAndAccounts() {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-507-login-enum-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({
      sandboxManager: manager,
      autoSyncModelCatalog: false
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
        orgName: "AuthEnum507 Org",
        email: "admin@enum507.test",
        displayName: "Admin",
        password: "AdminPassword123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const createActiveRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "active@enum507.test",
        displayName: "Active User",
        password: "ActivePassword123!",
        orgRole: "member"
      })
    });
    expect(createActiveRes.status).toBe(201);

    const createDisabledRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "disabled@enum507.test",
        displayName: "Disabled User",
        password: "DisabledPassword123!",
        orgRole: "member"
      })
    });
    expect(createDisabledRes.status).toBe(201);
    const disabledMember = (await createDisabledRes.json()) as OrgMemberSummary;

    const disableRes = await fetch(`${baseUrl}/api/admin/users/${disabledMember.userId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(disableRes.status).toBe(200);

    const login = async (email: string, password: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password })
      });
      const body = (await res.json()) as { error?: string; code?: string };
      return { status: res.status, body };
    };

    return { login };
  }

  it("returns identical 401 INVALID_CREDENTIALS for nonexistent email, active user with wrong password, and disabled user with wrong password", async () => {
    const { login } = await setupServerAndAccounts();

    const nonexistent = await login("missing@enum507.test", "WrongPassword999!");
    const activeWrongPwd = await login("active@enum507.test", "WrongPassword999!");
    const disabledWrongPwd = await login("disabled@enum507.test", "WrongPassword999!");

    expect(nonexistent).toEqual({
      status: 401,
      body: { code: "INVALID_CREDENTIALS", error: "Invalid email or password." }
    });
    expect(activeWrongPwd).toEqual(nonexistent);
    expect(disabledWrongPwd).toEqual(nonexistent);
  }, 30_000);

  it("returns 403 USER_DISABLED only after a disabled user supplies the correct password", async () => {
    const { login } = await setupServerAndAccounts();

    const disabledRightPwd = await login("disabled@enum507.test", "DisabledPassword123!");
    expect(disabledRightPwd).toEqual({
      status: 403,
      body: { code: "USER_DISABLED", error: "Account is disabled." }
    });
  }, 30_000);
});
