/**
 * 组织模型配额预聚合计数器回归测试（Issue #844）：
 * 验证 reserveQuota 与配额进度查询通过 cc_llm_quota_usage_counters 主键 O(1) 读取，
 * 在持行锁期间不聚合扫描当期全量 cc_llm_usage_logs，同时严格保持硬配额原子性、
 * 计费错误流水入账、个人 BYOK 豁免、预留释放与外部直接写库自愈同步。
 *
 * @author ding.shichen
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AuthTokensResponse,
  ControlModelSummary,
  ControlProviderSummary
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

async function setupOrgAndModel() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-quota-844-"));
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
        orgName: "Quota Counter Org",
        email: "owner@quota844.test",
        displayName: "Owner",
        password: "Password123!"
      })
    })
  ).json()) as AuthTokensResponse;

  const prov = (await (
    await fetch(`${baseUrl}/api/admin/providers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        name: "Org OpenAI",
        type: "openai",
        baseUrl: "https://openai.quota844.test/v1",
        apiKey: "sk-quota-844"
      })
    })
  ).json()) as ControlProviderSummary;

  const model = (await (
    await fetch(`${baseUrl}/api/admin/models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        providerId: prov.id,
        modelKey: "gpt-4o-mini",
        label: "GPT-4o Mini",
        inputPricePerMtok: 2,
        outputPricePerMtok: 8,
        maxOutputTokens: 4096,
        enabled: true
      })
    })
  ).json()) as ControlModelSummary;

  return { cp, baseUrl, boot, prov, model };
}

describe("Issue #844: 配额预聚合计数器避免持锁扫描当期流水", () => {
  it("大量当期流水下 reserveQuota 通过预聚合计数器主键 O(1) 校验，不聚合扫描历史流水并准确拦截超限", async () => {
    const { cp, boot, prov, model } = await setupOrgAndModel();

    await cp.quotaUsageService.upsertQuota(
      boot.activeOrg.id,
      {
        targetType: "org",
        targetId: boot.activeOrg.id,
        period: "monthly",
        maxTotalTokens: 15_000,
        enabled: true
      },
      { userId: boot.user.id, email: boot.user.email }
    );

    // 批量写入 2,000 条当期组织计费流水（每条 5 tokens，共 10,000 tokens）
    await cp.db.query(
      `INSERT INTO cc_llm_usage_logs
       (id, request_id, org_id, user_id, workspace_id, provider_id, model_id,
        provider_type, model_key, billing_source, call_source,
        input_tokens, output_tokens, total_tokens, cost_usd, latency_ms, http_status, status)
       SELECT
         'ul_bulk_' || g,
         'req_bulk_' || g,
         $1, $2, 'ws_bulk', $3, $4,
         'openai', 'gpt-4o-mini', 'org', 'interactive',
         3, 2, 5, 0.000022, 10, 200, 'ok'
       FROM generate_series(1, 2000) AS g`,
      [boot.activeOrg.id, boot.user.id, prov.id, model.id]
    );

    // 首次预留自动归档外部直接写库的 2,000 条历史行（剩余 5,000 tokens，预留 4,000 tokens 应放行）
    const res1 = await cp.quotaUsageService.reserveQuota({
      requestId: "req_reserve_1",
      orgId: boot.activeOrg.id,
      userId: boot.user.id,
      workspaceId: "ws_bulk",
      providerId: prov.id,
      modelId: model.id,
      providerType: "openai",
      modelKey: "gpt-4o-mini",
      billingSource: "org",
      callSource: "interactive",
      estimatedInputTokens: 1000,
      desiredOutputTokens: 3000,
      inputPricePerMtok: 2,
      outputPricePerMtok: 8
    });
    expect(res1.reserved).toBe(true);
    expect(res1.reservedTokens).toBe(4000);
    expect(res1.effectiveMaxOutputTokens).toBeNull();

    // 拦截后续 reserveQuota 事务内 SQL，确认不再对 cc_llm_usage_logs 执行 SUM 聚合扫描
    const executedSqlInTx: string[] = [];
    const origTransaction = cp.db.transaction.bind(cp.db);
    cp.db.transaction = (async <T>(fn: Parameters<typeof origTransaction<T>>[0]) => {
      return origTransaction(async (tx) => {
        const origQuery = tx.query.bind(tx);
        const wrappedTx = {
          ...tx,
          query: <R extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: unknown[]
          ) => {
            executedSqlInTx.push(sql);
            return origQuery<R>(sql, params);
          }
        };
        return fn(wrappedTx);
      });
    }) as typeof cp.db.transaction;

    try {
      // 当前已用 10,000 + 在途预留 4,000 = 14,000，剩余 1,000：请求需要 1,001 必须 402 拒绝
      await expect(
        cp.quotaUsageService.reserveQuota({
          requestId: "req_reserve_overflow",
          orgId: boot.activeOrg.id,
          userId: boot.user.id,
          workspaceId: "ws_bulk",
          providerId: prov.id,
          modelId: model.id,
          providerType: "openai",
          modelKey: "gpt-4o-mini",
          billingSource: "org",
          callSource: "interactive",
          estimatedInputTokens: 1000,
          desiredOutputTokens: 100,
          minOutputTokens: 1,
          inputPricePerMtok: 2,
          outputPricePerMtok: 8
        })
      ).rejects.toMatchObject({ statusCode: 402, code: "QUOTA_EXCEEDED" });

      // 释放第一笔预留后，剩余回到 5,000，再次预留 2,000 应放行
      await cp.quotaUsageService.releaseQuotaReservation("req_reserve_1");
      const res2 = await cp.quotaUsageService.reserveQuota({
        requestId: "req_reserve_2",
        orgId: boot.activeOrg.id,
        userId: boot.user.id,
        workspaceId: "ws_bulk",
        providerId: prov.id,
        modelId: model.id,
        providerType: "openai",
        modelKey: "gpt-4o-mini",
        billingSource: "org",
        callSource: "interactive",
        estimatedInputTokens: 500,
        desiredOutputTokens: 1500,
        inputPricePerMtok: 2,
        outputPricePerMtok: 8
      });
      expect(res2.reserved).toBe(true);
      expect(res2.reservedTokens).toBe(2000);

      // 断言事务内没有对 cc_llm_usage_logs 执行聚合扫描，且已通过预聚合计数器表点查
      expect(executedSqlInTx.some((s) => /SUM\(total_tokens\)/i.test(s))).toBe(false);
      expect(executedSqlInTx.some((s) => /cc_llm_quota_usage_counters/i.test(s))).toBe(true);
    } finally {
      cp.db.transaction = origTransaction;
    }

    // 检查执行计划：部分索引探测在归档后扫描 0 行，计数器表直接走主键索引点查
    const probePlanRes = await cp.db.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF)
       SELECT 1 FROM cc_llm_usage_logs
       WHERE org_id = $1 AND billing_source = 'org' AND quota_counter_applied = FALSE
       LIMIT 1`,
      [boot.activeOrg.id]
    );
    const probePlanText = probePlanRes.rows.map((r) => r["QUERY PLAN"]).join("\n");
    expect(probePlanText).toContain("idx_cc_usage_logs_unapplied_quota");
    expect(probePlanText).toContain("rows=0");

    const now = new Date();
    const monthStartIso = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)
    ).toISOString();
    const counterPlanRes = await cp.db.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF)
       SELECT used_tokens, used_cost_usd
       FROM cc_llm_quota_usage_counters
       WHERE org_id = $1 AND target_type = 'org' AND target_id = $1
         AND period = 'monthly' AND period_start = $2::timestamptz`,
      [boot.activeOrg.id, monthStartIso]
    );
    const counterPlanText = counterPlanRes.rows.map((r) => r["QUERY PLAN"]).join("\n");
    expect(counterPlanText).toContain("cc_llm_quota_usage_counters");
    expect(counterPlanText).toContain("rows=1");
  }, 25_000);

  it("recordUsage 同事务准确计入正常与带耗量错误流水，排除零耗量错误/配额拒绝/个人 BYOK，并保持幂等", async () => {
    const { cp, boot, prov, model } = await setupOrgAndModel();

    await cp.quotaUsageService.upsertQuota(
      boot.activeOrg.id,
      {
        targetType: "org",
        targetId: boot.activeOrg.id,
        period: "daily",
        maxTotalTokens: 1000,
        enabled: true
      },
      { userId: boot.user.id, email: boot.user.email }
    );
    await cp.quotaUsageService.upsertQuota(
      boot.activeOrg.id,
      {
        targetType: "user",
        targetId: boot.user.id,
        period: "daily",
        maxTotalTokens: 1000,
        enabled: true
      },
      { userId: boot.user.id, email: boot.user.email }
    );

    // 1. 正常组织流水：300 tokens（计入），且同一 requestId 重复写入不会重复累加
    const okInput = {
      requestId: "req_ok_1",
      orgId: boot.activeOrg.id,
      userId: boot.user.id,
      workspaceId: "ws_1",
      providerId: prov.id,
      modelId: model.id,
      providerType: "openai" as const,
      modelKey: "gpt-4o-mini",
      billingSource: "org" as const,
      callSource: "interactive" as const,
      inputTokens: 200,
      outputTokens: 100,
      inputPricePerMtok: 2,
      outputPricePerMtok: 8,
      latencyMs: 50,
      httpStatus: 200,
      status: "ok" as const
    };
    await cp.quotaUsageService.recordUsage(okInput);
    await cp.quotaUsageService.recordUsage(okInput);

    // 2. 流式中断保底计费的错误流水：150 tokens（计入）
    await cp.quotaUsageService.recordUsage({
      requestId: "req_billable_err_1",
      orgId: boot.activeOrg.id,
      userId: boot.user.id,
      workspaceId: "ws_1",
      providerId: prov.id,
      modelId: model.id,
      providerType: "openai",
      modelKey: "gpt-4o-mini",
      billingSource: "org",
      callSource: "interactive",
      inputTokens: 100,
      outputTokens: 50,
      inputPricePerMtok: 2,
      outputPricePerMtok: 8,
      latencyMs: 40,
      httpStatus: 200,
      status: "error",
      errorCode: "STREAM_INTERRUPTED"
    });

    // 3. 零消耗错误、配额拒绝与个人 BYOK（均不计入组织配额）
    await cp.quotaUsageService.recordUsage({
      requestId: "req_zero_err_1",
      orgId: boot.activeOrg.id,
      userId: boot.user.id,
      workspaceId: "ws_1",
      providerId: prov.id,
      modelId: model.id,
      providerType: "openai",
      modelKey: "gpt-4o-mini",
      billingSource: "org",
      callSource: "interactive",
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 10,
      httpStatus: 502,
      status: "error",
      errorCode: "UPSTREAM_FETCH_ERROR"
    });
    await cp.quotaUsageService.recordUsage({
      requestId: "req_quota_rej_1",
      orgId: boot.activeOrg.id,
      userId: boot.user.id,
      workspaceId: "ws_1",
      providerId: prov.id,
      modelId: model.id,
      providerType: "openai",
      modelKey: "gpt-4o-mini",
      billingSource: "org",
      callSource: "interactive",
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 0,
      httpStatus: 402,
      status: "quota_rejected",
      errorCode: "QUOTA_EXCEEDED"
    });
    await cp.quotaUsageService.recordUsage({
      requestId: "req_byok_1",
      orgId: boot.activeOrg.id,
      userId: boot.user.id,
      workspaceId: "ws_1",
      providerId: prov.id,
      modelId: model.id,
      providerType: "openai",
      modelKey: "gpt-4o-mini",
      billingSource: "personal_byok",
      callSource: "interactive",
      inputTokens: 5000,
      outputTokens: 5000,
      inputPricePerMtok: 2,
      outputPricePerMtok: 8,
      latencyMs: 20,
      httpStatus: 200,
      status: "ok"
    });

    const statuses = await cp.quotaUsageService.getUserQuotaStatuses(boot.activeOrg.id, boot.user.id);
    expect(statuses).toHaveLength(2);
    for (const st of statuses) {
      expect(st.usedTokens).toBe(450);
    }

    // 所有经 recordUsage 写入的行均已即时标为 quota_counter_applied = TRUE
    const unappliedRes = await cp.db.query<{ cnt: number }>(
      "SELECT COUNT(*)::int AS cnt FROM cc_llm_usage_logs WHERE quota_counter_applied = FALSE"
    );
    expect(unappliedRes.rows[0]?.cnt).toBe(0);

    // 剩余 550 tokens：请求 551 必须 402 拒绝，个人 BYOK 必须豁免放行
    await expect(
      cp.quotaUsageService.reserveQuota({
        requestId: "req_over_551",
        orgId: boot.activeOrg.id,
        userId: boot.user.id,
        workspaceId: "ws_1",
        providerId: prov.id,
        modelId: model.id,
        providerType: "openai",
        modelKey: "gpt-4o-mini",
        billingSource: "org",
        callSource: "interactive",
        estimatedInputTokens: 550,
        desiredOutputTokens: 10,
        minOutputTokens: 1
      })
    ).rejects.toMatchObject({ statusCode: 402, code: "QUOTA_EXCEEDED" });

    const byokRes = await cp.quotaUsageService.reserveQuota({
      requestId: "req_byok_exempt",
      orgId: boot.activeOrg.id,
      userId: boot.user.id,
      workspaceId: "ws_1",
      providerId: prov.id,
      modelId: model.id,
      providerType: "openai",
      modelKey: "gpt-4o-mini",
      billingSource: "personal_byok",
      callSource: "interactive",
      estimatedInputTokens: 50_000,
      desiredOutputTokens: 10_000
    });
    expect(byokRes.reserved).toBe(false);
  }, 20_000);
});
