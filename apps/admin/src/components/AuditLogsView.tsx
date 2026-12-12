import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Code2, RefreshCw, X } from "lucide-react";
import type { AuditLogRecord } from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, Input, Select } from "@tracking-harness/ui/primitives";
import {
  AUDIT_ACTION_CATEGORIES,
  formatAuditActionLabel,
  formatAuditDetailKeyLabel,
  formatAuditResultLabel,
  formatAuditTargetTypeLabel
} from "../utils/labels.js";
import {
  PanelCard,
  StatusBadge,
  TableEmptyState,
  TablePagination,
  formatDateTime,
  formatPaginatedTitle,
  normalizePaginatedResult
} from "./AdminPrimitives.js";

const AUDIT_PAGE_SIZE = 20;

function formatDetailValue(val: unknown): string {
  if (val === null || val === undefined) return "—";
  if (typeof val === "boolean") return val ? "是" : "否";
  if (typeof val === "string" || typeof val === "number") return String(val);
  if (Array.isArray(val)) {
    return val.map((item) => (typeof item === "object" ? JSON.stringify(item) : String(item))).join("、");
  }
  return JSON.stringify(val);
}

const AUDIT_REASON_SUMMARY_MAP: Record<string, string> = {
  webhook_disabled: "未启用 Webhook",
  forbidden: "权限不足",
  unauthorized: "未授权",
  quota_exceeded: "配额超限",
  invalid_credentials: "凭据无效",
  not_found: "对象不存在"
};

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

/**
 * 不可篡改审计日志检索视图（只读，禁止前端或接口删除与修改）：支持中文动作名、动作分类筛选与结构化详情展开。
 * @author ding.shichen
 */
