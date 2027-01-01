import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  LlmProviderIdSchema,
  ReasoningEffortSchema,
  type LlmProviderId,
  type ReasoningEffort
} from "@tracking-harness/protocol";
import {
  buildOpenAIPromptCacheKey,
  isOfficialOpenAIEndpoint,
  normalizeOpenAICompletionsMessages,
  normalizeOpenAIResponsesInput,
  rememberResolvedProviderBaseUrl,
  resolveGeminiCompatibleBaseUrl,
  resolveOpenAICompatibleBaseUrl
} from "@tracking-harness/harness-core";
import { extractClientIp } from "../auth/auth-middleware.js";
import type { AuthService } from "../auth/auth-service.js";
import { HttpError, newId } from "../errors.js";
import type { ControlPlaneLifecycleController } from "../lifecycle-controller.js";
import type { AuditService } from "../services/audit-service.js";
import type { ProviderModelService } from "../services/provider-model-service.js";
import type { QuotaUsageService } from "../services/quota-usage-service.js";
import {
  applyOutputTokenCap,
  estimateLlmRequestBudget,
  getProtocolMinOutputTokens
} from "./quota-estimator.js";
import {
  extractUsageFromJsonObject,
  GeminiJsonStreamUsageAccumulator,
  SseUsageAccumulator
} from "./usage-extractor.js";

export interface LlmProxyDeps {
  authService: AuthService;
  providerModelService: ProviderModelService;
  quotaUsageService: QuotaUsageService;
  auditService?: AuditService;
  lifecycle?: ControlPlaneLifecycleController;
  fetchImpl?: typeof fetch;
}

const DEFAULT_UPSTREAM_BASE: Record<Exclude<LlmProviderId, "mock">, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  "openai-responses": "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com",
  "google-genai": "https://generativelanguage.googleapis.com"
};

type CustomProviderAuthMode = "native" | "bearer";

const MAX_RESOLVED_AUTH_MODE_CACHE = 128;
const resolvedProviderAuthModeCache = new Map<string, CustomProviderAuthMode>();

function normalizeProviderBaseUrlKey(rawBaseUrl: string): string {
  return rawBaseUrl.trim().replace(/\/+$/, "");
}

function buildProviderAuthModeCacheKey(
  protocol: "anthropic" | "google-genai",
  configuredBaseUrl: string
): string {
  return `${protocol}::${normalizeProviderBaseUrlKey(configuredBaseUrl)}`;
}

/**
 * 判断 `anthropic` / `google-genai` 供应商是否配置了非官方自定义 `baseUrl`。
 * 仅对自定义代理端点启用 401/403 `Authorization: Bearer` 鉴权回退，官方端点不误重试。
 *
 * @author ding.shichen
 */
function isCustomBearerFallbackEndpoint(
  protocol: Exclude<LlmProviderId, "mock">,
  configuredBaseUrl: string | null | undefined
): protocol is "anthropic" | "google-genai" {
  if (protocol !== "anthropic" && protocol !== "google-genai") {
    return false;
  }
  const trimmed = configuredBaseUrl?.trim();
  if (!trimmed) return false;
  try {
    const hostname = new URL(trimmed).hostname.toLowerCase();
    if (protocol === "anthropic") {
      return hostname !== "api.anthropic.com";
    }
    return hostname !== "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

function getRememberedProviderAuthMode(
  protocol: "anthropic" | "google-genai",
  configuredBaseUrl: string
): CustomProviderAuthMode | undefined {
  return resolvedProviderAuthModeCache.get(
    buildProviderAuthModeCacheKey(protocol, configuredBaseUrl)
  );
}

function rememberResolvedProviderAuthMode(
  protocol: "anthropic" | "google-genai",
  configuredBaseUrl: string,
  mode: CustomProviderAuthMode
): void {
  const key = buildProviderAuthModeCacheKey(protocol, configuredBaseUrl);
  resolvedProviderAuthModeCache.delete(key);
  resolvedProviderAuthModeCache.set(key, mode);
  if (resolvedProviderAuthModeCache.size > MAX_RESOLVED_AUTH_MODE_CACHE) {
    const oldest = resolvedProviderAuthModeCache.keys().next().value;
    if (oldest !== undefined) {
      resolvedProviderAuthModeCache.delete(oldest);
    }
  }
}

/**
 * 清空中控网关已缓存的自定义 Anthropic / Gemini 供应商鉴权模式（供测试隔离使用）。
 *
 * @author ding.shichen
 */
export function clearResolvedProviderAuthModeCache(): void {
  resolvedProviderAuthModeCache.clear();
}

function applyUpstreamAuthHeaders(
  headers: Headers,
  protocol: Exclude<LlmProviderId, "mock">,
  apiKey: string | null | undefined,
  authMode: CustomProviderAuthMode = "native"
): void {
  headers.delete("authorization");
  headers.delete("x-api-key");
  headers.delete("x-goog-api-key");

  if (protocol === "anthropic") {
    if (apiKey) {
      if (authMode === "bearer") {
        headers.set("authorization", `Bearer ${apiKey}`);
      } else {
        headers.set("x-api-key", apiKey);
      }
    }
    if (!headers.has("anthropic-version")) {
      headers.set("anthropic-version", "2023-06-01");
    }
  } else if (protocol === "google-genai") {
    if (apiKey) {
      if (authMode === "bearer") {
        headers.set("authorization", `Bearer ${apiKey}`);
      } else {
        headers.set("x-goog-api-key", apiKey);
      }
    }
  } else if (apiKey) {
    headers.set("authorization", `Bearer ${apiKey}`);
  }
}

const HOP_BY_HOP_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "accept-encoding",
  "te",
  "trailer",
  "upgrade",
  "authorization",
  "x-api-key",
  "x-goog-api-key"
]);

function extractInboundLlmToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    const val = auth.slice(7).trim();
    if (val) return val;
  }
  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim()) {
    return xApiKey.trim();
  }
  const xGoogKey = req.headers["x-goog-api-key"];
  if (typeof xGoogKey === "string" && xGoogKey.trim()) {
    return xGoogKey.trim();
  }
  const query = (req.query ?? {}) as Record<string, string | undefined>;
  if (typeof query.key === "string" && query.key.trim()) {
    return query.key.trim();
  }
  return null;
}

function buildUpstreamUrl(
  protocol: Exclude<LlmProviderId, "mock">,
  configuredBaseUrl: string | null | undefined,
  wildcardPath: string,
  rawQueryString: string
): string {
  const base = (configuredBaseUrl?.trim() || DEFAULT_UPSTREAM_BASE[protocol]).replace(/\/+$/, "");
  let cleanRest = wildcardPath.replace(/^\/+/, "");

  // 智能去重：避免 base 已含 /v1、/v1beta 或 /v1alpha 时再次拼接导致 /v1/v1/... 或 /v1/v1beta/...
  const baseVerMatch = base.match(/\/(v\d+(?:beta|alpha)?)$/i);
  if (baseVerMatch?.[1]) {
    if (protocol === "google-genai") {
      cleanRest = cleanRest.replace(/^v\d+(?:beta|alpha)?\//i, "");
    } else {
      const verPrefix = new RegExp(`^${baseVerMatch[1]}\\/`, "i");
      if (verPrefix.test(cleanRest)) {
        cleanRest = cleanRest.slice(baseVerMatch[1].length + 1);
      }
    }
  }

  const target = cleanRest ? `${base}/${cleanRest}` : base;

  // 清除客户端临时 ?key= 参数
  if (!rawQueryString) return target;
  const search = new URLSearchParams(rawQueryString);
  search.delete("key");
  const qs = search.toString();
  return qs ? `${target}?${qs}` : target;
}

function stripOfficialOpenAIReasoningContent(
  messages: unknown[]
): unknown[] {
  let changed = false;
  const next = messages.map((msg) => {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return msg;
    }
    const rec = msg as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(rec, "reasoning_content")) {
      return msg;
    }
    changed = true;
    const { reasoning_content: _ignored, ...rest } = rec;
    return rest;
  });
  return changed ? next : messages;
}

