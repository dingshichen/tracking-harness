/**
 * 基于原生 fetch 的强类型 Google Gemini REST v1beta/v1 ChatModel 实现。
 *
 * 特性：
 * - 零废弃 SDK 依赖，原生接入 `fetchImpl`（中控 `createResilientGatewayFetch` + `x-goog-api-key` 续期与退避重试）；
 * - 自定义中转站兼容（`/v1beta`、`/v1`、`/v1alpha` 智能去重，非中控自定义 baseUrl 遇 401/403 回退 Bearer）；
 * - Gemini 2.5（`thinkingBudget`、`gemini-2.5-pro` 下限 128 防 400）与 Gemini 3+（`thinkingLevel`）自适应；
 * - 多轮工具调用与多轮生图编辑无损往返 `thoughtSignature`（`additional_kwargs.__gemini_parts`）；
 * - 工具 JSON Schema 清洗与工具名双向别名编解码；
 * - 多模态输入（`image_url`、`image`、`file`、`audio`、`video`、`ToolMessage` 内联媒体 → `functionResponse.parts`）；
 * - SSE 与分块 JSON 数组双模流式解析，流尾单次发射标准化 `usage_metadata`（包含 `thoughtsTokenCount`）；
 * - 原生生图配置（`responseModalities: ["TEXT", "IMAGE"]` + `imageConfig`）与 `withStructuredOutput`。
 *
 * @author ding.shichen
 */
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import {
  BaseChatModel,
  type BaseChatModelCallOptions,
  type BaseChatModelParams,
  type BindToolsInput
} from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  AIMessageChunk,
  type BaseMessage,
  type MessageContent,
  type UsageMetadata
} from "@langchain/core/messages";
import { ChatGenerationChunk, type ChatGeneration, type ChatResult } from "@langchain/core/outputs";
import { RunnableLambda, RunnableSequence, type Runnable } from "@langchain/core/runnables";
import {
  isGemini3ProWithoutMediumModel,
  type ImageGenerationConfig,
  type ReasoningEffort
} from "@tracking-harness/protocol";
import { isExpiredLlmGatewayTokenErrorText } from "../utils/gateway-token.js";
import { createId } from "../utils/id.js";
import { extractGeminiUsageCounts } from "../utils/tokens.js";
import type {
  GeminiApiErrorBody,
  GeminiContent,
  GeminiFunctionDeclaration,
  GeminiGenerateContentRequest,
  GeminiGenerateContentResponse,
  GeminiGenerationConfig,
  GeminiImageConfig,
  GeminiPart,
  GeminiThinkingConfig,
  GeminiTool,
  GeminiToolConfig,
  GeminiUsageMetadata
} from "./gemini-api-types.js";
import {
  createGeminiToolNameCodec,
  toolSchemaToGeminiParameters,
  type GeminiToolNameCodec
} from "./gemini-schema.js";

export const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
export const GEMINI_PARTS_KWARG_KEY = "__gemini_parts";

/**
 * Gemini REST API 结构化异常（保留 HTTP 状态码、错误状态、Retry-After 与 promptFeedback 拦截信息）。
 *
 * @author ding.shichen
 */
export class GeminiApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly retryAfterMs?: number;
  readonly blockReason?: string;
  readonly promptFeedback?: GeminiGenerateContentResponse["promptFeedback"];
  readonly finishReason?: string;
  readonly finishMessage?: string;
  readonly incompleteReason?: string;

  constructor(
    message: string,
    options?: {
      status?: number;
      code?: string;
      retryAfterMs?: number;
      blockReason?: string;
      promptFeedback?: GeminiGenerateContentResponse["promptFeedback"];
      finishReason?: string;
      finishMessage?: string;
      incompleteReason?: string;
    }
  ) {
    super(message);
    this.name = "GeminiApiError";
    this.status = options?.status;
    this.code = options?.code;
    this.retryAfterMs = options?.retryAfterMs;
    this.blockReason = options?.blockReason;
    this.promptFeedback = options?.promptFeedback;
    this.finishReason = options?.finishReason;
    this.finishMessage = options?.finishMessage;
    this.incompleteReason = options?.incompleteReason;
  }
}

const GEMINI_TOOL_CALL_FAILURE_FINISH_REASONS = new Set([
  "MALFORMED_FUNCTION_CALL",
  "UNEXPECTED_TOOL_CALL",
  "TOO_MANY_TOOL_CALLS"
]);

/**
 * 识别 Gemini 输出达到长度上限终态（`finishReason === "MAX_TOKENS"`）并构造不可重试结构化异常，
 * 阻止上层把截断文本标为已完成或继续执行被截断的工具调用。
 *
 * @author ding.shichen
 */
export function extractGeminiLengthTruncatedError(
  payload: GeminiGenerateContentResponse
): GeminiApiError | null {
  const candidate = payload.candidates?.[0];
  const rawReason =
    typeof candidate?.finishReason === "string" ? candidate.finishReason.trim() : "";
  if (!rawReason || rawReason.toUpperCase() !== "MAX_TOKENS") {
    return null;
  }
  const finishMessage =
    typeof candidate?.finishMessage === "string" ? candidate.finishMessage.trim() : "";
  const detailSuffix = finishMessage ? `：${finishMessage}` : "";
  return new GeminiApiError(
    `Google Gemini 输出未完成（finishReason=${rawReason} / max_output_tokens）：已达到最大输出长度上限，回答或工具调用被截断${detailSuffix}`,
    {
      code: rawReason,
      finishReason: rawReason,
      incompleteReason: "max_output_tokens",
      ...(finishMessage ? { finishMessage } : {})
    }
  );
}

/**
 * 识别 Gemini 候选级工具调用失败终态（如 `MALFORMED_FUNCTION_CALL`、`UNEXPECTED_TOOL_CALL`、`TOO_MANY_TOOL_CALLS`）
 * 并转换为带原始原因与 `finishMessage` 的结构化 `GeminiApiError`，避免空候选被当作成功终态吞掉。
 *
 * @author ding.shichen
 */
export function extractGeminiCandidateFailureError(
  payload: GeminiGenerateContentResponse
): GeminiApiError | null {
  const candidate = payload.candidates?.[0];
  const rawReason =
    typeof candidate?.finishReason === "string" ? candidate.finishReason.trim() : "";
  if (!rawReason) {
    return null;
  }
  const normalizedReason = rawReason.toUpperCase();
  if (!GEMINI_TOOL_CALL_FAILURE_FINISH_REASONS.has(normalizedReason)) {
    return null;
  }
  const finishMessage =
    typeof candidate?.finishMessage === "string" ? candidate.finishMessage.trim() : "";
  const detailSuffix = finishMessage ? `：${finishMessage}` : "";
  return new GeminiApiError(
    `Google Gemini 工具调用失败（finishReason=${rawReason}）${detailSuffix}`,
    {
      code: rawReason,
      finishReason: rawReason,
      ...(finishMessage ? { finishMessage } : {})
    }
  );
}

/**
 * 识别 Gemini `GenerateContentResponse.promptFeedback.blockReason` 拦截反馈并转换为明确失败异常。
 * 未包含有效阻止原因（缺失或 `BLOCK_REASON_UNSPECIFIED`）时返回 null。
 *
 * @author ding.shichen
 */
