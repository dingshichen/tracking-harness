import {
  isExpiredLlmGatewayTokenErrorText,
  type GatewayTokenResolver
} from "./gateway-token.js";

/**
 * 面向中控代理网关（/llm、/web-tools、/mcp-oauth）的瞬时故障自愈 fetch 封装。
 * - 仅在拿到响应头前遇到瞬时网络错误或 502/503/504 时按指数退避重试；
 * - 当提供 `resolveAuthToken` 时，每次请求动态注入最新短期执行令牌，并在命中中控 401 INVALID_LLM_TOKEN 时强制续期透明重放一次（发生在调用上游前，绝不重复扣费）；
 * - 绝不重试其他 4xx 业务错误（含 402 配额超限/429/上游鉴权失败）或流式输出开始后的中断。
 * @author ding.shichen
 */

export type GatewayAuthHeaderMode = "auto" | "bearer" | "x-api-key" | "x-goog-api-key";

/** 网关请求的重试次数、退避上限，以及动态令牌和认证头的注入方式。 */
export interface ResilientGatewayFetchOptions {
  /** 最大重试次数（不含首次尝试），默认 6 次。 */
  maxRetries?: number;
  /** 初始退避毫秒数，默认 350ms。 */
  initialDelayMs?: number;
  /** 单次最大退避毫秒数，默认 4000ms。 */
  maxDelayMs?: number;
  /** 累计等待时间上限毫秒数，默认 20000ms。 */
  maxTotalWaitMs?: number;
  /** 抖动比例（0~1），默认 0.2。 */
  jitterRatio?: number;
  /** 自定义 sleep 实现（测试注入）。 */
  sleepImpl?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  /** 自定义随机数函数（测试注入）。 */
  randomImpl?: () => number;
  /** 自定义时钟函数（测试注入，默认 `Date.now`）。 */
  nowImpl?: () => number;
  /** 每次发起请求前动态获取最新中控短期执行令牌，并在 401 INVALID_LLM_TOKEN 时强制续期重试一次。 */
  resolveAuthToken?: GatewayTokenResolver;
  /** 认证头注入模式，默认 auto（自动匹配既有 Authorization / x-api-key / x-goog-api-key）。 */
  authHeaderMode?: GatewayAuthHeaderMode;
}

const RETRYABLE_GATEWAY_STATUSES = new Set([502, 503, 504]);

const RETRYABLE_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED"
]);

/**
 * 判断 HTTP 状态码是否属于网关切换/重启期间的瞬时可重试状态码。
 * @author ding.shichen
 */
export function isRetryableGatewayStatus(status: number): boolean {
  return RETRYABLE_GATEWAY_STATUSES.has(status);
}

function extractErrorCode(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const rec = err as { code?: unknown; cause?: unknown; status?: unknown };
  if (typeof rec.code === "string" && rec.code) return rec.code;
  if (rec.cause && typeof rec.cause === "object") {
    const causeCode = (rec.cause as { code?: unknown }).code;
    if (typeof causeCode === "string" && causeCode) return causeCode;
  }
  return "";
}

function extractErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const rec = err as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  if (typeof rec.status === "number") return rec.status;
  if (typeof rec.statusCode === "number") return rec.statusCode;
  if (typeof rec.response?.status === "number") return rec.response.status;
  return undefined;
}

/**
 * 判断异常是否属于中控网关切换或短重启引发的瞬时网络/网关错误。
 * @author ding.shichen
 */
export function isRetryableGatewayError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && err.name === "AbortError") {
    return false;
  }
  const status = extractErrorStatus(err);
  if (status !== undefined) {
    return isRetryableGatewayStatus(status);
  }
  const code = extractErrorCode(err).toUpperCase();
  if (code && RETRYABLE_ERROR_CODES.has(code)) {
    return true;
  }
  const msg =
    err instanceof Error
      ? `${err.message} ${err.cause instanceof Error ? err.cause.message : ""}`.toLowerCase()
      : String(err).toLowerCase();
  if (
    /\b(400|401|402|403|404|422|429)\b/.test(msg) ||
    msg.includes("quota") ||
    msg.includes("unauthorized") ||
    msg.includes("aborted")
  ) {
    return false;
  }
  return (
    msg.includes("fetch failed") ||
    msg.includes("econnrefused") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("socket hang up") ||
    msg.includes("other side closed") ||
    msg.includes("network error") ||
    msg.includes("bad gateway") ||
    msg.includes("service unavailable") ||
    msg.includes("gateway timeout") ||
    /\b(502|503|504)\b/.test(msg)
  );
}

/**
 * 按 RFC 9110 §10.2.3 完整解析 HTTP `Retry-After` 响应头（支持非负秒数与 HTTP-date），
 * 不做本地退避上限截断，供调用方基于原始值与剩余等待预算决定等待或立即放弃重试。
 *
 * @author ding.shichen
 */
