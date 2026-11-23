import React, { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { AuditLogRecord } from "@tracking-harness/protocol";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { PanelCard, StatusBadge, formatDateTime } from "./AdminPrimitives.js";

/**
 * 不可篡改审计日志检索视图（只读，禁止前端或接口删除与修改）。
 * @author ding.shichen
 */
export const AuditLogsView: React.FC<{ client: AdminControlCenterClient }> = ({ client }) => {
  const [logs, setLogs] = useState<AuditLogRecord[]>([]);
  const [actionFilter, setActionFilter] = useState("");
  const [resultFilter, setResultFilter] = useState<"" | "success" | "denied" | "failed">("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async (nextAction = actionFilter, nextResult = resultFilter) => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.listAuditLogs({
        action: nextAction.trim() || undefined,
        result: nextResult || undefined,
        limit: 100
      });
      setLogs(Array.isArray(res) ? res : (res.items ?? []));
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
    <div className="space-y-4" data-testid="admin-audit-logs-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-editorial text-xl font-semibold">审计日志 Audit Logs</h1>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            记录所有敏感认证、角色变更、密钥轮换、沙箱启停及跨租户拒绝行为，只读追加不可篡改。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input
            type="text"
            aria-label="Filter Audit Action"
            placeholder="按动作过滤（如 user / provider / auth）"
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value)}
            className="rounded-xl px-3 py-1.5 text-xs outline-none"
            style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
          />
          <select
            aria-label="Filter Audit Result"
            value={resultFilter}
            onChange={(e) => {
              const val = e.target.value as "" | "success" | "denied" | "failed";
              setResultFilter(val);
              void load(actionFilter, val);
            }}
            className="rounded-xl px-2.5 py-1.5 text-xs outline-none"
            style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
          >
            <option value="">全部结果</option>
            <option value="success">success</option>
            <option value="denied">denied</option>
            <option value="failed">failed</option>
          </select>
          <button
            type="button"
            onClick={() => void load()}
            className="flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
            style={{ backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border-subtle)" }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>查询</span>
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {error}
        </div>
      )}

      <PanelCard title={`审计事件流 (${logs.length})`}>
        {logs.length === 0 ? (
          <div className="py-6 text-center text-xs" style={{ color: "var(--text-muted)" }}>
            无匹配的审计记录
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr style={{ color: "var(--text-muted)", borderBottom: "1px solid var(--border-subtle)" }}>
                  <th className="py-2 pr-3 font-medium">时间</th>
                  <th className="py-2 pr-3 font-medium">操作者</th>
                  <th className="py-2 pr-3 font-medium">动作</th>
                  <th className="py-2 pr-3 font-medium">目标对象</th>
                  <th className="py-2 pr-3 font-medium">结果</th>
                  <th className="py-2 font-medium">摘要详情</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((row) => (
                  <tr key={row.id} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                    <td className="py-2 pr-3 text-[11px]">{formatDateTime(row.createdAt)}</td>
                    <td className="font-code py-2 pr-3 text-[11px]">
                      {row.actorEmail || row.actorUserId || "system"}
                    </td>
                    <td className="font-code py-2 pr-3 text-[11px] font-medium">{row.action}</td>
                    <td className="font-code py-2 pr-3 text-[11px]">
                      {row.targetType}
                      {row.targetId ? `:${row.targetId.slice(0, 12)}` : ""}
                    </td>
                    <td className="py-2 pr-3">
                      <StatusBadge
                        tone={row.result === "success" ? "success" : row.result === "denied" ? "warn" : "danger"}
                        label={row.result}
                      />
                    </td>
                    <td className="font-code py-2 text-[11px]" style={{ color: "var(--text-muted)" }}>
                      {Object.keys(row.detailJson ?? {}).length > 0
                        ? JSON.stringify(row.detailJson)
                        : "—"}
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
