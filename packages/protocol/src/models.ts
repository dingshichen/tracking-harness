import { z } from "zod";
import {
  INVALID_CRON_TIMEZONE_MESSAGE,
  validateCronExpression,
  validateCronTimezone
} from "./cron.js";
import {
  normalizeTracePolicy,
  TracePolicyPatchSchema,
  TracePolicySchema,
  type TracePolicy
} from "./trace-policy.js";

/**
 * 大模型供应商标识枚举 Schema。
 * @author ding.shichen
 */
export const LlmProviderIdSchema = z.enum([
  "anthropic",
  "openai",
  "openai-responses",
  "google-genai",
  "deepseek",
  "mock"
]);
/**
 * 大模型供应商标识类型。
 * @author ding.shichen
 */
export type LlmProviderId = z.infer<typeof LlmProviderIdSchema>;

/**
 * 模型推理深度有序常量列表（`off` 表示关闭深度思考，`max` 表示最高推理深度）。
 * @author ding.shichen
 */
export const REASONING_EFFORTS = ["off", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * 模型推理深度（Reasoning Effort）枚举 Schema；`off` 表示关闭深度思考（快速模式），`max` 表示最高推理深度。
 * @author ding.shichen
 */
export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);
/**
 * 模型推理深度类型。
 * @author ding.shichen
 */
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

/**
 * 模型标准模态有序常量列表（严格限定文本、图像、语音、视频四项，不纳入 PDF/文档）。
 * @author ding.shichen
 */
export const MODEL_MODALITIES = ["text", "image", "audio", "video"] as const;

/**
 * 模型标准模态枚举 Schema。
 * @author ding.shichen
 */
export const ModelModalitySchema = z.enum(MODEL_MODALITIES);

/**
 * 模型标准模态类型。
 * @author ding.shichen
 */
export type ModelModality = z.infer<typeof ModelModalitySchema>;

/**
 * 模型标准模态统一简体中文标签映射表。
 * @author ding.shichen
 */
export const MODEL_MODALITY_LABELS: Readonly<Record<ModelModality, string>> = {
  text: "文本",
  image: "图像",
  audio: "语音",
  video: "视频"
};

/**
 * 将任意外部源或用户输入中的单个模态标识归一化为系统标准 4 项模态；不在范围内的项返回 `null`。
 * @author ding.shichen
 */
export function normalizeModalityToken(raw: unknown): ModelModality | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (lower === "text" || lower === "txt" || lower === "string" || lower === "文本") {
    return "text";
  }
  if (
    lower === "image" ||
    lower === "images" ||
    lower === "vision" ||
    lower === "img" ||
    lower === "picture" ||
    lower === "图像"
  ) {
    return "image";
  }
  if (
    lower === "audio" ||
    lower === "speech" ||
    lower === "voice" ||
    lower === "sound" ||
    lower === "语音" ||
    lower === "音频"
  ) {
    return "audio";
  }
  if (lower === "video" || lower === "videos" || lower === "视频") {
    return "video";
  }
  return null;
}

/**
 * 将模态列表归一化为去重且按标准顺序排列的 `ModelModality[]`；若无有效项则返回 `fallback` 副本。
 * @author ding.shichen
 */
export function normalizeModalities(
  raw: unknown,
  fallback: readonly ModelModality[] = ["text"]
): ModelModality[] {
  const collected = new Set<ModelModality>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const normalized = normalizeModalityToken(item);
      if (normalized) collected.add(normalized);
    }
  } else if (typeof raw === "string") {
    for (const part of raw.split(",")) {
      const normalized = normalizeModalityToken(part);
      if (normalized) collected.add(normalized);
    }
  }
  if (collected.size === 0) {
    return [...fallback];
  }
  return MODEL_MODALITIES.filter((mod) => collected.has(mod));
}

/**
 * 将模型对象的输入模态解析为标准 `ModelModality[]`：
 * 优先使用显式 `inputModalities`，缺省时平滑兼容历史 `supportsVision` 标记。
 * @author ding.shichen
 */
export function resolveModelInputModalities(model: {
  inputModalities?: readonly unknown[] | null;
  supportsVision?: boolean | null;
}): ModelModality[] {
  const explicit = normalizeModalities(model.inputModalities, []);
  if (explicit.length > 0) return explicit;
  return model.supportsVision ? ["text", "image"] : ["text"];
}

/**
 * 将模型对象的输出模态解析为标准 `ModelModality[]`：
 * 优先使用显式 `outputModalities`，缺省时平滑兼容历史生图/生视频标记。
 * @author ding.shichen
 */
export function resolveModelOutputModalities(model: {
  outputModalities?: readonly unknown[] | null;
  supportsImageGeneration?: boolean | null;
  supportsVideoGeneration?: boolean | null;
}): ModelModality[] {
  const explicit = normalizeModalities(model.outputModalities, []);
  if (explicit.length > 0) return explicit;
  const out: ModelModality[] = ["text"];
  if (model.supportsImageGeneration) out.push("image");
  if (model.supportsVideoGeneration) out.push("video");
  return out;
}

/**
 * 获取模型标准模态的统一简体中文展示名称。
 * @author ding.shichen
 */
export function getModelModalityLabel(modality: ModelModality | string): string {
  const normalized = normalizeModalityToken(modality);
  return normalized ? MODEL_MODALITY_LABELS[normalized] : String(modality);
}

/**
 * 按模态与推理能力筛选可用模型的条件定义（同组多选使用 AND 语义，即同时满足全部所需模态）。
 * @author ding.shichen
 */
export interface ModelModalityFilter {
  inputModalities?: readonly ModelModality[];
  outputModalities?: readonly ModelModality[];
  supportsReasoning?: boolean;
}

/**
 * 具备基础模态与推理能力描述字段的模型对象最小约束接口。
 * @author ding.shichen
 */
export interface ModelCapabilityLike {
  inputModalities?: readonly unknown[] | null;
  outputModalities?: readonly unknown[] | null;
  supportsVision?: boolean | null;
  supportsImageGeneration?: boolean | null;
  supportsVideoGeneration?: boolean | null;
  supportsReasoning?: boolean | null;
}

/**
 * 判断单个模型是否满足目标输入模态、输出模态与推理能力要求（向后兼容仅有布尔能力标记的存量模型）。
 * @author ding.shichen
 */
export function modelSupportsModalities(
  model: ModelCapabilityLike,
  filter?: ModelModalityFilter
): boolean {
  if (!filter) return true;
  if (filter.supportsReasoning !== undefined) {
    if (Boolean(model.supportsReasoning) !== filter.supportsReasoning) {
      return false;
    }
  }
  const requiredInputs = normalizeModalities(filter.inputModalities, []);
  if (requiredInputs.length > 0) {
    const actualInputs = resolveModelInputModalities(model);
    if (!requiredInputs.every((mod) => actualInputs.includes(mod))) {
      return false;
    }
  }
  const requiredOutputs = normalizeModalities(filter.outputModalities, []);
  if (requiredOutputs.length > 0) {
    const actualOutputs = resolveModelOutputModalities(model);
    if (!requiredOutputs.every((mod) => actualOutputs.includes(mod))) {
      return false;
    }
  }
  return true;
}

/**
 * 按所需输入模态、输出模态与推理能力批量筛选可用模型列表。
 * @author ding.shichen
 */
export function filterModelsByModalities<T extends ModelCapabilityLike>(
  models: readonly T[],
  filter?: ModelModalityFilter
): T[] {
  if (!filter) return [...models];
  return models.filter((model) => modelSupportsModalities(model, filter));
}

/**
 * 从支持的思考强度档位列表中选取一个合法默认档位（优先 `high`，其次 `medium`，否则取末项）。
 * @author ding.shichen
 */
export function pickDefaultReasoningEffort(
  supportedEfforts: readonly ReasoningEffort[],
  preferred?: ReasoningEffort | null
): ReasoningEffort | undefined {
  if (supportedEfforts.length === 0) return undefined;
  if (preferred && supportedEfforts.includes(preferred)) {
    return preferred;
  }
  if (supportedEfforts.includes("high")) return "high";
  if (supportedEfforts.includes("medium")) return "medium";
  return supportedEfforts[supportedEfforts.length - 1];
}

/**
 * 规范化支持的思考强度档位列表（去重并按 `off`→`max` 标准顺序排列）。
 * @author ding.shichen
 */
export function sortUniqueReasoningEfforts(
  efforts: readonly ReasoningEffort[] | null | undefined
): ReasoningEffort[] {
  if (!efforts || efforts.length === 0) return [];
  const set = new Set<ReasoningEffort>(efforts);
  return REASONING_EFFORTS.filter((e) => set.has(e));
}

const REASONING_EFFORT_RANK: Record<ReasoningEffort, number> = {
  off: -1,
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4
};

/**
 * 判断模型标识是否为不支持 `MEDIUM` 思考档位的 Gemini 3.0 Pro 系列
 * （如 `gemini-3-pro-preview`、`gemini-3-pro`、`gemini-3.0-pro-preview`、`gemini-3-pro-image-preview`；
 * 不含支持 `MEDIUM` 的 `gemini-3.1-pro*` 及 `gemini-3-flash*`）。
 *
 * @author ding.shichen
 */