export function parseRetryAfterMs(
  headerVal: string | null | undefined,
  nowMs: number = Date.now()
): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  const asSeconds = Number(trimmed);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.round(asSeconds * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - nowMs;
    return delta > 0 ? Math.round(delta) : 0;
  }
  return null;
}

function extractRetryAfterHeaderFromError(err: unknown): string | null {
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

function createAbortError(): Error {
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

/** 可被取消的等待；调用方已经中止时不会继续空等重试间隔。 */
export async function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function computeDelayMs(
  attempt: number,
  initialDelayMs: number,
  maxDelayMs: number,
  jitterRatio: number,
  randomImpl: () => number,
  retryAfterMs: number | null
): number {
  if (retryAfterMs !== null) {
    return Math.max(0, Math.round(retryAfterMs));
  }
  const exp = Math.min(maxDelayMs, initialDelayMs * Math.pow(2, attempt));
  const jitterRange = exp * Math.max(0, Math.min(1, jitterRatio));
  const offset = (randomImpl() * 2 - 1) * jitterRange;
  return Math.max(50, Math.round(exp + offset));
}

function buildRequestInitWithAuthToken(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  token: string,
  mode: GatewayAuthHeaderMode
): Parameters<typeof fetch>[1] {
  const rawHeaders = init?.headers;
  const isPlainRecord =
    !(input instanceof Request) &&
    rawHeaders !== undefined &&
    rawHeaders !== null &&
    typeof rawHeaders === "object" &&
    !(rawHeaders instanceof Headers) &&
    !Array.isArray(rawHeaders);

  if (isPlainRecord) {
    const out: Record<string, string> = { ...(rawHeaders as Record<string, string>) };
    const findKey = (lowerName: string): string | undefined =>
      Object.keys(out).find((k) => k.toLowerCase() === lowerName);
    const setPreservingCase = (lowerName: string, defaultName: string, value: string): void => {
      const existing = findKey(lowerName);
      out[existing ?? defaultName] = value;
    };
    if (mode === "x-api-key") {
      setPreservingCase("x-api-key", "x-api-key", token);
    } else if (mode === "x-goog-api-key") {
      setPreservingCase("x-goog-api-key", "x-goog-api-key", token);
    } else if (mode === "bearer") {
      setPreservingCase("authorization", "Authorization", `Bearer ${token}`);
    } else {
      let matched = false;
      if (findKey("x-api-key")) {
        setPreservingCase("x-api-key", "x-api-key", token);
        matched = true;
      }
      if (findKey("x-goog-api-key")) {
        setPreservingCase("x-goog-api-key", "x-goog-api-key", token);
        matched = true;
      }
      if (findKey("authorization") || !matched) {
        setPreservingCase("authorization", "Authorization", `Bearer ${token}`);
      }
    }
    return {
      ...(init ?? {}),
      headers: out
    };
  }

  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  if (rawHeaders) {
    new Headers(rawHeaders).forEach((value, key) => {
      headers.set(key, value);
    });
  }
  if (mode === "x-api-key") {
    headers.set("x-api-key", token);
  } else if (mode === "x-goog-api-key") {
    headers.set("x-goog-api-key", token);
  } else if (mode === "bearer") {
    headers.set("authorization", `Bearer ${token}`);
  } else {
    let matched = false;
    if (headers.has("x-api-key")) {
      headers.set("x-api-key", token);
      matched = true;
    }
    if (headers.has("x-goog-api-key")) {
      headers.set("x-goog-api-key", token);
      matched = true;
    }
    if (headers.has("authorization") || !matched) {
      headers.set("authorization", `Bearer ${token}`);
    }
  }
  return {
    ...(init ?? {}),
    headers
  };
}

/**
 * 构建具备瞬时故障自动退避重试与短期执行令牌无感续期能力的中控网关 fetch 实现。
 * @author ding.shichen
 */
export function createResilientGatewayFetch(
  baseFetch: typeof fetch = globalThis.fetch,
  options: ResilientGatewayFetchOptions = {}
): typeof fetch {
  const maxRetries = Math.max(0, options.maxRetries ?? 6);
  const initialDelayMs = Math.max(10, options.initialDelayMs ?? 350);
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? 4_000);
  const maxTotalWaitMs = Math.max(0, options.maxTotalWaitMs ?? 20_000);
  const jitterRatio = options.jitterRatio ?? 0.2;
  const sleepImpl = options.sleepImpl ?? sleepWithAbort;
  const randomImpl = options.randomImpl ?? Math.random;
  const nowImpl = options.nowImpl ?? Date.now;
  const resolveAuthToken = options.resolveAuthToken;
  const authHeaderMode: GatewayAuthHeaderMode = options.authHeaderMode ?? "auto";

  const wrapped = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    // ReadableStream 类型的 body 无法安全重复读取，直接透传不重试
    const hasUnreplayableBody =
      typeof ReadableStream !== "undefined" && init?.body instanceof ReadableStream;

    let totalWaitedMs = 0;
    let didForceRefreshAuth = false;
    let overrideToken: string | undefined;

    for (let attempt = 0; ; ) {
      if (signal?.aborted) {
        throw createAbortError();
      }

      let effectiveInit = init;
      let sentToken: string | undefined;
      if (resolveAuthToken) {
        const token =
          overrideToken ?? (await resolveAuthToken({ forceRefresh: false, signal }));
        overrideToken = undefined;
        const trimmedToken = token?.trim();
        if (trimmedToken) {
          sentToken = trimmedToken;
          effectiveInit = buildRequestInitWithAuthToken(
            input,
            init,
            trimmedToken,
            authHeaderMode
          );
        }
      }

      const attemptInput =
        input instanceof Request && !input.bodyUsed && !hasUnreplayableBody
          ? input.clone()
          : input;

      try {
        const res = await baseFetch(attemptInput, effectiveInit);
        if (
          res.status === 401 &&
          resolveAuthToken &&
          !didForceRefreshAuth &&
          !hasUnreplayableBody
        ) {
          const errPreview = await res.clone().text().catch(() => "");
          if (isExpiredLlmGatewayTokenErrorText(errPreview)) {
            didForceRefreshAuth = true;
            const refreshed = (
              await resolveAuthToken({ forceRefresh: true, signal }).catch(() => undefined)
            )?.trim();
            if (refreshed && refreshed !== sentToken) {
              await res.body?.cancel?.().catch(() => {});
              overrideToken = refreshed;
              continue;
            }
          }
        }
        if (
          !isRetryableGatewayStatus(res.status) ||
          hasUnreplayableBody ||
          attempt >= maxRetries
        ) {
          return res;
        }
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), nowImpl());
        const delayMs = computeDelayMs(
          attempt,
          initialDelayMs,
          maxDelayMs,
          jitterRatio,
          randomImpl,
          retryAfterMs
        );
        if (totalWaitedMs + delayMs > maxTotalWaitMs) {
          return res;
        }
        await res.body?.cancel?.().catch(() => {});
        totalWaitedMs += delayMs;
        attempt += 1;
        await sleepImpl(delayMs, signal);
      } catch (err) {
        if (
          signal?.aborted ||
          hasUnreplayableBody ||
          attempt >= maxRetries ||
          !isRetryableGatewayError(err)
        ) {
          throw err;
        }
        const delayMs = computeDelayMs(
          attempt,
          initialDelayMs,
          maxDelayMs,
          jitterRatio,
          randomImpl,
          null
        );
        if (totalWaitedMs + delayMs > maxTotalWaitMs) {
          throw err;
        }
        totalWaitedMs += delayMs;
        attempt += 1;
        await sleepImpl(delayMs, signal);
      }
    }
  };

  return wrapped as typeof fetch;
}

