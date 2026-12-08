import type {
  DiscoveredModel,
  LlmProviderId,
  ModelCatalogEntry,
  ModelCatalogListQuery,
  ModelCatalogMatchResult,
  ModelCatalogResponse,
  ModelCatalogSyncSourceStatus,
  ModelCatalogSyncStatus,
  ModelCatalogVendorSummary,
  ReasoningEffort
} from "@tracking-harness/protocol";
import { BUILTIN_MODEL_CATALOG } from "./builtin-model-catalog.js";

/** 同步公开模型目录时默认使用的 models.dev 地址。 */
export const DEFAULT_MODELS_DEV_URL = "https://models.dev/api.json";
/** 同步公开模型目录时默认使用的 OpenRouter 地址。 */
export const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api/v1/models";

const EFFORT_ORDER: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

const VENDOR_CANONICAL_NAMES: Record<string, { id: string; name: string }> = {
  openai: { id: "openai", name: "OpenAI" },
  anthropic: { id: "anthropic", name: "Anthropic" },
  google: { id: "google", name: "Google" },
  "google-vertex": { id: "google", name: "Google" },
  deepseek: { id: "deepseek", name: "DeepSeek" },
  qwen: { id: "qwen", name: "Alibaba Qwen" },
  alibaba: { id: "qwen", name: "Alibaba Qwen" },
  "alibaba-cn": { id: "qwen", name: "Alibaba Qwen" },
  dashscope: { id: "qwen", name: "Alibaba Qwen" },
  moonshot: { id: "moonshot", name: "Moonshot AI" },
  moonshotai: { id: "moonshot", name: "Moonshot AI" },
  zhipu: { id: "zhipu", name: "Zhipu AI" },
  "z-ai": { id: "zhipu", name: "Zhipu AI" },
  xai: { id: "xai", name: "xAI" },
  "x-ai": { id: "xai", name: "xAI" },
  meta: { id: "meta", name: "Meta" },
  "meta-llama": { id: "meta", name: "Meta" },
  mistral: { id: "mistral", name: "Mistral" },
  mistralai: { id: "mistral", name: "Mistral" },
  minimax: { id: "minimax", name: "MiniMax" },
  bytedance: { id: "bytedance", name: "ByteDance Doubao" }
};

function canonicalizeVendor(rawVendor: string, rawVendorName?: string): { id: string; name: string } {
  const lower = rawVendor.trim().toLowerCase();
  const mapped = VENDOR_CANONICAL_NAMES[lower];
  if (mapped) return mapped;
  return {
    id: lower || "other",
    name: rawVendorName?.trim() || rawVendor || "Other"
  };
}

function inferProviderTypesFromVendor(vendor: string): LlmProviderId[] {
  switch (vendor) {
    case "anthropic":
      return ["anthropic", "openai", "openai-responses"];
    case "google":
      return ["google-genai", "openai", "openai-responses"];
    case "deepseek":
      return ["deepseek", "openai", "openai-responses"];
    default:
      return ["openai", "openai-responses"];
  }
}

function toPositiveInt(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return Math.floor(val);
  }
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return Math.floor(num);
  }
  return undefined;
}

function toNonNegativeNum(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return val;
  }
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num >= 0) return num;
  }
  return undefined;
}

/**
 * 将外部数据源中的推理强度列表归一化到系统支持的 5 档（low | medium | high | xhigh | max）。
 * @author ding.shichen
 */
