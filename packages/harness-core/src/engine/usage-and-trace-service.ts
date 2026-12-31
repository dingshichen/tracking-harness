import {
  normalizeTracePolicy,
  type HarnessSettings,
  type IHarnessDriver,
  type LocalUsageHeatmap,
  type LocalUsageHeatmapDay,
  type LocalUsageSummary,
  type TokenUsageSource,
  type TokenUsageSummary,
  type TraceRunSummary,
  type TraceSpanPayload,
  type TraceSpanSummary,
  type TraceStorageStats
} from "@tracking-harness/protocol";
import type { HarnessTraceLogger } from "../trace/trace-logger.js";
import {
  applyTokenUsageToSessionSummary,
  createEmptySessionUsageSummary,
  createEmptySourceTotals,
  isSameUsageModelBucket,
  type RawTokenCounts
} from "../utils/tokens.js";
import type { ResolvedModelExecutionTarget } from "./engine-types.js";
import type { SessionRuntimeState } from "./session-runtime-state.js";

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function resolveLocalTimeZone(raw?: string): string {
  const candidate = raw?.trim();
  if (candidate) {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: candidate });
      return candidate;
    } catch {
      // 无效时区回退本机默认时区
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function formatDateKeyInTimeZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [y = 1970, m = 1, d = 1] = dateKey.split("-").map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return shifted.toISOString().slice(0, 10);
}

/**
 * 负责本地每日 Token 用量持久化汇总与任务执行追踪（Trace）查询与清理。
 *
 * @author ding.shichen
 */
export class UsageAndTraceService {
  private readonly driver: IHarnessDriver;
  private readonly traceLogger: HarnessTraceLogger;
  private readonly runtimeState: SessionRuntimeState;
  private localUsageWriteQueue: Promise<void> = Promise.resolve();

  constructor(deps: {
    driver: IHarnessDriver;
    traceLogger: HarnessTraceLogger;
    runtimeState: SessionRuntimeState;
  }) {
    this.driver = deps.driver;
    this.traceLogger = deps.traceLogger;
    this.runtimeState = deps.runtimeState;
  }

  getTraceLogger(): HarnessTraceLogger {
    return this.traceLogger;
  }

  resolveTokenUsageSource(target: ResolvedModelExecutionTarget): TokenUsageSource {
    if (target.config.provider === "mock") return "mock";
    return target.viaControlPlaneGateway ? "org_gateway" : "local_direct";
  }

  buildTurnTokenUsageSummary(
    counts: RawTokenCounts,
    target: ResolvedModelExecutionTarget
  ): TokenUsageSummary {
    return {
      inputTokens: counts.inputTokens,
      outputTokens: counts.outputTokens,
      cachedInputTokens: counts.cachedInputTokens,
      reasoningTokens: counts.reasoningTokens,
      totalTokens: counts.totalTokens,
      source: this.resolveTokenUsageSource(target),
      providerType: target.config.provider,
      modelId: target.config.id,
      modelKey: target.config.model,
      modelLabel: target.config.label || target.config.model
    };
  }