function applyOfficialOpenAIPromptCacheKey(
  protocol: Exclude<LlmProviderId, "mock">,
  obj: Record<string, unknown>,
  options?: { sessionId?: string | null; upstreamBaseUrl?: string | null }
): void {
  if (protocol !== "openai" && protocol !== "openai-responses") return;
  if (obj.prompt_cache_key !== undefined) return;
  if (!isOfficialOpenAIEndpoint(options?.upstreamBaseUrl)) return;
  const cacheKey = buildOpenAIPromptCacheKey(options?.sessionId);
  if (cacheKey) {
    obj.prompt_cache_key = cacheKey;
  }
}

function isNonChatMediaPath(
  protocol: Exclude<LlmProviderId, "mock">,
  wildcardPath: string
): boolean {
  const clean = wildcardPath.replace(/^\/+/, "");
  if (protocol === "google-genai") {
    return (
      /:predict\b/i.test(clean) ||
      /:predictLongRunning\b/i.test(clean) ||
      /(^|\/)operations\//i.test(clean) ||
      /(^|\/)files\//i.test(clean)
    );
  }
  if (protocol === "openai" || protocol === "openai-responses") {
    return /(^|\/)images\//i.test(clean) || /(^|\/)videos(\/|$)/i.test(clean);
  }
  return false;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function normalizeModelKeyForCompare(
  protocol: Exclude<LlmProviderId, "mock">,
  raw: string
): string {
  const trimmed = raw.trim();
  return protocol === "google-genai" ? trimmed.replace(/^models\//i, "") : trimmed;
}

function hasUnsafePathSequence(rawPath: string): boolean {
  if (rawPath.includes("\0") || rawPath.includes("\\")) return true;
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return true;
  const check = (value: string) => {
    const stripped = value.replace(/^\/+/, "");
    if (!stripped) return false;
    if (stripped.includes("//")) return true;
    const segments = stripped.split("/");
    return segments.some((seg) => seg === "." || seg === "..");
  };
  return check(rawPath) || check(decoded);
}

/**
 * 校验 LLM 网关允许的 HTTP 方法与子路径白名单，阻止路径穿越、管理端点越权与 Gemini 路径模型借壳。
 * @author ding.shichen
 */
function validateGatewayMethodAndPath(
  protocol: Exclude<LlmProviderId, "mock">,
  method: string,
  wildcardPath: string,
  authoritativeModelKey: string
): void {
  const cleanMethod = method.toUpperCase();
  if (cleanMethod !== "POST" && cleanMethod !== "GET") {
    throw new HttpError(403, "FORBIDDEN_LLM_ENDPOINT", "不允许的 HTTP 方法。");
  }
  if (hasUnsafePathSequence(wildcardPath)) {
    throw new HttpError(403, "FORBIDDEN_LLM_ENDPOINT", "检测到非法的网关请求路径。");
  }
  const cleanPath = wildcardPath.replace(/^\/+/, "").replace(/\/+$/, "");

  if (protocol === "openai") {
    if (
      cleanMethod === "POST" &&
      /^(?:v1\/)?(?:chat\/completions|images\/generations|images\/edits|videos)$/i.test(cleanPath)
    ) {
      return;
    }
    if (cleanMethod === "GET" && /^(?:v1\/)?videos\/[^/]+(?:\/content)?$/i.test(cleanPath)) {
      return;
    }
    throw new HttpError(403, "FORBIDDEN_LLM_ENDPOINT", `不允许访问 OpenAI 端点：${cleanMethod} /${cleanPath}`);
  }

  if (protocol === "openai-responses") {
    if (
      cleanMethod === "POST" &&
      /^(?:v1\/)?(?:responses|images\/generations|images\/edits|videos)$/i.test(cleanPath)
    ) {
      return;
    }
    if (cleanMethod === "GET" && /^(?:v1\/)?videos\/[^/]+(?:\/content)?$/i.test(cleanPath)) {
      return;
    }
    throw new HttpError(403, "FORBIDDEN_LLM_ENDPOINT", `不允许访问 Responses 端点：${cleanMethod} /${cleanPath}`);
  }

  if (protocol === "deepseek") {
    if (cleanMethod === "POST" && /^(?:v1\/)?chat\/completions$/i.test(cleanPath)) {
      return;
    }
    throw new HttpError(403, "FORBIDDEN_LLM_ENDPOINT", `不允许访问 DeepSeek 端点：${cleanMethod} /${cleanPath}`);
  }

  if (protocol === "anthropic") {
    if (cleanMethod === "POST" && /^(?:v1\/)?messages$/i.test(cleanPath)) {
      return;
    }
    throw new HttpError(403, "FORBIDDEN_LLM_ENDPOINT", `不允许访问 Anthropic 端点：${cleanMethod} /${cleanPath}`);
  }

  if (protocol === "google-genai") {
    const authModel = normalizeModelKeyForCompare("google-genai", authoritativeModelKey);
    if (cleanMethod === "POST") {
      const match = cleanPath.match(
        /^(?:v\d+(?:beta|alpha)?\/)?models\/([^/:]+):(?:generateContent|streamGenerateContent|predict|predictLongRunning)$/i
      );
      if (match?.[1]) {
        let reqModel = match[1];
        try {
          reqModel = decodeURIComponent(reqModel);
        } catch {
          throw new HttpError(403, "FORBIDDEN_LLM_ENDPOINT", "Gemini 模型路径编码无效。");
        }
        if (normalizeModelKeyForCompare("google-genai", reqModel) !== authModel) {
          throw new HttpError(403, "MODEL_MISMATCH", `请求路径模型 "${reqModel}" 与授权模型 "${authModel}" 不一致。`);
        }
        return;
      }
      throw new HttpError(403, "FORBIDDEN_LLM_ENDPOINT", `不允许访问 Gemini 端点：${cleanMethod} /${cleanPath}`);
    }
    // GET: 仅允许 Veo operation 轮询与生成文件下载
    const opWithModelMatch = cleanPath.match(/^(?:v\d+(?:beta|alpha)?\/)?models\/([^/]+)\/operations\/[^/]+$/i);
    if (opWithModelMatch?.[1]) {
      if (normalizeModelKeyForCompare("google-genai", opWithModelMatch[1]) !== authModel) {
        throw new HttpError(403, "MODEL_MISMATCH", `请求路径模型 "${opWithModelMatch[1]}" 与授权模型 "${authModel}" 不一致。`);
      }
      return;
    }
    if (
      /^(?:v\d+(?:beta|alpha)?\/)?operations\/[^/]+$/i.test(cleanPath) ||
      /^(?:v\d+(?:beta|alpha)?\/)?files\/[^/:]+:download$/i.test(cleanPath)
    ) {
      return;
    }
    throw new HttpError(403, "FORBIDDEN_LLM_ENDPOINT", `不允许访问 Gemini 端点：${cleanMethod} /${cleanPath}`);
  }
}

function validateMultipartModelField(
  protocol: Exclude<LlmProviderId, "mock">,
  rawBody: Buffer,
  contentType: string,
  authoritativeModelKey: string
): void {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = (boundaryMatch?.[1] ?? boundaryMatch?.[2])?.trim();
  if (!boundary) return;
  const text = rawBody.toString("latin1");
  const parts = text.split(`--${boundary}`);
  const expected = normalizeModelKeyForCompare(protocol, authoritativeModelKey);
  for (const part of parts) {
    if (!/content-disposition:\s*form-data/i.test(part)) continue;
    if (!/name="model"/i.test(part)) continue;
    const sepIdx = part.indexOf("\r\n\r\n");
    const altSepIdx = sepIdx >= 0 ? -1 : part.indexOf("\n\n");
    const headerEnd = sepIdx >= 0 ? sepIdx + 4 : altSepIdx >= 0 ? altSepIdx + 2 : -1;
    if (headerEnd < 0) continue;
    const value = part.slice(headerEnd).replace(/\r?\n--$/, "").trim();
    if (value && normalizeModelKeyForCompare(protocol, value) !== expected) {
      throw new HttpError(403, "MODEL_MISMATCH", `表单模型 "${value}" 与授权模型 "${expected}" 不一致。`);
    }
  }
}

function enforceBodyModelBinding(
  protocol: Exclude<LlmProviderId, "mock">,
  obj: Record<string, unknown>,
  authoritativeModelKey: string
): void {
  if (protocol === "google-genai") return;
  const expected = normalizeModelKeyForCompare(protocol, authoritativeModelKey);
  if (typeof obj.model === "string" && obj.model.trim()) {
    const requested = normalizeModelKeyForCompare(protocol, obj.model);
    if (requested !== expected) {
      throw new HttpError(403, "MODEL_MISMATCH", `请求体模型 "${requested}" 与授权模型 "${expected}" 不一致。`);
    }
  }
  obj.model = authoritativeModelKey;
}

async function fetchUpstreamWithSafeRedirects(
  fetchImpl: typeof fetch,
  targetUrl: string,
  init: { method: string; headers: Headers; body?: string | Uint8Array; signal?: AbortSignal }
): Promise<Response> {
  const isReadMethod = init.method === "GET" || init.method === "HEAD";
  if (!isReadMethod) {
    return fetchImpl(targetUrl, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: init.signal
    });
  }

  let currentUrl = targetUrl;
  let currentHeaders = init.headers;
  const maxRedirects = 3;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await fetchImpl(currentUrl, {
      method: init.method,
      headers: currentHeaders,
      redirect: "manual",
      signal: init.signal
    });
    if (!REDIRECT_STATUSES.has(res.status) || hop === maxRedirects) {
      return res;
    }
    const location = res.headers.get("location")?.trim();
    if (!location) {
      return res;
    }
    let nextUrl: URL;
    let prevUrl: URL;
    try {
      prevUrl = new URL(currentUrl);
      nextUrl = new URL(location, prevUrl);
    } catch {
      return res;
    }
    if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
      return res;
    }
    await res.body?.cancel?.().catch(() => {});
    const nextHeaders = new Headers(currentHeaders);
    // 跨源重定向严格剥离上游凭据头，防止 API Key 泄漏给签名存储域或第三方域名
    if (nextUrl.origin !== prevUrl.origin) {
      nextHeaders.delete("authorization");
      nextHeaders.delete("x-api-key");
      nextHeaders.delete("x-goog-api-key");
    }
    currentUrl = nextUrl.toString();
    currentHeaders = nextHeaders;
  }

  return fetchImpl(currentUrl, {
    method: init.method,
    headers: currentHeaders,
    redirect: "manual",
    signal: init.signal
  });
}

