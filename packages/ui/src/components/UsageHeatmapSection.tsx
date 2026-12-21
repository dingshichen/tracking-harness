import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { isUnifiedDesktopMode } from "../store/helpers/unified-desktop.js";
import { Select } from "../primitives/index.js";
import { formatTokenCount, formatUsdAmount } from "../utils/token-usage.js";
import {
  HEATMAP_DAYS_PER_WEEK,
  HEATMAP_WEEKDAY_LABELS,
  HEATMAP_WEEKS_PER_SEGMENT,
  buildHeatmapViewModel,
  formatZhCalendarDate,
  formatZhWeekday,
  mergeUsageHeatmapDays,
  type HeatmapCellData,
  type HeatmapLevel,
  type HeatmapMetric,
  type HeatmapSourceFilter
} from "../utils/usage-heatmap.js";

const LEVEL_BG_CLASS: Record<HeatmapLevel, string> = {
  0: "bg-heatmap-0",
  1: "bg-heatmap-1",
  2: "bg-heatmap-2",
  3: "bg-heatmap-3",
  4: "bg-heatmap-4"
};

const SOURCE_OPTIONS: Array<{ value: HeatmapSourceFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "gateway", label: "网关" },
  { value: "local", label: "本机" }
];

const METRIC_OPTIONS: Array<{ value: HeatmapMetric; label: string }> = [
  { value: "totalTokens", label: "总 Token" },
  { value: "realTokens", label: "真实消耗" },
  { value: "requests", label: "请求数" },
  { value: "costUsd", label: "预估费用" }
];

const WEEKDAY_GRID_STYLE: React.CSSProperties = {
  gridTemplateRows: `repeat(${HEATMAP_DAYS_PER_WEEK}, minmax(0, 1fr))`
};

const HEATMAP_COLUMNS_GRID_STYLE: React.CSSProperties = {
  gridTemplateColumns: `repeat(${HEATMAP_WEEKS_PER_SEGMENT}, minmax(0, 1fr))`
};

const HEATMAP_CELLS_GRID_STYLE: React.CSSProperties = {
  gridTemplateColumns: `repeat(${HEATMAP_WEEKS_PER_SEGMENT}, minmax(0, 1fr))`,
  gridTemplateRows: `repeat(${HEATMAP_DAYS_PER_WEEK}, minmax(0, 1fr))`,
  gridAutoFlow: "column"
};

/**
 * 渲染第二层「用量概览」：单行核心 KPI 与固定 53 周对齐每日热力图（支持展开更早历史与点击按日查看当日请求）。
 *
 * @author ding.shichen
 */
