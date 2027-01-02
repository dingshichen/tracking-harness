import { AsyncLocalStorage } from "node:async_hooks";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatDeepSeek } from "@langchain/deepseek";
import {
  ChatOpenAICompletions,
  ChatOpenAIResponses,
  type ChatOpenAIFields
} from "@langchain/openai";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseMessage } from "@langchain/core/messages";
import type { ChatGenerationChunk, ChatResult } from "@langchain/core/outputs";
import {
  fallbackReasoningEffortToSupported,
  isGemini3ProWithoutMediumModel,
  normalizeModalities,
  normalizeReasoningEffortWireMap,
  pickDefaultReasoningEffort,
  REASONING_EFFORTS,
  resolveModelInputModalities,
  resolveModelOutputModalities,
  resolveModelSupportedReasoningEfforts,
  sortUniqueReasoningEfforts,
  type DiscoveredModel,
  type LlmProviderId,
  type ModelConfig,
  type ReasoningEffort,
  type ReasoningEffortWireMap
} from "@tracking-harness/protocol";
import { DeterministicMockChatModel } from "./mock-model.js";
import { GeminiChatModel, isGemini25Pro } from "./gemini-chat-model.js";
import { isImagenModel } from "./gemini-image-generator.js";
import { GlmChatCompletions } from "./glm-tool-names.js";
import { patchOpenAICompletionsMultimodalContent } from "./openai-completions-multimodal.js";
import { patchOpenAIResponsesMultimodalContent } from "./openai-responses-multimodal.js";
import type { GatewayTokenResolver } from "../utils/gateway-token.js";
import {
  createResilientGatewayFetch,
  isRetryableGatewayError,
  sleepWithAbort
} from "../utils/resilient-gateway-fetch.js";
import { estimateTextTokens, extractTextContent } from "../utils/tokens.js";

/** 模型首包前遇到瞬时过载或网关抖动时的退避参数，测试可以替换等待和随机数。 */
export interface TransientModelRetryOptions {
  /** 最大重试次数（不含首次尝试），默认 4 次（中控网关模式默认 6 次）。 */
  maxRetries?: number;
  /** 初始退避毫秒数，默认 600ms。 */
  initialDelayMs?: number;
  /** 单次最大退避毫秒数，默认 5000ms。 */
  maxDelayMs?: number;
  /** 累计等待时间上限毫秒数，默认 20000ms。 */
  maxTotalWaitMs?: number;
  /** 抖动比例（0~1），默认 0.2。 */
  jitterRatio?: number;
  /** 自定义 sleep 实现（测试注入）。 */
  sleepImpl?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  /** 自定义随机数函数（测试注入）。 */
  randomImpl?: () => number;
}

/** 创建模型时可替换的环境读取、网络实现、网关重试和动态令牌。 */
export interface ModelFactoryOptions {
  envLookup?: (key: string) => string | undefined;
  mockModelFactory?: (config: ModelConfig) => BaseChatModel;
  fetchImpl?: typeof fetch;
  /** 经中控网关调用时启用首包前瞬时网络/502/503/504 退避重试。 */
  gatewayRetry?: boolean;
  /** 透传给上游模型 SDK（例如中控 LLM 网关需要的会话/调用来源上下文头）。 */
  extraHeaders?: Record<string, string>;
  /** 模型流式/非流式首包前瞬时过载与限流重试配置（主要用于测试注入或覆盖默认退避参数）。 */
  transientRetry?: TransientModelRetryOptions;
  /** 中控网关模式下的动态短期执行令牌解析器（长回合自动续期 + 401 无感刷新重放）。 */
  resolveGatewayToken?: GatewayTokenResolver;
  /** OpenAI / OpenAI Responses 官方端点用于提升多轮缓存路由亲和度的稳定会话键（第三方代理不自动注入）。 */
  promptCacheKey?: string;
}

/**
 * 判断 OpenAI 协议目标地址是否为 Google Gemini 官方 OpenAI 兼容端点（`generativelanguage.googleapis.com`）。
 * @author ding.shichen
 */
