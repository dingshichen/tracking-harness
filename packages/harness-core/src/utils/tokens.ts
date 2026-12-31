import type { AIMessage, BaseMessage } from "@langchain/core/messages";
import type {
  HarnessEventEnvelope,
  LlmProviderId,
  SessionUsageModelItem,
  SessionUsageSourceTotals,
  SessionUsageSummary,
  TokenUsageSource,
  TokenUsageSummary
} from "@tracking-harness/protocol";

/** 一次模型响应里拆开的输入、输出、缓存和推理 Token 数。 */
export interface RawTokenCounts {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

function asNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/** 创建一个全为 0 的来源用量，供按网关、本地或 Mock 分桶累计。 */
export function createEmptySourceTotals(): SessionUsageSourceTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    turns: 0
  };
}

/** 创建一个空的会话用量摘要，总量、来源和模型分桶都从 0 开始。 */
export function createEmptySessionUsageSummary(): SessionUsageSummary {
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
 * 从 Google Gemini `usageMetadata` 提取标准化 Token 用量。
 *
 * 官方 Gemini API 中 `candidatesTokenCount` 不包含 `thoughtsTokenCount`（但二者均按输出单价计费）；
 * 同时通过 `totalTokenCount` 守卫防止兼容代理已将思考 Token 预合并进 `candidatesTokenCount` 时重复累加。
 *
 * @author ding.shichen
 */
export function extractGeminiUsageCounts(meta: Record<string, unknown>): RawTokenCounts | null {
  const inputTokens =
    asNonNegInt(meta.promptTokenCount) + asNonNegInt(meta.toolUsePromptTokenCount);
  const candidates = asNonNegInt(meta.candidatesTokenCount);
  const thoughts = asNonNegInt(meta.thoughtsTokenCount);
  const cachedInputTokens = asNonNegInt(meta.cachedContentTokenCount);
  const rawTotal = asNonNegInt(meta.totalTokenCount);

  const alreadyMerged =
    thoughts > 0 &&
    rawTotal > 0 &&
    inputTokens + candidates + thoughts > rawTotal &&
    inputTokens + candidates <= rawTotal;
  const outputTokens = alreadyMerged ? candidates : candidates + thoughts;
  const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens;

  if (totalTokens <= 0 && inputTokens <= 0 && outputTokens <= 0 && thoughts <= 0) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    reasoningTokens: thoughts,
    totalTokens
  };
}

function extractProviderCachedInputTokens(respMeta: unknown): number {
  if (!respMeta || typeof respMeta !== "object") return 0;
  const rm = respMeta as Record<string, unknown>;
  const usage = rm.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage === "object") {
    const inDetails = (usage.prompt_tokens_details ??
      usage.input_tokens_details ??
      {}) as Record<string, unknown>;
    const cached =
      asNonNegInt(inDetails.cached_tokens) ||
      asNonNegInt(usage.cache_read_input_tokens) ||
      asNonNegInt(usage.prompt_cache_hit_tokens);
    if (cached > 0) {
      return cached;
    }
  }
  const gemMeta = rm.usageMetadata as Record<string, unknown> | undefined;
  if (gemMeta && typeof gemMeta === "object") {
    return asNonNegInt(gemMeta.cachedContentTokenCount);
  }
  return 0;
}

/**
 * 从 LangChain AIMessage / AIMessageChunk 响应 metadata 中提取结构化 Token 消耗。
 * 优先解析标准的 `usage_metadata`，缺失缓存读取明细时从同一响应的 `response_metadata` 供应商字段补齐，
 * 其次兜底 `response_metadata` 中的各家供应商字段。
 * @author ding.shichen
 */
