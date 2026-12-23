import React, { useEffect, useState } from "react";
import { Activity, ArrowUpRight, CheckCircle2, RefreshCw } from "lucide-react";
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
        <h1 className="font-editorial text-xl font-semibold">总览</h1>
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
        const retainedSpacesCount = data.retainedSessionSpaces ?? data.totalWorkspaces;
        return (
        <>
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <StatCard
              testId="overview-stat-users"
              label="活跃用户 / 总成员"
              value={`${data.activeUsers} / ${data.totalUsers}`}
              hint={`在线登录会话: ${data.activeLoginSessions}`}
              tone="default"
              onClick={
                onNavigateUsers
                  ? () => onNavigateUsers({ statusFilter: "active" })
                  : undefined
              }
            />
            <StatCard
              testId="overview-stat-spaces"
              label="运行中 / 保留会话空间"
              value={`${data.runningSessionSpaces ?? data.runningSandboxes} / ${retainedSpacesCount}`}
              hint={
                errorSpacesCount > 0
                  ? `异常空间: ${errorSpacesCount}`
                  : retainedSpacesCount === 0
                    ? "暂无保留空间"
                    : "空间状态正常"
              }
              tone={errorSpacesCount > 0 ? "danger" : "default"}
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

          {data.botsSummary && (() => {
            const bs = data.botsSummary;
            const botAlertCount =
              bs.errorBots + bs.offlineBots + bs.errorTickets + bs.failedEffects;
            return (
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
              <div
                data-testid="admin-overview-bots-grid"
                className="grid grid-cols-2 divide-y divide-subtle xl:grid-cols-4 xl:divide-x xl:divide-y-0"
              >
                {[
                  {
                    key: "working",
                    label: "工作中 / 启用 Bot",
                    value: `${bs.workingBots} / ${bs.activeBots}`,
                    hint: `共 ${bs.totalBots} 只`,
                    tone: bs.workingBots > 0 ? "text-status-accent-fg" : "text-fg",
                    onClick: () => onNavigateBots?.({ viewMode: "bots", runtimeFilter: "working" })
                  },
                  {
                    key: "active-tickets",
                    label: "进行中任务",
                    value: bs.runningTickets + bs.queuedTickets,
                    hint: `执行中 ${bs.runningTickets} · 排队中 ${bs.queuedTickets}`,
                    tone: bs.runningTickets > 0 ? "text-status-accent-fg" : "text-fg",
                    onClick: () =>
                      onNavigateBots?.({ viewMode: "tickets", ticketStateGroup: "active" })
                  },
                  {
                    key: "attention-tickets",
                    label: "待你回答 / 待验收",
                    value: bs.attentionTickets,
                    hint: undefined,
                    tone: bs.attentionTickets > 0 ? "text-status-warn-fg" : "text-fg",
                    onClick: () =>
                      onNavigateBots?.({ viewMode: "tickets", ticketStateGroup: "attention" })
                  },
                  {
                    key: "alerts",
                    label: "异常 Bot / 故障告警",
                    value: `${bs.errorBots + bs.offlineBots} / ${bs.errorTickets + bs.failedEffects}`,
                    hint:
                      bs.errorTickets + bs.failedEffects > 0
                        ? `异常任务 ${bs.errorTickets} · 失败队列 ${bs.failedEffects}`
                        : undefined,
                    tone:
                      botAlertCount > 0
                        ? "text-danger"
                        : bs.totalBots > 0
                          ? "text-status-success-fg"
                          : "text-fg",
                    onClick: () =>
                      onNavigateBots?.(
                        bs.errorTickets + bs.failedEffects > 0
                          ? { viewMode: "tickets", ticketStateGroup: "error" }
                          : { viewMode: "bots", runtimeFilter: "error" }
                      ),
                    splitActions:
                      onNavigateBots &&
                      bs.errorBots + bs.offlineBots > 0 &&
                      bs.errorTickets + bs.failedEffects > 0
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
                      className="flex h-full flex-col justify-between px-3.5 py-2.5 text-left"
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2 text-xs font-medium text-fg-secondary">
                          <span className="truncate">{metric.label}</span>
                        </div>
                        <div
                          className={`font-ui mt-2 text-2xl font-semibold tracking-tight tabular-nums ${metric.tone}`}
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
                      className={`group flex h-full flex-col justify-between rounded-lg px-3.5 py-2.5 text-left transition ${
                        onNavigateBots
                          ? "cursor-pointer hover:bg-hover/50"
                          : "cursor-default"
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2 text-xs font-medium text-fg-secondary">
                          <span className="truncate">{metric.label}</span>
                          {onNavigateBots && (
                            <ArrowUpRight
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-fg-muted opacity-0 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-accent group-hover:opacity-100 group-focus-visible:opacity-100"
                            />
                          )}
                        </div>
                        <div
                          className={`font-ui mt-2 text-2xl font-semibold tracking-tight tabular-nums ${metric.tone}`}
                        >
                          {metric.value}
                        </div>
                      </div>
                      {metric.hint ? (
                        <div className="mt-1.5 truncate text-[11px] text-fg-muted" title={metric.hint}>
                          {metric.hint}
                        </div>
                      ) : (
                        <div className="mt-1.5 h-4" aria-hidden="true" />
                      )}
                    </button>
                  )
                )}
              </div>
            </PanelCard>
            );
          })()}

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
                  className="flex items-center gap-2 py-3 text-xs text-fg-muted"
                >
                  <Activity className="h-4 w-4 shrink-0 opacity-50" aria-hidden="true" />
                  <span>{data.modelHealthPeriod === "month" ? "本月暂无调用记录" : "今日暂无调用记录"}</span>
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
                  className="flex items-center gap-2 py-3 text-xs font-medium text-status-success-fg"
                >
                  <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>配额使用正常</span>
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