export function normalizeSupportedEfforts(
  rawEfforts: unknown,
  supportsReasoning: boolean,
  modelKey?: string
): ReasoningEffort[] {
  if (!supportsReasoning) return [];

  const collected = new Set<ReasoningEffort>();
  if (Array.isArray(rawEfforts)) {
    for (const item of rawEfforts) {
      if (typeof item !== "string") continue;
      const lower = item.trim().toLowerCase();
      if (lower === "minimal" || lower === "low") collected.add("low");
      else if (lower === "medium") collected.add("medium");
      else if (lower === "high") collected.add("high");
      else if (lower === "xhigh") collected.add("xhigh");
      else if (lower === "max") collected.add("max");
    }
  }

  if (collected.size === 0) {
    const key = (modelKey ?? "").toLowerCase();
    if (/deepseek-r1|deepseek-reasoner|qwq|magistral/.test(key)) {
      collected.add("high");
    } else if (/gpt-5|claude-3-7|claude-3\.7|claude-sonnet-4|claude-opus-4/.test(key)) {
      collected.add("low");
      collected.add("medium");
      collected.add("high");
      collected.add("xhigh");
    } else {
      collected.add("low");
      collected.add("medium");
      collected.add("high");
    }
  }

  return EFFORT_ORDER.filter((e) => collected.has(e));
}

function mapSingleEffort(raw: unknown, allowed: ReasoningEffort[]): ReasoningEffort | undefined {
  if (allowed.length === 0) return undefined;
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    const mapped: ReasoningEffort | undefined =
      lower === "minimal" || lower === "low"
        ? "low"
        : lower === "medium"
          ? "medium"
          : lower === "high"
            ? "high"
            : lower === "xhigh"
              ? "xhigh"
              : lower === "max"
                ? "max"
                : undefined;
    if (mapped && allowed.includes(mapped)) return mapped;
  }
  if (allowed.includes("high")) return "high";
  return allowed[allowed.length - 1];
}

/**
 * 解析 models.dev/api.json 结构为标准目录条目。
 * @author ding.shichen
 */
export function parseModelsDevCatalog(payload: unknown, nowIso: string): ModelCatalogEntry[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return [];
  }

  const out: ModelCatalogEntry[] = [];
  for (const [providerKey, rawProvider] of Object.entries(payload as Record<string, unknown>)) {
    if (!rawProvider || typeof rawProvider !== "object") continue;
    const provObj = rawProvider as Record<string, unknown>;
    const rawModels = provObj.models;
    if (!rawModels || typeof rawModels !== "object" || Array.isArray(rawModels)) continue;

    const vendorInfo = canonicalizeVendor(
      typeof provObj.id === "string" ? provObj.id : providerKey,
      typeof provObj.name === "string" ? provObj.name : undefined
    );

    for (const [modelId, rawModel] of Object.entries(rawModels as Record<string, unknown>)) {
      if (!rawModel || typeof rawModel !== "object") continue;
      const m = rawModel as Record<string, unknown>;
      const rawKey = (typeof m.id === "string" && m.id.trim()) || modelId.trim();
      if (!rawKey) continue;

      const modelKey = rawKey.includes("/") ? rawKey.split("/").slice(1).join("/") : rawKey;
      const name = (typeof m.name === "string" && m.name.trim()) || modelKey;
      const modalitiesObj =
        m.modalities && typeof m.modalities === "object"
          ? (m.modalities as Record<string, unknown>)
          : undefined;
      const inputModalities = Array.isArray(modalitiesObj?.input)
        ? modalitiesObj.input.filter((x): x is string => typeof x === "string")
        : ["text"];
      const outputModalities = Array.isArray(modalitiesObj?.output)
        ? modalitiesObj.output.filter((x): x is string => typeof x === "string")
        : ["text"];
      const supportsVision = inputModalities.some((mod) => mod.toLowerCase() === "image");
      const supportsImageGeneration = outputModalities.some((mod) => mod.toLowerCase() === "image");
      const supportsVideoGeneration = outputModalities.some((mod) => mod.toLowerCase() === "video");

      const limitObj =
        m.limit && typeof m.limit === "object" ? (m.limit as Record<string, unknown>) : undefined;
      const contextWindowTokens = toPositiveInt(limitObj?.context) ?? 128_000;
      const maxOutputTokens = toPositiveInt(limitObj?.output) ?? 16_384;

      const supportsReasoning = Boolean(m.reasoning);
      const supportedReasoningEfforts = normalizeSupportedEfforts(
        undefined,
        supportsReasoning,
        modelKey
      );
      const defaultReasoningEffort = mapSingleEffort(undefined, supportedReasoningEfforts);

      const costObj =
        m.cost && typeof m.cost === "object" ? (m.cost as Record<string, unknown>) : undefined;

      out.push({
        id: `${vendorInfo.id}/${modelKey}`,
        vendor: vendorInfo.id,
        vendorName: vendorInfo.name,
        modelKey,
        name,
        aliases: rawKey !== modelKey ? [rawKey] : [],
        suggestedProviderTypes: inferProviderTypesFromVendor(vendorInfo.id),
        supportsVision,
        inputModalities: inputModalities.length > 0 ? inputModalities : ["text"],
        outputModalities: outputModalities.length > 0 ? outputModalities : ["text"],
        supportsImageGeneration,
        supportsVideoGeneration,
        contextWindowTokens,
        maxOutputTokens,
        supportsReasoning,
        supportedReasoningEfforts,
        defaultReasoningEffort,
        inputPricePerMtok: toNonNegativeNum(costObj?.input) ?? 0,
        outputPricePerMtok: toNonNegativeNum(costObj?.output) ?? 0,
        source: "models.dev",
        updatedAt: nowIso
      });
    }
  }
  return out;
}

