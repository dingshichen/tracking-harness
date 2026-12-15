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
 * 中控管理员调用流水按时间区间过滤 (#564) 与审计日志按动作前缀分类过滤 (#568) 后端集成测试。
 * @author ding.shichen
 */
describe("apps/control-plane admin usage range & audit actionPrefixes filters (#564 #568)", () => {
  it("filters /api/admin/usage/logs by range/tz and /api/admin/audit-logs by actionPrefixes with RBAC", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-admin-filters-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. 初始化管理员并创建普通成员
    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Filter Test Org",
        email: "admin@filter.test",
        displayName: "Admin",
        password: "Password123!"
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
        email: "member@filter.test",
        displayName: "Member",
        password: "MemberPass123!",
        orgRole: "member"
      })
    });
    expect(createMemberRes.status).toBe(201);

    const memberLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "member@filter.test",
        password: "MemberPass123!"
      })
    });
    const memberAuth = (await memberLoginRes.json()) as AuthTokensResponse;

    // 2. 写入一条今日调用记录与一条 15 天前的历史调用记录，校验 /api/admin/usage/logs?range=today
    const recentLog = await cp.quotaUsageService.recordUsage({
      requestId: "req-today-564",
      orgId: adminAuth.activeOrg.id,
      userId: adminAuth.user.id,
      workspaceId: "ws-1",
      providerId: "prov-1",
      modelId: "mod-1",
      providerType: "openai",
      modelKey: "gpt-4o",
      billingSource: "org",
      callSource: "interactive",
      inputTokens: 120,
      outputTokens: 80,
      latencyMs: 150,
      httpStatus: 200,
      status: "ok"
    });
    const oldLog = await cp.quotaUsageService.recordUsage({
      requestId: "req-old-564",
      orgId: adminAuth.activeOrg.id,
      userId: adminAuth.user.id,
      workspaceId: "ws-1",
      providerId: "prov-1",
      modelId: "mod-1",
      providerType: "openai",
      modelKey: "gpt-4o",
      billingSource: "org",
      callSource: "interactive",
      inputTokens: 200,
      outputTokens: 100,
      latencyMs: 180,
      httpStatus: 200,
      status: "ok"
    });
    const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    await cp.db.query("UPDATE cc_llm_usage_logs SET created_at = $1::timestamptz WHERE id = $2", [
      fifteenDaysAgo,
      oldLog.id
    ]);

    const todayLogsRes = await fetch(
      `${baseUrl}/api/admin/usage/logs?range=today&tz=Asia/Shanghai&limit=20&offset=0`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(todayLogsRes.status).toBe(200);
    const todayLogs = (await todayLogsRes.json()) as { items: Array<{ id: string }>; total: number };
    expect(todayLogs.total).toBe(1);
    expect(todayLogs.items.map((i) => i.id)).toEqual([recentLog.id]);

    const monthLogsRes = await fetch(
      `${baseUrl}/api/admin/usage/logs?range=30d&tz=Asia/Shanghai&limit=20&offset=0`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(monthLogsRes.status).toBe(200);
    const monthLogs = (await monthLogsRes.json()) as { items: Array<{ id: string }>; total: number };
    expect(monthLogs.total).toBe(2);

    // 3. 校验 /api/admin/audit-logs?actionPrefixes=user. 只返回成员类审计动作，并拦截普通成员访问
    const userAuditRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?actionPrefixes=user.&limit=20&offset=0`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(userAuditRes.status).toBe(200);
    const userAudits = (await userAuditRes.json()) as {
      items: Array<{ action: string }>;
      total: number;
    };
    expect(userAudits.total).toBeGreaterThanOrEqual(1);
    expect(userAudits.items.every((a) => a.action.startsWith("user."))).toBe(true);

    const authAuditRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?actionPrefixes=auth.&limit=20&offset=0`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    const authAudits = (await authAuditRes.json()) as {
      items: Array<{ action: string }>;
      total: number;
    };
    expect(authAudits.total).toBeGreaterThanOrEqual(1);
    expect(authAudits.items.every((a) => a.action.startsWith("auth."))).toBe(true);

    // RBAC: member 角色访问管理接口返回 403
    const forbiddenUsage = await fetch(`${baseUrl}/api/admin/usage/logs?range=today`, {
      headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
    });
    expect(forbiddenUsage.status).toBe(403);

    const forbiddenAudit = await fetch(`${baseUrl}/api/admin/audit-logs?actionPrefixes=user.`, {
      headers: { Authorization: `Bearer ${memberAuth.accessToken}` }
    });
    expect(forbiddenAudit.status).toBe(403);
  }, 30_000);
});
