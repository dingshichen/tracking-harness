import {
  isGemini3ProWithoutMediumModel,
  modelSupportsModalities,
  normalizeModalities,
  pickDefaultReasoningEffort,
  REASONING_EFFORTS,
  sortUniqueReasoningEfforts,
  type DiscoveredModel,
  type LlmProviderId,
  type ModelCatalogEntry,
  type ModelCatalogListQuery,
  type ModelCatalogMatchResult,
  type ModelCatalogResponse,
  type ModelCatalogSyncSourceStatus,
  type ModelCatalogSyncStatus,
  type ModelCatalogVendorSummary,
  type ModelModality,
  type ReasoningEffort
} from "@tracking-harness/protocol";
import { BUILTIN_MODEL_CATALOG } from "./builtin-model-catalog.js";

/** 同步公开模型目录时默认使用的 models.dev 地址。 */
export const DEFAULT_MODELS_DEV_URL = "https://models.dev/api.json";
/** 同步公开模型目录时默认使用的 OpenRouter 地址。 */
export const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api/v1/models";

/** 规格字段来源权重：外部公开源显式标注(3) > 内置快照显式标注(2) > 启发式推断默认值(1) */
type FieldProvenanceLevel = 1 | 2 | 3;

interface CatalogFieldProvenance {
  inputModalities: FieldProvenanceLevel;
  outputModalities: FieldProvenanceLevel;
  supportsReasoning: FieldProvenanceLevel;
  supportedReasoningEfforts: FieldProvenanceLevel;
  defaultReasoningEffort: FieldProvenanceLevel;
  contextWindowTokens: FieldProvenanceLevel;
  maxOutputTokens: FieldProvenanceLevel;
  pricing: FieldProvenanceLevel;
}

interface CatalogCandidate {
  entry: ModelCatalogEntry;
  provenance: CatalogFieldProvenance;
}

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

function parseReasoningEffortToken(raw: unknown): ReasoningEffort | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "off" || lower === "none" || lower === "disabled" || lower === "false") {
    return "off";
  }
  if (lower === "minimal" || lower === "low") return "low";
  if (lower === "medium" || lower === "mid") return "medium";
  if (lower === "high") return "high";
  if (lower === "xhigh" || lower === "extra_high" || lower === "extra-high") return "xhigh";
  if (lower === "max" || lower === "maximum") return "max";
  return undefined;
}

function parseExplicitEfforts(rawEfforts: unknown): ReasoningEffort[] {
  if (!Array.isArray(rawEfforts)) return [];
  const collected = new Set<ReasoningEffort>();
  for (const item of rawEfforts) {
    const mapped = parseReasoningEffortToken(item);
    if (mapped) collected.add(mapped);
  }
  return REASONING_EFFORTS.filter((e) => collected.has(e));
}

/**
 * 将外部数据源中的推理强度列表归一化到系统支持的 6 档（off | low | medium | high | xhigh | max）。
 * @author ding.shichen
 */
export function normalizeSupportedEfforts(
  rawEfforts: unknown,
  supportsReasoning: boolean,
  modelKey?: string
): ReasoningEffort[] {
  if (!supportsReasoning) return [];

  const gemini3ProNoMedium = isGemini3ProWithoutMediumModel(modelKey);
  const explicit = parseExplicitEfforts(rawEfforts);
  if (explicit.length > 0) {
    if (gemini3ProNoMedium) {
      const filtered = explicit.filter((e) => e === "low" || e === "high");
      return filtered.length > 0 ? filtered : ["low", "high"];
    }
    return explicit;
  }

  const collected = new Set<ReasoningEffort>();
  const key = (modelKey ?? "").toLowerCase();
  if (/deepseek-r1|deepseek-reasoner|qwq|magistral|kimi-k2-thinking/.test(key)) {
    collected.add("high");
  } else if (/gpt-5|claude-3-7|claude-3\.7|claude-sonnet-4|claude-opus-4/.test(key)) {
    collected.add("off");
    collected.add("low");
    collected.add("medium");
    collected.add("high");
    collected.add("xhigh");
  } else if (gemini3ProNoMedium) {
    collected.add("low");
    collected.add("high");
  } else if (/gemini-3\.\d+-pro/.test(key)) {
    collected.add("low");
    collected.add("medium");
    collected.add("high");
  } else if (/gemini-2\.5|gemini-3/.test(key)) {
    collected.add("off");
    collected.add("low");
    collected.add("medium");
    collected.add("high");
  } else {
    collected.add("low");
    collected.add("medium");
    collected.add("high");
  }

  return REASONING_EFFORTS.filter((e) => collected.has(e));
}