export function isGoogleOpenAICompatibleEndpoint(baseUrl?: string | null): boolean {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.hostname.toLowerCase() === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

function isGeminiModelIdentifier(model: string): boolean {
  const cleaned = model
    .trim()
    .replace(/^models\//i, "")
    .replace(/^[^/]+\//, "");
  return /^gemini-/i.test(cleaned);
}

/**
 * 判断 Gemini 模型在 Google OpenAI 兼容端点下是否支持 `reasoning_effort: "none"` 显式关闭思考：
 * Gemini 2.5 非 Pro 系列（如 `gemini-2.5-flash` / `gemini-2.5-flash-lite`）支持 `"none"`；
 * Gemini 2.5 Pro 与 Gemini 3+ 均不支持完全关闭思考（传 `"none"` 会返回 400）。
 *
 * @author ding.shichen
 */
function supportsGeminiOpenAINoneReasoningEffort(model: string): boolean {
  const cleaned = model
    .trim()
    .replace(/^models\//i, "")
    .replace(/^[^/]+\//, "");
  if (!/^gemini-2\.5-/i.test(cleaned)) {
    return false;
  }
  return !/^gemini-2\.5-pro(?:$|[-_.])/i.test(cleaned);
}

/**
 * 判断 OpenAI 协议目标地址是否为官方 OpenAI 端点（未自定义 baseUrl 或指向 api.openai.com）。
 * 仅对官方端点下发 `prompt_cache_key`，防止第三方兼容网关（GLM/vLLM/Ollama 等）因未知字段返回 400。
 * @author ding.shichen
 */
export function isOfficialOpenAIEndpoint(baseUrl?: string | null): boolean {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

/**
 * 为指定会话生成稳定的 OpenAI `prompt_cache_key`（最长 64 字符）。
 * @author ding.shichen
 */
export function buildOpenAIPromptCacheKey(sessionId?: string | null): string | undefined {
  const cleaned = sessionId?.trim();
  if (!cleaned) return undefined;
  return `th:${cleaned.slice(0, 60)}`;
}

/** 向供应商列举模型时需要的协议类型和连接信息。 */
export interface FetchProviderModelsInput {
  type: LlmProviderId;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
}

const OPENAI_HIGH_ONLY_MODEL_RE = /^(?:[^/]+\/)?(?:o[134](?:$|[-_.])|gpt-5-nano(?:$|[-_.]))/i;
const OPENAI_FIRST_PARTY_MODEL_RE = /^(?:[^/]+\/)?(?:gpt-|o[134](?:$|[-_.])|chatgpt-|codex)/i;
const OPENAI_MAX_COMPLETION_TOKENS_MODEL_RE = /^(?:[^/]+\/)?(?:o\d|gpt-[56](?!-chat))(?:$|[-_.])/i;
const OPENAI_LEGACY_MAX_TOKENS_FAMILY_RE = /(?:^|\/)(?:deepseek|glm)-/i;
const OPENAI_VERSIONED_BASE_RE = /\/v\d+(?:beta)?(?:\/openai)?$/i;
const LEGACY_DEEPSEEK_FIXED_REASONER_RE = /(?:^|\/)deepseek-(?:reasoner|r1)(?:$|[-_.])/i;

const ANTHROPIC_ADAPTIVE_ONLY_MODEL_RE =
  /(?:^|\/)claude-(?:opus-4[.-][78]|opus-[5-9]|sonnet-[5-9]|fable-5|mythos-(?:5|preview))(?:$|[-_.])/i;
const ANTHROPIC_ALWAYS_ON_THINKING_MODEL_RE =
  /(?:^|\/)claude-(?:fable-5|mythos-5[.-]2)(?:$|[-_.])/i;
const ANTHROPIC_ADAPTIVE_SUPPORTED_MODEL_RE =
  /(?:^|\/)claude-(?:opus|sonnet)-4[.-]6(?:$|[-_.])/i;
const MAX_GEMINI_MODEL_DISCOVERY_PAGES = 50;

const anthropicErrorToolUseIdsSlot = new AsyncLocalStorage<ReadonlySet<string>>();

function collectErrorToolCallIds(messages: readonly BaseMessage[]): Set<string> {
  const errorIds = new Set<string>();
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const type =
      typeof (msg as { getType?: () => string }).getType === "function"
        ? (msg as { getType: () => string }).getType()
        : typeof (msg as { _getType?: () => string })._getType === "function"
          ? (msg as { _getType: () => string })._getType()
          : (msg as { type?: string }).type;
    if (type !== "tool") continue;
    const rec = msg as unknown as { status?: unknown; tool_call_id?: unknown };
    if (rec.status === "error" && typeof rec.tool_call_id === "string" && rec.tool_call_id) {
      errorIds.add(rec.tool_call_id);
    }
  }
  return errorIds;
}

function attachAnthropicToolResultErrors<T extends { messages?: unknown }>(
  request: T,
  errorToolUseIds: ReadonlySet<string> | undefined
): T {
  if (!errorToolUseIds || errorToolUseIds.size === 0 || !request || !Array.isArray(request.messages)) {
    return request;
  }
  let messagesChanged = false;
  const nextMessages = request.messages.map((msg) => {
    if (!msg || typeof msg !== "object") return msg;
    const rec = msg as { role?: unknown; content?: unknown };
    if (rec.role !== "user" || !Array.isArray(rec.content)) return msg;
    let contentChanged = false;
    const nextContent = rec.content.map((block) => {
      if (!block || typeof block !== "object") return block;
      const b = block as Record<string, unknown>;
      if (
        b.type === "tool_result" &&
        typeof b.tool_use_id === "string" &&
        errorToolUseIds.has(b.tool_use_id) &&
        b.is_error === undefined
      ) {
        contentChanged = true;
        return {
          ...b,
          is_error: true
        };
      }
      return block;
    });
    if (!contentChanged) return msg;
    messagesChanged = true;
    return {
      ...rec,
      content: nextContent
    };
  });
  return messagesChanged ? { ...request, messages: nextMessages } : request;
}

async function* runAsyncGeneratorWithAnthropicErrorIds<T>(
  errorIds: ReadonlySet<string>,
  factory: () => AsyncGenerator<T>
): AsyncGenerator<T> {
  const iterator = anthropicErrorToolUseIdsSlot.run(errorIds, factory);
  try {
    while (true) {
      const step = await anthropicErrorToolUseIdsSlot.run(errorIds, () => iterator.next());
      if (step.done) return;
      yield step.value;
    }
  } finally {
    await anthropicErrorToolUseIdsSlot.run(errorIds, () => iterator.return?.(undefined as never));
  }
}

/**
 * 为 `ChatAnthropic` 注入失败工具结果 `is_error: true` 透传补丁：
 * `@langchain/anthropic` 转换 `ToolMessage` 时会忽略 `status === "error"`，
 * 本补丁通过 `AsyncLocalStorage` 按调用期精确将对应 `tool_use_id` 的出站 `tool_result` 标记为 `is_error: true`，
 * 同时完整保留原始工具 ID、文本/多模态内容块与 `cache_control`。
 *
 * @author ding.shichen
 */
function patchAnthropicToolErrorResults<T extends ChatAnthropic>(model: T): T {
  const origStreamChunks = model._streamResponseChunks.bind(model);
  model._streamResponseChunks = function (
    messages: BaseMessage[],
    callOptions: T["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ) {
    const errorIds = collectErrorToolCallIds(messages);
    return runAsyncGeneratorWithAnthropicErrorIds(errorIds, () =>
      origStreamChunks(messages, callOptions, runManager)
    );
  };

  const origGenerate = model._generate.bind(model);
  model._generate = function (
    messages: BaseMessage[],
    callOptions: T["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ) {
    const errorIds = collectErrorToolCallIds(messages);
    return anthropicErrorToolUseIdsSlot.run(errorIds, () =>
      origGenerate(messages, callOptions, runManager)
    );
  };

  const modelInternal = model as unknown as {
    _streamChatModelEvents?: (
      messages: BaseMessage[],
      callOptions: T["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun
    ) => AsyncGenerator<unknown>;
    createStreamWithRetry?: (request: { messages?: unknown }, options?: unknown) => Promise<unknown>;
    completionWithRetry?: (request: { messages?: unknown }, options?: unknown) => Promise<unknown>;
  };

  if (typeof modelInternal._streamChatModelEvents === "function") {
    const origStreamEvents = modelInternal._streamChatModelEvents.bind(model);
    modelInternal._streamChatModelEvents = function (messages, callOptions, runManager) {
      const errorIds = collectErrorToolCallIds(messages);
      return runAsyncGeneratorWithAnthropicErrorIds(errorIds, () =>
        origStreamEvents(messages, callOptions, runManager)
      );
    };
  }

  if (typeof modelInternal.createStreamWithRetry === "function") {
    const origCreateStream = modelInternal.createStreamWithRetry.bind(model);
    modelInternal.createStreamWithRetry = function (request, options) {
      const patched = attachAnthropicToolResultErrors(
        request,
        anthropicErrorToolUseIdsSlot.getStore()
      );
      return origCreateStream(patched, options);
    };
  }

  if (typeof modelInternal.completionWithRetry === "function") {
    const origCompletion = modelInternal.completionWithRetry.bind(model);
    modelInternal.completionWithRetry = function (request, options) {
      const patched = attachAnthropicToolResultErrors(
        request,
        anthropicErrorToolUseIdsSlot.getStore()
      );
      return origCompletion(patched, options);
    };
  }

  return model;
}

/**
 * 判断 OpenAI GPT-5 系列模型在 `reasoning.effort = "none"` 时是否支持携带 `temperature` 采样参数：
 * 按 OpenAI GPT-5.4 参数兼容规则，`gpt-5.4`（含 `-mini` / `-nano` / 日期快照，排除不支持 `none` 的 `pro` / `codex`）
 * 在关闭推理（`effort: "none"`）时允许使用自定义 `temperature`；其余 GPT-5 变体与开启推理档位继续省略。
 *
 * @author ding.shichen
 */
function supportsOpenAITemperatureWithNoneReasoning(model: string): boolean {
  const cleaned = model.trim().replace(/^[^/]+\//, "");
  return (
    /^gpt-5\.[4-9](?:$|[-_.])/i.test(cleaned) &&
    !/(?:^|[-_.])(?:pro|codex)(?:$|[-_.])/i.test(cleaned)
  );
}

const MAX_RESOLVED_BASE_URL_CACHE = 256;
const resolvedProviderBaseUrlCache = new Map<string, string>();

function getOpenAIBaseUrlCacheFamily(provider: LlmProviderId): string {
  if (provider === "openai" || provider === "openai-responses") {
    return "openai";
  }
  return provider;
}

function buildResolvedBaseUrlCacheKey(provider: LlmProviderId, rawBaseUrl: string): string {
  return `${getOpenAIBaseUrlCacheFamily(provider)}::${rawBaseUrl}`;
}

/**
 * 记录模型发现或首次调用探测到的供应商有效协议根路径（例如 `https://host` → `https://host/v1`）。
 * @author ding.shichen
 */
export function rememberResolvedProviderBaseUrl(
  provider: LlmProviderId,
  rawBaseUrl: string | undefined,
  resolvedBaseUrl: string | undefined
): void {
  const normalizedRaw = normalizeBaseUrl(rawBaseUrl);
  const normalizedResolved = normalizeBaseUrl(resolvedBaseUrl);
  if (!normalizedRaw || !normalizedResolved) return;
  const key = buildResolvedBaseUrlCacheKey(provider, normalizedRaw);
  resolvedProviderBaseUrlCache.delete(key);
  resolvedProviderBaseUrlCache.set(key, normalizedResolved);
  if (resolvedProviderBaseUrlCache.size > MAX_RESOLVED_BASE_URL_CACHE) {
    const oldest = resolvedProviderBaseUrlCache.keys().next().value;
    if (oldest !== undefined) {
      resolvedProviderBaseUrlCache.delete(oldest);
    }
  }
}

/**
 * 查询指定供应商配置对应的已解析协议根路径（未缓存时回退至规范化后的原始 `baseUrl`）。
 * @author ding.shichen
 */
export function resolveOpenAICompatibleBaseUrl(
  provider: LlmProviderId,
  baseUrl?: string
): string | undefined {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return undefined;
  return resolvedProviderBaseUrlCache.get(buildResolvedBaseUrlCacheKey(provider, normalized)) ?? normalized;
}

/**
 * 清空已解析供应商根路径缓存（供测试隔离使用）。
 * @author ding.shichen
 */
export function clearResolvedProviderBaseUrlCache(): void {
  resolvedProviderBaseUrlCache.clear();
}

/**
 * 为未带版本后缀的自定义 OpenAI 兼容端点构造 404 → `/v1` 一次性回退 `fetch`：
 * - 若直连根路径返回非 404，记录根路径为有效地址并原样返回；
 * - 若直连根路径返回 404，自动向 `<baseUrl>/v1/<subpath>` 重试一次，若非 404 则记住 `/v1` 根路径。
 *
 * @author ding.shichen
 */
function wrapOpenAIBaseUrlFallbackFetch(
  baseFetch: typeof fetch,
  provider: LlmProviderId,
  rawBaseUrl: string
): typeof fetch {
  const prefix = `${rawBaseUrl}/`;
  return async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const alreadyCached = resolvedProviderBaseUrlCache.get(
      buildResolvedBaseUrlCacheKey(provider, rawBaseUrl)
    );
    if (alreadyCached && alreadyCached !== rawBaseUrl && rawUrl.startsWith(prefix)) {
      const rewritten = `${alreadyCached}/${rawUrl.slice(prefix.length)}`;
      return baseFetch(rewritten, init);
    }

    const res = await baseFetch(input, init);
    if (!rawUrl.startsWith(prefix)) {
      return res;
    }

    if (res.status !== 404) {
      rememberResolvedProviderBaseUrl(provider, rawBaseUrl, rawBaseUrl);
      return res;
    }

    const subpath = rawUrl.slice(prefix.length);
    if (/^v\d+(?:beta)?\//i.test(subpath)) {
      return res;
    }
    const bodyIsStream =
      typeof ReadableStream !== "undefined" && init?.body instanceof ReadableStream;
    if (bodyIsStream || (typeof input !== "string" && !(input instanceof URL) && input.bodyUsed)) {
      return res;
    }

    const fallbackBase = `${rawBaseUrl}/v1`;
    const fallbackUrl = `${fallbackBase}/${subpath}`;
    const fallbackRes = await baseFetch(fallbackUrl, init);
    if (fallbackRes.status !== 404) {
      await res.body?.cancel?.().catch(() => {});
      rememberResolvedProviderBaseUrl(provider, rawBaseUrl, fallbackBase);
      return fallbackRes;
    }
    await fallbackRes.body?.cancel?.().catch(() => {});
    return res;
  };
}

const GEMINI_VERSIONED_BASE_RE = /\/v\d+(?:beta|alpha)?$/i;

/**
 * 查询自定义 Gemini 兼容端点对应的已解析协议根路径（例如 `https://host` → `https://host/v1`）。
 * 显式携带 `/v1`、`/v1beta`、`/v1alpha` 等版本后缀的地址原样保留，不参与缓存覆盖。
 * @author ding.shichen
 */
export function resolveGeminiCompatibleBaseUrl(baseUrl?: string): string | undefined {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return undefined;
  if (GEMINI_VERSIONED_BASE_RE.test(normalized)) {
    return normalized;
  }
  return (
    resolvedProviderBaseUrlCache.get(buildResolvedBaseUrlCacheKey("google-genai", normalized)) ??
    normalized
  );
}

/**
 * 规范化直连 Anthropic SDK 的 `baseURL`：仅剥离末尾单层 `/v1`（保留 `/proxy/anthropic` 等自定义前缀，
 * 且不重复剥离多层 `/v1`），避免 `@anthropic-ai/sdk` 追加 `/v1/messages` 时出现 `/v1/v1/messages`。
 * @author ding.shichen
 */
export function normalizeAnthropicSdkBaseUrl(baseUrl?: string): string | undefined {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return undefined;
  const stripped = normalized.replace(/\/v1$/i, "");
  return stripped || normalized;
}

/**
 * 为未带版本后缀的自定义 Gemini 兼容端点构造 `/v1beta` 404 → `/v1` 一次性回退 `fetch`：
 * - 若直连 `/v1beta/...` 返回非 404，记录 `/v1beta` 为有效根路径并原样返回（绝不对已开始流或非路径错误重试）；
 * - 若直连 `/v1beta/...` 返回 404，自动向 `<baseUrl>/v1/<subpath>` 重试一次，若非 404 则记住 `/v1` 根路径。
 *
 * @author ding.shichen
 */
function wrapGeminiBaseUrlFallbackFetch(baseFetch: typeof fetch, rawBaseUrl: string): typeof fetch {
  const v1betaRoot = `${rawBaseUrl}/v1beta`;
  const v1betaPrefix = `${v1betaRoot}/`;
  return async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const alreadyCached = resolvedProviderBaseUrlCache.get(
      buildResolvedBaseUrlCacheKey("google-genai", rawBaseUrl)
    );
    if (alreadyCached && alreadyCached !== v1betaRoot && rawUrl.startsWith(v1betaPrefix)) {
      const rewritten = `${alreadyCached}/${rawUrl.slice(v1betaPrefix.length)}`;
      return baseFetch(rewritten, init);
    }

    const res = await baseFetch(input, init);
    if (!rawUrl.startsWith(v1betaPrefix)) {
      return res;
    }

    if (res.status !== 404) {
      if (res.status < 500) {
        rememberResolvedProviderBaseUrl("google-genai", rawBaseUrl, v1betaRoot);
      }
      return res;
    }

    const bodyIsStream =
      typeof ReadableStream !== "undefined" && init?.body instanceof ReadableStream;
    if (bodyIsStream || (typeof input !== "string" && !(input instanceof URL) && input.bodyUsed)) {
      return res;
    }

    const subpath = rawUrl.slice(v1betaPrefix.length);
    const fallbackBase = `${rawBaseUrl}/v1`;
    const fallbackUrl = `${fallbackBase}/${subpath}`;
    const fallbackRes = await baseFetch(fallbackUrl, init);
    if (fallbackRes.status !== 404) {
      await res.body?.cancel?.().catch(() => {});
      rememberResolvedProviderBaseUrl("google-genai", rawBaseUrl, fallbackBase);
      return fallbackRes;
    }
    await fallbackRes.body?.cancel?.().catch(() => {});
    return res;
  };
}

/**
 * 统一解析直连 Google Gemini 端点（聊天、生图与视频共用）：
 * - 托管中控网关或无自定义 baseUrl 时原样透传；
 * - 显式携带版本后缀（`/v1`、`/v1beta`、`/v1alpha`）时原样保留；
 * - 未带版本后缀的自定义地址优先命中发现阶段缓存的协议根路径，冷启动未命中时挂接一次性的 `/v1beta` 404 → `/v1` 回退 fetch。
 *
 * @author ding.shichen
 */
export function resolveGeminiDirectEndpointConfig(
  baseUrl: string | undefined,
  baseFetch: typeof fetch | undefined,
  viaControlPlaneGateway: boolean
): { baseUrl: string | undefined; fetchImpl: typeof fetch | undefined } {
  const normalized = normalizeBaseUrl(baseUrl);
  if (viaControlPlaneGateway || !normalized) {
    return { baseUrl: normalized, fetchImpl: baseFetch };
  }
  const resolvedBaseUrl = resolveGeminiCompatibleBaseUrl(normalized);
  const needsFallbackFetch =
    Boolean(resolvedBaseUrl) &&
    resolvedBaseUrl === normalized &&
    !GEMINI_VERSIONED_BASE_RE.test(resolvedBaseUrl!);
  return {
    baseUrl: resolvedBaseUrl,
    fetchImpl: needsFallbackFetch
      ? wrapGeminiBaseUrlFallbackFetch(baseFetch ?? globalThis.fetch, resolvedBaseUrl!)
      : baseFetch
  };
}

/**
 * 为 LangChain 模型实例覆写纯本地、零外网依赖的 Token 估算实现，避免 `ChatOpenAICompletions._generate`
 * 等流式聚合路径在冷启动时向 `tiktoken.pages.dev` 拉取分词表导致内网环境下评估超时。
 * @author ding.shichen
 */
function patchOfflineLocalTokenCounter<T extends BaseChatModel>(model: T): T {
  model.getNumTokens = async (content) => estimateTextTokens(extractTextContent(content));
  return model;
}

/**
 * 判断 Anthropic 模型是否仅支持自适应思考（禁止 `thinking.type="enabled"`、`budget_tokens` 与非默认 `temperature`）。
 * @author ding.shichen
 */
export function isAnthropicAdaptiveOnlyModel(model: string): boolean {
  return ANTHROPIC_ADAPTIVE_ONLY_MODEL_RE.test(model.trim());
}

/**
 * 判断 Anthropic 模型是否应采用自适应思考协议（`thinking: { type: "adaptive" }` + `output_config.effort`）。
 * @author ding.shichen
 */
export function usesAnthropicAdaptiveThinking(model: string): boolean {
  const trimmed = model.trim();
  return (
    ANTHROPIC_ADAPTIVE_ONLY_MODEL_RE.test(trimmed) ||
    ANTHROPIC_ADAPTIVE_SUPPORTED_MODEL_RE.test(trimmed)
  );
}

/**
 * 将系统推理档位映射为 Anthropic `output_config.effort` 支持的值。
 * Claude Opus 4.7+ 支持 `xhigh`；Claude 4.6 最高支持 `low`/`medium`/`high`/`max`，将 `xhigh` 收敛为 `high`。
 *
 * @author ding.shichen
 */
export function mapReasoningEffortAnthropic(
  effort: Exclude<ReasoningEffort, "off">,
  model: string
): "low" | "medium" | "high" | "xhigh" | "max" {
  if (effort === "xhigh" && !ANTHROPIC_ADAPTIVE_ONLY_MODEL_RE.test(model.trim())) {
    return "high";
  }
  return effort;
}

/**
 * 解析 OpenAI Chat Completions 协议出站请求应使用的输出上限字段名：
 * - 显式配置 `maxTokensField` 为 `max_tokens` 或 `max_completion_tokens` 时严格遵循配置；
 * - 默认 `auto` 模式下：DeepSeek / GLM 保持旧字段 `max_tokens`，OpenAI 推理系列或显式启用
 *   `supportsReasoning: true` 的任意自定义别名使用 `max_completion_tokens`，其余非推理模型使用 `max_tokens`。
 *
 * @author ding.shichen
 */
export function resolveOpenAICompletionsMaxTokensField(
  config: Pick<ModelConfig, "provider" | "model" | "supportsReasoning" | "maxTokensField">
): "max_tokens" | "max_completion_tokens" {
  if (config.maxTokensField === "max_completion_tokens") {
    return "max_completion_tokens";
  }
  if (config.maxTokensField === "max_tokens") {
    return "max_tokens";
  }
  if (config.provider === "deepseek") {
    return "max_tokens";
  }
  const trimmedModel = config.model.trim();
  if (OPENAI_LEGACY_MAX_TOKENS_FAMILY_RE.test(trimmedModel)) {
    return "max_tokens";
  }
  if (OPENAI_MAX_COMPLETION_TOKENS_MODEL_RE.test(trimmedModel)) {
    return "max_completion_tokens";
  }
  if (config.supportsReasoning === true) {
    return "max_completion_tokens";
  }
  return "max_tokens";
}

function mapReasoningToOpenAICanonical(
  effort: Exclude<ReasoningEffort, "off">,
  config: Pick<ModelConfig, "provider" | "model" | "baseUrl" | "supportedReasoningEfforts">
): Exclude<ReasoningEffort, "off"> {
  if (effort === "low" || effort === "medium" || effort === "high") {
    return effort;
  }
  // Google OpenAI 兼容端点最高仅接受 high（不支持 xhigh/max）
  if (isGoogleOpenAICompatibleEndpoint(config.baseUrl) || isGeminiModelIdentifier(config.model)) {
    return "high";
  }
  const supportedNonOff = (config.supportedReasoningEfforts ?? []).filter(
    (e): e is Exclude<ReasoningEffort, "off"> => e !== "off"
  );
  const supportsXHigh =
    supportedNonOff.length > 0
      ? supportedNonOff.includes("xhigh")
      : !OPENAI_HIGH_ONLY_MODEL_RE.test(config.model);

  if (effort === "xhigh") {
    return supportsXHigh ? "xhigh" : "high";
  }

  // effort === "max"
  // OpenAI 官方端点/官方模型与 Responses 协议最高仅支持到 xhigh（旧推理模型最高到 high）；
  // 非官方 OpenAI 兼容网关调用第三方支持 max 的模型时，保留 max。
  const isResponsesProtocol = config.provider === "openai-responses";
  const isOpenAIOfficialTarget =
    isResponsesProtocol ||
    isOfficialOpenAIEndpoint(config.baseUrl) ||
    OPENAI_FIRST_PARTY_MODEL_RE.test(config.model);
  if (isOpenAIOfficialTarget) {
    return supportsXHigh ? "xhigh" : "high";
  }
  return "max";
}

function mapReasoningToOpenAI(
  effort: Exclude<ReasoningEffort, "off">,
  config: Pick<
    ModelConfig,
    "provider" | "model" | "baseUrl" | "supportedReasoningEfforts" | "reasoningEffortWireMap"
  >
): string {
  const directMapped = config.reasoningEffortWireMap?.[effort]?.trim();
  if (directMapped) {
    return directMapped;
  }
  const canonical = mapReasoningToOpenAICanonical(effort, config);
  const canonicalMapped = config.reasoningEffortWireMap?.[canonical]?.trim();
  return canonicalMapped || canonical;
}

function mapReasoningToDeepSeek(effort: Exclude<ReasoningEffort, "off">): "low" | "high" | "max" {
  switch (effort) {
    case "low":
      return "low";
    case "max":
      return "max";
    case "medium":
    case "high":
    case "xhigh":
      return "high";
  }
}

/**
 * 判断 DeepSeek 供应商模型是否应发送显式思考控制字段（`thinking` 与 `reasoning_effort`）：
 * - 非思考模型（`supportsReasoning: false`）不注入控制字段；
 * - 旧版固定思考模型（`deepseek-reasoner` / `deepseek-r1`）在沿用经典配置时保持不注入，确保旧配置仍可调用；
 * - 其余支持思考的 DeepSeek 模型（如 `deepseek-v4-flash` / `deepseek-v4-pro` / `deepseek-v3.1+` 等）统一发送显式开关与受支持档位。
 *
 * @author ding.shichen
 */
function supportsDeepSeekThinkingControls(
  config: Pick<ModelConfig, "model" | "supportsReasoning" | "supportedReasoningEfforts" | "reasoningEffort">
): boolean {
  if (!config.supportsReasoning) {
    return false;
  }
  if (LEGACY_DEEPSEEK_FIXED_REASONER_RE.test(config.model)) {
    const supported = config.supportedReasoningEfforts ?? [];
    const hasSwitchableEfforts = supported.some(
      (e) => e === "off" || e === "low" || e === "max"
    );
    const requestsSwitchableEffort =
      config.reasoningEffort === "off" ||
      config.reasoningEffort === "low" ||
      config.reasoningEffort === "max";
    return hasSwitchableEfforts || requestsSwitchableEffort;
  }
  return true;
}

function mapReasoningBudgetAnthropic(effort: Exclude<ReasoningEffort, "off">): number {
  switch (effort) {
    case "low":
      return 1024;
    case "medium":
      return 4096;
    case "high":
      return 10_000;
    case "xhigh":
      return 24_000;
    case "max":
      return 32_000;
  }
}

/**
 * 判断模型是否属于协议层面不支持关闭思考（Always-On Thinking）的推理模型
 * （如 Gemini 3 Pro 系列、Gemini 2.5 Pro 与 Anthropic 强制自适应思考模型）。
 *
 * @author ding.shichen
 */
export function isAlwaysOnThinkingModel(
  config: Pick<ModelConfig, "provider" | "model" | "supportsReasoning">
): boolean {
  if (!config.supportsReasoning) return false;
  const trimmed = config.model.trim();
  const clean = trimmed.replace(/^models\//i, "").replace(/^[^/]+\//, "");
  if (config.provider === "google-genai") {
    return (
      isGemini3ProWithoutMediumModel(clean) ||
      /^gemini-3(?:\.\d+)?-pro(?:$|[-_.])/i.test(clean) ||
      isGemini25Pro(clean)
    );
  }
  if (config.provider === "anthropic") {
    return ANTHROPIC_ALWAYS_ON_THINKING_MODEL_RE.test(trimmed);
  }
  return false;
}

/**
 * 根据模型的显式能力字段与当前推理档位（含 `off` 快速模式）解析实际生效的推理强度；
 * 不支持推理时返回 null；对于支持关闭思考的模型传入 `off` 返回 null，
 * 而对于协议不支持关闭思考的模型传入 `off` 时按支持列表回退至合法默认档，防止绕过支持列表降为最低档。
 * @author ding.shichen
 */
export function resolveEffectiveReasoningEffort(
  config: ModelConfig
): Exclude<ReasoningEffort, "off"> | null {
  if (!config.supportsReasoning) {
    return null;
  }
  const hasExplicitSupported = (config.supportedReasoningEfforts ?? []).length > 0;
  const effectiveSupported =
    hasExplicitSupported ||
    (config.provider === "google-genai" && isGemini3ProWithoutMediumModel(config.model))
      ? resolveModelSupportedReasoningEfforts(config)
      : [];
  const supported = effectiveSupported.filter(
    (e): e is Exclude<ReasoningEffort, "off"> => e !== "off"
  );
  if (config.reasoningEffort === "off") {
    const explicitDisallowsOff = hasExplicitSupported && !effectiveSupported.includes("off");
    if (isAlwaysOnThinkingModel(config) || explicitDisallowsOff) {
      const picked =
        supported.length > 0
          ? (pickDefaultReasoningEffort(supported) as Exclude<ReasoningEffort, "off"> | undefined)
          : undefined;
      return picked ?? "high";
    }
    return null;
  }
  if (supported.length === 0) {
    return config.reasoningEffort;
  }
  return fallbackReasoningEffortToSupported(config.reasoningEffort, supported) as Exclude<
    ReasoningEffort,
    "off"
  >;
}

/**
 * 计算上报给中控网关流水记录的推理强度档位：
 * - 非思考模型返回 null（网关落库 NULL，界面展示「—」）；
 * - 支持思考但显式关闭返回 "off"（界面展示「关闭」）；
 * - 其余返回经支持列表裁剪后的实际生效档位。
 * @author ding.shichen
 */
export function resolveReportedReasoningEffort(config: ModelConfig): ReasoningEffort | null {
  if (!config.supportsReasoning) {
    return null;
  }
  const effective = resolveEffectiveReasoningEffort(config);
  if (!effective) {
    return "off";
  }
  if (config.provider === "anthropic" && usesAnthropicAdaptiveThinking(config.model)) {
    return mapReasoningEffortAnthropic(effective, config.model);
  }
  if (config.provider === "openai" || config.provider === "openai-responses") {
    return mapReasoningToOpenAICanonical(effective, config);
  }
  if (config.provider === "deepseek") {
    return supportsDeepSeekThinkingControls(config)
      ? mapReasoningToDeepSeek(effective)
      : effective;
  }
  return effective;
}

function normalizeBaseUrl(baseUrl?: string): string | undefined {
  const trimmed = baseUrl?.trim().replace(/\/+$/, "");
  return trimmed || undefined;
}

function resolveApiKey(
  input: { apiKey?: string; apiKeyEnv?: string },
  options: ModelFactoryOptions
): string | undefined {
  const direct = input.apiKey?.trim();
  if (direct) return direct;
  const envName = input.apiKeyEnv?.trim();
  if (!envName) return undefined;
  const resolveEnv = options.envLookup ?? (() => undefined);
  return resolveEnv(envName)?.trim() || undefined;
}

function formatMissingApiKeyMessage(
  target: string,
  apiKeyEnv?: string
): string {
  const envName = apiKeyEnv?.trim();
  return envName
    ? `Missing API key for ${target}: environment variable "${envName}" is not set or empty`
    : `Missing API key for ${target}`;
}

const NON_RETRYABLE_MODEL_STATUSES = new Set([400, 401, 402, 403, 404, 405, 406, 407, 409, 413, 422]);
const RETRYABLE_MODEL_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

const NON_RETRYABLE_ERROR_NAMES = new Set([
  "AbortError",
  "APIUserAbortError",
  "ModelAbortError",
  "ContextOverflowError",
  "InsufficientQuotaError",
  "RateLimitQuotaExhaustedError",
  "AuthenticationError",
  "PermissionDeniedError",
  "BadRequestError",
  "NotFoundError",
  "UnprocessableEntityError",
  "ConflictError"
]);

const RETRYABLE_ERROR_NAMES = new Set([
  "RateLimitCapacityError",
  "RateLimitError",
  "InternalServerError",
  "TimeoutError",
  "APIConnectionTimeoutError",
  "APIConnectionError"
]);

const NON_RETRYABLE_ERROR_TYPES_OR_CODES = new Set([
  "insufficient_quota",
  "quota_exceeded",
  "billing_hard_limit_reached",
  "context_length_exceeded",
  "invalid_api_key",
  "authentication_error",
  "permission_denied",
  "permission_error",
  "invalid_request_error",
  "model_not_found",
  "not_found_error",
  "request_too_large",
  "prompt_blocked",
  "safety",
  "prohibited_content",
  "blocklist",
  "image_safety",
  "model_armor",
  "malformed_function_call",
  "unexpected_tool_call",
  "too_many_tool_calls",
  "max_output_tokens",
  "max_tokens",
  "length",
  "content_filter",
  "response_incomplete",
  "response.incomplete"
]);

const RETRYABLE_ERROR_TYPES_OR_CODES = new Set([
  "overloaded_error",
  "overloaded",
  "server_error",
  "service_unavailable",
  "rate_limit_exceeded",
  "rate_limit_error",
  "engine_overloaded",
  "model_overloaded",
  "temporarily_unavailable",
  "internal_server_error",
  "bad_gateway",
  "gateway_timeout",
  "too_many_requests",
  "capacity_exceeded",
  "upstream_error",
  "resource_exhausted",
  "unavailable",
  "deadline_exceeded"
]);

const NON_RETRYABLE_MESSAGE_PATTERNS: readonly RegExp[] = [
  /insufficient[_ -]?quota/i,
  /exceeded (?:your|the current|the available).+quota/i,
  /usage quota/i,
  /quota (?:has been )?(?:exhausted|exceeded)/i,
  /credit balance/i,
  /out of credits/i,
  /\bbilling\b/i,
  /配额|余额不足/,
  /context[_ -]?length[_ -]?exceeded/i,
  /maximum context length/i,
  /exceeds the context window/i,
  /input tokens exceed/i,
  /prompt is too long/i,
  /invalid[_ -]?api[_ -]?key/i,
  /unauthorized/i,
  /authentication failed/i,
  /permission denied/i,
  /\bforbidden\b/i,
  /\baborted\b/i,
  /operation was aborted/i,
  /\b(400|401|402|403|404|422)\b/
];

const RETRYABLE_MESSAGE_PATTERNS: readonly RegExp[] = [
  /overloaded/i,
  /please try again/i,
  /try again later/i,
  /temporarily unavailable/i,
  /service unavailable/i,
  /too many requests/i,
  /rate[ _-]?limit/i,
  /high demand/i,
  /\bcapacity\b/i,
  /servers? (?:is|are) (?:currently )?busy/i,
  /internal server error/i,
  /server error/i,
  /bad gateway/i,
  /gateway timeout/i,
  /\bupstream\b/i,
  /timed out/i,
  /\btimeout\b/i,
  /premature close/i,
  /\bterminated\b/i,
  /connection reset/i,
  /resource[_ ]exhausted/i,
  /deadline[_ ]exceeded/i,
  /\b(408|429|500|502|503|504|529)\b/
];

const RETRY_AFTER_MESSAGE_RE =
  /(?:try again in|retry after)\s+(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m)\b/i;

function extractModelErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const rec = err as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
    error?: { status?: unknown };
  };
  if (typeof rec.status === "number") return rec.status;
  if (typeof rec.statusCode === "number") return rec.statusCode;
  if (typeof rec.response?.status === "number") return rec.response.status;
  if (typeof rec.error?.status === "number") return rec.error.status;
  return undefined;
}

function collectModelErrorTokens(err: unknown): string[] {
  if (!err || typeof err !== "object") return [];
  const rec = err as {
    code?: unknown;
    type?: unknown;
    error?: { code?: unknown; type?: unknown };
    cause?: { code?: unknown; type?: unknown };
  };
  const values = [
    rec.code,
    rec.type,
    rec.error?.code,
    rec.error?.type,
    rec.cause?.code,
    rec.cause?.type
  ];
  return values
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());
}

function extractModelErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const causeMsg = err.cause instanceof Error ? err.cause.message : "";
    return `${err.message} ${causeMsg}`.trim();
  }
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    return err.message;
  }
  return String(err ?? "");
}

/**
 * 判断模型调用异常是否属于「首包前可安全重试」的瞬时过载、限流容量抖动、网关或连接故障：
 * - 覆盖 OpenAI / Anthropic / Gemini 及第三方代理在 HTTP 200 SSE 流内首帧抛出的 `APIError(status=undefined)`（如 `Our servers are currently overloaded. Please try again later.`）与无 `Retry-After` 头的瞬时 429；
 * - 严格排除中止、上下文超长、配额/余额耗尽、鉴权与 4xx 参数错误。
 *
 * @author ding.shichen
 */
export function isRetryableTransientModelError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && NON_RETRYABLE_ERROR_NAMES.has(err.name)) {
    return false;
  }
  if (typeof err === "object" && err !== null) {
    const rec = err as {
      name?: unknown;
      rateLimitType?: unknown;
      blockReason?: unknown;
      promptFeedback?: unknown;
      finishReason?: unknown;
      incompleteReason?: unknown;
    };
    if (typeof rec.name === "string" && NON_RETRYABLE_ERROR_NAMES.has(rec.name)) {
      return false;
    }
    if (rec.rateLimitType === "stop") {
      return false;
    }
    if (typeof rec.blockReason === "string" && rec.blockReason.trim().length > 0) {
      return false;
    }
    if (rec.promptFeedback && typeof rec.promptFeedback === "object") {
      return false;
    }
    if (
      typeof rec.finishReason === "string" &&
      NON_RETRYABLE_ERROR_TYPES_OR_CODES.has(rec.finishReason.trim().toLowerCase())
    ) {
      return false;
    }
    if (typeof rec.incompleteReason === "string" && rec.incompleteReason.trim().length > 0) {
      return false;
    }
  }

  const status = extractModelErrorStatus(err);
  if (status !== undefined && NON_RETRYABLE_MODEL_STATUSES.has(status)) {
    return false;
  }

  const tokens = collectModelErrorTokens(err);
  if (tokens.some((token) => NON_RETRYABLE_ERROR_TYPES_OR_CODES.has(token))) {
    return false;
  }

  const message = extractModelErrorMessage(err);
  if (NON_RETRYABLE_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))) {
    return false;
  }

  if (isRetryableGatewayError(err)) {
    return true;
  }
  if (status !== undefined && RETRYABLE_MODEL_STATUSES.has(status)) {
    return true;
  }
  if (err instanceof Error && RETRYABLE_ERROR_NAMES.has(err.name)) {
    return true;
  }
  if (typeof err === "object" && err !== null) {
    const name = (err as { name?: unknown }).name;
    if (typeof name === "string" && RETRYABLE_ERROR_NAMES.has(name)) {
      return true;
    }
  }
  if (tokens.some((token) => RETRYABLE_ERROR_TYPES_OR_CODES.has(token))) {
    return true;
  }
  return RETRYABLE_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

