import React, { useEffect, useState } from "react";
import { Plus, RefreshCw, Trash2 } from "lucide-react";
import type {
  BillingSource,
  QuotaPeriod,
  QuotaRule,
  QuotaTargetType,
  UsageDashboardStats,
  UsageLogRecord
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  PanelCard,
  StatCard,
  StatusBadge,
  formatDateTime,
  formatTokens,
  formatUsd
} from "./AdminPrimitives.js";

/**
 * 额度规则与用量明细视图：配额规则治理（仅作用于组织模型，个人 BYOK 隔离豁免）、组织与个人 BYOK 用量拆分与流水筛选。
 * @author ding.shichen
 */
export const QuotasUsageView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  orgId: string;
}> = ({ client, canWrite, orgId }) => {
  const [quotas, setQuotas] = useState<QuotaRule[]>([]);
  const [range, setRange] = useState<"today" | "7d" | "30d">("7d");
  const [billingFilter, setBillingFilter] = useState<"" | BillingSource>("");
  const [dashboard, setDashboard] = useState<UsageDashboardStats | null>(null);
  const [logs, setLogs] = useState<UsageLogRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [targetType, setTargetType] = useState<QuotaTargetType>("org");
  const [targetId, setTargetId] = useState(orgId);
  const [period, setPeriod] = useState<QuotaPeriod>("monthly");
  const [maxCostUsd, setMaxCostUsd] = useState("100");
  const [maxTotalTokens, setMaxTotalTokens] = useState("");
  const [saving, setSaving] = useState(false);

  const load = async (
    nextRange: "today" | "7d" | "30d" = range,
    nextBilling: "" | BillingSource = billingFilter
  ) => {
    setLoading(true);
    setError(null);
    try {
      const [qList, dash, logRows] = await Promise.all([
        client.listQuotas(),
        client.getUsageDashboard({ range: nextRange }),
        client.listUsageLogs({
          limit: 50,
          ...(nextBilling ? { billingSource: nextBilling } : {})
        })
      ]);
      setQuotas(qList);
      setDashboard(dash);
      setLogs(Array.isArray(logRows) ? logRows : (logRows.items ?? []));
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

  const handleSaveQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    setSaving(true);
    setError(null);
    try {
      await client.upsertQuota({
        targetType,
        targetId: targetId.trim() || orgId,
        period,
        maxCostUsd: maxCostUsd.trim() ? Number(maxCostUsd) : null,
        maxTotalTokens: maxTotalTokens.trim() ? Number(maxTotalTokens) : null,
        enabled: true
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="admin-quotas-usage-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-editorial text-xl font-semibold">配额与用量看板 Quotas & Usage</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            硬性限额拦截组织模型超限调用（HTTP 429 QUOTA_EXCEEDED），同时区分统计个人 BYOK 用量。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {(["today", "7d", "30d"] as const).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => {
                setRange(r);
                void load(r, billingFilter);
              }}
              className="rounded-xl px-3 py-1.5 text-xs font-medium"
              style={{
                backgroundColor: range === r ? "var(--accent-soft)" : "var(--bg-elevated)",
                color: range === r ? "var(--accent)" : "var(--text-secondary)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              {r === "today" ? "今日" : r === "7d" ? "近 7 天" : "近 30 天"}
            </button>
          ))}
          <button
            type="button"
            aria-label="刷新配额与用量"
            onClick={() => void load()}
            className="flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
            style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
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
          <StatCard label="请求总数" value={dashboard.totals.requests} />
          <StatCard
            label="总消耗 Token"
            value={formatTokens(dashboard.totals.totalTokens)}
            hint={`输入 ${formatTokens(dashboard.totals.inputTokens)} / 输出 ${formatTokens(dashboard.totals.outputTokens)}`}
          />
          <StatCard
            label="组织托管支出"
            value={formatUsd(dashboard.totals.orgCostUsd)}
            hint={`Tokens: ${formatTokens(dashboard.totals.orgTokens)}`}
            tone="accent"
          />
          <StatCard
            label="个人 BYOK 统计"
            value={formatTokens(dashboard.totals.personalByokTokens)}
            hint={`参考折算: ${formatUsd(dashboard.totals.personalByokCostUsd)}`}
          />
        </div>
      )}

      <PanelCard
        title={`配额规则 (${quotas.length})`}
        subtitle="支持针对 org / user / workspace / model 设置每日或每月费用及 Token 上限"
      >
        {canWrite && (
          <form onSubmit={(e) => void handleSaveQuota(e)} className="mb-4 grid grid-cols-1 gap-2 md:grid-cols-6">
            <select
              aria-label="Quota Target Type"
              value={targetType}
              onChange={(e) => {
                const next = e.target.value as QuotaTargetType;
                setTargetType(next);
                if (next === "org") setTargetId(orgId);
                else setTargetId("");
              }}
              className="rounded-xl px-2.5 py-2 text-xs outline-none"
              style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
            >
              <option value="org">org</option>
              <option value="user">user</option>
              <option value="workspace">workspace</option>
              <option value="model">model</option>
            </select>
            <input
              type="text"
              aria-label="Quota Target ID"
              placeholder="目标 ID"
              value={targetId}
              onChange={(e) => setTargetId(e.target.value)}
              required
              className="font-code rounded-xl px-2.5 py-2 text-xs outline-none"
              style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
            />
            <select
              aria-label="Quota Period"
              value={period}
              onChange={(e) => setPeriod(e.target.value as QuotaPeriod)}
              className="rounded-xl px-2.5 py-2 text-xs outline-none"
              style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
            >
              <option value="monthly">monthly</option>
              <option value="daily">daily</option>
            </select>
            <input
              type="number"
              step="0.01"
              min="0"
              aria-label="Max Cost USD"
              placeholder="金额上限 USD"
              value={maxCostUsd}
              onChange={(e) => setMaxCostUsd(e.target.value)}
              className="font-code rounded-xl px-2.5 py-2 text-xs outline-none"
              style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
            />
            <input
              type="number"
              min="0"
              aria-label="Max Total Tokens"
              placeholder="Token 上限（可选）"
              value={maxTotalTokens}
              onChange={(e) => setMaxTotalTokens(e.target.value)}
              className="font-code rounded-xl px-2.5 py-2 text-xs outline-none"
              style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
            />
            <button
              type="submit"
              disabled={saving}
              className="flex items-center justify-center gap-1 rounded-xl px-3 py-2 text-xs font-medium text-white"
              style={{ backgroundColor: "var(--accent)" }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新增配额</span>
            </button>
          </form>
        )}

        <div className="space-y-2">
          {quotas.map((q) => (
            <div
              key={q.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
              style={{ backgroundColor: "var(--bg-sidebar)" }}
            >
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge tone="accent" label={q.targetType} />
                <span className="font-code font-medium">{q.targetId}</span>
                <StatusBadge tone="neutral" label={q.period} />
                <span style={{ color: "var(--text-secondary)" }}>
                  费用上限: {q.maxCostUsd !== null && q.maxCostUsd !== undefined ? formatUsd(q.maxCostUsd) : "不限"} ·
                  Token 上限:{" "}
                  {q.maxTotalTokens !== null && q.maxTotalTokens !== undefined
                    ? formatTokens(q.maxTotalTokens)
                    : "不限"}
                </span>
              </div>
              {canWrite && (
                <button
                  type="button"
                  onClick={async () => {
                    await client.deleteQuota(q.id);
                    await load();
                  }}
                  className="rounded-lg bg-red-500/10 p-1.5 text-red-500"
                  aria-label={`Delete quota ${q.id}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          ))}
        </div>
      </PanelCard>

      <PanelCard
        title={`近期 LLM 网关调用流水 (${logs.length})`}
        actions={
          <select
            aria-label="Filter Billing Source"
            value={billingFilter}
            onChange={(e) => {
              const val = e.target.value as "" | BillingSource;
              setBillingFilter(val);
              void load(range, val);
            }}
            className="rounded-lg px-2.5 py-1 text-xs outline-none"
            style={{ backgroundColor: "var(--bg-sidebar)", border: "1px solid var(--border-subtle)" }}
          >
            <option value="">全部计费来源</option>
            <option value="org">仅组织模型 (org)</option>
            <option value="personal_byok">仅个人 BYOK (personal_byok)</option>
          </select>
        }
      >
        {logs.length === 0 ? (
          <div className="py-6 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            暂无用量明细日志
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr style={{ color: "var(--text-muted)", borderBottom: "1px solid var(--border-subtle)" }}>
                  <th className="py-2 pr-3 font-medium">时间</th>
                  <th className="py-2 pr-3 font-medium">用户</th>
                  <th className="py-2 pr-3 font-medium">来源</th>
                  <th className="py-2 pr-3 font-medium">模型</th>
                  <th className="py-2 pr-3 font-medium">Token (入/出)</th>
                  <th className="py-2 pr-3 font-medium">费用</th>
                  <th className="py-2 font-medium">状态</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((l) => (
                  <tr key={l.id} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                    <td className="py-2 pr-3 text-[11px]">{formatDateTime(l.createdAt)}</td>
                    <td className="font-code py-2 pr-3 text-[11px]">{l.userEmail || l.userId}</td>
                    <td className="py-2 pr-3">
                      <StatusBadge
                        tone={l.billingSource === "org" ? "accent" : "neutral"}
                        label={l.billingSource}
                      />
                    </td>
                    <td className="font-code py-2 pr-3 text-[11px]">{l.modelKey}</td>
                    <td className="font-code py-2 pr-3 text-[11px]">
                      {l.inputTokens} / {l.outputTokens}
                    </td>
                    <td className="font-code py-2 pr-3 text-[11px]">{formatUsd(l.costUsd)}</td>
                    <td className="py-2">
                      <StatusBadge
                        tone={l.status === "ok" ? "success" : l.status === "quota_rejected" ? "warn" : "danger"}
                        label={l.status}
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
