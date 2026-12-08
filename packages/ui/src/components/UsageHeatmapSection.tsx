import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, HelpCircle } from "lucide-react";
import { useHarnessStore } from "../store/useHarnessStore.js";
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
  { value: "all", label: "全部来源" },
  { value: "gateway", label: "组织网关" },
  { value: "local", label: "本地直连" }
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

const MetricHelpTip: React.FC<{
  testId: string;
  label: string;
  description: string;
}> = ({ testId, label, description }) => {
  const [open, setOpen] = useState(false);
  return (
    <span className="relative inline-flex items-center">
      <button
        type="button"
        data-testid={testId}
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="inline-flex h-4 w-4 items-center justify-center rounded-full text-fg-muted transition hover:bg-hover hover:text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      {open && (
        <span
          role="tooltip"
          className="shadow-popover pointer-events-none absolute left-1/2 top-full z-30 mt-1.5 w-60 -translate-x-1/2 rounded-lg border border-subtle bg-elevated px-2.5 py-2 text-[11px] font-normal leading-relaxed text-fg"
        >
          {description}
        </span>
      )}
    </span>
  );
};

/**
 * 渲染个人 Token 消耗 2×2 核心指标与 53 周对齐每日热力图（支持跨段展开与点击按日筛选明细）。
 *
 * @author ding.shichen
 */
