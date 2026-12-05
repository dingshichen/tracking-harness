import { ChatAnthropic } from "@langchain/anthropic";
import { ChatDeepSeek } from "@langchain/deepseek";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatOpenAI, type ChatOpenAIFields } from "@langchain/openai";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseMessage } from "@langchain/core/messages";
import type { ChatGenerationChunk } from "@langchain/core/outputs";
import type {
  DiscoveredModel,
  LlmProviderId,
  ModelConfig,
  ReasoningEffort
} from "@tracking-harness/protocol";
import { DeterministicMockChatModel } from "./mock-model.js";
import { GlmChatCompletions } from "./glm-tool-names.js";
import {
  createResilientGatewayFetch,
  isRetryableGatewayError,
  runWithGatewayRetry,
  sleepWithAbort
} from "../utils/resilient-gateway-fetch.js";

export interface ModelFactoryOptions {
  envLookup?: (key: string) => string | undefined;
  mockModelFactory?: (config: ModelConfig) => BaseChatModel;
  fetchImpl?: typeof fetch;
  /** 经中控网关调用时启用首包前瞬时网络/502/503/504 退避重试。 */
  gatewayRetry?: boolean;
  /** 透传给上游模型 SDK（例如中控 LLM 网关需要的会话/调用来源上下文头）。 */
  extraHeaders?: Record<string, string>;
}

export interface FetchProviderModelsInput {
  type: LlmProviderId;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
}

