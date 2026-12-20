import type { LlmProviderId } from "@tracking-harness/protocol";

export interface ExtractedTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningTokens: number;
}

export interface SseStreamError {
  code: string;
  message: string;
}

function normalizeSseErrorCode(raw?: unknown): string {
  if (typeof raw !== "string" && typeof raw !== "number") {
    return "UPSTREAM_SSE_ERROR";
  }
  const cleaned = String(raw)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned ? `UPSTREAM_SSE_${cleaned}` : "UPSTREAM_SSE_ERROR";
}

/**
 * 从 SSE data JSON 负载中识别流内嵌错误帧（OpenAI/第三方代理 `{"error":...}`、
 * Responses API `response.failed`、Anthropic `{"type":"error","error":...}` 等）。
 * @author ding.shichen
 */
export function extractSseErrorFromJsonObject(obj: unknown): SseStreamError | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;

  let errObj: Record<string, unknown> | null = null;
  if (rec.error && typeof rec.error === "object") {
    errObj = rec.error as Record<string, unknown>;
  } else if (
    rec.type === "response.failed" &&
    rec.response &&
    typeof rec.response === "object"
  ) {
    const respErr = (rec.response as Record<string, unknown>).error;
    if (respErr && typeof respErr === "object") {
      errObj = respErr as Record<string, unknown>;
    } else {
      return {
        code: "UPSTREAM_SSE_RESPONSE_FAILED",
        message: "Upstream response.failed"
      };
    }
  } else if (typeof rec.error === "string" && rec.error.trim()) {
    return {
      code: "UPSTREAM_SSE_ERROR",
      message: rec.error.trim().slice(0, 500)
    };
  }

  if (!errObj) return null;
  const rawCode = errObj.code ?? errObj.type ?? errObj.status;
  const message =
    typeof errObj.message === "string" && errObj.message.trim()
      ? errObj.message.trim().slice(0, 500)
      : "Upstream SSE error";
  return {
    code: normalizeSseErrorCode(rawCode),
    message
  };
}

function asNonNegInt(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
}

/**
 * 从单条 JSON 负载（非流式响应或流式 SSE/JSON 数组中的一条对象）提取 token 用量增量/汇总。
 * @author ding.shichen
 */