function mapSingleEffort(raw: unknown, allowed: ReasoningEffort[]): ReasoningEffort | undefined {
  if (allowed.length === 0) return undefined;
  const mapped = parseReasoningEffortToken(raw);
  if (mapped && allowed.includes(mapped)) return mapped;
  return pickDefaultReasoningEffort(allowed);
}

function buildModelsDevCandidates(payload: unknown, nowIso: string): CatalogCandidate[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return [];
  }

  const out: CatalogCandidate[] = [];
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
      const explicitInputs = normalizeModalities(modalitiesObj?.input, []);
      const explicitOutputs = normalizeModalities(modalitiesObj?.output, []);
      const inputModalities: ModelModality[] =
        explicitInputs.length > 0 ? explicitInputs : ["text"];
      const outputModalities: ModelModality[] =
        explicitOutputs.length > 0 ? explicitOutputs : ["text"];
      const supportsVision = inputModalities.includes("image");
      const supportsImageGeneration = outputModalities.includes("image");
      const supportsVideoGeneration = outputModalities.includes("video");

      const limitObj =
        m.limit && typeof m.limit === "object" ? (m.limit as Record<string, unknown>) : undefined;
      const parsedContext = toPositiveInt(limitObj?.context);
      const parsedOutput = toPositiveInt(limitObj?.output);
      const contextWindowTokens = parsedContext ?? 128_000;
      const maxOutputTokens = parsedOutput ?? 16_384;

      const reasoningObj =
        m.reasoning && typeof m.reasoning === "object"
          ? (m.reasoning as Record<string, unknown>)
          : undefined;
      const hasExplicitReasoningFlag = typeof m.reasoning === "boolean" || Boolean(reasoningObj);
      const supportsReasoning = Boolean(m.reasoning);
      const rawExplicitEfforts = parseExplicitEfforts(
        reasoningObj?.supported_efforts ?? m.supported_reasoning_efforts ?? m.reasoning_efforts
      );
      const supportedReasoningEfforts = supportsReasoning
        ? rawExplicitEfforts.length > 0
          ? rawExplicitEfforts
          : normalizeSupportedEfforts(undefined, true, modelKey)
        : [];
      const rawDefaultEffort = parseReasoningEffortToken(
        reasoningObj?.default_effort ?? m.default_reasoning_effort
      );
      const hasExplicitDefaultEffort = Boolean(
        supportsReasoning && rawDefaultEffort && supportedReasoningEfforts.includes(rawDefaultEffort)
      );
      const defaultReasoningEffort = supportsReasoning
        ? mapSingleEffort(rawDefaultEffort, supportedReasoningEfforts)
        : undefined;

      const costObj =
        m.cost && typeof m.cost === "object" ? (m.cost as Record<string, unknown>) : undefined;
      const inputPrice = toNonNegativeNum(costObj?.input);
      const outputPrice = toNonNegativeNum(costObj?.output);

      out.push({
        entry: {
          id: `${vendorInfo.id}/${modelKey}`,
          vendor: vendorInfo.id,
          vendorName: vendorInfo.name,
          modelKey,
          name,
          aliases: rawKey !== modelKey ? [rawKey] : [],
          suggestedProviderTypes: inferProviderTypesFromVendor(vendorInfo.id),
          supportsVision,
          inputModalities,
          outputModalities,
          supportsImageGeneration,
          supportsVideoGeneration,
          contextWindowTokens,
          maxOutputTokens,
          supportsReasoning,
          supportedReasoningEfforts,
          defaultReasoningEffort,
          inputPricePerMtok: inputPrice ?? 0,
          outputPricePerMtok: outputPrice ?? 0,
          source: "models.dev",
          updatedAt: nowIso
        },
        provenance: {
          inputModalities: explicitInputs.length > 0 ? 3 : 1,
          outputModalities: explicitOutputs.length > 0 ? 3 : 1,
          supportsReasoning: hasExplicitReasoningFlag ? 3 : 1,
          supportedReasoningEfforts: rawExplicitEfforts.length > 0 ? 3 : 1,
          defaultReasoningEffort: hasExplicitDefaultEffort ? 3 : 1,
          contextWindowTokens: parsedContext !== undefined ? 3 : 1,
          maxOutputTokens: parsedOutput !== undefined ? 3 : 1,
          pricing: (inputPrice ?? 0) > 0 || (outputPrice ?? 0) > 0 ? 3 : 1
        }
      });
    }
  }
  return out;
}

