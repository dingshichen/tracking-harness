import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw, X } from "lucide-react";
import type { AuditLogRecord } from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { Button, Input, Select } from "@tracking-harness/ui/primitives";
import { formatAuditResultLabel } from "../utils/labels.js";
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

/**
 * 不可篡改审计日志检索视图（只读，禁止前端或接口删除与修改）。
 * @author ding.shichen
 */
export const AuditLogsView: React.FC<{ client: AdminControlCenterClient }> = ({ client }) => {
  const [logs, setLogs] = useState<AuditLogRecord[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [actionFilter, setActionFilter] = useState("");
  const [resultFilter, setResultFilter] = useState<"" | "success" | "denied" | "failed">("");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const load = async (
    nextPage = page,
    nextAction = actionFilter,
    nextResult = resultFilter
  ) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await client.listAuditLogs({
        action: nextAction.trim() || undefined,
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
      <div>
        <h1 className="font-editorial text-xl font-semibold">审计日志</h1>
        <p className="text-xs text-fg-secondary">
          记录所有敏感认证、角色变更、密钥轮换、沙箱启停及跨租户拒绝行为，只读追加不可篡改。
        </p>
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
            void load(1, actionFilter, resultFilter);
          }}
          className="mb-3 flex flex-wrap items-center gap-2"
        >
          <div className="relative w-72 max-w-full sm:w-80">
            <Input
              type="text"
              aria-label="按动作过滤审计日志"
              placeholder="按动作筛选"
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
                  void load(1, "", resultFilter);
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
              void load(1, actionFilter, val);
            }}
            controlSize="md"
            className="px-2.5"
          >
            <option value="">全部结果</option>
            <option value="success">成功</option>
            <option value="denied">已拒绝</option>
            <option value="failed">失败</option>
          </Select>
          <Button type="submit" variant="secondary" size="md" className="gap-1 px-3 py-1.5 font-normal">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>查询</span>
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
                  <th className="whitespace-nowrap py-2 font-medium">摘要详情</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((row) => {
                  const actorText = row.actorEmail || row.actorUserId || "系统";
                  const fullTargetText = row.targetId ? `${row.targetType}:${row.targetId}` : row.targetType;
                  const shortTargetText = row.targetId
                    ? `${row.targetType}:${row.targetId.slice(0, 10)}`
                    : row.targetType;
                  const detailKeys = Object.keys(row.detailJson ?? {});
                  const hasDetail = detailKeys.length > 0;
                  const rawJson = hasDetail ? JSON.stringify(row.detailJson) : "";
                  const prettyJson = hasDetail ? JSON.stringify(row.detailJson, null, 2) : "";
                  const isExpanded = Boolean(expandedIds[row.id]);

                  return (
                    <React.Fragment key={row.id}>
                      <tr className={`${isExpanded ? "" : "border-b border-subtle"}`}>
                        <td className="whitespace-nowrap py-2 pr-2 text-[11px] xl:pr-3">
                          {formatDateTime(row.createdAt)}
                        </td>
                        <td className="py-2 pr-2 xl:pr-3">
                          <div
                            className="font-code max-w-[115px] truncate text-[11px] xl:max-w-[200px]"
                            title={actorText}
                          >
                            {actorText}
                          </div>
                        </td>
                        <td className="py-2 pr-2 xl:pr-3">
                          <div
                            className="font-code max-w-[140px] truncate text-[11px] font-medium xl:max-w-none"
                            title={row.action}
                          >
                            {row.action}
                          </div>
                        </td>
                        <td className="py-2 pr-2 xl:pr-3">
                          <div
                            className="font-code max-w-[110px] truncate text-[11px] xl:max-w-[165px]"
                            title={fullTargetText}
                          >
                            {shortTargetText}
                          </div>
                        </td>
                        <td className="whitespace-nowrap py-2 pr-2 xl:pr-3">
                          <StatusBadge
                            tone={row.result === "success" ? "success" : row.result === "denied" ? "warn" : "danger"}
                            label={formatAuditResultLabel(row.result)}
                          />
                        </td>
                        <td className="py-2">
                          {hasDetail ? (
                            <button
                              type="button"
                              data-testid={`audit-detail-toggle-${row.id}`}
                              aria-expanded={isExpanded}
                              aria-label={`查看审计详情 ${row.action} ${row.id.slice(0, 8)}`}
                              title={rawJson}
                              onClick={() => toggleExpanded(row.id)}
                              className={`flex max-w-[140px] items-center gap-1 rounded-lg px-2 py-1 text-left text-fg-secondary xl:max-w-[250px] ${
                                isExpanded
                                  ? "bg-active"
                                  : "bg-sidebar hover:bg-hover"
                              }`}
                            >
                              <span className="font-code min-w-0 flex-1 truncate text-[11px]">{rawJson}</span>
                              {isExpanded ? (
                                <ChevronDown className="h-3 w-3 shrink-0" />
                              ) : (
                                <ChevronRight className="h-3 w-3 shrink-0" />
                              )}
                            </button>
                          ) : (
                            <span className="font-code text-[11px] text-fg-muted">
                              —
                            </span>
                          )}
                        </td>
                      </tr>
                      {isExpanded && hasDetail && (
                        <tr
                          data-testid={`audit-detail-row-${row.id}`}
                          className="border-b border-subtle"
                        >
                          <td colSpan={6} className="pb-3 pt-1">
                            <div
                              className="rounded-xl p-3 bg-sidebar border border-subtle"
                            >
                              <div
                                className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-muted"
                              >
                                <span>完整审计详情 · {row.action}</span>
                                <span className="font-code">
                                  对象: {fullTargetText}
                                  {row.sourceIp ? ` · IP: ${row.sourceIp}` : ""}
                                </span>
                              </div>
                              <pre
                                className="slim-scroll font-code max-h-60 overflow-auto whitespace-pre-wrap break-all text-[11px] leading-relaxed text-fg"
                              >
                                {prettyJson}
                              </pre>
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
            void load(nextPage, actionFilter, resultFilter);
          }}
        />
      </PanelCard>
    </div>
  );
};