  /**
   * 按本机当前日历日分桶将本地运行模型的 Token 消耗（绝不含密钥或敏感正文）持久化到 kvStore，
   * 供 Desktop 本地直连自定义供应商与跨会话汇总查询。
   *
   * @author ding.shichen
   */
  recordLocalUsage(usage: TokenUsageSummary): Promise<void> {
    if (usage.totalTokens <= 0) return Promise.resolve();
    const task = this.localUsageWriteQueue.then(async () => {
      const dateKey = formatDateKeyInTimeZone(new Date(), resolveLocalTimeZone());
      const ns = ["usage", "daily_v1"];
      const existing = await this.driver.persistence.kvStore.get(ns, dateKey).catch(() => null);
      const prevEntries = Array.isArray(existing?.value?.entries)
        ? (existing.value.entries as Array<TokenUsageSummary & { turns?: number }>)
        : [];

      const modelId = usage.modelId?.trim() || undefined;
      const modelKey = usage.modelKey || modelId || "unknown-model";
      const modelLabel = usage.modelLabel || modelKey;
      let matched = false;
      const nextEntries = prevEntries.map((entry) => {
        if (
          isSameUsageModelBucket(entry, {
            source: usage.source,
            providerType: usage.providerType,
            modelId,
            modelKey
          })
        ) {
          matched = true;
          return {
            ...entry,
            ...(modelId ? { modelId } : {}),
            modelKey,
            modelLabel,
            inputTokens: (entry.inputTokens ?? 0) + usage.inputTokens,
            outputTokens: (entry.outputTokens ?? 0) + usage.outputTokens,
            cachedInputTokens: (entry.cachedInputTokens ?? 0) + usage.cachedInputTokens,
            reasoningTokens: (entry.reasoningTokens ?? 0) + usage.reasoningTokens,
            totalTokens: (entry.totalTokens ?? 0) + usage.totalTokens,
            turns: (entry.turns ?? 1) + 1
          };
        }
        return entry;
      });
      if (!matched) {
        nextEntries.push({
          ...usage,
          ...(modelId ? { modelId } : {}),
          modelKey,
          modelLabel,
          turns: 1
        });
      }

      await this.driver.persistence.kvStore.put(ns, dateKey, {
        date: dateKey,
        entries: nextEntries
      });
    });
    this.localUsageWriteQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  /**
   * 汇总本机守护进程 / 沙箱近期（today / 7d / 30d）各来源口径的模型 Token 用量，
   * 与中控网关 `/api/me/usage` 互相补充且不混算商业计费金额。
   *
   * @author ding.shichen
   */
  async getLocalUsageSummary(
    range: "today" | "7d" | "30d" = "30d",
    timezone?: string
  ): Promise<LocalUsageSummary> {
    await this.localUsageWriteQueue;
    const now = new Date();
    const tz = resolveLocalTimeZone(timezone);
    const todayKey = formatDateKeyInTimeZone(now, tz);
    const daysBack = range === "today" ? 0 : range === "7d" ? 6 : 29;
    const fromKey = shiftDateKey(todayKey, -daysBack);
    const [fy = 1970, fm = 1, fd = 1] = fromKey.split("-").map(Number);
    const fromDate = new Date(Date.UTC(fy, fm - 1, fd, 0, 0, 0, 0));

    const records = await this.driver.persistence.kvStore
      .list(["usage", "daily_v1"], 4000, 0)
      .catch(() => []);

    let agg = createEmptySessionUsageSummary();
    for (const rec of records) {
      const dateKey = typeof rec.value?.date === "string" ? rec.value.date : rec.key;
      if (dateKey < fromKey || dateKey > todayKey) continue;
      const entries = Array.isArray(rec.value?.entries)
        ? (rec.value.entries as Array<TokenUsageSummary & { turns?: number }>)
        : [];
      for (const entry of entries) {
        agg = applyTokenUsageToSessionSummary(agg, entry, Math.max(1, entry.turns ?? 1));
      }
    }

    return {
      range,
      from: fromDate.toISOString(),
      to: now.toISOString(),
      totals: {
        inputTokens: agg.inputTokens,
        outputTokens: agg.outputTokens,
        cachedInputTokens: agg.cachedInputTokens,
        reasoningTokens: agg.reasoningTokens,
        totalTokens: agg.totalTokens,
        turns: agg.turns
      },
      bySource: agg.bySource,
      byModel: agg.byModel
    };
  }

  /**
   * 汇总本机守护进程全历史按日与来源（org_gateway / local_direct / mock / unknown）分桶的 Token 消耗，
   * 供 Desktop 端热力图与中控网关数据按日合并去重展示。
   *
   * @author ding.shichen
   */
  async getLocalUsageHeatmap(timezone?: string): Promise<LocalUsageHeatmap> {
    await this.localUsageWriteQueue;
    const resolvedTz = resolveLocalTimeZone(timezone);
    const records = await this.driver.persistence.kvStore
      .list(["usage", "daily_v1"], 5000, 0)
      .catch(() => []);

    const byDate = new Map<string, LocalUsageHeatmapDay>();

    for (const rec of records) {
      const dateKey = typeof rec.value?.date === "string" ? rec.value.date : rec.key;
      if (!DATE_KEY_RE.test(dateKey)) continue;
      const entries = Array.isArray(rec.value?.entries)
        ? (rec.value.entries as Array<TokenUsageSummary & { turns?: number }>)
        : [];
      if (entries.length === 0) continue;

      let dayBucket = byDate.get(dateKey);
      if (!dayBucket) {
        dayBucket = {
          date: dateKey,
          bySource: {
            org_gateway: createEmptySourceTotals(),
            local_direct: createEmptySourceTotals(),
            mock: createEmptySourceTotals(),
            unknown: createEmptySourceTotals()
          }
        };
        byDate.set(dateKey, dayBucket);
      }

      for (const entry of entries) {
        const source: TokenUsageSource = entry.source ?? "unknown";
        const bucket = dayBucket.bySource[source];
        const inTok = Math.max(0, Math.floor(entry.inputTokens ?? 0));
        const outTok = Math.max(0, Math.floor(entry.outputTokens ?? 0));
        const cachedTok = Math.max(0, Math.floor(entry.cachedInputTokens ?? 0));
        const reasonTok = Math.max(0, Math.floor(entry.reasoningTokens ?? 0));
        const totTok = Math.max(0, Math.floor(entry.totalTokens ?? inTok + outTok));
        const turns = Math.max(1, Math.floor(entry.turns ?? 1));
        bucket.inputTokens += inTok;
        bucket.outputTokens += outTok;
        bucket.cachedInputTokens += cachedTok;
        bucket.reasoningTokens += reasonTok;
        bucket.totalTokens += totTok;
        bucket.turns += turns;
      }
    }

    const days = Array.from(byDate.values())
      .filter((day) =>
        Object.values(day.bySource).some((s) => s.totalTokens > 0 || s.turns > 0)
      )
      .sort((a, b) => a.date.localeCompare(b.date));

    return {
      timezone: resolvedTz,
      earliestDate: days[0]?.date ?? null,
      days
    };
  }

  /**
   * 列出指定会话下的全部任务执行追踪轮次摘要。
   *
   * @author ding.shichen
   */
  async listTraceRuns(sessionId: string): Promise<{ runs: TraceRunSummary[] }> {
    const activeTracer = this.runtimeState.activeRunTracers.get(sessionId);
    if (activeTracer) {
      await activeTracer.flush();
    }
    const runs = (await this.driver.persistence.traces?.listRunsBySession(sessionId)) ?? [];
    return { runs };
  }

  /**
   * 查询单轮执行汇总及其全部步骤跨度（仅返回摘要，大载荷按需懒加载）。
   *
   * @author ding.shichen
   */
  async getTraceRunDetail(
    sessionId: string,
    runId: string
  ): Promise<{ run: TraceRunSummary; spans: TraceSpanSummary[] }> {
    const activeTracer = this.runtimeState.activeRunTracers.get(sessionId);
    if (activeTracer?.runId === runId) {
      await activeTracer.flush();
    }
    const detail = await this.driver.persistence.traces?.getRunDetail(sessionId, runId);
    if (!detail) {
      throw new Error(`Trace run not found: ${runId}`);
    }
    return detail;
  }

  /**
   * 按需懒加载单个追踪跨度节点的完整提示词消息栈或完整工具输入输出载荷。
   *
   * @author ding.shichen
   */
  async getTraceSpanPayload(
    sessionId: string,
    spanId: string
  ): Promise<{ payload: TraceSpanPayload | null }> {
    const activeTracer = this.runtimeState.activeRunTracers.get(sessionId);
    if (activeTracer) {
      await activeTracer.flush();
    }
    const payload =
      (await this.driver.persistence.traces?.getSpanPayload(sessionId, spanId)) ?? null;
    return { payload };
  }

  /**
   * 获取当前详细追踪载荷占用的存储统计与滚动日志文件路径。
   *
   * @author ding.shichen
   */
  async getTraceStorageStats(rawSettings: HarnessSettings): Promise<TraceStorageStats> {
    const policy = normalizeTracePolicy(rawSettings.tracePolicy);
    const maxStorageBytes = policy.maxStorageMb * 1024 * 1024;
    const traceLogPath = this.traceLogger.getLogFilePath();
    if (!this.driver.persistence.traces) {
      return {
        runCount: 0,
        spanCount: 0,
        fullSpanCount: 0,
        payloadBytes: 0,
        maxStorageBytes,
        ...(traceLogPath ? { traceLogPath } : {})
      };
    }
    return this.driver.persistence.traces.getStorageStats({
      maxStorageBytes,
      traceLogPath
    });
  }

  /**
   * 手动清空全部历史详细追踪大体积载荷（保留所有耗时、次数与瀑布流骨架），
   * 并联动清理磁盘滚动追踪日志文件（agent-trace.jsonl*）。
   *
   * @author ding.shichen
   */
  async clearTracePayloads(): Promise<{ clearedSpans: number; freedBytes: number }> {
    const dbCleared = this.driver.persistence.traces
      ? await this.driver.persistence.traces.prunePayloads({ clearAll: true })
      : { clearedSpans: 0, freedBytes: 0 };
    const logCleared = await this.traceLogger.clearLogFiles();
    return {
      clearedSpans: dbCleared.clearedSpans,
      freedBytes: dbCleared.freedBytes + logCleared.freedBytes
    };
  }
}