export const AuditLogsView: React.FC<{ client: AdminControlCenterClient }> = ({ client }) => {
  const [logs, setLogs] = useState<AuditLogRecord[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [actionFilter, setActionFilter] = useState("");
  const [resultFilter, setResultFilter] = useState<"" | "success" | "denied" | "failed">("");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [rawJsonOpenIds, setRawJsonOpenIds] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const load = async (
    nextPage = page,
    nextAction = actionFilter,
    nextResult = resultFilter,
    nextCategory = categoryFilter
  ) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    const cat = AUDIT_ACTION_CATEGORIES.find((c) => c.id === nextCategory);
    const actionPrefixes = cat && cat.prefixes.length > 0 ? cat.prefixes : undefined;
    try {
      const res = await client.listAuditLogs({
        action: nextAction.trim() || undefined,
        ...(actionPrefixes ? { actionPrefixes } : {}),
        result: nextResult || undefined,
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
            setPage(1);
            setExpandedIds({});
            void load(1, actionFilter, resultFilter, categoryFilter);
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
              setExpandedIds({});
              void load(1, actionFilter, resultFilter, val);
            }}
            options={AUDIT_ACTION_CATEGORIES.map((c) => ({
              value: c.id,
              label: c.label
            }))}
          />
          <div className="relative w-64 max-w-full sm:w-72">
            <Input
              type="text"
              aria-label="按动作过滤审计日志"
              placeholder="按动作关键词精确筛选"
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value)}
              surface="composer"
              controlSize="md"
              fullWidth
              className={`pl-3 ${actionFilter ? "pr-7" : "pr-3"}`}
            />
            {actionFilter && (
              <button
                type="button"
                data-testid="audit-action-filter-clear"
                aria-label="清空动作过滤条件"
                title="清空"
                onClick={() => {
                  setActionFilter("");
                  setPage(1);
                  setExpandedIds({});
                  void load(1, "", resultFilter, categoryFilter);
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
              setExpandedIds({});
              void load(1, actionFilter, val, categoryFilter);
            }}
            controlSize="md"
            className="px-2.5"
          >
            <option value="">全部结果</option>
            <option value="success">成功</option>
            <option value="denied">已拒绝</option>
            <option value="failed">失败</option>
          </Select>
          <Button type="submit" variant="secondary" size="md" className="px-3 py-1.5 font-normal">
            查询
          </Button>
        </form>

        {logs.length === 0 ? (
          <TableEmptyState />
        ) : (
          <div className="slim-scroll overflow-x-auto" data-testid="audit-logs-table-container">
            <table className="w-full text-left text-xs">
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
                  const targetTypeLabel = formatAuditTargetTypeLabel(row.targetType);
                  const fullTargetText = row.targetId ? `${row.targetType}:${row.targetId}` : row.targetType;
                  const shortTargetId = row.targetId ? row.targetId.slice(0, 12) : "";
                  const detailObj = row.detailJson ?? {};
                  const detailEntries = Object.entries(detailObj);
                  const hasDetail = detailEntries.length > 0;
                  const summaryLabel = hasDetail ? summarizeAuditDetail(detailObj) : "";
                  const prettyJson = hasDetail ? JSON.stringify(detailObj, null, 2) : "";
                  const isExpanded = Boolean(expandedIds[row.id]);
                  const isRawJsonOpen = Boolean(rawJsonOpenIds[row.id]);

                  return (
                    <React.Fragment key={row.id}>
                      <tr className={`${isExpanded ? "" : "border-b border-subtle"}`}>
                        <td className="whitespace-nowrap py-2.5 pr-2 text-[11px] text-fg-secondary xl:pr-3">
                          {formatDateTime(row.createdAt)}
                        </td>
                        <td className="py-2.5 pr-2 xl:pr-3">
                          <div
                            className="font-code max-w-[110px] truncate text-[11px] xl:max-w-[190px]"
                            title={actorText}
                          >
                            {actorText}
                          </div>
                        </td>
                        <td className="py-2.5 pr-2 xl:pr-3">
                          <div
                            className="max-w-[130px] truncate font-medium text-fg xl:max-w-[210px]"
                            title={row.action}
                          >
                            {actionLabel}
                          </div>
                          {actionLabel !== row.action && (
                            <div
                              className="font-code max-w-[130px] truncate text-[10.5px] text-fg-muted xl:max-w-[210px]"
                              title={row.action}
                            >
                              {row.action}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 pr-2 xl:pr-3">
                          <div className="flex max-w-[125px] items-center gap-1 xl:max-w-[190px]" title={fullTargetText}>
                            <span className="shrink-0 whitespace-nowrap text-fg-secondary">{targetTypeLabel}</span>
                            {shortTargetId && (
                              <span className="font-code min-w-0 truncate text-[11px] text-fg-muted">
                                {shortTargetId}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-2 xl:pr-3">
                          <StatusBadge
                            tone={row.result === "success" ? "success" : row.result === "denied" ? "warn" : "danger"}
                            label={formatAuditResultLabel(row.result)}
                          />
                        </td>
                        <td className="whitespace-nowrap py-2.5 text-right">
                          {hasDetail ? (
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              data-testid={`audit-detail-toggle-${row.id}`}
                              aria-expanded={isExpanded}
                              aria-label={`查看审计详情 ${actionLabel} ${row.id.slice(0, 8)}`}
                              onClick={() => toggleExpanded(row.id)}
                              className="gap-1 whitespace-nowrap font-normal"
                            >
                              <span className="max-w-[110px] truncate xl:max-w-[180px]">
                                {summaryLabel || "查看详情"}
                              </span>
                              {isExpanded ? (
                                <ChevronDown className="h-3 w-3 shrink-0" />
                              ) : (
                                <ChevronRight className="h-3 w-3 shrink-0" />
                              )}
                            </Button>
                          ) : (
                            <span className="font-code text-[11px] text-fg-muted">—</span>
                          )}
                        </td>
                      </tr>
                      {isExpanded && hasDetail && (
                        <tr
                          data-testid={`audit-detail-row-${row.id}`}
                          className="border-b border-subtle"
                        >
                          <td colSpan={6} className="pb-3 pt-1">
                            <div className="space-y-2.5 rounded-xl border border-subtle bg-sidebar p-3">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-muted">
                                <span>
                                  {actionLabel}
                                  <span className="font-code ml-1.5 opacity-80">{row.action}</span>
                                </span>
                                <span className="font-code">
                                  对象: {fullTargetText}
                                  {row.sourceIp ? ` · IP: ${row.sourceIp}` : ""}
                                </span>
                              </div>

                              <dl
                                data-testid={`audit-detail-kv-${row.id}`}
                                className="grid grid-cols-1 gap-x-4 gap-y-2 rounded-lg border border-subtle bg-elevated p-2.5 sm:grid-cols-2"
                              >
                                {detailEntries.map(([key, val]) => (
                                  <div key={key} className="min-w-0">
                                    <dt className="text-[11px] text-fg-muted">
                                      {formatAuditDetailKeyLabel(key)}
                                    </dt>
                                    <dd className="font-code mt-0.5 break-all text-[11px] text-fg">
                                      {formatDetailValue(val)}
                                    </dd>
                                  </div>
                                ))}
                              </dl>

                              <div>
                                <button
                                  type="button"
                                  data-testid={`audit-detail-raw-toggle-${row.id}`}
                                  aria-expanded={isRawJsonOpen}
                                  onClick={() =>
                                    setRawJsonOpenIds((prev) => ({ ...prev, [row.id]: !prev[row.id] }))
                                  }
                                  className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-fg-muted transition hover:text-fg"
                                >
                                  <Code2 className="h-3 w-3" />
                                  <span>{isRawJsonOpen ? "收起原始 JSON" : "查看原始 JSON"}</span>
                                </button>
                                {isRawJsonOpen && (
                                  <pre className="slim-scroll font-code mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-subtle bg-elevated p-2.5 text-[11px] leading-relaxed text-fg">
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
            setExpandedIds({});
            void load(nextPage, actionFilter, resultFilter, categoryFilter);
          }}
        />
      </PanelCard>
    </div>
  );
};