function extractGeminiPromptBlockedError(
  payload: GeminiGenerateContentResponse
): GeminiApiError | null {
  const feedback = payload.promptFeedback;
  const rawReason = typeof feedback?.blockReason === "string" ? feedback.blockReason.trim() : "";
  if (!rawReason || rawReason.toUpperCase() === "BLOCK_REASON_UNSPECIFIED") {
    return null;
  }
  const detailMessage =
    typeof feedback?.blockReasonMessage === "string" ? feedback.blockReasonMessage.trim() : "";
  const triggeredRatings = Array.isArray(feedback?.safetyRatings)
    ? feedback.safetyRatings
        .filter((rating) => {
          if (!rating || typeof rating !== "object") return false;
          const blocked = rating.blocked === true;
          const prob = typeof rating.probability === "string" ? rating.probability.toUpperCase() : "";
          return blocked || (prob !== "" && prob !== "NEGLIGIBLE" && prob !== "LOW" && prob !== "HARM_PROBABILITY_UNSPECIFIED");
        })
        .map((rating) => {
          const category = typeof rating.category === "string" ? rating.category : "";
          const prob = typeof rating.probability === "string" ? rating.probability : "";
          return category && prob ? `${category}:${prob}` : category || prob;
        })
        .filter(Boolean)
    : [];
  const suffixParts: string[] = [];
  if (detailMessage) suffixParts.push(detailMessage);
  if (triggeredRatings.length > 0) suffixParts.push(`安全评估：${triggeredRatings.join(", ")}`);
  const suffix = suffixParts.length > 0 ? `（${suffixParts.join("；")}）` : "";
  return new GeminiApiError(
    `Google Gemini 拒绝了本次请求（promptFeedback.blockReason=${rawReason}）${suffix}`,
    {
      code: rawReason,
      blockReason: rawReason,
      promptFeedback: feedback
    }
  );
}

export interface GeminiChatModelCallOptions extends BaseChatModelCallOptions {
  tools?: BindToolsInput[];
  tool_choice?:
    | "auto"
    | "any"
    | "required"
    | "none"
    | string
    | { type?: string; name?: string; function?: { name?: string } };
  responseMimeType?: string;
  responseSchema?: Record<string, unknown>;
  responseModalities?: Array<"TEXT" | "IMAGE" | "AUDIO">;
  imageConfig?: GeminiImageConfig;
}

export interface GeminiChatModelParams extends BaseChatModelParams {
  model: string;
  apiKey: string;
  baseUrl?: string;
  apiVersion?: string;
  temperature?: number;
  maxOutputTokens?: number;
  streaming?: boolean;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  reasoningEffort?: Exclude<ReasoningEffort, "off"> | null;
  explicitThinkingOff?: boolean;
  supportsImageGeneration?: boolean;
  imageGenerationConfig?: ImageGenerationConfig;
  extraHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
  viaControlPlaneGateway?: boolean;
}