function mapReasoningToOpenAI(effort: Exclude<ReasoningEffort, "off">): "low" | "medium" | "high" {
  if (effort === "xhigh" || effort === "max") return "high";
  return effort;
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

const EFFORT_RANK: Record<ReasoningEffort, number> = {
  off: -1,
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4
};

/**
 * 根据模型的显式能力字段与当前推理档位（含 `off` 快速模式）解析实际生效的推理强度；
 * 不支持推理或显式关闭思考（`off`）时返回 null。
 * @author ding.shichen
 */
export function resolveEffectiveReasoningEffort(
  config: ModelConfig
): Exclude<ReasoningEffort, "off"> | null {
  if (!config.supportsReasoning || config.reasoningEffort === "off") {
    return null;
  }
  const supported = (config.supportedReasoningEfforts ?? []).filter(
    (e): e is Exclude<ReasoningEffort, "off"> => e !== "off"
  );
  if (supported.length === 0) {
    return config.reasoningEffort;
  }
  if (supported.includes(config.reasoningEffort)) {
    return config.reasoningEffort;
  }
  const targetRank = EFFORT_RANK[config.reasoningEffort];
  return [...supported].sort(
    (a, b) => Math.abs(EFFORT_RANK[a] - targetRank) - Math.abs(EFFORT_RANK[b] - targetRank)
  )[0]!;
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

/**
 * 修补 `@langchain/google-genai` `_streamResponseChunks` 未向 `handleLLMNewToken` 传递第 6 参数 `{ chunk }` 的问题，
 * 确保 LangGraph `messages` 流能实时捕获 Gemini 的思考分片与流式工具调用；
 * 当启用 `gatewayRetry` 时，在首包建立前自动对中控网关切换引发的瞬时网络/502/503/504 故障进行退避重试。
 *
 * @author ding.shichen
 */
function patchGoogleGenAiStreamChunks(
  model: ChatGoogleGenerativeAI,
  enableGatewayRetry = false
): ChatGoogleGenerativeAI {
  const origStream = model._streamResponseChunks.bind(model);
  model._streamResponseChunks = async function* (
    messages: BaseMessage[],
    options: ChatGoogleGenerativeAI["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const maxRetries = enableGatewayRetry ? 6 : 0;
    let totalWaitedMs = 0;
    for (let attempt = 0; ; attempt += 1) {
      let emittedAnyChunk = false;
      try {
        for await (const chunk of origStream(messages, options, undefined)) {
          emittedAnyChunk = true;
          await runManager?.handleLLMNewToken(
            chunk.text ?? "",
            undefined,
            undefined,
            undefined,
            undefined,
            { chunk }
          );
          yield chunk;
        }
        return;
      } catch (err) {
        if (
          emittedAnyChunk ||
          !enableGatewayRetry ||
          options?.signal?.aborted ||
          attempt >= maxRetries ||
          !isRetryableGatewayError(err)
        ) {
          throw err;
        }
        const delayMs = Math.min(4_000, 350 * Math.pow(2, attempt));
        if (totalWaitedMs + delayMs > 20_000) {
          throw err;
        }
        totalWaitedMs += delayMs;
        await sleepWithAbort(delayMs, options?.signal);
      }
    }
  };

  if (enableGatewayRetry) {
    const origGenerate = model._generate.bind(model);
    model._generate = async function (
      messages: BaseMessage[],
      options: ChatGoogleGenerativeAI["ParsedCallOptions"],
      runManager?: CallbackManagerForLLMRun
    ) {
      return runWithGatewayRetry(
        () => origGenerate(messages, options, runManager),
        { signal: options?.signal }
      );
    };
  }
  return model;
}

export function createChatModel(
  config: ModelConfig,
  options: ModelFactoryOptions = {}
): BaseChatModel {
  const apiKey = resolveApiKey(config, options);
  const envName = !config.apiKey?.trim() ? config.apiKeyEnv?.trim() : undefined;
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const extraHeaders = options.extraHeaders;
  const effectiveEffort = resolveEffectiveReasoningEffort(config);
  const explicitThinkingOff = Boolean(config.supportsReasoning && config.reasoningEffort === "off");
  const effectiveFetch = options.gatewayRetry
    ? createResilientGatewayFetch(options.fetchImpl ?? globalThis.fetch)
    : options.fetchImpl;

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
      const clientOptions =
        baseUrl || extraHeaders || effectiveFetch
          ? {
              ...(baseUrl ? { baseURL: baseUrl } : {}),
              ...(extraHeaders ? { defaultHeaders: extraHeaders } : {}),
              ...(effectiveFetch ? { fetch: effectiveFetch } : {})
            }
          : undefined;
      const thinkingEnabled = effectiveEffort !== null && config.maxOutputTokens > 1024;
      const thinkingBudget =
        thinkingEnabled && effectiveEffort
          ? Math.max(1024, Math.min(mapReasoningBudgetAnthropic(effectiveEffort), config.maxOutputTokens - 1024))
          : undefined;
      return new ChatAnthropic({
        model: config.model,
        apiKey,
        maxTokens: config.maxOutputTokens,
        // Anthropic 与 @langchain/anthropic 要求开启 extended thinking 时不得传入非 1 的 temperature
        ...(thinkingEnabled ? {} : { temperature: config.temperature }),
        clientOptions,
        thinking:
          thinkingEnabled && thinkingBudget !== undefined
            ? {
                type: "enabled",
                budget_tokens: thinkingBudget
              }
            : explicitThinkingOff
              ? { type: "disabled" }
              : undefined
      }) as unknown as BaseChatModel;
    }

    case "openai": {
      if (!apiKey && (!baseUrl || envName)) {
        throw new Error(formatMissingApiKeyMessage(`OpenAI model ${config.model}`, envName));
      }
      const reasoningEnabled = effectiveEffort !== null;
      const isOfficialOpenAiEndpoint =
        !baseUrl || /^https?:\/\/api\.openai\.com(?:\/|$)/i.test(baseUrl);
      const offReasoning = explicitThinkingOff
        ? /gpt-5\.[1-9]/i.test(config.model)
          ? ({ effort: "none" } as const)
          : /^gpt-5(?:$|[-_])/i.test(config.model)
            ? ({ effort: "minimal" } as const)
            : undefined
        : undefined;
      const isGpt5Family = /^gpt-5/i.test(config.model);
      const configuration =
        baseUrl || extraHeaders || effectiveFetch
          ? {
              ...(baseUrl ? { baseURL: baseUrl } : {}),
              ...(extraHeaders ? { defaultHeaders: extraHeaders } : {}),
              ...(effectiveFetch ? { fetch: effectiveFetch } : {})
            }
          : undefined;
      const fields: ChatOpenAIFields = {
        model: config.model,
        apiKey: apiKey || "EMPTY",
        temperature:
          reasoningEnabled || (explicitThinkingOff && isGpt5Family)
            ? undefined
            : config.temperature,
        maxTokens: config.maxOutputTokens,
        streaming: true,
        reasoning:
          reasoningEnabled && effectiveEffort
            ? {
                effort: mapReasoningToOpenAI(effectiveEffort),
                ...(isOfficialOpenAiEndpoint ? { summary: "auto" as const } : {})
              }
            : offReasoning,
        configuration
      };
      if (/(?:^|\/)glm-/i.test(config.model)) {
        fields.completions = new GlmChatCompletions(fields);
      }
      return new ChatOpenAI(fields) as unknown as BaseChatModel;
    }

    case "google-genai": {
      if (!apiKey) {
        throw new Error(formatMissingApiKeyMessage(`Google Gemini model ${config.model}`, envName));
      }
      const geminiModel = new ChatGoogleGenerativeAI({
        model: config.model,
        apiKey,
        maxOutputTokens: config.maxOutputTokens,
        temperature: config.temperature,
        baseUrl,
        streaming: true,
        ...(effectiveEffort !== null
          ? {
              thinkingConfig: {
                thinkingBudget: mapReasoningBudgetGemini(effectiveEffort),
                includeThoughts: true
              }
            }
          : explicitThinkingOff
            ? {
                thinkingConfig: {
                  thinkingBudget: 0
                }
              }
            : {}),
        ...(extraHeaders ? { customHeaders: extraHeaders } : {})
      });
      return patchGoogleGenAiStreamChunks(
        geminiModel,
        Boolean(options.gatewayRetry)
      ) as unknown as BaseChatModel;
    }

    case "deepseek": {
      if (!apiKey) {
        throw new Error(formatMissingApiKeyMessage(`DeepSeek model ${config.model}`, envName));
      }
      const configuration =
        baseUrl || extraHeaders || effectiveFetch
          ? {
              ...(baseUrl ? { baseURL: baseUrl } : {}),
              ...(extraHeaders ? { defaultHeaders: extraHeaders } : {}),
              ...(effectiveFetch ? { fetch: effectiveFetch } : {})
            }
          : undefined;
      return new ChatDeepSeek({
        model: config.model,
        apiKey,
        temperature: effectiveEffort !== null ? undefined : config.temperature,
        maxTokens: config.maxOutputTokens,
        configuration
      }) as unknown as BaseChatModel;
    }
  }
}

async function fetchJsonWithFallback(
  fetchImpl: typeof fetch,
  urls: string[],
  headerVariants: Array<Record<string, string>>
): Promise<unknown> {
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
        return res.json();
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
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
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

    out.push({
      model: id,
      label: rawLabel,
      contextWindowTokens: toPositiveInt(
        obj.context_length ?? obj.context_window ?? obj.input_token_limit
      ),
      maxOutputTokens: toPositiveInt(obj.max_output_tokens ?? obj.output_token_limit),
      ownedBy: typeof obj.owned_by === "string" ? obj.owned_by : undefined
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
    case "deepseek": {
      if (!apiKey && (!customBase || envName)) {
        throw new Error(formatMissingApiKeyMessage(`${input.type} provider`, envName));
      }
      const base =
        customBase ??
        (input.type === "deepseek" ? "https://api.deepseek.com" : "https://api.openai.com/v1");
      const urls = /\/v\d+(?:beta)?(?:\/openai)?$/i.test(base)
        ? [`${base}/models`]
        : [`${base}/models`, `${base}/v1/models`];
      const headers: Record<string, string> = { Accept: "application/json" };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const payload = await fetchJsonWithFallback(fetchImpl, urls, [headers]);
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

      const payload = await fetchJsonWithFallback(fetchImpl, urls, headerVariants);
      return parseOpenAiCompatibleModels(payload);
    }

    case "google-genai": {
      if (!apiKey) {
        throw new Error(formatMissingApiKeyMessage("Google Gemini provider", envName));
      }
      const base = customBase ?? "https://generativelanguage.googleapis.com";
      const urls = /\/v1(?:beta)?$/i.test(base)
        ? [`${base}/models?pageSize=1000`]
        : [`${base}/v1beta/models?pageSize=1000`];

      const payload = await fetchJsonWithFallback(fetchImpl, urls, [
        {
          Accept: "application/json",
          "x-goog-api-key": apiKey
        }
      ]);

      const rawModels =
        payload &&
        typeof payload === "object" &&
        Array.isArray((payload as { models?: unknown[] }).models)
          ? (payload as { models: unknown[] }).models
          : [];

      const out: DiscoveredModel[] = [];
      for (const entry of rawModels) {
        if (!entry || typeof entry !== "object") continue;
        const obj = entry as Record<string, unknown>;
        const methods = obj.supportedGenerationMethods;
        if (Array.isArray(methods) && !methods.includes("generateContent")) {
          continue;
        }
        const rawName = typeof obj.name === "string" ? obj.name : "";
        const model = rawName.replace(/^models\//, "").trim();
        if (!model) continue;
        const label =
          typeof obj.displayName === "string" && obj.displayName.trim()
            ? obj.displayName.trim()
            : model;
        out.push({
          model,
          label,
          contextWindowTokens: toPositiveInt(obj.inputTokenLimit),
          maxOutputTokens: toPositiveInt(obj.outputTokenLimit),
          ownedBy: "google"
        });
      }
      return deduplicateAndSort(out);
    }
  }
}