function prepareOutboundBody(
  protocol: Exclude<LlmProviderId, "mock">,
  wildcardPath: string,
  rawBody: unknown,
  effectiveMaxOutputTokens?: number | null,
  cacheOptions?: {
    sessionId?: string | null;
    upstreamBaseUrl?: string | null;
    contentType?: string;
    authoritativeModelKey?: string;
  }
): { body?: string | Uint8Array; isStreamingRequest: boolean } {
  if (rawBody === undefined || rawBody === null) {
    return { isStreamingRequest: false };
  }
  const isNonChatMedia = isNonChatMediaPath(protocol, wildcardPath);
  const contentTypeLower = (cacheOptions?.contentType ?? "").toLowerCase();
  const isBinaryOrMultipart =
    Buffer.isBuffer(rawBody) &&
    (contentTypeLower.includes("multipart/form-data") ||
      contentTypeLower.includes("application/octet-stream"));
  if (isBinaryOrMultipart) {
    if (
      contentTypeLower.includes("multipart/form-data") &&
      cacheOptions?.authoritativeModelKey
    ) {
      validateMultipartModelField(
        protocol,
        rawBody,
        cacheOptions.contentType ?? "",
        cacheOptions.authoritativeModelKey
      );
    }
    return { body: rawBody, isStreamingRequest: false };
  }

  const skipOutputCap = isNonChatMedia;
  const shouldInjectCacheKey =
    !isNonChatMedia &&
    (protocol === "openai" || protocol === "openai-responses") &&
    Boolean(cacheOptions?.sessionId) &&
    isOfficialOpenAIEndpoint(cacheOptions?.upstreamBaseUrl);

  if (typeof rawBody === "string" || Buffer.isBuffer(rawBody)) {
    const shouldInspectJson =
      Boolean(cacheOptions?.authoritativeModelKey) ||
      (!skipOutputCap &&
        effectiveMaxOutputTokens !== null &&
        effectiveMaxOutputTokens !== undefined) ||
      shouldInjectCacheKey;
    if (shouldInspectJson) {
      try {
        const parsed = JSON.parse(typeof rawBody === "string" ? rawBody : rawBody.toString("utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = { ...(parsed as Record<string, unknown>) };
          if (cacheOptions?.authoritativeModelKey) {
            enforceBodyModelBinding(protocol, obj, cacheOptions.authoritativeModelKey);
          }
          if (
            protocol === "openai" &&
            wildcardPath.includes("chat/completions") &&
            isOfficialOpenAIEndpoint(cacheOptions?.upstreamBaseUrl) &&
            Array.isArray(obj.messages)
          ) {
            const stripped = stripOfficialOpenAIReasoningContent(obj.messages);
            if (stripped !== obj.messages) {
              obj.messages = stripped;
            }
          }
          if (shouldInjectCacheKey) {
            applyOfficialOpenAIPromptCacheKey(protocol, obj, cacheOptions);
          }
          if (
            !skipOutputCap &&
            effectiveMaxOutputTokens !== null &&
            effectiveMaxOutputTokens !== undefined
          ) {
            applyOutputTokenCap(protocol, obj, effectiveMaxOutputTokens);
          }
          return { body: JSON.stringify(obj), isStreamingRequest: obj.stream === true };
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        // 非 JSON 原样透传
      }
    }
    return { body: rawBody, isStreamingRequest: false };
  }
  if (typeof rawBody === "object") {
    const obj = { ...(rawBody as Record<string, unknown>) };
    if (cacheOptions?.authoritativeModelKey) {
      enforceBodyModelBinding(protocol, obj, cacheOptions.authoritativeModelKey);
    }
    const isStream = obj.stream === true;
    if (
      (protocol === "openai" || protocol === "deepseek") &&
      wildcardPath.includes("chat/completions")
    ) {
      if (Array.isArray(obj.messages)) {
        let nextMessages = normalizeOpenAICompletionsMessages(
          obj.messages as Array<{ content?: unknown }>
        ) as unknown[];
        if (protocol === "openai" && isOfficialOpenAIEndpoint(cacheOptions?.upstreamBaseUrl)) {
          nextMessages = stripOfficialOpenAIReasoningContent(nextMessages);
        }
        if (nextMessages !== obj.messages) {
          obj.messages = nextMessages;
        }
      }
      if (isStream && !obj.stream_options) {
        obj.stream_options = { include_usage: true };
      }
    }
    if (
      protocol === "openai-responses" &&
      wildcardPath.includes("responses") &&
      Array.isArray(obj.input)
    ) {
      const normalizedInput = normalizeOpenAIResponsesInput(obj.input);
      if (normalizedInput !== obj.input) {
        obj.input = normalizedInput;
      }
    }
    if (shouldInjectCacheKey) {
      applyOfficialOpenAIPromptCacheKey(protocol, obj, cacheOptions);
    }
    if (
      !skipOutputCap &&
      effectiveMaxOutputTokens !== null &&
      effectiveMaxOutputTokens !== undefined
    ) {
      applyOutputTokenCap(protocol, obj, effectiveMaxOutputTokens);
    }
    return { body: JSON.stringify(obj), isStreamingRequest: isStream };
  }
  return { isStreamingRequest: false };
}

/**
 * 注册中控多协议 LLM 透传网关路由：
 *   /llm/:protocol/:modelId/*
 * 负责短时凭证鉴权、权限校验、组织配额硬拦截、解密注入上游 API Key、流式透传与精确 usage 记账。
 * @author ding.shichen
 */
export function registerLlmProxyRoutes(app: FastifyInstance, deps: LlmProxyDeps): void {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const releaseLlm = deps.lifecycle?.trackLlmStream();
    try {
      return await executeLlmProxy(req, reply);
    } finally {
      releaseLlm?.();
    }
  };

  const executeLlmProxy = async (req: FastifyRequest, reply: FastifyReply) => {
    const params = req.params as { protocol: string; modelId: string; "*"?: string };
    const parsedProtocol = LlmProviderIdSchema.safeParse(params.protocol);
    if (!parsedProtocol.success || parsedProtocol.data === "mock") {
      throw new HttpError(400, "INVALID_LLM_PROTOCOL", `Unsupported LLM gateway protocol: ${params.protocol}`);
    }
    const protocol = parsedProtocol.data;
    let modelId: string;
    try {
      modelId = decodeURIComponent(params.modelId);
    } catch {
      throw new HttpError(400, "INVALID_MODEL_ID", "Invalid modelId encoding.");
    }
    const wildcard = params["*"] ?? "";

    const inboundToken = extractInboundLlmToken(req);
    if (!inboundToken) {
      throw new HttpError(401, "MISSING_LLM_TOKEN", "Missing LLM gateway execution token.");
    }

    const tokenClaims = await deps.authService.verifyLlmExecutionToken(inboundToken);
    const resolved = await deps.providerModelService.resolveGatewayModel(
      tokenClaims.orgId,
      tokenClaims.userId,
      modelId
    );
    if (resolved.model.providerType !== protocol) {
      throw new HttpError(
        400,
        "PROTOCOL_MISMATCH",
        `Model "${resolved.model.label}" expects protocol "${resolved.model.providerType}", got "${protocol}".`
      );
    }

    const billingSource = "org" as const;
    const callSourceHeader = req.headers["x-harness-call-source"];
    const callSource: "interactive" | "routine" =
      callSourceHeader === "routine" ? "routine" : "interactive";
    const sessionIdHeader = req.headers["x-harness-session-id"];
    const sessionId =
      (typeof sessionIdHeader === "string" && sessionIdHeader.trim()) ||
      tokenClaims.sessionId ||
      null;
    const runIdHeader = req.headers["x-harness-run-id"];
    const runId =
      typeof runIdHeader === "string" && /^[a-zA-Z0-9._:-]{1,96}$/.test(runIdHeader.trim())
        ? runIdHeader.trim()
        : null;
    const isEphemeral = req.headers["x-harness-session-ephemeral"] === "true";
    const sourceIp = extractClientIp(req) ?? null;

    const requestId = newId("llmr");
    const method = req.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    const reasoningEffort = resolveGatewayReasoningEffort(
      req.headers["x-harness-reasoning-effort"],
      protocol,
      hasBody ? req.body : undefined
    );
    const inboundContentType =
      typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined;

    // 严格校验 HTTP 方法、端点白名单、路径穿越与模型身份绑定（防止跨模型借壳与管理端点越权）
    try {
      validateGatewayMethodAndPath(protocol, method, wildcard, resolved.model.modelKey);
      if (hasBody && req.body !== undefined && req.body !== null) {
        if (
          Buffer.isBuffer(req.body) &&
          (inboundContentType ?? "").toLowerCase().includes("multipart/form-data")
        ) {
          validateMultipartModelField(
            protocol,
            req.body,
            inboundContentType ?? "",
            resolved.model.modelKey
          );
        } else if (typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
          enforceBodyModelBinding(
            protocol,
            { ...(req.body as Record<string, unknown>) },
            resolved.model.modelKey
          );
        } else if (typeof req.body === "string" || Buffer.isBuffer(req.body)) {
          try {
            const parsed = JSON.parse(
              typeof req.body === "string" ? req.body : req.body.toString("utf8")
            );
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              enforceBodyModelBinding(
                protocol,
                { ...(parsed as Record<string, unknown>) },
                resolved.model.modelKey
              );
            }
          } catch (parseErr) {
            if (parseErr instanceof HttpError) throw parseErr;
          }
        }
      }
    } catch (err) {
      const httpErr = err instanceof HttpError ? err : null;
      await deps.auditService
        ?.record({
          orgId: tokenClaims.orgId,
          actorUserId: tokenClaims.userId,
          action: "llm.invoke",
          targetType: "llm_model",
          targetId: resolved.model.id,
          sourceIp,
          result: "denied",
          detail: {
            requestId,
            workspaceId: tokenClaims.workspaceId,
            sessionId,
            ephemeral: isEphemeral,
            providerId: resolved.provider.id,
            providerType: protocol,
            modelKey: resolved.model.modelKey,
            billingSource,
            callSource,
            httpStatus: httpErr?.statusCode ?? 403,
            errorCode: httpErr?.code ?? "FORBIDDEN_LLM_ENDPOINT"
          }
        })
        .catch(() => {});
      throw err;
    }

    const budgetEstimate = hasBody
      ? estimateLlmRequestBudget(protocol, req.body, resolved.model.maxOutputTokens, wildcard)
      : { estimatedInputTokens: 1, requestedMaxOutputTokens: null, desiredOutputTokens: 1 };
    const minOutputTokens = hasBody ? getProtocolMinOutputTokens(protocol, wildcard) : 1;

    // 中控网关仅代理组织托管模型，放行前于事务内原子校验并预留硬配额，防止并发与单次大请求突破硬上限
    let reservation: Awaited<ReturnType<QuotaUsageService["reserveQuota"]>>;
    try {
      reservation = await deps.quotaUsageService.reserveQuota({
        requestId,
        orgId: tokenClaims.orgId,
        userId: tokenClaims.userId,
        workspaceId: tokenClaims.workspaceId,
        sessionId,
        providerId: resolved.provider.id,
        modelId: resolved.model.id,
        providerType: protocol,
        modelKey: resolved.model.modelKey,
        reasoningEffort,
        billingSource,
        callSource,
        estimatedInputTokens: budgetEstimate.estimatedInputTokens,
        desiredOutputTokens: budgetEstimate.desiredOutputTokens,
        minOutputTokens,
        inputPricePerMtok: resolved.model.inputPricePerMtok,
        outputPricePerMtok: resolved.model.outputPricePerMtok
      });
    } catch (err) {
      const httpErr = err instanceof HttpError ? err : null;
      await deps.auditService
        ?.record({
          orgId: tokenClaims.orgId,
          actorUserId: tokenClaims.userId,
          action: "llm.invoke",
          targetType: "llm_model",
          targetId: resolved.model.id,
          sourceIp,
          result: httpErr?.statusCode === 402 ? "denied" : "failed",
          detail: {
            requestId,
            workspaceId: tokenClaims.workspaceId,
            sessionId,
            ephemeral: isEphemeral,
            providerId: resolved.provider.id,
            providerType: protocol,
            modelKey: resolved.model.modelKey,
            reasoningEffort,
            billingSource,
            callSource,
            httpStatus: httpErr?.statusCode ?? 500,
            errorCode: httpErr?.code ?? "QUOTA_CHECK_ERROR"
          }
        })
        .catch(() => {});
      throw err;
    }

    let usageSettled = false;
    try {
      const rawQueryIndex = req.url.indexOf("?");
      const rawQueryString = rawQueryIndex >= 0 ? req.url.slice(rawQueryIndex + 1) : "";
      const isOpenAICompatProtocol =
        protocol === "openai" || protocol === "openai-responses" || protocol === "deepseek";
      const isGeminiProtocol = protocol === "google-genai";
      const configuredBaseUrl = resolved.provider.baseUrl?.trim() || null;
      const effectiveBaseUrl =
        isOpenAICompatProtocol && configuredBaseUrl
          ? resolveOpenAICompatibleBaseUrl(protocol, configuredBaseUrl) ?? configuredBaseUrl
          : isGeminiProtocol && configuredBaseUrl
            ? resolveGeminiCompatibleBaseUrl(configuredBaseUrl) ?? configuredBaseUrl
            : configuredBaseUrl;
      const targetUrl = buildUpstreamUrl(protocol, effectiveBaseUrl, wildcard, rawQueryString);

      const outboundHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower) || lower.startsWith("x-harness-")) continue;
        if (typeof v === "string") {
          outboundHeaders.set(k, v);
        } else if (Array.isArray(v)) {
          outboundHeaders.set(k, v.join(", "));
        }
      }

      const apiKey = resolved.apiKey;
      if (!apiKey && !resolved.provider.baseUrl) {
        throw new HttpError(
          400,
          "MISSING_UPSTREAM_KEY",
          `Provider "${resolved.provider.name}" has no configured API key.`
        );
      }

      const supportsBearerAuthFallback =
        Boolean(apiKey) && isCustomBearerFallbackEndpoint(protocol, configuredBaseUrl);
      const initialAuthMode: CustomProviderAuthMode =
        supportsBearerAuthFallback && configuredBaseUrl
          ? (getRememberedProviderAuthMode(protocol, configuredBaseUrl) ?? "native")
          : "native";
      applyUpstreamAuthHeaders(outboundHeaders, protocol, apiKey, initialAuthMode);

      const { body } = hasBody
        ? prepareOutboundBody(protocol, wildcard, req.body, reservation.effectiveMaxOutputTokens, {
            sessionId,
            upstreamBaseUrl: resolved.provider.baseUrl,
            contentType: inboundContentType,
            authoritativeModelKey: resolved.model.modelKey
          })
        : { body: undefined };
      if (hasBody && body && !outboundHeaders.has("content-type")) {
        outboundHeaders.set("content-type", "application/json");
      }

      const upstreamAbort = new AbortController();
      const onClientClose = () => {
        if (!reply.raw.writableEnded) {
          upstreamAbort.abort();
        }
      };
      reply.raw.on("close", onClientClose);

      const startedAt = Date.now();
      let upstream: Response;
      try {
        let activeTargetUrl = targetUrl;
        upstream = await fetchUpstreamWithSafeRedirects(fetchImpl, activeTargetUrl, {
          method,
          headers: outboundHeaders,
          body,
          signal: upstreamAbort.signal
        });
        if (
          upstream.status === 404 &&
          isOpenAICompatProtocol &&
          configuredBaseUrl &&
          effectiveBaseUrl === configuredBaseUrl &&
          !/\/v\d+(?:beta)?(?:\/openai)?$/i.test(configuredBaseUrl.replace(/\/+$/, "")) &&
          !/^v\d+(?:beta)?\//i.test(wildcard.replace(/^\/+/, ""))
        ) {
          const fallbackBaseUrl = `${configuredBaseUrl.replace(/\/+$/, "")}/v1`;
          const fallbackUrl = buildUpstreamUrl(protocol, fallbackBaseUrl, wildcard, rawQueryString);
          const fallbackUpstream = await fetchUpstreamWithSafeRedirects(fetchImpl, fallbackUrl, {
            method,
            headers: outboundHeaders,
            body,
            signal: upstreamAbort.signal
          });
          if (fallbackUpstream.status !== 404) {
            await upstream.body?.cancel?.().catch(() => {});
            rememberResolvedProviderBaseUrl(protocol, configuredBaseUrl, fallbackBaseUrl);
            upstream = fallbackUpstream;
            activeTargetUrl = fallbackUrl;
          } else {
            await fallbackUpstream.body?.cancel?.().catch(() => {});
          }
        } else if (
          upstream.status === 404 &&
          isGeminiProtocol &&
          configuredBaseUrl &&
          effectiveBaseUrl === configuredBaseUrl &&
          !/\/v\d+(?:beta|alpha)?$/i.test(configuredBaseUrl.replace(/\/+$/, "")) &&
          /^v1beta\//i.test(wildcard.replace(/^\/+/, ""))
        ) {
          const fallbackBaseUrl = `${configuredBaseUrl.replace(/\/+$/, "")}/v1`;
          const fallbackUrl = buildUpstreamUrl(protocol, fallbackBaseUrl, wildcard, rawQueryString);
          const fallbackUpstream = await fetchUpstreamWithSafeRedirects(fetchImpl, fallbackUrl, {
            method,
            headers: outboundHeaders,
            body,
            signal: upstreamAbort.signal
          });
          if (fallbackUpstream.status !== 404) {
            await upstream.body?.cancel?.().catch(() => {});
            rememberResolvedProviderBaseUrl(protocol, configuredBaseUrl, fallbackBaseUrl);
            upstream = fallbackUpstream;
            activeTargetUrl = fallbackUrl;
          } else {
            await fallbackUpstream.body?.cancel?.().catch(() => {});
          }
        } else if (
          upstream.status !== 404 &&
          upstream.status < 500 &&
          isGeminiProtocol &&
          configuredBaseUrl &&
          effectiveBaseUrl === configuredBaseUrl &&
          !/\/v\d+(?:beta|alpha)?$/i.test(configuredBaseUrl.replace(/\/+$/, "")) &&
          /^v1beta\//i.test(wildcard.replace(/^\/+/, ""))
        ) {
          rememberResolvedProviderBaseUrl(
            protocol,
            configuredBaseUrl,
            `${configuredBaseUrl.replace(/\/+$/, "")}/v1beta`
          );
        } else if (
          upstream.status !== 404 &&
          isOpenAICompatProtocol &&
          configuredBaseUrl &&
          effectiveBaseUrl === configuredBaseUrl
        ) {
          rememberResolvedProviderBaseUrl(protocol, configuredBaseUrl, configuredBaseUrl);
        }

        if (
          supportsBearerAuthFallback &&
          configuredBaseUrl &&
          (upstream.status === 401 || upstream.status === 403)
        ) {
          const alternateAuthMode: CustomProviderAuthMode =
            initialAuthMode === "native" ? "bearer" : "native";
          const fallbackHeaders = new Headers(outboundHeaders);
          applyUpstreamAuthHeaders(fallbackHeaders, protocol, apiKey, alternateAuthMode);
          const fallbackUpstream = await fetchUpstreamWithSafeRedirects(fetchImpl, activeTargetUrl, {
            method,
            headers: fallbackHeaders,
            body,
            signal: upstreamAbort.signal
          });
          if (fallbackUpstream.status !== 401 && fallbackUpstream.status !== 403) {
            await upstream.body?.cancel?.().catch(() => {});
            rememberResolvedProviderAuthMode(protocol, configuredBaseUrl, alternateAuthMode);
            upstream = fallbackUpstream;
          } else {
            await fallbackUpstream.body?.cancel?.().catch(() => {});
          }
        } else if (
          supportsBearerAuthFallback &&
          configuredBaseUrl &&
          upstream.status !== 401 &&
          upstream.status !== 403
        ) {
          rememberResolvedProviderAuthMode(protocol, configuredBaseUrl, initialAuthMode);
        }
      } catch (err) {
        reply.raw.off("close", onClientClose);
        const latencyMs = Math.max(1, Date.now() - startedAt);
        await deps.quotaUsageService.recordUsage({
          requestId,
          orgId: tokenClaims.orgId,
          userId: tokenClaims.userId,
          workspaceId: tokenClaims.workspaceId,
          sessionId,
          runId,
          providerId: resolved.provider.id,
          modelId: resolved.model.id,
          providerType: protocol,
          modelKey: resolved.model.modelKey,
          reasoningEffort,
          billingSource,
          callSource,
          inputTokens: 0,
          outputTokens: 0,
          latencyMs,
          ttftMs: null,
          httpStatus: 502,
          status: "error",
          errorCode: "UPSTREAM_FETCH_ERROR"
        });
        usageSettled = true;
        await deps.auditService
          ?.record({
            orgId: tokenClaims.orgId,
            actorUserId: tokenClaims.userId,
            action: "llm.invoke",
            targetType: "llm_model",
            targetId: resolved.model.id,
            sourceIp,
            result: "failed",
            detail: {
              requestId,
              workspaceId: tokenClaims.workspaceId,
              sessionId,
              runId,
              ephemeral: isEphemeral,
              providerId: resolved.provider.id,
              providerType: protocol,
              modelKey: resolved.model.modelKey,
              reasoningEffort,
              billingSource,
              callSource,
              latencyMs,
              httpStatus: 502,
              errorCode: "UPSTREAM_FETCH_ERROR"
            }
          })
          .catch(() => {});
        throw new HttpError(
          502,
          "UPSTREAM_FETCH_ERROR",
          err instanceof Error ? err.message : String(err)
        );
      }

      const contentType = upstream.headers.get("content-type") ?? "";
      const lowerContentType = contentType.toLowerCase();
      const isSse = lowerContentType.includes("text/event-stream");
      const isGeminiJsonArrayStream =
        protocol === "google-genai" &&
        /:streamGenerateContent\b/i.test(wildcard) &&
        lowerContentType.includes("application/json");

      if (upstream.ok && (isSse || isGeminiJsonArrayStream) && upstream.body) {
        const forwardHeaders: Record<string, string> = {};
        upstream.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower === "content-length" || lower === "transfer-encoding" || lower === "content-encoding") {
            return;
          }
          forwardHeaders[key] = value;
        });
        forwardHeaders["cache-control"] = "no-cache, no-transform";
        forwardHeaders["x-accel-buffering"] = "no";
        req.raw.socket?.setNoDelay?.(true);
        reply.raw.writeHead(upstream.status, forwardHeaders);
        reply.raw.flushHeaders?.();

        const accumulator = isGeminiJsonArrayStream
          ? new GeminiJsonStreamUsageAccumulator()
          : new SseUsageAccumulator(protocol);
        const reader = upstream.body.getReader();
        let streamFailed = false;
        let clientDisconnected = false;
        let streamFinished = false;
        let receivedBytes = 0;
        let ttftMs: number | null = null;

        const onResponseClose = () => {
          if (!streamFinished && !reply.raw.writableEnded) {
            clientDisconnected = true;
            streamFailed = true;
            upstreamAbort.abort();
            void reader.cancel().catch(() => {});
          }
        };
        const onResponseError = () => {
          if (!streamFinished) {
            streamFailed = true;
            upstreamAbort.abort();
            void reader.cancel().catch(() => {});
          }
        };
        const waitForWritableDrain = (): Promise<boolean> => {
          if (
            clientDisconnected ||
            streamFailed ||
            reply.raw.destroyed ||
            reply.raw.writableEnded ||
            upstreamAbort.signal.aborted
          ) {
            return Promise.resolve(false);
          }
          return new Promise<boolean>((resolve) => {
            let settled = false;
            const settle = (canContinue: boolean) => {
              if (settled) return;
              settled = true;
              reply.raw.off("drain", onDrain);
              reply.raw.off("close", onStop);
              reply.raw.off("error", onStop);
              reply.raw.off("finish", onStop);
              upstreamAbort.signal.removeEventListener("abort", onStop);
              resolve(canContinue);
            };
            const onDrain = () => settle(true);
            const onStop = () => settle(false);
            reply.raw.once("drain", onDrain);
            reply.raw.once("close", onStop);
            reply.raw.once("error", onStop);
            reply.raw.once("finish", onStop);
            upstreamAbort.signal.addEventListener("abort", onStop, { once: true });
          });
        };
        reply.raw.off("close", onClientClose);
        reply.raw.on("close", onResponseClose);
        reply.raw.on("error", onResponseError);

        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              receivedBytes += value.byteLength;
              if (ttftMs === null) {
                ttftMs = Math.max(1, Date.now() - startedAt);
              }
              accumulator.feed(value);
              if (clientDisconnected || reply.raw.destroyed || reply.raw.writableEnded) {
                streamFailed = true;
                break;
              }
              const okToContinue = reply.raw.write(Buffer.from(value));
              if (!okToContinue) {
                const drained = await waitForWritableDrain();
                if (!drained) {
                  streamFailed = true;
                  break;
                }
              }
            }
          }
        } catch {
          streamFailed = true;
        } finally {
          streamFinished = true;
          reply.raw.off("close", onResponseClose);
          if (streamFailed) {
            upstreamAbort.abort();
            void reader.cancel().catch(() => {});
          }
          try {
            if (!reply.raw.writableEnded && !reply.raw.destroyed) {
              reply.raw.end();
            }
          } catch {
            // 忽略已断开连接的收尾错误，确保后续用量记账与审计不中断
          }
          reply.raw.off("error", onResponseError);
          const rawUsage = accumulator.finish();
          // 流提前中断且上游未下发真实 usage 末帧时，启用输入预算与已收字节的保底估算，防止断连白嫖；
          // 若上游已下发非零真实 usage（如 Anthropic message_start），严格保留精确值。
          const shouldFallbackEstimate =
            streamFailed &&
            rawUsage.inputTokens === 0 &&
            rawUsage.outputTokens === 0 &&
            (receivedBytes > 0 || clientDisconnected);
          const usage = shouldFallbackEstimate
            ? {
                ...rawUsage,
                inputTokens: Math.max(1, budgetEstimate.estimatedInputTokens),
                outputTokens: receivedBytes > 0 ? Math.max(1, Math.ceil(receivedBytes / 16)) : 0
              }
            : rawUsage;
          const sseError = accumulator.getStreamError();
          const isError = streamFailed || sseError !== null;
          const errorCode = streamFailed ? "STREAM_INTERRUPTED" : (sseError?.code ?? null);
          const latencyMs = Math.max(1, Date.now() - startedAt);
          logGatewayTrace({
            requestId,
            sessionId,
            runId,
            protocol,
            modelKey: resolved.model.modelKey,
            reasoningEffort,
            status: isError ? "error" : "ok",
            httpStatus: upstream.status,
            errorCode,
            latencyMs,
            ttftMs,
            inputTokens: usage.inputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            cacheCreationInputTokens: usage.cacheCreationInputTokens,
            outputTokens: usage.outputTokens
          });
          await deps.quotaUsageService
            .recordUsage({
              requestId,
              orgId: tokenClaims.orgId,
              userId: tokenClaims.userId,
              workspaceId: tokenClaims.workspaceId,
              sessionId,
              runId,
              providerId: resolved.provider.id,
              modelId: resolved.model.id,
              providerType: protocol,
              modelKey: resolved.model.modelKey,
              reasoningEffort,
              billingSource,
              callSource,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cachedInputTokens: usage.cachedInputTokens,
              cacheCreationInputTokens: usage.cacheCreationInputTokens,
              reasoningTokens: usage.reasoningTokens,
              inputPricePerMtok: resolved.model.inputPricePerMtok,
              outputPricePerMtok: resolved.model.outputPricePerMtok,
              latencyMs,
              ttftMs,
              httpStatus: upstream.status,
              status: isError ? "error" : "ok",
              errorCode
            })
            .then(() => {
              usageSettled = true;
            })
            .catch(() => {});
          await deps.auditService
            ?.record({
              orgId: tokenClaims.orgId,
              actorUserId: tokenClaims.userId,
              action: "llm.invoke",
              targetType: "llm_model",
              targetId: resolved.model.id,
              sourceIp,
              result: isError ? "failed" : "success",
              detail: {
                requestId,
                workspaceId: tokenClaims.workspaceId,
                sessionId,
                runId,
                ephemeral: isEphemeral,
                providerId: resolved.provider.id,
                providerType: protocol,
                modelKey: resolved.model.modelKey,
                reasoningEffort,
                billingSource,
                callSource,
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                latencyMs,
                ttftMs,
                httpStatus: upstream.status,
                ...(errorCode ? { errorCode } : {}),
                ...(sseError?.message ? { errorMessage: sseError.message.slice(0, 300) } : {})
              }
            })
            .catch(() => {});
        }
        return reply;
      }

      // 非流式或错误响应
      const buf = Buffer.from(await upstream.arrayBuffer());
      reply.raw.off("close", onClientClose);
      const latencyMs = Math.max(1, Date.now() - startedAt);

      let extracted = {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        reasoningTokens: 0
      };
      if (upstream.ok && contentType.toLowerCase().includes("application/json")) {
        try {
          const json = JSON.parse(buf.toString("utf8"));
          const parsed = extractUsageFromJsonObject(protocol, json);
          if (parsed) {
            extracted = {
              inputTokens: parsed.inputTokens ?? 0,
              outputTokens: parsed.outputTokens ?? 0,
              cachedInputTokens: parsed.cachedInputTokens ?? 0,
              cacheCreationInputTokens: parsed.cacheCreationInputTokens ?? 0,
              reasoningTokens: parsed.reasoningTokens ?? 0
            };
          }
        } catch {
          // 忽略无效 JSON
        }
      }

      logGatewayTrace({
        requestId,
        sessionId,
        runId,
        protocol,
        modelKey: resolved.model.modelKey,
        reasoningEffort,
        status: upstream.ok ? "ok" : "error",
        httpStatus: upstream.status,
        latencyMs,
        ttftMs: null,
        inputTokens: extracted.inputTokens,
        cachedInputTokens: extracted.cachedInputTokens,
        cacheCreationInputTokens: extracted.cacheCreationInputTokens,
        outputTokens: extracted.outputTokens
      });

      await deps.quotaUsageService
        .recordUsage({
          requestId,
          orgId: tokenClaims.orgId,
          userId: tokenClaims.userId,
          workspaceId: tokenClaims.workspaceId,
          sessionId,
          runId,
          providerId: resolved.provider.id,
          modelId: resolved.model.id,
          providerType: protocol,
          modelKey: resolved.model.modelKey,
          reasoningEffort,
          billingSource,
          callSource,
          inputTokens: extracted.inputTokens,
          outputTokens: extracted.outputTokens,
          cachedInputTokens: extracted.cachedInputTokens,
          cacheCreationInputTokens: extracted.cacheCreationInputTokens,
          reasoningTokens: extracted.reasoningTokens,
          inputPricePerMtok: resolved.model.inputPricePerMtok,
          outputPricePerMtok: resolved.model.outputPricePerMtok,
          latencyMs,
          ttftMs: null,
          httpStatus: upstream.status,
          status: upstream.ok ? "ok" : "error",
          errorCode: upstream.ok ? null : `UPSTREAM_HTTP_${upstream.status}`
        })
        .then(() => {
          usageSettled = true;
        })
        .catch(() => {});
      await deps.auditService
        ?.record({
          orgId: tokenClaims.orgId,
          actorUserId: tokenClaims.userId,
          action: "llm.invoke",
          targetType: "llm_model",
          targetId: resolved.model.id,
          sourceIp,
          result: upstream.ok ? "success" : "failed",
          detail: {
            requestId,
            workspaceId: tokenClaims.workspaceId,
            sessionId,
            runId,
            ephemeral: isEphemeral,
            providerId: resolved.provider.id,
            providerType: protocol,
            modelKey: resolved.model.modelKey,
            reasoningEffort,
            billingSource,
            callSource,
            inputTokens: extracted.inputTokens,
            outputTokens: extracted.outputTokens,
            latencyMs,
            httpStatus: upstream.status,
            ...(!upstream.ok ? { errorCode: `UPSTREAM_HTTP_${upstream.status}` } : {})
          }
        })
        .catch(() => {});

      upstream.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (
          lower === "content-length" ||
          lower === "transfer-encoding" ||
          lower === "content-encoding"
        ) {
          return;
        }
        reply.header(key, value);
      });

      return reply.status(upstream.status).send(buf);
    } finally {
      if (reservation.reserved && !usageSettled) {
        await deps.quotaUsageService.releaseQuotaReservation(requestId).catch(() => {});
      }
    }
  };

  void app.register(async (scope) => {
    // 仅在 /llm/* 路由作用域透传 multipart/form-data 与二进制请求体（用于 OpenAI /images/edits 与 /videos 参考图上传）
    scope.addContentTypeParser(
      "multipart/form-data",
      { parseAs: "buffer", bodyLimit: 32 * 1024 * 1024 },
      (_req, payload, done) => {
        done(null, payload);
      }
    );
    scope.addContentTypeParser(
      "application/octet-stream",
      { parseAs: "buffer", bodyLimit: 32 * 1024 * 1024 },
      (_req, payload, done) => {
        done(null, payload);
      }
    );
    scope.post("/llm/:protocol/:modelId/*", handler);
    scope.get("/llm/:protocol/:modelId/*", handler);
    scope.post("/llm/:protocol/:modelId", handler);
    scope.get("/llm/:protocol/:modelId", handler);
  });
}