/**
 * 解析 models.dev/api.json 结构为标准目录条目。
 * @author ding.shichen
 */
export function parseModelsDevCatalog(payload: unknown, nowIso: string): ModelCatalogEntry[] {
  return buildModelsDevCandidates(payload, nowIso).map((c) => c.entry);
}

function buildOpenRouterCandidates(payload: unknown, nowIso: string): CatalogCandidate[] {
  if (!payload || typeof payload !== "object") return [];
  const rawList = Array.isArray((payload as { data?: unknown }).data)
    ? ((payload as { data: unknown[] }).data)
    : Array.isArray(payload)
      ? payload
      : [];

  const out: CatalogCandidate[] = [];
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
    const explicitInputs = normalizeModalities(arch?.input_modalities, []);
    const explicitOutputs = normalizeModalities(arch?.output_modalities, []);
    const inputModalities: ModelModality[] =
      explicitInputs.length > 0 ? explicitInputs : ["text"];
    const outputModalities: ModelModality[] =
      explicitOutputs.length > 0 ? explicitOutputs : ["text"];
    const supportsVision = inputModalities.includes("image");
    const supportsImageGeneration = outputModalities.includes("image");
    const supportsVideoGeneration = outputModalities.includes("video");

    const topProvider =
      obj.top_provider && typeof obj.top_provider === "object"
        ? (obj.top_provider as Record<string, unknown>)
        : undefined;
    const parsedContext = toPositiveInt(obj.context_length ?? topProvider?.context_length);
    const parsedOutput = toPositiveInt(
      topProvider?.max_completion_tokens ?? obj.max_completion_tokens
    );
    const contextWindowTokens = parsedContext ?? 128_000;
    const maxOutputTokens = parsedOutput ?? 16_384;

    const supportedParams = Array.isArray(obj.supported_parameters)
      ? obj.supported_parameters
          .filter((x): x is string => typeof x === "string")
          .map((x) => x.trim().toLowerCase())
      : [];
    const reasoningObj =
      obj.reasoning && typeof obj.reasoning === "object"
        ? (obj.reasoning as Record<string, unknown>)
        : undefined;

    const rawExplicitEfforts = parseExplicitEfforts(
      reasoningObj?.supported_efforts ??
        obj.supported_reasoning_efforts ??
        obj.reasoning_efforts
    );
    const rawDefaultEffort = parseReasoningEffortToken(
      reasoningObj?.default_effort ?? obj.default_reasoning_effort
    );
    const hasReasoningParam =
      supportedParams.includes("reasoning") ||
      supportedParams.includes("include_reasoning") ||
      supportedParams.includes("reasoning_effort");
    const hasActiveExplicitEffort =
      rawExplicitEfforts.some((effort) => effort !== "off") ||
      (rawDefaultEffort !== undefined && rawDefaultEffort !== "off");

    const hasExplicitReasoningFlag = Boolean(
      reasoningObj || supportedParams.length > 0 || hasActiveExplicitEffort
    );
    const supportsReasoning = Boolean(
      reasoningObj || hasReasoningParam || hasActiveExplicitEffort
    );
    const combinedExplicitEfforts =
      rawExplicitEfforts.length > 0 && rawDefaultEffort && !rawExplicitEfforts.includes(rawDefaultEffort)
        ? sortUniqueReasoningEfforts([...rawExplicitEfforts, rawDefaultEffort])
        : rawExplicitEfforts;
    const supportedReasoningEfforts = supportsReasoning
      ? combinedExplicitEfforts.length > 0
        ? combinedExplicitEfforts
        : normalizeSupportedEfforts(undefined, true, modelKey)
      : [];
    const hasExplicitDefaultEffort = Boolean(
      supportsReasoning && rawDefaultEffort && supportedReasoningEfforts.includes(rawDefaultEffort)
    );
    const defaultReasoningEffort = supportsReasoning
      ? mapSingleEffort(rawDefaultEffort, supportedReasoningEfforts)
      : undefined;

    const pricingObj =
      obj.pricing && typeof obj.pricing === "object"
        ? (obj.pricing as Record<string, unknown>)
        : undefined;
    const promptPerTok = toNonNegativeNum(pricingObj?.prompt);
    const completionPerTok = toNonNegativeNum(pricingObj?.completion);
    const inputPricePerMtok =
      promptPerTok !== undefined ? Number((promptPerTok * 1_000_000).toFixed(4)) : 0;
    const outputPricePerMtok =
      completionPerTok !== undefined ? Number((completionPerTok * 1_000_000).toFixed(4)) : 0;

    out.push({
      entry: {
        id: `${vendorInfo.id}/${modelKey}`,
        vendor: vendorInfo.id,
        vendorName: vendorInfo.name,
        modelKey,
        name,
        aliases: fullId !== `${vendorInfo.id}/${modelKey}` ? [fullId] : [],
        suggestedProviderTypes: inferProviderTypesFromVendor(vendorInfo.id),
        supportsVision,
        inputModalities,
        outputModalities,
        supportsImageGeneration,
        supportsVideoGeneration,
        contextWindowTokens,
        maxOutputTokens,
        supportsReasoning,
        supportedReasoningEfforts,
        defaultReasoningEffort,
        inputPricePerMtok,
        outputPricePerMtok,
        source: "openrouter",
        updatedAt: nowIso
      },
      provenance: {
        inputModalities: explicitInputs.length > 0 ? 3 : 1,
        outputModalities: explicitOutputs.length > 0 ? 3 : 1,
        supportsReasoning: hasExplicitReasoningFlag ? 3 : 1,
        supportedReasoningEfforts: combinedExplicitEfforts.length > 0 ? 3 : 1,
        defaultReasoningEffort: hasExplicitDefaultEffort ? 3 : 1,
        contextWindowTokens: parsedContext !== undefined ? 3 : 1,
        maxOutputTokens: parsedOutput !== undefined ? 3 : 1,
        pricing: inputPricePerMtok > 0 || outputPricePerMtok > 0 ? 3 : 1
      }
    });
  }
  return out;
}