export function isGemini3ProWithoutMediumModel(model?: string | null): boolean {
  if (!model) return false;
  const cleaned = model
    .trim()
    .replace(/^models\//i, "")
    .replace(/^[^/]+\//, "");
  return /^gemini-3(?:\.0)?-pro(?:$|[-_.])/i.test(cleaned);
}

/**
 * 将目标推理档位确定性地收敛至指定允许列表中：
 * - 若列表已包含目标档位，原样返回；
 * - 若目标为 `off` 但模型不支持关闭思考，回退至列表中的最低思考档（例如 `low`）；
 * - 其余按档位距离最近收敛，距离相同时优先取较高档位（例如 `medium` 在 `["low", "high"]` 中确定回退为 `high`）。
 *
 * @author ding.shichen
 */
export function fallbackReasoningEffortToSupported(
  target: ReasoningEffort,
  supportedEfforts: readonly ReasoningEffort[]
): ReasoningEffort {
  const ordered = sortUniqueReasoningEfforts(supportedEfforts);
  if (ordered.length === 0) return target;
  if (ordered.includes(target)) return target;
  if (target === "off") {
    return ordered[0]!;
  }
  const targetRank = REASONING_EFFORT_RANK[target];
  return [...ordered].sort((a, b) => {
    const distDiff =
      Math.abs(REASONING_EFFORT_RANK[a] - targetRank) -
      Math.abs(REASONING_EFFORT_RANK[b] - targetRank);
    if (distDiff !== 0) return distDiff;
    return REASONING_EFFORT_RANK[b] - REASONING_EFFORT_RANK[a];
  })[0]!;
}

/**
 * 解析单个模型实际允许暴露与发送的推理档位列表（统一收敛已知版本限制，避免前端回显、目录与出站参数脱节）。
 * @author ding.shichen
 */
export function resolveModelSupportedReasoningEfforts(model: {
  provider?: LlmProviderId;
  model?: string | null;
  supportsReasoning?: boolean | null;
  supportedReasoningEfforts?: readonly ReasoningEffort[] | null;
}): ReasoningEffort[] {
  if (model.supportsReasoning === false) {
    return [];
  }
  const raw = sortUniqueReasoningEfforts(model.supportedReasoningEfforts);
  const base: ReasoningEffort[] = raw.length > 0 ? raw : [...REASONING_EFFORTS];
  if (
    isGemini3ProWithoutMediumModel(model.model) &&
    (!model.provider || model.provider === "google-genai")
  ) {
    const filtered = base.filter((effort) => effort === "low" || effort === "high");
    return filtered.length > 0 ? filtered : ["low", "high"];
  }
  return base;
}

/**
 * 按目标模型的支持推理档位列表重新校验会话级 `reasoningEffort` 覆盖值：
 * - 目标模型不支持推理或未提供有效支持列表时返回 `null`（清除覆盖）；
 * - 原覆盖值未设置时返回 `null`（沿用新模型默认档）；
 * - 原覆盖值在目标模型支持列表内时原样保留，不受支持时返回 `null` 以恢复新模型默认档。
 *
 * @author ding.shichen
 */
export function reconcileSessionReasoningEffortForModel(
  model:
    | {
        provider?: LlmProviderId;
        model?: string | null;
        supportsReasoning?: boolean | null;
        supportedReasoningEfforts?: readonly ReasoningEffort[] | null;
      }
    | null
    | undefined,
  currentOverride?: ReasoningEffort | null
): ReasoningEffort | null {
  if (currentOverride === undefined || currentOverride === null) {
    return null;
  }
  if (!model || model.supportsReasoning === false) {
    return null;
  }
  const allowed = resolveModelSupportedReasoningEfforts(model);
  if (allowed.length === 0) {
    return null;
  }
  return allowed.includes(currentOverride) ? currentOverride : null;
}

/**
 * 解析模型在会话或设置界面中应回显的有效推理档位；对历史保存或切换模型后遗留的不受支持档位提供确定回退。
 * @author ding.shichen
 */
export function resolveModelDisplayedReasoningEffort(
  model:
    | {
        provider?: LlmProviderId;
        model?: string | null;
        supportsReasoning?: boolean | null;
        supportedReasoningEfforts?: readonly ReasoningEffort[] | null;
        reasoningEffort?: ReasoningEffort | null;
      }
    | null
    | undefined,
  sessionOverride?: ReasoningEffort | null
): ReasoningEffort | undefined {
  if (!model || model.supportsReasoning === false) return undefined;
  const allowed = resolveModelSupportedReasoningEfforts(model);
  if (allowed.length === 0) {
    return sessionOverride ?? model.reasoningEffort ?? undefined;
  }
  if (sessionOverride !== undefined && sessionOverride !== null) {
    if (allowed.includes(sessionOverride)) {
      return sessionOverride;
    }
    // 历史残留或切换前的不受支持会话覆盖（如不支持关闭思考的模型收到 off），优先恢复新模型默认档
    const modelDefault = model.reasoningEffort ?? undefined;
    if (modelDefault && allowed.includes(modelDefault)) {
      return modelDefault;
    }
    return fallbackReasoningEffortToSupported(modelDefault ?? sessionOverride, allowed);
  }
  const candidate = model.reasoningEffort ?? undefined;
  if (!candidate) return pickDefaultReasoningEffort(allowed);
  return fallbackReasoningEffortToSupported(candidate, allowed);
}

/**
 * OpenAI Chat Completions 输出上限字段偏好枚举 Schema。
 * @author ding.shichen
 */
export const OpenAIMaxTokensFieldSchema = z.enum(["auto", "max_tokens", "max_completion_tokens"]);
/**
 * OpenAI Chat Completions 输出上限字段偏好类型。
 * @author ding.shichen
 */
export type OpenAIMaxTokensField = z.infer<typeof OpenAIMaxTokensFieldSchema>;

/**
 * 生图能力画质枚举 Schema。
 * @author ding.shichen
 */
export const ImageGenerationQualitySchema = z.enum(["low", "medium", "high", "standard", "hd"]);
/**
 * 生图能力画质类型。
 * @author ding.shichen
 */
export type ImageGenerationQuality = z.infer<typeof ImageGenerationQualitySchema>;

/**
 * 模型生图配置参数 Schema（默认分辨率、宽高比、画质与单次最大张数）。
 * @author ding.shichen
 */
export const ImageGenerationConfigSchema = z.object({
  defaultResolution: z.string().trim().min(1).max(40).optional(),
  defaultAspectRatio: z.string().trim().min(1).max(20).optional(),
  defaultQuality: ImageGenerationQualitySchema.optional(),
  maxCount: z.number().int().min(1).max(16).optional()
});
/**
 * 模型生图配置参数类型。
 * @author ding.shichen
 */
export type ImageGenerationConfig = z.infer<typeof ImageGenerationConfigSchema>;

/**
 * 模型生视频配置参数 Schema（默认分辨率、宽高比、默认时长秒数与默认帧率）。
 * @author ding.shichen
 */
export const VideoGenerationConfigSchema = z.object({
  defaultResolution: z.string().trim().min(1).max(40).optional(),
  defaultAspectRatio: z.string().trim().min(1).max(20).optional(),
  defaultDurationSeconds: z.number().int().min(1).max(600).optional(),
  defaultFps: z.number().int().min(1).max(120).optional()
});
/**
 * 模型生视频配置参数类型。
 * @author ding.shichen
 */
export type VideoGenerationConfig = z.infer<typeof VideoGenerationConfigSchema>;

/**
 * 工具级执行权限判定动作枚举 Schema。
 * @author ding.shichen
 */
export const ToolPermissionDecisionSchema = z.enum(["allow", "ask", "deny"]);
/**
 * 工具级执行权限判定动作类型。
 * @author ding.shichen
 */
export type ToolPermissionDecision = z.infer<typeof ToolPermissionDecisionSchema>;

/**
 * 细粒度工具级权限规则配置数据结构 Schema（支持精确工具名与 `*` 通配符）。
 * @author ding.shichen
 */
export const ToolPermissionRulesSchema = z.object({
  allow: z.array(z.string().trim().min(1)).default([]),
  ask: z.array(z.string().trim().min(1)).default([]),
  deny: z.array(z.string().trim().min(1)).default([])
});
/**
 * 细粒度工具级权限规则配置类型。
 * @author ding.shichen
 */
export type ToolPermissionRules = z.infer<typeof ToolPermissionRulesSchema>;

/**
 * 会话工具执行权限模式有序常量列表（对齐 Claude Desktop 五档执行模式）。
 * @author ding.shichen
 */
export const PERMISSION_MODES = [
  "auto",
  "manual",
  "accept_edits",
  "plan",
  "bypass_permissions"
] as const;

/**
 * 新建组织与安全回退场景默认允许的权限模式列表（默认关闭高危的 bypass_permissions）。
 * @author ding.shichen
 */
export const DEFAULT_ALLOWED_PERMISSION_MODES = [
  "auto",
  "manual",
  "accept_edits",
  "plan"
] as const;

/**
 * 规范化后的会话工具执行权限模式严格枚举 Schema。
 * @author ding.shichen
 */
export const CanonicalPermissionModeSchema = z.enum(PERMISSION_MODES);

/**
 * 历史权限模式向新五档枚举平滑兼容的映射表（ask -> manual、code -> accept_edits）。
 * @author ding.shichen
 */
export const LEGACY_PERMISSION_MODE_MAP: Readonly<Record<string, PermissionMode>> = {
  ask: "manual",
  code: "accept_edits"
};

/**
 * 会话工具执行权限模式枚举 Schema（运行时兼容历史值 ask/code，静态类型严格为五档规范值）。
 * @author ding.shichen
 */
export const PermissionModeSchema = z.preprocess((val) => {
  if (typeof val === "string") {
    const trimmed = val.trim().toLowerCase();
    if (trimmed in LEGACY_PERMISSION_MODE_MAP) {
      return LEGACY_PERMISSION_MODE_MAP[trimmed];
    }
    return trimmed;
  }
  return val;
}, CanonicalPermissionModeSchema);
/**
 * 会话工具执行权限模式类型。
 * @author ding.shichen
 */
export type PermissionMode = z.infer<typeof CanonicalPermissionModeSchema>;

/**
 * 单个执行权限模式的统一展示元数据（跨工作台、中控后台与导出共享单一数据源）。
 * @author ding.shichen
 */
export interface PermissionModeMeta {
  value: PermissionMode;
  label: string;
  description: string;
  shortcutKey: string;
  recommended?: boolean;
  dangerous?: boolean;
}

/**
 * 五种执行权限模式的统一简体中文元数据定义。
 * @author ding.shichen
 */
export const PERMISSION_MODE_METADATA: readonly PermissionModeMeta[] = [
  {
    value: "auto",
    label: "自动",
    description: "由智能体自动判断权限",
    shortcutKey: "1",
    recommended: true
  },
  {
    value: "manual",
    label: "手动确认",
    description: "变更前始终询问确认",
    shortcutKey: "2"
  },
  {
    value: "accept_edits",
    label: "自动接受编辑",
    description: "自动放行所有文件编辑",
    shortcutKey: "3"
  },
  {
    value: "plan",
    label: "规划",
    description: "先制定计划再进行变更",
    shortcutKey: "4"
  },
  {
    value: "bypass_permissions",
    label: "跳过权限",
    description: "自动放行全部权限检查",
    shortcutKey: "5",
    dangerous: true
  }
] as const;

/**
 * 规范化任意历史或输入权限模式字符串，无效时回退至默认模式。
 * @author ding.shichen
 */
export function normalizePermissionMode(
  raw: unknown,
  fallback: PermissionMode = "auto"
): PermissionMode {
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if ((PERMISSION_MODES as readonly string[]).includes(trimmed)) {
      return trimmed as PermissionMode;
    }
    const mapped = LEGACY_PERMISSION_MODE_MAP[trimmed];
    if (mapped) return mapped;
  }
  return fallback;
}

/**
 * 规范化组织允许的权限模式列表（兼容旧值、去重并保持五档标准顺序）。
 * @author ding.shichen
 */
export function normalizeAllowedPermissionModes(
  raw?: readonly unknown[] | null
): PermissionMode[] {
  if (!raw || raw.length === 0) return [];
  const normalized = new Set<PermissionMode>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().toLowerCase();
    if ((PERMISSION_MODES as readonly string[]).includes(trimmed)) {
      normalized.add(trimmed as PermissionMode);
      continue;
    }
    const mapped = LEGACY_PERMISSION_MODE_MAP[trimmed];
    if (mapped) {
      normalized.add(mapped);
    }
  }
  return PERMISSION_MODES.filter((mode) => normalized.has(mode));
}

