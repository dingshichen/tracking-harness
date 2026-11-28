import React, { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type {
  MyQuotaStatusItem,
  UsageDashboardStats,
  UsageLogRecord
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { formatLlmLogStatusLabel } from "../utils/labels.js";
import {
  PanelCard,
  StatCard,
  StatusBadge,
  formatDateTime,
  formatTokens,
  formatUsd
} from "./AdminPrimitives.js";

/**
 * 面向所有登录用户的个人用量、配额进度与调用明细视图。
 * @author ding.shichen
 */
export const MyUsageView: React.FC<{
  client: AdminControlCenterClient;
}> = ({ client }) => {
  const [range, setRange] = useState<"today" | "7d" | "30d">("30d");
  const [dashboard, setDashboard] = useState<UsageDashboardStats | null>(null);
  const [logs, setLogs] = useState<UsageLogRecord[]>([]);
  const [quotas, setQuotas] = useState<MyQuotaStatusItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async (nextRange: "today" | "7d" | "30d" = range) => {
    setLoading(true);
    setError(null);
    try {
      const [usageRes, quotaList] = await Promise.all([
        client.getMyUsage(nextRange),
        client.getMyQuotas().catch(() => [])
      ]);
      setDashboard(usageRes.dashboard);
      setLogs(usageRes.logs ?? []);
      setQuotas(quotaList);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="space-y-4" data-testid="portal-my-usage-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-editorial text-xl font-semibold">我的用量与配额</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            查看您个人通过组织模型网关的调用次数、Token 消耗、配额使用率及近期明细流水。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {(["today", "7d", "30d"] as const).map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={range === r}
              onClick={() => {
                setRange(r);
                void load(r);
              }}
              className={`rounded-xl px-3 py-1.5 text-xs font-medium ${
                range === r
                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
              style={{ border: "1px solid var(--border-subtle)" }}
            >
              {r === "today" ? "今日" : r === "7d" ? "近 7 天" : "近 30 天"}
            </button>
          ))}
          <button
            type="button"
            title="刷新"
            aria-label="刷新个人用量"
            onClick={() => void load()}
            className="flex items-center gap-1.5 rounded-xl bg-[var(--bg-elevated)] px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
            style={{ border: "1px solid var(--border-subtle)" }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {error}
        </div>
      )}

      {dashboard && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatCard label="我的请求总数" value={dashboard.totals.requests} />
          <StatCard
            label="总消耗 Token"
            value={formatTokens(dashboard.totals.totalTokens)}
            hint={`输入 ${formatTokens(dashboard.totals.inputTokens)} / 输出 ${formatTokens(dashboard.totals.outputTokens)}`}
          />
          <StatCard
            label="组织托管费用"
            value={formatUsd(dashboard.totals.orgCostUsd)}
            hint={`Token：${formatTokens(dashboard.totals.orgTokens)}`}
            tone="accent"
          />
          <StatCard
            label="涉及模型数"
            value={dashboard.byModel.length}
            hint={`活跃工作区 ${dashboard.byWorkspace.length} 个`}
          />
        </div>
      )}

      <PanelCard
        title={`配额使用进度 (${quotas.length})`}
        subtitle="展示适用于您当前账号与所属组织的实时配额限制"
      >
        {quotas.length === 0 ? (
          <div className="py-4 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            当前组织暂未设置个人或组织配额上限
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
                  className="space-y-2 rounded-xl p-3"
                  style={{ backgroundColor: "var(--bg-sidebar)" }}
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
                  <div className="h-2 w-full overflow-hidden rounded-full bg-black/10 dark:bg-white/10">
                    <div
                      className="h-full rounded-full transition-all"
                      style={{
                        width: `${pct}%`,
                        backgroundColor:
                          q.utilizationRatio >= 1
                            ? "#dc2626"
                            : q.utilizationRatio >= 0.8
                              ? "#d97706"
                              : "var(--accent)"
                      }}
                    />
                  </div>
                  <div className="font-code flex flex-wrap justify-between gap-2 text-[11px]" style={{ color: "var(--text-secondary)" }}>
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

      {dashboard && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <PanelCard title="按模型统计">
            {dashboard.byModel.length === 0 ? (
              <div className="py-4 text-center text-xs" style={{ color: "var(--text-muted)" }}>
                暂无模型调用记录
              </div>
            ) : (
              <div className="space-y-2">
                {dashboard.byModel.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between rounded-xl px-3 py-2 text-xs"
                    style={{ backgroundColor: "var(--bg-sidebar)" }}
                  >
                    <div className="min-w-0">
                      <div className="font-code truncate font-medium">{item.label}</div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {item.requests} 次请求
                      </div>
                    </div>
                    <div className="font-code text-right text-[11px]">
                      <div>{formatTokens(item.totalTokens)} Token</div>
                      <div style={{ color: "var(--text-muted)" }}>{formatUsd(item.costUsd)}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </PanelCard>

          <PanelCard title="按工作区统计">
            {dashboard.byWorkspace.length === 0 ? (
              <div className="py-4 text-center text-xs" style={{ color: "var(--text-muted)" }}>
                暂无工作区调用记录
              </div>
            ) : (
              <div className="space-y-2">
                {dashboard.byWorkspace.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between rounded-xl px-3 py-2 text-xs"
                    style={{ backgroundColor: "var(--bg-sidebar)" }}
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium">{item.label}</div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {item.requests} 次请求
                      </div>
                    </div>
                    <div className="font-code text-right text-[11px]">
                      <div>{formatTokens(item.totalTokens)} Token</div>
                      <div style={{ color: "var(--text-muted)" }}>{formatUsd(item.costUsd)}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </PanelCard>
        </div>
      )}

      <PanelCard title={`近期个人调用流水 (${logs.length})`}>
        {logs.length === 0 ? (
          <div className="py-6 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            暂无调用明细日志
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr style={{ color: "var(--text-muted)", borderBottom: "1px solid var(--border-subtle)" }}>
                  <th className="py-2 pr-3 font-medium">时间</th>
                  <th className="py-2 pr-3 font-medium">模型</th>
                  <th className="py-2 pr-3 font-medium">Token (入/出)</th>
                  <th className="py-2 pr-3 font-medium">费用</th>
                  <th className="py-2 pr-3 font-medium">耗时</th>
                  <th className="py-2 font-medium">状态</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((l) => (
                  <tr key={l.id} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                    <td className="py-2 pr-3 text-[11px]">{formatDateTime(l.createdAt)}</td>
                    <td className="font-code py-2 pr-3 text-[11px]">{l.modelKey}</td>
                    <td className="font-code py-2 pr-3 text-[11px]">
                      {l.inputTokens} / {l.outputTokens}
                    </td>
                    <td className="font-code py-2 pr-3 text-[11px]">{formatUsd(l.costUsd)}</td>
                    <td className="font-code py-2 pr-3 text-[11px]">{l.latencyMs}ms</td>
                    <td className="py-2">
                      <StatusBadge
                        tone={l.status === "ok" ? "success" : l.status === "quota_rejected" ? "warn" : "danger"}
                        label={formatLlmLogStatusLabel(l.status)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>
    </div>
  );
};