function readRetryAfterHeader(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const rec = err as {
    headers?: { get?: (k: string) => string | null } & Record<string, unknown>;
    response?: { headers?: { get?: (k: string) => string | null } & Record<string, unknown> };
  };
  const headerObj = rec.headers ?? rec.response?.headers;
  if (!headerObj) return null;
  if (typeof headerObj.get === "function") {
    return headerObj.get("retry-after");
  }
  const direct = headerObj["retry-after"] ?? headerObj["Retry-After"];
  return typeof direct === "string" ? direct : null;
}

/**
 * 从模型异常对象或响应头提取服务端建议的重试等待毫秒数（未做上限截断，供调用方按总预算决定是否放弃重试）。
 *
 * @author ding.shichen
 */
export function extractRetryAfterMsFromError(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const rec = err as { retryAfterMs?: unknown };
  if (typeof rec.retryAfterMs === "number" && Number.isFinite(rec.retryAfterMs) && rec.retryAfterMs >= 0) {
    return Math.round(rec.retryAfterMs);
  }
  const headerVal = readRetryAfterHeader(err)?.trim();
  if (headerVal) {
    const asSeconds = Number(headerVal);
    if (Number.isFinite(asSeconds) && asSeconds >= 0) {
      return Math.round(asSeconds * 1000);
    }
    const parsedDate = Date.parse(headerVal);
    if (Number.isFinite(parsedDate)) {
      return Math.max(0, parsedDate - Date.now());
    }
  }
  const message = extractModelErrorMessage(err);
  const match = RETRY_AFTER_MESSAGE_RE.exec(message);
  if (!match?.[1] || !match[2]) return null;
  const rawValue = Number(match[1]);
  if (!Number.isFinite(rawValue) || rawValue < 0) return null;
  const unit = match[2].toLowerCase();
  if (unit === "ms" || unit.startsWith("millisecond")) return Math.round(rawValue);
  if (unit === "m" || unit.startsWith("min")) return Math.round(rawValue * 60_000);
  return Math.round(rawValue * 1000);
}