export const UsageHeatmapSection: React.FC<{
  highlightedAnchor?: string | null;
  todayKey?: string;
}> = ({ highlightedAnchor = null, todayKey }) => {
  const {
    executionMode,
    myUsageHeatmap,
    localUsageHeatmap,
    selectedHeatmapDate,
    accountUsageLoading,
    selectHeatmapDate
  } = useHarnessStore();

  const isLocalDaemon = executionMode === "local-daemon";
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

  const { kpis, segments, hasOlderHistory, totalHistoricalSegments } = viewModel;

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

  return (
    <section
      data-testid="usage-heatmap-section"
      data-setting-anchor="usage-heatmap"
      className={`space-y-4 rounded-xl border border-subtle bg-sidebar p-4 ${
        highlightedAnchor === "usage-heatmap" ? "ring-2 ring-accent/50 transition" : ""
      }`}
    >
      {/* 1. 顶部 2×2 核心 KPI 区块 */}
      <div className="grid grid-cols-2 gap-x-6 gap-y-4">
        <div className="min-w-0">
          <div className="text-xs text-fg-secondary">总成本</div>
          <div
            data-testid="heatmap-kpi-cost"
            className="font-code mt-1 text-2xl font-semibold tracking-tight tabular-nums text-fg"
          >
            {formatUsdAmount(kpis.costUsd)}
          </div>
          {isLocalDaemon && kpis.localTokens > 0 && (
            <div className="mt-0.5 text-[10.5px] text-fg-muted">
              仅统计组织网关费用；本地直连 {formatTokenCount(kpis.localTokens)} Token 不计 USD
            </div>
          )}
        </div>

        <div className="min-w-0">
          <div className="text-xs text-fg-secondary">总请求数</div>
          <div
            data-testid="heatmap-kpi-requests"
            className="font-code mt-1 text-2xl font-semibold tracking-tight tabular-nums text-fg"
          >
            {kpis.requests.toLocaleString("zh-CN")}
          </div>
          {isLocalDaemon && kpis.localRequests > 0 && (
            <div className="mt-0.5 text-[10.5px] text-fg-muted">
              含本地直连 {kpis.localRequests.toLocaleString("zh-CN")} 轮
            </div>
          )}
        </div>

        <div className="min-w-0">
          <div className="flex items-center gap-1 text-xs text-fg-secondary">
            <span>真实消耗 Tokens</span>
            <MetricHelpTip
              testId="heatmap-help-real-tokens"
              label="真实消耗 Tokens 计算说明"
              description="总 Tokens 扣除缓存命中输入 Tokens（输入 - 缓存命中 + 输出）；若模型未上报缓存指标则等同总 Tokens。"
            />
          </div>
          <div
            data-testid="heatmap-kpi-real-tokens"
            className="font-code mt-1 text-2xl font-semibold tracking-tight tabular-nums text-fg"
            title={`${kpis.realTokens.toLocaleString("zh-CN")} Token（总计 ${kpis.totalTokens.toLocaleString("zh-CN")} Token）`}
          >
            {formatTokenCount(kpis.realTokens)}
          </div>
        </div>

        <div className="min-w-0">
          <div className="flex items-center gap-1 text-xs text-fg-secondary">
            <span>缓存命中率</span>
            <MetricHelpTip
              testId="heatmap-help-cache-hit"
              label="缓存命中率计算说明"
              description="缓存命中输入 Tokens ÷ 总输入 Tokens，反映上下文前缀缓存的复用比例。"
            />
          </div>
          <div
            data-testid="heatmap-kpi-cache-hit"
            className="font-code mt-1 text-2xl font-semibold tracking-tight tabular-nums text-fg"
            title={`缓存命中 ${kpis.cachedInputTokens.toLocaleString("zh-CN")} / 总输入 ${kpis.inputTokens.toLocaleString("zh-CN")}`}
          >
            {(kpis.cacheHitRate * 100).toFixed(1)}%
          </div>
        </div>
      </div>

      {/* 2. 中央分隔线与展开/收起按钮 */}
      <div className="relative flex items-center py-1">
        <div className="h-px w-full bg-subtle" />
        <button
          type="button"
          data-testid="heatmap-expand-toggle"
          disabled={!hasOlderHistory && !expanded}
          aria-expanded={expanded}
          aria-label={
            expanded
              ? "收起更早 53 周热力图"
              : hasOlderHistory
                ? `展开更早 53 周热力图（共 ${totalHistoricalSegments} 段）`
                : "暂无更早 53 周历史记录"
          }
          title={
            expanded
              ? "收起为最近 53 周"
              : hasOlderHistory
                ? `展开全部 ${totalHistoricalSegments} 段历史`
                : "暂无更早于 53 周的记录"
          }
          onClick={() => setExpanded((prev) => !prev)}
          className="absolute left-1/2 inline-flex h-6 w-6 -translate-x-1/2 items-center justify-center rounded-full border border-strong bg-elevated text-fg-secondary transition hover:bg-hover hover:text-fg disabled:cursor-default disabled:opacity-45"
        >
          {expanded ? (
            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>
      </div>

      {/* 3. 热力图标题与控制条 */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-fg">用量热力图</h3>
              {accountUsageLoading && (
                <span className="text-[10.5px] text-fg-muted">同步中...</span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] text-fg-secondary">
              最近 53 周的每日用量；展开后每 53 周一段往前排，各段颜色深浅可以直接对比
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {isLocalDaemon && (
              <div
                data-testid="heatmap-source-filter"
                role="group"
                aria-label="热力图数据来源"
                className="inline-flex rounded-lg border border-subtle bg-elevated p-0.5"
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
                      className={`rounded-md px-2 py-0.5 text-[10.5px] font-medium transition ${
                        selected
                          ? "bg-accent-soft text-accent"
                          : "text-fg-secondary hover:bg-hover"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}

            <Select
              aria-label="热力图度量指标"
              data-testid="heatmap-metric-select"
              value={metric}
              onChange={(e) => setMetric(e.target.value as HeatmapMetric)}
              controlSize="xs"
              className="px-2 text-[11px]"
            >
              {METRIC_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>
        </div>

        {/* 4. 每段 53 周热力网格 */}
        <div className="space-y-4">
          {segments.map((seg) => (
            <div
              key={seg.startDate}
              data-testid={`heatmap-segment-${seg.index}`}
              className="space-y-1.5"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-semibold text-fg">
                    {formatZhCalendarDate(seg.startDate)} – {formatZhCalendarDate(seg.endDate)}
                  </span>
                  <span className="font-code text-[11px] text-fg-secondary">
                    {formatTokenCount(seg.summary.totalTokens)} Token ·{" "}
                    {seg.summary.requests.toLocaleString("zh-CN")} 次请求 ·{" "}
                    {formatUsdAmount(seg.summary.costUsd)}
                  </span>
                </div>
              </div>

              {/* 网格容器 */}
              <div className="space-y-1">
                {/* 月份刻度行 */}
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

                {/* 星期轴 + 53×7 单元格 */}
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
                            } ${isSelected ? "ring-2 ring-accent" : ""}`}
                          />
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* 5. 底部悬浮详情条与图例 */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px]">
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
                        （网关 {formatTokenCount(activeTooltipCell.day.gatewayTokens)} · 本地直连{" "}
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

          <div className="flex shrink-0 items-center gap-1 text-[10.5px] text-fg-muted">
            <span>少</span>
            {([0, 1, 2, 3, 4] as const).map((lvl) => (
              <span
                key={lvl}
                aria-hidden="true"
                className={`inline-block h-2.5 w-2.5 rounded-[2px] ${LEVEL_BG_CLASS[lvl]}`}
              />
            ))}
            <span>多</span>
          </div>
        </div>
      </div>
    </section>
  );
};