function parseReasoningEffortValue(raw: unknown): ReasoningEffort | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "none") return "off";
  const parsed = ReasoningEffortSchema.safeParse(normalized);
  return parsed.success ? parsed.data : null;
}

/**
 * 提取本次请求生效的推理强度：优先校验 `x-harness-reasoning-effort` 内部头（非法值忽略为 null，不阻断请求）；
 * 仅在内部头缺失时，按协议从 JSON 请求体保守推断明确的白名单值。
 * @author ding.shichen
 */
function resolveGatewayReasoningEffort(
  headerValue: string | string[] | undefined,
  protocol: LlmProviderId,
  body: unknown
): ReasoningEffort | null {
  const rawHeader = typeof headerValue === "string" ? headerValue.trim() : "";
  if (rawHeader.length > 0) {
    return parseReasoningEffortValue(rawHeader);
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || Buffer.isBuffer(body)) {
    return null;
  }
  const obj = body as Record<string, unknown>;
  if (protocol === "openai" || protocol === "openai-responses" || protocol === "deepseek") {
    if (
      protocol === "deepseek" &&
      obj.thinking &&
      typeof obj.thinking === "object" &&
      !Array.isArray(obj.thinking) &&
      (obj.thinking as Record<string, unknown>).type === "disabled"
    ) {
      return "off";
    }
    const direct = parseReasoningEffortValue(obj.reasoning_effort);
    if (direct) return direct;
    if (obj.reasoning && typeof obj.reasoning === "object" && !Array.isArray(obj.reasoning)) {
      return parseReasoningEffortValue((obj.reasoning as Record<string, unknown>).effort);
    }
    return null;
  }
  if (protocol === "anthropic") {
    if (obj.thinking && typeof obj.thinking === "object" && !Array.isArray(obj.thinking)) {
      if ((obj.thinking as Record<string, unknown>).type === "disabled") {
        return "off";
      }
    }
    if (
      obj.output_config &&
      typeof obj.output_config === "object" &&
      !Array.isArray(obj.output_config)
    ) {
      return parseReasoningEffortValue((obj.output_config as Record<string, unknown>).effort);
    }
    return null;
  }
  if (protocol === "google-genai") {
    const genCfg =
      obj.generationConfig &&
      typeof obj.generationConfig === "object" &&
      !Array.isArray(obj.generationConfig)
        ? (obj.generationConfig as Record<string, unknown>)
        : null;
    const thinkingCfg =
      genCfg?.thinkingConfig &&
      typeof genCfg.thinkingConfig === "object" &&
      !Array.isArray(genCfg.thinkingConfig)
        ? (genCfg.thinkingConfig as Record<string, unknown>)
        : null;
    if (!thinkingCfg) return null;
    const level = parseReasoningEffortValue(thinkingCfg.thinkingLevel);
    if (level) return level;
    if (thinkingCfg.thinkingBudget === 0) return "off";
  }
  return null;
}

