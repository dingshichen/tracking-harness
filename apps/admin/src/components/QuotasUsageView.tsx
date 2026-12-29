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
  formatQuotaTargetTypeLabel,
  formatReasoningEffortLabel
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
const RANKING_DEFAULT_LIMIT = 10;

const RANGE_LABELS: Record<"today" | "7d" | "30d", string> = {
  today: "今日",
  "7d": "近 7 天",
  "30d": "近 30 天"
};

function formatLatencyMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  return `${Math.round(ms)} ms`;
}

function formatLogErrorSummary(log: Pick<UsageLogRecord, "status" | "errorCode" | "httpStatus">): string | null {
  if (log.status === "ok") return null;
  const parts: string[] = [];
  if (typeof log.httpStatus === "number" && log.httpStatus > 0) {
    parts.push(`HTTP ${log.httpStatus}`);
  }
  if (log.errorCode?.trim()) {
    parts.push(log.errorCode.trim());
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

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
  const [selectedUserFilter, setSelectedUserFilter] = useState<{ userId: string; label: string } | null>(null);
  const [selectedModelFilter, setSelectedModelFilter] = useState<{ modelKey: string; label: string } | null>(null);
  const [rankingDimension, setRankingDimension] = useState<"user" | "model">("user");
  const [rankingExpanded, setRankingExpanded] = useState(false);
  const lastResetVersionRef = useRef(resetVersion);
  const [logsPage, setLogsPage] = useState(1);
  const [logsTotal, setLogsTotal] = useState<number | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [dashboard, setDashboard] = useState<UsageDashboardStats | null>(null);
  const [logs, setLogs] = useState<UsageLogRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const toast = useAdminToast();
  const loadReqSeqRef = useRef(0);
  const logsReqSeqRef = useRef(0);

  useEffect(() => {
    if (resetVersion === lastResetVersionRef.current) return;
    lastResetVersionRef.current = resetVersion;
    setRange(initialRange);
    setBillingFilter("");
    setStatusFilter("");
    setSelectedUserFilter(null);
    setSelectedModelFilter(null);
    setLogsQuery(initialLogsQuery);
    setAppliedLogsQuery(initialLogsQuery);
    setLogsPage(1);
    void load(initialRange, "", 1, initialLogsQuery, "", "");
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
    nextRange: "today" | "7d" | "30d" = range,
    nextUserId = selectedUserFilter?.userId ?? ""
  ) => {
    const seq = ++logsReqSeqRef.current;
    setLogsLoading(true);
    setError(null);
    try {
      const logRows = await client.listUsageLogs({
        range: nextRange,
        limit: LOGS_PAGE_SIZE,
        offset: (nextPage - 1) * LOGS_PAGE_SIZE,
        ...(nextUserId ? { userId: nextUserId } : {}),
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
    nextStatus = statusFilter,
    nextUserId = selectedUserFilter?.userId ?? ""
  ) => {
    const loadSeq = ++loadReqSeqRef.current;
    const logsSeq = ++logsReqSeqRef.current;
    setLoading(true);
    setLogsLoading(true);
    setError(null);
    try {
      const [qList, dash, logRows, userList, modelList] = await Promise.all([
        client.listQuotas(),
        client.getUsageDashboard({ range: nextRange }),
        client.listUsageLogs({
          range: nextRange,
          limit: LOGS_PAGE_SIZE,
          offset: (nextPage - 1) * LOGS_PAGE_SIZE,
          ...(nextUserId ? { userId: nextUserId } : {}),
          ...(nextBilling ? { billingSource: nextBilling } : {}),
          ...(nextStatus ? { status: nextStatus } : {}),
          ...(nextQuery.trim() ? { query: nextQuery.trim() } : {})
        }),
        client.listUsers().catch(() => [] as OrgMemberSummary[]),
        client.listModels().catch(() => [] as ControlModelSummary[])
      ]);
      if (loadSeq === loadReqSeqRef.current) {
        setQuotas(qList);
        setDashboard(dash);
        setUsers(Array.isArray(userList) ? userList : []);
        setModels(Array.isArray(modelList) ? modelList : []);
      }
      if (logsSeq === logsReqSeqRef.current) {
        applyUsageLogsResult(logRows);
      }
    } catch (err) {
      if (loadSeq === loadReqSeqRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (loadSeq === loadReqSeqRef.current) {
        setLoading(false);
      }
      if (logsSeq === logsReqSeqRef.current) {
        setLogsLoading(false);
      }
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

  const userById = useMemo(() => {
    const map = new Map<string, OrgMemberSummary>();
    for (const u of users) {
      map.set(u.userId, u);
    }
    return map;
  }, [users]);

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
    void load(nextRange, billingFilter, 1, appliedLogsQuery, statusFilter, selectedUserFilter?.userId ?? "");
  };

  const handleSelectRankingUser = (userId: string, label: string) => {
    if (selectedUserFilter?.userId === userId) {
      setSelectedUserFilter(null);
      setLogsPage(1);
      void loadLogs(1, appliedLogsQuery, billingFilter, statusFilter, range, "");
      return;
    }
    let nextQuery = appliedLogsQuery;
    if (selectedModelFilter) {
      setSelectedModelFilter(null);
      setLogsQuery("");
      setAppliedLogsQuery("");
      nextQuery = "";
    }
    setSelectedUserFilter({ userId, label });
    setLogsPage(1);
    void loadLogs(1, nextQuery, billingFilter, statusFilter, range, userId);
  };

  const handleSelectRankingModel = (modelKey: string, label: string) => {
    if (selectedModelFilter?.modelKey === modelKey) {
      setSelectedModelFilter(null);
      setLogsQuery("");
      setAppliedLogsQuery("");
      setLogsPage(1);
      void loadLogs(1, "", billingFilter, statusFilter, range, selectedUserFilter?.userId ?? "");
      return;
    }
    setSelectedUserFilter(null);
    setSelectedModelFilter({ modelKey, label });
    setLogsQuery(modelKey);
    setAppliedLogsQuery(modelKey);
    setLogsPage(1);
    void loadLogs(1, modelKey, billingFilter, statusFilter, range, "");
  };

  const handleClearDrilldownFilter = () => {
    const hadModel = Boolean(selectedModelFilter);
    setSelectedUserFilter(null);
    setSelectedModelFilter(null);
    if (hadModel) {
      setLogsQuery("");
      setAppliedLogsQuery("");
    }
    setLogsPage(1);
    void loadLogs(1, hadModel ? "" : appliedLogsQuery, billingFilter, statusFilter, range, "");
  };

  return (
    <div className="space-y-4" data-testid="admin-quotas-usage-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-editorial text-xl font-semibold">配额与用量</h1>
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
        const hasOrgCost = dashboard.totals.orgCostUsd > 0;
        const orgSpendHint = hasByok
          ? `组织模型 ${formatTokens(dashboard.totals.orgTokens)} Token`
          : hasOrgCost && billableRequests > 0
            ? `组织模型 · 均价 ${formatUsd(dashboard.totals.orgCostUsd / billableRequests)} / 次`
            : "组织模型计费";
        return (
          <div
            data-testid="quotas-usage-stats-grid"
            className={
              hasByok
                ? "grid grid-cols-2 gap-3 lg:grid-cols-4"
                : "grid grid-cols-1 gap-3 sm:grid-cols-3"
            }
          >
            <StatCard
              data-testid="quotas-usage-requests-card"
              label={nonBillableRequests > 0 ? "有效请求数" : "请求总数"}
              value={billableRequests}
              hint={requestsHint}
            />
            <StatCard
              label="总消耗 Token"
              value={formatTokens(dashboard.totals.totalTokens)}
              hint={`输入 ${formatTokens(dashboard.totals.inputTokens)} / 输出 ${formatTokens(dashboard.totals.outputTokens)}`}
            />
            <StatCard
              data-testid="quotas-usage-org-spend-card"
              label="组织支出"
              value={formatUsd(dashboard.totals.orgCostUsd)}
              hint={orgSpendHint}
              tone={hasOrgCost ? "accent" : "default"}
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

      {dashboard && (dashboard.byUser.length > 0 || dashboard.byModel.length > 0) && (() => {
        const items = rankingDimension === "user" ? dashboard.byUser : dashboard.byModel;
        const maxTokens = items.reduce((max, item) => Math.max(max, item.totalTokens), 0);
        const visibleItems = rankingExpanded ? items : items.slice(0, RANKING_DEFAULT_LIMIT);
        return (
          <PanelCard
            data-testid="quotas-usage-ranking-card"
            title={`用量排行（${RANGE_LABELS[range]}）`}
            actions={
              <SegmentedControl
                size="xs"
                ariaLabel="切换用量排行维度"
                testId="quotas-ranking-dimension-segmented"
                value={rankingDimension}
                onChange={(next) => {
                  setRankingDimension(next);
                  setRankingExpanded(false);
                }}
                options={[
                  { value: "user", label: "按成员", testId: "quotas-ranking-tab-user" },
                  { value: "model", label: "按模型", testId: "quotas-ranking-tab-model" }
                ]}
              />
            }
          >
            {items.length === 0 ? (
              <div
                data-testid="quotas-ranking-empty"
                className="py-5 text-center text-xs text-fg-muted"
              >
                当前时间范围内暂无数据
              </div>
            ) : (
              <div>
                <div className="divide-y divide-subtle" data-testid="quotas-ranking-list">
                  {visibleItems.map((item, idx) => {
                    const matchedUser = rankingDimension === "user" ? userById.get(item.key) : undefined;
                    const primaryLabel =
                      rankingDimension === "user"
                        ? matchedUser?.displayName || item.label
                        : item.displayLabel || modelLabelByKey.get(item.key) || item.label;
                    const secondaryLabel =
                      rankingDimension === "user"
                        ? matchedUser?.email && matchedUser.email !== primaryLabel
                          ? matchedUser.email
                          : null
                        : item.providerName
                          ? `${item.providerName} · ${item.key}`
                          : item.key !== primaryLabel
                            ? item.key
                            : null;
                    const isSelected =
                      rankingDimension === "user"
                        ? selectedUserFilter?.userId === item.key
                        : selectedModelFilter?.modelKey === item.key;
                    const pct =
                      maxTokens > 0
                        ? Math.max(2, Math.round((item.totalTokens / maxTokens) * 100))
                        : 0;
                    return (
                      <button
                        key={`${rankingDimension}:${item.key}`}
                        type="button"
                        aria-pressed={isSelected}
                        data-active={isSelected ? "true" : "false"}
                        data-testid={`quotas-ranking-row-${rankingDimension}-${item.key}`}
                        onClick={() => {
                          if (rankingDimension === "user") {
                            handleSelectRankingUser(item.key, primaryLabel);
                          } else {
                            handleSelectRankingModel(item.key, primaryLabel);
                          }
                        }}
                        className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-xs transition ${
                          isSelected
                            ? "bg-accent-soft/50 text-fg"
                            : "hover:bg-hover/60"
                        }`}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <span className="font-code w-5 shrink-0 text-right text-[11px] tabular-nums text-fg-muted">
                            {idx + 1}
                          </span>
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex min-w-0 items-baseline gap-2">
                              <span
                                className={`truncate font-medium ${
                                  isSelected ? "text-accent" : "text-fg"
                                }`}
                                title={primaryLabel}
                              >
                                {primaryLabel}
                              </span>
                              {secondaryLabel && (
                                <span
                                  className="font-code truncate text-[11px] text-fg-muted"
                                  title={secondaryLabel}
                                >
                                  {secondaryLabel}
                                </span>
                              )}
                            </div>
                            <div className="h-1 w-full max-w-xs overflow-hidden rounded-full bg-sidebar">
                              <div
                                className={`h-full rounded-full ${
                                  isSelected ? "bg-accent" : "bg-accent/55"
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        </div>
                        <div className="font-code flex shrink-0 items-center gap-4 text-[11px] tabular-nums whitespace-nowrap">
                          <span className="text-fg" title={`${item.totalTokens.toLocaleString("zh-CN")} Token`}>
                            {formatTokens(item.totalTokens)}
                          </span>
                          <span className="w-14 text-right text-fg-secondary">
                            {item.requests} 次
                          </span>
                          <span className="w-16 text-right font-medium text-fg">
                            {formatUsd(item.costUsd)}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
                {items.length > RANKING_DEFAULT_LIMIT && (
                  <div className="mt-2 flex justify-end border-t border-subtle pt-2">
                    <Button
                      variant="secondary"
                      size="xs"
                      data-testid="quotas-ranking-toggle-expand"
                      onClick={() => setRankingExpanded((prev) => !prev)}
                      className="font-normal"
                    >
                      {rankingExpanded ? "收起排行" : `展开全部 ${items.length} 项`}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </PanelCard>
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
                      data-enabled={q.enabled ? "true" : "false"}
                      className={`border-b border-subtle last:border-b-0 hover:bg-hover/40 transition-colors${q.enabled ? "" : " bg-sidebar/40 opacity-65"}`}
                    >
                      <td className="py-2.5 pr-3">
                        <div className="flex items-center gap-2">
                          <StatusBadge
                            tone={q.enabled ? "accent" : "neutral"}
                            label={formatQuotaTargetTypeLabel(q.targetType)}
                          />
                          <span
                            className={`font-medium ${q.enabled ? "text-fg" : "text-fg-muted"}`}
                            title={targetDisplay.title}
                          >
                            {targetDisplay.primary}
                          </span>
                          {!q.enabled && <StatusBadge tone="neutral" label="已停用" />}
                        </div>
                      </td>
                      <td className="whitespace-nowrap py-2.5 pr-3">
                        <StatusBadge tone="neutral" label={formatQuotaPeriodLabel(q.period)} />
                      </td>
                      <td
                        className={`font-code whitespace-nowrap py-2.5 pr-3 text-right tabular-nums ${
                          q.enabled ? "text-fg" : "text-fg-muted"
                        }`}
                      >
                        {q.maxCostUsd !== null && q.maxCostUsd !== undefined
                          ? formatUsd(q.maxCostUsd)
                          : "不限"}
                      </td>
                      <td
                        className={`font-code whitespace-nowrap py-2.5 pr-3 text-right tabular-nums ${
                          q.enabled ? "text-fg-secondary" : "text-fg-muted"
                        }`}
                      >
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
            if (selectedModelFilter && logsQuery.trim() !== selectedModelFilter.modelKey) {
              setSelectedModelFilter(null);
            }
            setAppliedLogsQuery(logsQuery);
            setLogsPage(1);
            void loadLogs(1, logsQuery, billingFilter, statusFilter, range, selectedUserFilter?.userId ?? "");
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
                  setSelectedModelFilter(null);
                  setLogsPage(1);
                  void loadLogs(1, "", billingFilter, statusFilter, range, selectedUserFilter?.userId ?? "");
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
              void loadLogs(1, appliedLogsQuery, next, statusFilter, range, selectedUserFilter?.userId ?? "");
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
              void loadLogs(1, appliedLogsQuery, billingFilter, next, range, selectedUserFilter?.userId ?? "");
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

        {(selectedUserFilter || selectedModelFilter) && (
          <div
            data-testid="usage-logs-active-filter-bar"
            className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-1.5 text-xs"
          >
            <div className="flex flex-wrap items-center gap-1.5 text-fg-secondary">
              <span>当前下钻筛选：</span>
              <span className="font-medium text-fg">
                {selectedUserFilter
                  ? `成员 · ${selectedUserFilter.label}`
                  : `模型 · ${selectedModelFilter!.label}`}
              </span>
            </div>
            <Button
              variant="secondary"
              size="xs"
              data-testid="usage-logs-clear-drilldown-btn"
              onClick={handleClearDrilldownFilter}
              className="gap-1 whitespace-nowrap font-normal"
            >
              <X className="h-3 w-3" />
              <span>清除筛选</span>
            </Button>
          </div>
        )}

        {(loading || logsLoading) && logs.length === 0 ? (
          <div
            data-testid="usage-logs-loading-state"
            className="py-6 text-center text-xs text-fg-muted"
          >
            加载中...
          </div>
        ) : logs.length === 0 ? (
          <TableEmptyState
            testId="usage-logs-empty-state"
            isFiltered={Boolean(
              appliedLogsQuery.trim() ||
                billingFilter ||
                statusFilter ||
                selectedUserFilter ||
                selectedModelFilter
            )}
            emptyMessage="当前时段暂无调用流水"
            onResetFilters={() => {
              setLogsQuery("");
              setAppliedLogsQuery("");
              setBillingFilter("");
              setStatusFilter("");
              setSelectedUserFilter(null);
              setSelectedModelFilter(null);
              setLogsPage(1);
              void loadLogs(1, "", "", "", range, "");
            }}
          />
        ) : (
          <div
            className={`slim-scroll overflow-x-auto transition-opacity ${
              logsLoading ? "opacity-60" : ""
            }`}
          >
            <table className="w-full text-left text-xs" data-testid="usage-logs-table">
              <thead>
                <tr className="text-fg-muted border-b border-subtle">
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">时间</th>
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">用户</th>
                  <th className="whitespace-nowrap py-2 pr-3 font-medium">来源</th>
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
                  const friendlyModelName =
                    modelLabelByKey.get(l.modelId) ?? modelLabelByKey.get(l.modelKey) ?? l.modelKey;
                  const errorSummary = formatLogErrorSummary(l);
                  const rawEffort = l.reasoningEffort;
                  const effortLabel = rawEffort ? formatReasoningEffortLabel(rawEffort) : "—";
                  const displayReasoningEffort = rawEffort && effortLabel === rawEffort ? "—" : effortLabel;
                  return (
                    <tr
                      key={l.id}
                      data-testid={`usage-log-row-${l.id}`}
                      className="border-b border-subtle last:border-b-0 hover:bg-hover/40 transition-colors"
                    >
                      <td className="whitespace-nowrap py-2 pr-3 text-[11px] tabular-nums">{formatDateTime(l.createdAt)}</td>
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
                      <td className="whitespace-nowrap py-2 pr-3 text-[11px] text-fg-secondary">
                        {displayReasoningEffort}
                      </td>
                      <td
                        className="font-code whitespace-nowrap py-2 pr-3 text-right text-[11px] tabular-nums"
                        title={`输入 ${l.inputTokens.toLocaleString("zh-CN")} / 输出 ${l.outputTokens.toLocaleString("zh-CN")}`}
                      >
                        {formatTokens(l.inputTokens)} / {formatTokens(l.outputTokens)}
                      </td>
                      <td className="font-code whitespace-nowrap py-2 pr-3 text-right text-[11px] tabular-nums">
                        {formatUsd(l.costUsd)}
                      </td>
                      <td className="font-code whitespace-nowrap py-2 pr-3 text-right text-[11px] tabular-nums text-fg-secondary">
                        {formatLatencyMs(l.latencyMs)}
                      </td>
                      <td className="whitespace-nowrap py-2 text-right">
                        <div className="flex flex-col items-end gap-0.5">
                          <StatusBadge
                            tone={l.status === "ok" ? "success" : l.status === "quota_rejected" ? "warn" : "danger"}
                            label={formatLlmLogStatusLabel(l.status)}
                          />
                          {errorSummary && (
                            <span
                              data-testid={`usage-log-error-${l.id}`}
                              title={errorSummary}
                              className={`font-code max-w-[200px] truncate text-[10px] ${
                                l.status === "quota_rejected" ? "text-status-warn-fg" : "text-danger"
                              }`}
                            >
                              {errorSummary}
                            </span>
                          )}
                        </div>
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
            void loadLogs(nextPage, appliedLogsQuery, billingFilter, statusFilter, range, selectedUserFilter?.userId ?? "");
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
                <div className="relative">
                  <span
                    aria-hidden="true"
                    className="pointer-events-none font-code absolute left-3 top-1/2 -translate-y-1/2 text-xs text-fg-muted"
                  >
                    $
                  </span>
                  <Input
                    id="quota-max-cost-usd"
                    type="number"
                    step="any"
                    min="0"
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    placeholder="例如 100（留空不限）"
                    value={maxCostUsd}
                    onChange={(e) => {
                      setMaxCostUsd(e.target.value);
                      if (formError) setFormError(null);
                    }}
                    className="font-code pl-7 pr-12"
                  />
                  <span
                    aria-hidden="true"
                    className="pointer-events-none font-code absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-fg-muted"
                  >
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
                <div className="relative">
                  <Input
                    id="quota-max-tokens"
                    type="number"
                    min="0"
                    surface="composer"
                    controlSize="md"
                    fullWidth
                    placeholder="留空表示不限"
                    value={maxTotalTokens}
                    onChange={(e) => {
                      setMaxTotalTokens(e.target.value);
                      if (formError) setFormError(null);
                    }}
                    className="font-code pr-14"
                  />
                  <span
                    aria-hidden="true"
                    className="pointer-events-none font-code absolute right-3 top-1/2 -translate-y-1/2 text-[11px] text-fg-muted"
                  >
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