/**
 * 将权限模式枚举值格式化为统一简体中文名称（兼容旧值 ask/code）。
 * @author ding.shichen
 */
export function getPermissionModeLabel(mode: PermissionMode | string): string {
  const trimmed = typeof mode === "string" ? mode.trim().toLowerCase() : "";
  const canonical =
    (PERMISSION_MODES as readonly string[]).includes(trimmed)
      ? (trimmed as PermissionMode)
      : LEGACY_PERMISSION_MODE_MAP[trimmed];
  if (!canonical) return String(mode);
  return PERMISSION_MODE_METADATA.find((item) => item.value === canonical)?.label ?? String(mode);
}

/**
 * 界面信息展示密度枚举 Schema。
 * @author ding.shichen
 */
export const ViewDensitySchema = z.enum(["summary", "normal", "verbose"]);
/**
 * 界面信息展示密度类型。
 * @author ding.shichen
 */
export type ViewDensity = z.infer<typeof ViewDensitySchema>;

/**
 * 模型供应商配置数据结构 Schema。
 * @author ding.shichen
 */
export const ProviderConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: LlmProviderIdSchema,
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  maxTokensField: OpenAIMaxTokensFieldSchema.optional(),
  enabled: z.boolean().default(true),
  scope: z.enum(["org", "local", "personal"]).optional(),
  managed: z.boolean().optional(),
  apiKeyMasked: z.string().optional(),
  ownerUserId: z.string().optional()
});
/**
 * 模型供应商配置类型。
 * @author ding.shichen
 */
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

/**
 * 供应商声明的界面推理档位到原始出站参数值的映射（例如 `{ low: "minimal" }`），
 * 避免仅支持非标准别名（如 `minimal`）的 OpenAI 兼容端点被发送不支持的 `low`。
 *
 * @author ding.shichen
 */
export const ReasoningEffortWireMapSchema = z.object({
  off: z.string().trim().min(1).optional(),
  low: z.string().trim().min(1).optional(),
  medium: z.string().trim().min(1).optional(),
  high: z.string().trim().min(1).optional(),
  xhigh: z.string().trim().min(1).optional(),
  max: z.string().trim().min(1).optional()
});
/**
 * 供应商原始推理档位映射类型。
 * @author ding.shichen
 */
export type ReasoningEffortWireMap = z.infer<typeof ReasoningEffortWireMapSchema>;

/**
 * 规范化推理档位出站映射：去除空白与与标准枚举同名的冗余项；无有效覆盖项时返回 `undefined`。
 *
 * @author ding.shichen
 */
export function normalizeReasoningEffortWireMap(
  raw: ReasoningEffortWireMap | null | undefined
): ReasoningEffortWireMap | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const cleaned: ReasoningEffortWireMap = {};
  for (const key of REASONING_EFFORTS) {
    const val = raw[key];
    if (typeof val !== "string") continue;
    const trimmed = val.trim();
    if (!trimmed || trimmed.toLowerCase() === key) continue;
    cleaned[key] = trimmed;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/**
 * 从供应商接口自动发现的可用模型信息 Schema。
 * @author ding.shichen
 */
export const DiscoveredModelSchema = z.object({
  model: z.string(),
  label: z.string(),
  contextWindowTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  ownedBy: z.string().optional(),
  catalogModelId: z.string().optional(),
  inputModalities: z.array(ModelModalitySchema).min(1).optional(),
  outputModalities: z.array(ModelModalitySchema).min(1).optional(),
  supportsVision: z.boolean().optional(),
  supportsImageGeneration: z.boolean().optional(),
  imageGenerationConfig: ImageGenerationConfigSchema.nullable().optional(),
  supportsVideoGeneration: z.boolean().optional(),
  videoGenerationConfig: VideoGenerationConfigSchema.nullable().optional(),
  supportsReasoning: z.boolean().optional(),
  supportedReasoningEfforts: z.array(ReasoningEffortSchema).optional(),
  reasoningEffortWireMap: ReasoningEffortWireMapSchema.optional(),
  defaultReasoningEffort: ReasoningEffortSchema.optional(),
  inputPricePerMtok: z.number().nonnegative().optional(),
  outputPricePerMtok: z.number().nonnegative().optional()
});
/**
 * 从供应商接口自动发现的模型信息类型。
 * @author ding.shichen
 */
export type DiscoveredModel = z.infer<typeof DiscoveredModelSchema>;

/**
 * 单个模型配置数据结构 Schema。
 * @author ding.shichen
 */
export const ModelConfigSchema = z.object({
  id: z.string(),
  providerId: z.string().optional(),
  provider: LlmProviderIdSchema,
  model: z.string(),
  label: z.string(),
  enabled: z.boolean().default(true),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  catalogModelId: z.string().nullable().optional(),
  inputModalities: z.array(ModelModalitySchema).min(1).optional(),
  outputModalities: z.array(ModelModalitySchema).min(1).optional(),
  supportsVision: z.boolean().optional(),
  supportsImageGeneration: z.boolean().optional(),
  imageGenerationConfig: ImageGenerationConfigSchema.nullable().optional(),
  supportsVideoGeneration: z.boolean().optional(),
  videoGenerationConfig: VideoGenerationConfigSchema.nullable().optional(),
  supportsReasoning: z.boolean().optional(),
  supportedReasoningEfforts: z.array(ReasoningEffortSchema).optional(),
  reasoningEffortWireMap: ReasoningEffortWireMapSchema.optional(),
  reasoningEffort: ReasoningEffortSchema.default("xhigh"),
  maxTokensField: OpenAIMaxTokensFieldSchema.optional(),
  contextWindowTokens: z.number().int().positive().default(1_000_000),
  maxOutputTokens: z.number().int().positive().default(16_384),
  temperature: z.number().min(0).max(2).default(0.2),
  fallbackModels: z.array(z.string()).default([]),
  scope: z.enum(["org", "local", "personal"]).optional(),
  managed: z.boolean().optional(),
  providerName: z.string().optional()
});
/**
 * 单个模型配置类型。
 * @author ding.shichen
 */
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

/**
 * 远程 MCP 连接器 OAuth 2.0 非敏感配置与脱敏状态数据结构 Schema（严禁存储明文令牌或 Client Secret）。
 * @author ding.shichen
 */
export const McpServerOAuthConfigSchema = z.object({
  enabled: z.boolean().default(false),
  authorizationUrl: z.string().optional(),
  tokenUrl: z.string().optional(),
  clientId: z.string().optional(),
  scopes: z.array(z.string()).default([]),
  connectionId: z.string().optional(),
  status: z.enum(["pending", "connected", "expired", "revoked", "error"]).optional(),
  tokenMasked: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional()
});
/**
 * 远程 MCP 连接器 OAuth 2.0 非敏感配置类型。
 * @author ding.shichen
 */
export type McpServerOAuthConfig = z.infer<typeof McpServerOAuthConfigSchema>;

/**
 * MCP 服务器连接配置数据结构 Schema。
 * @author ding.shichen
 */
export const McpServerConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  transport: z.enum(["stdio", "sse", "streamable_http"]),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  secretEnvKeys: z.array(z.string()).optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  secretHeaderKeys: z.array(z.string()).optional(),
  oauth: McpServerOAuthConfigSchema.optional(),
  templateId: z.string().optional(),
  enabled: z.boolean().default(true),
  toolCount: z.number().int().nonnegative().default(0),
  resourceCount: z.number().int().nonnegative().optional(),
  promptCount: z.number().int().nonnegative().optional(),
  lastTestedAt: z.string().optional(),
  lastTestStatus: z.enum(["ok", "error"]).optional(),
  lastTestError: z.string().optional(),
  /** 连接器来源作用域：`project` 表示来自工作区 `.tracking-harness/mcp.json`，缺省或 `user` 表示用户设置。 */
  scope: z.enum(["project", "user"]).optional(),
  /** 当 `scope === "project"` 时，指示是否叠加了用户本机覆盖项（如凭据或启停状态）。 */
  hasLocalOverride: z.boolean().optional(),
  /** 项目级配置文件相对路径（固定为 `.tracking-harness/mcp.json`）。 */
  sourcePath: z.string().optional()
});
/**
 * MCP 服务器连接配置类型。
 * @author ding.shichen
 */
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