export function extractTokenUsageFromMessage(message: unknown): RawTokenCounts | null {
  if (!message || typeof message !== "object") return null;
  const rec = message as Record<string, unknown>;

  const usageMeta = rec.usage_metadata;
  if (usageMeta && typeof usageMeta === "object") {
    const u = usageMeta as Record<string, unknown>;
    const inDetails = (u.input_token_details ?? {}) as Record<string, unknown>;
    const outDetails = (u.output_token_details ?? {}) as Record<string, unknown>;
    const inputTokens = asNonNegInt(u.input_tokens);
    const outputTokens = asNonNegInt(u.output_tokens);
    const hasExplicitCacheRead =
      typeof inDetails.cache_read === "number" && Number.isFinite(inDetails.cache_read);
    const cachedInputTokens = hasExplicitCacheRead
      ? asNonNegInt(inDetails.cache_read)
      : extractProviderCachedInputTokens(rec.response_metadata);
    const reasoningTokens = asNonNegInt(outDetails.reasoning);
    const rawTotal = asNonNegInt(u.total_tokens);
    const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens;
    if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
      return {
        inputTokens,
        outputTokens,
        cachedInputTokens,
        reasoningTokens,
        totalTokens
      };
    }
  }

  const respMeta = rec.response_metadata;
  if (respMeta && typeof respMeta === "object") {
    const rm = respMeta as Record<string, unknown>;
    const tokenUsage = rm.tokenUsage as Record<string, unknown> | undefined;
    if (tokenUsage && typeof tokenUsage === "object") {
      const inputTokens = asNonNegInt(tokenUsage.promptTokens ?? tokenUsage.inputTokens);
      const outputTokens = asNonNegInt(tokenUsage.completionTokens ?? tokenUsage.outputTokens);
      const rawTotal = asNonNegInt(tokenUsage.totalTokens);
      const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens;
      if (totalTokens > 0) {
        return {
          inputTokens,
          outputTokens,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens
        };
      }
    }

    const usage = rm.usage as Record<string, unknown> | undefined;
    if (usage && typeof usage === "object") {
      const inDetails = (usage.prompt_tokens_details ??
        usage.input_tokens_details ??
        {}) as Record<string, unknown>;
      const outDetails = (usage.completion_tokens_details ??
        usage.output_tokens_details ??
        {}) as Record<string, unknown>;
      const rawInputTokens =
        asNonNegInt(usage.prompt_tokens) ||
        asNonNegInt(usage.input_tokens) ||
        asNonNegInt(usage.inputTokens);
      const anthropicCacheRead = asNonNegInt(usage.cache_read_input_tokens);
      const anthropicCacheCreation = asNonNegInt(usage.cache_creation_input_tokens);
      const isAnthropicRawUsage =
        usage.prompt_tokens === undefined &&
        (usage.cache_read_input_tokens !== undefined ||
          usage.cache_creation_input_tokens !== undefined);
      const inputTokens = isAnthropicRawUsage
        ? rawInputTokens + anthropicCacheRead + anthropicCacheCreation
        : rawInputTokens;
      const outputTokens =
        asNonNegInt(usage.completion_tokens) ||
        asNonNegInt(usage.output_tokens) ||
        asNonNegInt(usage.outputTokens);
      const cachedInputTokens =
        asNonNegInt(inDetails.cached_tokens) ||
        anthropicCacheRead ||
        asNonNegInt(usage.prompt_cache_hit_tokens);
      const reasoningTokens = asNonNegInt(outDetails.reasoning_tokens);
      const rawTotal = asNonNegInt(usage.total_tokens);
      const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens;
      if (totalTokens > 0) {
        return {
          inputTokens,
          outputTokens,
          cachedInputTokens,
          reasoningTokens,
          totalTokens
        };
      }
    }

    const gemMeta = rm.usageMetadata as Record<string, unknown> | undefined;
    if (gemMeta && typeof gemMeta === "object") {
      const counts = extractGeminiUsageCounts(gemMeta);
      if (counts) {
        return counts;
      }
    }
  }

  return null;
}