function computeTransientRetryDelayMs(
  attempt: number,
  initialDelayMs: number,
  maxDelayMs: number,
  jitterRatio: number,
  randomImpl: () => number,
  retryAfterMs: number | null
): number {
  if (retryAfterMs !== null) {
    return Math.max(0, retryAfterMs);
  }
  const exp = Math.min(maxDelayMs, initialDelayMs * Math.pow(2, attempt));
  const clampedJitter = Math.max(0, Math.min(1, jitterRatio));
  const offset = (randomImpl() * 2 - 1) * exp * clampedJitter;
  return Math.max(50, Math.round(exp + offset));
}

interface TransientRetryScopeState {
  streamHandled: boolean;
  requestedMaxRetries?: number;
}

const transientRetryScope = new AsyncLocalStorage<TransientRetryScopeState>();

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function hasSubstantiveContentBlock(block: unknown): boolean {
  if (typeof block === "string") return block.length > 0;
  if (!block || typeof block !== "object") return false;
  const rec = block as Record<string, unknown>;
  if (
    hasNonEmptyString(rec.text) ||
    hasNonEmptyString(rec.thinking) ||
    hasNonEmptyString(rec.reasoning) ||
    hasNonEmptyString(rec.partial_json) ||
    hasNonEmptyString(rec.refusal) ||
    hasNonEmptyString(rec.data) ||
    hasNonEmptyString(rec.url) ||
    hasNonEmptyString(rec.image_url) ||
    hasNonEmptyString(rec.arguments)
  ) {
    return true;
  }
  if (Array.isArray(rec.annotations) && rec.annotations.length > 0) {
    return true;
  }
  if (Array.isArray(rec.summary) && rec.summary.some((s) => hasSubstantiveContentBlock(s))) {
    return true;
  }
  const type = typeof rec.type === "string" ? rec.type : "";
  if (
    type === "tool_use" ||
    type === "server_tool_use" ||
    type === "tool_call" ||
    type === "tool_call_chunk" ||
    type === "function_call" ||
    type === "image" ||
    type === "image_url" ||
    type === "audio" ||
    type === "file" ||
    type === "web_search_tool_result" ||
    type === "code_execution_tool_result"
  ) {
    return true;
  }
  if (
    rec.input &&
    typeof rec.input === "object" &&
    Object.keys(rec.input as Record<string, unknown>).length > 0
  ) {
    return true;
  }
  return false;
}

function hasSubstantiveReasoningValue(value: unknown): boolean {
  if (typeof value === "string") return value.length > 0;
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  if (
    hasNonEmptyString(rec.text) ||
    hasNonEmptyString(rec.content) ||
    hasNonEmptyString(rec.thinking)
  ) {
    return true;
  }
  if (Array.isArray(rec.summary) && rec.summary.some((item) => hasSubstantiveContentBlock(item))) {
    return true;
  }
  return false;
}