/**
 * 工作区项目级 MCP 配置文件（`.tracking-harness/mcp.json`）解析与安全校验异常条目 Schema（严禁包含明文凭据）。
 * @author ding.shichen
 */
export const WorkspaceMcpIssueSchema = z.object({
  code: z.enum([
    "invalid_json",
    "invalid_schema",
    "plaintext_secret_rejected",
    "invalid_server_entry",
    "read_error"
  ]),
  serverId: z.string().optional(),
  serverName: z.string().optional(),
  field: z.string().optional(),
  message: z.string()
});
/**
 * 工作区项目级 MCP 配置文件异常条目类型。
 * @author ding.shichen
 */
export type WorkspaceMcpIssue = z.infer<typeof WorkspaceMcpIssueSchema>;

/**
 * 插件包配置数据结构 Schema。
 * @author ding.shichen
 */
export const PluginConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  enabled: z.boolean().default(true),
  skills: z.array(z.string()).default([]),
  mcpServerIds: z.array(z.string()).default([])
});
/**
 * 插件包配置类型。
 * @author ding.shichen
 */
export type PluginConfig = z.infer<typeof PluginConfigSchema>;

/**
 * 技能与记忆文件的作用域类型（工作区项目级 / 用户全局级）。
 * @author ding.shichen
 */
export const AssetScopeSchema = z.enum(["project", "global"]);
/**
 * 技能与记忆文件的作用域类型。
 * @author ding.shichen
 */
export type AssetScope = z.infer<typeof AssetScopeSchema>;

/**
 * 技能（Skill）摘要信息数据结构 Schema。
 * @author ding.shichen
 */
export const SkillSummarySchema = z.object({
  /** 技能唯一标识（对应技能目录名，用于启停与虚拟路径 `/skills/<id>/SKILL.md`） */
  id: z.string(),
  /** 对外展示名称（优先取 SKILL.md frontmatter `name`，缺失或为空时回退目录名） */
  name: z.string(),
  description: z.string(),
  path: z.string(),
  scope: AssetScopeSchema.default("project"),
  enabled: z.boolean().default(true),
  tokensEstimate: z.number().int().nonnegative().default(0),
  allowedTools: z.array(z.string().trim().min(1)).optional()
});
/**
 * 技能（Skill）摘要信息类型。
 * @author ding.shichen
 */
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

/**
 * 记忆文件（Memory File）摘要信息数据结构 Schema。
 * @author ding.shichen
 */
export const MemoryFileSummarySchema = z.object({
  path: z.string(),
  title: z.string(),
  scope: AssetScopeSchema.default("project"),
  enabled: z.boolean().default(true),
  tokensEstimate: z.number().int().nonnegative().default(0),
  updatedAt: z.string().optional()
});
/**
 * 记忆文件摘要信息类型。
 * @author ding.shichen
 */
export type MemoryFileSummary = z.infer<typeof MemoryFileSummarySchema>;

/**
 * 定时/Webhook 自动化任务（Routine）定义数据结构 Schema。
 * @author ding.shichen
 */
export const RoutineDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  prompt: z.string(),
  scheduleCron: z
    .string()
    .trim()
    .superRefine((val, ctx) => {
      const result = validateCronExpression(val);
      if (!result.valid) {
        ctx.addIssue({
          code: "custom",
          message: result.error ?? "Invalid cron expression."
        });
      }
    })
    .optional(),
  scheduleTimezone: z
    .string()
    .trim()
    .superRefine((val, ctx) => {
      const result = validateCronTimezone(val);
      if (!result.valid) {
        ctx.addIssue({
          code: "custom",
          message: result.error ?? INVALID_CRON_TIMEZONE_MESSAGE
        });
      }
    })
    .optional(),
  runAt: z.string().optional(),
  oneShot: z.boolean().optional(),
  botId: z.string().optional(),
  targetSessionId: z.string().optional(),
  webhookEnabled: z.boolean().default(false),
  webhookSecret: z.string().optional(),
  enabled: z.boolean().default(true),
  workspaceId: z.string().default("default"),
  lastRunAt: z.string().optional(),
  nextRunAt: z.string().optional(),
  lastStatus: z.enum(["idle", "running", "success", "error"]).default("idle")
});
/**
 * 自动化任务定义类型。
 * @author ding.shichen
 */
export type RoutineDefinition = z.infer<typeof RoutineDefinitionSchema>;

/**
 * 会话形态枚举 Schema：普通单人会话（direct）、云端 Bot 一对一会话（bot_dm）、人与人一对一会话（user_dm）、人与 Bot 群聊（group）。
 * @author ding.shichen
 */
export const SessionKindSchema = z.enum(["direct", "bot_dm", "user_dm", "group"]);
/**
 * 会话形态枚举类型。
 * @author ding.shichen
 */
export type SessionKind = z.infer<typeof SessionKindSchema>;

/**
 * 云端 Bot 预置形象标识集合。
 * @author ding.shichen
 */
export const BOT_AVATAR_PRESET_IDS = [
  "spark",
  "bot",
  "compass",
  "feather",
  "terminal",
  "planet"
] as const;

/**
 * 云端 Bot 预置形象标识 Schema。
 * @author ding.shichen
 */
export const BotAvatarPresetIdSchema = z.enum(BOT_AVATAR_PRESET_IDS);
/**
 * 云端 Bot 预置形象标识类型。
 * @author ding.shichen
 */
export type BotAvatarPresetId = z.infer<typeof BotAvatarPresetIdSchema>;

/**
 * 云端 Bot 预置头像色调集合。
 * @author ding.shichen
 */
export const BOT_AVATAR_COLORS = [
  "terracotta",
  "ocean",
  "sage",
  "amber",
  "plum",
  "slate"
] as const;

/**
 * 云端 Bot 预置头像色调 Schema。
 * @author ding.shichen
 */
export const BotAvatarColorSchema = z.enum(BOT_AVATAR_COLORS);
/**
 * 云端 Bot 预置头像色调类型。
 * @author ding.shichen
 */
export type BotAvatarColor = z.infer<typeof BotAvatarColorSchema>;

/**
 * 云端 Bot 默认预置头像配置。
 * @author ding.shichen
 */
export const DEFAULT_BOT_AVATAR = {
  kind: "preset",
  presetId: "spark",
  color: "terracotta"
} as const;

/**
 * 云端 Bot 轻量头像展示数据结构 Schema（预置形象标识或已持久化的资源路径，不含位图或运行状态）。
 * @author ding.shichen
 */
export const BotAvatarSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("preset"),
    presetId: BotAvatarPresetIdSchema,
    color: BotAvatarColorSchema
  }),
  z.object({
    kind: z.literal("upload"),
    avatarId: z.string().trim().min(1).max(120),
    url: z.string().trim().min(1).max(500)
  })
]);
/**
 * 云端 Bot 轻量头像展示类型。
 * @author ding.shichen
 */
export type BotAvatar = z.infer<typeof BotAvatarSchema>;

/**
 * 创建或更新云端 Bot 时传入的头像入参 Schema。
 * @author ding.shichen
 */
