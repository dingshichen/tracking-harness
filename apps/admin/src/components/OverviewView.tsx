import React, { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { AdminOverviewStats } from "@tracking-harness/protocol";
import { Button } from "@tracking-harness/ui/primitives";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import {
  formatProviderTypeLabel,
  formatQuotaPeriodLabel,
  formatQuotaTargetTypeLabel
} from "../utils/labels.js";
import { PanelCard, StatCard, StatusBadge, formatTokens, formatUsd } from "./AdminPrimitives.js";

/**
 * 中控台总览仪表盘视图：用户/工作区/沙箱规模、今日与本月用量、模型健康状态与配额预警。
 * @author ding.shichen
 */
export const OverviewView: React.FC<{ client: AdminControlCenterClient }> = ({ client }) => {
  const [data, setData] = useState<AdminOverviewStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.getOverview();
      setData(res);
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
    <div className="space-y-4" data-testid="admin-overview-view">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="font-editorial text-xl font-semibold">平台总览</h1>
          <p className="text-xs text-fg-secondary">
            实时汇总组织成员、会话空间状态、模型网关健康度与额度消耗预警。
          </p>
        </div>
        <Button
          variant="secondary"
          size="md"
          onClick={() => void load()}
          disabled={loading}
          className="px-3 py-1.5"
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

      {data && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard
              label="活跃用户 / 总成员"
              value={`${data.activeUsers} / ${data.totalUsers}`}
              hint={`在线登录会话: ${data.activeLoginSessions}`}
              tone="accent"
            />
            <StatCard
              label="运行中 / 保留会话空间"
              value={`${data.runningSessionSpaces ?? data.runningSandboxes} / ${data.retainedSessionSpaces ?? data.totalWorkspaces}`}
              hint={`异常空间: ${data.errorSessionSpaces ?? data.errorSandboxes}`}
              tone={(data.errorSessionSpaces ?? data.errorSandboxes) > 0 ? "danger" : "success"}
            />
            <StatCard
              label="今日用量 (Token / 费用)"
              value={formatTokens(data.todayUsage.totalTokens)}
              hint={`请求 ${data.todayUsage.requests} 次 · 组织支出 ${formatUsd(data.todayUsage.orgCostUsd)}`}
            />
            <StatCard
              label="本月累计用量"
              value={formatTokens(data.monthUsage.totalTokens)}
              hint={`组织花费 ${formatUsd(data.monthUsage.orgCostUsd)}`}
            />
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <PanelCard
              title="模型网关健康度"
              subtitle="近 7 天按组织模型统计请求成功率与平均耗时"
            >
              {data.modelHealth.length === 0 ? (
                <div className="py-6 text-center text-xs text-fg-muted">
                  暂无模型调用记录
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="text-fg-muted border-b border-subtle">
                        <th className="py-2 pr-3 font-medium">模型</th>
                        <th className="py-2 pr-3 font-medium">协议</th>
                        <th className="py-2 pr-3 font-medium">请求/错误</th>
                        <th className="py-2 pr-3 font-medium">成功率</th>
                        <th className="py-2 font-medium">均耗</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.modelHealth.map((m) => (
                        <tr
                          key={m.modelId}
                          className="border-b border-subtle"
                        >
                          <td className="py-2 pr-3 font-medium">{m.label}</td>
                          <td className="py-2 pr-3">
                            <StatusBadge tone="neutral" label={formatProviderTypeLabel(m.providerType)} />
                          </td>
                          <td className="font-code py-2 pr-3">
                            {m.requests} / {m.errorCount}
                          </td>
                          <td className="py-2 pr-3">
                            <StatusBadge
                              tone={m.successRate >= 0.95 ? "success" : m.successRate >= 0.8 ? "warn" : "danger"}
                              label={`${(m.successRate * 100).toFixed(1)}%`}
                            />
                          </td>
                          <td className="font-code py-2">{Math.round(m.avgLatencyMs)} ms</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </PanelCard>

            <PanelCard
              title="配额使用预警"
              subtitle="达到或接近上限（>= 80%）的组织/成员/模型配额规则"
            >
              {data.quotaWarnings.length === 0 ? (
                <div className="py-6 text-center text-xs text-fg-muted">
                  当前无高水位配额预警
                </div>
              ) : (
                <div className="space-y-2.5">
                  {data.quotaWarnings.map((w) => {
                    const pct = Math.round(w.utilizationRatio * 100);
                    return (
                      <div
                        key={w.quotaId}
                        className="rounded-xl p-3 bg-sidebar border border-subtle"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <div className="font-medium">
                            {w.targetLabel}{" "}
                            <span className="text-fg-muted">
                              （{formatQuotaTargetTypeLabel(w.targetType)} · {formatQuotaPeriodLabel(w.period)}）
                            </span>
                          </div>
                          <StatusBadge
                            tone={pct >= 100 ? "danger" : "warn"}
                            label={`${pct}%`}
                          />
                        </div>
                        <div className="font-code mt-1 text-[11px] text-fg-secondary">
                          已用费用 {formatUsd(w.usedCostUsd)}
                          {w.maxCostUsd !== null && w.maxCostUsd !== undefined ? ` / 上限 ${formatUsd(w.maxCostUsd)}` : ""}
                          {" · "}
                          Token {formatTokens(w.usedTokens)}
                          {w.maxTotalTokens !== null && w.maxTotalTokens !== undefined ? ` / ${formatTokens(w.maxTotalTokens)}` : ""}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </PanelCard>
          </div>
        </>
      )}
    </div>
  );
};