export function extractUsageFromJsonObject(
  providerType: LlmProviderId,
  obj: unknown
): Partial<ExtractedTokenUsage> | null {
  if (!obj || typeof obj !== "object") return null;

  if (providerType === "google-genai" && Array.isArray(obj)) {
    let best: Partial<ExtractedTokenUsage> | null = null;
    for (const item of obj) {
      const extracted = extractUsageFromJsonObject(providerType, item);
      if (!extracted) continue;
      if (!best) {
        best = { ...extracted };
        continue;
      }
      best.inputTokens = Math.max(best.inputTokens ?? 0, extracted.inputTokens ?? 0);
      best.outputTokens = Math.max(best.outputTokens ?? 0, extracted.outputTokens ?? 0);
      best.cachedInputTokens = Math.max(best.cachedInputTokens ?? 0, extracted.cachedInputTokens ?? 0);
      best.cacheCreationInputTokens = 0;
      best.reasoningTokens = Math.max(best.reasoningTokens ?? 0, extracted.reasoningTokens ?? 0);
    }
    return best;
  }

  const rec = obj as Record<string, unknown>;

  if (providerType === "anthropic") {
    // message_start: { type: "message_start", message: { usage: { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } } }
    if (rec.type === "message_start" && rec.message && typeof rec.message === "object") {
      const u = (rec.message as Record<string, unknown>).usage;
      if (u && typeof u === "object") {
        const usage = u as Record<string, unknown>;
        const cacheRead = asNonNegInt(usage.cache_read_input_tokens);
        const cacheCreation = asNonNegInt(usage.cache_creation_input_tokens);
        return {
          inputTokens: asNonNegInt(usage.input_tokens) + cacheRead + cacheCreation,
          outputTokens: asNonNegInt(usage.output_tokens),
          cachedInputTokens: cacheRead,
          cacheCreationInputTokens: cacheCreation
        };
      }
    }
    // message_delta: { type: "message_delta", usage: { output_tokens, [input_tokens, cache_read_input_tokens, cache_creation_input_tokens] } }
    if (rec.type === "message_delta" && rec.usage && typeof rec.usage === "object") {
      const usage = rec.usage as Record<string, unknown>;
      const hasInput = usage.input_tokens !== undefined;
      const hasCacheRead = usage.cache_read_input_tokens !== undefined;
      const hasCacheCreation = usage.cache_creation_input_tokens !== undefined;
      const cacheRead = asNonNegInt(usage.cache_read_input_tokens);
      const cacheCreation = asNonNegInt(usage.cache_creation_input_tokens);
      return {
        outputTokens: asNonNegInt(usage.output_tokens),
        ...(hasInput || hasCacheRead || hasCacheCreation
          ? { inputTokens: asNonNegInt(usage.input_tokens) + cacheRead + cacheCreation }
          : {}),
        ...(hasCacheRead ? { cachedInputTokens: cacheRead } : {}),
        ...(hasCacheCreation ? { cacheCreationInputTokens: cacheCreation } : {})
      };
    }
    // 非流式 Anthropic 响应: { usage: { input_tokens, output_tokens, ... } }
    if (rec.usage && typeof rec.usage === "object") {
      const usage = rec.usage as Record<string, unknown>;
      const cacheRead = asNonNegInt(usage.cache_read_input_tokens);
      const cacheCreation = asNonNegInt(usage.cache_creation_input_tokens);
      return {
        inputTokens: asNonNegInt(usage.input_tokens) + cacheRead + cacheCreation,
        outputTokens: asNonNegInt(usage.output_tokens),
        cachedInputTokens: cacheRead,
        cacheCreationInputTokens: cacheCreation
      };
    }
    return null;
  }

  if (providerType === "google-genai") {
    const meta = (rec.usageMetadata ??
      (rec.response && typeof rec.response === "object"
        ? (rec.response as Record<string, unknown>).usageMetadata
        : undefined)) as Record<string, unknown> | undefined;
    if (!meta || typeof meta !== "object") return null;
    const inputTokens =
      asNonNegInt(meta.promptTokenCount) + asNonNegInt(meta.toolUsePromptTokenCount);
    const candidates = asNonNegInt(meta.candidatesTokenCount);
    const thoughts = asNonNegInt(meta.thoughtsTokenCount);
    const rawTotal = asNonNegInt(meta.totalTokenCount);
    // 官方 Gemini candidatesTokenCount 不含 thoughtsTokenCount；若兼容代理已提前合并进总计则避免重复累加
    const alreadyMerged =
      thoughts > 0 &&
      rawTotal > 0 &&
      inputTokens + candidates + thoughts > rawTotal &&
      inputTokens + candidates <= rawTotal;
    return {
      inputTokens,
      outputTokens: alreadyMerged ? candidates : candidates + thoughts,
      cachedInputTokens: asNonNegInt(meta.cachedContentTokenCount),
      cacheCreationInputTokens: 0,
      reasoningTokens: thoughts
    };
  }

  // OpenAI / DeepSeek (Chat Completions & Responses API)
  const rawUsage =
    (rec.usage as Record<string, unknown> | undefined) ??
    (rec.response && typeof rec.response === "object"
      ? ((rec.response as Record<string, unknown>).usage as Record<string, unknown> | undefined)
      : undefined);

  if (rawUsage && typeof rawUsage === "object") {
    const inputDetails = (rawUsage.prompt_tokens_details ??
      rawUsage.input_tokens_details ??
      {}) as Record<string, unknown>;
    const outputDetails = (rawUsage.completion_tokens_details ??
      rawUsage.output_tokens_details ??
      {}) as Record<string, unknown>;
    const inputTokens =
      asNonNegInt(rawUsage.prompt_tokens) || asNonNegInt(rawUsage.input_tokens);
    const outputTokens =
      asNonNegInt(rawUsage.completion_tokens) || asNonNegInt(rawUsage.output_tokens);
    return {
      inputTokens,
      outputTokens,
      cachedInputTokens:
        asNonNegInt(inputDetails.cached_tokens) || asNonNegInt(rawUsage.prompt_cache_hit_tokens),
      cacheCreationInputTokens:
        asNonNegInt(inputDetails.cache_write_tokens) ||
        asNonNegInt(inputDetails.cache_creation_input_tokens),
      reasoningTokens: asNonNegInt(outputDetails.reasoning_tokens)
    };
  }

  return null;
}

/**
 * 增量解析流式 SSE 响应块中的 token 用量，在流结束时输出精确累计结果。
 * @author ding.shichen
 */
export class SseUsageAccumulator {
  private buffer = "";
  private inputTokens = 0;
  private outputTokens = 0;
  private cachedInputTokens = 0;
  private cacheCreationInputTokens = 0;
  private reasoningTokens = 0;
  private streamError: SseStreamError | null = null;

  constructor(private readonly providerType: LlmProviderId) {}