/** 判断模型标识是否属于 Gemini 3 及更新系列（使用 `thinkingLevel`）。 */
export function isGemini3OrNewer(model: string): boolean {
  const clean = model.trim().replace(/^models\//, "");
  return /gemini-(?:[3-9]|\d{2,})(?:\.\d+)?/i.test(clean);
}

/** 判断模型标识是否属于 Gemini 2.5 Pro（禁止 `thinkingBudget: 0`，最低 128）。 */
export function isGemini25Pro(model: string): boolean {
  const clean = model
    .trim()
    .replace(/^models\//i, "")
    .replace(/^[^/]+\//, "");
  return /^gemini-2\.5-pro(?:$|[-_.])/i.test(clean);
}

/**
 * 判断 Gemini 模型是否支持 Function Calling（函数工具调用）。
 * 原生专用图像生成模型（如 `gemini-2.5-flash-image` / `gemini-2.5-flash-image-preview` /
 * `gemini-3-pro-image-preview` / `gemini-2.0-flash-*-image*` / `imagen-*`）不支持声明函数工具，
 * 发送 `tools.functionDeclarations` 会触发上游 HTTP 400。
 *
 * @author ding.shichen
 */
export function supportsGeminiFunctionCalling(model: string): boolean {
  const clean = model
    .trim()
    .replace(/^models\//i, "")
    .replace(/^[^/]+\//, "");
  if (/^imagen-/i.test(clean)) {
    return false;
  }
  if (/-image(?:-|$)/i.test(clean)) {
    return false;
  }
  return true;
}

/** Gemini 2.5 系列各子模型的思考预算上下限与是否支持 `0` 关闭思考。 */
export interface GeminiThinkingBudgetLimits {
  min: number;
  max: number;
  canDisable: boolean;
}

/**
 * 解析具体 Gemini 2.5 模型允许的 `thinkingBudget` 上下限：
 * - `gemini-2.5-pro`: `[128, 32768]`，不支持 `0`；
 * - `gemini-2.5-flash-lite`: `[512, 24576]`，支持 `0` 关闭；
 * - `gemini-2.5-flash`: `[1, 24576]`，支持 `0` 关闭；
 * - 其他支持 `thinkingBudget` 的模型默认采用 Flash 上限 `[128, 24576]`，支持 `0` 关闭。
 *
 * @author ding.shichen
 */
export function resolveGemini25ThinkingBudgetLimits(model: string): GeminiThinkingBudgetLimits {
  const clean = model
    .trim()
    .replace(/^models\//i, "")
    .replace(/^[^/]+\//, "");
  if (/^gemini-2\.5-pro(?:$|[-_.])/i.test(clean)) {
    return { min: 128, max: 32_768, canDisable: false };
  }
  if (/^gemini-2\.5-flash-lite(?:$|[-_.])/i.test(clean)) {
    return { min: 512, max: 24_576, canDisable: true };
  }
  if (/^gemini-2\.5-flash(?:$|[-_.])/i.test(clean)) {
    return { min: 1, max: 24_576, canDisable: true };
  }
  return { min: 128, max: 24_576, canDisable: true };
}

function mapReasoningBudgetGemini(effort: Exclude<ReasoningEffort, "off">): number {
  switch (effort) {
    case "low":
      return 1024;
    case "medium":
      return 8192;
    case "high":
      return 16_384;
    case "xhigh":
      return 24_576;
    case "max":
      return 32_768;
  }
}

/**
 * 根据模型代际与推理档位构造 Gemini `thinkingConfig`。
 *
 * @author ding.shichen
 */
export function buildGeminiThinkingConfig(input: {
  model: string;
  supportsReasoning?: boolean;
  reasoningEffort?: Exclude<ReasoningEffort, "off"> | null;
  explicitThinkingOff?: boolean;
  maxOutputTokens?: number;
}): GeminiThinkingConfig | undefined {
  if (!input.supportsReasoning) {
    return undefined;
  }
  const effort = input.reasoningEffort ?? null;
  if (isGemini3OrNewer(input.model)) {
    if (effort !== null) {
      const thinkingLevel =
        effort === "low"
          ? "LOW"
          : effort === "medium"
            ? isGemini3ProWithoutMediumModel(input.model)
              ? "HIGH"
              : "MEDIUM"
            : "HIGH";
      return {
        thinkingLevel,
        includeThoughts: true
      };
    }
    if (input.explicitThinkingOff) {
      const isFlashOrLite = /flash|lite/i.test(input.model);
      return {
        thinkingLevel: isFlashOrLite ? "MINIMAL" : "LOW"
      };
    }
    return undefined;
  }

  // Gemini 2.5 及其他支持思考预算的模型
  const limits = resolveGemini25ThinkingBudgetLimits(input.model);
  if (effort !== null) {
    let budget = Math.max(limits.min, Math.min(mapReasoningBudgetGemini(effort), limits.max));
    if (
      typeof input.maxOutputTokens === "number" &&
      Number.isFinite(input.maxOutputTokens) &&
      input.maxOutputTokens > 0
    ) {
      const totalOutput = Math.floor(input.maxOutputTokens);
      // 思考与正文共享 maxOutputTokens：输出上限 > 2048 时预留 1024 给正文，<= 2048 时至少保留一半给可见输出
      const reservedForOutput = totalOutput > 2048 ? 1024 : Math.max(1, Math.ceil(totalOutput / 2));
      const maxBudgetForOutput = Math.max(0, totalOutput - reservedForOutput);
      if (maxBudgetForOutput < limits.min) {
        if (limits.canDisable) {
          return {
            thinkingBudget: 0
          };
        }
        budget = limits.min;
      } else {
        budget = Math.min(budget, maxBudgetForOutput);
      }
    }
    return {
      thinkingBudget: budget,
      includeThoughts: true
    };
  }
  if (input.explicitThinkingOff) {
    return {
      thinkingBudget: limits.canDisable ? 0 : limits.min
    };
  }
  return undefined;
}

/**
 * 构建 Google Gemini REST 端点 URL，智能避免 `/v1beta`、`/v1`、`/v1alpha` 与 `models/` 重复拼接。
 *
 * @author ding.shichen
 */
export function buildGeminiEndpointUrl(input: {
  baseUrl?: string;
  model: string;
  action: "generateContent" | "streamGenerateContent" | "predict" | "predictLongRunning";
  apiVersion?: string;
  sse?: boolean;
}): string {
  const base = (input.baseUrl?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, "");
  const cleanModel = input.model.trim().replace(/^models\//, "");
  const apiVersion = (input.apiVersion?.trim() || "v1beta").replace(/^\/+|\/+$/g, "");
  const hasVersionSuffix = /\/v\d+(?:beta|alpha)?$/i.test(base);
  const root = hasVersionSuffix ? base : `${base}/${apiVersion}`;
  const path = `${root}/models/${encodeURIComponent(cleanModel)}:${input.action}`;
  if (input.action === "streamGenerateContent" && input.sse !== false) {
    return `${path}?alt=sse`;
  }
  return path;
}

function parseRetryAfterHeaderMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const asSeconds = Number(trimmed);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.round(asSeconds * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    return delta > 0 ? delta : 0;
  }
  return undefined;
}

function parseGeminiErrorPayload(
  rawText: string,
  status: number,
  retryAfterHeader: string | null
): GeminiApiError {
  const retryAfterMs = parseRetryAfterHeaderMs(retryAfterHeader);
  let code: string | undefined;
  let message = `Google Gemini API error (HTTP ${status})`;
  if (rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText) as { error?: GeminiApiErrorBody } | GeminiApiErrorBody;
      const errObj =
        parsed && typeof parsed === "object" && "error" in parsed && parsed.error
          ? parsed.error
          : (parsed as GeminiApiErrorBody);
      if (errObj && typeof errObj === "object") {
        if (typeof errObj.status === "string" && errObj.status.trim()) {
          code = errObj.status.trim();
        } else if (errObj.code !== undefined) {
          code = String(errObj.code);
        }
        if (typeof errObj.message === "string" && errObj.message.trim()) {
          message = `[${status}] ${errObj.message.trim()}`;
        } else {
          message = `[${status}] ${rawText.slice(0, 400)}`;
        }
      }
    } catch {
      message = `[${status}] ${rawText.slice(0, 400)}`;
    }
  }
  return new GeminiApiError(message, { status, code, retryAfterMs });
}

function toBase64Data(data: unknown): string | null {
  if (typeof data === "string") {
    const cleaned = data.replace(/\s+/g, "");
    return cleaned.length > 0 ? cleaned : null;
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
  }
  return null;
}

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(url.trim());
  if (!match) return null;
  const mimeType = match[1]?.trim() || "application/octet-stream";
  const data = (match[2] ?? "").replace(/\s+/g, "");
  return data ? { mimeType, data } : null;
}

function convertMediaBlockToGeminiPart(block: Record<string, unknown>): GeminiPart | null {
  const type = typeof block.type === "string" ? block.type : "";
  if (type === "image_url") {
    const rawUrl =
      typeof block.image_url === "string"
        ? block.image_url
        : block.image_url &&
            typeof block.image_url === "object" &&
            typeof (block.image_url as { url?: unknown }).url === "string"
          ? (block.image_url as { url: string }).url
          : "";
    if (!rawUrl) return null;
    const dataUrl = parseDataUrl(rawUrl);
    if (dataUrl) {
      return { inlineData: dataUrl };
    }
    if (/^(https?:|gs:)/i.test(rawUrl.trim())) {
      return { fileData: { fileUri: rawUrl.trim() } };
    }
    return null;
  }

  if (type === "image" || type === "file" || type === "audio" || type === "video" || type === "document") {
    const mimeType =
      (typeof block.mimeType === "string" && block.mimeType.trim()) ||
      (typeof block.mime_type === "string" && block.mime_type.trim()) ||
      (typeof block.media_type === "string" && block.media_type.trim()) ||
      (type === "image"
        ? "image/png"
        : type === "audio"
          ? "audio/mp3"
          : type === "video"
            ? "video/mp4"
            : "application/pdf");

    if (typeof block.url === "string" && block.url.trim()) {
      const dataUrl = parseDataUrl(block.url);
      if (dataUrl) return { inlineData: dataUrl };
      if (/^(https?:|gs:)/i.test(block.url.trim())) {
        return { fileData: { fileUri: block.url.trim(), mimeType } };
      }
    }

    const source =
      block.source && typeof block.source === "object"
        ? (block.source as Record<string, unknown>)
        : undefined;
    if (source?.type === "base64" && source.data) {
      const b64 = toBase64Data(source.data);
      if (b64) {
        return {
          inlineData: {
            mimeType: typeof source.media_type === "string" ? source.media_type : mimeType,
            data: b64
          }
        };
      }
    }

    const rawData = toBase64Data(block.data);
    if (rawData) {
      const dataUrl = typeof block.data === "string" ? parseDataUrl(block.data) : null;
      if (dataUrl) {
        return { inlineData: dataUrl };
      }
      return {
        inlineData: {
          mimeType,
          data: rawData
        }
      };
    }
  }

  return null;
}

function appendGeminiContent(contents: GeminiContent[], next: GeminiContent): void {
  if (next.parts.length === 0) return;
  const prev = contents[contents.length - 1];
  if (prev && prev.role === next.role) {
    prev.parts.push(...next.parts);
    return;
  }
  contents.push({
    role: next.role,
    parts: [...next.parts]
  });
}

function extractRawTextFromContent(content: MessageContent): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string" && rec.thought !== true) {
        parts.push(rec.text);
      }
    }
  }
  return parts.join("");
}

/**
 * 将 LangChain 消息数组转换为 Google Gemini `contents` 与 `systemInstruction`。
 * 优先无损回放 `additional_kwargs.__gemini_parts`，保障 `thoughtSignature` 严格往返。
 *
 * @author ding.shichen
 */
