import type { LlmProviderId } from "@tracking-harness/protocol";

export interface LlmRequestBudgetEstimate {
  /** 估算的输入 Token 下限（至少 1） */
  estimatedInputTokens: number;
  /** 请求显式声明的最大输出 Token（未声明时为 null） */
  requestedMaxOutputTokens: number | null;
  /** 期望预留的输出 Token 上限（优先取请求声明，否则取模型 maxOutputTokens） */
  desiredOutputTokens: number;
}

const DEFAULT_FALLBACK_OUTPUT_TOKENS = 4096;
const MEDIA_ATTACHMENT_ESTIMATED_TOKENS = 256;
const MAX_ESTIMATE_DEPTH = 12;
/** OpenAI Responses API 协议要求的 `max_output_tokens` 最小值。 */
export const OPENAI_RESPONSES_MIN_MAX_OUTPUT_TOKENS = 16;

/**
 * 返回各模型协议出站最大输出 Token 的最小合法值：
 * - OpenAI Responses 非媒体接口（`/responses`）要求 `max_output_tokens >= 16`；
 * - 其他协议保持最低 1 Token。
 *
 * @author ding.shichen
 */
export function getProtocolMinOutputTokens(
  protocol: Exclude<LlmProviderId, "mock">,
  wildcardPath?: string
): number {
  if (protocol === "openai-responses") {
    const cleanPath = (wildcardPath ?? "").replace(/^\/+/, "");
    const isMediaPath =
      /(^|\/)images\//i.test(cleanPath) || /(^|\/)videos(\/|$)/i.test(cleanPath);
    if (!isMediaPath) {
      return OPENAI_RESPONSES_MIN_MAX_OUTPUT_TOKENS;
    }
  }
  return 1;
}

function toPositiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.floor(value);
  return n > 0 ? n : null;
}

/**
 * 估算单段文本的大致 Token 数：
 * ASCII 字符按约 4 字符 1 Token，非 ASCII（含中日韩字符）按约 1 字符 1 Token；
 * 对 data: URL 等 base64 媒体负载按固定估算值折算，避免误将整段编码按纯文本计入。
 * @author ding.shichen
 */
function estimateTextTokens(text: string): number {
  if (!text) return 0;
  if (text.startsWith("data:") && text.includes(";base64,")) {
    return MEDIA_ATTACHMENT_ESTIMATED_TOKENS;
  }
  let asciiCount = 0;
  let nonAsciiCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) <= 0x7f) {
      asciiCount += 1;
    } else {
      nonAsciiCount += 1;
    }
  }
  return Math.ceil(asciiCount / 4) + nonAsciiCount;
}

function estimatePayloadValueTokens(value: unknown, depth = 0): number {
  if (value === null || value === undefined || depth > MAX_ESTIMATE_DEPTH) {
    return 0;
  }
  if (typeof value === "string") {
    return estimateTextTokens(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return 1;
  }
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) {
      sum += estimatePayloadValueTokens(item, depth + 1);
    }
    return sum;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    // 媒体二进制/base64 块统一按固定估算值计入
    if (
      typeof obj.data === "string" &&
      (typeof obj.mimeType === "string" || typeof obj.mime_type === "string" || typeof obj.media_type === "string")
    ) {
      return MEDIA_ATTACHMENT_ESTIMATED_TOKENS;
    }
    if (typeof obj.file_data === "string" && obj.file_data.startsWith("data:")) {
      return MEDIA_ATTACHMENT_ESTIMATED_TOKENS;
    }
    let sum = 0;
    for (const [k, v] of Object.entries(obj)) {
      if (k === "role" || k === "type") continue;
      sum += estimatePayloadValueTokens(v, depth + 1);
    }
    return sum;
  }
  return 0;
}

