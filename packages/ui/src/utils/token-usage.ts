import type {
  HarnessEventEnvelope,
  LlmProviderId,
  LocalUsageSummary,
  SessionUsageModelItem,
  SessionUsageSourceTotals,
  SessionUsageSummary,
  TokenUsageSource,
  TokenUsageSummary
} from "@tracking-harness/protocol";

function createEmptySourceTotals(): SessionUsageSourceTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    turns: 0
  };
}

export function createEmptySessionUsage(): SessionUsageSummary {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    turns: 0,
    bySource: {
      org_gateway: createEmptySourceTotals(),
      local_direct: createEmptySourceTotals(),
      mock: createEmptySourceTotals(),
      unknown: createEmptySourceTotals()
    },
    byModel: []
  };
}

/**
 * 合并单条消息或单轮响应的 Token 用量到累计汇总结构中。
 * @author ding.shichen
 */
export function mergeUsageIntoSessionSummary(
  current: SessionUsageSummary | null | undefined,
  usage: TokenUsageSummary,
  turnsIncrement = 1
): SessionUsageSummary {
  const base = current
    ? {
        ...current,
        bySource: {
          org_gateway: { ...current.bySource.org_gateway },
          local_direct: { ...current.bySource.local_direct },
          mock: { ...current.bySource.mock },
          unknown: { ...current.bySource.unknown }
        },
        byModel: current.byModel.map((m) => ({ ...m }))
      }
    : createEmptySessionUsage();

  const source: TokenUsageSource = usage.source ?? "unknown";
  const inTok = Math.max(0, Math.floor(usage.inputTokens ?? 0));
  const outTok = Math.max(0, Math.floor(usage.outputTokens ?? 0));
  const cachedTok = Math.max(0, Math.floor(usage.cachedInputTokens ?? 0));
  const reasonTok = Math.max(0, Math.floor(usage.reasoningTokens ?? 0));
  const totTok = Math.max(0, Math.floor(usage.totalTokens ?? inTok + outTok));

  base.inputTokens += inTok;
  base.outputTokens += outTok;
  base.cachedInputTokens += cachedTok;
  base.reasoningTokens += reasonTok;
  base.totalTokens += totTok;
  base.turns += turnsIncrement;

  const bucket = base.bySource[source];
  bucket.inputTokens += inTok;
  bucket.outputTokens += outTok;
  bucket.cachedInputTokens += cachedTok;
  bucket.reasoningTokens += reasonTok;
  bucket.totalTokens += totTok;
  bucket.turns += turnsIncrement;

  const modelId = usage.modelId?.trim() || undefined;
  const modelKey = usage.modelKey || modelId || "未知模型";
  const modelLabel = usage.modelLabel || usage.modelKey || modelKey;
  const existingModel = base.byModel.find((m) => {
    if (m.source !== source || m.providerType !== usage.providerType) return false;
    const existingId = m.modelId?.trim() || undefined;
    if (existingId || modelId) {
      return existingId === modelId;
    }
    return m.modelKey === modelKey;
  });
  if (existingModel) {
    if (modelLabel) {
      existingModel.modelLabel = modelLabel;
    }
    existingModel.inputTokens += inTok;
    existingModel.outputTokens += outTok;
    existingModel.cachedInputTokens += cachedTok;
    existingModel.reasoningTokens += reasonTok;
    existingModel.totalTokens += totTok;
    existingModel.turns += turnsIncrement;
  } else {
    const item: SessionUsageModelItem = {
      ...(modelId ? { modelId } : {}),
      modelKey,
      modelLabel,
      source,
      ...(usage.providerType ? { providerType: usage.providerType as LlmProviderId } : {}),
      inputTokens: inTok,
      outputTokens: outTok,
      cachedInputTokens: cachedTok,
      reasoningTokens: reasonTok,
      totalTokens: totTok,
      turns: turnsIncrement
    };
    base.byModel.push(item);
  }
  base.byModel.sort((a, b) => b.totalTokens - a.totalTokens);

  return base;
}

export function mergeMessageUsage(
  existing: TokenUsageSummary | undefined,
  incoming: TokenUsageSummary
): TokenUsageSummary {
  if (!existing) return incoming;
  return {
    ...incoming,
    inputTokens: existing.inputTokens + incoming.inputTokens,
    outputTokens: existing.outputTokens + incoming.outputTokens,
    cachedInputTokens: existing.cachedInputTokens + incoming.cachedInputTokens,
    reasoningTokens: existing.reasoningTokens + incoming.reasoningTokens,
    totalTokens: existing.totalTokens + incoming.totalTokens
  };
}