function logGatewayTrace(fields: {
  requestId: string;
  sessionId: string | null;
  runId: string | null;
  protocol: string;
  modelKey: string;
  reasoningEffort: ReasoningEffort | null;
  status: string;
  httpStatus: number;
  errorCode?: string | null;
  latencyMs: number;
  ttftMs: number | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens?: number;
  outputTokens: number;
}): void {
  const envLevel = process.env.HARNESS_LOG_LEVEL?.trim().toLowerCase();
  if (envLevel === "silent" || (process.env.VITEST && envLevel !== "info")) {
    return;
  }
  const ts = new Date().toISOString();
  const fmt = process.env.HARNESS_LOG_FORMAT?.trim().toLowerCase();
  if (fmt === "json") {
    console.log(JSON.stringify({ ts, event: "llm-gateway.invoke", ...fields }));
    return;
  }
  const parts = [
    `req=${fields.requestId}`,
    ...(fields.sessionId ? [`session=${fields.sessionId}`] : []),
    ...(fields.runId ? [`run=${fields.runId}`] : []),
    `protocol=${fields.protocol}`,
    `model=${fields.modelKey}`,
    ...(fields.reasoningEffort ? [`effort=${fields.reasoningEffort}`] : []),
    `status=${fields.status}`,
    `http=${fields.httpStatus}`,
    ...(fields.errorCode ? [`errorCode=${fields.errorCode}`] : []),
    `latencyMs=${fields.latencyMs}`,
    ...(fields.ttftMs !== null ? [`ttftMs=${fields.ttftMs}`] : []),
    `inTok=${fields.inputTokens}`,
    `cachedTok=${fields.cachedInputTokens}`,
    ...(fields.cacheCreationInputTokens ? [`cacheCreateTok=${fields.cacheCreationInputTokens}`] : []),
    `outTok=${fields.outputTokens}`
  ];
  console.log(`${ts} [llm-gateway] ${parts.join(" ")}`);
}
