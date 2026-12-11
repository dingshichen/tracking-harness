import React, { useEffect, useMemo, useRef, useState } from "react";
import { Plus, RefreshCw, Trash2, X } from "lucide-react";
import type {
  BillingSource,
  ControlModelSummary,
  OrgMemberSummary,
  QuotaPeriod,
  QuotaRule,
  QuotaTargetType,
  UsageDashboardStats,
  UsageLogRecord
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, Input, Select } from "@tracking-harness/ui/primitives";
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
  TableEmptyState,
  TablePagination,
  formatDateTime,
  formatPaginatedTitle,
  formatTokens,
  formatUsd,
  normalizePaginatedResult,
  useBusyGuard
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

const LOGS_PAGE_SIZE = 20;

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
  const [models, setModels] = useState<ControlModelSummary[]>([]);
  const [range, setRange] = useState<"today" | "7d" | "30d">("7d");
  const [billingFilter, setBillingFilter] = useState<"" | BillingSource>("");
  const [statusFilter, setStatusFilter] = useState<"" | "ok" | "error" | "quota_rejected">("");
  const [logsQuery, setLogsQuery] = useState("");
  const [logsPage, setLogsPage] = useState(1);
  const [logsTotal, setLogsTotal] = useState<number | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [dashboard, setDashboard] = useState<UsageDashboardStats | null>(null);
  const [logs, setLogs] = useState<UsageLogRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const toast = useAdminToast();
  const logsReqSeqRef = useRef(0);

  const [targetType, setTargetType] = useState<"org" | "user" | "model">("org");
  const [targetId, setTargetId] = useState(orgId);
  const [customTargetMode, setCustomTargetMode] = useState(false);
  const [period, setPeriod] = useState<QuotaPeriod>("monthly");
  const [maxCostUsd, setMaxCostUsd] = useState("100");
  const [maxTotalTokens, setMaxTotalTokens] = useState("");
  const [saving, setSaving] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const initialFormResolvedRef = useRef(false);
  const [confirmDeleteQuotaId, setConfirmDeleteQuotaId] = useState<string | null>(null);
  const quotaBusy = useBusyGuard();

  const applyUsageLogsResult = (
    res: { items?: UsageLogRecord[]; total?: number } | UsageLogRecord[]
  ) => {
    const normalized = normalizePaginatedResult(res);
    setLogs(normalized.items);
    setLogsTotal(normalized.total);
  };

  const loadLogs = async (
    nextPage = logsPage,
    nextQuery = logsQuery,
    nextBilling = billingFilter,
    nextStatus = statusFilter
  ) => {
    const seq = ++logsReqSeqRef.current;
    setLogsLoading(true);
    setError(null);
    try {
      const logRows = await client.listUsageLogs({
        limit: LOGS_PAGE_SIZE,
        offset: (nextPage - 1) * LOGS_PAGE_SIZE,
        ...(nextBilling ? { billingSource: nextBilling } : {}),
        ...(nextStatus ? { status: nextStatus } : {}),
        ...(nextQuery.trim() ? { query: nextQuery.trim() } : {})
      });
      if (seq !== logsReqSeqRef.current) return;
      applyUsageLogsResult(logRows);
    } catch (err) {
      if (seq !== logsReqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === logsReqSeqRef.current) {
        setLogsLoading(false);
      }
    }
  };

  const load = async (
    nextRange: "today" | "7d" | "30d" = range,
    nextBilling: "" | BillingSource = billingFilter,
    nextPage = logsPage,
    nextQuery = logsQuery,
    nextStatus = statusFilter
  ) => {
    const seq = ++logsReqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [qList, dash, logRows, userList, modelList] = await Promise.all([
        client.listQuotas(),
        client.getUsageDashboard({ range: nextRange }),
        client.listUsageLogs({
          limit: LOGS_PAGE_SIZE,
          offset: (nextPage - 1) * LOGS_PAGE_SIZE,
          ...(nextBilling ? { billingSource: nextBilling } : {}),
          ...(nextStatus ? { status: nextStatus } : {}),
          ...(nextQuery.trim() ? { query: nextQuery.trim() } : {})
        }),
        client.listUsers().catch(() => [] as OrgMemberSummary[]),
        client.listModels().catch(() => [] as ControlModelSummary[])
      ]);
      setQuotas(qList);
      if (!initialFormResolvedRef.current) {
        initialFormResolvedRef.current = true;
        if (canWrite && qList.length === 0) {
          setFormOpen(true);
        }
      }
      setDashboard(dash);
      if (seq === logsReqSeqRef.current) {
        applyUsageLogsResult(logRows);
      }
      setUsers(Array.isArray(userList) ? userList : []);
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

  useEffect(() => {
    if (!formOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        setFormOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [formOpen]);

  const targetOptions = useMemo(() => {
    if (targetType === "org") {
      return orgId
        ? [{ value: orgId, label: orgName || "当前组织" }]
        : [];
    }
    if (targetType === "user") {
      return users.map((u) => ({
        value: u.userId,
        label: `${u.displayName} (${u.email})`
      }));
    }
    return models.map((m) => ({
      value: m.id,
      label: `${m.label} (${m.modelKey})`
    }));
  }, [targetType, orgId, orgName, users, models]);

  const handleTargetTypeChange = (next: "org" | "user" | "model") => {
    setTargetType(next);
    setCustomTargetMode(false);
    if (next === "org") {
      setTargetId(orgId);
    } else if (next === "user") {
      setTargetId(users[0]?.userId ?? "");
    } else {
      setTargetId(models[0]?.id ?? "");
    }
  };

  const resolveQuotaTargetDisplay = (rule: QuotaRule): { primary: string; title?: string } => {
    if (rule.targetType === "org" && rule.targetId === orgId) {
      return { primary: orgName || "当前组织", title: rule.targetId };
    }
    if (rule.targetType === "user") {
      const matched = users.find((u) => u.userId === rule.targetId);
      if (matched) return { primary: `${matched.displayName} (${matched.email})`, title: rule.targetId };
    }
    if (rule.targetType === "model") {
      const matched = models.find((m) => m.id === rule.targetId);
      if (matched) return { primary: `${matched.label} (${matched.modelKey})`, title: rule.targetId };
    }
    return { primary: rule.targetId, title: rule.targetId };
  };

  const targetPlaceholder =
    targetType === "user"
      ? "输入用户 ID（如 usr_...）"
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
      setFormOpen(false);
      toast.success(`已保存${formatQuotaTargetTypeLabel(targetType)}${formatQuotaPeriodLabel(period)}配额规则`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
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
        toast.success("已删除配额规则");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      }
    });
  };

  return (
    <div className="space-y-4" data-testid="admin-quotas-usage-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-editorial text-xl font-semibold">配额与用量看板</h1>
        <div className="flex items-center gap-2">
          {(["today", "7d", "30d"] as const).map((r) => (
            <Button
              key={r}
              variant={range === r ? "soft" : "secondary"}
              size="md"
              aria-pressed={range === r}
              onClick={() => {
                setRange(r);
                void load(r, billingFilter);
              }}
              className="border border-subtle px-3 py-1.5"
            >
              {r === "today" ? "今日" : r === "7d" ? "近 7 天" : "近 30 天"}
            </Button>
          ))}
          <Button
            variant="secondary"
            size="md"
            title="刷新"
            aria-label="刷新配额与用量"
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

      {dashboard && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatCard label="请求总数" value={dashboard.totals.requests} />
          <StatCard
            label="总消耗 Token"
            value={formatTokens(dashboard.totals.totalTokens)}
            hint={`输入 ${formatTokens(dashboard.totals.inputTokens)} / 输出 ${formatTokens(dashboard.totals.outputTokens)}`}
          />
          <StatCard
            label="组织支出"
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
        subtitle="支持针对组织、成员、模型设置每日或每月费用及 Token 上限"
        actions={
          canWrite ? (
            <Button
              variant={formOpen ? "secondary" : "primary"}
              size="md"
              disabled={saving}
              onClick={() => setFormOpen((prev) => !prev)}
              aria-expanded={formOpen}
              aria-controls="quota-create-form"
              data-testid="admin-quotas-add-btn"
              className="gap-1 px-3 py-1.5"
            >
              {formOpen ? (
                <>
                  <X className="h-3.5 w-3.5" />
                  <span>收起表单</span>
                </>
              ) : (
                <>
                  <Plus className="h-3.5 w-3.5" />
                  <span>新增配额</span>
                </>
              )}
            </Button>
          ) : undefined
        }
      >
        {canWrite && formOpen && (
          <form
            id="quota-create-form"
            onSubmit={(e) => void handleSaveQuota(e)}
            className="mb-4 grid grid-cols-1 items-end gap-3 rounded-xl border border-subtle bg-sidebar/40 p-3 md:grid-cols-12"
            data-testid="quota-create-form"
          >
            <div className="space-y-1 md:col-span-3">
              <label
                htmlFor="quota-target-type"
                className="block text-[11px] font-medium text-fg-secondary"
              >
                目标维度
              </label>
              <Select
                id="quota-target-type"
                surface="composer"
                controlSize="md"
                fullWidth
                value={targetType}
                onValueChange={(val) => handleTargetTypeChange(val as "org" | "user" | "model")}
                className="px-2.5"
                options={[
                  { value: "org", label: "组织" },
                  { value: "user", label: "成员" },
                  { value: "model", label: "模型" }
                ]}
              />
            </div>

            <div className="space-y-1 md:col-span-6">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="quota-target-id"
                  className="block text-[11px] font-medium text-fg-secondary"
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
                    className="text-[11px] underline-offset-2 hover:underline text-status-accent-fg"
                  >
                    返回列表选择
                  </button>
                )}
              </div>
              {targetOptions.length > 0 && !customTargetMode ? (
                <Select
                  id="quota-target-id"
                  title={targetId || undefined}
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  value={targetId}
                  onValueChange={(val) => {
                    if (val === "__custom__") {
                      setCustomTargetMode(true);
                      setTargetId("");
                    } else {
                      setTargetId(val);
                    }
                  }}
                  className="px-2.5"
                  options={[
                    ...targetOptions,
                    ...(targetType !== "org" ? [{ value: "__custom__", label: "手动输入 ID..." }] : [])
                  ]}
                />
              ) : (
                <input
                  id="quota-target-id"
                  type="text"
                  placeholder={targetPlaceholder}
                  value={targetId}
                  onChange={(e) => setTargetId(e.target.value)}
                  required
                  className="font-code w-full rounded-xl px-2.5 py-2 text-xs outline-none bg-composer border border-subtle"
                />
              )}
            </div>

            <div className="space-y-1 md:col-span-3">
              <label
                htmlFor="quota-period"
                className="block text-[11px] font-medium text-fg-secondary"
              >
                周期
              </label>
              <Select
                id="quota-period"
                surface="composer"
                controlSize="md"
                fullWidth
                value={period}
                onValueChange={(val) => setPeriod(val as QuotaPeriod)}
                className="px-2.5"
                options={[
                  { value: "monthly", label: "每月" },
                  { value: "daily", label: "每日" }
                ]}
              />
            </div>

            <div className="space-y-1 md:col-span-4">
              <label
                htmlFor="quota-max-cost-usd"
                className="block text-[11px] font-medium text-fg-secondary"
              >
                费用上限 (USD)
              </label>
              <div
                className="flex items-center rounded-xl px-2.5 py-2 bg-composer border border-subtle"
              >
                <span className="font-code mr-1.5 text-xs text-fg-muted">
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
                  className="font-code ml-1.5 shrink-0 text-[11px] font-medium text-fg-muted"
                >
                  USD
                </span>
              </div>
            </div>

            <div className="space-y-1 md:col-span-5">
              <label
                htmlFor="quota-max-tokens"
                className="block text-[11px] font-medium text-fg-secondary"
              >
                Token 上限
              </label>
              <div
                className="flex items-center rounded-xl px-2.5 py-2 bg-composer border border-subtle"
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
                <span className="font-code ml-1.5 shrink-0 text-[11px] text-fg-muted">
                  Token
                </span>
              </div>
            </div>

            <div className="md:col-span-3">
              <Button
                type="submit"
                variant="primary"
                size="md"
                fullWidth
                disabled={saving}
                className="gap-1 whitespace-nowrap px-3"
              >
                <Plus className="h-3.5 w-3.5 shrink-0" />
                <span>新增配额</span>
              </Button>
            </div>
          </form>
        )}

        {quotas.length === 0 ? (
          <div data-testid="admin-quotas-empty" className="py-3 text-xs text-fg-muted">
            暂未配置配额规则
          </div>
        ) : (
          <div className="space-y-2">
            {quotas.map((q) => {
              const targetDisplay = resolveQuotaTargetDisplay(q);
              const busy = quotaBusy.isBusy(q.id);
              return (
                <div
                  key={q.id}
                  data-testid={`admin-quota-row-${q.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-sidebar"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge tone="accent" label={formatQuotaTargetTypeLabel(q.targetType)} />
                    <span className="font-medium" title={targetDisplay.title}>
                      {targetDisplay.primary}
                    </span>
                    <StatusBadge tone="neutral" label={formatQuotaPeriodLabel(q.period)} />
                    <span className="text-fg-secondary">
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
                      triggerClassName="rounded-lg bg-danger/10 p-1.5 text-danger hover:bg-danger/20 disabled:opacity-50"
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
        )}
      </PanelCard>

      <PanelCard title={formatPaginatedTitle("近期网关调用流水", logsTotal)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setLogsPage(1);
            void loadLogs(1, logsQuery, billingFilter, statusFilter);
          }}
          className="mb-3 flex flex-wrap items-center gap-2"
        >
          <div className="relative w-64 max-w-full sm:w-72">
            <Input
              type="text"
              aria-label="搜索网关调用模型或用户"
              placeholder="搜索模型或用户"
              value={logsQuery}
              onChange={(e) => setLogsQuery(e.target.value)}
              surface="composer"
              controlSize="md"
              fullWidth
              className={`pl-3 ${logsQuery ? "pr-7" : "pr-3"}`}
            />
            {logsQuery && (
              <button
                type="button"
                aria-label="清空网关流水搜索"
                onClick={() => {
                  setLogsQuery("");
                  setLogsPage(1);
                  void loadLogs(1, "", billingFilter, statusFilter);
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <Select
            aria-label="按计费来源筛选"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={billingFilter}
            onValueChange={(val) => {
              const next = val as "" | BillingSource;
              setBillingFilter(next);
              setLogsPage(1);
              void loadLogs(1, logsQuery, next, statusFilter);
            }}
            options={[
              { value: "", label: "全部计费来源" },
              { value: "org", label: "仅组织模型" },
              { value: "personal_byok", label: "仅个人 BYOK" }
            ]}
          />
          <Select
            aria-label="按调用状态筛选"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={statusFilter}
            onValueChange={(val) => {
              const next = val as "" | "ok" | "error" | "quota_rejected";
              setStatusFilter(next);
              setLogsPage(1);
              void loadLogs(1, logsQuery, billingFilter, next);
            }}
            options={[
              { value: "", label: "全部状态" },
              { value: "ok", label: "成功" },
              { value: "quota_rejected", label: "配额超限" },
              { value: "error", label: "失败" }
            ]}
          />
          <Button type="submit" variant="secondary" size="md" className="px-3 py-1.5 font-normal">
            查询
          </Button>
        </form>

        {logs.length === 0 ? (
          <TableEmptyState />
        ) : (
          <div className="slim-scroll overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-fg-muted border-b border-subtle">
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
                  <tr key={l.id} className="border-b border-subtle">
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
        <TablePagination
          testId="usage-logs-pagination"
          page={logsPage}
          pageSize={LOGS_PAGE_SIZE}
          total={logsTotal}
          itemCount={logs.length}
          loading={loading || logsLoading}
          onPageChange={(nextPage) => {
            setLogsPage(nextPage);
            void loadLogs(nextPage, logsQuery, billingFilter, statusFilter);
          }}
        />
      </PanelCard>
    </div>
  );
};