export function aggregateSessionUsageFromEvents(
  events: readonly HarnessEventEnvelope[]
): SessionUsageSummary {
  let summary = createEmptySessionUsage();
  for (const env of events) {
    if (env.event.type === "message.completed" && env.event.usage) {
      summary = mergeUsageIntoSessionSummary(summary, env.event.usage, 1);
    } else if (env.event.type === "usage.recorded") {
      summary = mergeUsageIntoSessionSummary(summary, env.event.usage, 1);
    }
  }
  return summary;
}

export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2).replace(/\.?0+$/, "")}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.00$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return Math.floor(n).toLocaleString("zh-CN");
}

export { formatUsdAmount } from "@tracking-harness/protocol";

export function formatUsageDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString("zh-CN");
}

export function formatUsageSourceLabel(source: TokenUsageSource | undefined): string {
  switch (source) {
    case "org_gateway":
      return "组织网关";
    case "local_direct":
      return "本地直连";
    case "mock":
      return "Mock";
    default:
      return "未知";
  }
}

export interface LocalUsageOverview {
  localModels: SessionUsageModelItem[];
  totalTokens: number;
  turns: number;
  directTokens: number;
  directTurns: number;
  mockTokens: number;
  mockTurns: number;
  otherLocalTokens: number;
  otherLocalTurns: number;
}

/**
 * 汇总本机非网关模型用量（包含 local_direct / mock / unknown），
 * 保障 Desktop 顶部汇总 KPI 与下方明细表口径严格一致。
 * @author ding.shichen
 */
export function summarizeLocalUsage(
  summary: LocalUsageSummary | null | undefined
): LocalUsageOverview {
  const localModels = (summary?.byModel ?? []).filter(
    (item) => item.source !== "org_gateway"
  );

  let modelDirectTokens = 0;
  let modelDirectTurns = 0;
  let modelMockTokens = 0;
  let modelMockTurns = 0;
  let modelOtherTokens = 0;
  let modelOtherTurns = 0;

  for (const item of localModels) {
    const tok = Math.max(0, item.totalTokens ?? 0);
    const trn = Math.max(0, item.turns ?? 0);
    if (item.source === "local_direct") {
      modelDirectTokens += tok;
      modelDirectTurns += trn;
    } else if (item.source === "mock") {
      modelMockTokens += tok;
      modelMockTurns += trn;
    } else {
      modelOtherTokens += tok;
      modelOtherTurns += trn;
    }
  }

  const bySource = summary?.bySource;
  const useModelBreakdown = localModels.length > 0;
  const directTokens = useModelBreakdown
    ? modelDirectTokens
    : Math.max(0, bySource?.local_direct?.totalTokens ?? 0);
  const directTurns = useModelBreakdown
    ? modelDirectTurns
    : Math.max(0, bySource?.local_direct?.turns ?? 0);
  const mockTokens = useModelBreakdown
    ? modelMockTokens
    : Math.max(0, bySource?.mock?.totalTokens ?? 0);
  const mockTurns = useModelBreakdown
    ? modelMockTurns
    : Math.max(0, bySource?.mock?.turns ?? 0);
  const otherLocalTokens = useModelBreakdown
    ? modelOtherTokens
    : Math.max(0, bySource?.unknown?.totalTokens ?? 0);
  const otherLocalTurns = useModelBreakdown
    ? modelOtherTurns
    : Math.max(0, bySource?.unknown?.turns ?? 0);

  const sourceTotalTokens = directTokens + mockTokens + otherLocalTokens;
  const sourceTotalTurns = directTurns + mockTurns + otherLocalTurns;

  const fallbackTotalTokens = Math.max(
    0,
    (summary?.totals?.totalTokens ?? 0) - (bySource?.org_gateway?.totalTokens ?? 0)
  );
  const fallbackTurns = Math.max(
    0,
    (summary?.totals?.turns ?? 0) - (bySource?.org_gateway?.turns ?? 0)
  );

  const totalTokens =
    useModelBreakdown || sourceTotalTokens > 0 || sourceTotalTurns > 0
      ? sourceTotalTokens
      : fallbackTotalTokens;
  const turns =
    useModelBreakdown || sourceTotalTokens > 0 || sourceTotalTurns > 0
      ? sourceTotalTurns
      : fallbackTurns;

  return {
    localModels,
    totalTokens,
    turns,
    directTokens,
    directTurns,
    mockTokens,
    mockTurns,
    otherLocalTokens,
    otherLocalTurns
  };
}
