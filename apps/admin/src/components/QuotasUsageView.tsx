import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import type {
  BillingSource,
  ControlModelSummary,
  OrgMemberSummary,
  QuotaPeriod,
  QuotaRule,
  UsageDashboardStats,
  UsageLogRecord
} from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, Input, Select, Switch } from "@tracking-harness/ui/primitives";
import {
  formatBillingSourceLabel,
  formatLlmLogStatusLabel,
  formatQuotaPeriodLabel,
  formatQuotaTargetTypeLabel
} from "../utils/labels.js";
import {
  AdminModal,
  InlineConfirmAction,
  PanelCard,
  SegmentedControl,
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

const RANGE_LABELS: Record<"today" | "7d" | "30d", string> = {
  today: "今日",
  "7d": "近 7 天",
  "30d": "近 30 天"
};

/**
 * 额度规则与用量明细视图：配额规则列对齐表格与弹窗新增/编辑、统一时间区间作用域与友好模型名展示。
 * @author ding.shichen
 */
export const QuotasUsageView: React.FC<{
  client: AdminControlCenterClient;
  canWrite: boolean;
  orgId: string;
  orgName?: string;
  initialRange?: "today" | "7d" | "30d";
  initialLogsQuery?: string;
  resetVersion?: number;
}> = ({
  client,
  canWrite,
  orgId,
  orgName,
  initialRange = "7d",
  initialLogsQuery = "",
  resetVersion = 0
}) => {
  const [quotas, setQuotas] = useState<QuotaRule[]>([]);
  const [users, setUsers] = useState<OrgMemberSummary[]>([]);
  const [models, setModels] = useState<ControlModelSummary[]>([]);
  const [range, setRange] = useState<"today" | "7d" | "30d">(initialRange);
  const [billingFilter, setBillingFilter] = useState<"" | BillingSource>("");
  const [statusFilter, setStatusFilter] = useState<"" | "ok" | "error" | "quota_rejected">("");
  const [logsQuery, setLogsQuery] = useState(initialLogsQuery);
  const [appliedLogsQuery, setAppliedLogsQuery] = useState(initialLogsQuery);
  const lastResetVersionRef = useRef(resetVersion);
  const [logsPage, setLogsPage] = useState(1);
  const [logsTotal, setLogsTotal] = useState<number | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [dashboard, setDashboard] = useState<UsageDashboardStats | null>(null);
  const [logs, setLogs] = useState<UsageLogRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const toast = useAdminToast();
  const logsReqSeqRef = useRef(0);

  useEffect(() => {
    if (resetVersion === lastResetVersionRef.current) return;
    lastResetVersionRef.current = resetVersion;
    setRange(initialRange);
    setBillingFilter("");
    setStatusFilter("");
    setLogsQuery(initialLogsQuery);
    setAppliedLogsQuery(initialLogsQuery);
    setLogsPage(1);
    void load(initialRange, "", 1, initialLogsQuery, "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetVersion, initialRange, initialLogsQuery]);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<QuotaRule | null>(null);
  const [targetType, setTargetType] = useState<"org" | "user" | "model">("org");
  const [targetId, setTargetId] = useState(orgId);
  const [customTargetMode, setCustomTargetMode] = useState(false);
  const [period, setPeriod] = useState<QuotaPeriod>("monthly");
  const [maxCostUsd, setMaxCostUsd] = useState("100");
  const [maxTotalTokens, setMaxTotalTokens] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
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
    nextQuery = appliedLogsQuery,
    nextBilling = billingFilter,
    nextStatus = statusFilter,
    nextRange: "today" | "7d" | "30d" = range
  ) => {
    const seq = ++logsReqSeqRef.current;
    setLogsLoading(true);
    setError(null);
    try {
      const logRows = await client.listUsageLogs({
        range: nextRange,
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
    nextQuery = appliedLogsQuery,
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
          range: nextRange,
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
    if (!editingRule && targetType === "org") {
      setTargetId(orgId);
      setCustomTargetMode(false);
    }
  }, [orgId, targetType, editingRule]);

  const modelLabelByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of models) {
      if (m.modelKey && m.label) map.set(m.modelKey, m.label);
      if (m.id && m.label) map.set(m.id, m.label);
    }
    return map;
  }, [models]);

  const targetOptions = useMemo(() => {
    if (targetType === "org") {
      return orgId ? [{ value: orgId, label: orgName || "当前组织" }] : [];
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

  const openCreateModal = () => {
    setEditingRule(null);
    setTargetType("org");
    setTargetId(orgId);
    setCustomTargetMode(false);
    setPeriod("monthly");
    setMaxCostUsd("100");
    setMaxTotalTokens("");
    setEnabled(true);
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (rule: QuotaRule) => {
    setEditingRule(rule);
    setTargetType(rule.targetType === "user" || rule.targetType === "model" ? rule.targetType : "org");
    setTargetId(rule.targetId);
    setCustomTargetMode(false);
    setPeriod(rule.period);
    setMaxCostUsd(rule.maxCostUsd !== null && rule.maxCostUsd !== undefined ? String(rule.maxCostUsd) : "");
    setMaxTotalTokens(
      rule.maxTotalTokens !== null && rule.maxTotalTokens !== undefined ? String(rule.maxTotalTokens) : ""
    );
    setEnabled(rule.enabled);
    setFormError(null);
    setModalOpen(true);
  };

  const closeModal = () => {
    if (saving) return;
    setModalOpen(false);
    setEditingRule(null);
    setFormError(null);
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
    const nextTargetType: "org" | "user" | "model" =
      editingRule && editingRule.targetType !== "workspace"
        ? editingRule.targetType
        : targetType;
    const nextTargetId = editingRule
      ? editingRule.targetId
      : nextTargetType === "org"
        ? orgId
        : targetId.trim();
    if (!nextTargetId) {
      const msg = "请选择或填写配额目标对象";
      setFormError(msg);
      toast.error(msg);
      return;
    }
    const costText = maxCostUsd.trim();
    const tokensText = maxTotalTokens.trim();
    const parsedCost = costText ? Number(costText) : null;
    const parsedTokens = tokensText ? Number(tokensText) : null;
    if (parsedCost === null && parsedTokens === null) {
      const msg = "费用上限与 Token 上限至少需要填写一项";
      setFormError(msg);
      toast.error(msg);
      return;
    }
    if (parsedCost !== null && (!Number.isFinite(parsedCost) || parsedCost < 0)) {
      const msg = "费用上限必须为非负数字";
      setFormError(msg);
      toast.error(msg);
      return;
    }
    if (
      parsedTokens !== null &&
      (!Number.isFinite(parsedTokens) || !Number.isInteger(parsedTokens) || parsedTokens < 0)
    ) {
      const msg = "Token 上限必须为非负整数";
      setFormError(msg);
      toast.error(msg);
      return;
    }

    setFormError(null);
    setSaving(true);
    setError(null);
    try {
      const nextPeriod = editingRule ? editingRule.period : period;
      await client.upsertQuota({
        targetType: nextTargetType,
        targetId: nextTargetId,
        period: nextPeriod,
        maxCostUsd: parsedCost,
        maxTotalTokens: parsedTokens,
        enabled
      });
      await load();
      setModalOpen(false);
      setEditingRule(null);
      setFormError(null);
      toast.success(
        editingRule
          ? `已更新${formatQuotaTargetTypeLabel(nextTargetType)}${formatQuotaPeriodLabel(nextPeriod)}配额上限`
          : `已保存${formatQuotaTargetTypeLabel(nextTargetType)}${formatQuotaPeriodLabel(nextPeriod)}配额规则`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFormError(msg);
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

  const handleRangeChange = (nextRange: "today" | "7d" | "30d") => {
    setRange(nextRange);
    setLogsPage(1);
    void load(nextRange, billingFilter, 1, appliedLogsQuery, statusFilter);
  };

  return (
    <div className="space-y-4" data-testid="admin-quotas-usage-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-editorial text-xl font-semibold">配额与用量看板</h1>
        <div className="flex items-center gap-2">
          <SegmentedControl
            ariaLabel="配额与用量统计时间范围"
            testId="quotas-range-segmented"
            value={range}
            onChange={handleRangeChange}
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

      {dashboard && (() => {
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
            : undefined;
        const hasByok = dashboard.totals.personalByokTokens > 0;
        return (
          <div
            data-testid="quotas-usage-stats-grid"
            className={
              hasByok
                ? "grid grid-cols-2 gap-3 lg:grid-cols-4"
                : "grid grid-cols-1 gap-3 sm:grid-cols-3"
            }
          >
            <div data-testid="quotas-usage-requests-card">
              <StatCard
                label={nonBillableRequests > 0 ? "有效请求数" : "请求总数"}
                value={billableRequests}
                hint={requestsHint}
              />
            </div>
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
            {hasByok && (
              <StatCard
                label="历史 BYOK 统计"
                value={formatTokens(dashboard.totals.personalByokTokens)}
                hint={`历史参考: ${formatUsd(dashboard.totals.personalByokCostUsd)}`}
              />
            )}
          </div>
        );
      })()}

      <PanelCard
        title={quotas.length > 0 ? `配额规则 (${quotas.length})` : "配额规则"}
        actions={
          canWrite ? (
            <Button
              variant="primary"
              size="md"
              disabled={saving}
              aria-expanded={modalOpen}
              onClick={openCreateModal}
              data-testid="admin-quotas-add-btn"
              className="gap-1 px-3 py-1.5"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新增配额</span>
            </Button>
          ) : undefined
        }
      >
        {quotas.length === 0 ? (
          <div data-testid="admin-quotas-empty" className="py-3 text-xs text-fg-muted">
            暂未配置配额规则
          </div>
        ) : (
          <div className="slim-scroll overflow-x-auto">
            <table className="w-full text-left text-xs" data-testid="admin-quotas-table">
              <thead>
                <tr className="border-b border-subtle text-fg-muted">
                  <th className="py-2 pr-3 font-medium">目标对象</th>
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">周期</th>
                  <th className="whitespace-nowrap py-2 pr-3 text-right font-medium">费用上限</th>
                  <th className="whitespace-nowrap py-2 pr-3 text-right font-medium">Token 上限</th>
                  {canWrite && (
                    <th className="whitespace-nowrap py-2 text-right font-medium">操作</th>
                  )}
                </tr>
              </thead>
              <tbody>
                {quotas.map((q) => {
                  const targetDisplay = resolveQuotaTargetDisplay(q);
                  const busy = quotaBusy.isBusy(q.id);
                  return (
                    <tr
                      key={q.id}
                      data-testid={`admin-quota-row-${q.id}`}
                      className={`border-b border-subtle${q.enabled ? "" : " opacity-65"}`}
                    >
                      <td className="py-2.5 pr-3">
                        <div className="flex items-center gap-2">
                          <StatusBadge
                            tone={q.enabled ? "accent" : "neutral"}
                            label={formatQuotaTargetTypeLabel(q.targetType)}
                          />
                          <span className="font-medium text-fg" title={targetDisplay.title}>
                            {targetDisplay.primary}
                          </span>
                          {!q.enabled && <StatusBadge tone="neutral" label="已停用" />}
                        </div>
                      </td>
                      <td className="whitespace-nowrap py-2.5 pr-3">
                        <StatusBadge tone="neutral" label={formatQuotaPeriodLabel(q.period)} />
                      </td>
                      <td className="font-code whitespace-nowrap py-2.5 pr-3 text-right tabular-nums text-fg">
                        {q.maxCostUsd !== null && q.maxCostUsd !== undefined
                          ? formatUsd(q.maxCostUsd)
                          : "不限"}
                      </td>
                      <td className="font-code whitespace-nowrap py-2.5 pr-3 text-right tabular-nums text-fg-secondary">
                        {q.maxTotalTokens !== null && q.maxTotalTokens !== undefined
                          ? formatTokens(q.maxTotalTokens)
                          : "不限"}
                      </td>
                      {canWrite && (
                        <td className="whitespace-nowrap py-2.5 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap">
                            <Button
                              variant="secondary"
                              size="xs"
                              disabled={busy}
                              data-testid={`quota-edit-btn-${q.id}`}
                              aria-label={`编辑配额规则 ${targetDisplay.primary}（${formatQuotaPeriodLabel(q.period)}）`}
                              onClick={() => openEditModal(q)}
                              className="gap-1 whitespace-nowrap font-normal"
                            >
                              <Pencil className="h-3 w-3" />
                              <span>编辑</span>
                            </Button>
                            <InlineConfirmAction
                              confirming={confirmDeleteQuotaId === q.id}
                              busy={busy}
                              triggerAriaLabel={`删除配额规则 ${targetDisplay.primary}（${formatQuotaPeriodLabel(q.period)}）`}
                              triggerIcon={<Trash2 className="h-3.5 w-3.5" />}
                              triggerClassName="px-1.5"
                              confirmLabel="确认删除"
                              confirmAriaLabel={`确认删除配额规则 ${targetDisplay.primary}（${formatQuotaPeriodLabel(q.period)}）`}
                              confirmIcon={<Trash2 className="h-3 w-3" />}
                              testId={`quota-delete-confirm-${q.id}`}
                              onRequestConfirm={() => setConfirmDeleteQuotaId(q.id)}
                              onConfirm={() => void handleDeleteQuota(q.id)}
                              onCancel={() => setConfirmDeleteQuotaId(null)}
                            />
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>

      <PanelCard
        title={formatPaginatedTitle(`网关调用流水（${RANGE_LABELS[range]}）`, logsTotal)}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setAppliedLogsQuery(logsQuery);
            setLogsPage(1);
            void loadLogs(1, logsQuery, billingFilter, statusFilter, range);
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
                  setAppliedLogsQuery("");
                  setLogsPage(1);
                  void loadLogs(1, "", billingFilter, statusFilter, range);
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
              void loadLogs(1, appliedLogsQuery, next, statusFilter, range);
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
              void loadLogs(1, appliedLogsQuery, billingFilter, next, range);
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
                  <th className="whitespace-nowrap py-2 pr-3 text-right font-medium">Token (入/出)</th>
                  <th className="whitespace-nowrap py-2 pr-3 text-right font-medium">费用</th>
                  <th className="whitespace-nowrap py-2 text-right font-medium">状态</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((l) => {
                  const friendlyModelName =
                    modelLabelByKey.get(l.modelId) ?? modelLabelByKey.get(l.modelKey) ?? l.modelKey;
                  return (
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
                      <td className="py-2 pr-3">
                        <div
                          className="max-w-[200px] truncate text-xs font-medium text-fg"
                          title={l.modelKey}
                        >
                          {friendlyModelName}
                        </div>
                      </td>
                      <td className="font-code whitespace-nowrap py-2 pr-3 text-right text-[11px] tabular-nums">
                        {l.inputTokens} / {l.outputTokens}
                      </td>
                      <td className="font-code whitespace-nowrap py-2 pr-3 text-right text-[11px] tabular-nums">
                        {formatUsd(l.costUsd)}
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
          testId="usage-logs-pagination"
          page={logsPage}
          pageSize={LOGS_PAGE_SIZE}
          total={logsTotal}
          itemCount={logs.length}
          loading={loading || logsLoading}
          onPageChange={(nextPage) => {
            setLogsPage(nextPage);
            void loadLogs(nextPage, appliedLogsQuery, billingFilter, statusFilter, range);
          }}
        />
      </PanelCard>

      {canWrite && (
        <AdminModal
          open={modalOpen}
          data-testid="quota-editor-modal"
          title={editingRule ? "编辑配额规则" : "新增配额规则"}
          subtitle={
            editingRule
              ? `${formatQuotaTargetTypeLabel(editingRule.targetType)} · ${resolveQuotaTargetDisplay(editingRule).primary} · ${formatQuotaPeriodLabel(editingRule.period)}`
              : undefined
          }
          onClose={closeModal}
        >
          <form
            id="quota-create-form"
            onSubmit={(e) => void handleSaveQuota(e)}
            className="space-y-4"
            data-testid="quota-create-form"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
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
                  disabled={Boolean(editingRule)}
                  value={targetType}
                  onValueChange={(val) => handleTargetTypeChange(val as "org" | "user" | "model")}
                  options={[
                    { value: "org", label: "组织" },
                    { value: "user", label: "成员" },
                    { value: "model", label: "模型" }
                  ]}
                />
              </div>

              <div className="space-y-1">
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
                  disabled={Boolean(editingRule)}
                  value={period}
                  onValueChange={(val) => setPeriod(val as QuotaPeriod)}
                  options={[
                    { value: "monthly", label: "每月" },
                    { value: "daily", label: "每日" }
                  ]}
                />
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="quota-target-id"
                  className="block text-[11px] font-medium text-fg-secondary"
                >
                  目标对象
                </label>
                {!editingRule && customTargetMode && targetOptions.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setCustomTargetMode(false);
                      setTargetId(targetOptions[0]?.value ?? "");
                    }}
                    className="text-[11px] text-status-accent-fg underline-offset-2 hover:underline"
                  >
                    返回列表选择
                  </button>
                )}
              </div>
              {editingRule ? (
                <Input
                  id="quota-target-id"
                  type="text"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  disabled
                  value={resolveQuotaTargetDisplay(editingRule).primary}
                />
              ) : targetOptions.length > 0 && !customTargetMode ? (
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
                  options={[
                    ...targetOptions,
                    ...(targetType !== "org" ? [{ value: "__custom__", label: "手动输入 ID..." }] : [])
                  ]}
                />
              ) : (
                <Input
                  id="quota-target-id"
                  type="text"
                  surface="composer"
                  controlSize="md"
                  fullWidth
                  placeholder={targetPlaceholder}
                  value={targetId}
                  onChange={(e) => setTargetId(e.target.value)}
                  required
                  className="font-code"
                />
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  htmlFor="quota-max-cost-usd"
                  className="block text-[11px] font-medium text-fg-secondary"
                >
                  费用上限 (USD)
                </label>
                <div className="flex items-center rounded-xl border border-subtle bg-composer px-2.5 py-2">
                  <span className="font-code mr-1.5 text-xs text-fg-muted">$</span>
                  <input
                    id="quota-max-cost-usd"
                    type="number"
                    step="any"
                    min="0"
                    placeholder="例如 100（留空不限）"
                    value={maxCostUsd}
                    onChange={(e) => {
                      setMaxCostUsd(e.target.value);
                      if (formError) setFormError(null);
                    }}
                    className="font-code min-w-0 flex-1 bg-transparent text-xs outline-none"
                  />
                  <span className="font-code ml-1.5 shrink-0 text-[11px] font-medium text-fg-muted">
                    USD
                  </span>
                </div>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="quota-max-tokens"
                  className="block text-[11px] font-medium text-fg-secondary"
                >
                  Token 上限
                </label>
                <div className="flex items-center rounded-xl border border-subtle bg-composer px-2.5 py-2">
                  <input
                    id="quota-max-tokens"
                    type="number"
                    min="0"
                    placeholder="留空表示不限"
                    value={maxTotalTokens}
                    onChange={(e) => {
                      setMaxTotalTokens(e.target.value);
                      if (formError) setFormError(null);
                    }}
                    className="font-code min-w-0 flex-1 bg-transparent text-xs outline-none"
                  />
                  <span className="font-code ml-1.5 shrink-0 text-[11px] text-fg-muted">
                    Token
                  </span>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-2">
              <span className="text-xs font-medium text-fg">启用该配额规则</span>
              <Switch
                checked={enabled}
                onCheckedChange={setEnabled}
                aria-label="启用该配额规则"
                data-testid="quota-enabled-switch"
              />
            </div>

            {formError && (
              <div
                role="alert"
                data-testid="quota-form-error"
                className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger"
              >
                {formError}
              </div>
            )}

            <div className="flex justify-end gap-2 border-t border-subtle pt-3">
              <Button type="button" variant="secondary" size="md" onClick={closeModal} disabled={saving}>
                取消
              </Button>
              <Button type="submit" variant="primary" size="md" disabled={saving}>
                <span>{saving ? "保存中..." : editingRule ? "保存上限" : "确认新增"}</span>
              </Button>
            </div>
          </form>
        </AdminModal>
      )}
    </div>
  );
};
