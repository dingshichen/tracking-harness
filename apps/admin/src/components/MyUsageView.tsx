import React, { useEffect, useMemo, useRef, useState } from "react";
import { Activity, BarChart3, Gauge, RefreshCw } from "lucide-react";
import type {
  EffectiveCatalogResponse,
  MyQuotaStatusItem,
  UsageDashboardStats,
  UsageLogRecord
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button } from "@tracking-harness/ui/primitives";
import { formatLlmLogStatusLabel, formatReasoningEffortLabel } from "../utils/labels.js";
import {
  PanelCard,
  SegmentedControl,
  StatCard,
  StatusBadge,
  TablePagination,
  formatDateTime,
  formatPaginatedTitle,
  formatTokens,
  formatUsd
} from "./AdminPrimitives.js";

const MY_USAGE_LOGS_PAGE_SIZE = 20;

/**
 * 面向所有登录用户的个人用量、配额进度与调用明细视图。
 * @author ding.shichen
 */
export const MyUsageView: React.FC<{
  client: AdminControlCenterClient;
}> = ({ client }) => {
  const [range, setRange] = useState<"today" | "7d" | "30d">("7d");
  const [dashboard, setDashboard] = useState<UsageDashboardStats | null>(null);
  const [logs, setLogs] = useState<UsageLogRecord[]>([]);
  const [logsTotal, setLogsTotal] = useState<number | null>(null);
  const [logsPage, setLogsPage] = useState(1);
  const [logsLoading, setLogsLoading] = useState(false);
  const [quotas, setQuotas] = useState<MyQuotaStatusItem[]>([]);
  const [catalog, setCatalog] = useState<EffectiveCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const applyUsageLogs = (usageRes: { logs?: UsageLogRecord[]; logsTotal?: number }) => {
    const nextLogs = Array.isArray(usageRes.logs) ? usageRes.logs : [];
    setLogs(nextLogs);
    setLogsTotal(
      typeof usageRes.logsTotal === "number" && Number.isFinite(usageRes.logsTotal)
        ? usageRes.logsTotal
        : null
    );
  };

  const load = async (
    nextRange: "today" | "7d" | "30d" = range,
    nextPage = logsPage,
    options?: { logsOnly?: boolean }
  ) => {
    const seq = ++reqSeqRef.current;
    const logsOnly = Boolean(options?.logsOnly);
    if (logsOnly) {
      setLogsLoading(true);
    } else {
      setLoading(true);
    }
    setError(null);
    const pageParams = {
      limit: MY_USAGE_LOGS_PAGE_SIZE,
      offset: (nextPage - 1) * MY_USAGE_LOGS_PAGE_SIZE
    };
    try {
      if (logsOnly) {
        const usageRes = await client.getMyUsage(nextRange, pageParams);
        if (seq !== reqSeqRef.current) return;
        setDashboard(usageRes.dashboard);
        applyUsageLogs(usageRes);
      } else {
        const [usageRes, quotaList, catRes] = await Promise.all([
          client.getMyUsage(nextRange, pageParams),
          client.getMyQuotas().catch(() => []),
          typeof client.getMyCatalog === "function"
            ? client.getMyCatalog().catch(() => null)
            : Promise.resolve(null)
        ]);
        if (seq !== reqSeqRef.current) return;
        setDashboard(usageRes.dashboard);
        applyUsageLogs(usageRes);
        setQuotas(quotaList);
        if (catRes) setCatalog(catRes);
      }
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeqRef.current) {
        if (logsOnly) {
          setLogsLoading(false);
        } else {
          setLoading(false);
        }
      }
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const modelLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of catalog?.models ?? []) {
      if (m.id && m.label) map.set(m.id, m.label);
      if (m.modelKey && m.label) map.set(m.modelKey, m.label);
    }
    return map;
  }, [catalog]);

  const resolveFriendlyModelName = (keyOrId: string, fallback?: string): string => {
    return modelLabelMap.get(keyOrId) ?? (fallback ? modelLabelMap.get(fallback) : undefined) ?? fallback ?? keyOrId;
  };

  const recentDays = dashboard ? [...dashboard.byDay].reverse().slice(0, 14) : [];
  const hasByDay = recentDays.length > 0;
  const pairQuotaAndModelCards = Boolean(dashboard) && quotas.length === 0 && !hasByDay;

  const quotasCardNode = (
    <PanelCard
      title="配额使用进度"
      actions={
        quotas.length > 0 ? (
          <span
            data-testid="portal-quotas-timezone"
            className="font-code text-[11px] text-fg-muted"
          >
            按 {quotas[0]?.periodTimeZone || "UTC"} 周期统计
          </span>
        ) : undefined
      }
    >
      {quotas.length === 0 ? (
        <div
          data-testid="my-usage-quotas-empty"
          className="flex flex-col items-center justify-center gap-1.5 py-6 text-center text-xs"
        >
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-sidebar text-fg-muted">
            <Gauge className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="font-medium text-fg">暂未配置配额规则</div>
          <p className="text-[11px] text-fg-muted">当前账号未设置额外周期额度限制</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {quotas.map((q) => {
            const pct = Math.min(100, Math.round(q.utilizationRatio * 100));
            const tone =
              q.utilizationRatio >= 1
                ? "danger"
                : q.utilizationRatio >= 0.8
                  ? "warn"
                  : "success";
            return (
              <div
                key={q.quotaId}
                className="space-y-2 rounded-xl p-3 bg-sidebar"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-1.5">
                    <StatusBadge
                      tone={q.targetType === "user" ? "accent" : "neutral"}
                      label={q.targetType === "user" ? "个人配额" : "组织配额"}
                    />
                    <StatusBadge tone="neutral" label={q.period === "daily" ? "每日" : "每月"} />
                  </div>
                  <StatusBadge tone={tone} label={`${pct}%`} />
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-strong">
                  <div
                    className={`h-full rounded-full transition-all ${
                      q.utilizationRatio >= 1
                        ? "bg-danger-solid"
                        : q.utilizationRatio >= 0.8
                          ? "bg-warn"
                          : "bg-accent"
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <div className="font-code flex flex-wrap justify-between gap-2 text-[11px] text-fg-secondary">
                  <span>
                    费用: {formatUsd(q.usedCostUsd)} /{" "}
                    {q.maxCostUsd !== null && q.maxCostUsd !== undefined ? formatUsd(q.maxCostUsd) : "不限"}
                  </span>
                  <span>
                    Token：{formatTokens(q.usedTokens)} /{" "}
                    {q.maxTotalTokens !== null && q.maxTotalTokens !== undefined
                      ? formatTokens(q.maxTotalTokens)
                      : "不限"}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </PanelCard>
  );

  const byModelCardNode = dashboard ? (
    <PanelCard title="按模型统计">
      {dashboard.byModel.length === 0 ? (
        <div
          data-testid="my-usage-by-model-empty"
          className="flex flex-col items-center justify-center gap-1.5 py-6 text-center text-xs"
        >
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-sidebar text-fg-muted">
            <BarChart3 className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="font-medium text-fg">暂无模型用量记录</div>
          <p className="text-[11px] text-fg-muted">在工作台发起对话或运行任务后将按模型汇总</p>
        </div>
      ) : (
        <div className="divide-y divide-subtle">
          {dashboard.byModel.map((item) => {
            const displayModel = item.displayLabel || resolveFriendlyModelName(item.key, item.label);
            const metaParts: string[] = [`${item.requests} 次请求`];
            if (item.providerName) metaParts.push(item.providerName);
            if (item.isActive === false) metaParts.push("历史配置");
            if (item.label && item.label !== displayModel) metaParts.push(item.label);
            return (
              <div
                key={item.key}
                className="flex items-center justify-between gap-2 py-2.5 text-xs first:pt-0 last:pb-0"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-fg" title={item.label || item.key}>
                    {displayModel}
                  </div>
                  <div className="truncate text-[11px] text-fg-muted">
                    {metaParts.join(" · ")}
                  </div>
                </div>
                <div className="font-code shrink-0 text-right text-[11px] tabular-nums">
                  <div>{formatTokens(item.totalTokens)} Token</div>
                  <div className="text-fg-muted">{formatUsd(item.costUsd)}</div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </PanelCard>
  ) : null;

  return (
    <div className="space-y-4" data-testid="portal-my-usage-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-editorial text-xl font-semibold">我的用量</h1>
        <div className="flex items-center gap-2">
          <SegmentedControl
            ariaLabel="个人用量统计时间范围"
            testId="my-usage-range-segmented"
            value={range}
            onChange={(next) => {
              setRange(next);
              setLogsPage(1);
              void load(next, 1);
            }}
            options={[
              { value: "today", label: "今日" },
              { value: "7d", label: "近 7 天" },
              { value: "30d", label: "近 30 天" }
            ]}
          />
          <Button
            variant="secondary"
            size="md"
            title="刷新"
            aria-label="刷新个人用量"
            onClick={() => void load()}
            className="px-3 py-1.5 font-normal"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </Button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      {dashboard && (() => {
        const hasByok = dashboard.totals.personalByokTokens > 0;
        const billableRequests = dashboard.totals.requests;
        const totalRequests = dashboard.totals.totalRequests ?? billableRequests;
        const nonBillableRequests = Math.max(0, totalRequests - billableRequests);
        const rejectedCount = dashboard.totals.quotaRejectedRequests ?? 0;
        const failedNonBillable = Math.max(0, nonBillableRequests - rejectedCount);
        const requestParts: string[] = [];
        if (failedNonBillable > 0) requestParts.push(`失败 ${failedNonBillable}`);
        if (rejectedCount > 0) requestParts.push(`配额超限 ${rejectedCount}`);
        const requestsHint =
          nonBillableRequests > 0
            ? `共 ${totalRequests} 条流水（含${requestParts.join("、") || `未计费 ${nonBillableRequests}`}）`
            : billableRequests > 0
              ? "全部已计费请求"
              : "当前时段无请求";
        const hasOrgCost = dashboard.totals.orgCostUsd > 0;
        const orgSpendHint = hasByok
          ? `组织模型 ${formatTokens(dashboard.totals.orgTokens)}`
          : billableRequests > 0
            ? `均耗 ${formatTokens(Math.round(dashboard.totals.totalTokens / billableRequests))} · 均价 ${formatUsd(dashboard.totals.orgCostUsd / billableRequests)} / 次`
            : "仅统计组织托管模型";
        const modelsHint =
          dashboard.byDay.length > 0
            ? `活跃天数 ${dashboard.byDay.length} 天`
            : "当前时段无活跃天数";
        return (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="my-usage-stats-grid">
            <StatCard
              data-testid="my-usage-requests-card"
              label="我的请求总数"
              value={billableRequests}
              hint={requestsHint}
            />
            <StatCard
              data-testid="my-usage-tokens-card"
              label="总消耗 Token"
              value={formatTokens(dashboard.totals.totalTokens)}
              hint={`输入 ${formatTokens(dashboard.totals.inputTokens)} / 输出 ${formatTokens(dashboard.totals.outputTokens)}`}
            />
            <StatCard
              data-testid="my-usage-org-cost-card"
              label="个人估算费用（组织模型）"
              value={formatUsd(dashboard.totals.orgCostUsd)}
              hint={orgSpendHint}
              tone={hasOrgCost ? "accent" : "default"}
            />
            <StatCard
              data-testid="my-usage-models-card"
              label="涉及模型数"
              value={dashboard.byModel.length}
              hint={modelsHint}
            />
          </div>
        );
      })()}

      {pairQuotaAndModelCards ? (
        <div
          data-testid="my-usage-summary-pair-grid"
          className="grid grid-cols-1 gap-4 lg:grid-cols-2"
        >
          {quotasCardNode}
          {byModelCardNode}
        </div>
      ) : (
        <>
          {quotasCardNode}
          {dashboard && (
            <div className={`grid grid-cols-1 gap-4 ${hasByDay ? "lg:grid-cols-2" : ""}`}>
              {byModelCardNode}
              {hasByDay && (
                <PanelCard title="按日期趋势" data-testid="my-usage-by-day-card">
                  <div className="divide-y divide-subtle">
                    {recentDays.map((item) => (
                      <div
                        key={item.key}
                        className="flex items-center justify-between gap-2 py-2.5 text-xs first:pt-0 last:pb-0"
                      >
                        <div className="min-w-0">
                          <div className="font-code font-medium text-fg">{item.key}</div>
                          <div className="text-[11px] text-fg-muted">{item.requests} 次请求</div>
                        </div>
                        <div className="font-code shrink-0 text-right text-[11px] tabular-nums">
                          <div>{formatTokens(item.totalTokens)} Token</div>
                          <div className="text-fg-muted">{formatUsd(item.costUsd)}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </PanelCard>
              )}
            </div>
          )}
        </>
      )}

      <PanelCard title={formatPaginatedTitle("近期个人调用流水", logsTotal)}>
        {logs.length === 0 ? (
          <div
            data-testid="my-usage-logs-empty"
            className="flex flex-col items-center justify-center gap-2 py-8 text-center text-xs"
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-sidebar text-fg-muted">
              <Activity className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="font-medium text-fg">暂无调用记录</div>
            <p className="text-[11px] text-fg-muted">
              {range === "30d"
                ? "近 30 天内尚未产生个人模型调用记录"
                : "当前统计时段内尚未产生调用记录，可切换更长时间范围查看"}
            </p>
            {range !== "30d" && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                data-testid="my-usage-logs-switch-30d-btn"
                onClick={() => {
                  setRange("30d");
                  setLogsPage(1);
                  void load("30d", 1);
                }}
                className="font-normal"
              >
                查看近 30 天
              </Button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-fg-muted border-b border-subtle">
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">时间</th>
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">模型</th>
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">推理强度</th>
                  <th className="whitespace-nowrap py-2 pr-3 text-right font-medium">Token (入/出)</th>
                  <th className="whitespace-nowrap py-2 pr-3 text-right font-medium">费用</th>
                  <th className="whitespace-nowrap py-2 pr-3 text-right font-medium">耗时</th>
                  <th className="whitespace-nowrap py-2 text-right font-medium">状态</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((l) => {
                  const displayModel = resolveFriendlyModelName(l.modelId, l.modelKey);
                  const rawEffort = l.reasoningEffort;
                  const effortLabel = rawEffort ? formatReasoningEffortLabel(rawEffort) : "—";
                  const displayReasoningEffort = rawEffort && effortLabel === rawEffort ? "—" : effortLabel;
                  return (
                    <tr key={l.id} className="border-b border-subtle last:border-b-0 hover:bg-hover/40 transition-colors">
                      <td className="whitespace-nowrap py-2 pr-3 text-[11px] tabular-nums">{formatDateTime(l.createdAt)}</td>
                      <td className="py-2 pr-3">
                        <div className="max-w-[200px] truncate text-xs font-medium text-fg" title={l.modelKey}>
                          {displayModel}
                        </div>
                      </td>
                      <td className="whitespace-nowrap py-2 pr-3 text-[11px] text-fg-secondary">
                        {displayReasoningEffort}
                      </td>
                      <td className="font-code whitespace-nowrap py-2 pr-3 text-right text-[11px] tabular-nums">
                        {l.inputTokens} / {l.outputTokens}
                      </td>
                      <td className="font-code whitespace-nowrap py-2 pr-3 text-right text-[11px] tabular-nums">
                        {formatUsd(l.costUsd)}
                      </td>
                      <td className="font-code whitespace-nowrap py-2 pr-3 text-right text-[11px] tabular-nums">
                        {l.latencyMs}ms
                      </td>
                      <td className="whitespace-nowrap py-2 text-right">
                        <StatusBadge
                          tone={l.status === "ok" ? "success" : l.status === "quota_rejected" ? "warn" : "danger"}
                          label={formatLlmLogStatusLabel(l.status)}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <TablePagination
          testId="my-usage-logs-pagination"
          page={logsPage}
          pageSize={MY_USAGE_LOGS_PAGE_SIZE}
          total={logsTotal}
          itemCount={logs.length}
          loading={loading || logsLoading}
          onPageChange={(nextPage) => {
            setLogsPage(nextPage);
            void load(range, nextPage, { logsOnly: true });
          }}
        />
      </PanelCard>
    </div>
  );
};