/**
 * 解析 OpenRouter /api/v1/models 响应结构为标准目录条目。
 * @author ding.shichen
 */
export function parseOpenRouterCatalog(payload: unknown, nowIso: string): ModelCatalogEntry[] {
  return buildOpenRouterCandidates(payload, nowIso).map((c) => c.entry);
}

function toCandidateFromEntry(entry: ModelCatalogEntry): CatalogCandidate {
  const inputModalities = normalizeModalities(
    entry.inputModalities,
    entry.supportsVision ? ["text", "image"] : ["text"]
  );
  const outputFallback: ModelModality[] = ["text"];
  if (entry.supportsImageGeneration) outputFallback.push("image");
  if (entry.supportsVideoGeneration) outputFallback.push("video");
  const outputModalities = normalizeModalities(entry.outputModalities, outputFallback);
  const supportedReasoningEfforts = entry.supportsReasoning
    ? sortUniqueReasoningEfforts(entry.supportedReasoningEfforts)
    : [];
  const defaultReasoningEffort = entry.supportsReasoning
    ? pickDefaultReasoningEffort(supportedReasoningEfforts, entry.defaultReasoningEffort)
    : undefined;

  const isBuiltin = entry.source === "builtin";
  const baseLevel: FieldProvenanceLevel = isBuiltin ? 2 : 3;
  return {
    entry: {
      ...entry,
      inputModalities,
      outputModalities,
      supportsVision: inputModalities.includes("image"),
      supportsImageGeneration: outputModalities.includes("image"),
      supportsVideoGeneration: outputModalities.includes("video"),
      supportedReasoningEfforts,
      defaultReasoningEffort
    },
    provenance: {
      inputModalities: baseLevel,
      outputModalities:
        isBuiltin
          ? 2
          : entry.outputModalities && entry.outputModalities.length > 0
            ? 3
            : 1,
      supportsReasoning: baseLevel,
      supportedReasoningEfforts:
        isBuiltin
          ? supportedReasoningEfforts.length > 0
            ? 2
            : 1
          : entry.source === "openrouter" && supportedReasoningEfforts.length > 0
            ? 3
            : 1,
      defaultReasoningEffort:
        isBuiltin
          ? defaultReasoningEffort
            ? 2
            : 1
          : entry.source === "openrouter" && defaultReasoningEffort
            ? 3
            : 1,
      contextWindowTokens: baseLevel,
      maxOutputTokens: baseLevel,
      pricing: entry.inputPricePerMtok > 0 || entry.outputPricePerMtok > 0 ? baseLevel : 1
    }
  };
}