export const UsageHeatmapSection: React.FC<{
  highlightedAnchor?: string | null;
  todayKey?: string;
  onRefresh?: () => void;
  refreshing?: boolean;
  className?: string;
}> = ({ highlightedAnchor = null, todayKey, onRefresh, refreshing = false, className = "" }) => {
  const {
    executionMode,
    platformBridge,
    currentUser,
    authStatus,
    myUsageHeatmap,
    localUsageHeatmap,
    selectedHeatmapDate,
    accountUsageLoading,
    selectHeatmapDate
  } = useHarnessStore();

  const isLocalDaemon =
    executionMode === "local-daemon" ||
    isUnifiedDesktopMode({ platformBridge, currentUser, authStatus });
  const [sourceFilter, setSourceFilter] = useState<HeatmapSourceFilter>("all");
  const [metric, setMetric] = useState<HeatmapMetric>("totalTokens");
  const [expanded, setExpanded] = useState(false);
  const [hoveredCell, setHoveredCell] = useState<HeatmapCellData | null>(null);

  const effectiveSourceFilter: HeatmapSourceFilter = isLocalDaemon ? sourceFilter : "gateway";

  const mergedMap = useMemo(
    () =>
      mergeUsageHeatmapDays({
        gatewayDays: myUsageHeatmap?.days,
        localHeatmap: isLocalDaemon ? localUsageHeatmap : null,
        sourceFilter: effectiveSourceFilter
      }),
    [myUsageHeatmap?.days, localUsageHeatmap, isLocalDaemon, effectiveSourceFilter]
  );

  const viewModel = useMemo(
    () =>
      buildHeatmapViewModel({
        mergedMap,
        metric,
        expanded,
        todayKey
      }),
    [mergedMap, metric, expanded, todayKey]
  );

  const { kpis, segments, hasOlderHistory } = viewModel;
  const hasAnyUsage =
    kpis.requests > 0 || kpis.totalTokens > 0 || kpis.realTokens > 0 || kpis.costUsd > 0;

  const selectedCell = useMemo(() => {
    if (!selectedHeatmapDate) return null;
    for (const seg of segments) {
      for (const col of seg.weeks) {
        const hit = col.find((c) => !c.isFuture && c.date === selectedHeatmapDate);
        if (hit) return hit;
      }
    }
    return null;
  }, [segments, selectedHeatmapDate]);

  const activeTooltipCell = hoveredCell ?? selectedCell;
  const isBusy = refreshing || accountUsageLoading;

  return (
    <section
      data-testid="usage-heatmap-section"
      data-setting-anchor="usage-heatmap"
      className={`space-y-4 ${
        highlightedAnchor === "usage-heatmap" ? "rounded-xl ring-2 ring-accent/50 transition" : ""
      } ${className}`.trim()}
    >
      {/* 1. 顶部标题与弱视觉控制条 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <h3 className="text-xs font-semibold text-fg-secondary">用量概览</h3>
          <span data-testid="usage-overview-scope" className="text-[11px] text-fg-muted">
            {expanded ? "全部历史" : "近 53 周"}
          </span>
          {accountUsageLoading && (
            <span className="text-[11px] text-fg-muted">同步中...</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isLocalDaemon && (
            <div
              data-testid="heatmap-source-filter"
              role="group"
              aria-label="热力图数据来源"
              className="inline-flex items-center gap-0.5 rounded-md bg-sidebar/70 p-0.5"
            >
              {SOURCE_OPTIONS.map((opt) => {
                const selected = effectiveSourceFilter === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    data-testid={`heatmap-source-${opt.value}`}
                    aria-pressed={selected}
                    onClick={() => setSourceFilter(opt.value)}
                    className={`rounded px-2 py-0.5 text-[11px] font-medium transition ${
                      selected
                        ? "bg-elevated text-fg"
                        : "text-fg-muted hover:text-fg"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}

          <Select
            variant="ghost"
            controlSize="xs"
            aria-label="热力图度量指标"
            data-testid="heatmap-metric-select"
            value={metric}
            onChange={(e) => setMetric(e.target.value as HeatmapMetric)}
            className="text-[11px] text-fg-secondary"
          >
            {METRIC_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>

          {onRefresh && (
            <button
              type="button"
              aria-label="刷新用量与配额"
              title="刷新"
              disabled={isBusy}
              onClick={onRefresh}
              className="rounded-md p-1 text-fg-muted transition hover:bg-hover hover:text-fg disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? "animate-spin" : ""}`} />
            </button>
          )}
        </div>
      </div>

      {/* 2. 单行 KPI 条 */}
      <div
        data-testid="usage-overview-kpis"
        className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4"
      >
        <div className="min-w-0">
          <div className="text-[11px] text-fg-secondary">费用</div>
          <div
            data-testid="heatmap-kpi-cost"
            className="font-code mt-0.5 text-xl font-semibold tracking-tight tabular-nums text-fg"
          >
            {formatUsdAmount(kpis.costUsd)}
          </div>
        </div>

        <div className="min-w-0">
          <div className="text-[11px] text-fg-secondary">请求</div>
          <div
            data-testid="heatmap-kpi-requests"
            className="font-code mt-0.5 text-xl font-semibold tracking-tight tabular-nums text-fg"
          >
            {kpis.requests.toLocaleString("zh-CN")}
          </div>
        </div>

        <div className="min-w-0">
          <div className="text-[11px] text-fg-secondary">真实消耗 Token</div>
          <div
            data-testid="heatmap-kpi-real-tokens"
            className="font-code mt-0.5 text-xl font-semibold tracking-tight tabular-nums text-fg"
          >
            {formatTokenCount(kpis.realTokens)}
          </div>
        </div>

        <div className="min-w-0">
          <div className="text-[11px] text-fg-secondary">缓存命中率</div>
          <div
            data-testid="heatmap-kpi-cache-hit"
            className="font-code mt-0.5 text-xl font-semibold tracking-tight tabular-nums text-fg"
          >
            {kpis.requests === 0 ? "—" : `${(kpis.cacheHitRate * 100).toFixed(1)}%`}
          </div>
        </div>
      </div>

      {/* 3. 热力图网格（零用量时收敛为单行安静空态） */}
      {!hasAnyUsage ? (
        <div
          data-testid="usage-heatmap-empty"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar/40 px-3.5 py-3 text-xs text-fg-muted"
        >
          <span>暂无用量记录</span>
          {(hasOlderHistory || expanded) && (
            <button
              type="button"
              data-testid="heatmap-expand-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              <span>{expanded ? "收起更早历史" : "更早历史"}</span>
              {expanded ? (
                <ChevronUp className="h-3 w-3" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3 w-3" aria-hidden="true" />
              )}
            </button>
          )}
        </div>
      ) : (
      <div className="space-y-3.5">
        {segments.map((seg) => (
          <div
            key={seg.startDate}
            data-testid={`heatmap-segment-${seg.index}`}
            className="space-y-1.5"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="font-medium text-fg">
                  {formatZhCalendarDate(seg.startDate)} – {formatZhCalendarDate(seg.endDate)}
                </span>
                {segments.length > 1 && (
                  <span
                    data-testid={`heatmap-segment-summary-${seg.index}`}
                    className="font-code text-[11px] text-fg-secondary"
                  >
                    {formatTokenCount(seg.summary.totalTokens)} Token ·{" "}
                    {seg.summary.requests.toLocaleString("zh-CN")} 次请求 ·{" "}
                    {formatUsdAmount(seg.summary.costUsd)}
                  </span>
                )}
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <div className="w-7 shrink-0" aria-hidden="true" />
                <div
                  className="grid flex-1 gap-[3px] text-[10px] text-fg-muted"
                  style={HEATMAP_COLUMNS_GRID_STYLE}
                >
                  {seg.monthTicks.map((tick) => (
                    <div
                      key={`${seg.index}-${tick.weekIndex}-${tick.label}`}
                      className="overflow-visible whitespace-nowrap"
                      style={{ gridColumnStart: tick.weekIndex + 1 }}
                    >
                      {tick.label}
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex items-stretch gap-2">
                <div
                  className="grid w-7 shrink-0 gap-[3px] text-[10px] leading-none text-fg-muted"
                  style={WEEKDAY_GRID_STYLE}
                  aria-hidden="true"
                >
                  {HEATMAP_WEEKDAY_LABELS.map((label, idx) => (
                    <div key={idx} className="flex items-center">
                      {label}
                    </div>
                  ))}
                </div>

                <div
                  role="grid"
                  aria-label={`${formatZhCalendarDate(seg.startDate)} 至 ${formatZhCalendarDate(seg.endDate)} 每日 Token 消耗热力图`}
                  className="grid flex-1 gap-[3px]"
                  style={HEATMAP_CELLS_GRID_STYLE}
                >
                  {seg.weeks.flatMap((col) =>
                    col.map((cell) => {
                      if (cell.isFuture) {
                        return (
                          <div
                            key={cell.date}
                            aria-hidden="true"
                            className="aspect-square w-full"
                          />
                        );
                      }
                      const isSelected = selectedHeatmapDate === cell.date;
                      const dayStats = cell.day;
                      const labelText = dayStats
                        ? `${formatZhCalendarDate(cell.date)}（${formatZhWeekday(cell.date)}）：${dayStats.totalTokens.toLocaleString("zh-CN")} Token，${dayStats.requests.toLocaleString("zh-CN")} 次请求`
                        : `${formatZhCalendarDate(cell.date)}（${formatZhWeekday(cell.date)}）：无消耗`;
                      return (
                        <button
                          key={cell.date}
                          type="button"
                          data-testid={`heatmap-cell-${cell.date}`}
                          data-heatmap-level={cell.level}
                          aria-label={labelText}
                          aria-pressed={isSelected}
                          onMouseEnter={() => setHoveredCell(cell)}
                          onMouseLeave={() =>
                            setHoveredCell((cur) => (cur?.date === cell.date ? null : cur))
                          }
                          onFocus={() => setHoveredCell(cell)}
                          onBlur={() =>
                            setHoveredCell((cur) => (cur?.date === cell.date ? null : cur))
                          }
                          onClick={() =>
                            void selectHeatmapDate(isSelected ? null : cell.date)
                          }
                          className={`aspect-square w-full rounded-[2.5px] transition hover:opacity-85 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                            LEVEL_BG_CLASS[cell.level]
                          } ${
                            isSelected
                              ? "ring-2 ring-accent"
                              : cell.level === 0
                                ? "ring-1 ring-inset ring-subtle"
                                : ""
                          }`}
                        />
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          </div>
        ))}

        {/* 4. 底部悬浮详情、更早历史入口与图例 */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
          <div
            data-testid="heatmap-hover-detail"
            className="min-h-[18px] min-w-0 flex-1 text-fg-secondary"
          >
            {activeTooltipCell ? (
              activeTooltipCell.day ? (
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                  <span className="font-medium text-fg">
                    {formatZhCalendarDate(activeTooltipCell.date)}（
                    {formatZhWeekday(activeTooltipCell.date)}）
                  </span>
                  <span className="font-code">
                    总 Token {activeTooltipCell.day.totalTokens.toLocaleString("zh-CN")}
                  </span>
                  <span className="font-code">
                    真实消耗 {activeTooltipCell.day.realTokens.toLocaleString("zh-CN")}
                  </span>
                  <span className="font-code">
                    缓存命中 {activeTooltipCell.day.cachedInputTokens.toLocaleString("zh-CN")}
                  </span>
                  <span className="font-code">
                    {activeTooltipCell.day.requests.toLocaleString("zh-CN")} 次请求 ·{" "}
                    {formatUsdAmount(activeTooltipCell.day.costUsd)}
                  </span>
                  {isLocalDaemon &&
                    activeTooltipCell.day.hasGateway &&
                    activeTooltipCell.day.hasLocal && (
                      <span className="text-fg-muted">
                        （网关 {formatTokenCount(activeTooltipCell.day.gatewayTokens)} · 本机{" "}
                        {formatTokenCount(activeTooltipCell.day.localTokens)}）
                      </span>
                    )}
                </div>
              ) : (
                <span>
                  {formatZhCalendarDate(activeTooltipCell.date)}（
                  {formatZhWeekday(activeTooltipCell.date)}）：无消耗记录
                </span>
              )
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-3">
            {(hasOlderHistory || expanded) && (
              <button
                type="button"
                data-testid="heatmap-expand-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-fg-secondary transition hover:bg-hover hover:text-fg"
              >
                <span>{expanded ? "收起更早历史" : "更早历史"}</span>
                {expanded ? (
                  <ChevronUp className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                )}
              </button>
            )}

            <div className="flex items-center gap-1 text-[10.5px] text-fg-muted">
              <span>少</span>
              {([0, 1, 2, 3, 4] as const).map((lvl) => (
                <span
                  key={lvl}
                  aria-hidden="true"
                  className={`inline-block h-2.5 w-2.5 rounded-[2px] ${LEVEL_BG_CLASS[lvl]} ${
                    lvl === 0 ? "ring-1 ring-inset ring-subtle" : ""
                  }`}
                />
              ))}
              <span>多</span>
            </div>
          </div>
        </div>
      </div>
      )}
    </section>
  );
};