export const BotAvatarInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("preset"),
    presetId: BotAvatarPresetIdSchema,
    color: BotAvatarColorSchema
  }),
  z.object({
    kind: z.literal("upload"),
    avatarId: z.string().trim().min(1).max(120)
  })
]);
/**
 * 创建或更新云端 Bot 头像入参类型。
 * @author ding.shichen
 */
export type BotAvatarInput = z.infer<typeof BotAvatarInputSchema>;

/**
 * 上传云端 Bot 自定义头像图片后的响应数据结构 Schema。
 * @author ding.shichen
 */
export const BotAvatarUploadResponseSchema = z.object({
  avatarId: z.string().min(1),
  url: z.string().min(1),
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  byteSize: z.number().int().positive()
});
/**
 * 上传云端 Bot 自定义头像响应类型。
 * @author ding.shichen
 */
export type BotAvatarUploadResponse = z.infer<typeof BotAvatarUploadResponseSchema>;

/**
 * 群聊或 Bot 会话成员摘要数据结构 Schema（仅展示名字与头像所需标识，不暴露职责或运行状态）。
 * @author ding.shichen
 */
export const SessionParticipantSchema = z.object({
  type: z.enum(["user", "bot"]),
  id: z.string().min(1),
  name: z.string().min(1),
  avatar: BotAvatarSchema.optional(),
  canRemove: z.boolean().optional()
});
/**
 * 会话成员摘要类型。
 * @author ding.shichen
 */
export type SessionParticipant = z.infer<typeof SessionParticipantSchema>;

/**
 * 消息发言人身份标识 Schema（用于群聊与 Bot 私聊中区分说话人与名字/头像）。
 * @author ding.shichen
 */
export const MessageSenderSchema = z.object({
  kind: z.enum(["user", "bot"]),
  id: z.string().min(1),
  name: z.string().min(1),
  avatar: BotAvatarSchema.optional()
});
/**
 * 消息发言人身份标识类型。
 * @author ding.shichen
 */
export type MessageSender = z.infer<typeof MessageSenderSchema>;

/**
 * 云端 Bot 摘要信息数据结构 Schema。
 * @author ding.shichen
 */
export const BotSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  avatar: BotAvatarSchema.optional(),
  instructions: z.string().optional(),
  dmSessionId: z.string().min(1),
  isOwner: z.boolean().optional(),
  allowOwnerConnections: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
/**
 * 云端 Bot 摘要信息类型。
 * @author ding.shichen
 */
export type BotSummary = z.infer<typeof BotSummarySchema>;

/**
 * 会话详情内附带的 Bot 只读基础档案（仅含头像、名字与简短职责，绝不暴露长期记忆正文或运行状态）。
 * @author ding.shichen
 */
export const SessionBotProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  avatar: BotAvatarSchema.optional(),
  instructions: z.string().default("")
});
/**
 * 会话详情内附带的 Bot 只读基础档案类型。
 * @author ding.shichen
 */
export type SessionBotProfile = z.infer<typeof SessionBotProfileSchema>;

/**
 * 云端 Bot 完整详情（含职责说明与长期记忆）数据结构 Schema。
 * @author ding.shichen
 */
export const BotDetailSchema = BotSummarySchema.extend({
  instructions: z.string().default(""),
  memoryContent: z.string().default("")
});
/**
 * 云端 Bot 完整详情类型。
 * @author ding.shichen
 */
export type BotDetail = z.infer<typeof BotDetailSchema>;

/**
 * 当前运行环境元数据信息数据结构 Schema。
 * @author ding.shichen
 */
export const EnvironmentInfoSchema = z.object({
  hostLabel: z.string(),
  mode: z.enum(["local", "sandbox"]),
  platform: z.string(),
  workspaceRoots: z.array(z.string()),
  activeRoot: z.string(),
  isGitRepo: z.boolean().optional(),
  gitRepoRoot: z.string().optional(),
  gitBranch: z.string().optional(),
  gitDirtyCount: z.number().int().nonnegative().optional(),
  sandboxId: z.string().optional(),
  vncAvailable: z.boolean().default(false)
});
/**
 * 当前运行环境元数据信息类型。
 * @author ding.shichen
 */
export type EnvironmentInfo = z.infer<typeof EnvironmentInfoSchema>;

/**
 * Git 本地分支条目数据结构 Schema。
 * @author ding.shichen
 */
export const GitBranchInfoSchema = z.object({
  name: z.string().min(1),
  current: z.boolean().default(false)
});
/**
 * Git 本地分支条目类型。
 * @author ding.shichen
 */
export type GitBranchInfo = z.infer<typeof GitBranchInfoSchema>;

/**
 * 工作区 Git 分支列表响应数据结构 Schema。
 * @author ding.shichen
 */
export const GitBranchListSchema = z.object({
  isGitRepo: z.boolean(),
  currentBranch: z.string().optional(),
  branches: z.array(GitBranchInfoSchema).default([])
});
/**
 * 工作区 Git 分支列表响应类型。
 * @author ding.shichen
 */
export type GitBranchList = z.infer<typeof GitBranchListSchema>;

/**
 * Code 工作台独立 Git Worktree 默认分支前缀。
 * @author ding.shichen
 */
export const DEFAULT_WORKTREE_BRANCH_PREFIX = "th/";

/**
 * 新建会话是否默认允许从其他设备或窗口远程接管控制权。
 * @author ding.shichen
 */
export const DEFAULT_ALLOW_REMOTE_CONTROL = true;

const INVALID_BRANCH_PREFIX_CHARS_RE = /[\s~^:?*[\\@{}\u0000-\u001f\u007f]/;

/**
 * 规范化 Git Worktree 分支前缀：去除空白与非法字符，保证非空且以 `/` 结尾。
 * @author ding.shichen
 */
export function normalizeWorktreeBranchPrefix(raw?: string | null): string {
  const replaced = String(raw ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/[\s~^:?*[\\@{}\u0000-\u001f\u007f]+/g, "")
    .replace(/\.{2,}/g, ".")
    .replace(/\/+/g, "/")
    .replace(/^[/.\-]+/, "");

  const segments = replaced
    .split("/")
    .map((seg) => seg.replace(/^\.+/, "").replace(/\.lock$/i, "").replace(/\.+$/, ""))
    .filter(Boolean);

  if (segments.length === 0) {
    return DEFAULT_WORKTREE_BRANCH_PREFIX;
  }

  let candidate = `${segments.join("/")}/`;
  if (candidate.length > 48) {
    candidate = candidate.slice(0, 48).replace(/\/+$/, "");
    if (!candidate) {
      return DEFAULT_WORKTREE_BRANCH_PREFIX;
    }
    candidate = `${candidate}/`;
  }
  return candidate;
}

/**
 * 校验用户输入的 Git Worktree 默认分支前缀是否符合 Git ref 命名规范。
 * @author ding.shichen
 */
export function validateWorktreeBranchPrefix(raw: string): {
  valid: boolean;
  normalized: string;
  error?: string;
} {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed) {
    return { valid: true, normalized: DEFAULT_WORKTREE_BRANCH_PREFIX };
  }
  if (trimmed.length > 48) {
    return {
      valid: false,
      normalized: normalizeWorktreeBranchPrefix(trimmed),
      error: "分支前缀长度不能超过 48 个字符。"
    };
  }
  if (INVALID_BRANCH_PREFIX_CHARS_RE.test(trimmed)) {
    return {
      valid: false,
      normalized: normalizeWorktreeBranchPrefix(trimmed),
      error: "分支前缀不能包含空格或 ~ ^ : ? * [ @ { \\ 等特殊字符。"
    };
  }
  if (trimmed.includes("..") || trimmed.includes("//")) {
    return {
      valid: false,
      normalized: normalizeWorktreeBranchPrefix(trimmed),
      error: "分支前缀不能包含连续的 .. 或 //。"
    };
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("-")) {
    return {
      valid: false,
      normalized: normalizeWorktreeBranchPrefix(trimmed),
      error: "分支前缀不能以 / 或 - 开头。"
    };
  }
  const cleanSegments = trimmed.replace(/\/+$/, "").split("/");
  if (
    trimmed.endsWith(".") ||
    cleanSegments.some((seg) => !seg || seg.startsWith(".") || seg.endsWith(".") || seg.endsWith(".lock"))
  ) {
    return {
      valid: false,
      normalized: normalizeWorktreeBranchPrefix(trimmed),
      error: "分支前缀片段不能为空，且不能以 . 开头/结尾或以 .lock 结尾。"
    };
  }
  const normalized = trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
  return { valid: true, normalized };
}

/**
 * 会话绑定的独立 Git Worktree 元数据结构 Schema。
 * @author ding.shichen
 */
export const SessionWorktreeInfoSchema = z.object({
  path: z.string().min(1),
  branch: z.string().min(1),
  repoRoot: z.string().min(1),
  baseBranch: z.string().optional(),
  createdAt: z.string().optional()
});
/**
 * 会话绑定的独立 Git Worktree 元数据类型。
 * @author ding.shichen
 */
export type SessionWorktreeInfo = z.infer<typeof SessionWorktreeInfoSchema>;

/**
 * 会话绑定 Git Worktree 的实时状态检查结果 Schema（用于安全清理与合并引导）。
 * @author ding.shichen
 */
export const SessionWorktreeStatusSchema = z.object({
  hasWorktree: z.boolean(),
  existsOnDisk: z.boolean(),
  path: z.string().optional(),
  branch: z.string().optional(),
  repoRoot: z.string().optional(),
  baseBranch: z.string().optional(),
  dirty: z.boolean().default(false),
  dirtyCount: z.number().int().nonnegative().default(0),
  unmergedCommits: z.number().int().nonnegative().default(0),
  mergeCommand: z.string().optional()
});
/**
 * 会话绑定 Git Worktree 的实时状态检查结果类型。
 * @author ding.shichen
 */
export type SessionWorktreeStatus = z.infer<typeof SessionWorktreeStatusSchema>;

/**
 * Git Worktree 隔离偏好配置数据结构 Schema。
 * @author ding.shichen
 */
export const WorktreePreferencesSchema = z.object({
  worktreeBranchPrefix: z
    .string()
    .default(DEFAULT_WORKTREE_BRANCH_PREFIX)
    .transform((val) => normalizeWorktreeBranchPrefix(val)),
  defaultUseWorktree: z.boolean().default(false),
  defaultAllowRemoteControl: z.boolean().default(DEFAULT_ALLOW_REMOTE_CONTROL)
});
/**
 * Git Worktree 隔离偏好配置类型。
 * @author ding.shichen
 */
export type WorktreePreferences = z.infer<typeof WorktreePreferencesSchema>;

/**
 * Git Worktree 隔离偏好配置部分更新 Schema（不注入默认值，防止部分更新覆盖已保存项）。
 * @author ding.shichen
 */
export const WorktreePreferencesPatchSchema = z.object({
  worktreeBranchPrefix: z
    .string()
    .transform((val) => normalizeWorktreeBranchPrefix(val))
    .optional(),
  defaultUseWorktree: z.boolean().optional(),
  defaultAllowRemoteControl: z.boolean().optional()
});
/**
 * Git Worktree 隔离偏好配置部分更新类型。
 * @author ding.shichen
 */
export type WorktreePreferencesPatch = z.infer<typeof WorktreePreferencesPatchSchema>;

/**
 * 自动归档策略默认参数与边界常量。
 * @author ding.shichen
 */
export const DEFAULT_AUTO_ARCHIVE_DAYS = 30;
export const MIN_AUTO_ARCHIVE_DAYS = 1;
export const MAX_AUTO_ARCHIVE_DAYS = 365;

/**
 * 规范化自动归档无活动天数阈值至合法整数区间 [1, 365]。
 * @author ding.shichen
 */
export function normalizeAutoArchiveDays(raw?: number | null): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_AUTO_ARCHIVE_DAYS;
  }
  const rounded = Math.round(raw);
  if (rounded < MIN_AUTO_ARCHIVE_DAYS) return MIN_AUTO_ARCHIVE_DAYS;
  if (rounded > MAX_AUTO_ARCHIVE_DAYS) return MAX_AUTO_ARCHIVE_DAYS;
  return rounded;
}

