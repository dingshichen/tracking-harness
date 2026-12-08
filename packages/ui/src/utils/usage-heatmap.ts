import type {
  LocalUsageHeatmap,
  UsageHeatmapDay
} from "@tracking-harness/protocol";

export const HEATMAP_WEEKS_PER_SEGMENT = 53;
export const HEATMAP_DAYS_PER_WEEK = 7;
export const HEATMAP_WEEKDAY_LABELS = ["周一", "", "周三", "", "周五", "", "周日"] as const;
const MAX_HEATMAP_SEGMENTS = 20;

export type HeatmapSourceFilter = "all" | "gateway" | "local";
export type HeatmapMetric = "totalTokens" | "realTokens" | "requests" | "costUsd";
export type HeatmapLevel = 0 | 1 | 2 | 3 | 4;

export interface HeatmapMergedDay {
  date: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  realTokens: number;
  costUsd: number;
  gatewayTokens: number;
  gatewayRequests: number;
  localTokens: number;
  localRequests: number;
  hasGateway: boolean;
  hasLocal: boolean;
}

export interface HeatmapKpiTotals {
  costUsd: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  realTokens: number;
  cacheHitRate: number;
  localTokens: number;
  localRequests: number;
  activeDays: number;
}

export interface HeatmapCellData {
  date: string;
  isFuture: boolean;
  day: HeatmapMergedDay | null;
  metricValue: number;
  level: HeatmapLevel;
}

export interface HeatmapMonthTick {
  weekIndex: number;
  label: string;
}

export interface HeatmapSegment {
  index: number;
  startDate: string;
  endDate: string;
  weeks: HeatmapCellData[][];
  monthTicks: HeatmapMonthTick[];
  summary: HeatmapKpiTotals;
}

export interface HeatmapViewModel {
  segments: HeatmapSegment[];
  kpis: HeatmapKpiTotals;
  hasOlderHistory: boolean;
  totalHistoricalSegments: number;
  maxMetricValue: number;
  metric: HeatmapMetric;
  displayStartDate: string;
  displayEndDate: string;
}

/**
 * 获取当前浏览器/运行环境的 IANA 时区标识，异常时回退为 UTC。
 * @author ding.shichen
 */
export function getBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * 将 Date 格式化为指定时区（默认本地时区）的 YYYY-MM-DD 日历日键。
 * @author ding.shichen
 */
