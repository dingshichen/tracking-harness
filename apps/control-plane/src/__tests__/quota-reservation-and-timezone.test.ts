import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AuthTokensResponse,
  ControlModelSummary,
  ControlProviderSummary,
  ManagedRuntimeContext,
  MyQuotaStatusItem,
  UsageDashboardStats,
  UsageHeatmapResponse,
  UsageLogRecord
} from "@tracking-harness/protocol";
import {
  createControlPlaneServer,
  LocalProcessSandboxLifecycleManager,
  resolveUsageTimeWindow,
  startOfDayInTimeZone
} from "../index.js";
import { cleanups, registerControlPlaneCleanup } from "./helpers/control-plane-helpers.js";

registerControlPlaneCleanup();

describe("Issue #495: 硬配额并发原子预留、出站限幅与单次超限拦截", () => {
  it("prevents concurrent requests from overshooting token hard quota, caps outbound max_tokens, and settles/releases reservations atomically", async () => {
    const upstreamRequests: Array<{ max_tokens?: number; body: Record<string, unknown> }> = [];
    const resolvers: Array<() => void> = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const reqMaxTokens = typeof parsed.max_tokens === "number" ? parsed.max_tokens : undefined;
      upstreamRequests.push({ max_tokens: reqMaxTokens, body: parsed });

      // 前 2 个放行请求挂起在屏障上，确保 5 个并发请求在未落库前完成竞争校验
      if (upstreamRequests.length <= 2) {
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      }

      const actualCompletion = Math.min(25, reqMaxTokens ?? 25);
      return new Response(
        JSON.stringify({
          id: `chatcmpl-${upstreamRequests.length}`,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 5,
            completion_tokens: actualCompletion,
            total_tokens: 5 + actualCompletion
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-quota-conc-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager, fetchImpl: mockFetch });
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
          orgName: "Quota Race Org",
          email: "owner@quota-race.test",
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
          baseUrl: "https://openai.quota.test/v1",
          apiKey: "sk-org-quota-secret"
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

    // 设置组织级硬配额 100 tokens
    const quotaRes = await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        targetType: "org",
        targetId: boot.activeOrg.id,
        period: "daily",
        maxTotalTokens: 100,
        enabled: true
      })
    });
    expect(quotaRes.status).toBe(200);

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    const invoke = (prompt: string, maxTokens?: number) =>
      fetch(`${runtimeCtx.llmGatewayBaseUrl}/openai/${model.id}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          stream: false,
          ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
          messages: [{ role: "user", content: prompt }]
        })
      });

    // 1. 同时发起 5 个并发请求（每个估算输入约 4 tokens + max_tokens 46 = 50 tokens）
    //    前 2 个原子预留 50 + 50 = 100 tokens，后 3 个必须立即 402 拦截，绝不可全部放行
    const concurrentPromises = Array.from({ length: 5 }, (_, idx) => invoke(`hi${idx}`, 46));

    // 等待前 2 个请求均抵达上游屏障，且其余 3 个并发请求已在在途预留期间被 402 拦截，再释放屏障
    for (let i = 0; i < 100; i += 1) {
      const rejRes = await cp.db.query<{ cnt: number }>(
        "SELECT COUNT(*)::int AS cnt FROM cc_llm_usage_logs WHERE status = 'quota_rejected'"
      );
      if (resolvers.length >= 2 && (rejRes.rows[0]?.cnt ?? 0) >= 3) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(resolvers.length).toBe(2);

    // 放行在途的 2 个上游响应
    while (resolvers.length > 0) {
      resolvers.shift()?.();
    }

    const results = await Promise.all(concurrentPromises);
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([200, 200, 402, 402, 402]);
    expect(upstreamRequests).toHaveLength(2);

    // 验证所有在途预留已随记账原子释放，无残留锁死配额
    const leftoverRes = await cp.db.query<{ cnt: number }>(
      "SELECT COUNT(*)::int AS cnt FROM cc_llm_quota_reservations"
    );
    expect(leftoverRes.rows[0]?.cnt).toBe(0);

    // 2. 前 2 次实际各消耗 30 tokens（累计 60，剩余 40）。
    //    单次大输入请求（估算输入 > 40 tokens）必须直接 402 拒绝，绝不因为 60 < 100 就放行！
    const hugePromptRes = await invoke("a".repeat(320), 20);
    expect(hugePromptRes.status).toBe(402);
    expect(((await hugePromptRes.json()) as { code: string }).code).toBe("QUOTA_EXCEEDED");
    expect(upstreamRequests).toHaveLength(2);

    // 3. 剩余 40 tokens 时发起短输入 + max_tokens: 200 的请求，出站 max_tokens 必须被收敛至 <= 36 以防单次突破硬上限
    const cappedRes = await invoke("hi", 200);
    expect(cappedRes.status).toBe(200);
    expect(upstreamRequests).toHaveLength(3);
    expect(upstreamRequests[2]!.max_tokens).toBeDefined();
    expect(upstreamRequests[2]!.max_tokens!).toBeLessThanOrEqual(36);
    expect(upstreamRequests[2]!.max_tokens!).toBeGreaterThanOrEqual(1);
  }, 20_000);

  it("enforces concurrent cost quota reservations, rejects single-request cost overshoot, releases on upstream fetch failure, and preserves personal BYOK exemption", async () => {
    let upstreamCount = 0;
    let releaseFirst: (() => void) | null = null;
    let shouldFailFetch = false;

    const mockFetch: typeof fetch = async () => {
      upstreamCount += 1;
      if (shouldFailFetch) {
        throw new Error("simulated network failure");
      }
      if (upstreamCount === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return new Response(
        JSON.stringify({
          id: `chatcmpl-cost-${upstreamCount}`,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-cost-quota-"));
    const manager = new LocalProcessSandboxLifecycleManager(tmpDir);
    const cp = await createControlPlaneServer({ sandboxManager: manager, fetchImpl: mockFetch });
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
          orgName: "Cost Quota Org",
          email: "owner@cost-quota.test",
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
          name: "Priced OpenAI",
          type: "openai",
          baseUrl: "https://openai.cost.test/v1",
          apiKey: "sk-cost-secret"
        })
      })
    ).json()) as ControlProviderSummary;

    // 定价：输入 $1000/Mtok，输出 $2000/Mtok（每 100 输入 token = $0.10，每 100 输出 token = $0.20）
    const model = (await (
      await fetch(`${baseUrl}/api/admin/models`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${boot.accessToken}`
        },
        body: JSON.stringify({
          providerId: prov.id,
          modelKey: "gpt-expensive",
          label: "GPT Expensive",
          inputPricePerMtok: 1000,
          outputPricePerMtok: 2000,
          maxOutputTokens: 2000,
          enabled: true
        })
      })
    ).json()) as ControlModelSummary;

    // 费用硬上限 $0.10（仅够 1 个未设 max_tokens 的并发请求预留全部 $0.10 预算）
    await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        targetType: "user",
        targetId: boot.user.id,
        period: "daily",
        maxCostUsd: 0.1,
        enabled: true
      })
    });

    const runtimeCtx = (await (
      await fetch(`${baseUrl}/api/me/runtime-context`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as ManagedRuntimeContext;

    const invoke = (prompt: string) =>
      fetch(`${runtimeCtx.llmGatewayBaseUrl}/openai/${model.id}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${runtimeCtx.llmToken}`
        },
        body: JSON.stringify({
          model: "gpt-expensive",
          stream: false,
          messages: [{ role: "user", content: prompt }]
        })
      });

    // 1. 4 个并发请求同时到达，仅第 1 个占满剩余费用预算放行，其余 3 个在在途期间立即 402
    const burst = [invoke("hi"), invoke("hi"), invoke("hi"), invoke("hi")];
    for (let i = 0; i < 100; i += 1) {
      const rejRes = await cp.db.query<{ cnt: number }>(
        "SELECT COUNT(*)::int AS cnt FROM cc_llm_usage_logs WHERE status = 'quota_rejected'"
      );
      if (releaseFirst && (rejRes.rows[0]?.cnt ?? 0) >= 3) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(releaseFirst).not.toBeNull();
    releaseFirst!();

    const burstRes = await Promise.all(burst);
    expect(burstRes.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 402, 402, 402]);
    expect(upstreamCount).toBe(1);

    // 2. 第 1 次实际消费 $0.03（剩余 $0.07）。单次请求输入约 120 tokens（$0.12 > $0.07）必须直接 402 拦截
    const costOvershoot = await invoke("x".repeat(480));
    expect(costOvershoot.status).toBe(402);
    expect(upstreamCount).toBe(1);

    // 3. 上游网络异常 502 时必须释放预留，随后正常请求仍可执行
    shouldFailFetch = true;
    const failedRes = await invoke("hi");
    expect(failedRes.status).toBe(502);
    const resCountAfterFail = await cp.db.query<{ cnt: number }>(
      "SELECT COUNT(*)::int AS cnt FROM cc_llm_quota_reservations"
    );
    expect(resCountAfterFail.rows[0]?.cnt).toBe(0);

    shouldFailFetch = false;
    const recoveredRes = await invoke("hi");
    expect(recoveredRes.status).toBe(200);

    // 4. 个人 BYOK 通道保持豁免组织配额，不创建预留行
    const byokResult = await cp.quotaUsageService.reserveQuota({
      requestId: "req-byok-exempt",
      orgId: boot.activeOrg.id,
      userId: boot.user.id,
      workspaceId: "ws-local",
      providerId: prov.id,
      modelId: model.id,
      providerType: "openai",
      modelKey: model.modelKey,
      billingSource: "personal_byok",
      callSource: "interactive",
      estimatedInputTokens: 999_999,
      desiredOutputTokens: 999_999,
      inputPricePerMtok: 1000,
      outputPricePerMtok: 2000
    });
    expect(byokResult).toEqual({
      reserved: false,
      reservedTokens: 0,
      reservedCostUsd: 0,
      effectiveMaxOutputTokens: null
    });
  }, 20_000);
});