/**
 * 解析 OpenRouter /api/v1/models 响应结构为标准目录条目。
 * @author ding.shichen
 */
export function parseOpenRouterCatalog(payload: unknown, nowIso: string): ModelCatalogEntry[] {
  if (!payload || typeof payload !== "object") return [];
  const rawList = Array.isArray((payload as { data?: unknown }).data)
    ? ((payload as { data: unknown[] }).data)
    : Array.isArray(payload)
      ? payload
      : [];

  const out: ModelCatalogEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const fullId = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!fullId) continue;

    const slashIdx = fullId.indexOf("/");
    const rawVendor = slashIdx > 0 ? fullId.slice(0, slashIdx) : "other";
    const modelKey = slashIdx > 0 ? fullId.slice(slashIdx + 1) : fullId;
    if (!modelKey) continue;

    const vendorInfo = canonicalizeVendor(rawVendor);
    const name = (typeof obj.name === "string" && obj.name.trim()) || modelKey;
    const arch =
      obj.architecture && typeof obj.architecture === "object"
        ? (obj.architecture as Record<string, unknown>)
        : undefined;
    const inputModalities = Array.isArray(arch?.input_modalities)
      ? arch.input_modalities.filter((x): x is string => typeof x === "string")
      : ["text"];
    const outputModalities = Array.isArray(arch?.output_modalities)
      ? arch.output_modalities.filter((x): x is string => typeof x === "string")
      : ["text"];
    const supportsVision = inputModalities.some((mod) => mod.toLowerCase() === "image");
    const supportsImageGeneration = outputModalities.some((mod) => mod.toLowerCase() === "image");
    const supportsVideoGeneration = outputModalities.some((mod) => mod.toLowerCase() === "video");

    const topProvider =
      obj.top_provider && typeof obj.top_provider === "object"
        ? (obj.top_provider as Record<string, unknown>)
        : undefined;
    const contextWindowTokens =
      toPositiveInt(obj.context_length ?? topProvider?.context_length) ?? 128_000;
    const maxOutputTokens =
      toPositiveInt(topProvider?.max_completion_tokens ?? obj.max_completion_tokens) ?? 16_384;

    const supportedParams = Array.isArray(obj.supported_parameters)
      ? obj.supported_parameters.filter((x): x is string => typeof x === "string")
      : [];
    const reasoningObj =
      obj.reasoning && typeof obj.reasoning === "object"
        ? (obj.reasoning as Record<string, unknown>)
        : undefined;

    const supportsReasoning = Boolean(
      reasoningObj ||
        supportedParams.includes("reasoning") ||
        supportedParams.includes("include_reasoning")
    );
    const supportedReasoningEfforts = normalizeSupportedEfforts(
      reasoningObj?.supported_efforts,
      supportsReasoning,
      modelKey
    );
    const defaultReasoningEffort = mapSingleEffort(
      reasoningObj?.default_effort,
      supportedReasoningEfforts
    );

    const pricingObj =
      obj.pricing && typeof obj.pricing === "object"
        ? (obj.pricing as Record<string, unknown>)
        : undefined;
    const promptPerTok = toNonNegativeNum(pricingObj?.prompt);
    const completionPerTok = toNonNegativeNum(pricingObj?.completion);

    out.push({
      id: `${vendorInfo.id}/${modelKey}`,
      vendor: vendorInfo.id,
      vendorName: vendorInfo.name,
      modelKey,
      name,
      aliases: fullId !== `${vendorInfo.id}/${modelKey}` ? [fullId] : [],
      suggestedProviderTypes: inferProviderTypesFromVendor(vendorInfo.id),
      supportsVision,
      inputModalities: inputModalities.length > 0 ? inputModalities : ["text"],
      outputModalities: outputModalities.length > 0 ? outputModalities : ["text"],
      supportsImageGeneration,
      supportsVideoGeneration,
      contextWindowTokens,
      maxOutputTokens,
      supportsReasoning,
      supportedReasoningEfforts,
      defaultReasoningEffort,
      inputPricePerMtok: promptPerTok !== undefined ? Number((promptPerTok * 1_000_000).toFixed(4)) : 0,
      outputPricePerMtok:
        completionPerTok !== undefined ? Number((completionPerTok * 1_000_000).toFixed(4)) : 0,
      source: "openrouter",
      updatedAt: nowIso
    });
  }
  return out;
}

