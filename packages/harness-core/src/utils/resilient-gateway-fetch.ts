/**
 * 面向中控代理网关（/llm、/web-tools、/mcp-oauth）的瞬时故障自愈 fetch 封装。
 * 仅在拿到响应头前遇到瞬时网络错误或 502/503/504 时按指数退避重试，
 * 绝不重试 4xx 业务错误（含 401/402 配额超限/429）或流式输出开始后的中断，避免重复扣费或重复生成。
 * @author ding.shichen
 */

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

function parseRetryAfterMs(headerVal: string | null, maxDelayMs: number): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  const asSeconds = Number(trimmed);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.min(maxDelayMs, Math.round(asSeconds * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    if (delta > 0) {
      return Math.min(maxDelayMs, delta);
    }
    return 0;
  }
  return null;
}

function createAbortError(): Error {
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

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
    return Math.max(0, Math.min(maxDelayMs, retryAfterMs));
  }
  const exp = Math.min(maxDelayMs, initialDelayMs * Math.pow(2, attempt));
  const jitterRange = exp * Math.max(0, Math.min(1, jitterRatio));
  const offset = (randomImpl() * 2 - 1) * jitterRange;
  return Math.max(50, Math.round(exp + offset));
}

/**
 * 构建具备瞬时故障自动退避重试能力的中控网关 fetch 实现。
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

  const wrapped = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    // ReadableStream 类型的 body 无法安全重复读取，直接透传不重试
    const hasUnreplayableBody =
      typeof ReadableStream !== "undefined" && init?.body instanceof ReadableStream;

    let totalWaitedMs = 0;
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) {
        throw createAbortError();
      }

      try {
        const res = await baseFetch(input, init);
        if (
          !isRetryableGatewayStatus(res.status) ||
          hasUnreplayableBody ||
          attempt >= maxRetries
        ) {
          return res;
        }
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), maxDelayMs);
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
      await sleepImpl(delayMs, options.signal);
    }
  }
}