const NON_SUBSTANTIVE_FAILURE_FINISH_REASONS = new Set([
  "MALFORMED_FUNCTION_CALL",
  "UNEXPECTED_TOOL_CALL",
  "TOO_MANY_TOOL_CALLS"
]);

function isSubstantiveFinishReason(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  return !NON_SUBSTANTIVE_FAILURE_FINISH_REASONS.has(trimmed.toUpperCase());
}

/**
 * 判断流式分片是否已包含模型实质输出（非空文本、思考、工具调用、非空内容块、非零输出 token 或正常结束原因）。
 * OpenAI/第三方代理（如 sub2api）的空角色握手首包（`delta: { role: "assistant" }`）、Responses API 的
 * `response.created`、Anthropic 的 `message_start`（`output_tokens: 0`）以及候选级工具调用失败终态
 * （如 `MALFORMED_FUNCTION_CALL`）均不视为实质输出。
 *
 * @author ding.shichen
 */
export function isSubstantiveChatGenerationChunk(chunk: ChatGenerationChunk): boolean {
  if (hasNonEmptyString(chunk.text)) {
    return true;
  }
  const genInfo = chunk.generationInfo as Record<string, unknown> | undefined;
  if (isSubstantiveFinishReason(genInfo?.finish_reason) || isSubstantiveFinishReason(genInfo?.stop_reason)) {
    return true;
  }
  const msg = chunk.message as unknown as Record<string, unknown> | undefined;
  if (!msg || typeof msg !== "object") {
    return false;
  }
  const content = msg.content;
  if (typeof content === "string" && content.length > 0) {
    return true;
  }
  if (Array.isArray(content) && content.some((block) => hasSubstantiveContentBlock(block))) {
    return true;
  }
  if (Array.isArray(msg.tool_call_chunks) && msg.tool_call_chunks.length > 0) {
    return true;
  }
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    return true;
  }
  if (Array.isArray(msg.invalid_tool_calls) && msg.invalid_tool_calls.length > 0) {
    return true;
  }
  const additional = msg.additional_kwargs as Record<string, unknown> | undefined;
  if (additional && typeof additional === "object") {
    if (
      hasNonEmptyString(additional.reasoning_content) ||
      hasSubstantiveReasoningValue(additional.reasoning) ||
      hasNonEmptyString(additional.refusal) ||
      (Array.isArray(additional.tool_calls) && additional.tool_calls.length > 0) ||
      (Array.isArray(additional.tool_outputs) && additional.tool_outputs.length > 0) ||
      Boolean(additional.audio) ||
      (additional.parsed !== undefined && additional.parsed !== null)
    ) {
      return true;
    }
    const fnCall = additional.function_call as Record<string, unknown> | undefined;
    if (fnCall && (hasNonEmptyString(fnCall.name) || hasNonEmptyString(fnCall.arguments))) {
      return true;
    }
  }
  const usage = msg.usage_metadata as Record<string, unknown> | undefined;
  if (usage && typeof usage.output_tokens === "number" && usage.output_tokens > 0) {
    return true;
  }
  const respMeta = msg.response_metadata as Record<string, unknown> | undefined;
  if (isSubstantiveFinishReason(respMeta?.finish_reason) || isSubstantiveFinishReason(respMeta?.stop_reason)) {
    return true;
  }
  return false;
}

function isSubstantiveStreamEvent(event: unknown): boolean {
  if (!event || typeof event !== "object") return true;
  const rec = event as Record<string, unknown>;
  const eventType = typeof rec.event === "string" ? rec.event : "";
  if (eventType === "message-start" || eventType === "provider") {
    return false;
  }
  if (eventType === "usage") {
    const usage = rec.usage as Record<string, unknown> | undefined;
    const outTokens =
      typeof usage?.outputTokens === "number"
        ? usage.outputTokens
        : typeof usage?.output_tokens === "number"
          ? usage.output_tokens
          : 0;
    return outTokens > 0;
  }
  return true;
}

interface DeferredRunManagerController {
  proxy: CallbackManagerForLLMRun | undefined;
  flush: () => Promise<void>;
  discard: () => void;
}