function canonicalCatalogKey(entry: ModelCatalogEntry): string {
  return `${entry.vendor.toLowerCase()}::${entry.modelKey
    .toLowerCase()
    .replace(/^(claude-[a-z0-9-]+?)-(\d+)\.(\d+)/, "$1-$2-$3")
    .replace(/:(free|extended|thinking)$/, "")}`;
}

function mergeTwoEntries(base: ModelCatalogEntry, incoming: ModelCatalogEntry): ModelCatalogEntry {
  const aliases = Array.from(
    new Set([...base.aliases, ...incoming.aliases, base.modelKey, incoming.modelKey])
  ).filter((a) => a && a !== base.modelKey);

  const inputModalities = Array.from(new Set([...base.inputModalities, ...incoming.inputModalities]));
  const outputModalities = Array.from(
    new Set([...(base.outputModalities ?? ["text"]), ...(incoming.outputModalities ?? ["text"])])
  );
  const supportsVision = base.supportsVision || incoming.supportsVision;
  const supportsImageGeneration =
    Boolean(base.supportsImageGeneration) || Boolean(incoming.supportsImageGeneration);
  const supportsVideoGeneration =
    Boolean(base.supportsVideoGeneration) || Boolean(incoming.supportsVideoGeneration);
  const supportsReasoning = base.supportsReasoning || incoming.supportsReasoning;

  // 若有一方来自 OpenRouter 且提供了具体 supportedReasoningEfforts，优先取其精细档位，否则取并集
  const effortSet = new Set<ReasoningEffort>(
    incoming.source === "openrouter" && incoming.supportedReasoningEfforts.length > 0
      ? incoming.supportedReasoningEfforts
      : base.supportedReasoningEfforts.length > 0
        ? [...base.supportedReasoningEfforts, ...incoming.supportedReasoningEfforts]
        : incoming.supportedReasoningEfforts
  );
  const supportedReasoningEfforts = supportsReasoning
    ? EFFORT_ORDER.filter((e) => effortSet.has(e))
    : [];

  return {
    ...base,
    name: incoming.name.length > base.name.length ? incoming.name : base.name,
    aliases,
    suggestedProviderTypes: Array.from(
      new Set([...base.suggestedProviderTypes, ...incoming.suggestedProviderTypes])
    ),
    supportsVision,
    inputModalities,
    outputModalities,
    supportsImageGeneration,
    supportsVideoGeneration,
    contextWindowTokens: Math.max(base.contextWindowTokens, incoming.contextWindowTokens),
    maxOutputTokens: Math.max(base.maxOutputTokens, incoming.maxOutputTokens),
    supportsReasoning,
    supportedReasoningEfforts,
    defaultReasoningEffort:
      base.defaultReasoningEffort ??
      incoming.defaultReasoningEffort ??
      mapSingleEffort(undefined, supportedReasoningEfforts),
    inputPricePerMtok: incoming.inputPricePerMtok > 0 ? incoming.inputPricePerMtok : base.inputPricePerMtok,
    outputPricePerMtok:
      incoming.outputPricePerMtok > 0 ? incoming.outputPricePerMtok : base.outputPricePerMtok,
    source: base.source === incoming.source ? base.source : "merged",
    updatedAt: incoming.updatedAt || base.updatedAt
  };
}