  feed(chunk: Uint8Array | string): void {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    this.buffer += text;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      this.processLine(line);
    }
  }

  finish(): ExtractedTokenUsage {
    if (this.buffer.trim()) {
      this.processLine(this.buffer);
      this.buffer = "";
    }
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cachedInputTokens: this.cachedInputTokens,
      cacheCreationInputTokens: this.cacheCreationInputTokens,
      reasoningTokens: this.reasoningTokens
    };
  }

  getStreamError(): SseStreamError | null {
    return this.streamError;
  }

  private processLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const parsed = JSON.parse(payload);
      const sseErr = extractSseErrorFromJsonObject(parsed);
      if (sseErr) {
        this.streamError = sseErr;
      }
      const u = extractUsageFromJsonObject(this.providerType, parsed);
      if (!u) return;
      if (u.inputTokens !== undefined && u.inputTokens > 0) {
        this.inputTokens = Math.max(this.inputTokens, u.inputTokens);
      }
      if (u.outputTokens !== undefined && u.outputTokens > 0) {
        this.outputTokens = Math.max(this.outputTokens, u.outputTokens);
      }
      if (u.cachedInputTokens !== undefined && u.cachedInputTokens > 0) {
        this.cachedInputTokens = Math.max(this.cachedInputTokens, u.cachedInputTokens);
      }
      if (u.cacheCreationInputTokens !== undefined && u.cacheCreationInputTokens > 0) {
        this.cacheCreationInputTokens = Math.max(
          this.cacheCreationInputTokens,
          u.cacheCreationInputTokens
        );
      }
      if (u.reasoningTokens !== undefined && u.reasoningTokens > 0) {
        this.reasoningTokens = Math.max(this.reasoningTokens, u.reasoningTokens);
      }
    } catch {
      // 忽略非 JSON 或分片无效 SSE 行
    }
  }
}

/**
 * 增量解析 Google Gemini 非 SSE 分块 JSON 数组流（`[{...},\n{...}]`）中的 token 用量与内嵌错误帧。
 * @author ding.shichen
 */
export class GeminiJsonStreamUsageAccumulator {
  private jsonDepth = 0;
  private inString = false;
  private escaped = false;
  private objBuffer = "";
  private inputTokens = 0;
  private outputTokens = 0;
  private cachedInputTokens = 0;
  private reasoningTokens = 0;
  private streamError: SseStreamError | null = null;

  feed(chunk: Uint8Array | string): void {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!;
      if (this.jsonDepth === 0) {
        if (ch === "{") {
          this.jsonDepth = 1;
          this.inString = false;
          this.escaped = false;
          this.objBuffer = "{";
        }
        continue;
      }
      this.objBuffer += ch;
      if (this.inString) {
        if (this.escaped) {
          this.escaped = false;
        } else if (ch === "\\") {
          this.escaped = true;
        } else if (ch === '"') {
          this.inString = false;
        }
        continue;
      }
      if (ch === '"') {
        this.inString = true;
      } else if (ch === "{") {
        this.jsonDepth += 1;
      } else if (ch === "}") {
        this.jsonDepth -= 1;
        if (this.jsonDepth === 0) {
          this.processObject(this.objBuffer);
          this.objBuffer = "";
        }
      }
    }
  }

  finish(): ExtractedTokenUsage {
    if (this.jsonDepth === 0 && this.objBuffer.trim()) {
      this.processObject(this.objBuffer);
      this.objBuffer = "";
    }
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cachedInputTokens: this.cachedInputTokens,
      cacheCreationInputTokens: 0,
      reasoningTokens: this.reasoningTokens
    };
  }

  getStreamError(): SseStreamError | null {
    return this.streamError;
  }

  private processObject(rawJson: string): void {
    try {
      const parsed = JSON.parse(rawJson);
      const sseErr = extractSseErrorFromJsonObject(parsed);
      if (sseErr) {
        this.streamError = sseErr;
      }
      const u = extractUsageFromJsonObject("google-genai", parsed);
      if (!u) return;
      if (u.inputTokens !== undefined && u.inputTokens > 0) {
        this.inputTokens = Math.max(this.inputTokens, u.inputTokens);
      }
      if (u.outputTokens !== undefined && u.outputTokens > 0) {
        this.outputTokens = Math.max(this.outputTokens, u.outputTokens);
      }
      if (u.cachedInputTokens !== undefined && u.cachedInputTokens > 0) {
        this.cachedInputTokens = Math.max(this.cachedInputTokens, u.cachedInputTokens);
      }
      if (u.reasoningTokens !== undefined && u.reasoningTokens > 0) {
        this.reasoningTokens = Math.max(this.reasoningTokens, u.reasoningTokens);
      }
    } catch {
      // 忽略损坏对象片段
    }
  }
}
