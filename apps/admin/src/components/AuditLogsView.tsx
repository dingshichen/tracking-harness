import React, { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Code2, Copy, RefreshCw, X } from "lucide-react";
import type { AuditLogRecord } from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, Input, Select } from "@tracking-harness/ui/primitives";
import {
  AUDIT_ACTION_CATEGORIES,
  formatAuditActionLabel,
  formatAuditDetailKeyLabel,
  formatAuditDetailValue,
  formatAuditResultLabel,
  formatAuditTargetTypeLabel
} from "../utils/labels.js";
import {
  PanelCard,
  SegmentedControl,
  StatusBadge,
  TableEmptyState,
  TablePagination,
  formatDateTime,
  formatPaginatedTitle,
  normalizePaginatedResult
} from "./AdminPrimitives.js";
import { useAdminToast } from "./AdminToast.js";

const AUDIT_PAGE_SIZE = 20;

type AuditTimeRange = "all" | "today" | "7d" | "30d";

const EXTRA_TARGET_TYPE_LABELS: Record<string, string> = {
  cloud_session: "云端会话",
  group: "群聊",
  user_dm: "成员私聊",
  cloud_connection: "云端连接",
  mcp_oauth: "MCP 授权",
  bot_sandbox: "Bot 沙箱",
  bot_router: "Bot 调度器",
  org_member: "组织成员"
};

const KNOWN_AUDIT_ACTION_CODES: string[] = [
  "auth.bootstrap",
  "auth.login",
  "auth.logout",
  "auth.refresh",
  "auth.refresh.reuse_detected",
  "auth.sso.authorize",
  "auth.sso.exchange",
  "auth.session.revoke",
  "auth.session.revoke_all",
  "auth.session.revoke_org",
  "user.create",
  "user.update",
  "user.profile.update",
  "user.password.change",
  "org.update",
  "organization.policy.update",
  "organization.update",
  "provider.org.create",
  "provider.org.update",
  "provider.org.delete",
  "provider.personal.create",
  "provider.personal.update",
  "provider.personal.delete",
  "admin.providers.create",
  "admin.providers.update",
  "admin.providers.delete",
  "model.org.upsert",
  "model.org.delete",
  "model.personal.upsert",
  "model.personal.delete",
  "admin.models.upsert",
  "admin.models.delete",
  "model_catalog.sync",
  "quota.upsert",
  "quota.delete",
  "llm.invoke",
  "web_tool.config.update",
  "web_tool.provider.create",
  "web_tool.provider.update",
  "web_tool.provider.delete",
  "web_tool.provider.check",
  "mcp_catalog.create",
  "mcp_catalog.update",
  "mcp_catalog.delete",
  "mcp_oauth.start",
  "mcp_oauth.complete",
  "mcp_oauth.refresh",
  "mcp_oauth.revoke",
  "bot.create",
  "bot.update",
  "bot.delete",
  "bot.enable",
  "bot.disable",
  "bot.runtime.inspect",
  "bot.ticket.inspect",
  "bot.deliverable.preview",
  "bot.deliverable.download",
  "bot.ticket.stop",
  "bot.ticket.retry",
  "bot.effect.retry",
  "bot.effect.discard",
  "bot.sandbox.stop",
  "bot.sandbox.restart",
  "bot.router.stop",
  "user_dm.create",
  "user_dm.delete_history",
  "group.create",
  "group.delete",
  "workspace.create",
  "workspace.rename",
  "workspace.delete",
  "sandbox.stop",
  "sandbox.restart",
  "sandbox.rollout.start",
  "session_space.wake",
  "session_space.stop",
  "session_space.restart",
  "session_space.delete",
  "session_space.upgrade",
  "session_space.auto_stop",
  "session_space.purge_expired",
  "session.ephemeral.create",
  "session.ephemeral.auto_cleanup",
  "session.control.takeover",
  "session.takeover.resolve",
  "cloud_session.deeplink.denied",
  "vnc.takeover.connect",
  "browser.profile.clear",
  "browser.takeover.open",
  "browser.takeover.close",
  "browser.slot.force_release",
  "browser.pool.reap",
  "runtime.session_space.inspect",
  "runtime.workspace.inspect",
  "runtime.session.inspect",
  "runtime.session.abort",
  "runtime.session.archive",
  "runtime.session.delete",
  "routine.rotate_secret",
  "share.create",
  "share.view",
  "share.revoke",
  "cloud_connection.oauth.start",
  "cloud_connection.oauth.complete",
  "cloud_connection.pat.connect",
  "cloud_connection.disconnect"
];