function parseBodyObject(rawBody: unknown): Record<string, unknown> | null {
  if (!rawBody) return null;
  if (typeof rawBody === "string") {
    try {
      const parsed = JSON.parse(rawBody);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (Buffer.isBuffer(rawBody)) {
    try {
      const parsed = JSON.parse(rawBody.toString("utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof rawBody === "object" && !Array.isArray(rawBody)) {
    return rawBody as Record<string, unknown>;
  }
  return null;
}

function extractRequestedMaxOutputTokens(
  protocol: Exclude<LlmProviderId, "mock">,
  obj: Record<string, unknown>
): number | null {
  if (protocol === "openai" || protocol === "deepseek") {
    return toPositiveInt(obj.max_completion_tokens) ?? toPositiveInt(obj.max_tokens);
  }
  if (protocol === "openai-responses") {
    return toPositiveInt(obj.max_output_tokens) ?? toPositiveInt(obj.max_tokens);
  }
  if (protocol === "anthropic") {
    return toPositiveInt(obj.max_tokens);
  }
  if (protocol === "google-genai") {
    const genCfg = (obj.generationConfig ?? obj.generation_config) as Record<string, unknown> | undefined;
    return (
      toPositiveInt(genCfg?.maxOutputTokens) ??
      toPositiveInt(genCfg?.max_output_tokens) ??
      toPositiveInt(obj.max_output_tokens)
    );
  }
  return null;
}

/**
 * 在发往上游前估算请求的输入 Token 与期望最大输出 Token，用于硬配额原子预留。
 * @author ding.shichen
 */
export function estimateLlmRequestBudget(
  protocol: Exclude<LlmProviderId, "mock">,
  rawBody: unknown,
  modelMaxOutputTokens?: number | null,
  wildcardPath?: string
): LlmRequestBudgetEstimate {
  const fallbackMaxOutput =
    toPositiveInt(modelMaxOutputTokens) ?? DEFAULT_FALLBACK_OUTPUT_TOKENS;
  const cleanPath = (wildcardPath ?? "").replace(/^\/+/, "");
  const isOpenAIMediaPath =
    (protocol === "openai" || protocol === "openai-responses") &&
    (/(^|\/)images\//i.test(cleanPath) || /(^|\/)videos(\/|$)/i.test(cleanPath));
  const isGeminiVideoPath =
    protocol === "google-genai" && /:predictLongRunning\b/i.test(cleanPath);
  const obj = parseBodyObject(rawBody);
  if (!obj) {
    if (isOpenAIMediaPath || isGeminiVideoPath) {
      return {
        estimatedInputTokens: MEDIA_ATTACHMENT_ESTIMATED_TOKENS,
        requestedMaxOutputTokens: null,
        desiredOutputTokens: /(^|\/)videos(\/|$)/i.test(cleanPath) || isGeminiVideoPath ? 2048 : 1024
      };
    }
    if (typeof rawBody === "string" && rawBody.length > 0) {
      return {
        estimatedInputTokens: Math.max(1, estimateTextTokens(rawBody)),
        requestedMaxOutputTokens: null,
        desiredOutputTokens: fallbackMaxOutput
      };
    }
    return {
      estimatedInputTokens: 1,
      requestedMaxOutputTokens: null,
      desiredOutputTokens: 1
    };
  }

  let inputTokens = 0;
  let itemOverhead = 0;
  const promptFields = [
    "system",
    "instructions",
    "systemInstruction",
    "system_instruction",
    "prompt",
    "messages",
    "input",
    "contents",
    "instances",
    "tools"
  ];
  for (const field of promptFields) {
    const val = obj[field];
    if (val === undefined || val === null) continue;
    inputTokens += estimatePayloadValueTokens(val);
    if (
      Array.isArray(val) &&
      (field === "messages" || field === "input" || field === "contents" || field === "instances")
    ) {
      itemOverhead += val.length * 3;
    }
  }

  const estimatedInputTokens = Math.max(1, inputTokens + itemOverhead);
  const requestedMaxOutputTokens = extractRequestedMaxOutputTokens(protocol, obj);
  const isImagenPredict =
    protocol === "google-genai" && Array.isArray(obj.instances) && !Array.isArray(obj.contents);
  const imagenDesiredOutput = isImagenPredict
    ? Math.min(
        16,
        toPositiveInt((obj.parameters as Record<string, unknown> | undefined)?.sampleCount) ?? 1
      ) * (isGeminiVideoPath ? 2048 : 1024)
    : null;
  const openAIMediaDesiredOutput = isOpenAIMediaPath
    ? /(^|\/)videos(\/|$)/i.test(cleanPath)
      ? 2048
      : Math.min(16, toPositiveInt(obj.n) ?? 1) * 1024
    : null;
  const desiredOutputTokens =
    requestedMaxOutputTokens ??
    imagenDesiredOutput ??
    openAIMediaDesiredOutput ??
    fallbackMaxOutput;

  return {
    estimatedInputTokens,
    requestedMaxOutputTokens,
    desiredOutputTokens
  };
}

/**
 * 当配额剩余额度低于请求期望输出上限时，按协议收敛出站请求体的最大输出 Token 字段，
 * 防止单次上游生成突破硬配额上限。
 * @author ding.shichen
 */
export function applyOutputTokenCap(
  protocol: Exclude<LlmProviderId, "mock">,
  obj: Record<string, unknown>,
  cap: number
): void {
  const safeCap = Math.max(1, Math.floor(cap));
  if (protocol === "openai" || protocol === "deepseek") {
    if (toPositiveInt(obj.max_completion_tokens) !== null) {
      obj.max_completion_tokens = Math.min(toPositiveInt(obj.max_completion_tokens)!, safeCap);
    } else if (toPositiveInt(obj.max_tokens) !== null) {
      obj.max_tokens = Math.min(toPositiveInt(obj.max_tokens)!, safeCap);
    } else {
      obj.max_tokens = safeCap;
    }
    return;
  }
  if (protocol === "openai-responses") {
    const responsesSafeCap = Math.max(OPENAI_RESPONSES_MIN_MAX_OUTPUT_TOKENS, safeCap);
    const existing = toPositiveInt(obj.max_output_tokens);
    obj.max_output_tokens =
      existing !== null ? Math.min(existing, responsesSafeCap) : responsesSafeCap;
    return;
  }
  if (protocol === "anthropic") {
    const existing = toPositiveInt(obj.max_tokens);
    const nextMax = existing !== null ? Math.min(existing, safeCap) : safeCap;
    obj.max_tokens = nextMax;
    // Anthropic 要求 max_tokens > thinking.budget_tokens（且 budget_tokens >= 1024）
    if (obj.thinking && typeof obj.thinking === "object" && !Array.isArray(obj.thinking)) {
      const thinking = { ...(obj.thinking as Record<string, unknown>) };
      const budget = toPositiveInt(thinking.budget_tokens);
      if (budget !== null && budget >= nextMax) {
        if (nextMax > 1024) {
          thinking.budget_tokens = nextMax - 1;
          obj.thinking = thinking;
        } else {
          delete obj.thinking;
        }
      }
    }
    return;
  }
  if (protocol === "google-genai") {
    // Imagen :predict 请求体使用 instances/parameters，不可注入 generationConfig
    if (Array.isArray(obj.instances) && !Array.isArray(obj.contents)) {
      return;
    }
    const key = obj.generation_config && !obj.generationConfig ? "generation_config" : "generationConfig";
    const field = key === "generation_config" ? "max_output_tokens" : "maxOutputTokens";
    const existingCfg =
      obj[key] && typeof obj[key] === "object" && !Array.isArray(obj[key])
        ? { ...(obj[key] as Record<string, unknown>) }
        : {};
    const existing = toPositiveInt(existingCfg[field]);
    const nextMax = existing !== null ? Math.min(existing, safeCap) : safeCap;
    existingCfg[field] = nextMax;

    // 同步收敛 thinkingConfig.thinkingBudget，避免超过 maxOutputTokens 触发 Gemini 400
    const thinkKey =
      existingCfg.thinking_config && !existingCfg.thinkingConfig
        ? "thinking_config"
        : "thinkingConfig";
    const budgetField =
      thinkKey === "thinking_config" ? "thinking_budget" : "thinkingBudget";
    if (
      existingCfg[thinkKey] &&
      typeof existingCfg[thinkKey] === "object" &&
      !Array.isArray(existingCfg[thinkKey])
    ) {
      const thinkCfg = { ...(existingCfg[thinkKey] as Record<string, unknown>) };
      const budget = toPositiveInt(thinkCfg[budgetField]);
      if (budget !== null && budget >= nextMax) {
        if (nextMax > 128) {
          thinkCfg[budgetField] = Math.max(128, nextMax - 1);
          existingCfg[thinkKey] = thinkCfg;
        } else {
          delete thinkCfg[budgetField];
          if (Object.keys(thinkCfg).length === 0) {
            delete existingCfg[thinkKey];
          } else {
            existingCfg[thinkKey] = thinkCfg;
          }
        }
      }
    }
    obj[key] = existingCfg;
  }
}