/**
 * 为无法直接替换底层 fetch 的模型 SDK 调用（如 Google Gemini 首包建立前）提供同等瞬时重试包装。
 * @author ding.shichen
 */
export async function runWithGatewayRetry<T>(
  fn: () => Promise<T>,
  options: ResilientGatewayFetchOptions & { signal?: AbortSignal | null } = {}
): Promise<T> {
  const maxRetries = Math.max(0, options.maxRetries ?? 6);
  const initialDelayMs = Math.max(10, options.initialDelayMs ?? 350);
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? 4_000);
  const maxTotalWaitMs = Math.max(0, options.maxTotalWaitMs ?? 20_000);
  const jitterRatio = options.jitterRatio ?? 0.2;
  const sleepImpl = options.sleepImpl ?? sleepWithAbort;
  const randomImpl = options.randomImpl ?? Math.random;
  const nowImpl = options.nowImpl ?? Date.now;

  let totalWaitedMs = 0;
  for (let attempt = 0; ; attempt += 1) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    try {
      return await fn();
    } catch (err) {
      if (
        options.signal?.aborted ||
        attempt >= maxRetries ||
        !isRetryableGatewayError(err)
      ) {
        throw err;
      }
      const explicitRetryAfterMs =
        err &&
        typeof err === "object" &&
        typeof (err as { retryAfterMs?: unknown }).retryAfterMs === "number" &&
        Number.isFinite((err as { retryAfterMs: number }).retryAfterMs) &&
        (err as { retryAfterMs: number }).retryAfterMs >= 0
          ? Math.round((err as { retryAfterMs: number }).retryAfterMs)
          : parseRetryAfterMs(extractRetryAfterHeaderFromError(err), nowImpl());
      const delayMs = computeDelayMs(
        attempt,
        initialDelayMs,
        maxDelayMs,
        jitterRatio,
        randomImpl,
        explicitRetryAfterMs
      );
      if (totalWaitedMs + delayMs > maxTotalWaitMs) {
        throw err;
      }
      totalWaitedMs += delayMs;
      await sleepImpl(delayMs, options.signal);
    }
  }
}
