import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AuthTokensResponse } from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

/**
 * Issue #661：审计日志后端中文动作关键词检索、操作者邮箱/目标 ID 检索、actions 集合、from/to 时间范围筛选与 RBAC 集成测试。
 * @author ding.shichen
 */
describe("apps/control-plane audit logs Chinese query & time range filters (#661)", () => {
  it("supports Chinese action query, actor email, targetId, explicit actions, from/to range, and enforces RBAC", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-audit-661-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. 初始化管理员并创建审计员与普通成员
    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Audit Search Org",
        email: "boss@audit661.test",
        displayName: "Boss Admin",
        password: "Password123!"
      })
    });
    expect(bootRes.status).toBe(201);
    const adminAuth = (await bootRes.json()) as AuthTokensResponse;

    const createAuditorRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "auditor@audit661.test",
        displayName: "Sec Auditor",
        password: "Password123!",
        orgRole: "auditor"
      })
    });
    expect(createAuditorRes.status).toBe(201);

    const createMemberRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        email: "member@audit661.test",
        displayName: "Regular Member",
        password: "Password123!",
        orgRole: "member"
      })
    });
    expect(createMemberRes.status).toBe(201);

    const auditorLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "auditor@audit661.test",
        password: "Password123!"
      })
    });
    const auditorAuth = (await auditorLoginRes.json()) as AuthTokensResponse;

    const memberLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "member@audit661.test",
        password: "Password123!"
      })
    });
    const memberAuth = (await memberLoginRes.json()) as AuthTokensResponse;

    // 2. 追加测试审计日志：安全策略变更（今日）与历史 Bot 停用（10 天前）
    const policyAudit = await cp.auditService.record({
      orgId: adminAuth.activeOrg.id,
      actorUserId: adminAuth.user.id,
      actorEmail: "boss@audit661.test",
      action: "org.update",
      targetType: "organization",
      targetId: "org_target_unique_661",
      result: "success",
      detail: { changedFields: ["deniedTools"] }
    });

    const oldDisableAudit = await cp.auditService.record({
      orgId: adminAuth.activeOrg.id,
      actorUserId: auditorAuth.user.id,
      actorEmail: "ops-helper@audit661.test",
      action: "bot.disable",
      targetType: "bot",
      targetId: "bot_target_old_661",
      result: "success",
      detail: {}
    });
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    await cp.db.query("UPDATE cc_audit_logs SET created_at = $1::timestamptz WHERE id = $2", [
      tenDaysAgo,
      oldDisableAudit.id
    ]);

    // 3. 搜索中文动作关键词「安全策略」应命中 org.update（auditor 只读账号同样可用）
    const zhPolicyRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?query=${encodeURIComponent("安全策略")}`,
      { headers: { Authorization: `Bearer ${auditorAuth.accessToken}` } }
    );
    expect(zhPolicyRes.status).toBe(200);
    const zhPolicyData = (await zhPolicyRes.json()) as {
      items: Array<{ id: string; action: string }>;
      total: number;
    };
    expect(zhPolicyData.total).toBeGreaterThanOrEqual(1);
    expect(zhPolicyData.items.some((item) => item.id === policyAudit.id)).toBe(true);

    // 4. 搜索中文关键词「登录」应命中 auth.login
    const zhLoginRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?query=${encodeURIComponent("登录")}`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(zhLoginRes.status).toBe(200);
    const zhLoginData = (await zhLoginRes.json()) as {
      items: Array<{ action: string }>;
      total: number;
    };
    expect(zhLoginData.total).toBeGreaterThanOrEqual(2);
    expect(zhLoginData.items.some((item) => item.action === "auth.login")).toBe(true);

    // 5. 搜索操作者邮箱应精准命中
    const emailRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?query=${encodeURIComponent("ops-helper@audit661.test")}`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(emailRes.status).toBe(200);
    const emailData = (await emailRes.json()) as {
      items: Array<{ id: string }>;
      total: number;
    };
    expect(emailData.total).toBe(1);
    expect(emailData.items[0]?.id).toBe(oldDisableAudit.id);

    // 6. 搜索目标 ID 应精准命中
    const targetRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?query=${encodeURIComponent("org_target_unique_661")}`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(targetRes.status).toBe(200);
    const targetData = (await targetRes.json()) as {
      items: Array<{ id: string }>;
      total: number;
    };
    expect(targetData.total).toBe(1);
    expect(targetData.items[0]?.id).toBe(policyAudit.id);

    // 7. 传入 from/to 筛选近 7 天应包含今日安全策略记录并排除 10 天前记录
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const nowIso = new Date().toISOString();
    const rangeRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?from=${encodeURIComponent(sevenDaysAgo)}&to=${encodeURIComponent(nowIso)}`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(rangeRes.status).toBe(200);
    const rangeData = (await rangeRes.json()) as {
      items: Array<{ id: string }>;
      total: number;
    };
    expect(rangeData.items.some((item) => item.id === policyAudit.id)).toBe(true);
    expect(rangeData.items.some((item) => item.id === oldDisableAudit.id)).toBe(false);

    // 8. 非法时间参数返回 400
    const badRangeRes = await fetch(`${baseUrl}/api/admin/audit-logs?from=not-a-valid-date`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(badRangeRes.status).toBe(400);

    // 9. 普通 member 访问仍被 403 拦截
    const memberRes = await fetch(`${baseUrl}/api/admin/audit-logs?query=${encodeURIComponent("登录")}`, {
      headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
    });
    expect(memberRes.status).toBe(403);
  }, 30_000);
});