const AUDIT_REASON_SUMMARY_MAP: Record<string, string> = {
  webhook_disabled: "未启用 Webhook",
  forbidden: "权限不足",
  unauthorized: "未授权",
  quota_exceeded: "配额超限",
  invalid_credentials: "凭据无效",
  not_found: "对象不存在"
};

function formatTargetTypeDisplay(targetType: string): string {
  const mapped = formatAuditTargetTypeLabel(targetType);
  if (mapped !== targetType) return mapped;
  const extra = EXTRA_TARGET_TYPE_LABELS[targetType];
  if (extra) return extra;
  return /^[a-z0-9_.:-]+$/i.test(targetType) ? "资源对象" : targetType;
}

function matchAuditActionCodesByKeyword(keyword: string): string[] {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return [];
  const matched: string[] = [];
  for (const code of KNOWN_AUDIT_ACTION_CODES) {
    const label = formatAuditActionLabel(code).toLowerCase();
    if (label.includes(kw)) {
      matched.push(code);
    }
  }
  return matched;
}

function resolveAuditTimeBounds(range: AuditTimeRange): { from?: string; to?: string } {
  if (range === "all") return {};
  const now = new Date();
  if (range === "today") {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    return { from: start.toISOString(), to: now.toISOString() };
  }
  const days = range === "7d" ? 7 : 30;
  const start = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return { from: start.toISOString(), to: now.toISOString() };
}

function summarizeAuditDetail(detail: Record<string, unknown>): string {
  const keys = Object.keys(detail);
  if (keys.length === 0) return "";
  if (Array.isArray(detail.changedFields) && detail.changedFields.length > 0) {
    return `${detail.changedFields.length} 项字段变更`;
  }
  if (typeof detail.reason === "string" && detail.reason.trim()) {
    const raw = detail.reason.trim();
    if (AUDIT_REASON_SUMMARY_MAP[raw]) {
      return AUDIT_REASON_SUMMARY_MAP[raw];
    }
    if (!/^[a-z0-9_.-]+$/i.test(raw)) {
      return raw.slice(0, 24);
    }
  }
  if (typeof detail.error === "string" && detail.error.trim()) {
    const raw = detail.error.trim();
    if (!/^[a-z0-9_.-]+$/i.test(raw)) {
      return raw.slice(0, 24);
    }
  }
  return `${keys.length} 项详情`;
}

async function copyAuditJsonWithFallback(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // 剪贴板受限时回退至 execCommand
    }
  }
  if (typeof document !== "undefined" && typeof document.execCommand === "function") {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    try {
      textarea.focus();
      textarea.select();
      const ok = document.execCommand("copy");
      if (ok) return;
    } finally {
      document.body.removeChild(textarea);
    }
  }
  throw new Error("当前浏览器环境不支持自动复制，请手动选择复制");
}

/**
 * 不可篡改审计日志检索视图（只读，禁止前端或接口删除与修改）：支持中文动作/邮箱/目标 ID 检索、时间范围筛选与取证 JSON 一键复制。
 * @author ding.shichen
 */