/**
 * 融合多数据源（内置快照 + models.dev + OpenRouter）的知名大模型目录条目并去重排序。
 * @author ding.shichen
 */
export function mergeModelCatalogEntries(sources: {
  builtin: ModelCatalogEntry[];
  modelsDev?: ModelCatalogEntry[];
  openRouter?: ModelCatalogEntry[];
}): ModelCatalogEntry[] {
  const byId = new Map<string, ModelCatalogEntry>();
  const keyToId = new Map<string, string>();

  const upsert = (item: ModelCatalogEntry) => {
    const normId = item.id.toLowerCase();
    const canonKey = canonicalCatalogKey(item);
    const existingId = byId.has(normId) ? normId : keyToId.get(canonKey);
    if (existingId && byId.has(existingId)) {
      const merged = mergeTwoEntries(byId.get(existingId)!, item);
      byId.set(existingId, merged);
      keyToId.set(canonKey, existingId);
      return;
    }
    byId.set(normId, item);
    keyToId.set(canonKey, normId);
  };

  for (const item of sources.builtin) upsert(item);
  for (const item of sources.modelsDev ?? []) upsert(item);
  for (const item of sources.openRouter ?? []) upsert(item);

  return Array.from(byId.values()).sort((a, b) => {
    const v = a.vendor.localeCompare(b.vendor);
    return v !== 0 ? v : a.name.localeCompare(b.name);
  });
}

/**
 * 从外部权威公开源（models.dev & OpenRouter）拉取并融合最新知名大模型元数据，
 * 任一或全部源失败时自动融合内置离线快照并报告详细同步状态。
 * @author ding.shichen
 */