/**
 * 历史会话自动归档策略配置数据结构 Schema。
 * @author ding.shichen
 */
export const AutoArchivePolicySchema = z.object({
  enabled: z.boolean().default(false),
  inactiveDays: z
    .number()
    .int()
    .min(MIN_AUTO_ARCHIVE_DAYS)
    .max(MAX_AUTO_ARCHIVE_DAYS)
    .default(DEFAULT_AUTO_ARCHIVE_DAYS),
  skipPinned: z.boolean().default(true)
});
/**
 * 历史会话自动归档策略配置类型。
 * @author ding.shichen
 */
export type AutoArchivePolicy = z.infer<typeof AutoArchivePolicySchema>;

/**
 * 自动归档策略部分更新 Schema（不注入默认值，防止部分更新覆盖已有字段）。
 * @author ding.shichen
 */
export const AutoArchivePolicyPatchSchema = z.object({
  enabled: z.boolean().optional(),
  inactiveDays: z
    .number()
    .int()
    .min(MIN_AUTO_ARCHIVE_DAYS)
    .max(MAX_AUTO_ARCHIVE_DAYS)
    .optional(),
  skipPinned: z.boolean().optional()
});
/**
 * 自动归档策略部分更新类型。
 * @author ding.shichen
 */
export type AutoArchivePolicyPatch = z.infer<typeof AutoArchivePolicyPatchSchema>;

/**
 * 判断指定会话在当前自动归档策略与时间戳下是否应自动归档。
 * 默认跳过已归档、临时会话、运行中/中断态及已置顶（当 skipPinned 为 true 时）会话。
 * @author ding.shichen
 */
export function shouldAutoArchiveSession(
  session: {
    status: string;
    isArchived?: boolean;
    isPinned?: boolean;
    isEphemeral?: boolean;
    updatedAt?: string;
    createdAt?: string;
  },
  policy?: Partial<AutoArchivePolicy> | null,
  nowMs: number = Date.now()
): boolean {
  if (!policy?.enabled) return false;
  if (session.isArchived || session.isEphemeral) return false;
  if (policy.skipPinned !== false && session.isPinned) return false;
  if (
    session.status === "running" ||
    session.status === "awaiting_approval" ||
    session.status === "awaiting_clarification" ||
    session.status === "awaiting_takeover"
  ) {
    return false;
  }
  const activityRaw = session.updatedAt || session.createdAt;
  if (!activityRaw) return false;
  const lastActivityMs = Date.parse(activityRaw);
  if (!Number.isFinite(lastActivityMs)) return false;
  const inactiveDays = normalizeAutoArchiveDays(policy.inactiveDays);
  const thresholdMs = inactiveDays * 86_400_000;
  return nowMs - lastActivityMs >= thresholdMs;
}

/**
 * 工作区环境预设模板数据结构 Schema。
 * @author ding.shichen
 */
export const EnvironmentPresetSchema = z.object({
  id: z.string(),
  name: z.string(),
  workspaceRoots: z.array(z.string()),
  connectorIds: z.array(z.string()),
  permissionMode: PermissionModeSchema.default("auto"),
  createdAt: z.string()
});
/**
 * 工作区环境预设模板类型。
 * @author ding.shichen
 */
export type EnvironmentPreset = z.infer<typeof EnvironmentPresetSchema>;

/**
 * 网关接入端点配置数据结构 Schema。
 * @author ding.shichen
 */
export const GatewayEndpointSchema = z.object({
  id: z.string(),
  label: z.string(),
  type: z.enum(["local-inprocess", "local-daemon", "cloud-control-plane"]),
  url: z.string().optional(),
  accountName: z.string().default("forev"),
  managedByOrg: z.boolean().optional(),
  controlCenterUrl: z.string().optional()
});
/**
 * 网关接入端点配置类型。
 * @author ding.shichen
 */
export type GatewayEndpoint = z.infer<typeof GatewayEndpointSchema>;

/**
 * Harness 全局配置数据结构 Schema。
 * @author ding.shichen
 */
export const HarnessSettingsSchema = z.object({
  activeModelId: z.string().default(""),
  providers: z.array(ProviderConfigSchema).default([]),
  models: z.array(ModelConfigSchema).default([]),
  systemInstructions: z.string().default(""),
  permissionMode: PermissionModeSchema.default("auto"),
  toolPermissionRules: ToolPermissionRulesSchema.optional(),
  autocompactThresholdRatio: z.number().min(0.4).max(0.95).default(0.82),
  autocompactBufferRatio: z.number().min(0.05).max(0.3).default(0.15),
  mcpServers: z.array(McpServerConfigSchema).default([]),
  workspaceMcpIssues: z.array(WorkspaceMcpIssueSchema).optional(),
  plugins: z.array(PluginConfigSchema).default([]),
  disabledSkillIds: z.array(z.string()).default([]),
  disabledMemoryPaths: z.array(z.string()).default([]),
  activeGatewayId: z.string().default("local-daemon"),
  gateways: z.array(GatewayEndpointSchema).default([]),
  worktreePreferences: WorktreePreferencesSchema.optional(),
  autoArchivePolicy: AutoArchivePolicySchema.optional(),
  tracePolicy: TracePolicySchema.optional()
});
/**
 * Harness 全局配置类型。
 * @author ding.shichen
 */
export type HarnessSettings = z.infer<typeof HarnessSettingsSchema>;

/**
 * settings.update 的部分更新 schema，不注入默认值，
 * 确保省略的字段保持 undefined，而不是覆盖已持久化的配置。
 * @author ding.shichen
 */
export const HarnessSettingsPatchSchema = z.object({
  activeModelId: z.string().optional(),
  providers: z.array(ProviderConfigSchema).optional(),
  models: z.array(ModelConfigSchema).optional(),
  systemInstructions: z.string().optional(),
  permissionMode: PermissionModeSchema.optional(),
  toolPermissionRules: ToolPermissionRulesSchema.optional(),
  autocompactThresholdRatio: z.number().min(0.4).max(0.95).optional(),
  autocompactBufferRatio: z.number().min(0.05).max(0.3).optional(),
  mcpServers: z.array(McpServerConfigSchema).optional(),
  plugins: z.array(PluginConfigSchema).optional(),
  disabledSkillIds: z.array(z.string()).optional(),
  disabledMemoryPaths: z.array(z.string()).optional(),
  activeGatewayId: z.string().optional(),
  gateways: z.array(GatewayEndpointSchema).optional(),
  worktreePreferences: WorktreePreferencesPatchSchema.optional(),
  autoArchivePolicy: AutoArchivePolicyPatchSchema.optional(),
  tracePolicy: TracePolicyPatchSchema.optional()
});
/**
 * Harness 全局配置部分更新类型。
 * @author ding.shichen
 */
