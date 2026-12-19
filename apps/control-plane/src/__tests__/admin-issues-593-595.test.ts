import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  AdminOverviewStats,
  AuthTokensResponse,
  CloudSessionSpaceRuntimeDetail,
  CloudSessionSpaceSummary,
  SessionDetail,
  UsageDashboardStats,
  UsageLogRecord
} from "@tracking-harness/protocol";
import { createControlPlaneServer, LocalProcessSandboxLifecycleManager } from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

/**
 * 中控管理台 #593（只读巡检零副作用与显式唤醒）、#594（会话空间排序、总览口径与服务端分页）、
 * #595（模型按 model_key 去重聚合、完整请求计数口径与总览模型调用时间口径）集成回归测试。
 * @author ding.shichen
 */
describe("apps/control-plane admin issues #593, #594, #595", () => {
  it("prevents GET runtime inspection from cold-starting stopped spaces and restricts wake to org_admin (#593)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-593-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const ensureSandboxSpy = vi.spyOn(manager, "ensureSandbox");
    const cp = await createControlPlaneServer({ sandboxManager: manager });
    const baseUrl = await cp.listen(0, "127.0.0.1");

    cleanups.push(async () => {
      ensureSandboxSpy.mockRestore();
      await cp.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const boot = (await (
      await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgName: "Issue 593 Org",
          email: "admin@593.test",
          displayName: "Admin",
          password: "AdminPassword123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const auditorCreateRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        email: "auditor@593.test",
        displayName: "Auditor",
        password: "AuditorPassword123!",
        orgRole: "auditor"
      })
    });
    expect(auditorCreateRes.status).toBe(201);

    const auditorTokens = (await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "auditor@593.test",
          password: "AuditorPassword123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const created = await cp.cloudSessionSpaceService.createCloudSession(
      boot.activeOrg.id,
      { userId: boot.user.id, email: boot.user.email },
      { title: "已停止巡检目标" }
    );
    await cp.cloudSessionSpaceService.stopSessionSpace(created.id, {
      userId: boot.user.id,
      email: boot.user.email,
      orgId: boot.activeOrg.id
    });

    // 重置调用计数，确保以下只读 GET 巡检绝对不触发 ensureSandbox
    ensureSandboxSpy.mockClear();

    for (const token of [auditorTokens.accessToken, boot.accessToken]) {
      const inspectRes = await fetch(
        `${baseUrl}/api/admin/runtime/session-spaces/${created.id}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(inspectRes.status).toBe(200);
      const detail = (await inspectRes.json()) as CloudSessionSpaceRuntimeDetail;
      expect(detail.space.spaceStatus).toBe("stopped");
      expect(detail.health?.ok).toBe(false);
      expect(detail.health?.status).toBe("stopped");
      expect(detail.storageStats).toBeUndefined();

      const replayRes = await fetch(
        `${baseUrl}/api/admin/runtime/session-spaces/${created.id}/detail`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(replayRes.status).toBe(200);
      const replay = (await replayRes.json()) as SessionDetail;
      expect(replay.spaceStatus).toBe("stopped");
    }

    expect(ensureSandboxSpy).not.toHaveBeenCalled();

    // 确认数据库中空间仍保持 stopped
    const afterInspectRow = await cp.cloudSessionSpaceService.getSessionRowOrThrow(created.id);
    expect(afterInspectRow.space_status).toBe("stopped");

    // 审计员调用显式唤醒接口必须返回 403
    const auditorWakeRes = await fetch(
      `${baseUrl}/api/admin/session-spaces/${created.id}/wake`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${auditorTokens.accessToken}` }
      }
    );
    expect(auditorWakeRes.status).toBe(403);
    expect(ensureSandboxSpy).not.toHaveBeenCalled();

    // 组织管理员调用显式唤醒接口成功拉起并记录 session_space.wake 审计事件
    const adminWakeRes = await fetch(
      `${baseUrl}/api/admin/session-spaces/${created.id}/wake`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      }
    );
    expect(adminWakeRes.status).toBe(200);
    const wakeBody = (await adminWakeRes.json()) as { sessionId: string; status: string };
    expect(wakeBody.sessionId).toBe(created.id);
    expect(wakeBody.status).toBe("running");
    expect(ensureSandboxSpy).toHaveBeenCalledTimes(1);

    const auditLogs = await cp.auditService.list({
      orgId: boot.activeOrg.id,
      action: "session_space.wake",
      limit: 10
    });
    expect(auditLogs.total).toBe(1);
    expect(auditLogs.items[0]?.targetId).toBe(created.id);
  }, 30_000);

  it("aligns overview retained count with spaces list, sorts by last_active_at DESC, and paginates/filters server-side (#594)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-594-"));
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
          orgName: "Issue 594 Org",
          email: "admin@594.test",
          displayName: "Admin",
          password: "AdminPassword123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const sOld = await cp.cloudSessionSpaceService.createCloudSession(
      boot.activeOrg.id,
      { userId: boot.user.id, email: boot.user.email },
      { title: "旧活跃空间" }
    );
    const sMid = await cp.cloudSessionSpaceService.createCloudSession(
      boot.activeOrg.id,
      { userId: boot.user.id, email: boot.user.email },
      { title: "中活跃空间" }
    );
    const sNew = await cp.cloudSessionSpaceService.createCloudSession(
      boot.activeOrg.id,
      { userId: boot.user.id, email: boot.user.email },
      { title: "最新活跃空间" }
    );

    // 模拟批量升级改写 updated_at（将旧空间 updated_at 设成最新，验证不会打乱 last_active_at 顺序）
    await cp.db.query(
      "UPDATE cc_cloud_sessions SET last_active_at = '2026-12-08T10:00:00Z', updated_at = '2026-12-18T10:00:00Z', space_status = 'stopped' WHERE id = $1",
      [sOld.id]
    );
    await cp.db.query(
      "UPDATE cc_cloud_sessions SET last_active_at = '2026-12-12T10:00:00Z', updated_at = '2026-12-16T10:00:00Z', space_status = 'running' WHERE id = $1",
      [sMid.id]
    );
    await cp.db.query(
      "UPDATE cc_cloud_sessions SET last_active_at = '2026-12-15T10:00:00Z', updated_at = '2026-12-15T10:00:00Z', space_status = 'stopped' WHERE id = $1",
      [sNew.id]
    );

    // 插入一条无独立沙箱空间的记录（space_id IS NULL，模拟群聊/历史会话）
    await cp.db.query(
      `INSERT INTO cc_cloud_sessions (id, org_id, owner_user_id, title, kind, session_status, space_id, space_status)
       VALUES ('sess_group_nospace_594', $1, $2, '群聊无空间记录', 'group', 'idle', NULL, 'stopped')`,
      [boot.activeOrg.id, boot.user.id]
    );

    // 1. 总览保留会话空间数与列表总数严格一致（均为 3，不计入 space_id IS NULL）
    const overviewRes = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${boot.accessToken}` }
    });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as AdminOverviewStats;
    expect(overview.retainedSessionSpaces).toBe(3);

    // 2. 分页接口按 last_active_at DESC 排序
    const page1Res = await fetch(
      `${baseUrl}/api/admin/session-spaces?paginated=1&limit=2&offset=0`,
      { headers: { Authorization: `Bearer ${boot.accessToken}` } }
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as { items: CloudSessionSpaceSummary[]; total: number };
    expect(page1.total).toBe(3);
    expect(page1.items.map((x) => x.sessionId)).toEqual([sNew.id, sMid.id]);

    const page2Res = await fetch(
      `${baseUrl}/api/admin/session-spaces?paginated=1&limit=2&offset=2`,
      { headers: { Authorization: `Bearer ${boot.accessToken}` } }
    );
    const page2 = (await page2Res.json()) as { items: CloudSessionSpaceSummary[]; total: number };
    expect(page2.total).toBe(3);
    expect(page2.items.map((x) => x.sessionId)).toEqual([sOld.id]);

    // 3. 关键词与状态筛选在服务端生效
    const searchRes = await fetch(
      `${baseUrl}/api/admin/session-spaces?paginated=1&query=${encodeURIComponent("中活跃")}`,
      { headers: { Authorization: `Bearer ${boot.accessToken}` } }
    );
    const searchBody = (await searchRes.json()) as { items: CloudSessionSpaceSummary[]; total: number };
    expect(searchBody.total).toBe(1);
    expect(searchBody.items[0]?.sessionId).toBe(sMid.id);

    const statusRes = await fetch(
      `${baseUrl}/api/admin/session-spaces?paginated=1&spaceStatus=running`,
      { headers: { Authorization: `Bearer ${boot.accessToken}` } }
    );
    const statusBody = (await statusRes.json()) as { items: CloudSessionSpaceSummary[]; total: number };
    expect(statusBody.total).toBe(1);
    expect(statusBody.items[0]?.sessionId).toBe(sMid.id);

    // 4. 无分页参数时保持向后兼容返回数组
    const rawRes = await fetch(`${baseUrl}/api/admin/session-spaces`, {
      headers: { Authorization: `Bearer ${boot.accessToken}` }
    });
    const rawBody = (await rawRes.json()) as CloudSessionSpaceSummary[];
    expect(Array.isArray(rawBody)).toBe(true);
    expect(rawBody.map((x) => x.sessionId)).toEqual([sNew.id, sMid.id, sOld.id]);
  }, 30_000);

  it("merges duplicate model_key rows, exposes totalRequests vs billable requests, and falls back modelHealthPeriod to month (#595)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-595-"));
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
          orgName: "Issue 595 Org",
          email: "admin@595.test",
          displayName: "Admin",
          password: "AdminPassword123!"
        })
      })
    ).json()) as AuthTokensResponse;

    const provider = await cp.providerModelService.createProvider(
      {
        orgId: boot.activeOrg.id,
        scope: "org",
        actorUserId: boot.user.id,
        actorEmail: boot.user.email
      },
      {
        name: "主网关供应商",
        type: "openai",
        baseUrl: "https://example.invalid/v1",
        apiKey: "sk-test-595",
        enabled: true
      }
    );
    const activeModel = await cp.providerModelService.upsertModel(
      {
        orgId: boot.activeOrg.id,
        scope: "org",
        actorUserId: boot.user.id,
        actorEmail: boot.user.email
      },
      {
        providerId: provider.id,
        modelKey: "grok-4.7",
        label: "Grok 4.7",
        enabled: true,
        reasoningEffort: "medium",
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
        temperature: 0.2,
        fallbackModelIds: [],
        inputPricePerMtok: 1,
        outputPricePerMtok: 2,
        currency: "USD"
      }
    );

    const now = new Date();
    // 构造本月内但非今日的调用时间；若今日为本月 1 号，则仍落在本月内
    const earlierInMonth =
      now.getUTCDate() > 1
        ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 12, 0, 0, 0))
        : new Date(now.getTime() - 10 * 60 * 1000);
    const isActuallyBeforeToday =
      earlierInMonth.getTime() <
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0);

    const insertLog = async (row: {
      id: string;
      reqId: string;
      modelId: string;
      modelKey: string;
      providerId: string;
      totalTokens: number;
      costUsd: number;
      status: "ok" | "error" | "quota_rejected";
      createdAt: string;
    }) => {
      await cp.db.query(
        `INSERT INTO cc_llm_usage_logs (
           id, request_id, org_id, user_id, workspace_id, provider_id, model_id,
           provider_type, model_key, billing_source, call_source,
           input_tokens, output_tokens, cached_input_tokens, reasoning_tokens,
           total_tokens, cost_usd, latency_ms, http_status, status, created_at
         ) VALUES ($1,$2,$3,$4,'ws_595',$5,$6,'openai',$7,'org','interactive',$8,0,0,0,$8,$9,120,$10,$11,$12::timestamptz)`,
        [
          row.id,
          row.reqId,
          boot.activeOrg.id,
          boot.user.id,
          row.providerId,
          row.modelId,
          row.modelKey,
          row.totalTokens,
          row.costUsd,
          row.status === "ok" ? 200 : row.status === "quota_rejected" ? 429 : 500,
          row.status,
          row.createdAt
        ]
      );
    };

    const ts = earlierInMonth.toISOString();
    // 同一 model_key (grok-4.7) 存在现存 model_id 与已删除的历史 model_id
    await insertLog({
      id: "log_595_1",
      reqId: "req_595_1",
      providerId: provider.id,
      modelId: activeModel.id,
      modelKey: "grok-4.7",
      totalTokens: 1000,
      costUsd: 0.5,
      status: "ok",
      createdAt: ts
    });
    await insertLog({
      id: "log_595_2",
      reqId: "req_595_2",
      providerId: "prov_deleted_legacy",
      modelId: "mdl_deleted_legacy",
      modelKey: "grok-4.7",
      totalTokens: 2000,
      costUsd: 1.5,
      status: "ok",
      createdAt: ts
    });
    // 纯历史已删模型（isActive = false）
    await insertLog({
      id: "log_595_3",
      reqId: "req_595_3",
      providerId: "prov_old",
      modelId: "mdl_old",
      modelKey: "legacy-model",
      totalTokens: 500,
      costUsd: 0.1,
      status: "ok",
      createdAt: ts
    });
    // 0-token 失败请求 & 配额超限请求
    await insertLog({
      id: "log_595_4",
      reqId: "req_595_4",
      providerId: provider.id,
      modelId: activeModel.id,
      modelKey: "grok-4.7",
      totalTokens: 0,
      costUsd: 0,
      status: "error",
      createdAt: ts
    });
    await insertLog({
      id: "log_595_5",
      reqId: "req_595_5",
      providerId: provider.id,
      modelId: activeModel.id,
      modelKey: "grok-4.7",
      totalTokens: 0,
      costUsd: 0,
      status: "quota_rejected",
      createdAt: ts
    });

    const [dashRes, logsRes, meUsageRes, overviewRes] = await Promise.all([
      fetch(`${baseUrl}/api/admin/usage/dashboard?range=30d&tz=UTC`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      }),
      fetch(`${baseUrl}/api/admin/usage/logs?range=30d&tz=UTC&limit=50`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      }),
      fetch(`${baseUrl}/api/me/usage?range=30d&tz=UTC`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      }),
      fetch(`${baseUrl}/api/admin/overview?tz=UTC`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ]);

    const dash = (await dashRes.json()) as UsageDashboardStats;
    const logs = (await logsRes.json()) as { items: UsageLogRecord[]; total: number };
    const meUsage = (await meUsageRes.json()) as { dashboard: UsageDashboardStats };
    const overview = (await overviewRes.json()) as AdminOverviewStats;

    // 1. 计费请求数 vs 全量流水条数口径清晰可核对
    expect(dash.totals.requests).toBe(3);
    expect(dash.totals.totalRequests).toBe(5);
    expect(logs.total).toBe(5);
    expect(dash.totals.errorRequests).toBe(1);
    expect(dash.totals.quotaRejectedRequests).toBe(1);

    // 2. 同名 model_key 已合并去重，不出现两条 grok-4.7
    expect(dash.byModel).toHaveLength(2);
    expect(meUsage.dashboard.byModel).toHaveLength(2);
    const grok = dash.byModel.find((m) => m.key === "grok-4.7");
    expect(grok?.requests).toBe(2);
    expect(grok?.totalTokens).toBe(3000);
    expect(grok?.costUsd).toBeCloseTo(2.0, 4);
    expect(grok?.displayLabel).toBe("Grok 4.7");
    expect(grok?.isActive).toBe(true);
    expect(grok?.providerName).toBe("主网关供应商");

    const legacy = dash.byModel.find((m) => m.key === "legacy-model");
    expect(legacy?.isActive).toBe(false);

    // 3. 当今日无调用但本月有调用时，总览模型调用自动回退展示本月并标注 modelHealthPeriod: "month"
    expect(overview.modelHealthPeriod).toBe(isActuallyBeforeToday ? "month" : "today");
    expect(overview.modelHealth.length).toBeGreaterThan(0);
    const grokHealth = overview.modelHealth.find((m) => m.label === "Grok 4.7");
    expect(grokHealth?.requests).toBe(4);
    expect(grokHealth?.errorCount).toBe(2);
  }, 30_000);
});
