import React, { useEffect, useMemo, useState } from "react";
import { Plus, RefreshCw, Trash2 } from "lucide-react";
import type {
  BillingSource,
  ControlModelSummary,
  OrgMemberSummary,
  QuotaPeriod,
  QuotaRule,
  QuotaTargetType,
  UsageDashboardStats,
  UsageLogRecord,
  WorkspaceSummary
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  formatBillingSourceLabel,
  formatLlmLogStatusLabel,
  formatQuotaPeriodLabel,
  formatQuotaTargetTypeLabel
} from "../utils/labels.js";
import {
  InlineConfirmAction,
  PanelCard,
  StatCard,
  StatusBadge,
  formatDateTime,
  formatTokens,
  formatUsd,
  useBusyGuard
} from "./AdminPrimitives.js";

/**
 * 额度规则与用量明细视图：配额规则治理（仅作用于组织模型，个人 BYOK 隔离豁免）、组织与个人 BYOK 用量拆分与流水筛选。
 * @author ding.shichen
 */
export const QuotasUsageView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  orgId: string;
  orgName?: string;
}> = ({ client, canWrite, orgId, orgName }) => {
  const [quotas, setQuotas] = useState<QuotaRule[]>([]);
  const [users, setUsers] = useState<OrgMemberSummary[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [models, setModels] = useState<ControlModelSummary[]>([]);
  const [range, setRange] = useState<"today" | "7d" | "30d">("7d");
  const [billingFilter, setBillingFilter] = useState<"" | BillingSource>("");
  const [dashboard, setDashboard] = useState<UsageDashboardStats | null>(null);
  const [logs, setLogs] = useState<UsageLogRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [targetType, setTargetType] = useState<QuotaTargetType>("org");
  const [targetId, setTargetId] = useState(orgId);
  const [customTargetMode, setCustomTargetMode] = useState(false);
  const [period, setPeriod] = useState<QuotaPeriod>("monthly");
  const [maxCostUsd, setMaxCostUsd] = useState("100");
  const [maxTotalTokens, setMaxTotalTokens] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmDeleteQuotaId, setConfirmDeleteQuotaId] = useState<string | null>(null);
  const quotaBusy = useBusyGuard();

  const load = async (
    nextRange: "today" | "7d" | "30d" = range,
    nextBilling: "" | BillingSource = billingFilter
  ) => {
    setLoading(true);
    setError(null);
    try {
      const [qList, dash, logRows, userList, workspaceList, modelList] = await Promise.all([
        client.listQuotas(),
        client.getUsageDashboard({ range: nextRange }),
        client.listUsageLogs({
          limit: 50,
          ...(nextBilling ? { billingSource: nextBilling } : {})
        }),
        client.listUsers().catch(() => [] as OrgMemberSummary[]),
        client.listWorkspaces().catch(() => [] as WorkspaceSummary[]),
        client.listModels().catch(() => [] as ControlModelSummary[])
      ]);
      setQuotas(qList);
      setDashboard(dash);
      setLogs(Array.isArray(logRows) ? logRows : (logRows.items ?? []));
      setUsers(Array.isArray(userList) ? userList : []);
      setWorkspaces(Array.isArray(workspaceList) ? workspaceList : []);
      setModels(Array.isArray(modelList) ? modelList : []);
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

  useEffect(() => {
    if (targetType === "org") {
      setTargetId(orgId);
      setCustomTargetMode(false);
    }
  }, [orgId, targetType]);

  const targetOptions = useMemo(() => {
    if (targetType === "org") {
      return orgId
        ? [{ value: orgId, label: orgName ? `${orgName} (${orgId})` : `当前组织 (${orgId})` }]
        : [];
    }
    if (targetType === "user") {
      return users.map((u) => ({
        value: u.userId,
        label: `${u.displayName} (${u.email})`
      }));
    }
    if (targetType === "workspace") {
      return workspaces.map((w) => ({
        value: w.id,
        label: w.ownerEmail ? `${w.name} (${w.ownerEmail})` : w.name
      }));
    }
    return models.map((m) => ({
      value: m.id,
      label: `${m.label} (${m.modelKey})`
    }));
  }, [targetType, orgId, orgName, users, workspaces, models]);

  const handleTargetTypeChange = (next: QuotaTargetType) => {
    setTargetType(next);
    setCustomTargetMode(false);
    if (next === "org") {
      setTargetId(orgId);
    } else if (next === "user") {
      setTargetId(users[0]?.userId ?? "");
    } else if (next === "workspace") {
      setTargetId(workspaces[0]?.id ?? "");
    } else {
      setTargetId(models[0]?.id ?? "");
    }
  };

  const resolveQuotaTargetDisplay = (rule: QuotaRule): { primary: string; secondary?: string } => {
    if (rule.targetType === "org" && rule.targetId === orgId && orgName) {
      return { primary: orgName, secondary: rule.targetId };
    }
    if (rule.targetType === "user") {
      const matched = users.find((u) => u.userId === rule.targetId);
      if (matched) return { primary: `${matched.displayName} (${matched.email})`, secondary: rule.targetId };
    }
    if (rule.targetType === "workspace") {
      const matched = workspaces.find((w) => w.id === rule.targetId);
      if (matched) return { primary: matched.name, secondary: rule.targetId };
    }
    if (rule.targetType === "model") {
      const matched = models.find((m) => m.id === rule.targetId);
      if (matched) return { primary: `${matched.label} (${matched.modelKey})`, secondary: rule.targetId };
    }
    return { primary: rule.targetId };
  };

  const targetPlaceholder =
    targetType === "user"
      ? "输入用户 ID（如 usr_...）"
      : targetType === "workspace"
        ? "输入工作区 ID（如 ws_...）"
        : targetType === "model"
          ? "输入模型 ID（如 mdl_...）"
          : "输入组织 ID";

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

  const handleDeleteQuota = async (quotaId: string) => {
    if (!canWrite) return;
    await quotaBusy.run(quotaId, async () => {
      setError(null);
      try {
        await client.deleteQuota(quotaId);
        setConfirmDeleteQuotaId((prev) => (prev === quotaId ? null : prev));
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  return (
    <div className="space-y-4" data-testid="admin-quotas-usage-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-editorial text-xl font-semibold">配额与用量看板</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            硬性限额拦截组织模型超限调用（HTTP 402 QUOTA_EXCEEDED），实时统计组织模型网关消耗。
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
                void load(r, billingFilter);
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
            aria-label="刷新配额与用量"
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
          <StatCard label="请求总数" value={dashboard.totals.requests} />
          <StatCard
            label="总消耗 Token"
            value={formatTokens(dashboard.totals.totalTokens)}
            hint={`输入 ${formatTokens(dashboard.totals.inputTokens)} / 输出 ${formatTokens(dashboard.totals.outputTokens)}`}
          />
          <StatCard
            label="组织托管支出"
            value={formatUsd(dashboard.totals.orgCostUsd)}
            hint={`Token：${formatTokens(dashboard.totals.orgTokens)}`}
            tone="accent"
          />
          <StatCard
            label="历史 BYOK 统计"
            value={formatTokens(dashboard.totals.personalByokTokens)}
            hint={`历史参考: ${formatUsd(dashboard.totals.personalByokCostUsd)}`}
          />
        </div>
      )}

      <PanelCard
        title={`配额规则 (${quotas.length})`}
        subtitle="支持针对组织、成员、工作区、模型设置每日或每月费用及 Token 上限"
      >
        {canWrite && (
          <form
            onSubmit={(e) => void handleSaveQuota(e)}
            className="mb-4 grid grid-cols-1 items-end gap-3 md:grid-cols-12"
            data-testid="quota-create-form"
          >
            <div className="space-y-1 md:col-span-3">
              <label
                htmlFor="quota-target-type"
                className="block text-[11px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                目标维度
              </label>
              <select
                id="quota-target-type"
                value={targetType}
                onChange={(e) => handleTargetTypeChange(e.target.value as QuotaTargetType)}
                className="w-full rounded-xl px-2.5 py-2 text-xs outline-none"
                style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
              >
                <option value="org">组织</option>
                <option value="user">成员</option>
                <option value="workspace">工作区</option>
                <option value="model">模型</option>
              </select>
            </div>

            <div className="space-y-1 md:col-span-6">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="quota-target-id"
                  className="block text-[11px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  目标对象
                </label>
                {customTargetMode && targetOptions.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setCustomTargetMode(false);
                      setTargetId(targetOptions[0]?.value ?? "");
                    }}
                    className="text-[11px] underline-offset-2 hover:underline"
                    style={{ color: "var(--status-accent-fg)" }}
                  >
                    返回列表选择
                  </button>
                )}
              </div>
              {targetOptions.length > 0 && !customTargetMode ? (
                <select
                  id="quota-target-id"
                  value={targetId}
                  onChange={(e) => {
                    if (e.target.value === "__custom__") {
                      setCustomTargetMode(true);
                      setTargetId("");
                    } else {
                      setTargetId(e.target.value);
                    }
                  }}
                  required
                  className="w-full rounded-xl px-2.5 py-2 text-xs outline-none"
                  style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                >
                  {targetOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                  {targetType !== "org" && <option value="__custom__">手动输入 ID...</option>}
                </select>
              ) : (
                <input
                  id="quota-target-id"
                  type="text"
                  placeholder={targetPlaceholder}
                  value={targetId}
                  onChange={(e) => setTargetId(e.target.value)}
                  required
                  className="font-code w-full rounded-xl px-2.5 py-2 text-xs outline-none"
                  style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
                />
              )}
            </div>

            <div className="space-y-1 md:col-span-3">
              <label
                htmlFor="quota-period"
                className="block text-[11px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                周期
              </label>
              <select
                id="quota-period"
                value={period}
                onChange={(e) => setPeriod(e.target.value as QuotaPeriod)}
                className="w-full rounded-xl px-2.5 py-2 text-xs outline-none"
                style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
              >
                <option value="monthly">每月</option>
                <option value="daily">每日</option>
              </select>
            </div>

            <div className="space-y-1 md:col-span-4">
              <label
                htmlFor="quota-max-cost-usd"
                className="block text-[11px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                费用上限 (USD)
              </label>
              <div
                className="flex items-center rounded-xl px-2.5 py-2"
                style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
              >
                <span className="font-code mr-1.5 text-xs" style={{ color: "var(--text-muted)" }}>
                  $
                </span>
                <input
                  id="quota-max-cost-usd"
                  type="number"
                  step="any"
                  min="0"
                  placeholder="例如 100"
                  value={maxCostUsd}
                  onChange={(e) => setMaxCostUsd(e.target.value)}
                  className="font-code min-w-0 flex-1 bg-transparent text-xs outline-none"
                />
                <span
                  className="font-code ml-1.5 shrink-0 text-[11px] font-medium"
                  style={{ color: "var(--text-muted)" }}
                >
                  USD
                </span>
              </div>
            </div>

            <div className="space-y-1 md:col-span-5">
              <label
                htmlFor="quota-max-tokens"
                className="block text-[11px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                Token 上限
              </label>
              <div
                className="flex items-center rounded-xl px-2.5 py-2"
                style={{ backgroundColor: "var(--bg-composer)", border: "1px solid var(--border-subtle)" }}
              >
                <input
                  id="quota-max-tokens"
                  type="number"
                  min="0"
                  placeholder="留空表示不限（可选）"
                  value={maxTotalTokens}
                  onChange={(e) => setMaxTotalTokens(e.target.value)}
                  className="font-code min-w-0 flex-1 bg-transparent text-xs outline-none"
                />
                <span className="font-code ml-1.5 shrink-0 text-[11px]" style={{ color: "var(--text-muted)" }}>
                  Token
                </span>
              </div>
            </div>

            <div className="md:col-span-3">
              <button
                type="submit"
                disabled={saving}
                className="flex w-full items-center justify-center gap-1 whitespace-nowrap rounded-xl bg-[var(--accent)] px-3 py-2 text-xs font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5 shrink-0" />
                <span>新增配额</span>
              </button>
            </div>
          </form>
        )}

        <div className="space-y-2">
          {quotas.map((q) => {
            const targetDisplay = resolveQuotaTargetDisplay(q);
            const busy = quotaBusy.isBusy(q.id);
            return (
              <div
                key={q.id}
                data-testid={`admin-quota-row-${q.id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                style={{ backgroundColor: "var(--bg-sidebar)" }}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge tone="accent" label={formatQuotaTargetTypeLabel(q.targetType)} />
                  <span className="font-medium">{targetDisplay.primary}</span>
                  {targetDisplay.secondary && (
                    <span className="font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
                      {targetDisplay.secondary}
                    </span>
                  )}
                  <StatusBadge tone="neutral" label={formatQuotaPeriodLabel(q.period)} />
                  <span style={{ color: "var(--text-secondary)" }}>
                    费用上限: {q.maxCostUsd !== null && q.maxCostUsd !== undefined ? formatUsd(q.maxCostUsd) : "不限"} ·
                    Token 上限:{" "}
                    {q.maxTotalTokens !== null && q.maxTotalTokens !== undefined
                      ? formatTokens(q.maxTotalTokens)
                      : "不限"}
                  </span>
                </div>
                {canWrite && (
                  <InlineConfirmAction
                    confirming={confirmDeleteQuotaId === q.id}
                    busy={busy}
                    triggerAriaLabel={`删除配额规则 ${targetDisplay.primary}（${formatQuotaPeriodLabel(q.period)}）`}
                    triggerIcon={<Trash2 className="h-3.5 w-3.5" />}
                    triggerClassName="rounded-lg bg-red-500/10 p-1.5 text-red-500 hover:bg-red-500/20 disabled:opacity-50"
                    confirmLabel="确认删除"
                    confirmAriaLabel={`确认删除配额规则 ${targetDisplay.primary}（${formatQuotaPeriodLabel(q.period)}）`}
                    confirmIcon={<Trash2 className="h-3 w-3" />}
                    testId={`quota-delete-confirm-${q.id}`}
                    onRequestConfirm={() => setConfirmDeleteQuotaId(q.id)}
                    onConfirm={() => void handleDeleteQuota(q.id)}
                    onCancel={() => setConfirmDeleteQuotaId(null)}
                  />
                )}
              </div>
            );
          })}
        </div>
      </PanelCard>

      <PanelCard
        title={`近期网关调用流水 (${logs.length})`}
        actions={
          <select
            aria-label="按计费来源筛选"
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
            <option value="org">仅组织模型</option>
            <option value="personal_byok">仅个人 BYOK</option>
          </select>
        }
      >
        {logs.length === 0 ? (
          <div className="py-6 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            暂无用量明细日志
          </div>
        ) : (
          <div className="slim-scroll overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr style={{ color: "var(--text-muted)", borderBottom: "1px solid var(--border-subtle)" }}>
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">时间</th>
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">用户</th>
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">来源</th>
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">模型</th>
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">Token (入/出)</th>
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">费用</th>
                  <th className="whitespace-nowrap py-2 font-medium">状态</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((l) => (
                  <tr key={l.id} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                    <td className="whitespace-nowrap py-2 pr-3 text-[11px]">{formatDateTime(l.createdAt)}</td>
                    <td className="py-2 pr-3">
                      <div
                        className="font-code max-w-[160px] truncate text-[11px]"
                        title={l.userEmail || l.userId}
                      >
                        {l.userEmail || l.userId}
                      </div>
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3">
                      <StatusBadge
                        tone={l.billingSource === "org" ? "accent" : "neutral"}
                        label={formatBillingSourceLabel(l.billingSource)}
                      />
                    </td>
                    <td className="font-code whitespace-nowrap py-2 pr-3 text-[11px]">{l.modelKey}</td>
                    <td className="font-code whitespace-nowrap py-2 pr-3 text-[11px]">
                      {l.inputTokens} / {l.outputTokens}
                    </td>
                    <td className="font-code whitespace-nowrap py-2 pr-3 text-[11px]">{formatUsd(l.costUsd)}</td>
                    <td className="whitespace-nowrap py-2">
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