function canonicalCatalogKey(entry: ModelCatalogEntry): string {
  return `${entry.vendor.toLowerCase()}::${entry.modelKey
    .toLowerCase()
    .replace(/^(claude-[a-z0-9-]+?)-(\d+)\.(\d+)/, "$1-$2-$3")
    .replace(/:(free|extended|thinking)$/, "")}`;
}

function mergeModalitiesByProvenance(
  baseMods: ModelModality[],
  baseLevel: FieldProvenanceLevel,
  incomingMods: ModelModality[],
  incomingLevel: FieldProvenanceLevel
): { modalities: ModelModality[]; level: FieldProvenanceLevel } {
  if (incomingLevel > baseLevel) {
    return { modalities: normalizeModalities(incomingMods, ["text"]), level: incomingLevel };
  }
  if (baseLevel > incomingLevel) {
    return { modalities: normalizeModalities(baseMods, ["text"]), level: baseLevel };
  }
  // 同为外部显式来源（level === 3）时取规范化并集以互补多源缺失模态；同为低级别时保持去重并集
  return {
    modalities: normalizeModalities([...baseMods, ...incomingMods], ["text"]),
    level: baseLevel
  };
}

function mergeTwoCandidates(
  baseCand: CatalogCandidate,
  incomingCand: CatalogCandidate
): CatalogCandidate {
  const base = baseCand.entry;
  const incoming = incomingCand.entry;
  const bp = baseCand.provenance;
  const ip = incomingCand.provenance;

  const aliases = Array.from(
    new Set([...base.aliases, ...incoming.aliases, base.modelKey, incoming.modelKey])
  ).filter((a) => a && a !== base.modelKey);

  const mergedInput = mergeModalitiesByProvenance(
    base.inputModalities,
    bp.inputModalities,
    incoming.inputModalities,
    ip.inputModalities
  );
  const mergedOutput = mergeModalitiesByProvenance(
    base.outputModalities,
    bp.outputModalities,
    incoming.outputModalities,
    ip.outputModalities
  );

  const supportsVision = mergedInput.modalities.includes("image");
  const supportsImageGeneration = mergedOutput.modalities.includes("image");
  const supportsVideoGeneration = mergedOutput.modalities.includes("video");

  const supportsReasoningLevel = Math.max(
    bp.supportsReasoning,
    ip.supportsReasoning
  ) as FieldProvenanceLevel;
  const supportsReasoning =
    ip.supportsReasoning > bp.supportsReasoning
      ? incoming.supportsReasoning || base.supportsReasoning
      : base.supportsReasoning || incoming.supportsReasoning;

  // 支持档位：高权重显式标注优先于内置快照与启发式推断
  let supportedReasoningEfforts: ReasoningEffort[] = [];
  let effortsLevel: FieldProvenanceLevel = 1;
  if (supportsReasoning) {
    if (ip.supportedReasoningEfforts > bp.supportedReasoningEfforts && incoming.supportedReasoningEfforts.length > 0) {
      supportedReasoningEfforts = sortUniqueReasoningEfforts(incoming.supportedReasoningEfforts);
      effortsLevel = ip.supportedReasoningEfforts;
    } else if (bp.supportedReasoningEfforts > ip.supportedReasoningEfforts && base.supportedReasoningEfforts.length > 0) {
      supportedReasoningEfforts = sortUniqueReasoningEfforts(base.supportedReasoningEfforts);
      effortsLevel = bp.supportedReasoningEfforts;
    } else {
      const union = sortUniqueReasoningEfforts([
        ...base.supportedReasoningEfforts,
        ...incoming.supportedReasoningEfforts
      ]);
      supportedReasoningEfforts =
        union.length > 0 ? union : normalizeSupportedEfforts(undefined, true, base.modelKey);
      effortsLevel = Math.max(bp.supportedReasoningEfforts, ip.supportedReasoningEfforts) as FieldProvenanceLevel;
    }
  }

  // 默认思考强度：高权重显式标注优先，并严格约束落在 supportedReasoningEfforts 范围内
  let defaultReasoningEffort: ReasoningEffort | undefined = undefined;
  let defaultEffortLevel: FieldProvenanceLevel = 1;
  if (supportsReasoning) {
    const incomingValid =
      incoming.defaultReasoningEffort &&
      supportedReasoningEfforts.includes(incoming.defaultReasoningEffort)
        ? incoming.defaultReasoningEffort
        : undefined;
    const baseValid =
      base.defaultReasoningEffort &&
      supportedReasoningEfforts.includes(base.defaultReasoningEffort)
        ? base.defaultReasoningEffort
        : undefined;

    if (ip.defaultReasoningEffort > bp.defaultReasoningEffort && incomingValid) {
      defaultReasoningEffort = incomingValid;
      defaultEffortLevel = ip.defaultReasoningEffort;
    } else if (bp.defaultReasoningEffort > ip.defaultReasoningEffort && baseValid) {
      defaultReasoningEffort = baseValid;
      defaultEffortLevel = bp.defaultReasoningEffort;
    } else if (incomingValid && incoming.source === "openrouter" && ip.defaultReasoningEffort >= bp.defaultReasoningEffort) {
      defaultReasoningEffort = incomingValid;
      defaultEffortLevel = ip.defaultReasoningEffort;
    } else if (baseValid) {
      defaultReasoningEffort = baseValid;
      defaultEffortLevel = bp.defaultReasoningEffort;
    } else if (incomingValid) {
      defaultReasoningEffort = incomingValid;
      defaultEffortLevel = ip.defaultReasoningEffort;
    } else {
      defaultReasoningEffort = pickDefaultReasoningEffort(supportedReasoningEfforts);
      defaultEffortLevel = 1;
    }
  }

  const contextWindowTokens =
    ip.contextWindowTokens > bp.contextWindowTokens
      ? incoming.contextWindowTokens
      : bp.contextWindowTokens > ip.contextWindowTokens
        ? base.contextWindowTokens
        : Math.max(base.contextWindowTokens, incoming.contextWindowTokens);
  const contextLevel = Math.max(bp.contextWindowTokens, ip.contextWindowTokens) as FieldProvenanceLevel;

  const maxOutputTokens =
    ip.maxOutputTokens > bp.maxOutputTokens
      ? incoming.maxOutputTokens
      : bp.maxOutputTokens > ip.maxOutputTokens
        ? base.maxOutputTokens
        : Math.max(base.maxOutputTokens, incoming.maxOutputTokens);
  const maxOutputLevel = Math.max(bp.maxOutputTokens, ip.maxOutputTokens) as FieldProvenanceLevel;

  const useIncomingPricing =
    ip.pricing > bp.pricing ||
    (ip.pricing === bp.pricing && (incoming.inputPricePerMtok > 0 || incoming.outputPricePerMtok > 0));
  const inputPricePerMtok = useIncomingPricing ? incoming.inputPricePerMtok : base.inputPricePerMtok;
  const outputPricePerMtok = useIncomingPricing ? incoming.outputPricePerMtok : base.outputPricePerMtok;
  const pricingLevel = Math.max(bp.pricing, ip.pricing) as FieldProvenanceLevel;

  return {
    entry: {
      ...base,
      name: incoming.name.length > base.name.length ? incoming.name : base.name,
      aliases,
      suggestedProviderTypes: Array.from(
        new Set([...base.suggestedProviderTypes, ...incoming.suggestedProviderTypes])
      ),
      supportsVision,
      inputModalities: mergedInput.modalities,
      outputModalities: mergedOutput.modalities,
      supportsImageGeneration,
      supportsVideoGeneration,
      contextWindowTokens,
      maxOutputTokens,
      supportsReasoning,
      supportedReasoningEfforts,
      defaultReasoningEffort,
      inputPricePerMtok,
      outputPricePerMtok,
      source: base.source === incoming.source ? base.source : "merged",
      updatedAt: incoming.updatedAt || base.updatedAt
    },
    provenance: {
      inputModalities: mergedInput.level,
      outputModalities: mergedOutput.level,
      supportsReasoning: supportsReasoningLevel,
      supportedReasoningEfforts: effortsLevel,
      defaultReasoningEffort: defaultEffortLevel,
      contextWindowTokens: contextLevel,
      maxOutputTokens: maxOutputLevel,
      pricing: pricingLevel
    }
  };
}