function createDeferredRunManager(
  runManager?: CallbackManagerForLLMRun
): DeferredRunManagerController {
  if (!runManager) {
    return {
      proxy: undefined,
      flush: async () => {},
      discard: () => {}
    };
  }
  let released = false;
  const bufferedCalls: Array<Parameters<CallbackManagerForLLMRun["handleLLMNewToken"]>> = [];
  const proxy = new Proxy(runManager, {
    get(target, prop, receiver) {
      if (prop === "handleLLMNewToken") {
        return async (...args: Parameters<CallbackManagerForLLMRun["handleLLMNewToken"]>) => {
          if (released) {
            return target.handleLLMNewToken(...args);
          }
          bufferedCalls.push(args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  return {
    proxy,
    flush: async () => {
      if (released) return;
      released = true;
      const pending = bufferedCalls.splice(0, bufferedCalls.length);
      for (const args of pending) {
        await runManager.handleLLMNewToken(...args);
      }
    },
    discard: () => {
      bufferedCalls.length = 0;
    }
  };
}

/**
 * 为 LangChain `BaseChatModel` 注入统一且并发安全的「首条实质输出前瞬时过载/限流自动退避重试」保护：
 * - 流式路径（`_streamResponseChunks` / `_streamChatModelEvents`）在尚未产出任何实质内容前暂存空握手首包与回调，
 *   一旦遇到瞬时过载/限流则丢弃前置握手并退避重试；首条实质输出发出后严格不再重试，避免重复输出或重复扣费；
 * - 透传 `maxRetries: 0` 给内层单次尝试，避免与 SDK / `AsyncCaller` 叠加相乘重试；
 * - 借助 `AsyncLocalStorage` 区分流式与非流式 `_generate`，杜绝并行子代理间串扰及双重重试。
 *
 * @author ding.shichen
 */
export function patchChatModelTransientRetry<T extends BaseChatModel>(
  model: T,
  retryOptions: TransientModelRetryOptions = {}
): T {
  const defaultMaxRetries = Math.max(0, retryOptions.maxRetries ?? 4);
  const initialDelayMs = Math.max(10, retryOptions.initialDelayMs ?? 600);
  const maxDelayMs = Math.max(initialDelayMs, retryOptions.maxDelayMs ?? 5_000);
  const maxTotalWaitMs = Math.max(0, retryOptions.maxTotalWaitMs ?? 20_000);
  const jitterRatio = retryOptions.jitterRatio ?? 0.2;
  const sleepImpl = retryOptions.sleepImpl ?? sleepWithAbort;
  const randomImpl = retryOptions.randomImpl ?? Math.random;

  const resolveEffectiveMaxRetries = (requested: number | undefined): number => {
    if (requested === 0) return 0;
    if (typeof requested === "number" && requested > 0) {
      return Math.min(defaultMaxRetries, requested);
    }
    return defaultMaxRetries;
  };

  const origStreamChunks = model._streamResponseChunks.bind(model);
  model._streamResponseChunks = async function* (
    messages: BaseMessage[],
    callOptions: T["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const parentScope = transientRetryScope.getStore();
    if (parentScope) {
      parentScope.streamHandled = true;
    }
    const requestedMaxRetries = parentScope
      ? parentScope.requestedMaxRetries
      : (callOptions as { maxRetries?: number } | undefined)?.maxRetries;
    const maxRetries = resolveEffectiveMaxRetries(requestedMaxRetries);
    const innerOptions =
      callOptions && typeof callOptions === "object"
        ? ({ ...callOptions, maxRetries: 0 } as T["ParsedCallOptions"])
        : ({ maxRetries: 0 } as T["ParsedCallOptions"]);
    const signal = (callOptions as { signal?: AbortSignal } | undefined)?.signal;

    let totalWaitedMs = 0;
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) {
        await sleepImpl(0, signal);
      }
      let emittedSubstantiveChunk = false;
      const preambleChunks: ChatGenerationChunk[] = [];
      const deferredRunManager = createDeferredRunManager(runManager);
      try {
        for await (const chunk of origStreamChunks(
          messages,
          innerOptions,
          deferredRunManager.proxy
        )) {
          if (!emittedSubstantiveChunk) {
            if (!isSubstantiveChatGenerationChunk(chunk)) {
              preambleChunks.push(chunk);
              continue;
            }
            emittedSubstantiveChunk = true;
            for (const preamble of preambleChunks.splice(0, preambleChunks.length)) {
              yield preamble;
            }
            await deferredRunManager.flush();
          }
          yield chunk;
        }
        if (!emittedSubstantiveChunk) {
          for (const preamble of preambleChunks.splice(0, preambleChunks.length)) {
            yield preamble;
          }
          await deferredRunManager.flush();
        }
        return;
      } catch (err) {
        if (!emittedSubstantiveChunk) {
          preambleChunks.length = 0;
          deferredRunManager.discard();
        }
        if (
          emittedSubstantiveChunk ||
          signal?.aborted ||
          attempt >= maxRetries ||
          !isRetryableTransientModelError(err)
        ) {
          throw err;
        }
        const retryAfterMs = extractRetryAfterMsFromError(err);
        if (retryAfterMs !== null && retryAfterMs > maxTotalWaitMs) {
          throw err;
        }
        const delayMs = computeTransientRetryDelayMs(
          attempt,
          initialDelayMs,
          maxDelayMs,
          jitterRatio,
          randomImpl,
          retryAfterMs
        );
        if (totalWaitedMs + delayMs > maxTotalWaitMs) {
          throw err;
        }
        totalWaitedMs += delayMs;
        await sleepImpl(delayMs, signal);
      }
    }
  };

  const protoStreamEvents = (
    BaseChatModel.prototype as unknown as {
      _streamChatModelEvents?: unknown;
    }
  )._streamChatModelEvents;
  const modelWithEvents = model as unknown as {
    _streamChatModelEvents?: (
      messages: BaseMessage[],
      callOptions: T["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun
    ) => AsyncGenerator<unknown>;
  };
  if (
    typeof modelWithEvents._streamChatModelEvents === "function" &&
    modelWithEvents._streamChatModelEvents !== protoStreamEvents
  ) {
    const origStreamEvents = modelWithEvents._streamChatModelEvents.bind(model);
    modelWithEvents._streamChatModelEvents = async function* (
      messages: BaseMessage[],
      callOptions: T["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun
    ): AsyncGenerator<unknown> {
      const parentScope = transientRetryScope.getStore();
      if (parentScope) {
        parentScope.streamHandled = true;
      }
      const requestedMaxRetries = parentScope
        ? parentScope.requestedMaxRetries
        : (callOptions as { maxRetries?: number } | undefined)?.maxRetries;
      const maxRetries = resolveEffectiveMaxRetries(requestedMaxRetries);
      const innerOptions =
        callOptions && typeof callOptions === "object"
          ? ({ ...callOptions, maxRetries: 0 } as T["ParsedCallOptions"])
          : ({ maxRetries: 0 } as T["ParsedCallOptions"]);
      const signal = (callOptions as { signal?: AbortSignal } | undefined)?.signal;

      let totalWaitedMs = 0;
      for (let attempt = 0; ; attempt += 1) {
        if (signal?.aborted) {
          await sleepImpl(0, signal);
        }
        let emittedSubstantiveEvent = false;
        const preambleEvents: unknown[] = [];
        try {
          for await (const event of origStreamEvents(messages, innerOptions, runManager)) {
            if (!emittedSubstantiveEvent) {
              if (!isSubstantiveStreamEvent(event)) {
                preambleEvents.push(event);
                continue;
              }
              emittedSubstantiveEvent = true;
              for (const preamble of preambleEvents.splice(0, preambleEvents.length)) {
                yield preamble;
              }
            }
            yield event;
          }
          if (!emittedSubstantiveEvent) {
            for (const preamble of preambleEvents.splice(0, preambleEvents.length)) {
              yield preamble;
            }
          }
          return;
        } catch (err) {
          if (!emittedSubstantiveEvent) {
            preambleEvents.length = 0;
          }
          if (
            emittedSubstantiveEvent ||
            signal?.aborted ||
            attempt >= maxRetries ||
            !isRetryableTransientModelError(err)
          ) {
            throw err;
          }
          const retryAfterMs = extractRetryAfterMsFromError(err);
          if (retryAfterMs !== null && retryAfterMs > maxTotalWaitMs) {
            throw err;
          }
          const delayMs = computeTransientRetryDelayMs(
            attempt,
            initialDelayMs,
            maxDelayMs,
            jitterRatio,
            randomImpl,
            retryAfterMs
          );
          if (totalWaitedMs + delayMs > maxTotalWaitMs) {
            throw err;
          }
          totalWaitedMs += delayMs;
          await sleepImpl(delayMs, signal);
        }
      }
    };
  }

  const origGenerate = model._generate.bind(model);
  model._generate = async function (
    messages: BaseMessage[],
    callOptions: T["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): Promise<ChatResult> {
    const requestedMaxRetries = (callOptions as { maxRetries?: number } | undefined)?.maxRetries;
    const maxRetries = resolveEffectiveMaxRetries(requestedMaxRetries);
    const innerOptions =
      callOptions && typeof callOptions === "object"
        ? ({ ...callOptions, maxRetries: 0 } as T["ParsedCallOptions"])
        : ({ maxRetries: 0 } as T["ParsedCallOptions"]);
    const signal = (callOptions as { signal?: AbortSignal } | undefined)?.signal;

    let totalWaitedMs = 0;
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) {
        await sleepImpl(0, signal);
      }
      const scope: TransientRetryScopeState = {
        streamHandled: false,
        requestedMaxRetries
      };
      try {
        return await transientRetryScope.run(scope, () =>
          origGenerate(messages, innerOptions, runManager)
        );
      } catch (err) {
        if (
          scope.streamHandled ||
          signal?.aborted ||
          attempt >= maxRetries ||
          !isRetryableTransientModelError(err)
        ) {
          throw err;
        }
        const retryAfterMs = extractRetryAfterMsFromError(err);
        if (retryAfterMs !== null && retryAfterMs > maxTotalWaitMs) {
          throw err;
        }
        const delayMs = computeTransientRetryDelayMs(
          attempt,
          initialDelayMs,
          maxDelayMs,
          jitterRatio,
          randomImpl,
          retryAfterMs
        );
        if (totalWaitedMs + delayMs > maxTotalWaitMs) {
          throw err;
        }
        totalWaitedMs += delayMs;
        await sleepImpl(delayMs, signal);
      }
    }
  };

  return model;
}

/**
 * 用模型配置明确声明的输入模态同步覆盖 LangChain 实例的静态 `profile`：
 * - 当配置显式提供 `inputModalities` 时，同步 `imageInputs`（及 `imageToolMessage`）、`audioInputs`、
 *   `videoInputs`，使 Deep Agents `UnsupportedContentMiddleware` 严格遵循自定义供应商与模型配置，
 *   既放行已声明的图像/音频/视频能力，也拦截未启用的模态；
 * - 当存量配置未提供 `inputModalities`、仅启用 `supportsVision: true` 时，继续放行被静态 profile 误标为
 *   `false` 的 `imageInputs` / `imageToolMessage`。
 *
 * @author ding.shichen
 */
function syncExplicitInputModalitiesProfile(model: BaseChatModel, config: ModelConfig): void {
  const hasExplicitInputModalities =
    Array.isArray(config.inputModalities) && config.inputModalities.length > 0;
  const resolvedModalities = resolveModelInputModalities(config);
  const supportsImage = resolvedModalities.includes("image");
  const supportsAudio = resolvedModalities.includes("audio");
  const supportsVideo = resolvedModalities.includes("video");
  // OpenAI Chat Completions / DeepSeek 协议原生不支持 role="tool" 携带多模态块
  // （由 openai-completions-multimodal.ts 提升至合成 user 消息），不得声明 imageToolMessage/pdfToolMessage: true。
  const isChatCompletionsProtocol =
    config.provider === "openai" || config.provider === "deepseek";

  const rawCurrent = (model as unknown as { profile?: Record<string, unknown> }).profile;
  const current = rawCurrent && typeof rawCurrent === "object" ? rawCurrent : undefined;

  if (isChatCompletionsProtocol) {
    const baseProfile = current ? { ...current } : {};
    if (hasExplicitInputModalities) {
      baseProfile.imageInputs = supportsImage;
      baseProfile.audioInputs = supportsAudio;
      baseProfile.videoInputs = supportsVideo;
    } else if (supportsImage) {
      baseProfile.imageInputs = true;
    } else if (config.supportsVision === false) {
      baseProfile.imageInputs = false;
    }

    if (baseProfile.imageInputs === false) {
      baseProfile.imageToolMessage = false;
    } else {
      // 置为 undefined：既不错误宣称原生支持 tool message 放图，也让 UnsupportedContentMiddleware
      // 回退依据 imageInputs 放行图片，交由 openai-completions-multimodal.ts 提升到合成 user 消息。
      delete baseProfile.imageToolMessage;
    }
    if (baseProfile.pdfToolMessage === true) {
      delete baseProfile.pdfToolMessage;
    }

    Object.defineProperty(model, "profile", {
      configurable: true,
      enumerable: true,
      get: () => baseProfile
    });
    return;
  }

  if (hasExplicitInputModalities) {
    const baseProfile = current ?? {};
    const nextImageToolMessage = supportsImage
      ? baseProfile.imageToolMessage === false
        ? true
        : baseProfile.imageToolMessage
      : false;
    const nextProfile: Record<string, unknown> = {
      ...baseProfile,
      imageInputs: supportsImage,
      audioInputs: supportsAudio,
      videoInputs: supportsVideo,
      ...(nextImageToolMessage !== undefined ? { imageToolMessage: nextImageToolMessage } : {})
    };
    Object.defineProperty(model, "profile", {
      configurable: true,
      enumerable: true,
      get: () => nextProfile
    });
    return;
  }

  if (!supportsImage) return;
  if (!current || (current.imageInputs !== false && current.imageToolMessage !== false)) return;
  Object.defineProperty(model, "profile", {
    configurable: true,
    enumerable: true,
    get: () => ({
      ...current,
      imageInputs: true,
      ...(current.imageToolMessage === false ? { imageToolMessage: true } : {})
    })
  });
}

/** 按供应商和模型配置创建可对话模型，网关调用会自动带上重试和令牌续期。 */
export function createChatModel(
  config: ModelConfig,
  options: ModelFactoryOptions = {}
): BaseChatModel {
  const apiKey = resolveApiKey(config, options);
  const envName = !config.apiKey?.trim() ? config.apiKeyEnv?.trim() : undefined;
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const extraHeaders = options.extraHeaders;
  const effectiveEffort = resolveEffectiveReasoningEffort(config);
  const explicitThinkingOff =
    effectiveEffort === null && Boolean(config.supportsReasoning && config.reasoningEffort === "off");
  const effectiveFetch =
    options.gatewayRetry || options.resolveGatewayToken
      ? createResilientGatewayFetch(options.fetchImpl ?? globalThis.fetch, {
          ...(options.gatewayRetry ? {} : { maxRetries: 0 }),
          ...(options.resolveGatewayToken
            ? {
                resolveAuthToken: options.resolveGatewayToken,
                authHeaderMode:
                  config.provider === "anthropic"
                    ? "auto"
                    : config.provider === "google-genai"
                      ? "x-goog-api-key"
                      : "bearer"
              }
            : {})
        })
      : options.fetchImpl;
  const transientRetryOptions: TransientModelRetryOptions = {
    maxRetries: options.gatewayRetry ? 6 : 4,
    maxTotalWaitMs: options.gatewayRetry ? 30_000 : 20_000,
    ...(options.transientRetry ?? {})
  };

  switch (config.provider) {
    case "mock":
      return options.mockModelFactory
        ? options.mockModelFactory(config)
        : new DeterministicMockChatModel({
            modelName: config.model,
            disableReasoning: config.reasoningEffort === "off"
          });

    case "anthropic": {
      if (!apiKey) {
        throw new Error(formatMissingApiKeyMessage(`Anthropic model ${config.model}`, envName));
      }
      const isViaControlPlaneGateway = Boolean(
        options.gatewayRetry || options.resolveGatewayToken
      );
      const anthropicBaseUrl = !isViaControlPlaneGateway
        ? normalizeAnthropicSdkBaseUrl(baseUrl)
        : baseUrl;
      const clientOptions =
        anthropicBaseUrl || extraHeaders || effectiveFetch
          ? {
              ...(anthropicBaseUrl ? { baseURL: anthropicBaseUrl } : {}),
              ...(extraHeaders ? { defaultHeaders: extraHeaders } : {}),
              ...(effectiveFetch ? { fetch: effectiveFetch } : {})
            }
          : undefined;
      const adaptiveOnly = isAnthropicAdaptiveOnlyModel(config.model);
      const alwaysOnThinking = ANTHROPIC_ALWAYS_ON_THINKING_MODEL_RE.test(config.model.trim());
      const useAdaptiveThinking = usesAnthropicAdaptiveThinking(config.model);
      const thinkingEnabled =
        effectiveEffort !== null && (useAdaptiveThinking || config.maxOutputTokens > 1024);
      const adaptiveEffort =
        thinkingEnabled && useAdaptiveThinking && effectiveEffort
          ? mapReasoningEffortAnthropic(effectiveEffort, config.model)
          : undefined;
      const thinkingBudget =
        thinkingEnabled && !useAdaptiveThinking && effectiveEffort
          ? Math.max(
              1024,
              Math.min(mapReasoningBudgetAnthropic(effectiveEffort), config.maxOutputTokens - 1024)
            )
          : undefined;
      const thinking = thinkingEnabled
        ? useAdaptiveThinking
          ? ({ type: "adaptive" } as const)
          : thinkingBudget !== undefined
            ? ({
                type: "enabled",
                budget_tokens: thinkingBudget
              } as const)
            : undefined
        : explicitThinkingOff && !alwaysOnThinking
          ? ({ type: "disabled" } as const)
          : undefined;
      const outputConfig = adaptiveEffort ? { effort: adaptiveEffort } : undefined;
      // Anthropic 要求开启 thinking 或使用仅自适应模型（如 Claude Opus 4.7）时不得传入非 1 的 temperature
      const omitTemperature = thinkingEnabled || adaptiveOnly;
      const anthropicModel = patchAnthropicToolErrorResults(
        new ChatAnthropic({
          model: config.model,
          apiKey,
          maxTokens: config.maxOutputTokens,
          ...(omitTemperature ? {} : { temperature: config.temperature }),
          clientOptions,
          ...(thinking ? { thinking } : {}),
          ...(outputConfig ? { outputConfig } : {})
        })
      );
      syncExplicitInputModalitiesProfile(anthropicModel, config);
      patchOfflineLocalTokenCounter(anthropicModel);
      return patchChatModelTransientRetry(
        anthropicModel,
        transientRetryOptions
      ) as unknown as BaseChatModel;
    }

    case "openai":
    case "openai-responses": {
      const isResponsesProtocol = config.provider === "openai-responses";
      if (!apiKey && (!baseUrl || envName)) {
        throw new Error(
          formatMissingApiKeyMessage(
            `${isResponsesProtocol ? "OpenAI Responses" : "OpenAI"} model ${config.model}`,
            envName
          )
        );
      }
      const isViaControlPlaneGateway = Boolean(
        options.gatewayRetry || options.resolveGatewayToken
      );
      const resolvedBaseUrl =
        !isViaControlPlaneGateway && baseUrl
          ? resolveOpenAICompatibleBaseUrl(config.provider, baseUrl)
          : baseUrl;
      const needsBaseUrlFallbackFetch =
        !isViaControlPlaneGateway &&
        Boolean(resolvedBaseUrl) &&
        resolvedBaseUrl === baseUrl &&
        !OPENAI_VERSIONED_BASE_RE.test(resolvedBaseUrl!);
      const openAiFetch = needsBaseUrlFallbackFetch
        ? wrapOpenAIBaseUrlFallbackFetch(
            effectiveFetch ?? globalThis.fetch,
            config.provider,
            resolvedBaseUrl!
          )
        : effectiveFetch;
      const reasoningEnabled = effectiveEffort !== null;
      const isGoogleOpenAICompat =
        isGoogleOpenAICompatibleEndpoint(resolvedBaseUrl) || isGeminiModelIdentifier(config.model);
      const supportsGoogleOffNone =
        isGoogleOpenAICompat &&
        (supportsGeminiOpenAINoneReasoningEffort(config.model) ||
          (!isGeminiModelIdentifier(config.model) &&
            isGoogleOpenAICompatibleEndpoint(resolvedBaseUrl) &&
            (config.supportedReasoningEfforts ?? []).includes("off")));
      const cleanedOpenAiModel = config.model.trim().replace(/^[^/]+\//, "");
      const isGpt5Family = /^gpt-5(?:$|[-_.])/i.test(cleanedOpenAiModel);
      const supportsGpt5OffNone =
        /^gpt-5\.[1-9](?:$|[-_.])/i.test(cleanedOpenAiModel) &&
        !/(?:^|[-_.])(?:pro|codex)(?:$|[-_.])/i.test(cleanedOpenAiModel);
      const offReasoning = explicitThinkingOff
        ? supportsGpt5OffNone
          ? ({ effort: "none" } as const)
          : /^gpt-5(?:$|[-_])/i.test(cleanedOpenAiModel)
            ? ({ effort: "minimal" } as const)
            : supportsGoogleOffNone
              ? ({ effort: "none" } as const)
              : undefined
        : undefined;
      const omitTemperatureForOpenAi =
        reasoningEnabled ||
        (explicitThinkingOff &&
          isGpt5Family &&
          !(
            offReasoning?.effort === "none" &&
            supportsOpenAITemperatureWithNoneReasoning(config.model)
          ));
      const configuration =
        resolvedBaseUrl || extraHeaders || openAiFetch
          ? {
              ...(resolvedBaseUrl ? { baseURL: resolvedBaseUrl } : {}),
              ...(extraHeaders ? { defaultHeaders: extraHeaders } : {}),
              ...(openAiFetch ? { fetch: openAiFetch } : {})
            }
          : undefined;
      const reasoningConfig =
        reasoningEnabled && effectiveEffort
          ? {
              effort: mapReasoningToOpenAI(effectiveEffort, config) as Exclude<
                ReasoningEffort,
                "off"
              >,
              ...(isResponsesProtocol ? { summary: "auto" as const } : {})
            }
          : offReasoning;
      // @langchain/openai 的 _getReasoningParams 仅对内置正则匹配的 gpt-5/gpt-6/o* 模型放行 reasoning；
      // 同步写入 modelKwargs 确保自定义别名、带前缀模型名与兼容端点均按协议发送推理档位。
      const reasoningModelKwargs = reasoningConfig
        ? isResponsesProtocol
          ? { reasoning: reasoningConfig }
          : { reasoning_effort: reasoningConfig.effort }
        : undefined;
      const fields: ChatOpenAIFields = {
        model: config.model,
        apiKey: apiKey || "EMPTY",
        temperature: omitTemperatureForOpenAi ? undefined : config.temperature,
        maxTokens: config.maxOutputTokens,
        streaming: true,
        ...(options.promptCacheKey && isOfficialOpenAIEndpoint(resolvedBaseUrl)
          ? { promptCacheKey: options.promptCacheKey }
          : {}),
        reasoning: reasoningConfig,
        ...(reasoningModelKwargs ? { modelKwargs: reasoningModelKwargs } : {}),
        configuration
      };
      if (isResponsesProtocol) {
        const responses = patchOpenAIResponsesMultimodalContent(new ChatOpenAIResponses(fields));
        syncExplicitInputModalitiesProfile(responses, config);
        patchOfflineLocalTokenCounter(responses);
        return patchChatModelTransientRetry(
          responses,
          transientRetryOptions
        ) as unknown as BaseChatModel;
      }
      const preserveReasoningContent =
        !isOfficialOpenAIEndpoint(resolvedBaseUrl) ||
        /(?:^|\/)(?:deepseek|glm)-/i.test(config.model);
      const maxTokensField = resolveOpenAICompletionsMaxTokensField(config);
      const completions = patchOpenAICompletionsMultimodalContent(
        /(?:^|\/)glm-/i.test(config.model)
          ? new GlmChatCompletions(fields)
          : new ChatOpenAICompletions(fields),
        { preserveReasoningContent, maxTokensField }
      );
      syncExplicitInputModalitiesProfile(completions, config);
      patchOfflineLocalTokenCounter(completions);
      return patchChatModelTransientRetry(
        completions,
        transientRetryOptions
      ) as unknown as BaseChatModel;
    }

    case "google-genai": {
      if (!apiKey) {
        throw new Error(formatMissingApiKeyMessage(`Google Gemini model ${config.model}`, envName));
      }
      const isViaControlPlaneGateway = Boolean(
        options.gatewayRetry || options.resolveGatewayToken
      );
      const { baseUrl: resolvedBaseUrl, fetchImpl: geminiFetch } =
        resolveGeminiDirectEndpointConfig(baseUrl, effectiveFetch, isViaControlPlaneGateway);
      const geminiModel = new GeminiChatModel({
        model: config.model,
        apiKey,
        baseUrl: resolvedBaseUrl,
        temperature: config.temperature,
        maxOutputTokens: config.maxOutputTokens,
        streaming: true,
        supportsVision: resolveModelInputModalities(config).includes("image"),
        supportsReasoning: Boolean(config.supportsReasoning),
        reasoningEffort: effectiveEffort,
        explicitThinkingOff,
        supportsImageGeneration: resolveModelOutputModalities(config).includes("image"),
        imageGenerationConfig: config.imageGenerationConfig ?? undefined,
        extraHeaders,
        fetchImpl: geminiFetch,
        viaControlPlaneGateway: isViaControlPlaneGateway
      });
      syncExplicitInputModalitiesProfile(geminiModel, config);
      patchOfflineLocalTokenCounter(geminiModel);
      return patchChatModelTransientRetry(
        geminiModel,
        transientRetryOptions
      ) as unknown as BaseChatModel;
    }

    case "deepseek": {
      if (!apiKey) {
        throw new Error(formatMissingApiKeyMessage(`DeepSeek model ${config.model}`, envName));
      }
      const isViaControlPlaneGateway = Boolean(
        options.gatewayRetry || options.resolveGatewayToken
      );
      const resolvedBaseUrl =
        !isViaControlPlaneGateway && baseUrl
          ? resolveOpenAICompatibleBaseUrl(config.provider, baseUrl)
          : baseUrl;
      const needsBaseUrlFallbackFetch =
        !isViaControlPlaneGateway &&
        Boolean(resolvedBaseUrl) &&
        resolvedBaseUrl === baseUrl &&
        !OPENAI_VERSIONED_BASE_RE.test(resolvedBaseUrl!);
      const deepSeekFetch = needsBaseUrlFallbackFetch
        ? wrapOpenAIBaseUrlFallbackFetch(
            effectiveFetch ?? globalThis.fetch,
            config.provider,
            resolvedBaseUrl!
          )
        : effectiveFetch;
      const configuration =
        resolvedBaseUrl || extraHeaders || deepSeekFetch
          ? {
              ...(resolvedBaseUrl ? { baseURL: resolvedBaseUrl } : {}),
              ...(extraHeaders ? { defaultHeaders: extraHeaders } : {}),
              ...(deepSeekFetch ? { fetch: deepSeekFetch } : {})
            }
          : undefined;
      const sendThinkingControls = supportsDeepSeekThinkingControls(config);
      const deepSeekEffort =
        sendThinkingControls && effectiveEffort
          ? mapReasoningToDeepSeek(effectiveEffort)
          : undefined;
      const deepSeekModelKwargs = sendThinkingControls
        ? explicitThinkingOff
          ? { thinking: { type: "disabled" } }
          : deepSeekEffort
            ? {
                thinking: { type: "enabled" },
                // ChatDeepSeek 继承自 ChatOpenAICompletions，其 _getReasoningParams 会过滤非 gpt-5/o* 模型名，
                // 因此通过 modelKwargs 显式下发顶层 reasoning_effort。
                reasoning_effort: deepSeekEffort
              }
            : undefined
        : undefined;
      const maxTokensField = resolveOpenAICompletionsMaxTokensField(config);
      const deepSeekModel = patchOpenAICompletionsMultimodalContent(
        new ChatDeepSeek({
          model: config.model,
          apiKey,
          temperature: effectiveEffort !== null ? undefined : config.temperature,
          maxTokens: config.maxOutputTokens,
          ...(deepSeekEffort ? { reasoning: { effort: deepSeekEffort } } : {}),
          ...(deepSeekModelKwargs ? { modelKwargs: deepSeekModelKwargs } : {}),
          configuration
        }),
        { preserveReasoningContent: true, maxTokensField }
      );
      syncExplicitInputModalitiesProfile(deepSeekModel, config);
      patchOfflineLocalTokenCounter(deepSeekModel);
      return patchChatModelTransientRetry(
        deepSeekModel,
        transientRetryOptions
      ) as unknown as BaseChatModel;
    }
  }
}

async function fetchJsonWithFallback(
  fetchImpl: typeof fetch,
  urls: string[],
  headerVariants: Array<Record<string, string>>
): Promise<{ payload: unknown; url: string; headers: Record<string, string> }> {
  let lastStatus = 0;
  let lastBody = "";

  for (const url of urls) {
    for (const headers of headerVariants) {
      const res = await fetchImpl(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(15_000)
      });

      if (res.ok) {
        return { payload: await res.json(), url, headers };
      }

      lastStatus = res.status;
      lastBody = (await res.text().catch(() => "")).slice(0, 240);

      // 仅在认证被拒绝时尝试下一种请求头；遇到 404 时尝试下一个 URL
      if (res.status === 401 || res.status === 403) {
        continue;
      }
      break;
    }

    if (lastStatus !== 404) {
      break;
    }
  }

  throw new Error(
    `Failed to fetch provider models (HTTP ${lastStatus})${lastBody ? `: ${lastBody}` : ""}`
  );
}

function toPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return undefined;
}

function toNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return undefined;
}

function parseDiscoveredReasoningEffort(raw: unknown): ReasoningEffort | undefined {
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

function parseDiscoveredReasoningEffortsWithWireMap(
  rawEfforts: unknown,
  rawDefaultEffort?: unknown
): {
  efforts: ReasoningEffort[];
  wireMap?: ReasoningEffortWireMap;
} {
  const rawValuesByCanonical = new Map<ReasoningEffort, string[]>();
  const registerRawValue = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const mapped = parseDiscoveredReasoningEffort(trimmed);
    if (!mapped) return;
    const list = rawValuesByCanonical.get(mapped) ?? [];
    if (!list.includes(trimmed)) {
      list.push(trimmed);
    }
    rawValuesByCanonical.set(mapped, list);
  };

  if (Array.isArray(rawEfforts)) {
    for (const item of rawEfforts) {
      registerRawValue(item);
    }
  }
  const hasExplicitList = rawValuesByCanonical.size > 0;
  if (rawDefaultEffort !== undefined) {
    registerRawValue(rawDefaultEffort);
  }

  const efforts = hasExplicitList
    ? REASONING_EFFORTS.filter((effort) => rawValuesByCanonical.has(effort))
    : [];

  const candidateWireMap: ReasoningEffortWireMap = {};
  for (const [canonical, rawValues] of rawValuesByCanonical.entries()) {
    if (canonical === "off") continue;
    // 若供应商原生支持标准档位名（如同时声明 minimal 与 low），优先保留标准值不覆盖；
    // 仅当该标准档位只能通过供应商别名表达（如仅声明 minimal）时记录出站映射。
    const hasCanonical = rawValues.some((v) => v.toLowerCase() === canonical);
    if (!hasCanonical && rawValues[0]) {
      candidateWireMap[canonical] = rawValues[0];
    }
  }

  const wireMap = normalizeReasoningEffortWireMap(candidateWireMap);
  return {
    efforts,
    ...(wireMap ? { wireMap } : {})
  };
}

function deduplicateAndSort(models: DiscoveredModel[]): DiscoveredModel[] {
  const map = new Map<string, DiscoveredModel>();
  for (const item of models) {
    if (!item.model) continue;
    if (!map.has(item.model)) {
      map.set(item.model, item);
    }
  }
  return Array.from(map.values()).sort((a, b) => a.model.localeCompare(b.model));
}

function parseOpenAiCompatibleModels(payload: unknown): DiscoveredModel[] {
  const rawList: unknown[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? Array.isArray((payload as { data?: unknown[] }).data)
        ? (payload as { data: unknown[] }).data
        : Array.isArray((payload as { models?: unknown[] }).models)
          ? (payload as { models: unknown[] }).models
          : []
      : [];

  const out: DiscoveredModel[] = [];
  for (const entry of rawList) {
    if (typeof entry === "string" && entry.trim()) {
      const id = entry.trim();
      out.push({ model: id, label: id });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const rawId =
      typeof obj.id === "string"
        ? obj.id
        : typeof obj.name === "string"
          ? obj.name
          : typeof obj.model === "string"
            ? obj.model
            : "";
    const id = rawId.trim();
    if (!id) continue;

    const rawLabel =
      typeof obj.display_name === "string" && obj.display_name.trim()
        ? obj.display_name.trim()
        : typeof obj.displayName === "string" && obj.displayName.trim()
          ? obj.displayName.trim()
          : typeof obj.name === "string" && obj.name.trim()
            ? obj.name.trim()
            : id;

    const topProvider =
      obj.top_provider && typeof obj.top_provider === "object" && !Array.isArray(obj.top_provider)
        ? (obj.top_provider as Record<string, unknown>)
        : undefined;
    const architecture =
      obj.architecture && typeof obj.architecture === "object" && !Array.isArray(obj.architecture)
        ? (obj.architecture as Record<string, unknown>)
        : undefined;
    const modalitiesObj =
      obj.modalities && typeof obj.modalities === "object" && !Array.isArray(obj.modalities)
        ? (obj.modalities as Record<string, unknown>)
        : undefined;

    const explicitInputModalities = normalizeModalities(
      architecture?.input_modalities ?? modalitiesObj?.input,
      []
    );
    const explicitOutputModalities = normalizeModalities(
      architecture?.output_modalities ?? modalitiesObj?.output,
      []
    );

    const supportedParams = Array.isArray(obj.supported_parameters)
      ? obj.supported_parameters
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim().toLowerCase())
      : [];
    const reasoningObj =
      obj.reasoning && typeof obj.reasoning === "object" && !Array.isArray(obj.reasoning)
        ? (obj.reasoning as Record<string, unknown>)
        : undefined;

    const rawEffortsSource =
      reasoningObj?.supported_efforts ??
      obj.supported_reasoning_efforts ??
      obj.reasoning_efforts;
    const rawDefaultEffortSource =
      reasoningObj?.default_effort ?? obj.default_reasoning_effort;
    const parsedEfforts = parseDiscoveredReasoningEffortsWithWireMap(
      rawEffortsSource,
      rawDefaultEffortSource
    );
    const rawExplicitEfforts = parsedEfforts.efforts;
    const explicitDefaultEffort = parseDiscoveredReasoningEffort(rawDefaultEffortSource);
    const hasReasoningParam =
      supportedParams.includes("reasoning") ||
      supportedParams.includes("include_reasoning") ||
      supportedParams.includes("reasoning_effort");
    const hasActiveExplicitEffort =
      rawExplicitEfforts.some((effort) => effort !== "off") ||
      (explicitDefaultEffort !== undefined && explicitDefaultEffort !== "off");

    let supportsReasoning: boolean | undefined;
    if (typeof obj.reasoning === "boolean") {
      supportsReasoning = obj.reasoning || hasReasoningParam || hasActiveExplicitEffort;
    } else if (reasoningObj || hasReasoningParam || hasActiveExplicitEffort) {
      supportsReasoning = true;
    } else if (supportedParams.length > 0) {
      supportsReasoning = false;
    }

    const supportedReasoningEfforts =
      supportsReasoning && rawExplicitEfforts.length > 0
        ? explicitDefaultEffort && !rawExplicitEfforts.includes(explicitDefaultEffort)
          ? sortUniqueReasoningEfforts([...rawExplicitEfforts, explicitDefaultEffort])
          : rawExplicitEfforts
        : undefined;
    const reasoningEffortWireMap = supportsReasoning ? parsedEfforts.wireMap : undefined;
    const defaultReasoningEffort =
      supportsReasoning && explicitDefaultEffort ? explicitDefaultEffort : undefined;

    const pricingObj =
      obj.pricing && typeof obj.pricing === "object" && !Array.isArray(obj.pricing)
        ? (obj.pricing as Record<string, unknown>)
        : undefined;
    const promptPerTok = toNonNegativeNumber(pricingObj?.prompt);
    const completionPerTok = toNonNegativeNumber(pricingObj?.completion);
    const inputPricePerMtok =
      promptPerTok !== undefined ? Number((promptPerTok * 1_000_000).toFixed(4)) : undefined;
    const outputPricePerMtok =
      completionPerTok !== undefined ? Number((completionPerTok * 1_000_000).toFixed(4)) : undefined;

    out.push({
      model: id,
      label: rawLabel,
      contextWindowTokens: toPositiveInt(
        obj.context_length ??
          topProvider?.context_length ??
          obj.context_window ??
          obj.input_token_limit
      ),
      maxOutputTokens: toPositiveInt(
        obj.max_output_tokens ??
          topProvider?.max_completion_tokens ??
          topProvider?.max_output_tokens ??
          obj.max_completion_tokens ??
          obj.output_token_limit
      ),
      ownedBy: typeof obj.owned_by === "string" ? obj.owned_by : undefined,
      ...(explicitInputModalities.length > 0
        ? {
            inputModalities: explicitInputModalities,
            supportsVision: explicitInputModalities.includes("image")
          }
        : {}),
      ...(explicitOutputModalities.length > 0
        ? {
            outputModalities: explicitOutputModalities,
            supportsImageGeneration: explicitOutputModalities.includes("image"),
            supportsVideoGeneration: explicitOutputModalities.includes("video")
          }
        : {}),
      ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
      ...(supportedReasoningEfforts ? { supportedReasoningEfforts } : {}),
      ...(reasoningEffortWireMap ? { reasoningEffortWireMap } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      ...(inputPricePerMtok !== undefined ? { inputPricePerMtok } : {}),
      ...(outputPricePerMtok !== undefined ? { outputPricePerMtok } : {})
    });
  }
  return deduplicateAndSort(out);
}

/**
 * 直接从已配置的 LLM provider endpoint 获取可用模型列表。
 * @author ding.shichen
 */
export async function fetchProviderModels(
  input: FetchProviderModelsInput,
  options: ModelFactoryOptions = {}
): Promise<DiscoveredModel[]> {
  if (input.type === "mock") {
    return [
      {
        model: "mock-echo-agent",
        label: "Mock Agent (Offline Test)",
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 16_384,
        ownedBy: "mock"
      }
    ];
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is not available in this runtime");
  }

  const apiKey = resolveApiKey(input, options);
  const envName = !input.apiKey?.trim() ? input.apiKeyEnv?.trim() : undefined;
  const customBase = normalizeBaseUrl(input.baseUrl);

  switch (input.type) {
    case "openai":
    case "openai-responses":
    case "deepseek": {
      if (!apiKey && (!customBase || envName)) {
        throw new Error(formatMissingApiKeyMessage(`${input.type} provider`, envName));
      }
      const base =
        customBase ??
        (input.type === "deepseek" ? "https://api.deepseek.com" : "https://api.openai.com/v1");
      const urls = OPENAI_VERSIONED_BASE_RE.test(base)
        ? [`${base}/models`]
        : [`${base}/models`, `${base}/v1/models`];
      const headers: Record<string, string> = { Accept: "application/json" };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const { payload, url: matchedUrl } = await fetchJsonWithFallback(fetchImpl, urls, [headers]);
      if (customBase) {
        const resolvedRoot = matchedUrl.replace(/\/models(?:\?.*)?$/i, "");
        rememberResolvedProviderBaseUrl(input.type, customBase, resolvedRoot);
      }
      return parseOpenAiCompatibleModels(payload);
    }

    case "anthropic": {
      if (!apiKey) {
        throw new Error(formatMissingApiKeyMessage("Anthropic provider", envName));
      }
      const base = customBase ?? "https://api.anthropic.com";
      const urls = /\/v1$/i.test(base)
        ? [`${base}/models?limit=1000`]
        : [`${base}/v1/models?limit=1000`, `${base}/models?limit=1000`];
      const headerVariants: Array<Record<string, string>> = [
        {
          Accept: "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01"
        }
      ];
      if (customBase) {
        headerVariants.push({
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`
        });
      }

      const { payload } = await fetchJsonWithFallback(fetchImpl, urls, headerVariants);
      return parseOpenAiCompatibleModels(payload);
    }

    case "google-genai": {
      if (!apiKey) {
        throw new Error(formatMissingApiKeyMessage("Google Gemini provider", envName));
      }
      const base = customBase ?? "https://generativelanguage.googleapis.com";
      const urls = /\/v\d+(?:beta|alpha)?$/i.test(base)
        ? [`${base}/models?pageSize=1000`]
        : [`${base}/v1beta/models?pageSize=1000`, `${base}/v1/models?pageSize=1000`];
      const headerVariants: Array<Record<string, string>> = [
        {
          Accept: "application/json",
          "x-goog-api-key": apiKey
        }
      ];
      if (customBase) {
        headerVariants.push({
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`
        });
      }

      const {
        payload: firstPayload,
        url: matchedUrl,
        headers: matchedHeaders
      } = await fetchJsonWithFallback(fetchImpl, urls, headerVariants);
      if (customBase && !GEMINI_VERSIONED_BASE_RE.test(customBase)) {
        const resolvedRoot = matchedUrl.replace(/\/models(?:\?.*)?$/i, "");
        rememberResolvedProviderBaseUrl("google-genai", customBase, resolvedRoot);
      }

      const rawModels: unknown[] = [];
      const seenPageTokens = new Set<string>();
      const readPageModels = (pagePayload: unknown): { items: unknown[]; nextPageToken: string } => {
        if (!pagePayload || typeof pagePayload !== "object") {
          return { items: [], nextPageToken: "" };
        }
        const rec = pagePayload as { models?: unknown; nextPageToken?: unknown };
        const items = Array.isArray(rec.models) ? rec.models : [];
        const nextPageToken =
          typeof rec.nextPageToken === "string" ? rec.nextPageToken.trim() : "";
        return { items, nextPageToken };
      };

      let page = readPageModels(firstPayload);
      rawModels.push(...page.items);
      let pageCount = 1;

      while (
        page.nextPageToken &&
        !seenPageTokens.has(page.nextPageToken) &&
        pageCount < MAX_GEMINI_MODEL_DISCOVERY_PAGES
      ) {
        seenPageTokens.add(page.nextPageToken);
        const nextUrl = new URL(matchedUrl);
        nextUrl.searchParams.set("pageToken", page.nextPageToken);
        const res = await fetchImpl(nextUrl.toString(), {
          method: "GET",
          headers: matchedHeaders,
          signal: AbortSignal.timeout(15_000)
        });
        if (!res.ok) {
          const errBody = (await res.text().catch(() => "")).slice(0, 240);
          throw new Error(
            `Failed to fetch provider models (HTTP ${res.status})${errBody ? `: ${errBody}` : ""}`
          );
        }
        page = readPageModels(await res.json());
        rawModels.push(...page.items);
        pageCount += 1;
      }

      const out: DiscoveredModel[] = [];
      for (const entry of rawModels) {
        if (!entry || typeof entry !== "object") continue;
        const obj = entry as Record<string, unknown>;
        const methods = obj.supportedGenerationMethods;
        const hasGenerateContent = Array.isArray(methods) && methods.includes("generateContent");
        const hasPredict = Array.isArray(methods) && methods.includes("predict");
        if (Array.isArray(methods) && methods.length > 0 && !hasGenerateContent && !hasPredict) {
          continue;
        }
        const rawName = typeof obj.name === "string" ? obj.name : "";
        const model = rawName.replace(/^models\//, "").trim();
        if (!model) continue;
        const label =
          typeof obj.displayName === "string" && obj.displayName.trim()
            ? obj.displayName.trim()
            : model;
        const supportsImageGeneration =
          hasPredict || isImagenModel(model) || /-image(?:-|$)/i.test(model);
        out.push({
          model,
          label,
          contextWindowTokens: toPositiveInt(obj.inputTokenLimit),
          maxOutputTokens: toPositiveInt(obj.outputTokenLimit),
          ...(supportsImageGeneration
            ? {
                supportsImageGeneration: true,
                outputModalities: isImagenModel(model) ? ["image"] : ["text", "image"]
              }
            : {}),
          ownedBy: "google"
        });
      }
      return deduplicateAndSort(out);
    }
  }
}