export const AuditLogsView: React.FC<{ client: AdminControlCenterClient }> = ({ client }) => {
  const [logs, setLogs] = useState<AuditLogRecord[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [searchInput, setSearchInput] = useState("");
  const [appliedSearchQuery, setAppliedSearchQuery] = useState("");
  const [resultFilter, setResultFilter] = useState<"" | "success" | "denied" | "failed">("");
  const [timeRange, setTimeRange] = useState<AuditTimeRange>("all");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [rawJsonOpenIds, setRawJsonOpenIds] = useState<Record<string, boolean>>({});
  const [copiedJsonId, setCopiedJsonId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const copiedTimerRef = useRef<number | null>(null);
  const toast = useAdminToast();

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const resetDetailExpansion = () => {
    setExpandedIds({});
    setRawJsonOpenIds({});
    setCopiedJsonId(null);
  };

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleCopyAuditJson = async (id: string, jsonText: string) => {
    try {
      await copyAuditJsonWithFallback(jsonText);
      setCopiedJsonId(id);
      toast.success("已复制审计 JSON");
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedJsonId((prev) => (prev === id ? null : prev));
      }, 2000);
    } catch {
      toast.error("复制审计 JSON 失败，请手动复制");
    }
  };

  const load = async (
    nextPage = page,
    nextQuery = appliedSearchQuery,
    nextResult = resultFilter,
    nextCategory = categoryFilter,
    nextTimeRange = timeRange
  ) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    const cat = AUDIT_ACTION_CATEGORIES.find((c) => c.id === nextCategory);
    const actionPrefixes = cat && cat.prefixes.length > 0 ? cat.prefixes : undefined;
    const trimmedQuery = nextQuery.trim();
    const matchedActions = trimmedQuery ? matchAuditActionCodesByKeyword(trimmedQuery) : [];
    const timeBounds = resolveAuditTimeBounds(nextTimeRange);
    try {
      const res = await client.listAuditLogs({
        query: trimmedQuery || undefined,
        ...(matchedActions.length > 0 ? { actions: matchedActions } : {}),
        ...(actionPrefixes ? { actionPrefixes } : {}),
        result: nextResult || undefined,
        ...(timeBounds.from ? { from: timeBounds.from } : {}),
        ...(timeBounds.to ? { to: timeBounds.to } : {}),
        limit: AUDIT_PAGE_SIZE,
        offset: (nextPage - 1) * AUDIT_PAGE_SIZE
      });
      if (seq !== reqSeqRef.current) return;
      const normalized = normalizePaginatedResult(res);
      setLogs(normalized.items);
      setTotal(normalized.total);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="space-y-4" data-testid="admin-audit-logs-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-editorial text-xl font-semibold">审计日志</h1>
        <Button
          variant="secondary"
          size="md"
          disabled={loading}
          onClick={() => void load()}
          className="px-3 py-1.5 font-normal"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>刷新</span>
        </Button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      <PanelCard title={formatPaginatedTitle("审计事件流", total)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setAppliedSearchQuery(searchInput);
            setPage(1);
            resetDetailExpansion();
            void load(1, searchInput, resultFilter, categoryFilter, timeRange);
          }}
          className="mb-3 flex flex-wrap items-center gap-2"
        >
          <Select
            aria-label="按动作分类过滤审计日志"
            data-testid="audit-category-filter"
            surface="composer"
            controlSize="md"
            alignWidth="content"
            value={categoryFilter}
            onValueChange={(val) => {
              setCategoryFilter(val);
              setPage(1);
              resetDetailExpansion();
              void load(1, appliedSearchQuery, resultFilter, val, timeRange);
            }}
            options={AUDIT_ACTION_CATEGORIES.map((c) => ({
              value: c.id,
              label: c.label
            }))}
          />
          <div className="relative w-64 max-w-full sm:w-72">
            <Input
              type="text"
              aria-label="搜索审计日志"
              placeholder="搜索动作、操作者邮箱或目标 ID"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              surface="composer"
              controlSize="md"
              fullWidth
              className={`pl-3 ${searchInput ? "pr-7" : "pr-3"}`}
            />
            {searchInput && (
              <button
                type="button"
                data-testid="audit-action-filter-clear"
                aria-label="清空搜索条件"
                title="清空"
                onClick={() => {
                  setSearchInput("");
                  setAppliedSearchQuery("");
                  setPage(1);
                  resetDetailExpansion();
                  void load(1, "", resultFilter, categoryFilter, timeRange);
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <Select
            aria-label="按结果过滤审计日志"
            surface="composer"
            value={resultFilter}
            onChange={(e) => {
              const val = e.target.value as "" | "success" | "denied" | "failed";
              setResultFilter(val);
              setPage(1);
              resetDetailExpansion();
              void load(1, appliedSearchQuery, val, categoryFilter, timeRange);
            }}
            controlSize="md"
            className="px-2.5"
          >
            <option value="">全部结果</option>
            <option value="success">成功</option>
            <option value="denied">已拒绝</option>
            <option value="failed">失败</option>
          </Select>
          <SegmentedControl<AuditTimeRange>
            size="sm"
            testId="audit-time-range-filter"
            ariaLabel="按时间范围过滤审计日志"
            value={timeRange}
            onChange={(nextRange) => {
              setTimeRange(nextRange);
              setPage(1);
              resetDetailExpansion();
              void load(1, appliedSearchQuery, resultFilter, categoryFilter, nextRange);
            }}
            options={[
              { value: "all", label: "全部" },
              { value: "today", label: "今日" },
              { value: "7d", label: "近 7 天" },
              { value: "30d", label: "近 30 天" }
            ]}
          />
          <Button type="submit" variant="secondary" size="md" className="px-3 py-1.5 font-normal">
            查询
          </Button>
        </form>

        {loading && logs.length === 0 ? (
          <div
            data-testid="audit-logs-loading"
            role="status"
            className="flex items-center justify-center gap-2 py-8 text-xs text-fg-muted"
          >
            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
            <span>正在加载审计日志...</span>
          </div>
        ) : logs.length === 0 ? (
          <TableEmptyState
            testId="audit-logs-empty-state"
            isFiltered={Boolean(
              appliedSearchQuery.trim() || resultFilter || categoryFilter !== "all" || timeRange !== "all"
            )}
            emptyMessage="暂无审计日志"
            onResetFilters={() => {
              setSearchInput("");
              setAppliedSearchQuery("");
              setResultFilter("");
              setCategoryFilter("all");
              setTimeRange("all");
              setPage(1);
              resetDetailExpansion();
              void load(1, "", "", "all", "all");
            }}
          />
        ) : (
          <div className="slim-scroll overflow-x-auto" data-testid="audit-logs-table-container">
            <table className="w-full table-fixed text-left text-xs">
              <colgroup>
                <col className="w-[128px] xl:w-[152px]" />
                <col className="w-[116px] xl:w-[172px]" />
                <col />
                <col className="w-[24%] xl:w-[22%]" />
                <col className="w-[62px] xl:w-[74px]" />
                <col className="w-[96px] xl:w-[126px]" />
              </colgroup>
              <thead>
                <tr className="text-fg-muted border-b border-subtle">
                  <th className="whitespace-nowrap py-2 pr-2 font-medium xl:pr-3">时间</th>
                  <th className="whitespace-nowrap py-2 pr-2 font-medium xl:pr-3">操作者</th>
                  <th className="whitespace-nowrap py-2 pr-2 font-medium xl:pr-3">动作</th>
                  <th className="whitespace-nowrap py-2 pr-2 font-medium xl:pr-3">目标对象</th>
                  <th className="whitespace-nowrap py-2 pr-2 font-medium xl:pr-3">结果</th>
                  <th className="whitespace-nowrap py-2 text-right font-medium">摘要详情</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((row) => {
                  const actorText = row.actorEmail || row.actorUserId || "系统";
                  const actionLabel = formatAuditActionLabel(row.action);
                  const targetTypeLabel = formatTargetTypeDisplay(row.targetType);
                  const fullTargetDisplayText = row.targetId
                    ? `${targetTypeLabel} ${row.targetId}`
                    : targetTypeLabel;
                  const targetIdDisplay = row.targetId ?? "";
                  const detailObj = row.detailJson ?? {};
                  const detailEntries = Object.entries(detailObj);
                  const hasDetail = detailEntries.length > 0;
                  const summaryLabel = hasDetail ? summarizeAuditDetail(detailObj) : "查看详情";
                  const rawAuditPayload = {
                    id: row.id,
                    action: row.action,
                    targetType: row.targetType,
                    targetId: row.targetId ?? null,
                    actorUserId: row.actorUserId ?? null,
                    actorEmail: row.actorEmail ?? null,
                    result: row.result,
                    sourceIp: row.sourceIp ?? null,
                    createdAt: row.createdAt,
                    detail: detailObj
                  };
                  const prettyJson = JSON.stringify(rawAuditPayload, null, 2);
                  const isExpanded = Boolean(expandedIds[row.id]);
                  const isRawJsonOpen = Boolean(rawJsonOpenIds[row.id]);
                  const isCopied = copiedJsonId === row.id;

                  return (
                    <React.Fragment key={row.id}>
                      <tr
                        className={`hover:bg-hover/40 transition-colors ${
                          isExpanded ? "" : "border-b border-subtle last:border-b-0"
                        }`}
                      >
                        <td className="whitespace-nowrap py-2.5 pr-2 text-[11px] tabular-nums text-fg-secondary xl:pr-3">
                          {formatDateTime(row.createdAt)}
                        </td>
                        <td className="py-2.5 pr-2 xl:pr-3">
                          <div
                            className="font-code w-full truncate text-[11px]"
                            title={actorText}
                          >
                            {actorText}
                          </div>
                        </td>
                        <td className="py-2.5 pr-2 xl:pr-3">
                          <div
                            className="w-full truncate font-medium text-fg"
                            title={actionLabel}
                          >
                            {actionLabel}
                          </div>
                        </td>
                        <td className="py-2.5 pr-2 xl:pr-3">
                          <div
                            className="flex w-full min-w-0 items-center gap-1"
                            title={fullTargetDisplayText}
                          >
                            <span className="shrink-0 whitespace-nowrap text-fg-secondary">
                              {targetTypeLabel}
                            </span>
                            {targetIdDisplay && (
                              <span className="font-code min-w-0 truncate text-[11px] text-fg-muted">
                                {targetIdDisplay}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-2 xl:pr-3">
                          {row.result === "success" ? (
                            <span
                              data-audit-result="success"
                              className="inline-flex items-center gap-1.5 text-[11px] text-fg-muted"
                            >
                              <span
                                aria-hidden="true"
                                className="h-1.5 w-1.5 shrink-0 rounded-full bg-status-success-fg/60"
                              />
                              <span>{formatAuditResultLabel(row.result)}</span>
                            </span>
                          ) : (
                            <StatusBadge
                              tone={row.result === "denied" ? "warn" : "danger"}
                              label={formatAuditResultLabel(row.result)}
                            />
                          )}
                        </td>
                        <td className="whitespace-nowrap py-2.5 text-right">
                          <Button
                            type="button"
                            variant="secondary"
                            size="xs"
                            data-testid={`audit-detail-toggle-${row.id}`}
                            aria-expanded={isExpanded}
                            aria-label={`查看审计详情 ${actionLabel} ${row.id.slice(0, 8)}`}
                            onClick={() => toggleExpanded(row.id)}
                            className="max-w-full gap-1 whitespace-nowrap font-normal"
                          >
                            <span className="min-w-0 truncate">
                              {summaryLabel}
                            </span>
                            {isExpanded ? (
                              <ChevronDown className="h-3 w-3 shrink-0" />
                            ) : (
                              <ChevronRight className="h-3 w-3 shrink-0" />
                            )}
                          </Button>
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr
                          data-testid={`audit-detail-row-${row.id}`}
                          className="border-b border-subtle bg-sidebar/45"
                        >
                          <td colSpan={6} className="px-3 py-3">
                            <div className="space-y-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-muted">
                                <span className="font-medium text-fg">{actionLabel}</span>
                                <span className="font-code">
                                  对象：{fullTargetDisplayText}
                                  {row.sourceIp ? ` · IP: ${row.sourceIp}` : ""}
                                </span>
                              </div>

                              {hasDetail && (
                                <dl
                                  data-testid={`audit-detail-kv-${row.id}`}
                                  className="grid grid-cols-1 gap-x-6 gap-y-2 border-t border-subtle pt-2.5 sm:grid-cols-2 lg:grid-cols-3"
                                >
                                  {detailEntries.map(([key, val]) => (
                                    <div key={key} className="min-w-0">
                                      <dt className="text-[11px] text-fg-muted">
                                        {formatAuditDetailKeyLabel(key)}
                                      </dt>
                                      <dd className="font-code mt-0.5 break-all text-[11px] text-fg">
                                        {formatAuditDetailValue(key, val, row.action)}
                                      </dd>
                                    </div>
                                  ))}
                                </dl>
                              )}

                              <div className="border-t border-subtle pt-2">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    data-testid={`audit-detail-raw-toggle-${row.id}`}
                                    aria-expanded={isRawJsonOpen}
                                    onClick={() =>
                                      setRawJsonOpenIds((prev) => ({ ...prev, [row.id]: !prev[row.id] }))
                                    }
                                    className="gap-1 px-1.5 font-normal text-fg-muted hover:text-fg"
                                  >
                                    <Code2 className="h-3 w-3" />
                                    <span>{isRawJsonOpen ? "收起原始 JSON" : "查看原始 JSON"}</span>
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="xs"
                                    data-testid={`audit-detail-copy-json-${row.id}`}
                                    aria-label={`复制审计记录 ${row.id.slice(0, 8)} 的 JSON`}
                                    onClick={() => void handleCopyAuditJson(row.id, prettyJson)}
                                    className="gap-1 whitespace-nowrap font-normal"
                                  >
                                    {isCopied ? (
                                      <Check className="h-3 w-3 text-accent" />
                                    ) : (
                                      <Copy className="h-3 w-3" />
                                    )}
                                    <span>{isCopied ? "已复制" : "复制 JSON"}</span>
                                  </Button>
                                </div>
                                {isRawJsonOpen && (
                                  <pre
                                    data-testid={`audit-detail-raw-json-${row.id}`}
                                    className="slim-scroll font-code mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-all border-t border-subtle pt-2 text-[11px] leading-relaxed text-fg-secondary"
                                  >
                                    {prettyJson}
                                  </pre>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <TablePagination
          testId="audit-logs-pagination"
          page={page}
          pageSize={AUDIT_PAGE_SIZE}
          total={total}
          itemCount={logs.length}
          loading={loading}
          onPageChange={(nextPage) => {
            setPage(nextPage);
            resetDetailExpansion();
            void load(nextPage, appliedSearchQuery, resultFilter, categoryFilter, timeRange);
          }}
        />
      </PanelCard>
    </div>
  );
};
