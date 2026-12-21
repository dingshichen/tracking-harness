import React, { useEffect, useState } from "react";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import type { AdminOverviewStats } from "@tracking-harness/protocol";
import { Button } from "@tracking-harness/ui/primitives";
import type { AdminControlCenterClient } from "../api/admin-client.js";
import { formatQuotaPeriodLabel, formatQuotaTargetTypeLabel } from "../utils/labels.js";
import { PanelCard, StatCard, StatusBadge, formatTokens, formatUsd } from "./AdminPrimitives.js";

export interface OverviewNavigateBotsTarget {
  viewMode?: "bots" | "tickets";
  runtimeFilter?: "all" | "working" | "error";
  ticketStateGroup?: "all" | "active" | "attention" | "error" | "ended";
}

/**
 * 中控台总览仪表盘视图：用户/工作区/沙箱规模、Bot 运行态势、今日与本月用量、模型健康状态与配额预警。
 * @author ding.shichen
 */
export const OverviewView: React.FC<{
  client: AdminControlCenterClient;
  onNavigateBots?: (target?: OverviewNavigateBotsTarget) => void;
  onNavigateUsers?: (target?: { statusFilter?: "" | "active" | "disabled" }) => void;
  onNavigateWorkspaces?: (target?: { statusFilter?: "all" | "running" | "stopped" | "starting" | "error" }) => void;
  onNavigateQuotas?: (target?: { range?: "today" | "7d" | "30d"; query?: string }) => void;
}> = ({
  client,
  onNavigateBots,
  onNavigateUsers,
  onNavigateWorkspaces,
  onNavigateQuotas
}) => {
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
        <h1 className="font-editorial text-xl font-semibold">平台总览</h1>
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

      {data && (() => {
        const errorSpacesCount = data.errorSessionSpaces ?? data.errorSandboxes;
        return (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard
              testId="overview-stat-users"
              label="活跃用户 / 总成员"
              value={`${data.activeUsers} / ${data.totalUsers}`}
              hint={`在线登录会话: ${data.activeLoginSessions}`}
              tone="accent"
              onClick={
                onNavigateUsers
                  ? () => onNavigateUsers({ statusFilter: "active" })
                  : undefined
              }
            />
            <StatCard
              testId="overview-stat-spaces"
              label="运行中 / 保留会话空间"
              value={`${data.runningSessionSpaces ?? data.runningSandboxes} / ${data.retainedSessionSpaces ?? data.totalWorkspaces}`}
              hint={errorSpacesCount > 0 ? `异常空间: ${errorSpacesCount}` : undefined}
              tone={errorSpacesCount > 0 ? "danger" : "success"}
              onClick={
                onNavigateWorkspaces
                  ? () =>
                      onNavigateWorkspaces({
                        statusFilter: errorSpacesCount > 0 ? "error" : "running"
                      })
                  : undefined
              }
            />
            <StatCard
              testId="overview-stat-today-usage"
              label="今日 Token 用量"
              value={formatTokens(data.todayUsage.totalTokens)}
              hint={`请求 ${data.todayUsage.requests} 次 · 组织支出 ${formatUsd(data.todayUsage.orgCostUsd)}`}
              onClick={
                onNavigateQuotas ? () => onNavigateQuotas({ range: "today" }) : undefined
              }
            />
            <StatCard
              testId="overview-stat-month-usage"
              label="本月 Token 用量"
              value={formatTokens(data.monthUsage.totalTokens)}
              hint={`组织支出 ${formatUsd(data.monthUsage.orgCostUsd)}`}
              onClick={
                onNavigateQuotas ? () => onNavigateQuotas({ range: "30d" }) : undefined
              }
            />
          </div>

          {data.botsSummary && (
            <PanelCard
              data-testid="admin-overview-bots-card"
              title="Bot 运行态势"
              actions={
                onNavigateBots ? (
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => onNavigateBots({ viewMode: "bots", runtimeFilter: "all" })}
                    className="gap-1 font-normal"
                  >
                    <span>管理 Bot</span>
                    <ArrowUpRight className="h-3 w-3 text-fg-muted" />
                  </Button>
                ) : undefined
              }
            >
              <div className="grid grid-cols-2 divide-y divide-subtle overflow-hidden rounded-xl border border-subtle bg-sidebar lg:grid-cols-4 lg:divide-x lg:divide-y-0">
                {[
                  {
                    key: "working",
                    label: "工作中 / 启用 Bot",
                    value: `${data.botsSummary.workingBots} / ${data.botsSummary.activeBots}`,
                    hint: `共 ${data.botsSummary.totalBots} 只`,
                    tone:
                      data.botsSummary.workingBots > 0 ? "text-status-accent-fg" : "text-fg",
                    onClick: () => onNavigateBots?.({ viewMode: "bots", runtimeFilter: "working" })
                  },
                  {
                    key: "active-tickets",
                    label: "进行中任务",
                    value: data.botsSummary.runningTickets + data.botsSummary.queuedTickets,
                    hint: `执行中 ${data.botsSummary.runningTickets} · 排队中 ${data.botsSummary.queuedTickets}`,
                    tone:
                      data.botsSummary.runningTickets > 0 ? "text-status-accent-fg" : "text-fg",
                    onClick: () =>
                      onNavigateBots?.({ viewMode: "tickets", ticketStateGroup: "active" })
                  },
                  {
                    key: "attention-tickets",
                    label: "待你回答 / 待验收",
                    value: data.botsSummary.attentionTickets,
                    hint: undefined,
                    tone:
                      data.botsSummary.attentionTickets > 0 ? "text-status-warn-fg" : "text-fg",
                    onClick: () =>
                      onNavigateBots?.({ viewMode: "tickets", ticketStateGroup: "attention" })
                  },
                  {
                    key: "alerts",
                    label: "异常 Bot / 故障告警",
                    value: `${data.botsSummary.errorBots + data.botsSummary.offlineBots} / ${data.botsSummary.errorTickets + data.botsSummary.failedEffects}`,
                    hint:
                      data.botsSummary.errorTickets + data.botsSummary.failedEffects > 0
                        ? `异常任务 ${data.botsSummary.errorTickets} · 失败队列 ${data.botsSummary.failedEffects}`
                        : undefined,
                    tone:
                      data.botsSummary.errorBots +
                        data.botsSummary.offlineBots +
                        data.botsSummary.errorTickets +
                        data.botsSummary.failedEffects >
                      0
                        ? "text-danger"
                        : "text-status-success-fg",
                    onClick: () =>
                      onNavigateBots?.(
                        data.botsSummary!.errorTickets + data.botsSummary!.failedEffects > 0
                          ? { viewMode: "tickets", ticketStateGroup: "error" }
                          : { viewMode: "bots", runtimeFilter: "error" }
                      ),
                    splitActions:
                      onNavigateBots &&
                      data.botsSummary.errorBots + data.botsSummary.offlineBots > 0 &&
                      data.botsSummary.errorTickets + data.botsSummary.failedEffects > 0
                        ? [
                            {
                              label: "异常 Bot",
                              testId: "overview-bot-alert-bots",
                              onClick: () =>
                                onNavigateBots({ viewMode: "bots", runtimeFilter: "error" })
                            },
                            {
                              label: "故障任务",
                              testId: "overview-bot-alert-tickets",
                              onClick: () =>
                                onNavigateBots({ viewMode: "tickets", ticketStateGroup: "error" })
                            }
                          ]
                        : undefined
                  }
                ].map((metric) =>
                  "splitActions" in metric && metric.splitActions ? (
                    <div
                      key={metric.key}
                      data-testid={`overview-bot-metric-${metric.key}`}
                      className="flex h-full flex-col justify-between p-3.5 text-left"
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2 text-xs font-medium text-fg-secondary">
                          <span className="truncate">{metric.label}</span>
                        </div>
                        <div
                          className={`font-code mt-2 text-2xl font-semibold tracking-tight tabular-nums ${metric.tone}`}
                        >
                          {metric.value}
                        </div>
                      </div>
                      <div className="mt-1.5 space-y-1">
                        {metric.hint && (
                          <div className="text-[11px] text-fg-muted">{metric.hint}</div>
                        )}
                        <div className="flex flex-wrap items-center gap-2 text-[11px]">
                          {metric.splitActions.map((act) => (
                            <button
                              key={act.testId}
                              type="button"
                              data-testid={act.testId}
                              onClick={act.onClick}
                              className="inline-flex cursor-pointer items-center gap-0.5 font-medium text-danger hover:underline"
                            >
                              <span>{act.label}</span>
                              <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <button
                      key={metric.key}
                      type="button"
                      disabled={!onNavigateBots}
                      data-testid={`overview-bot-metric-${metric.key}`}
                      onClick={metric.onClick}
                      className={`group flex h-full flex-col justify-between p-3.5 text-left transition ${
                        onNavigateBots
                          ? "cursor-pointer hover:bg-hover/70"
                          : "cursor-default"
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2 text-xs font-medium text-fg-secondary">
                          <span className="truncate">{metric.label}</span>
                          {onNavigateBots && (
                            <ArrowUpRight
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-fg-muted transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-accent"
                            />
                          )}
                        </div>
                        <div
                          className={`font-code mt-2 text-2xl font-semibold tracking-tight tabular-nums ${metric.tone}`}
                        >
                          {metric.value}
                        </div>
                      </div>
                      {metric.hint ? (
                        <div className="mt-1.5 text-[11px] text-fg-muted">{metric.hint}</div>
                      ) : (
                        <div className="mt-1.5 h-4" aria-hidden="true" />
                      )}
                    </button>
                  )
                )}
              </div>
            </PanelCard>
          )}

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <PanelCard
              title={data.modelHealthPeriod === "month" ? "本月模型调用" : "今日模型调用"}
              actions={
                data.modelHealthPeriod === "month" ? (
                  <span className="text-[11px] text-fg-muted">今日暂无调用</span>
                ) : undefined
              }
            >
              {data.modelHealth.length === 0 ? (
                <div
                  data-testid="admin-overview-model-health-empty"
                  className="py-3 text-xs text-fg-muted"
                >
                  {data.modelHealthPeriod === "month" ? "本月暂无调用记录" : "今日暂无调用记录"}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="text-fg-muted border-b border-subtle">
                        <th className="py-2 pr-3 font-medium">模型</th>
                        <th className="py-2 pr-3 font-medium">请求/错误</th>
                        <th className="py-2 pr-3 font-medium">成功率</th>
                        <th className="py-2 text-right font-medium">均耗</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.modelHealth.map((m) => (
                        <tr
                          key={m.modelId}
                          onClick={
                            onNavigateQuotas
                              ? () =>
                                  onNavigateQuotas({
                                    range: data.modelHealthPeriod === "month" ? "30d" : "today",
                                    query: m.label
                                  })
                              : undefined
                          }
                          className={`border-b border-subtle last:border-b-0 ${
                            onNavigateQuotas ? "cursor-pointer transition hover:bg-hover/60" : ""
                          }`}
                        >
                          <td className="py-2 pr-3 font-medium">
                            <span className="inline-flex items-center gap-1">
                              <span>{m.label}</span>
                              {onNavigateQuotas && (
                                <ArrowUpRight className="h-3 w-3 text-fg-muted" aria-hidden="true" />
                              )}
                            </span>
                          </td>
                          <td className="font-code py-2 pr-3 tabular-nums">
                            {m.requests} / {m.errorCount}
                          </td>
                          <td className="py-2 pr-3">
                            <StatusBadge
                              tone={m.successRate >= 0.95 ? "success" : m.successRate >= 0.8 ? "warn" : "danger"}
                              label={`${(m.successRate * 100).toFixed(1)}%`}
                            />
                          </td>
                          <td className="font-code py-2 text-right tabular-nums">{Math.round(m.avgLatencyMs)} ms</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </PanelCard>

            <PanelCard title="配额使用预警">
              {data.quotaWarnings.length === 0 ? (
                <div
                  data-testid="admin-overview-quota-warnings-empty"
                  className="py-3 text-xs text-fg-muted"
                >
                  配额使用正常
                </div>
              ) : (
                <div className="divide-y divide-subtle">
                  {data.quotaWarnings.map((w) => {
                    const pct = Math.round(w.utilizationRatio * 100);
                    const targetRange = w.period === "daily" ? "today" : "30d";
                    const content = (
                      <>
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <div className="flex min-w-0 items-center gap-1 font-medium text-fg">
                            <span className="truncate">{w.targetLabel}</span>
                            <span className="shrink-0 font-normal text-fg-muted">
                              （{formatQuotaTargetTypeLabel(w.targetType)} · {formatQuotaPeriodLabel(w.period)}）
                            </span>
                            {onNavigateQuotas && (
                              <ArrowUpRight className="h-3 w-3 shrink-0 text-fg-muted" aria-hidden="true" />
                            )}
                          </div>
                          <StatusBadge
                            tone={pct >= 100 ? "danger" : "warn"}
                            label={`${pct}%`}
                          />
                        </div>
                        <div className="font-code mt-1 text-[11px] tabular-nums text-fg-secondary">
                          已用费用 {formatUsd(w.usedCostUsd)}
                          {w.maxCostUsd !== null && w.maxCostUsd !== undefined ? ` / 上限 ${formatUsd(w.maxCostUsd)}` : ""}
                          {" · "}
                          Token {formatTokens(w.usedTokens)}
                          {w.maxTotalTokens !== null && w.maxTotalTokens !== undefined ? ` / ${formatTokens(w.maxTotalTokens)}` : ""}
                        </div>
                      </>
                    );
                    return onNavigateQuotas ? (
                      <button
                        key={w.quotaId}
                        type="button"
                        data-testid={`overview-quota-warning-${w.quotaId}`}
                        onClick={() => onNavigateQuotas({ range: targetRange })}
                        className="block w-full cursor-pointer py-2.5 text-left transition first:pt-1 last:pb-1 hover:bg-hover/50"
                      >
                        {content}
                      </button>
                    ) : (
                      <div key={w.quotaId} className="py-2.5 first:pt-1 last:pb-1">
                        {content}
                      </div>
                    );
                  })}
                </div>
              )}
            </PanelCard>
          </div>
        </>
        );
      })()}
    </div>
  );
};
