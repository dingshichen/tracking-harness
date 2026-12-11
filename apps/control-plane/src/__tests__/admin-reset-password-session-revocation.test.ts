import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AuthTokensResponse,
  OrgMemberSummary,
  WsTicketResponse
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

/**
 * 管理员重置用户密码与停用账号时的会话吊销回归测试 (#506)。
 * @author ding.shichen
 */

registerControlPlaneCleanup();

describe("Admin resetPassword session revocation (#506)", () => {
  async function setupServerAndUsers() {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-506-reset-pwd-"));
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
        orgName: "ResetPwd Org",
        email: "admin@reset506.test",
        displayName: "Org Admin",
        password: "AdminPassword123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const createMemberRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "alice@reset506.test",
        displayName: "Alice",
        password: "OldPassword123!",
        orgRole: "member"
      })
    });
    expect(createMemberRes.status).toBe(201);
    const member = (await createMemberRes.json()) as OrgMemberSummary;

    const login = async (email: string, password: string) =>
      fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password })
      });

    return { baseUrl, cp, adminAuth, member, login };
  }

  it("revokes all existing access tokens, refresh tokens, and WS tickets when an org admin resets a member password", async () => {
    const { baseUrl, cp, adminAuth, member, login } = await setupServerAndUsers();

    // 用户在两个设备上建立独立登录会话
    const loginRes1 = await login("alice@reset506.test", "OldPassword123!");
    expect(loginRes1.status).toBe(200);
    const session1 = (await loginRes1.json()) as AuthTokensResponse;

    const loginRes2 = await login("alice@reset506.test", "OldPassword123!");
    expect(loginRes2.status).toBe(200);
    const session2 = (await loginRes2.json()) as AuthTokensResponse;

    // 签发一张待消费的 WS 票据，验证重置密码后也会联动失效
    const wsRecord = await cp.workspaceService.ensureDefaultWorkspace(
      adminAuth.activeOrg.id,
      { id: member.userId, email: member.email }
    );
    const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session1.accessToken}`
      },
      body: JSON.stringify({ purpose: "ws", workspaceId: wsRecord.id })
    });
    expect(ticketRes.status).toBe(200);
    const ticketBody = (await ticketRes.json()) as WsTicketResponse;
    expect(ticketBody.ticket).toBeTruthy();

    // 管理员仅重置密码，不停用账号
    const resetRes = await fetch(`${baseUrl}/api/admin/users/${member.userId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ resetPassword: "NewPassword456!" })
    });
    expect(resetRes.status).toBe(200);
    const updatedMember = (await resetRes.json()) as OrgMemberSummary;
    expect(updatedMember.userStatus).toBe("active");
    expect(updatedMember.memberStatus).toBe("active");

    // 两个旧会话的 accessToken 必须全部失效
    for (const sess of [session1, session2]) {
      const meRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${sess.accessToken}` }
      });
      expect(meRes.status).toBe(401);
      const errBody = (await meRes.json()) as { error?: string; code?: string };
      expect(errBody.code).toBe("SESSION_REVOKED");

      // 两个旧会话的 refreshToken 也必须全部失效
      const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: sess.refreshToken })
      });
      expect(refreshRes.status).toBe(401);
      const refreshErr = (await refreshRes.json()) as { error?: string; code?: string };
      expect(refreshErr.code).toBe("SESSION_REVOKED");
    }

    // 重置密码前签发的 WS 票据应已失效
    const ticketCountRes = await cp.db.query<{ cnt: string | number }>(
      "SELECT COUNT(*)::int AS cnt FROM cc_ws_tickets WHERE user_id = $1 AND consumed_at IS NULL",
      [member.userId]
    );
    expect(Number(ticketCountRes.rows[0]?.cnt ?? 0)).toBe(0);

    // 审计日志应同时记录 user.update（passwordReset=true）与 auth.session.revoke_all
    const auditRes = await cp.db.query<{ action: string; detail_json: unknown }>(
      `SELECT action, detail_json
       FROM cc_audit_logs
       WHERE target_id = $1
       ORDER BY created_at ASC`,
      [member.userId]
    );
    const actions = auditRes.rows.map((r) => r.action);
    expect(actions).toContain("auth.session.revoke_all");
    expect(actions).toContain("user.update");

    // 旧密码无法再登录，新密码可以重新登录并正常访问受保护接口
    const oldPwdLogin = await login("alice@reset506.test", "OldPassword123!");
    expect(oldPwdLogin.status).toBe(401);

    const newPwdLogin = await login("alice@reset506.test", "NewPassword456!");
    expect(newPwdLogin.status).toBe(200);
    const freshSession = (await newPwdLogin.json()) as AuthTokensResponse;

    const freshMeRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${freshSession.accessToken}` }
    });
    expect(freshMeRes.status).toBe(200);
  }, 30_000);

  it("keeps existing full session revocation behavior when disabling a member account (#506)", async () => {
    const { baseUrl, adminAuth, member, login } = await setupServerAndUsers();

    const loginRes = await login("alice@reset506.test", "OldPassword123!");
    expect(loginRes.status).toBe(200);
    const session = (await loginRes.json()) as AuthTokensResponse;

    const disableRes = await fetch(`${baseUrl}/api/admin/users/${member.userId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({ status: "disabled" })
    });
    expect(disableRes.status).toBe(200);
    const disabledMember = (await disableRes.json()) as OrgMemberSummary;
    expect(disabledMember.userStatus).toBe("disabled");
    expect(disabledMember.memberStatus).toBe("disabled");

    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${session.accessToken}` }
    });
    expect(meRes.status).toBe(401);

    const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: session.refreshToken })
    });
    expect(refreshRes.status).toBe(401);
  }, 30_000);
});