export function convertMessagesToGeminiPayload(
  messages: BaseMessage[],
  codec: GeminiToolNameCodec,
  options?: { allowFunctionCalling?: boolean }
): {
  contents: GeminiContent[];
  systemInstruction?: { parts: GeminiPart[] };
} {
  const allowFunctionCalling = options?.allowFunctionCalling !== false;
  const systemParts: GeminiPart[] = [];
  const contents: GeminiContent[] = [];
  const toolCallNamesById = new Map<string, string>();

  // 预扫全部 AIMessage.tool_calls 建立 id -> name 映射，兜底缺失 name 的 ToolMessage
  for (const msg of messages) {
    if (msg.getType() !== "ai") continue;
    const calls = (msg as AIMessage).tool_calls;
    if (Array.isArray(calls)) {
      for (const tc of calls) {
        if (tc?.id && tc?.name) {
          toolCallNamesById.set(tc.id, tc.name);
        }
      }
    }
  }

  for (const msg of messages) {
    const role = msg.getType();
    if (role === "system") {
      const text = extractRawTextFromContent(msg.content);
      if (text) {
        systemParts.push({ text });
      }
      continue;
    }

    if (role === "human") {
      const parts: GeminiPart[] = [];
      if (typeof msg.content === "string") {
        if (msg.content) parts.push({ text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (typeof item === "string") {
            if (item) parts.push({ text: item });
            continue;
          }
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (rec.type === "text" && typeof rec.text === "string") {
            if (rec.text) parts.push({ text: rec.text });
            continue;
          }
          const media = convertMediaBlockToGeminiPart(rec);
          if (media) {
            parts.push(media);
          }
        }
      }
      appendGeminiContent(contents, { role: "user", parts });
      continue;
    }

    if (role === "ai") {
      const kw = (msg.additional_kwargs ?? {}) as Record<string, unknown>;
      const rawStoredParts = kw[GEMINI_PARTS_KWARG_KEY];
      if (Array.isArray(rawStoredParts) && rawStoredParts.length > 0) {
        const clonedParts: GeminiPart[] = [];
        for (const rawPart of rawStoredParts) {
          if (!rawPart || typeof rawPart !== "object") continue;
          const part = { ...(rawPart as GeminiPart) };
          if (part.functionCall && typeof part.functionCall.name === "string") {
            if (!allowFunctionCalling) continue;
            part.functionCall = {
              ...part.functionCall,
              name: codec.encode(part.functionCall.name)
            };
          }
          if (part.functionResponse && !allowFunctionCalling) {
            continue;
          }
          clonedParts.push(part);
        }
        if (clonedParts.length > 0) {
          appendGeminiContent(contents, { role: "model", parts: clonedParts });
          continue;
        }
      }

      const parts: GeminiPart[] = [];
      if (typeof msg.content === "string") {
        if (msg.content) parts.push({ text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (typeof item === "string") {
            if (item) parts.push({ text: item });
            continue;
          }
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (rec.type === "thinking") {
            const thoughtText =
              typeof rec.thinking === "string"
                ? rec.thinking
                : typeof rec.text === "string"
                  ? rec.text
                  : "";
            if (thoughtText || typeof rec.signature === "string") {
              parts.push({
                thought: true,
                text: thoughtText,
                ...(typeof rec.signature === "string" && rec.signature
                  ? { thoughtSignature: rec.signature }
                  : {})
              });
            }
            continue;
          }
          if (rec.type === "text" && typeof rec.text === "string" && rec.text) {
            parts.push({ text: rec.text });
            continue;
          }
          const media = convertMediaBlockToGeminiPart(rec);
          if (media) {
            parts.push(media);
          }
        }
      }

      const calls = (msg as AIMessage).tool_calls;
      if (allowFunctionCalling && Array.isArray(calls)) {
        for (const tc of calls) {
          if (!tc?.name) continue;
          parts.push({
            functionCall: {
              ...(tc.id ? { id: tc.id } : {}),
              name: codec.encode(tc.name),
              args: tc.args && typeof tc.args === "object" ? tc.args : {}
            }
          });
        }
      }
      appendGeminiContent(contents, { role: "model", parts });
      continue;
    }

    if (role === "tool") {
      const toolMsg = msg as BaseMessage & { tool_call_id?: string; name?: string };
      const callId = typeof toolMsg.tool_call_id === "string" ? toolMsg.tool_call_id : undefined;
      const rawName =
        (typeof toolMsg.name === "string" && toolMsg.name.trim()) ||
        (callId ? toolCallNamesById.get(callId) : undefined) ||
        "tool";
      const encodedName = codec.encode(rawName);

      const textParts: string[] = [];
      const mediaParts: Array<{ inlineData?: GeminiPart["inlineData"]; fileData?: GeminiPart["fileData"] }> = [];
      if (typeof msg.content === "string") {
        textParts.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (typeof item === "string") {
            if (item) textParts.push(item);
            continue;
          }
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (rec.type === "text" && typeof rec.text === "string") {
            if (rec.text) textParts.push(rec.text);
            continue;
          }
          const media = convertMediaBlockToGeminiPart(rec);
          if (media?.inlineData) {
            mediaParts.push({ inlineData: media.inlineData });
          } else if (media?.fileData) {
            mediaParts.push({ fileData: media.fileData });
          }
        }
      }

      const combinedText = textParts.join("\n");
      if (!allowFunctionCalling) {
        const fallbackParts: GeminiPart[] = [];
        if (combinedText) {
          fallbackParts.push({ text: combinedText });
        }
        for (const media of mediaParts) {
          if (media.inlineData) {
            fallbackParts.push({ inlineData: media.inlineData });
          } else if (media.fileData) {
            fallbackParts.push({ fileData: media.fileData });
          }
        }
        appendGeminiContent(contents, { role: "user", parts: fallbackParts });
        continue;
      }

      let responseObj: Record<string, unknown>;
      if (combinedText) {
        responseObj = { output: combinedText };
      } else if (mediaParts.length > 0) {
        responseObj = { output: "Attached binary media content." };
      } else {
        responseObj = { output: "" };
      }

      const part: GeminiPart = {
        functionResponse: {
          ...(callId ? { id: callId } : {}),
          name: encodedName,
          response: responseObj,
          ...(mediaParts.length > 0 ? { parts: mediaParts } : {})
        }
      };
      appendGeminiContent(contents, { role: "user", parts: [part] });
    }
  }

  return {
    contents,
    ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {})
  };
}

function buildGeminiToolsAndCodec(
  rawTools: BindToolsInput[] | undefined,
  messages: BaseMessage[]
): { tools?: GeminiTool[]; codec: GeminiToolNameCodec } {
  const allNames: string[] = [];
  for (const msg of messages) {
    if (msg.getType() === "ai") {
      const calls = (msg as AIMessage).tool_calls;
      if (Array.isArray(calls)) {
        for (const tc of calls) {
          if (tc?.name) allNames.push(tc.name);
        }
      }
    } else if (msg.getType() === "tool") {
      const name = (msg as { name?: string }).name;
      if (name) allNames.push(name);
    }
  }

  const declarations: GeminiFunctionDeclaration[] = [];
  if (Array.isArray(rawTools) && rawTools.length > 0) {
    for (const entry of rawTools) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as unknown as Record<string, unknown>;
      if (Array.isArray(rec.functionDeclarations)) {
        for (const fn of rec.functionDeclarations) {
          if (fn && typeof fn === "object" && typeof (fn as { name?: unknown }).name === "string") {
            allNames.push((fn as { name: string }).name);
          }
        }
        continue;
      }
      if (typeof rec.name === "string" && rec.name) {
        allNames.push(rec.name);
      } else if (
        rec.type === "function" &&
        rec.function &&
        typeof rec.function === "object" &&
        typeof (rec.function as { name?: unknown }).name === "string"
      ) {
        allNames.push((rec.function as { name: string }).name);
      }
    }
  }

  const codec = createGeminiToolNameCodec(allNames);
  if (!Array.isArray(rawTools) || rawTools.length === 0) {
    return { codec };
  }

  for (const entry of rawTools) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as unknown as Record<string, unknown>;

    if (Array.isArray(rec.functionDeclarations)) {
      for (const fn of rec.functionDeclarations) {
        if (!fn || typeof fn !== "object") continue;
        const f = fn as Record<string, unknown>;
        if (typeof f.name !== "string" || !f.name) continue;
        declarations.push({
          name: codec.encode(f.name),
          ...(typeof f.description === "string" ? { description: f.description } : {}),
          ...(f.parameters ? { parameters: toolSchemaToGeminiParameters(f.parameters) } : {})
        });
      }
      continue;
    }

    if (rec.type === "function" && rec.function && typeof rec.function === "object") {
      const fn = rec.function as Record<string, unknown>;
      if (typeof fn.name !== "string" || !fn.name) continue;
      declarations.push({
        name: codec.encode(fn.name),
        ...(typeof fn.description === "string" ? { description: fn.description } : {}),
        parameters: toolSchemaToGeminiParameters(fn.parameters)
      });
      continue;
    }

    if (typeof rec.name === "string" && rec.name) {
      declarations.push({
        name: codec.encode(rec.name),
        ...(typeof rec.description === "string" ? { description: rec.description } : {}),
        parameters: toolSchemaToGeminiParameters(rec.schema ?? rec.parameters)
      });
    }
  }

  if (declarations.length === 0) {
    return { codec };
  }
  return {
    tools: [{ functionDeclarations: declarations }],
    codec
  };
}