export type HarnessSettingsPatch = z.infer<typeof HarnessSettingsPatchSchema>;

/**
 * 仅返回显式启用且其所属 provider（若有）也已启用的模型。
 * @author ding.shichen
 */
export function getEnabledModels(settings?: HarnessSettings | null): ModelConfig[] {
  if (!settings) return [];
  const providers = settings.providers ?? [];
  return (settings.models ?? []).filter((m) => {
    if (m.enabled === false) return false;
    if (m.providerId) {
      const prov = providers.find((p) => p.id === m.providerId);
      return prov ? prov.enabled !== false : false;
    }
    return true;
  });
}

/**
 * 解析已启用的模型配置，并合并其所属 provider 的凭据和 baseUrl。
 * @author ding.shichen
 */
export function resolveEffectiveModelConfig(
  settings: HarnessSettings,
  overrideId?: string
): ModelConfig | null {
  const enabledModels = getEnabledModels(settings);
  if (enabledModels.length === 0) return null;

  const selected =
    (overrideId ? enabledModels.find((m) => m.id === overrideId) : undefined) ??
    (settings.activeModelId
      ? enabledModels.find((m) => m.id === settings.activeModelId)
      : undefined) ??
    enabledModels[0]!;

  const provider = selected.providerId
    ? (settings.providers ?? []).find((p) => p.id === selected.providerId)
    : undefined;

  return {
    ...selected,
    provider: provider?.type ?? selected.provider,
    baseUrl: selected.baseUrl || provider?.baseUrl || undefined,
    apiKey: selected.apiKey || provider?.apiKey || undefined,
    apiKeyEnv: selected.apiKeyEnv || provider?.apiKeyEnv || undefined,
    maxTokensField: selected.maxTokensField ?? provider?.maxTokensField
  };
}

/**
 * 规范化工具权限规则列表（去除空白与重复项并保持原顺序）。
 * @author ding.shichen
 */
export function normalizeToolRulePatternList(raw?: readonly string[] | null): string[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * 规范化工具级权限规则配置，填充空列表并去重。
 * @author ding.shichen
 */
export function normalizeToolPermissionRules(
  raw?: Partial<ToolPermissionRules> | null
): ToolPermissionRules {
  return {
    allow: normalizeToolRulePatternList(raw?.allow),
    ask: normalizeToolRulePatternList(raw?.ask),
    deny: normalizeToolRulePatternList(raw?.deny)
  };
}

/**
 * 判断工具名称是否匹配单条规则模式（支持精确名称与 `*` 通配符，如 `browser_*`、`context7__*`）。
 * @author ding.shichen
 */
export function matchToolPermissionPattern(toolName: string, pattern: string): boolean {
  const cleanName = toolName.trim();
  const cleanPattern = pattern.trim();
  if (!cleanName || !cleanPattern) return false;
  if (cleanPattern === "*") return true;
  if (!cleanPattern.includes("*")) {
    return cleanName === cleanPattern;
  }
  const escaped = cleanPattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(cleanName);
}

/**
 * 工作区文件编辑工具集合（在 `accept_edits` 模式下默认自动放行）。
 * @author ding.shichen
 */
export const FILE_EDIT_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file"
]);

/**
 * 默认在 `manual` 模式下需要人工审批的内置交互/写/删/执行工具列表。
 * @author ding.shichen
 */
export const MANUAL_DEFAULT_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "delete",
  "execute",
  "run_skill_script",
  "bg_subagent",
  "browser_navigate",
  "browser_click",
  "browser_type"
]);

/**
 * 兼容旧引用别名：指向 `MANUAL_DEFAULT_APPROVAL_TOOLS`。
 * @author ding.shichen
 */
export const ASK_DEFAULT_INTERACTIVE_TOOLS: ReadonlySet<string> = MANUAL_DEFAULT_APPROVAL_TOOLS;

/**
 * 在 `accept_edits` 模式下仍需人工审批的破坏性/命令/浏览器交互工具列表。
 * @author ding.shichen
 */
export const ACCEPT_EDITS_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  "delete",
  "execute",
  "run_skill_script",
  "bg_subagent",
  "browser_navigate",
  "browser_click",
  "browser_type"
]);

/**
 * 在 `plan` 模式下禁止调用的外部副作用交互工具列表。
 * @author ding.shichen
 */
export const PLAN_DENIED_EXTERNAL_TOOLS: ReadonlySet<string> = new Set([
  "browser_navigate",
  "browser_click",
  "browser_type"
]);

/**
 * 判断 MCP 工具名是否为纯只读资源读取工具（允许在 `plan` 模式下用于调研）。
 * @author ding.shichen
 */
export function isReadOnlyMcpResourceTool(toolName: string): boolean {
  return (
    toolName.endsWith("__read_mcp_resource") ||
    toolName.endsWith("__harness_read_mcp_resource")
  );
}

/**
 * 判定单个工具在当前权限模式、用户规则、会话级临时授权、组织强制黑名单与显式选中技能白名单下的执行决策。
 * 优先级：组织强制黑名单 > 用户拒绝黑名单 > 显式选中技能 `allowed-tools` 白名单 >
 * `bypass_permissions` 跳过审批 > `plan` 外部副作用阻断 > 会话级临时允许 > 用户审批列表 > 用户允许白名单 > 权限模式默认策略。
 * @author ding.shichen
 */
export function resolveToolPermissionDecision(
  toolName: string,
  permissionMode: PermissionMode | string,
  rules?: Partial<ToolPermissionRules> | null,
  orgDeniedTools?: readonly string[] | null,
  skillAllowedTools?: readonly string[] | null,
  sessionAllowedTools?: ReadonlySet<string> | readonly string[] | null
): {
  decision: ToolPermissionDecision;
  source:
    | "organization"
    | "user-deny"
    | "skill-allowed-tools"
    | "bypass-permissions"
    | "plan-readonly"
    | "session-allow"
    | "user-ask"
    | "user-allow"
    | "mode-default";
} {
  const isSkillScriptTool = toolName === "run_skill_script";
  const cleanOrgDenied = normalizeToolRulePatternList(orgDeniedTools);
  if (
    cleanOrgDenied.some(
      (p) =>
        matchToolPermissionPattern(toolName, p) ||
        (isSkillScriptTool && matchToolPermissionPattern("execute", p))
    )
  ) {
    return { decision: "deny", source: "organization" };
  }

  const normalizedRules = normalizeToolPermissionRules(rules);
  if (
    normalizedRules.deny.some(
      (p) =>
        matchToolPermissionPattern(toolName, p) ||
        (isSkillScriptTool && matchToolPermissionPattern("execute", p))
    )
  ) {
    return { decision: "deny", source: "user-deny" };
  }

  const cleanSkillAllowed = normalizeToolRulePatternList(skillAllowedTools);
  if (
    cleanSkillAllowed.length > 0 &&
    !cleanSkillAllowed.some(
      (p) =>
        matchToolPermissionPattern(toolName, p) ||
        (isSkillScriptTool && matchToolPermissionPattern("execute", p))
    )
  ) {
    return { decision: "deny", source: "skill-allowed-tools" };
  }

  const mode = normalizePermissionMode(permissionMode);

  if (mode === "bypass_permissions") {
    return { decision: "allow", source: "bypass-permissions" };
  }

  if (mode === "plan") {
    if (
      PLAN_DENIED_EXTERNAL_TOOLS.has(toolName) ||
      (toolName.includes("__") && !isReadOnlyMcpResourceTool(toolName))
    ) {
      return { decision: "deny", source: "plan-readonly" };
    }
  }

  const hasSessionAllow =
    sessionAllowedTools instanceof Set
      ? sessionAllowedTools.has(toolName)
      : Array.isArray(sessionAllowedTools) && sessionAllowedTools.includes(toolName);
  if (hasSessionAllow) {
    return { decision: "allow", source: "session-allow" };
  }

  if (
    normalizedRules.ask.some(
      (p) =>
        matchToolPermissionPattern(toolName, p) ||
        (isSkillScriptTool && matchToolPermissionPattern("execute", p))
    )
  ) {
    return { decision: "ask", source: "user-ask" };
  }
  if (normalizedRules.allow.some((p) => matchToolPermissionPattern(toolName, p))) {
    return { decision: "allow", source: "user-allow" };
  }

  if (mode === "manual") {
    if (MANUAL_DEFAULT_APPROVAL_TOOLS.has(toolName) || toolName.includes("__")) {
      return { decision: "ask", source: "mode-default" };
    }
    return { decision: "allow", source: "mode-default" };
  }

  if (mode === "accept_edits") {
    if (ACCEPT_EDITS_APPROVAL_TOOLS.has(toolName) || toolName.includes("__")) {
      return { decision: "ask", source: "mode-default" };
    }
    return { decision: "allow", source: "mode-default" };
  }

  if (mode === "plan") {
    if (toolName === "execute" || isSkillScriptTool) {
      return { decision: "ask", source: "mode-default" };
    }
    return { decision: "allow", source: "mode-default" };
  }

  return { decision: "allow", source: "mode-default" };
}

