import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AuthSessionSummary, AuthTokensResponse } from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  createPgliteDatabase,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../../migrations");

describe("Issues #747 & #751: refresh audit logging & bootstrap session lifecycle", () => {
  it("backfills legacy Bootstrap Console rows via static DDL 0045_auth_session_kind.sql", async () => {
    const db = await createPgliteDatabase();
    cleanups.push(() => db.close());

    const files = (await fs.readdir(MIGRATIONS_DIR))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const before0045 = files.filter((f) => f < "0045_auth_session_kind.sql");
    const migration0045 = await fs.readFile(
      path.join(MIGRATIONS_DIR, "0045_auth_session_kind.sql"),
      "utf8"
    );

    for (const file of before0045) {
      await db.exec!(await fs.readFile(path.join(MIGRATIONS_DIR, file), "utf8"));
    }

    await db.query(
      `INSERT INTO cc_organizations (id, slug, name) VALUES ('org_leg', 'leg', 'Legacy Org')`
    );
    await db.query(
      `INSERT INTO cc_users (id, email, display_name, password_hash) VALUES ('usr_leg', 'a@b.c', 'Admin', 'h')`
    );
    await db.query(
      `INSERT INTO cc_auth_sessions (id, family_id, user_id, active_org_id, refresh_token_hash, device_label, expires_at)
       VALUES ('auths_boot_leg', 'auths_boot_leg', 'usr_leg', 'org_leg', 'hash_boot', 'Bootstrap Console', NOW() + INTERVAL '1 hour')`
    );

    await db.exec!(migration0045);

    const res = await db.query<{ device_label: string; session_kind: string }>(
      "SELECT device_label, session_kind FROM cc_auth_sessions WHERE id = 'auths_boot_leg'"
    );
    expect(res.rows[0]).toEqual({
      device_label: "初始化引导控制台",
      session_kind: "bootstrap"
    });
  }, 30_000);

  it("auto-revokes env bootstrap session and enforces short-lived TTL + multi-device isolation (#751)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-boot-751-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({
      sandboxManager: manager,
      accessTokenTtlSec: 2,
      bootstrapSessionTtlSec: 3
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. 首次交互初始化创建短时引导会话（简体中文来源 + sessionKind="bootstrap"）
    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Boot Org",
        email: "admin@boot.test",
        displayName: "管理员",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const boot = (await bootRes.json()) as AuthTokensResponse;

    const list1 = (await (
      await fetch(`${baseUrl}/api/auth/sessions?limit=20`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as { items: AuthSessionSummary[]; total: number };
    expect(list1.items).toHaveLength(1);
    expect(list1.items[0]?.deviceLabel).toBe("初始化引导控制台");
    expect(list1.items[0]?.sessionKind).toBe("bootstrap");
    const initialBootExpiresMs = Date.parse(list1.items[0]!.expiresAt);

    // 2. 初始化后立即刷新页面（调用 /api/auth/refresh）：可平滑轮换但严禁延长原短时有效期至 7 天
    const refreshedBootRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: boot.refreshToken })
    });
    expect(refreshedBootRes.status).toBe(200);
    const refreshedBoot = (await refreshedBootRes.json()) as AuthTokensResponse;

    const listAfterRefresh = (await (
      await fetch(`${baseUrl}/api/auth/sessions?limit=20`, {
        headers: { Authorization: `Bearer ${refreshedBoot.accessToken}` }
      })
    ).json()) as { items: AuthSessionSummary[] };
    expect(Date.parse(listAfterRefresh.items[0]!.expiresAt)).toBe(initialBootExpiresMs);

    // 3. 多设备登录（Web 工作台 + 桌面端）：独立共存，互不干扰
    const loginWeb = (await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "admin@boot.test",
          password: "Password123!",
          deviceLabel: "Web 工作台"
        })
      })
    ).json()) as AuthTokensResponse;
    const loginDesktop = (await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "admin@boot.test",
          password: "Password123!",
          deviceLabel: "桌面端"
        })
      })
    ).json()) as AuthTokensResponse;

    // 4. 等待短时引导会话（3s）自然到期：引导会话 refresh 被拒绝且写入审计日志，活跃筛选不再返回已过期引导会话，多设备仍正常
    await new Promise((r) => setTimeout(r, 3400));

    const expiredBootRefresh = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: refreshedBoot.refreshToken })
    });
    expect(expiredBootRefresh.status).toBe(401);
    const expiredBody = (await expiredBootRefresh.json()) as { code?: string };
    expect(expiredBody.code).toBe("SESSION_EXPIRED");

    // Web 设备（accessToken 2s 已过期）仍可通过 7 天 refreshToken 自动续期成功 (#747)
    const renewedWebRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: loginWeb.refreshToken })
    });
    expect(renewedWebRes.status).toBe(200);
    const renewedWeb = (await renewedWebRes.json()) as AuthTokensResponse;

    // 活跃筛选（status=active）只返回 Web 和桌面端，不包含已过期的引导会话
    const activeOnly = (await (
      await fetch(`${baseUrl}/api/auth/sessions?status=active`, {
        headers: { Authorization: `Bearer ${renewedWeb.accessToken}` }
      })
    ).json()) as { items: AuthSessionSummary[] };
    expect(activeOnly.items.some((s) => s.sessionKind === "bootstrap")).toBe(false);
    expect(activeOnly.items.map((s) => s.deviceLabel).sort()).toEqual(["Web 工作台", "桌面端"]);

    // 5. 吊销桌面端会话并用被吊销的 refreshToken 尝试续期 -> 返回 401 SESSION_REVOKED，且吊销与续期失败均写入审计日志（绝不泄露明文 token）
    const desktopSessionId = activeOnly.items.find((s) => s.deviceLabel === "桌面端")!.id;
    const revokeRes = await fetch(`${baseUrl}/api/auth/sessions/${desktopSessionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${renewedWeb.accessToken}` }
    });
    expect(revokeRes.status).toBe(200);

    const revokedRefreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: loginDesktop.refreshToken })
    });
    expect(revokedRefreshRes.status).toBe(401);

    const invalidToken = "completely-invalid-secret-token-xyz";
    const invalidRefreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: invalidToken })
    });
    expect(invalidRefreshRes.status).toBe(401);

    const auditLogs = (await (
      await fetch(`${baseUrl}/api/admin/audit-logs?limit=50`, {
        headers: { Authorization: `Bearer ${renewedWeb.accessToken}` }
      })
    ).json()) as {
      items: Array<{
        action: string;
        result: string;
        detailJson?: Record<string, unknown>;
      }>;
    };

    expect(
      auditLogs.items.some(
        (l) => l.action === "auth.refresh" && l.detailJson?.reason === "session_expired"
      )
    ).toBe(true);
    expect(
      auditLogs.items.some(
        (l) => l.action === "auth.refresh" && l.detailJson?.reason === "session_revoked"
      )
    ).toBe(true);
    expect(
      auditLogs.items.some((l) => l.action === "auth.session.revoke" && l.result === "success")
    ).toBe(true);

    // 确认任何审计日志中绝不泄露明文 refreshToken
    const serializedAudit = JSON.stringify(auditLogs);
    expect(serializedAudit).not.toContain(loginDesktop.refreshToken);
    expect(serializedAudit).not.toContain(refreshedBoot.refreshToken);
    expect(serializedAudit).not.toContain(invalidToken);
  }, 30_000);

  it("auto-revokes bootstrap session created by ensureBootstrapFromEnv()", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-envboot-751-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const prevEmail = process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_EMAIL;
    const prevPass = process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_PASSWORD;
    process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_EMAIL = "envadmin@boot.test";
    process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_PASSWORD = "Password123!";
    try {
      const cp = await createControlPlaneServer({ sandboxManager: manager });
      cleanups.push(async () => {
        await cp.close();
        await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      });
      await cp.authService.ensureBootstrapFromEnv();
      const rows = await cp.db.query<{
        device_label: string;
        session_kind: string;
        revoked_at: unknown;
      }>("SELECT device_label, session_kind, revoked_at FROM cc_auth_sessions");
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.device_label).toBe("初始化引导控制台");
      expect(rows.rows[0]?.session_kind).toBe("bootstrap");
      expect(rows.rows[0]?.revoked_at).not.toBeNull();
    } finally {
      if (prevEmail === undefined) delete process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_EMAIL;
      else process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_EMAIL = prevEmail;
      if (prevPass === undefined) delete process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_PASSWORD;
      else process.env.CONTROL_PLANE_BOOTSTRAP_ADMIN_PASSWORD = prevPass;
    }
  }, 30_000);
});
