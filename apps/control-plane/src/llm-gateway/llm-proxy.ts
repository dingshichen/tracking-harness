import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { LlmProviderIdSchema, type LlmProviderId } from "@tracking-harness/protocol";
import {
  buildOpenAIPromptCacheKey,
  isOfficialOpenAIEndpoint,
  normalizeOpenAICompletionsMessages,
  normalizeOpenAIResponsesInput
} from "@tracking-harness/harness-core";
import type { AuthService } from "../auth/auth-service.js";
import { HttpError, newId } from "../errors.js";
import type { ControlPlaneLifecycleController } from "../lifecycle-controller.js";
import type { AuditService } from "../services/audit-service.js";
import type { ProviderModelService } from "../services/provider-model-service.js";
import type { QuotaUsageService } from "../services/quota-usage-service.js";
import { applyOutputTokenCap, estimateLlmRequestBudget } from "./quota-estimator.js";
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

function extractClientIp(req: FastifyRequest): string | null {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0]?.trim() || null;
  }
  return req.ip || null;
}

const DEFAULT_UPSTREAM_BASE: Record<Exclude<LlmProviderId, "mock">, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  "openai-responses": "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com",
  "google-genai": "https://generativelanguage.googleapis.com"
};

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

  // 智能去重：避免 base 已含 /v1、/v1beta 或 /v1alpha 时再次拼接导致 /v1/v1/...
  const baseVerMatch = base.match(/\/(v\d+(?:beta|alpha)?)$/i);
  if (baseVerMatch?.[1]) {
    const verPrefix = new RegExp(`^${baseVerMatch[1]}\\/`, "i");
    if (verPrefix.test(cleanRest)) {
      cleanRest = cleanRest.slice(baseVerMatch[1].length + 1);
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

async function fetchUpstreamWithSafeRedirects(
  fetchImpl: typeof fetch,
  targetUrl: string,
  init: { method: string; headers: Headers; body?: string | Uint8Array }
): Promise<Response> {
  const isReadMethod = init.method === "GET" || init.method === "HEAD";
  if (!isReadMethod) {
    return fetchImpl(targetUrl, {
      method: init.method,
      headers: init.headers,
      body: init.body
    });
  }

  let currentUrl = targetUrl;
  let currentHeaders = init.headers;
  const maxRedirects = 3;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await fetchImpl(currentUrl, {
      method: init.method,
      headers: currentHeaders,
      redirect: "manual"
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
    redirect: "manual"
  });
}

function prepareOutboundBody(
  protocol: Exclude<LlmProviderId, "mock">,
  wildcardPath: string,
  rawBody: unknown,
  effectiveMaxOutputTokens?: number | null,
  cacheOptions?: { sessionId?: string | null; upstreamBaseUrl?: string | null; contentType?: string }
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
    return { body: rawBody, isStreamingRequest: false };
  }

  const skipOutputCap = isNonChatMedia;
  const shouldInjectCacheKey =
    !isNonChatMedia &&
    (protocol === "openai" || protocol === "openai-responses") &&
    Boolean(cacheOptions?.sessionId) &&
    isOfficialOpenAIEndpoint(cacheOptions?.upstreamBaseUrl);

  if (typeof rawBody === "string" || Buffer.isBuffer(rawBody)) {
    if (
      (!skipOutputCap &&
        effectiveMaxOutputTokens !== null &&
        effectiveMaxOutputTokens !== undefined) ||
      shouldInjectCacheKey
    ) {
      try {
        const parsed = JSON.parse(typeof rawBody === "string" ? rawBody : rawBody.toString("utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = { ...(parsed as Record<string, unknown>) };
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
      } catch {
        // 非 JSON 原样透传
      }
    }
    return { body: rawBody, isStreamingRequest: false };
  }
  if (typeof rawBody === "object") {
    const obj = { ...(rawBody as Record<string, unknown>) };
    const isStream = obj.stream === true;
    if (
      (protocol === "openai" || protocol === "deepseek") &&
      wildcardPath.includes("chat/completions")
    ) {
      if (Array.isArray(obj.messages)) {
        const normalizedMessages = normalizeOpenAICompletionsMessages(
          obj.messages as Array<{ content?: unknown }>
        );
        if (normalizedMessages !== obj.messages) {
          obj.messages = normalizedMessages;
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
    const modelId = decodeURIComponent(params.modelId);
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
    const sourceIp = extractClientIp(req);

    const requestId = newId("llmr");
    const method = req.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    const budgetEstimate = hasBody
      ? estimateLlmRequestBudget(protocol, req.body, resolved.model.maxOutputTokens, wildcard)
      : { estimatedInputTokens: 1, requestedMaxOutputTokens: null, desiredOutputTokens: 1 };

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
        billingSource,
        callSource,
        estimatedInputTokens: budgetEstimate.estimatedInputTokens,
        desiredOutputTokens: budgetEstimate.desiredOutputTokens,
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
      const targetUrl = buildUpstreamUrl(
        protocol,
        resolved.provider.baseUrl,
        wildcard,
        rawQueryString
      );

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

      if (protocol === "anthropic") {
        if (apiKey) outboundHeaders.set("x-api-key", apiKey);
        if (!outboundHeaders.has("anthropic-version")) {
          outboundHeaders.set("anthropic-version", "2023-06-01");
        }
      } else if (protocol === "google-genai") {
        if (apiKey) outboundHeaders.set("x-goog-api-key", apiKey);
      } else if (apiKey) {
        outboundHeaders.set("authorization", `Bearer ${apiKey}`);
      }

      const inboundContentType =
        typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined;
      const { body } = hasBody
        ? prepareOutboundBody(protocol, wildcard, req.body, reservation.effectiveMaxOutputTokens, {
            sessionId,
            upstreamBaseUrl: resolved.provider.baseUrl,
            contentType: inboundContentType
          })
        : { body: undefined };
      if (hasBody && body && !outboundHeaders.has("content-type")) {
        outboundHeaders.set("content-type", "application/json");
      }

      const startedAt = Date.now();
      let upstream: Response;
      try {
        upstream = await fetchUpstreamWithSafeRedirects(fetchImpl, targetUrl, {
          method,
          headers: outboundHeaders,
          body
        });
      } catch (err) {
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
        let ttftMs: number | null = null;

        const onResponseClose = () => {
          if (!streamFinished && !reply.raw.writableEnded) {
            clientDisconnected = true;
            streamFailed = true;
            void reader.cancel().catch(() => {});
          }
        };
        const onResponseError = () => {
          if (!streamFinished) {
            streamFailed = true;
            void reader.cancel().catch(() => {});
          }
        };
        reply.raw.on("close", onResponseClose);
        reply.raw.on("error", onResponseError);

        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              if (ttftMs === null) {
                ttftMs = Math.max(1, Date.now() - startedAt);
              }
              accumulator.feed(value);
              if (clientDisconnected || reply.raw.destroyed || reply.raw.writableEnded) {
                streamFailed = true;
                break;
              }
              reply.raw.write(Buffer.from(value));
            }
          }
        } catch {
          streamFailed = true;
        } finally {
          streamFinished = true;
          reply.raw.off("close", onResponseClose);
          if (streamFailed) {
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
          const usage = accumulator.finish();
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
    scope.all("/llm/:protocol/:modelId/*", handler);
    scope.all("/llm/:protocol/:modelId", handler);
  });
}

function logGatewayTrace(fields: {
  requestId: string;
  sessionId: string | null;
  runId: string | null;
  protocol: string;
  modelKey: string;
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