/**
 * 根据当前默认值规范化旧版或部分 settings 数据（兼容迁移历史 `codePreferences` 字段至 `worktreePreferences`）。
 * @author ding.shichen
 */
export function normalizeHarnessSettings(
  raw?: (Omit<Partial<HarnessSettings>, "worktreePreferences" | "tracePolicy"> & {
    worktreePreferences?: Partial<WorktreePreferences> | null;
    codePreferences?: Partial<WorktreePreferences> | null;
    tracePolicy?: (Partial<Omit<TracePolicy, "enabledAt">> & { enabledAt?: string | null }) | null;
  }) | null,
  defaults?: Partial<HarnessSettings>
): HarnessSettings {
  const legacyOrCurrentPrefs = raw?.worktreePreferences ?? raw?.codePreferences;
  const mergedWorktreePreferences = {
    worktreeBranchPrefix: normalizeWorktreeBranchPrefix(
      legacyOrCurrentPrefs?.worktreeBranchPrefix ??
        defaults?.worktreePreferences?.worktreeBranchPrefix
    ),
    defaultUseWorktree:
      legacyOrCurrentPrefs?.defaultUseWorktree ??
      defaults?.worktreePreferences?.defaultUseWorktree ??
      false,
    defaultAllowRemoteControl:
      legacyOrCurrentPrefs?.defaultAllowRemoteControl ??
      defaults?.worktreePreferences?.defaultAllowRemoteControl ??
      DEFAULT_ALLOW_REMOTE_CONTROL
  };
  const rawAutoArchive = raw?.autoArchivePolicy;
  const defaultAutoArchive = defaults?.autoArchivePolicy;
  const mergedAutoArchivePolicy =
    rawAutoArchive || defaultAutoArchive
      ? {
          enabled: rawAutoArchive?.enabled ?? defaultAutoArchive?.enabled ?? false,
          inactiveDays: normalizeAutoArchiveDays(
            rawAutoArchive?.inactiveDays ?? defaultAutoArchive?.inactiveDays
          ),
          skipPinned: rawAutoArchive?.skipPinned ?? defaultAutoArchive?.skipPinned ?? true
        }
      : undefined;
  const rawTracePolicy = raw?.tracePolicy;
  const defaultTracePolicy = defaults?.tracePolicy;
  const mergedTracePolicy: TracePolicy | undefined =
    rawTracePolicy || defaultTracePolicy
      ? normalizeTracePolicy(rawTracePolicy, defaultTracePolicy)
      : undefined;
  return HarnessSettingsSchema.parse({
    ...defaults,
    ...raw,
    toolPermissionRules: normalizeToolPermissionRules(
      raw?.toolPermissionRules ?? defaults?.toolPermissionRules
    ),
    providers: raw?.providers ?? defaults?.providers ?? [],
    models: raw?.models ?? defaults?.models ?? [],
    mcpServers: raw?.mcpServers ?? defaults?.mcpServers ?? [],
    plugins: raw?.plugins ?? defaults?.plugins ?? [],
    disabledSkillIds: Array.from(new Set(raw?.disabledSkillIds ?? defaults?.disabledSkillIds ?? [])),
    disabledMemoryPaths: Array.from(
      new Set(raw?.disabledMemoryPaths ?? defaults?.disabledMemoryPaths ?? [])
    ),
    gateways: raw?.gateways ?? defaults?.gateways ?? [],
    worktreePreferences: mergedWorktreePreferences,
    ...(mergedAutoArchivePolicy ? { autoArchivePolicy: mergedAutoArchivePolicy } : {}),
    ...(mergedTracePolicy ? { tracePolicy: mergedTracePolicy } : {}),
    ...(raw?.workspaceMcpIssues && raw.workspaceMcpIssues.length > 0
      ? { workspaceMcpIssues: raw.workspaceMcpIssues }
      : { workspaceMcpIssues: undefined })
  });
}

/**
 * 会话消息附件引用数据结构 Schema。
 * @author ding.shichen
 */
export const AttachmentRefSchema = z.object({
  id: z.string(),
  kind: z.enum(["file", "folder", "image", "connector"]),
  name: z.string(),
  path: z.string(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional()
});
/**
 * 会话消息附件引用类型。
 * @author ding.shichen
 */
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

/**
 * 工作区磁盘存储空间占用统计数据结构 Schema。
 * @author ding.shichen
 */
export const WorkspaceStorageStatsSchema = z.object({
  workspaceBytes: z.number().int().nonnegative(),
  dataBytes: z.number().int().nonnegative(),
  dbBytes: z.number().int().nonnegative(),
  browserProfileBytes: z.number().int().nonnegative(),
  memoriesBytes: z.number().int().nonnegative(),
  skillsBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  dbPath: z.string().optional(),
  collectedAt: z.string()
});
/**
 * 工作区磁盘存储空间占用统计类型。
 * @author ding.shichen
 */
export type WorkspaceStorageStats = z.infer<typeof WorkspaceStorageStatsSchema>;

/**
 * 终端标签 ID 校验规则，仅允许安全路径片段字符，防止目录穿越或路由注入。
 * @author ding.shichen
 */
export const TerminalIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._-]+$/, "Invalid terminalId format")
  .refine((v) => v !== "." && v !== "..", "Invalid terminalId");

/**
 * 交互式终端会话实例摘要数据结构 Schema。
 * @author ding.shichen
 */
export const TerminalSessionSummarySchema = z.object({
  terminalId: TerminalIdSchema,
  sessionId: z.string().min(1),
  title: z.string().min(1),
  cwd: z.string(),
  cols: z.number().int().positive().optional(),
  rows: z.number().int().positive().optional(),
  alive: z.boolean(),
  createdAt: z.string()
});
/**
 * 交互式终端会话实例摘要类型。
 * @author ding.shichen
 */
export type TerminalSessionSummary = z.infer<typeof TerminalSessionSummarySchema>;

/**
 * 工具所属类别枚举 Schema。
 * @author ding.shichen
 */
export const ToolCategorySchema = z.enum([
  "filesystem",
  "shell",
  "browser",
  "web",
  "mcp",
  "planning",
  "subagent",
  "system"
]);
/**
 * 工具所属类别类型。
 * @author ding.shichen
 */
export type ToolCategory = z.infer<typeof ToolCategorySchema>;

/**
 * 会话或消息 Token 统计来源口径枚举 Schema（组织中控网关 / Desktop 本地直连 / 离线 Mock / 未知）。
 * @author ding.shichen
 */
export const TokenUsageSourceSchema = z.enum(["org_gateway", "local_direct", "mock", "unknown"]);
/**
 * 会话或消息 Token 统计来源口径类型。
 * @author ding.shichen
 */
export type TokenUsageSource = z.infer<typeof TokenUsageSourceSchema>;

/**
 * 单次助手消息或单轮调用的 Token 消耗摘要数据结构 Schema（不含商业定价，仅记录响应 metadata token）。
 * @author ding.shichen
 */
export const TokenUsageSummarySchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cachedInputTokens: z.number().int().nonnegative().default(0),
  reasoningTokens: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().default(0),
  source: TokenUsageSourceSchema.default("unknown"),
  providerType: LlmProviderIdSchema.optional(),
  modelId: z.string().optional(),
  modelKey: z.string().optional(),
  modelLabel: z.string().optional()
});
/**
 * 单次助手消息或单轮调用的 Token 消耗摘要类型。
 * @author ding.shichen
 */
export type TokenUsageSummary = z.infer<typeof TokenUsageSummarySchema>;

/**
 * 只读 Explore 子代理唯一允许的工具白名单常量。
 * @author ding.shichen
 */
export const EXPLORE_READ_ONLY_TOOL_NAMES = ["ls", "read_file", "glob", "grep"] as const;
/**
 * 只读 Explore 子代理允许的工具名称类型。
 * @author ding.shichen
 */
export type ExploreReadOnlyToolName = (typeof EXPLORE_READ_ONLY_TOOL_NAMES)[number];

/**
 * Explore 子代理探索深度档位枚举 Schema。
 * @author ding.shichen
 */
export const ExploreThoroughnessSchema = z.enum(["quick", "medium", "very thorough"]);
/**
 * Explore 子代理探索深度档位类型。
 * @author ding.shichen
 */
export type ExploreThoroughness = z.infer<typeof ExploreThoroughnessSchema>;

/**
 * 规划模式只读 Plan 子代理唯一允许的工具白名单常量。
 * @author ding.shichen
 */
export const PLAN_READ_ONLY_TOOL_NAMES = ["ls", "read_file", "glob", "grep"] as const;
/**
 * 规划模式只读 Plan 子代理允许的工具名称类型。
 * @author ding.shichen
 */
export type PlanReadOnlyToolName = (typeof PLAN_READ_ONLY_TOOL_NAMES)[number];

/**
 * 内置子代理类型枚举 Schema。
 * @author ding.shichen
 */
export const BuiltinSubagentTypeSchema = z.enum([
  "general-purpose",
  "explore",
  "plan",
  "code-reviewer"
]);
/**
 * 内置子代理类型。
 * @author ding.shichen
 */
export type BuiltinSubagentType = z.infer<typeof BuiltinSubagentTypeSchema>;