/** 合并多次模型调用的 Token 数；总量缺失时用输入加输出补上。 */
export function sumRawTokenCounts(items: Iterable<RawTokenCounts>): RawTokenCounts {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  for (const item of items) {
    inputTokens += Math.max(0, Math.floor(item.inputTokens));
    outputTokens += Math.max(0, Math.floor(item.outputTokens));
    cachedInputTokens += Math.max(0, Math.floor(item.cachedInputTokens));
    reasoningTokens += Math.max(0, Math.floor(item.reasoningTokens));
    totalTokens += Math.max(0, Math.floor(item.totalTokens));
  }
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    reasoningTokens,
    totalTokens: totalTokens > 0 ? totalTokens : inputTokens + outputTokens
  };
}

/**
 * 追踪单轮 Agent 执行期间各次 LLM 调用的流式与更新响应 Token 消耗，防止跨步丢算或快照重算。
 * @author ding.shichen
 */
export class TurnUsageTracker {
  private readonly usageMetaByStep = new Map<string, RawTokenCounts>();
  private readonly fallbackByStep = new Map<string, RawTokenCounts>();
  private readonly fallbackUpdateCounts = new Map<string, RawTokenCounts>();
  private fallbackAnonSeq = 0;

  /** 给一次模型响应找稳定身份，避免流式片段和最终结果被重复累计。 */
  private resolveStepKey(rec: Record<string, unknown>, meta: Record<string, unknown>): string {
    if (meta.langgraph_step !== undefined) {
      const ns = typeof meta.langgraph_checkpoint_ns === "string" ? meta.langgraph_checkpoint_ns : "";
      const node = typeof meta.langgraph_node === "string" ? meta.langgraph_node : "";
      return `lg:${ns}:${String(meta.langgraph_step)}:${node}`;
    }
    return (
      (typeof rec.id === "string" && rec.id) ||
      (typeof meta.run_id === "string" && meta.run_id) ||
      "stream:default"
    );
  }

  recordStreamChunk(message: unknown, metadata?: unknown): string | undefined {
    if (!message || typeof message !== "object") return undefined;
    const rec = message as Record<string, unknown>;
    const meta = (metadata && typeof metadata === "object" ? metadata : {}) as Record<string, unknown>;
    const stepKey = this.resolveStepKey(rec, meta);

    const hasUsageMeta = Boolean(rec.usage_metadata && typeof rec.usage_metadata === "object");
    const extracted = extractTokenUsageFromMessage(message);
    if (!extracted) return undefined;

    if (hasUsageMeta) {
      // LangChain StreamMessagesHandler.handleChainEnd 在部分场景会重发完整非 chunk AIMessage，
      // 若同一 LangGraph step 已收到流式 usage_metadata chunk 则跳过以免重复累计。
      const isFullAiMessage =
        typeof rec.getType === "function" &&
        (rec as { getType: () => string }).getType() === "ai" &&
        typeof rec.concat !== "function";
      if (meta.langgraph_step !== undefined && isFullAiMessage && this.usageMetaByStep.has(stepKey)) {
        return stepKey;
      }
      const prev = this.usageMetaByStep.get(stepKey) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0
      };
      // LangChain 标准 usage_metadata 在流式 chunk 中为增量语义（或末帧一次性给出）
      const nextIn = prev.inputTokens + extracted.inputTokens;
      const nextOut = prev.outputTokens + extracted.outputTokens;
      const nextTotal = prev.totalTokens + extracted.totalTokens;
      this.usageMetaByStep.set(stepKey, {
        inputTokens: nextIn,
        outputTokens: nextOut,
        cachedInputTokens: prev.cachedInputTokens + extracted.cachedInputTokens,
        reasoningTokens: prev.reasoningTokens + extracted.reasoningTokens,
        totalTokens: nextTotal > 0 ? nextTotal : nextIn + nextOut
      });
    } else {
      // response_metadata 通常为累积快照（或 OpenAI finish chunk 与末帧重复），同一步按最大值去重并让位于 usage_metadata
      const prev = this.fallbackByStep.get(stepKey) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0
      };
      const nextIn = Math.max(prev.inputTokens, extracted.inputTokens);
      const nextOut = Math.max(prev.outputTokens, extracted.outputTokens);
      const nextTotal = Math.max(prev.totalTokens, extracted.totalTokens);
      this.fallbackByStep.set(stepKey, {
        inputTokens: nextIn,
        outputTokens: nextOut,
        cachedInputTokens: Math.max(prev.cachedInputTokens, extracted.cachedInputTokens),
        reasoningTokens: Math.max(prev.reasoningTokens, extracted.reasoningTokens),
        totalTokens: nextTotal > 0 ? nextTotal : nextIn + nextOut
      });
    }
    return stepKey;
  }

  /** 清除某次失败模型尝试（如回退重试前）已累计的流式用量快照。 */
  clearStep(stepKey: string): void {
    this.usageMetaByStep.delete(stepKey);
    this.fallbackByStep.delete(stepKey);
  }

  recordUpdateMessage(message: unknown): void {
    if (!message || typeof message !== "object") return;
    const rec = message as Record<string, unknown>;
    const extracted = extractTokenUsageFromMessage(message);
    if (!extracted) return;
    const key =
      typeof rec.id === "string" && rec.id
        ? rec.id
        : `upd:${++this.fallbackAnonSeq}`;
    if (!this.fallbackUpdateCounts.has(key)) {
      this.fallbackUpdateCounts.set(key, extracted);
    }
  }

  summarize(): RawTokenCounts {
    const resolvedSteps: RawTokenCounts[] = [];
    const seenSteps = new Set<string>();
    for (const [stepKey, counts] of this.usageMetaByStep.entries()) {
      seenSteps.add(stepKey);
      if (counts.totalTokens > 0 || counts.inputTokens > 0 || counts.outputTokens > 0) {
        resolvedSteps.push(counts);
      }
    }
    for (const [stepKey, counts] of this.fallbackByStep.entries()) {
      if (!seenSteps.has(stepKey)) {
        resolvedSteps.push(counts);
      }
    }
    const fromStream = sumRawTokenCounts(resolvedSteps);
    if (fromStream.totalTokens > 0) {
      return fromStream;
    }
    return sumRawTokenCounts(this.fallbackUpdateCounts.values());
  }
}

