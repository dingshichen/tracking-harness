import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AuthTokensResponse, QuotaRule, UsageLogRecord } from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

/**
 * 覆盖 GitHub Issues #605 / #607 / #612 的中控后端集成回归测试：
 * - #605: GET /api/me/usage 支持 limit/offset 分页并返回 logsTotal；
 * - #607: GET /api/admin/audit-logs 支持通过包含 browser. 的 actionPrefixes 检索浏览器池审计记录；
 * - #612: POST /api/admin/quotas 校验非空上限、目标归属（org/user/model）并保留 enabled 状态。
 * @author ding.shichen
 */
describe("apps/control-plane issues #605 #607 #612", () => {
  it("supports limit/offset pagination & logsTotal on /api/me/usage, browser.* audit prefix filter, and quota target/limit validation", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-issues-605-612-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 1. 初始化组织 A 与成员
    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgName: "Org Alpha",
        email: "admin@alpha.test",
        displayName: "Alpha Admin",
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
        email: "member@alpha.test",
        displayName: "Alpha Member",
        password: "Password123!",
        orgRole: "member"
      })
    });
    expect(createMemberRes.status).toBe(201);
    const createdMember = (await createMemberRes.json()) as { userId: string };

    // 创建组织供应商与组织模型，供 model 维度配额校验使用
    const provRes = await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        name: "Alpha Mock Provider",
        type: "mock",
        baseUrl: "http://127.0.0.1:9999",
        enabled: true
      })
    });
    expect(provRes.status).toBe(201);
    const provider = (await provRes.json()) as { id: string };

    const modelRes = await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        providerId: provider.id,
        modelKey: "mock-alpha-1",
        label: "Mock Alpha 1",
        enabled: true
      })
    });
    expect(modelRes.status).toBe(200);
    const model = (await modelRes.json()) as { id: string };

    // 2. #605: 写入 5 条个人调用流水并验证 GET /api/me/usage 分页参数与 logsTotal
    for (let i = 0; i < 5; i += 1) {
      await cp.quotaUsageService.recordUsage({
        requestId: `req-me-page-${i}`,
        orgId: adminAuth.activeOrg.id,
        userId: adminAuth.user.id,
        workspaceId: "ws-me-1",
        providerId: provider.id,
        modelId: model.id,
        providerType: "mock",
        modelKey: "mock-alpha-1",
        billingSource: "org",
        callSource: "interactive",
        inputTokens: 100 + i,
        outputTokens: 50,
        latencyMs: 120,
        httpStatus: 200,
        status: "ok"
      });
    }

    const page1Res = await fetch(`${baseUrl}/api/me/usage?range=30d&tz=UTC&limit=2&offset=0`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as { logs: UsageLogRecord[]; logsTotal: number };
    expect(page1.logsTotal).toBe(5);
    expect(page1.logs).toHaveLength(2);

    const page2Res = await fetch(`${baseUrl}/api/me/usage?range=30d&tz=UTC&limit=2&offset=2`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as { logs: UsageLogRecord[]; logsTotal: number };
    expect(page2.logsTotal).toBe(5);
    expect(page2.logs).toHaveLength(2);
    expect(page2.logs.map((l) => l.id)).not.toEqual(page1.logs.map((l) => l.id));

    const page3Res = await fetch(`${baseUrl}/api/me/usage?range=30d&tz=UTC&limit=2&offset=4`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` }
    });
    expect(page3Res.status).toBe(200);
    const page3 = (await page3Res.json()) as { logs: UsageLogRecord[]; logsTotal: number };
    expect(page3.logsTotal).toBe(5);
    expect(page3.logs).toHaveLength(1);

    // 3. #607: 写入 5 类 browser.* 审计日志并通过含 browser. 的 actionPrefixes 检索命中
    const browserActions = [
      { action: "browser.profile.clear", targetType: "browser_profile", targetId: "bot:b1" },
      { action: "browser.takeover.open", targetType: "browser_lease", targetId: "lease-1" },
      { action: "browser.takeover.close", targetType: "browser_lease", targetId: "lease-1" },
      { action: "browser.slot.force_release", targetType: "browser_slot", targetId: "slot-1" },
      { action: "browser.pool.reap", targetType: "browser_pool", targetId: adminAuth.activeOrg.id }
    ];
    for (const entry of browserActions) {
      await cp.auditService.record({
        orgId: adminAuth.activeOrg.id,
        actorUserId: adminAuth.user.id,
        actorEmail: adminAuth.user.email,
        action: entry.action,
        targetType: entry.targetType,
        targetId: entry.targetId,
        result: "success"
      });
    }

    const browserAuditRes = await fetch(
      `${baseUrl}/api/admin/audit-logs?actionPrefixes=${encodeURIComponent("session_space.,vnc.,browser.")}&limit=50&offset=0`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } }
    );
    expect(browserAuditRes.status).toBe(200);
    const browserAudits = (await browserAuditRes.json()) as {
      items: Array<{ action: string }>;
      total: number;
    };
    const returnedActions = new Set(browserAudits.items.map((item) => item.action));
    for (const entry of browserActions) {
      expect(returnedActions.has(entry.action)).toBe(true);
    }

    // 4. #612: 配额规则保存校验（双空上限、目标归属、禁用态保留）
    // 4a. 费用上限与 Token 上限同时为空 -> 400
    const emptyLimitsRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        targetType: "org",
        targetId: adminAuth.activeOrg.id,
        period: "monthly",
        maxCostUsd: null,
        maxTotalTokens: null,
        enabled: true
      })
    });
    expect(emptyLimitsRes.status).toBe(400);

    // 4b. targetType === "org" 但 targetId !== orgId -> 400
    const wrongOrgRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        targetType: "org",
        targetId: "org_foreign_999",
        period: "monthly",
        maxCostUsd: 100,
        enabled: true
      })
    });
    expect(wrongOrgRes.status).toBe(400);

    // 4c. targetType === "user" 且用户不属于当前组织 -> 404
    const unknownUserRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        targetType: "user",
        targetId: "usr_nonexistent_999",
        period: "monthly",
        maxTotalTokens: 10000,
        enabled: true
      })
    });
    expect(unknownUserRes.status).toBe(404);

    // 4d. targetType === "model" 且模型不属于当前组织 -> 404
    const unknownModelRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        targetType: "model",
        targetId: "mdl_nonexistent_999",
        period: "daily",
        maxCostUsd: 20,
        enabled: true
      })
    });
    expect(unknownModelRes.status).toBe(404);

    // 4e. 合法的组织、成员、模型配额规则可正常保存并保留 enabled: false
    const validOrgRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        targetType: "org",
        targetId: adminAuth.activeOrg.id,
        period: "monthly",
        maxCostUsd: 250,
        maxTotalTokens: null,
        enabled: false
      })
    });
    expect(validOrgRes.status).toBe(200);
    const savedOrgQuota = (await validOrgRes.json()) as QuotaRule;
    expect(savedOrgQuota.enabled).toBe(false);
    expect(savedOrgQuota.maxCostUsd).toBe(250);

    const validUserRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        targetType: "user",
        targetId: createdMember.userId,
        period: "daily",
        maxCostUsd: null,
        maxTotalTokens: 50000,
        enabled: true
      })
    });
    expect(validUserRes.status).toBe(200);

    const validModelRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminAuth.accessToken}`
      },
      body: JSON.stringify({
        targetType: "model",
        targetId: model.id,
        period: "monthly",
        maxCostUsd: 80,
        enabled: true
      })
    });
    expect(validModelRes.status).toBe(200);
  }, 30_000);
});
