/**
 * 中控短期执行令牌（llmToken）解析与自动续期工具：
 * - 支持读取显式 `tokenExpiresAt` 或无验签解析标准 JWT 的 `iat`/`exp` 计算临期窗口；
 * - 提供并发单飞去重（single-flight）的自动续期解析器，在临近过期或网关返回 401 INVALID_LLM_TOKEN 时无缝换发；
 * - 精准识别中控短期令牌失效文案，避免把上游模型供应商的真实鉴权失败误判为可续期错误。
 *
 * @author ding.shichen
 */

export interface GatewayTokenResolveOptions {
  /** 是否跳过临期判断强制向中控申请新令牌（例如收到 401 INVALID_LLM_TOKEN 后）。 */
  forceRefresh?: boolean;
  signal?: AbortSignal | null;
}

/** 按当前请求取一个可用的短期令牌，必要时内部会先续期。 */
export type GatewayTokenResolver = (
  options?: GatewayTokenResolveOptions
) => Promise<string | undefined>;

/** 中控新签发的短期令牌，以及它已知的过期时间。 */
export interface RefreshedGatewayToken {
  llmToken: string;
  tokenExpiresAt?: string;
}

/** 自动续期器读取旧令牌、申请新令牌，以及成功后写回状态的回调。 */
export interface AutoRefreshingTokenResolverOptions {
  /** 读取当前持有的令牌及其已知过期时间（ISO 字符串）。 */
  getCurrent: () => { token?: string; tokenExpiresAt?: string };
  /** 向中控请求换发新的短期执行令牌。 */
  refresh?: (signal?: AbortSignal | null) => Promise<RefreshedGatewayToken | null>;
  /** 换发成功后写回运行时上下文。 */
  onRefreshed?: (next: RefreshedGatewayToken) => void;
  /** 提前续期窗口毫秒数，默认 180 秒（3 分钟）；短有效期令牌按寿命 25% 自适应收敛。 */
  refreshLeadMs?: number;
  /** 时钟函数（便于测试注入）。 */
  now?: () => number;
}

const DEFAULT_REFRESH_LEAD_MS = 180_000;
const MIN_ADAPTIVE_LEAD_MS = 1_000;
const FALLBACK_VALID_MARGIN_MS = 5_000;

/** 从令牌里读到的签发和过期时间，只用于提前续期，不拿来校验签名。 */
export interface JwtTimeBoundsMs {
  iatMs: number | null;
  expMs: number | null;
}

/**
 * 仅从标准 JWT payload 段解码 `iat`/`exp` 时间戳（毫秒），用于客户端提前续期判断，不作为安全校验依据。
 * @author ding.shichen
 */
export function decodeJwtTimeBoundsMs(token?: string): JwtTimeBoundsMs {
  const raw = token?.trim();
  if (!raw) return { iatMs: null, expMs: null };
  const parts = raw.split(".");
  if (parts.length !== 3 || !parts[1]) {
    return { iatMs: null, expMs: null };
  }
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload = JSON.parse(json) as { iat?: unknown; exp?: unknown };
    const iatMs =
      typeof payload.iat === "number" && Number.isFinite(payload.iat) && payload.iat > 0
        ? payload.iat * 1000
        : null;
    const expMs =
      typeof payload.exp === "number" && Number.isFinite(payload.exp) && payload.exp > 0
        ? payload.exp * 1000
        : null;
    return { iatMs, expMs };
  } catch {
    return { iatMs: null, expMs: null };
  }
}

/** 优先使用显式过期时间，没有时再从 JWT 的时间字段推断。 */
export function resolveTokenExpiresAtMs(
  token?: string,
  tokenExpiresAt?: string
): { expiresAtMs: number | null; issuedAtMs: number | null } {
  const jwtBounds = decodeJwtTimeBoundsMs(token);
  const explicitExpMs = tokenExpiresAt ? Date.parse(tokenExpiresAt) : NaN;
  const expiresAtMs = Number.isFinite(explicitExpMs) ? explicitExpMs : jwtBounds.expMs;
  return {
    expiresAtMs,
    issuedAtMs: jwtBounds.iatMs
  };
}

/**
 * 判断响应文本是否明确来自中控网关短期执行令牌过期或无效。
 * @author ding.shichen
 */
export function isExpiredLlmGatewayTokenErrorText(text?: string | null): boolean {
  if (!text) return false;
  return (
    /INVALID_LLM_TOKEN/i.test(text) ||
    /Invalid or expired LLM gateway token/i.test(text) ||
    /MISSING_LLM_TOKEN/i.test(text)
  );
}

/**
 * 判断 SDK 抛出的异常是否明确对应中控网关 401 短期执行令牌过期/无效（供 Google Gemini 等非 fetch 封装 SDK 使用）。
 * @author ding.shichen
 */
