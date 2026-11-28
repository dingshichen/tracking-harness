import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { LlmProviderIdSchema, type LlmProviderId } from "@tracking-harness/protocol";
import type { AuthService } from "../auth/auth-service.js";
import { HttpError, newId } from "../errors.js";
import type { AuditService } from "../services/audit-service.js";
import type { ProviderModelService } from "../services/provider-model-service.js";
import type { QuotaUsageService } from "../services/quota-usage-service.js";
import { extractUsageFromJsonObject, SseUsageAccumulator } from "./usage-extractor.js";

export interface LlmProxyDeps {
  authService: AuthService;
  providerModelService: ProviderModelService;
  quotaUsageService: QuotaUsageService;
  auditService?: AuditService;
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

  // 智能去重：避免 base 已含 /v1 或 /v1beta 时再次拼接导致 /v1/v1/...
  if (/\/v1$/i.test(base) && /^v1\//i.test(cleanRest)) {
    cleanRest = cleanRest.slice(3);
  } else if (/\/v1beta$/i.test(base) && /^v1beta\//i.test(cleanRest)) {
    cleanRest = cleanRest.slice(7);
  }

  const target = cleanRest ? `${base}/${cleanRest}` : base;

  // 清除客户端临时 ?key= 参数
  if (!rawQueryString) return target;
  const search = new URLSearchParams(rawQueryString);
  search.delete("key");
  const qs = search.toString();
  return qs ? `${target}?${qs}` : target;
}

function prepareOutboundBody(
  protocol: LlmProviderId,
  wildcardPath: string,
  rawBody: unknown
): { body?: string | Uint8Array; isStreamingRequest: boolean } {
  if (rawBody === undefined || rawBody === null) {
    return { isStreamingRequest: false };
  }
  if (typeof rawBody === "string" || Buffer.isBuffer(rawBody)) {
    return { body: rawBody, isStreamingRequest: false };
  }
  if (typeof rawBody === "object") {
    const obj = { ...(rawBody as Record<string, unknown>) };
    const isStream = obj.stream === true;
    if (
      isStream &&
      (protocol === "openai" || protocol === "deepseek") &&
      wildcardPath.includes("chat/completions") &&
      !obj.stream_options
    ) {
      obj.stream_options = { include_usage: true };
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
    const isEphemeral = req.headers["x-harness-session-ephemeral"] === "true";
    const sourceIp = extractClientIp(req);

    const requestId = newId("llmr");

    // 中控网关仅代理组织托管模型，强制执行硬配额校验并写入企业合规审计日志
    try {
      await deps.quotaUsageService.assertWithinQuota({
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
        callSource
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

    const method = req.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    const { body } = hasBody
      ? prepareOutboundBody(protocol, wildcard, req.body)
      : { body: undefined };
    if (hasBody && body && !outboundHeaders.has("content-type")) {
      outboundHeaders.set("content-type", "application/json");
    }

    const startedAt = Date.now();
    let upstream: Response;
    try {
      upstream = await fetchImpl(targetUrl, {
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
        providerId: resolved.provider.id,
        modelId: resolved.model.id,
        providerType: protocol,
        modelKey: resolved.model.modelKey,
        billingSource,
        callSource,
        inputTokens: 0,
        outputTokens: 0,
        latencyMs,
        httpStatus: 502,
        status: "error",
        errorCode: "UPSTREAM_FETCH_ERROR"
      });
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
    const isSse = contentType.toLowerCase().includes("text/event-stream");

    if (upstream.ok && isSse && upstream.body) {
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

      const accumulator = new SseUsageAccumulator(protocol);
      const reader = upstream.body.getReader();
      let streamFailed = false;

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            accumulator.feed(value);
            reply.raw.write(Buffer.from(value));
          }
        }
      } catch {
        streamFailed = true;
      } finally {
        reply.raw.end();
        const usage = accumulator.finish();
        const latencyMs = Math.max(1, Date.now() - startedAt);
        await deps.quotaUsageService
          .recordUsage({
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
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            reasoningTokens: usage.reasoningTokens,
            inputPricePerMtok: resolved.model.inputPricePerMtok,
            outputPricePerMtok: resolved.model.outputPricePerMtok,
            latencyMs,
            httpStatus: upstream.status,
            status: streamFailed ? "error" : "ok",
            errorCode: streamFailed ? "STREAM_INTERRUPTED" : null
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
            result: streamFailed ? "failed" : "success",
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
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              latencyMs,
              httpStatus: upstream.status,
              ...(streamFailed ? { errorCode: "STREAM_INTERRUPTED" } : {})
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
            reasoningTokens: parsed.reasoningTokens ?? 0
          };
        }
      } catch {
        // 忽略无效 JSON
      }
    }

    await deps.quotaUsageService
      .recordUsage({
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
        inputTokens: extracted.inputTokens,
        outputTokens: extracted.outputTokens,
        cachedInputTokens: extracted.cachedInputTokens,
        reasoningTokens: extracted.reasoningTokens,
        inputPricePerMtok: resolved.model.inputPricePerMtok,
        outputPricePerMtok: resolved.model.outputPricePerMtok,
        latencyMs,
        httpStatus: upstream.status,
        status: upstream.ok ? "ok" : "error",
        errorCode: upstream.ok ? null : `UPSTREAM_HTTP_${upstream.status}`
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
  };

  app.all("/llm/:protocol/:modelId/*", handler);
  app.all("/llm/:protocol/:modelId", handler);
}