export function formatLocalDateKey(date: Date = new Date(), timeZone?: string): string {
  const tz = timeZone || getBrowserTimeZone();
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(date);
    const year = parts.find((p) => p.type === "year")?.value ?? "1970";
    const month = parts.find((p) => p.type === "month")?.value ?? "01";
    const day = parts.find((p) => p.type === "day")?.value ?? "01";
    return `${year}-${month}-${day}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/**
 * 对 YYYY-MM-DD 日历日键做纯日历天数偏移（不受夏令时影响）。
 * @author ding.shichen
 */
export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [y = 1970, m = 1, d = 1] = dateKey.split("-").map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return shifted.toISOString().slice(0, 10);
}

/**
 * 返回指定日期对应的周一基索引（0=周一 .. 6=周日）。
 * @author ding.shichen
 */
export function getIsoWeekdayMondayIndex(dateKey: string): number {
  const [y = 1970, m = 1, d = 1] = dateKey.split("-").map(Number);
  const utcDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return (utcDay + 6) % 7;
}

/**
 * 将 YYYY-MM-DD 格式化为中文日期标签（例如 `2026年12月6日`）。
 * @author ding.shichen
 */
export function formatZhCalendarDate(dateKey: string): string {
  const [y = 1970, m = 1, d = 1] = dateKey.split("-").map(Number);
  return `${y}年${m}月${d}日`;
}

/**
 * 返回 YYYY-MM-DD 的中文星期标签。
 * @author ding.shichen
 */
export function formatZhWeekday(dateKey: string): string {
  const names = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;
  return names[getIsoWeekdayMondayIndex(dateKey)] ?? "周一";
}

function createEmptyMergedDay(date: string): HeatmapMergedDay {
  return {
    date,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    realTokens: 0,
    costUsd: 0,
    gatewayTokens: 0,
    gatewayRequests: 0,
    localTokens: 0,
    localRequests: 0,
    hasGateway: false,
    hasLocal: false
  };
}

export function createEmptyHeatmapKpis(): HeatmapKpiTotals {
  return {
    costUsd: 0,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    realTokens: 0,
    cacheHitRate: 0,
    localTokens: 0,
    localRequests: 0,
    activeDays: 0
  };
}

/**
 * 合并中控组织网关与桌面本机直连每日消耗：
 * 自动剔除本机中重复记录的 `org_gateway` 副本并过滤 `mock` 模拟流量，支持按来源过滤。
 * @author ding.shichen
 */
export function mergeUsageHeatmapDays(params: {
  gatewayDays?: readonly UsageHeatmapDay[] | null;
  localHeatmap?: LocalUsageHeatmap | null;
  sourceFilter?: HeatmapSourceFilter;
}): Map<string, HeatmapMergedDay> {
  const sourceFilter = params.sourceFilter ?? "all";
  const merged = new Map<string, HeatmapMergedDay>();

  if (sourceFilter !== "local" && Array.isArray(params.gatewayDays)) {
    for (const item of params.gatewayDays) {
      if (!item?.date) continue;
      const entry = merged.get(item.date) ?? createEmptyMergedDay(item.date);
      const reqs = Math.max(0, Math.floor(item.requests ?? 0));
      const inTok = Math.max(0, Math.floor(item.inputTokens ?? 0));
      const outTok = Math.max(0, Math.floor(item.outputTokens ?? 0));
      const cachedTok = Math.max(0, Math.floor(item.cachedInputTokens ?? 0));
      const reasonTok = Math.max(0, Math.floor(item.reasoningTokens ?? 0));
      const totTok = Math.max(0, Math.floor(item.totalTokens ?? 0));
      const realTok = Math.max(0, Math.floor(item.realTokens ?? Math.max(0, totTok - cachedTok)));
      const cost = Math.max(0, Number(item.costUsd ?? 0));

      entry.requests += reqs;
      entry.inputTokens += inTok;
      entry.outputTokens += outTok;
      entry.cachedInputTokens += cachedTok;
      entry.reasoningTokens += reasonTok;
      entry.totalTokens += totTok;
      entry.realTokens += realTok;
      entry.costUsd += cost;
      entry.gatewayTokens += totTok;
      entry.gatewayRequests += reqs;
      if (reqs > 0 || totTok > 0) entry.hasGateway = true;

      merged.set(item.date, entry);
    }
  }

  if (sourceFilter !== "gateway" && params.localHeatmap?.days) {
    for (const item of params.localHeatmap.days) {
      if (!item?.date || !item.bySource) continue;
      // 仅采信 local_direct 与 unknown；严格剔除 org_gateway 副本与 mock 流量
      const direct = item.bySource.local_direct;
      const unknown = item.bySource.unknown;
      const inTok = Math.max(0, (direct?.inputTokens ?? 0) + (unknown?.inputTokens ?? 0));
      const outTok = Math.max(0, (direct?.outputTokens ?? 0) + (unknown?.outputTokens ?? 0));
      const cachedTok = Math.max(0, (direct?.cachedInputTokens ?? 0) + (unknown?.cachedInputTokens ?? 0));
      const reasonTok = Math.max(0, (direct?.reasoningTokens ?? 0) + (unknown?.reasoningTokens ?? 0));
      const totTok = Math.max(0, (direct?.totalTokens ?? 0) + (unknown?.totalTokens ?? 0));
      const turns = Math.max(0, (direct?.turns ?? 0) + (unknown?.turns ?? 0));
      if (totTok <= 0 && turns <= 0) continue;

      const entry = merged.get(item.date) ?? createEmptyMergedDay(item.date);
      const realTok = Math.max(0, totTok - cachedTok);
      entry.requests += turns;
      entry.inputTokens += inTok;
      entry.outputTokens += outTok;
      entry.cachedInputTokens += cachedTok;
      entry.reasoningTokens += reasonTok;
      entry.totalTokens += totTok;
      entry.realTokens += realTok;
      entry.localTokens += totTok;
      entry.localRequests += turns;
      entry.hasLocal = true;

      merged.set(item.date, entry);
    }
  }

  return merged;
}

export function getMetricValueFromDay(
  day: HeatmapMergedDay | null | undefined,
  metric: HeatmapMetric
): number {
  if (!day) return 0;
  switch (metric) {
    case "realTokens":
      return day.realTokens;
    case "requests":
      return day.requests;
    case "costUsd":
      return day.costUsd;
    case "totalTokens":
    default:
      return day.totalTokens;
  }
}

/**
 * 基于全局最大值与平方根平滑曲线计算 0~4 档热力等级，确保跨 53 周分段色阶可直接对比。
 * @author ding.shichen
 */
export function computeHeatmapLevel(value: number, globalMax: number): HeatmapLevel {
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(globalMax) || globalMax <= 0) {
    return 0;
  }
  const score = Math.sqrt(Math.min(1, value / globalMax));
  if (score <= 0.25) return 1;
  if (score <= 0.5) return 2;
  if (score <= 0.75) return 3;
  return 4;
}

function accumulateDayIntoKpi(acc: HeatmapKpiTotals, day: HeatmapMergedDay): void {
  acc.costUsd += day.costUsd;
  acc.requests += day.requests;
  acc.inputTokens += day.inputTokens;
  acc.outputTokens += day.outputTokens;
  acc.cachedInputTokens += day.cachedInputTokens;
  acc.reasoningTokens += day.reasoningTokens;
  acc.totalTokens += day.totalTokens;
  acc.realTokens += day.realTokens;
  acc.localTokens += day.localTokens;
  acc.localRequests += day.localRequests;
  if (day.totalTokens > 0 || day.requests > 0) {
    acc.activeDays += 1;
  }
}

function finalizeKpiTotals(acc: HeatmapKpiTotals): HeatmapKpiTotals {
  return {
    ...acc,
    cacheHitRate: acc.inputTokens > 0 ? Math.min(1, acc.cachedInputTokens / acc.inputTokens) : 0
  };
}

function buildMonthTicks(weeks: HeatmapCellData[][]): HeatmapMonthTick[] {
  const ticks: HeatmapMonthTick[] = [];
  for (let w = 0; w < weeks.length; w++) {
    const col = weeks[w]!;
    const activeCells = col.filter((c) => !c.isFuture);
    if (activeCells.length === 0) continue;

    const firstDayOfMonthCell = activeCells.find((c) => c.date.endsWith("-01"));
    if (firstDayOfMonthCell) {
      const monthNum = Number(firstDayOfMonthCell.date.slice(5, 7));
      const last = ticks[ticks.length - 1];
      // 若第 1 列就切到下个月，替换掉第 0 列的半截起始月份，防止标签重叠
      if (last && w - last.weekIndex < 2) {
        if (last.weekIndex === 0) {
          ticks.pop();
          ticks.push({ weekIndex: w, label: `${monthNum}月` });
        }
      } else {
        ticks.push({ weekIndex: w, label: `${monthNum}月` });
      }
      continue;
    }

    if (w === 0) {
      const monthNum = Number(activeCells[0]!.date.slice(5, 7));
      ticks.push({ weekIndex: 0, label: `${monthNum}月` });
    }
  }
  return ticks;
}

function buildSingleSegment(params: {
  index: number;
  startDate: string;
  displayEndDate: string;
  mergedMap: Map<string, HeatmapMergedDay>;
  metric: HeatmapMetric;
  maxMetricValue: number;
}): HeatmapSegment {
  const { index, startDate, displayEndDate, mergedMap, metric, maxMetricValue } = params;
  const weeks: HeatmapCellData[][] = [];
  const kpiAcc = createEmptyHeatmapKpis();

  let cursor = startDate;
  for (let w = 0; w < HEATMAP_WEEKS_PER_SEGMENT; w++) {
    const col: HeatmapCellData[] = [];
    for (let d = 0; d < HEATMAP_DAYS_PER_WEEK; d++) {
      const isFuture = cursor > displayEndDate;
      const day = !isFuture ? (mergedMap.get(cursor) ?? null) : null;
      if (day) {
        accumulateDayIntoKpi(kpiAcc, day);
      }
      const metricValue = getMetricValueFromDay(day, metric);
      col.push({
        date: cursor,
        isFuture,
        day,
        metricValue,
        level: isFuture ? 0 : computeHeatmapLevel(metricValue, maxMetricValue)
      });
      cursor = shiftDateKey(cursor, 1);
    }
    weeks.push(col);
  }

  return {
    index,
    startDate,
    endDate: displayEndDate,
    weeks,
    monthTicks: buildMonthTicks(weeks),
    summary: finalizeKpiTotals(kpiAcc)
  };
}

/**
 * 构建 53 周对齐的热力图分段视图模型：
 * - 第 0 段为最近 53 周（按周对齐周一至周日，含当前未满一周的未来占位）；
 * - 存在更早数据时可展开并按每 53 周一段继续往前排；
 * - 所有分段共享同一全局色阶上限，颜色深浅可直接跨段对比。
 * @author ding.shichen
 */
export function buildHeatmapViewModel(params: {
  mergedMap: Map<string, HeatmapMergedDay>;
  metric: HeatmapMetric;
  expanded: boolean;
  todayKey?: string;
}): HeatmapViewModel {
  const todayKey = params.todayKey ?? formatLocalDateKey(new Date());
  const currentWeekMonday = shiftDateKey(todayKey, -getIsoWeekdayMondayIndex(todayKey));
  const firstSegmentStart = shiftDateKey(
    currentWeekMonday,
    -(HEATMAP_WEEKS_PER_SEGMENT - 1) * HEATMAP_DAYS_PER_WEEK
  );

  let earliestDate: string | null = null;
  for (const [dateKey, day] of params.mergedMap.entries()) {
    if (dateKey > todayKey) continue;
    if (day.totalTokens <= 0 && day.requests <= 0) continue;
    if (!earliestDate || dateKey < earliestDate) {
      earliestDate = dateKey;
    }
  }

  const hasOlderHistory = Boolean(earliestDate && earliestDate < firstSegmentStart);

  // 计算总历史分段数
  let totalHistoricalSegments = 1;
  if (hasOlderHistory && earliestDate) {
    let probeStart = firstSegmentStart;
    while (probeStart > earliestDate && totalHistoricalSegments < MAX_HEATMAP_SEGMENTS) {
      const prevEnd = shiftDateKey(probeStart, -1);
      probeStart = shiftDateKey(prevEnd, -(HEATMAP_WEEKS_PER_SEGMENT * HEATMAP_DAYS_PER_WEEK - 1));
      totalHistoricalSegments += 1;
    }
  }

  // 决定各分段区间边界
  const segmentRanges: Array<{ startDate: string; displayEndDate: string }> = [
    { startDate: firstSegmentStart, displayEndDate: todayKey }
  ];
  if (params.expanded && hasOlderHistory && earliestDate) {
    let cursorStart = firstSegmentStart;
    while (cursorStart > earliestDate && segmentRanges.length < MAX_HEATMAP_SEGMENTS) {
      const segEnd = shiftDateKey(cursorStart, -1);
      const segStart = shiftDateKey(segEnd, -(HEATMAP_WEEKS_PER_SEGMENT * HEATMAP_DAYS_PER_WEEK - 1));
      segmentRanges.push({ startDate: segStart, displayEndDate: segEnd });
      cursorStart = segStart;
    }
  }

  // 全历史非未来活跃日共同决定全局最大值，避免展开切换引起色阶跳动且支持跨段直接对比
  let maxMetricValue = 0;
  for (const [dateKey, day] of params.mergedMap.entries()) {
    if (dateKey > todayKey) continue;
    const val = getMetricValueFromDay(day, params.metric);
    if (val > maxMetricValue) {
      maxMetricValue = val;
    }
  }

  const segments = segmentRanges.map((range, idx) =>
    buildSingleSegment({
      index: idx,
      startDate: range.startDate,
      displayEndDate: range.displayEndDate,
      mergedMap: params.mergedMap,
      metric: params.metric,
      maxMetricValue
    })
  );

  // 汇总当前展示所有分段的总 KPI
  const kpiAcc = createEmptyHeatmapKpis();
  const visibleStart = segments[segments.length - 1]?.startDate ?? firstSegmentStart;
  const visibleEnd = segments[0]?.endDate ?? todayKey;
  for (const [dateKey, day] of params.mergedMap.entries()) {
    if (dateKey < visibleStart || dateKey > visibleEnd) continue;
    accumulateDayIntoKpi(kpiAcc, day);
  }

  return {
    segments,
    kpis: finalizeKpiTotals(kpiAcc),
    hasOlderHistory,
    totalHistoricalSegments,
    maxMetricValue,
    metric: params.metric,
    displayStartDate: visibleStart,
    displayEndDate: visibleEnd
  };
}