export function isExpiredLlmGatewayTokenError(err: unknown): boolean {
  if (!err) return false;
  const parts: string[] = [];
  let status: number | undefined;
  if (err instanceof Error) {
    parts.push(err.message);
    if (err.cause instanceof Error) parts.push(err.cause.message);
  }
  if (typeof err === "object" && err !== null) {
    const rec = err as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      message?: unknown;
      response?: { status?: unknown };
      error?: { status?: unknown; code?: unknown; message?: unknown };
    };
    if (typeof rec.status === "number") status = rec.status;
    else if (typeof rec.statusCode === "number") status = rec.statusCode;
    else if (typeof rec.response?.status === "number") status = rec.response.status;
    else if (typeof rec.error?.status === "number") status = rec.error.status;
    if (typeof rec.code === "string") parts.push(rec.code);
    if (typeof rec.message === "string") parts.push(rec.message);
    if (typeof rec.error?.code === "string") parts.push(rec.error.code);
    if (typeof rec.error?.message === "string") parts.push(rec.error.message);
  } else {
    parts.push(String(err));
  }
  const combined = parts.join(" ");
  if (!isExpiredLlmGatewayTokenErrorText(combined)) {
    return false;
  }
  return status === undefined || status === 401;
}

function computeEffectiveLeadMs(
  baseLeadMs: number,
  issuedAtMs: number | null,
  expiresAtMs: number | null
): number {
  if (issuedAtMs !== null && expiresAtMs !== null && expiresAtMs > issuedAtMs) {
    const lifetimeMs = expiresAtMs - issuedAtMs;
    return Math.min(baseLeadMs, Math.max(MIN_ADAPTIVE_LEAD_MS, Math.floor(lifetimeMs * 0.25)));
  }
  return baseLeadMs;
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    const err = new Error("The operation was aborted.");
    err.name = "AbortError";
    return Promise.reject(err);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const err = new Error("The operation was aborted.");
      err.name = "AbortError";
      reject(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

/**
 * 构建具备提前无感续期与单飞并发去重能力的短期令牌解析器。
 * @author ding.shichen
 */
export function createAutoRefreshingTokenResolver(
  options: AutoRefreshingTokenResolverOptions
): GatewayTokenResolver {
  const baseLeadMs = Math.max(0, options.refreshLeadMs ?? DEFAULT_REFRESH_LEAD_MS);
  const nowFn = options.now ?? (() => Date.now());
  let inFlight: Promise<string | undefined> | null = null;

  return async (resolveOpts?: GatewayTokenResolveOptions): Promise<string | undefined> => {
    const forceRefresh = resolveOpts?.forceRefresh === true;
    const signal = resolveOpts?.signal;
    if (signal?.aborted) {
      const err = new Error("The operation was aborted.");
      err.name = "AbortError";
      throw err;
    }

    const current = options.getCurrent();
    const currentToken = current.token?.trim() || undefined;
    const { expiresAtMs, issuedAtMs } = resolveTokenExpiresAtMs(
      currentToken,
      current.tokenExpiresAt
    );
    const nowMs = nowFn();

    if (!options.refresh) {
      return currentToken;
    }

    const effectiveLeadMs = computeEffectiveLeadMs(baseLeadMs, issuedAtMs, expiresAtMs);
    const needsRefresh =
      forceRefresh ||
      !currentToken ||
      (expiresAtMs !== null && expiresAtMs - nowMs <= effectiveLeadMs);

    if (!needsRefresh) {
      return currentToken;
    }

    if (!inFlight) {
      const refreshFn = options.refresh;
      inFlight = (async () => {
        try {
          const next = await refreshFn(undefined);
          const nextToken = next?.llmToken?.trim();
          if (next && nextToken) {
            options.onRefreshed?.({
              llmToken: nextToken,
              ...(next.tokenExpiresAt ? { tokenExpiresAt: next.tokenExpiresAt } : {})
            });
            return nextToken;
          }
          return undefined;
        } catch {
          // 静默交由下层按当前令牌剩余寿命决定降级或透出原始 401
          return undefined;
        } finally {
          inFlight = null;
        }
      })();
    }

    const refreshed = await raceWithSignal(inFlight, signal);
    if (refreshed) {
      return refreshed;
    }

    // 若刷新失败但非强制刷新且原令牌距离彻底过期仍有余量，则暂用原令牌避免瞬时抖动打断任务
    if (
      !forceRefresh &&
      currentToken &&
      (expiresAtMs === null || expiresAtMs > nowFn() + FALLBACK_VALID_MARGIN_MS)
    ) {
      return currentToken;
    }
    return forceRefresh ? undefined : currentToken;
  };
}