function buildGeminiToolConfig(
  toolChoice: GeminiChatModelCallOptions["tool_choice"],
  codec: GeminiToolNameCodec
): GeminiToolConfig | undefined {
  if (!toolChoice) return undefined;
  if (typeof toolChoice === "string") {
    const lower = toolChoice.trim().toLowerCase();
    if (lower === "auto") return { functionCallingConfig: { mode: "AUTO" } };
    if (lower === "any" || lower === "required") return { functionCallingConfig: { mode: "ANY" } };
    if (lower === "none") return { functionCallingConfig: { mode: "NONE" } };
    return {
      functionCallingConfig: {
        mode: "ANY",
        allowedFunctionNames: [codec.encode(toolChoice)]
      }
    };
  }
  if (typeof toolChoice === "object") {
    const fnName = toolChoice.function?.name ?? toolChoice.name;
    if (typeof fnName === "string" && fnName.trim()) {
      return {
        functionCallingConfig: {
          mode: "ANY",
          allowedFunctionNames: [codec.encode(fnName.trim())]
        }
      };
    }
  }
  return undefined;
}

function toLangChainUsageMetadata(meta: GeminiUsageMetadata): UsageMetadata | undefined {
  const counts = extractGeminiUsageCounts(meta as Record<string, unknown>);
  if (!counts) return undefined;
  return {
    input_tokens: counts.inputTokens,
    output_tokens: counts.outputTokens,
    total_tokens: counts.totalTokens,
    ...(counts.cachedInputTokens > 0
      ? { input_token_details: { cache_read: counts.cachedInputTokens } }
      : {}),
    ...(counts.reasoningTokens > 0
      ? { output_token_details: { reasoning: counts.reasoningTokens } }
      : {})
  };
}

/**
 * 增量解析 Gemini SSE 流或分块 JSON 数组流（`[{...},\n{...}]`），逐对象吐出 `GenerateContentResponse`。
 *
 * @author ding.shichen
 */