function normalizeOptionalModelId(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * 判断两条用量记录是否归属同一模型配置：
 * - 任一方携带稳定 `modelId` 时按 `modelId` 严格区分，避免不同自定义供应商的同名上游模型被误合并；
 * - 双方均缺失 `modelId`（历史旧数据）时回退按 `modelKey` 匹配，保持旧存储记录可读与向后兼容。
 *
 * @author ding.shichen
 */
export function isSameUsageModelBucket(
  a: {
    source?: TokenUsageSource;
    providerType?: string;
    modelId?: string;
    modelKey?: string;
  },
  b: {
    source?: TokenUsageSource;
    providerType?: string;
    modelId?: string;
    modelKey?: string;
  }
): boolean {
  const sourceA = a.source ?? "unknown";
  const sourceB = b.source ?? "unknown";
  if (sourceA !== sourceB) return false;
  if (a.providerType !== b.providerType) return false;
  const idA = normalizeOptionalModelId(a.modelId);
  const idB = normalizeOptionalModelId(b.modelId);
  if (idA || idB) {
    return idA === idB;
  }
  const keyA = a.modelKey || a.modelId || "unknown-model";
  const keyB = b.modelKey || b.modelId || "unknown-model";
  return keyA === keyB;
}

/**
 * 将单条用量摘要增量合并到会话级累计汇总对象中（原地不可变返回新对象或更新副本）。
 * @author ding.shichen
 */
export function applyTokenUsageToSessionSummary(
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
    : createEmptySessionUsageSummary();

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

  const modelId = normalizeOptionalModelId(usage.modelId);
  const modelKey = usage.modelKey || modelId || "unknown-model";
  const modelLabel = usage.modelLabel || usage.modelKey || modelKey;
  const existingModel = base.byModel.find((m) =>
    isSameUsageModelBucket(m, {
      source,
      providerType: usage.providerType,
      modelId,
      modelKey
    })
  );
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

/**
 * 从会话事件流全量聚合会话级 Token 统计摘要。
 * @author ding.shichen
 */
export function aggregateTokenUsageFromEvents(
  events: readonly HarnessEventEnvelope[]
): SessionUsageSummary {
  let summary = createEmptySessionUsageSummary();
  for (const env of events) {
    if (env.event.type === "message.completed" && env.event.usage) {
      summary = applyTokenUsageToSessionSummary(summary, env.event.usage, 1);
    } else if (env.event.type === "usage.recorded") {
      summary = applyTokenUsageToSessionSummary(summary, env.event.usage, 1);
    }
  }
  return summary;
}

/** 用字符数粗估文本 Token，只用于上下文展示，不作为计费依据。 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  // 中日韩文字与拉丁字符的混合估算（平均约 3.2 个字符/token）
  return Math.max(1, Math.ceil(text.length / 3.4));
}

const MEDIA_BLOCK_ESTIMATED_TOKENS = 1200;
const MAX_CONTENT_ESTIMATE_DEPTH = 8;

const IGNORED_CONTENT_ESTIMATE_KEYS = new Set([
  "type",
  "cache_control",
  "signature",
  "thoughtSignature",
  "thought_signature"
]);

const IGNORED_ADDITIONAL_KWARG_KEYS = new Set([
  "__gemini_parts",
  "__openai_tool_call_extra_content",
  "cache_control",
  "signature",
  "thoughtSignature",
  "thought_signature"
]);

function contentHasReasoningBlock(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "thinking") {
      if (
        (typeof rec.thinking === "string" && rec.thinking.trim().length > 0) ||
        (typeof rec.text === "string" && rec.text.trim().length > 0)
      ) {
        return true;
      }
    } else if (rec.type === "reasoning") {
      if (
        (typeof rec.reasoning === "string" && rec.reasoning.trim().length > 0) ||
        (typeof rec.text === "string" && rec.text.trim().length > 0) ||
        (Array.isArray(rec.summary) && rec.summary.length > 0)
      ) {
        return true;
      }
    } else if (
      rec.type === "reasoning_content" &&
      typeof rec.reasoning_content === "string" &&
      rec.reasoning_content.trim().length > 0
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 递归估算结构化消息内容块的 Token 占用，将图片/PDF/音视频等 base64 媒体负载按固定近似值折算，
 * 并忽略加密签名（`signature` / `thoughtSignature` / `thought_signature`）与缓存控制元数据，
 * 避免单张截图或思考签名把估算值拉爆从而误触发自动压缩并摧毁前缀缓存。
 * @author ding.shichen
 */
function estimateContentValueTokens(value: unknown, depth = 0): number {
  if (value === null || value === undefined || depth > MAX_CONTENT_ESTIMATE_DEPTH) {
    return 0;
  }
  if (typeof value === "string") {
    if (value.startsWith("data:") && value.includes(";base64,")) {
      return MEDIA_BLOCK_ESTIMATED_TOKENS;
    }
    return estimateTextTokens(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return 1;
  }
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) {
      sum += estimateContentValueTokens(item, depth + 1);
    }
    return sum;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (
      obj.type === "image" ||
      obj.type === "image_url" ||
      obj.type === "audio" ||
      obj.type === "video"
    ) {
      return MEDIA_BLOCK_ESTIMATED_TOKENS;
    }
    if (
      (obj.inlineData && typeof obj.inlineData === "object") ||
      (obj.inline_data && typeof obj.inline_data === "object")
    ) {
      return MEDIA_BLOCK_ESTIMATED_TOKENS;
    }
    if (
      typeof obj.data === "string" &&
      (obj.type === "file" ||
        obj.type === "document" ||
        typeof obj.mimeType === "string" ||
        typeof obj.mime_type === "string" ||
        typeof obj.media_type === "string")
    ) {
      return MEDIA_BLOCK_ESTIMATED_TOKENS;
    }
    if (
      typeof obj.file_data === "string" &&
      (obj.file_data.startsWith("data:") || obj.file_data.length > 512)
    ) {
      return MEDIA_BLOCK_ESTIMATED_TOKENS;
    }
    if (
      obj.source &&
      typeof obj.source === "object" &&
      (obj.source as Record<string, unknown>).type === "base64"
    ) {
      return MEDIA_BLOCK_ESTIMATED_TOKENS;
    }
    if (obj.type === "thinking" && typeof obj.thinking === "string") {
      return estimateTextTokens(obj.thinking);
    }
    if (typeof obj.text === "string" && (obj.type === "text" || obj.type === "thinking")) {
      return estimateTextTokens(obj.text);
    }
    let sum = 0;
    for (const [k, v] of Object.entries(obj)) {
      if (IGNORED_CONTENT_ESTIMATE_KEYS.has(k)) continue;
      sum += estimateContentValueTokens(v, depth + 1);
    }
    return sum;
  }
  return 0;
}

/**
 * 粗估一条消息及其工具调用/附加信息占用的 Token：
 * - 显式计入 `AIMessage.tool_calls` 与 `invalid_tool_calls`；
 * - 对多模态 base64 媒体块按近似视觉 Token 折算；
 * - 对 `additional_kwargs.tool_calls`、`__gemini_parts`、`__openai_tool_call_extra_content`、
 *   `reasoning_content`/`reasoning` 及不透明签名字段做好豁免与去重，避免漏算或虚高。
 *
 * @author ding.shichen
 */
export function estimateMessageTokens(message: BaseMessage): number {
  const contentTokens = estimateContentValueTokens(message.content);

  const aiMsg = message as Partial<AIMessage>;
  const toolCalls = Array.isArray(aiMsg.tool_calls) ? aiMsg.tool_calls : [];
  const invalidToolCalls = Array.isArray(aiMsg.invalid_tool_calls) ? aiMsg.invalid_tool_calls : [];

  let toolCallTokens = 0;
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== "object") continue;
    const nameTokens = typeof tc.name === "string" ? estimateTextTokens(tc.name) : 0;
    const argsTokens = estimateContentValueTokens(tc.args);
    toolCallTokens += nameTokens + argsTokens + 4;
  }
  for (const inv of invalidToolCalls) {
    if (!inv || typeof inv !== "object") continue;
    const nameTokens = typeof inv.name === "string" ? estimateTextTokens(inv.name) : 0;
    const argsTokens = typeof inv.args === "string" ? estimateTextTokens(inv.args) : 0;
    toolCallTokens += nameTokens + argsTokens + 4;
  }

  let extraTokens = 0;
  const additional = message.additional_kwargs as Record<string, unknown> | undefined;
  if (additional && Object.keys(additional).length > 0) {
    const hasStructuredToolCalls = toolCalls.length > 0 || invalidToolCalls.length > 0;
    const hasReasoningInContent = contentHasReasoningBlock(message.content);
    const hasNonEmptyReasoningContent =
      typeof additional.reasoning_content === "string" &&
      additional.reasoning_content.trim().length > 0;

    for (const [k, v] of Object.entries(additional)) {
      if (IGNORED_ADDITIONAL_KWARG_KEYS.has(k)) continue;
      if (k === "tool_calls" && hasStructuredToolCalls) continue;
      if (k === "reasoning_content" && hasReasoningInContent) continue;
      if (k === "reasoning" && (hasReasoningInContent || hasNonEmptyReasoningContent)) continue;
      extraTokens += estimateContentValueTokens(v);
    }
  }

  return contentTokens + toolCallTokens + extraTokens + 6;
}

/** 粗估一组消息的总 Token，供压缩阈值和上下文快照使用。 */
export function estimateMessagesTokens(messages: readonly BaseMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

/** 从字符串或分段内容里抽出可展示文本，忽略图片等非文本块。 */
export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .join("");
  }
  return content == null ? "" : String(content);
}