export async function fetchExternalModelCatalog(
  options: {
    fetchImpl?: typeof fetch;
    modelsDevUrl?: string;
    openRouterUrl?: string;
    timeoutMs?: number;
  } = {}
): Promise<{ entries: ModelCatalogEntry[]; syncStatus: ModelCatalogSyncStatus }> {
  const nowIso = new Date().toISOString();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const modelsDevUrl =
    options.modelsDevUrl ??
    process.env.MODEL_CATALOG_MODELS_DEV_URL?.trim() ??
    DEFAULT_MODELS_DEV_URL;
  const openRouterUrl =
    options.openRouterUrl ??
    process.env.MODEL_CATALOG_OPENROUTER_URL?.trim() ??
    DEFAULT_OPENROUTER_URL;
  const timeoutMs = options.timeoutMs ?? 15_000;

  const fetchJson = async (url: string): Promise<unknown> => {
    if (typeof fetchImpl !== "function") {
      throw new Error("Global fetch is unavailable");
    }
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return res.json();
  };

  const [devResult, orResult] = await Promise.allSettled([
    fetchJson(modelsDevUrl).then((data) => parseModelsDevCatalog(data, nowIso)),
    fetchJson(openRouterUrl).then((data) => parseOpenRouterCatalog(data, nowIso))
  ]);

  const sourcesStatus: ModelCatalogSyncSourceStatus[] = [];
  let modelsDevEntries: ModelCatalogEntry[] = [];
  let openRouterEntries: ModelCatalogEntry[] = [];

  if (devResult.status === "fulfilled") {
    modelsDevEntries = devResult.value;
    sourcesStatus.push({ name: "models.dev", ok: true, count: modelsDevEntries.length });
  } else {
    sourcesStatus.push({
      name: "models.dev",
      ok: false,
      count: 0,
      error: devResult.reason instanceof Error ? devResult.reason.message : String(devResult.reason)
    });
  }

  if (orResult.status === "fulfilled") {
    openRouterEntries = orResult.value;
    sourcesStatus.push({ name: "openrouter", ok: true, count: openRouterEntries.length });
  } else {
    sourcesStatus.push({
      name: "openrouter",
      ok: false,
      count: 0,
      error: orResult.reason instanceof Error ? orResult.reason.message : String(orResult.reason)
    });
  }

  const entries = mergeModelCatalogEntries({
    builtin: BUILTIN_MODEL_CATALOG,
    modelsDev: modelsDevEntries,
    openRouter: openRouterEntries
  });

  const okCount = sourcesStatus.filter((s) => s.ok).length;
  const status: ModelCatalogSyncStatus["status"] =
    okCount === 2 ? "ok" : okCount === 1 ? "partial" : "error";
  const errorMessages = sourcesStatus
    .filter((s) => !s.ok && s.error)
    .map((s) => `${s.name}: ${s.error}`);

  return {
    entries,
    syncStatus: {
      lastSyncedAt: nowIso,
      status,
      totalModels: entries.length,
      sources: sourcesStatus,
      error: errorMessages.length > 0 ? errorMessages.join("; ") : null
    }
  };
}

/**
 * 按条件过滤已知模型目录并生成厂商分组汇总。
 * @author ding.shichen
 */
export function queryModelCatalog(
  entries: ModelCatalogEntry[],
  query: ModelCatalogListQuery | undefined,
  syncStatus: ModelCatalogSyncStatus
): ModelCatalogResponse {
  const vendorCounts = new Map<string, ModelCatalogVendorSummary>();
  for (const item of entries) {
    const cur = vendorCounts.get(item.vendor) ?? {
      id: item.vendor,
      name: item.vendorName,
      count: 0
    };
    cur.count += 1;
    vendorCounts.set(item.vendor, cur);
  }

  const kw = query?.query?.trim().toLowerCase() ?? "";
  const vendorFilter = query?.vendor?.trim().toLowerCase() ?? "";
  const providerType = query?.providerType;

  let filtered = entries.filter((item) => {
    if (vendorFilter && item.vendor.toLowerCase() !== vendorFilter) return false;
    if (providerType && !item.suggestedProviderTypes.includes(providerType)) return false;
    if (query?.visionOnly && !item.supportsVision) return false;
    if (query?.reasoningOnly && !item.supportsReasoning) return false;
    if (!kw) return true;
    return (
      item.id.toLowerCase().includes(kw) ||
      item.modelKey.toLowerCase().includes(kw) ||
      item.name.toLowerCase().includes(kw) ||
      item.vendor.toLowerCase().includes(kw) ||
      item.vendorName.toLowerCase().includes(kw) ||
      item.aliases.some((a) => a.toLowerCase().includes(kw))
    );
  });

  const total = filtered.length;
  if (query?.limit && filtered.length > query.limit) {
    filtered = filtered.slice(0, query.limit);
  }

  return {
    items: filtered,
    total,
    vendors: Array.from(vendorCounts.values()).sort((a, b) => b.count - a.count),
    syncStatus
  };
}

function stripModelKeyForMatch(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const tail = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  return tail
    .replace(/:(free|thinking|extended|beta|latest)$/g, "")
    .replace(/-\d{8}$/, "")
    .replace(/-\d{4}-\d{2}-\d{2}$/, "")
    .replace(/@\d{8}$/, "")
    .replace(/-latest$/, "");
}