describe("Issue #497: 明细「今日」按用户时区日界与热力图、按日请求列表及配额时区对齐", () => {
  it("computes local-day midnight across UTC boundaries for Asia/Shanghai and America/New_York", () => {
    // 北京时间 2026-12-10 01:30:00（UTC 仍为 2026-12-09 17:30:00）
    const beijingEarlyMorning = new Date("2026-12-09T17:30:00.000Z");
    expect(startOfDayInTimeZone(beijingEarlyMorning, "Asia/Shanghai").toISOString()).toBe(
      "2026-12-09T16:00:00.000Z"
    );
    expect(startOfDayInTimeZone(beijingEarlyMorning, "UTC").toISOString()).toBe(
      "2026-12-09T00:00:00.000Z"
    );

    const shanghaiWindow = resolveUsageTimeWindow({
      range: "today",
      timezone: "Asia/Shanghai",
      now: beijingEarlyMorning
    });
    expect(shanghaiWindow.fromIso).toBe("2026-12-09T16:00:00.000Z");
    expect(shanghaiWindow.toIso).toBe("2026-12-09T17:30:00.000Z");

    // 纽约时间 2026-12-09 21:30:00（UTC 已进入 2026-12-10 02:30:00）
    const nyLateEvening = new Date("2026-12-10T02:30:00.000Z");
    expect(startOfDayInTimeZone(nyLateEvening, "America/New_York").toISOString()).toBe(
      "2026-12-09T05:00:00.000Z"
    );
  });

  it("aligns /api/me/usage?range=today&tz=... with heatmap and by-date logs across UTC day boundaries and exposes UTC periodTimeZone on /api/me/quotas", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "th-cp-usage-tz-"));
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
          orgName: "TZ Usage Org",
          email: "owner@tz-usage.test",
          displayName: "Owner",
          password: "Password123!"
        })
      })
    ).json()) as AuthTokensResponse;

    await fetch(`${baseUrl}/api/admin/quotas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${boot.accessToken}`
      },
      body: JSON.stringify({
        targetType: "user",
        targetId: boot.user.id,
        period: "daily",
        maxTotalTokens: 100_000,
        enabled: true
      })
    });

    // 构造跨 UTC 日界样本：
    // - prevEveningTs = 2026-12-09T14:30:00Z -> 北京时间 2026-12-09 22:30:00（北京「昨天」，但与 17:30Z 处于同一 UTC 日）
    // - todayMorningTs = 2026-12-09T16:30:00Z -> 北京时间 2026-12-10 00:30:00（北京「今天」）
    await cp.db.query(
      `INSERT INTO cc_llm_usage_logs
       (id, request_id, org_id, user_id, workspace_id, provider_id, model_id, provider_type, model_key,
        billing_source, call_source, input_tokens, output_tokens, total_tokens, cost_usd, latency_ms, http_status, status, created_at)
       VALUES
         ('ul-prev-eve', 'req-prev-eve', $1, $2, 'ws-tz', 'p1', 'm1', 'openai', 'gpt-prev-evening',
          'org', 'interactive', 200, 100, 300, 0.03, 120, 200, 'ok', '2026-12-09T14:30:00.000Z'::timestamptz),
         ('ul-today-am', 'req-today-am', $1, $2, 'ws-tz', 'p1', 'm1', 'openai', 'gpt-today-morning',
          'org', 'interactive', 400, 150, 550, 0.055, 110, 200, 'ok', '2026-12-09T16:30:00.000Z'::timestamptz)`,
      [boot.activeOrg.id, boot.user.id]
    );

    const beijingNow = new Date("2026-12-09T17:30:00.000Z"); // 北京 2026-12-10 01:30:00

    // 1. 服务层校验：北京时间凌晨 01:30 查「今日」仅包含 00:30 那条，绝不混入昨晚 22:30
    const shanghaiDash = await cp.quotaUsageService.getUsageDashboard(boot.activeOrg.id, {
      range: "today",
      timezone: "Asia/Shanghai",
      userId: boot.user.id,
      now: beijingNow
    });
    expect(shanghaiDash.totals.requests).toBe(1);
    expect(shanghaiDash.totals.totalTokens).toBe(550);
    expect(shanghaiDash.byModel.map((m) => m.label)).toEqual(["gpt-today-morning"]);
    expect(shanghaiDash.byDay.map((d) => d.key)).toEqual(["2026-12-10"]);

    const shanghaiLogs = await cp.quotaUsageService.listUsageLogs({
      orgId: boot.activeOrg.id,
      userId: boot.user.id,
      range: "today",
      timezone: "Asia/Shanghai",
      now: beijingNow
    });
    expect(shanghaiLogs.items.map((l) => l.modelKey)).toEqual(["gpt-today-morning"]);

    // 对照热力图与按日请求接口：同一天 2026-12-10 的统计与明细完全一致
    const heatmap = (await (
      await fetch(`${baseUrl}/api/me/usage/heatmap?tz=Asia/Shanghai`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as UsageHeatmapResponse;
    const dec10Day = heatmap.days.find((d) => d.date === "2026-12-10");
    const dec09Day = heatmap.days.find((d) => d.date === "2026-12-09");
    expect(dec10Day?.requests).toBe(shanghaiDash.totals.requests);
    expect(dec10Day?.totalTokens).toBe(shanghaiDash.totals.totalTokens);
    expect(dec09Day?.totalTokens).toBe(300);

    const byDateLogs = (await (
      await fetch(`${baseUrl}/api/me/usage/logs?date=2026-12-10&tz=Asia/Shanghai`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as { items: UsageLogRecord[]; total: number };
    expect(byDateLogs.items.map((l) => l.modelKey)).toEqual(["gpt-today-morning"]);

    // 2. HTTP 路由层验证 /api/me/usage 接受 tz 参数并返回对应时区的「今日」起始边界
    const expectedShanghaiStart = startOfDayInTimeZone(new Date(), "Asia/Shanghai").toISOString();
    const expectedUtcStart = startOfDayInTimeZone(new Date(), "UTC").toISOString();
    const apiShanghai = (await (
      await fetch(`${baseUrl}/api/me/usage?range=today&tz=Asia/Shanghai`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as { dashboard: UsageDashboardStats; logs: UsageLogRecord[] };
    const apiUtc = (await (
      await fetch(`${baseUrl}/api/me/usage?range=today&tz=UTC`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as { dashboard: UsageDashboardStats; logs: UsageLogRecord[] };
    expect(apiShanghai.dashboard.from).toBe(expectedShanghaiStart);
    expect(apiUtc.dashboard.from).toBe(expectedUtcStart);

    // 3. /api/me/quotas 显式标明周期时区为 UTC，与本地时区「今日」清晰区分
    const quotas = (await (
      await fetch(`${baseUrl}/api/me/quotas`, {
        headers: { Authorization: `Bearer ${boot.accessToken}` }
      })
    ).json()) as MyQuotaStatusItem[];
    expect(quotas).toHaveLength(1);
    expect(quotas[0]!.period).toBe("daily");
    expect(quotas[0]!.periodTimeZone).toBe("UTC");
  }, 20_000);
});