function mergeCatalogCandidates(candidates: CatalogCandidate[]): ModelCatalogEntry[] {
  const byId = new Map<string, CatalogCandidate>();
  const keyToId = new Map<string, string>();

  const upsert = (cand: CatalogCandidate) => {
    const normId = cand.entry.id.toLowerCase();
    const canonKey = canonicalCatalogKey(cand.entry);
    const existingId = byId.has(normId) ? normId : keyToId.get(canonKey);
    if (existingId && byId.has(existingId)) {
      const merged = mergeTwoCandidates(byId.get(existingId)!, cand);
      byId.set(existingId, merged);
      keyToId.set(canonKey, existingId);
      return;
    }
    byId.set(normId, cand);
    keyToId.set(canonKey, normId);
  };

  for (const cand of candidates) upsert(cand);

  return Array.from(byId.values())
    .map((c) => c.entry)
    .sort((a, b) => {
      const v = a.vendor.localeCompare(b.vendor);
      return v !== 0 ? v : a.name.localeCompare(b.name);
    });
}

/**
 * 融合多数据源（内置快照 + models.dev + OpenRouter）的知名大模型目录条目并去重排序。
 * 显式标注的能力参数优先于缺省/推断值。
 * @author ding.shichen
 */
export function mergeModelCatalogEntries(sources: {
  builtin: ModelCatalogEntry[];
  modelsDev?: ModelCatalogEntry[];
  openRouter?: ModelCatalogEntry[];
}): ModelCatalogEntry[] {
  return mergeCatalogCandidates([
    ...sources.builtin.map(toCandidateFromEntry),
    ...(sources.modelsDev ?? []).map(toCandidateFromEntry),
    ...(sources.openRouter ?? []).map(toCandidateFromEntry)
  ]);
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
    fetchJson(modelsDevUrl).then((data) => buildModelsDevCandidates(data, nowIso)),
    fetchJson(openRouterUrl).then((data) => buildOpenRouterCandidates(data, nowIso))
  ]);

  const sourcesStatus: ModelCatalogSyncSourceStatus[] = [];
  let modelsDevCandidates: CatalogCandidate[] = [];
  let openRouterCandidates: CatalogCandidate[] = [];

  if (devResult.status === "fulfilled") {
    modelsDevCandidates = devResult.value;
    sourcesStatus.push({ name: "models.dev", ok: true, count: modelsDevCandidates.length });
  } else {
    sourcesStatus.push({
      name: "models.dev",
      ok: false,
      count: 0,
      error: devResult.reason instanceof Error ? devResult.reason.message : String(devResult.reason)
    });
  }

  if (orResult.status === "fulfilled") {
    openRouterCandidates = orResult.value;
    sourcesStatus.push({ name: "openrouter", ok: true, count: openRouterCandidates.length });
  } else {
    sourcesStatus.push({
      name: "openrouter",
      ok: false,
      count: 0,
      error: orResult.reason instanceof Error ? orResult.reason.message : String(orResult.reason)
    });
  }

  const entries = mergeCatalogCandidates([
    ...BUILTIN_MODEL_CATALOG.map(toCandidateFromEntry),
    ...modelsDevCandidates,
    ...openRouterCandidates
  ]);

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
  const requiredInputs = normalizeModalities(
    [...(query?.inputModalities ?? []), ...(query?.visionOnly ? (["image"] as const) : [])],
    []
  );
  const requiredOutputs = normalizeModalities(query?.outputModalities, []);

  let filtered = entries.filter((item) => {
    if (vendorFilter && item.vendor.toLowerCase() !== vendorFilter) return false;
    if (providerType && !item.suggestedProviderTypes.includes(providerType)) return false;
    if (
      !modelSupportsModalities(item, {
        ...(requiredInputs.length > 0 ? { inputModalities: requiredInputs } : {}),
        ...(requiredOutputs.length > 0 ? { outputModalities: requiredOutputs } : {}),
        ...(query?.reasoningOnly ? { supportsReasoning: true } : {})
      })
    ) {
      return false;
    }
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
  const offset = Math.max(0, query?.offset ?? 0);
  if (offset > 0 || (query?.limit !== undefined && filtered.length > query.limit)) {
    filtered =
      query?.limit !== undefined
        ? filtered.slice(offset, offset + query.limit)
        : filtered.slice(offset);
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
    const inputModalities =
      item.inputModalities && item.inputModalities.length > 0
        ? normalizeModalities(item.inputModalities, ["text"])
        : normalizeModalities(matched.inputModalities, ["text"]);
    const outputModalities =
      item.outputModalities && item.outputModalities.length > 0
        ? normalizeModalities(item.outputModalities, ["text"])
        : normalizeModalities(
            matched.outputModalities,
            item.supportsImageGeneration ? ["text", "image"] : ["text"]
          );
    const hasExplicitItemReasoning =
      Boolean(item.supportedReasoningEfforts?.some((effort) => effort !== "off")) ||
      (item.defaultReasoningEffort !== undefined && item.defaultReasoningEffort !== "off");
    const supportsReasoning =
      item.supportsReasoning ?? (hasExplicitItemReasoning ? true : matched.supportsReasoning);
    return {
      ...item,
      catalogModelId: matched.id,
      contextWindowTokens: item.contextWindowTokens ?? matched.contextWindowTokens,
      maxOutputTokens: item.maxOutputTokens ?? matched.maxOutputTokens,
      inputModalities,
      outputModalities,
      supportsVision: item.supportsVision ?? inputModalities.includes("image"),
      supportsImageGeneration:
        item.supportsImageGeneration ?? outputModalities.includes("image"),
      supportsVideoGeneration:
        item.supportsVideoGeneration ?? outputModalities.includes("video"),
      supportsReasoning,
      supportedReasoningEfforts: supportsReasoning
        ? (item.supportedReasoningEfforts ?? matched.supportedReasoningEfforts)
        : undefined,
      defaultReasoningEffort: supportsReasoning
        ? (item.defaultReasoningEffort ?? matched.defaultReasoningEffort)
        : undefined,
      inputPricePerMtok: item.inputPricePerMtok ?? matched.inputPricePerMtok,
      outputPricePerMtok: item.outputPricePerMtok ?? matched.outputPricePerMtok
    };
  });
}