export async function* parseGeminiResponseStream(
  response: Response
): AsyncGenerator<GeminiGenerateContentResponse> {
  if (!response.body) return;
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");

  let mode: "detect" | "sse" | "json" = contentType.includes("text/event-stream")
    ? "sse"
    : contentType.includes("application/json")
      ? "json"
      : "detect";
  let sseBuffer = "";
  let sseDataLines: string[] = [];

  const dispatchSseEvent = (): GeminiGenerateContentResponse | null => {
    if (sseDataLines.length === 0) return null;
    const payload = sseDataLines.join("\n").trim();
    sseDataLines = [];
    if (!payload || payload === "[DONE]") return null;
    try {
      return JSON.parse(payload) as GeminiGenerateContentResponse;
    } catch {
      // 忽略非 JSON SSE 心跳或注释负载
      return null;
    }
  };

  const processSseLine = (rawLine: string): GeminiGenerateContentResponse | null => {
    // WHATWG SSE 规范：空行表示事件边界，合并同一事件累积的多条 data 行后解析
    if (rawLine === "") {
      return dispatchSseEvent();
    }
    if (rawLine.startsWith(":")) {
      return null;
    }
    const colonIdx = rawLine.indexOf(":");
    const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : rawLine.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "data") {
      sseDataLines.push(value);
    }
    return null;
  };

  const feedSseText = (chunkText: string, flush = false): GeminiGenerateContentResponse[] => {
    const out: GeminiGenerateContentResponse[] = [];
    sseBuffer += chunkText;

    let lineStart = 0;
    for (let i = 0; i < sseBuffer.length; i += 1) {
      const ch = sseBuffer[i]!;
      if (ch === "\r") {
        // 跨分片 CRLF 保护：若 `\r` 位于当前分片末尾且未结束流，等待下一分片确认是否紧跟 `\n`
        if (i + 1 === sseBuffer.length && !flush) {
          break;
        }
        const emitted = processSseLine(sseBuffer.slice(lineStart, i));
        if (emitted) out.push(emitted);
        if (i + 1 < sseBuffer.length && sseBuffer[i + 1] === "\n") {
          i += 1;
        }
        lineStart = i + 1;
      } else if (ch === "\n") {
        const emitted = processSseLine(sseBuffer.slice(lineStart, i));
        if (emitted) out.push(emitted);
        lineStart = i + 1;
      }
    }

    sseBuffer = sseBuffer.slice(lineStart);

    if (flush) {
      if (sseBuffer.length > 0) {
        const emitted = processSseLine(sseBuffer);
        if (emitted) out.push(emitted);
        sseBuffer = "";
      }
      const trailing = dispatchSseEvent();
      if (trailing) out.push(trailing);
    }
    return out;
  };

  // JSON 数组/NDJSON 增量对象状态机
  let jsonDepth = 0;
  let inString = false;
  let escaped = false;
  let objBuffer = "";

  const emitJsonObjects = (chunkText: string): GeminiGenerateContentResponse[] => {
    const out: GeminiGenerateContentResponse[] = [];
    for (let i = 0; i < chunkText.length; i += 1) {
      const ch = chunkText[i]!;
      if (jsonDepth === 0) {
        if (ch === "{") {
          jsonDepth = 1;
          inString = false;
          escaped = false;
          objBuffer = "{";
        }
        continue;
      }
      objBuffer += ch;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        jsonDepth += 1;
      } else if (ch === "}") {
        jsonDepth -= 1;
        if (jsonDepth === 0) {
          try {
            out.push(JSON.parse(objBuffer) as GeminiGenerateContentResponse);
          } catch {
            // 忽略损坏对象片段
          }
          objBuffer = "";
        }
      }
    }
    return out;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (!text) continue;

      if (mode === "detect") {
        sseBuffer += text;
        const trimmed = sseBuffer.replace(/^\uFEFF/, "").trimStart();
        if (!trimmed) continue;
        if (
          trimmed.startsWith("data:") ||
          trimmed.startsWith("event:") ||
          trimmed.startsWith("id:") ||
          trimmed.startsWith(":")
        ) {
          mode = "sse";
          const carry = sseBuffer.replace(/^\uFEFF/, "");
          sseBuffer = "";
          for (const item of feedSseText(carry, false)) {
            yield item;
          }
          continue;
        }
        if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
          mode = "json";
          const carry = sseBuffer;
          sseBuffer = "";
          for (const item of emitJsonObjects(carry)) {
            yield item;
          }
          continue;
        }
        continue;
      }

      if (mode === "sse") {
        for (const item of feedSseText(text, false)) {
          yield item;
        }
      } else {
        for (const item of emitJsonObjects(text)) {
          yield item;
        }
      }
    }

    const tail = decoder.decode();
    if (mode === "detect") {
      sseBuffer += tail;
      const trimmed = sseBuffer.replace(/^\uFEFF/, "").trimStart();
      if (
        trimmed.startsWith("data:") ||
        trimmed.startsWith("event:") ||
        trimmed.startsWith("id:") ||
        trimmed.startsWith(":")
      ) {
        const carry = sseBuffer.replace(/^\uFEFF/, "");
        sseBuffer = "";
        for (const item of feedSseText(carry, true)) {
          yield item;
        }
      } else if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
        for (const item of emitJsonObjects(sseBuffer)) {
          yield item;
        }
      }
    } else if (mode === "sse") {
      for (const item of feedSseText(tail, true)) {
        yield item;
      }
    } else if (tail) {
      for (const item of emitJsonObjects(tail)) {
        yield item;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * 强类型 Google Gemini ChatModel（支持原生 fetch、thinkingBudget/thinkingLevel、thoughtSignature、多模态与生图输出）。
 *
 * @author ding.shichen
 */
export class GeminiChatModel extends BaseChatModel<GeminiChatModelCallOptions, AIMessageChunk> {
  static lc_name(): string {
    return "GeminiChatModel";
  }

  readonly model: string;
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly apiVersion: string;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly streaming: boolean;
  readonly supportsVision: boolean;
  readonly supportsReasoning: boolean;
  readonly supportsImageGeneration: boolean;
  readonly imageGenerationConfig?: ImageGenerationConfig;
  readonly thinkingConfig?: GeminiThinkingConfig;
  readonly extraHeaders?: Record<string, string>;
  readonly viaControlPlaneGateway: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultBoundTools?: BindToolsInput[];
  private readonly defaultToolChoice?: GeminiChatModelCallOptions["tool_choice"];

  constructor(
    params: GeminiChatModelParams & {
      defaultBoundTools?: BindToolsInput[];
      defaultToolChoice?: GeminiChatModelCallOptions["tool_choice"];
    }
  ) {
    super(params);
    this.model = params.model;
    this.apiKey = params.apiKey;
    this.baseUrl = params.baseUrl?.trim().replace(/\/+$/, "") || undefined;
    this.apiVersion = params.apiVersion?.trim() || "v1beta";
    this.temperature = params.temperature;
    this.maxOutputTokens = params.maxOutputTokens;
    this.streaming = params.streaming ?? true;
    this.supportsVision = Boolean(params.supportsVision);
    this.supportsReasoning = Boolean(params.supportsReasoning);
    this.supportsImageGeneration = Boolean(params.supportsImageGeneration);
    this.imageGenerationConfig = params.imageGenerationConfig;
    this.extraHeaders = params.extraHeaders;
    this.viaControlPlaneGateway = Boolean(params.viaControlPlaneGateway);
    this.fetchImpl = params.fetchImpl ?? globalThis.fetch;
    this.defaultBoundTools = params.defaultBoundTools;
    this.defaultToolChoice = params.defaultToolChoice;
    this.thinkingConfig = buildGeminiThinkingConfig({
      model: this.model,
      supportsReasoning: this.supportsReasoning,
      reasoningEffort: params.reasoningEffort,
      explicitThinkingOff: params.explicitThinkingOff,
      maxOutputTokens: this.maxOutputTokens
    });
  }

  _llmType(): string {
    return "google-genai";
  }

  /**
   * 绑定工具定义与 tool_choice，并通过 `this.withConfig` 返回 RunnableBinding，
   * 确保外层 `patchChatModelTransientRetry` 包裹在工具绑定后依然完整生效。
   */
  override bindTools(
    tools: BindToolsInput[],
    kwargs?: Partial<GeminiChatModelCallOptions>
  ): Runnable<unknown, AIMessageChunk, GeminiChatModelCallOptions> {
    return this.withConfig({
      tools,
      ...(kwargs?.tool_choice !== undefined ? { tool_choice: kwargs.tool_choice } : {}),
      ...(kwargs ?? {})
    } as Partial<GeminiChatModelCallOptions>) as Runnable<
      unknown,
      AIMessageChunk,
      GeminiChatModelCallOptions
    >;
  }

  /**
   * 原生结构化输出实现：默认走 Gemini `responseMimeType: "application/json"` + `responseSchema`。
   */
  override withStructuredOutput<
    RunOutput extends Record<string, any> = Record<string, any>
  >(
    outputSchema: unknown,
    config?: {
      name?: string;
      method?: "functionCalling" | "jsonSchema" | string;
      includeRaw?: boolean;
      [key: string]: unknown;
    }
  ): Runnable<unknown, RunOutput> {
    const method = config?.method ?? "jsonSchema";
    const includeRaw = Boolean(config?.includeRaw);
    const parseOutput = (rawMsg: AIMessage): RunOutput => {
      let data: unknown;
      if (method === "functionCalling" && Array.isArray(rawMsg.tool_calls) && rawMsg.tool_calls[0]) {
        data = rawMsg.tool_calls[0].args;
      } else {
        const text =
          typeof rawMsg.content === "string"
            ? rawMsg.content
            : Array.isArray(rawMsg.content)
              ? rawMsg.content
                  .map((p) =>
                    typeof p === "string"
                      ? p
                      : p && typeof p === "object" && (p as { type?: unknown }).type === "text"
                        ? String((p as { text?: unknown }).text ?? "")
                        : ""
                  )
                  .join("")
              : "";
        const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
        data = JSON.parse((fenced?.[1] ?? text).trim());
      }
      const schemaObj = outputSchema as { parse?: (val: unknown) => unknown };
      const parsed = typeof schemaObj?.parse === "function" ? schemaObj.parse(data) : data;
      return (includeRaw ? { raw: rawMsg, parsed } : parsed) as RunOutput;
    };

    const runnable =
      method === "functionCalling"
        ? this.bindTools(
            [
              {
                name: config?.name || "extract",
                description: "Extract structured data matching the schema.",
                parameters: toolSchemaToGeminiParameters(outputSchema)
              } as BindToolsInput
            ],
            { tool_choice: config?.name || "extract" }
          )
        : this.withConfig({
            responseMimeType: "application/json",
            responseSchema: toolSchemaToGeminiParameters(outputSchema),
            responseModalities: ["TEXT"]
          } as Partial<GeminiChatModelCallOptions>);

    return RunnableSequence.from([
      runnable as Runnable<unknown, AIMessage>,
      RunnableLambda.from(parseOutput)
    ]) as Runnable<unknown, RunOutput>;
  }

  private buildRequestBody(
    messages: BaseMessage[],
    options: GeminiChatModelCallOptions | undefined
  ): {
    body: GeminiGenerateContentRequest;
    codec: GeminiToolNameCodec;
  } {
    const allowFunctionCalling = supportsGeminiFunctionCalling(this.model);
    const rawTools = allowFunctionCalling ? (options?.tools ?? this.defaultBoundTools) : undefined;
    const { tools, codec } = buildGeminiToolsAndCodec(rawTools, messages);
    const { contents, systemInstruction } = convertMessagesToGeminiPayload(messages, codec, {
      allowFunctionCalling
    });
    const toolConfig = allowFunctionCalling
      ? buildGeminiToolConfig(options?.tool_choice ?? this.defaultToolChoice, codec)
      : undefined;

    const generationConfig: GeminiGenerationConfig = {};
    if (this.temperature !== undefined) {
      generationConfig.temperature = this.temperature;
    }
    if (this.maxOutputTokens !== undefined) {
      generationConfig.maxOutputTokens = this.maxOutputTokens;
    }
    if (Array.isArray(options?.stop) && options.stop.length > 0) {
      generationConfig.stopSequences = options.stop;
    }
    if (this.thinkingConfig) {
      generationConfig.thinkingConfig = { ...this.thinkingConfig };
    }
    if (options?.responseMimeType) {
      generationConfig.responseMimeType = options.responseMimeType;
    }
    if (options?.responseSchema) {
      generationConfig.responseSchema = options.responseSchema;
    }

    const isImagen = /^imagen-/i.test(this.model.trim().replace(/^models\//, ""));
    if (options?.responseModalities && options.responseModalities.length > 0) {
      generationConfig.responseModalities = options.responseModalities;
    } else if (this.supportsImageGeneration && !isImagen && !options?.responseMimeType) {
      generationConfig.responseModalities = ["TEXT", "IMAGE"];
      const imageConfig: GeminiImageConfig = {};
      if (this.imageGenerationConfig?.defaultAspectRatio) {
        imageConfig.aspectRatio = this.imageGenerationConfig.defaultAspectRatio;
      }
      if (this.imageGenerationConfig?.defaultResolution) {
        imageConfig.imageSize = this.imageGenerationConfig.defaultResolution;
      }
      if (Object.keys(imageConfig).length > 0) {
        generationConfig.imageConfig = imageConfig;
      }
    }
    if (options?.imageConfig) {
      generationConfig.imageConfig = {
        ...(generationConfig.imageConfig ?? {}),
        ...options.imageConfig
      };
    }

    const body: GeminiGenerateContentRequest = {
      contents: contents.length > 0 ? contents : [{ role: "user", parts: [{ text: "" }] }],
      ...(systemInstruction ? { systemInstruction } : {}),
      ...(tools ? { tools } : {}),
      ...(toolConfig ? { toolConfig } : {}),
      ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {})
    };

    return { body, codec };
  }

  private async executeFetch(
    action: "generateContent" | "streamGenerateContent",
    body: GeminiGenerateContentRequest,
    signal?: AbortSignal
  ): Promise<Response> {
    const url = buildGeminiEndpointUrl({
      baseUrl: this.baseUrl,
      model: this.model,
      action,
      apiVersion: this.apiVersion,
      sse: action === "streamGenerateContent"
    });
    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: action === "streamGenerateContent" ? "text/event-stream, application/json" : "application/json",
      ...(this.extraHeaders ?? {})
    };
    const serialized = JSON.stringify(body);

    const doSend = (authHeaders: Record<string, string>) =>
      this.fetchImpl(url, {
        method: "POST",
        headers: {
          ...baseHeaders,
          ...authHeaders
        },
        body: serialized,
        ...(signal ? { signal } : {})
      });

    let res = await doSend({ "x-goog-api-key": this.apiKey });

    // 非中控直连且配置自定义 baseUrl 时，若代理拒绝 x-goog-api-key（非中控令牌错误），回退 Bearer 鉴权重试一次
    if (
      !res.ok &&
      (res.status === 401 || res.status === 403) &&
      !this.viaControlPlaneGateway &&
      Boolean(this.baseUrl)
    ) {
      const errText = await res.clone().text().catch(() => "");
      if (!isExpiredLlmGatewayTokenErrorText(errText)) {
        res = await doSend({ Authorization: `Bearer ${this.apiKey}` });
      }
    }

    if (!res.ok) {
      const rawText = await res.text().catch(() => "");
      throw parseGeminiErrorPayload(rawText, res.status, res.headers.get("retry-after"));
    }
    return res;
  }

  private parseCandidatePartsToChunk(
    resp: GeminiGenerateContentResponse,
    codec: GeminiToolNameCodec,
    toolSeqRef: { value: number }
  ): {
    contentBlocks: Array<Record<string, unknown>>;
    rawParts: GeminiPart[];
    toolCallChunks: Array<{ name?: string; args?: string; id?: string; index?: number; type?: "tool_call_chunk" }>;
    textDelta: string;
    finishReason?: string;
    modelVersion?: string;
  } {
    const candidate = resp.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    const contentBlocks: Array<Record<string, unknown>> = [];
    const rawParts: GeminiPart[] = [];
    const toolCallChunks: Array<{
      name?: string;
      args?: string;
      id?: string;
      index?: number;
      type?: "tool_call_chunk";
    }> = [];
    const textPieces: string[] = [];

    for (const part of parts) {
      if (!part || typeof part !== "object") continue;

      if (part.thought === true) {
        const thoughtText = typeof part.text === "string" ? part.text : "";
        contentBlocks.push({
          type: "thinking",
          thinking: thoughtText,
          ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {})
        });
        rawParts.push({ ...part });
        continue;
      }

      if (typeof part.text === "string") {
        if (part.text.length > 0) {
          contentBlocks.push({ type: "text", text: part.text });
          textPieces.push(part.text);
        }
        rawParts.push({ ...part });
        continue;
      }

      if (part.inlineData && typeof part.inlineData.data === "string") {
        contentBlocks.push({
          type: "image",
          mimeType: part.inlineData.mimeType || "image/png",
          data: part.inlineData.data
        });
        rawParts.push({ ...part });
        continue;
      }

      if (part.functionCall && typeof part.functionCall.name === "string") {
        const decodedName = codec.decode(part.functionCall.name);
        const callId =
          typeof part.functionCall.id === "string" && part.functionCall.id.trim()
            ? part.functionCall.id.trim()
            : `gemini_tc_${toolSeqRef.value}_${createId("fc")}`;
        const idx = toolSeqRef.value;
        toolSeqRef.value += 1;
        toolCallChunks.push({
          name: decodedName,
          args: JSON.stringify(part.functionCall.args ?? {}),
          id: callId,
          index: idx,
          type: "tool_call_chunk"
        });
        rawParts.push({
          ...part,
          functionCall: {
            ...part.functionCall,
            id: callId,
            name: decodedName
          }
        });
        continue;
      }

      // 保留仅包含 thoughtSignature 等元数据的分片以便无损回放
      if (part.thoughtSignature) {
        rawParts.push({ ...part });
      }
    }

    return {
      contentBlocks,
      rawParts,
      toolCallChunks,
      textDelta: textPieces.join(""),
      finishReason: candidate?.finishReason,
      modelVersion: resp.modelVersion
    };
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: GeminiChatModelCallOptions,
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const { body, codec } = this.buildRequestBody(messages, options);
    const response = await this.executeFetch("streamGenerateContent", body, options?.signal);

    const toolSeqRef = { value: 0 };
    let latestUsageMeta: GeminiUsageMetadata | undefined;
    let latestPromptFeedback: GeminiGenerateContentResponse["promptFeedback"] | undefined;
    let lastFinishReason: string | undefined;
    let lastModelVersion: string | undefined;
    let responseId: string | undefined;
    let emittedAny = false;

    for await (const item of parseGeminiResponseStream(response)) {
      if (item.error) {
        throw new GeminiApiError(
          item.error.message || "Google Gemini stream error",
          {
            status: typeof item.error.code === "number" ? item.error.code : undefined,
            code: item.error.status
          }
        );
      }
      const blockedError = extractGeminiPromptBlockedError(item);
      if (blockedError) {
        throw blockedError;
      }
      const candidateFailureError = extractGeminiCandidateFailureError(item);
      if (candidateFailureError) {
        throw candidateFailureError;
      }
      if (item.promptFeedback) {
        latestPromptFeedback = item.promptFeedback;
      }
      if (item.responseId) responseId = item.responseId;
      if (item.usageMetadata) {
        latestUsageMeta = item.usageMetadata;
      }

      const parsed = this.parseCandidatePartsToChunk(item, codec, toolSeqRef);
      if (parsed.finishReason) lastFinishReason = parsed.finishReason;
      if (parsed.modelVersion) lastModelVersion = parsed.modelVersion;

      const truncatedError = extractGeminiLengthTruncatedError(item);
      if (truncatedError) {
        // 输出超限帧：先发射已生成的可读文本/思考内容（剥离所有工具调用），再抛出不可重试截断异常，绝不执行工具。
        if (parsed.contentBlocks.length > 0) {
          const safeRawParts = parsed.rawParts.filter((part) => !part.functionCall);
          const partialMsg = new AIMessageChunk({
            ...(responseId ? { id: responseId } : {}),
            content: parsed.contentBlocks as MessageContent,
            tool_call_chunks: [],
            additional_kwargs:
              safeRawParts.length > 0 ? { [GEMINI_PARTS_KWARG_KEY]: safeRawParts } : {},
            response_metadata: {
              ...(lastModelVersion ? { model_name: lastModelVersion } : {}),
              ...(latestPromptFeedback ? { promptFeedback: latestPromptFeedback } : {})
            }
          });
          const partialChunk = new ChatGenerationChunk({
            text: parsed.textDelta,
            message: partialMsg
          });
          emittedAny = true;
          await runManager?.handleLLMNewToken(
            parsed.textDelta,
            undefined,
            undefined,
            undefined,
            undefined,
            { chunk: partialChunk }
          );
          yield partialChunk;
        }
        throw truncatedError;
      }

      if (
        parsed.contentBlocks.length === 0 &&
        parsed.toolCallChunks.length === 0 &&
        parsed.rawParts.length === 0 &&
        !parsed.finishReason
      ) {
        continue;
      }

      const message = new AIMessageChunk({
        ...(responseId ? { id: responseId } : {}),
        content: parsed.contentBlocks.length > 0 ? (parsed.contentBlocks as MessageContent) : "",
        tool_call_chunks: parsed.toolCallChunks,
        additional_kwargs:
          parsed.rawParts.length > 0 ? { [GEMINI_PARTS_KWARG_KEY]: parsed.rawParts } : {},
        response_metadata: {
          ...(lastModelVersion ? { model_name: lastModelVersion } : {}),
          ...(parsed.finishReason ? { finish_reason: parsed.finishReason } : {}),
          ...(latestPromptFeedback ? { promptFeedback: latestPromptFeedback } : {})
        }
      });

      const genChunk = new ChatGenerationChunk({
        text: parsed.textDelta,
        message,
        generationInfo: parsed.finishReason ? { finish_reason: parsed.finishReason } : undefined
      });
      emittedAny = true;
      await runManager?.handleLLMNewToken(
        parsed.textDelta,
        undefined,
        undefined,
        undefined,
        undefined,
        { chunk: genChunk }
      );
      yield genChunk;
    }

    // Gemini 流式每帧携带累计 usageMetadata；仅在流尾单次发射标准化 usage_metadata 防止重复累计
    const finalUsage = latestUsageMeta ? toLangChainUsageMetadata(latestUsageMeta) : undefined;
    if (finalUsage || (!emittedAny && (lastFinishReason || latestPromptFeedback))) {
      const usageChunkMessage = new AIMessageChunk({
        ...(responseId ? { id: responseId } : {}),
        content: "",
        ...(finalUsage ? { usage_metadata: finalUsage } : {}),
        response_metadata: {
          ...(lastModelVersion ? { model_name: lastModelVersion } : {}),
          ...(lastFinishReason ? { finish_reason: lastFinishReason } : {}),
          ...(latestUsageMeta ? { usageMetadata: latestUsageMeta } : {}),
          ...(latestPromptFeedback ? { promptFeedback: latestPromptFeedback } : {})
        }
      });
      const usageChunk = new ChatGenerationChunk({
        text: "",
        message: usageChunkMessage,
        generationInfo: lastFinishReason ? { finish_reason: lastFinishReason } : undefined
      });
      await runManager?.handleLLMNewToken(
        "",
        undefined,
        undefined,
        undefined,
        undefined,
        { chunk: usageChunk }
      );
      yield usageChunk;
    }
  }

  async _generate(
    messages: BaseMessage[],
    options: GeminiChatModelCallOptions,
    runManager?: CallbackManagerForLLMRun
  ): Promise<ChatResult> {
    if (this.streaming) {
      let aggregatedChunk: AIMessageChunk | undefined;
      const allRawParts: GeminiPart[] = [];
      let latestUsageMeta: GeminiUsageMetadata | undefined;
      let latestPromptFeedback: GeminiGenerateContentResponse["promptFeedback"] | undefined;
      let finishReason: string | undefined;
      let modelVersion: string | undefined;

      for await (const chunk of this._streamResponseChunks(messages, options, runManager)) {
        const msg = chunk.message as AIMessageChunk;
        const kw = (msg.additional_kwargs ?? {}) as Record<string, unknown>;
        const parts = kw[GEMINI_PARTS_KWARG_KEY];
        if (Array.isArray(parts)) {
          allRawParts.push(...(parts as GeminiPart[]));
        }
        const rm = (msg.response_metadata ?? {}) as Record<string, unknown>;
        if (rm.usageMetadata && typeof rm.usageMetadata === "object") {
          latestUsageMeta = rm.usageMetadata as GeminiUsageMetadata;
        }
        if (rm.promptFeedback && typeof rm.promptFeedback === "object") {
          latestPromptFeedback = rm.promptFeedback as GeminiGenerateContentResponse["promptFeedback"];
        }
        if (typeof rm.finish_reason === "string") {
          finishReason = rm.finish_reason;
        }
        if (typeof rm.model_name === "string") {
          modelVersion = rm.model_name;
        }
        aggregatedChunk = aggregatedChunk ? aggregatedChunk.concat(msg) : msg;
      }

      const finalMsg = new AIMessage({
        ...(aggregatedChunk?.id ? { id: aggregatedChunk.id } : {}),
        content: aggregatedChunk?.content ?? "",
        tool_calls: aggregatedChunk?.tool_calls ?? [],
        additional_kwargs:
          allRawParts.length > 0 ? { [GEMINI_PARTS_KWARG_KEY]: allRawParts } : {},
        ...(aggregatedChunk?.usage_metadata
          ? { usage_metadata: aggregatedChunk.usage_metadata }
          : {}),
        response_metadata: {
          ...(modelVersion ? { model_name: modelVersion } : {}),
          ...(finishReason ? { finish_reason: finishReason } : {}),
          ...(latestUsageMeta ? { usageMetadata: latestUsageMeta } : {}),
          ...(latestPromptFeedback ? { promptFeedback: latestPromptFeedback } : {})
        }
      });

      const generation: ChatGeneration = {
        text: typeof finalMsg.content === "string"
          ? finalMsg.content
          : Array.isArray(finalMsg.content)
            ? finalMsg.content
                .map((p) =>
                  typeof p === "string"
                    ? p
                    : p && typeof p === "object" && (p as { type?: unknown }).type === "text"
                      ? String((p as { text?: unknown }).text ?? "")
                      : ""
                )
                .join("")
            : "",
        message: finalMsg,
        generationInfo: finishReason ? { finish_reason: finishReason } : undefined
      };
      return { generations: [generation] };
    }

    const { body, codec } = this.buildRequestBody(messages, options);
    const response = await this.executeFetch("generateContent", body, options?.signal);
    const payload = (await response.json()) as GeminiGenerateContentResponse;
    if (payload.error) {
      throw new GeminiApiError(
        payload.error.message || "Google Gemini generateContent error",
        {
          status: typeof payload.error.code === "number" ? payload.error.code : undefined,
          code: payload.error.status
        }
      );
    }
    const blockedError = extractGeminiPromptBlockedError(payload);
    if (blockedError) {
      throw blockedError;
    }
    const candidateFailureError = extractGeminiCandidateFailureError(payload);
    if (candidateFailureError) {
      throw candidateFailureError;
    }
    const truncatedError = extractGeminiLengthTruncatedError(payload);
    if (truncatedError) {
      throw truncatedError;
    }

    const toolSeqRef = { value: 0 };
    const parsed = this.parseCandidatePartsToChunk(payload, codec, toolSeqRef);
    const toolCalls = parsed.toolCallChunks.map((tc) => {
      let args: Record<string, unknown> = {};
      if (tc.args) {
        try {
          args = JSON.parse(tc.args) as Record<string, unknown>;
        } catch {
          args = {};
        }
      }
      return {
        id: tc.id ?? createId("fc"),
        name: tc.name ?? "tool",
        args,
        type: "tool_call" as const
      };
    });
    const usageMetadata = payload.usageMetadata
      ? toLangChainUsageMetadata(payload.usageMetadata)
      : undefined;

    const aiMessage = new AIMessage({
      ...(payload.responseId ? { id: payload.responseId } : {}),
      content: parsed.contentBlocks.length > 0 ? (parsed.contentBlocks as MessageContent) : "",
      tool_calls: toolCalls,
      additional_kwargs:
        parsed.rawParts.length > 0 ? { [GEMINI_PARTS_KWARG_KEY]: parsed.rawParts } : {},
      ...(usageMetadata ? { usage_metadata: usageMetadata } : {}),
      response_metadata: {
        ...(payload.modelVersion ? { model_name: payload.modelVersion } : {}),
        ...(parsed.finishReason ? { finish_reason: parsed.finishReason } : {}),
        ...(payload.usageMetadata ? { usageMetadata: payload.usageMetadata } : {}),
        ...(payload.promptFeedback ? { promptFeedback: payload.promptFeedback } : {})
      }
    });

    return {
      generations: [
        {
          text: parsed.textDelta,
          message: aiMessage,
          generationInfo: parsed.finishReason ? { finish_reason: parsed.finishReason } : undefined
        }
      ]
    };
  }
}