function tokenizeModelKey(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .filter(Boolean);
}

/**
 * 基于输入的模型 ID（支持剥离代理前缀与日期后缀）从知名模型库中进行多级打分模糊匹配。
 * @author ding.shichen
 */
export function matchCatalogModels(
  entries: ModelCatalogEntry[],
  rawModelKey: string,
  providerType?: LlmProviderId,
  limit = 5
): ModelCatalogMatchResult[] {
  const rawLower = rawModelKey.trim().toLowerCase();
  if (!rawLower) return [];

  const stripped = stripModelKeyForMatch(rawLower);
  const inputTokens = tokenizeModelKey(stripped);

  const scored: ModelCatalogMatchResult[] = [];
  for (const entry of entries) {
    const entryIdLower = entry.id.toLowerCase();
    const entryKeyLower = entry.modelKey.toLowerCase();
    const entryStripped = stripModelKeyForMatch(entryKeyLower);
    const aliasLowers = entry.aliases.map((a) => a.toLowerCase());
    const aliasStripped = aliasLowers.map(stripModelKeyForMatch);

    let score = 0;
    let reason = "";

    if (entryIdLower === rawLower) {
      score = 100;
      reason = "Exact catalog ID match";
    } else if (entryKeyLower === rawLower) {
      score = 96;
      reason = "Exact model key match";
    } else if (aliasLowers.includes(rawLower)) {
      score = 94;
      reason = "Exact alias match";
    } else if (entryStripped === stripped && stripped.length > 0) {
      score = 92;
      reason = "Normalized model ID match";
    } else if (aliasStripped.includes(stripped) && stripped.length > 0) {
      score = 88;
      reason = "Normalized alias match";
    } else if (
      stripped.length >= 4 &&
      (entryStripped.startsWith(stripped) || stripped.startsWith(entryStripped))
    ) {
      score = 78;
      reason = "Prefix match";
    } else if (inputTokens.length > 0) {
      const entryTokens = new Set(tokenizeModelKey(entryStripped));
      const matchedCount = inputTokens.filter((t) => entryTokens.has(t)).length;
      const ratio = matchedCount / Math.max(inputTokens.length, entryTokens.size);
      if (matchedCount >= 2 || ratio >= 0.6) {
        score = Math.round(55 + ratio * 25);
        reason = "Token similarity match";
      }
    }

    if (score === 0) continue;
    if (providerType && entry.suggestedProviderTypes.includes(providerType)) {
      score = Math.min(100, score + 3);
    }

    scored.push({ entry, score, reason });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
    .slice(0, limit);
}

/**
 * 在从供应商上游接口拉取到可用模型列表后，自动匹配知名模型库补齐读图、上下文、输出上限与推理档位。
 * @author ding.shichen
 */
export function enrichDiscoveredModels(
  discovered: DiscoveredModel[],
  catalogEntries: ModelCatalogEntry[],
  providerType?: LlmProviderId
): DiscoveredModel[] {
  return discovered.map((item) => {
    const matches = matchCatalogModels(catalogEntries, item.model, providerType, 1);
    const best = matches[0];
    if (!best || best.score < 85) {
      return item;
    }
    const matched = best.entry;
    return {
      ...item,
      catalogModelId: matched.id,
      contextWindowTokens: item.contextWindowTokens ?? matched.contextWindowTokens,
      maxOutputTokens: item.maxOutputTokens ?? matched.maxOutputTokens,
      supportsVision: item.supportsVision ?? matched.supportsVision,
      supportsReasoning: item.supportsReasoning ?? matched.supportsReasoning,
      supportedReasoningEfforts:
        item.supportedReasoningEfforts ?? matched.supportedReasoningEfforts,
      defaultReasoningEffort: item.defaultReasoningEffort ?? matched.defaultReasoningEffort,
      inputPricePerMtok: item.inputPricePerMtok ?? matched.inputPricePerMtok,
      outputPricePerMtok: item.outputPricePerMtok ?? matched.outputPricePerMtok
    };
  });
}
