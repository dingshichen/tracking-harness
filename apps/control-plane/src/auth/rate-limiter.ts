import { HttpError } from "../errors.js";

export interface RateLimitPolicy {
  /** 时间窗口毫秒数 */
  windowMs: number;
  /** 单窗口内最大请求数 */
  maxRequests: number;
}

export interface FailureBackoffPolicy {
  /** 触发退避/临时锁定的连续失败次数阈值 */
  maxFailures: number;
  /** 失败计数重置窗口毫秒数 */
  windowMs: number;
  /** 达到阈值后的基础锁定毫秒数（随继续失败按 2 倍退避封顶至 maxLockoutMs） */
  baseLockoutMs: number;
  /** 最大锁定毫秒数 */
  maxLockoutMs: number;
}

export interface AuthRateLimiterOptions {
  loginIp?: RateLimitPolicy;
  loginFailure?: FailureBackoffPolicy;
  passwordChange?: RateLimitPolicy;
  passwordChangeFailure?: FailureBackoffPolicy;
  ssoExchangeIp?: RateLimitPolicy;
  refreshIp?: RateLimitPolicy;
  webhookIp?: RateLimitPolicy;
  webhookFailure?: FailureBackoffPolicy;
  now?: () => number;
  maxBuckets?: number;
}

interface WindowBucket {
  count: number;
  resetAt: number;
}

interface FailureBucket {
  failures: number;
  windowEndsAt: number;
  lockedUntil: number;
}

const DEFAULT_MAX_BUCKETS = 10_000;

/**
 * 内存级速率限制与失败退避锁定器（覆盖登录、改密、SSO 换票、刷新令牌与 Webhook 入口）。
 * 按真实客户端 IP 与账号/目标维度实施限流与指数退避，防止密码爆破、scrypt CPU DoS 与 Webhook 探测。
 * @author ding.shichen
 */
export class AuthRateLimiter {
  private readonly now: () => number;
  private readonly maxBuckets: number;
  private readonly windows = new Map<string, WindowBucket>();
  private readonly failures = new Map<string, FailureBucket>();

  readonly policies: {
    loginIp: RateLimitPolicy;
    loginFailure: FailureBackoffPolicy;
    passwordChange: RateLimitPolicy;
    passwordChangeFailure: FailureBackoffPolicy;
    ssoExchangeIp: RateLimitPolicy;
    refreshIp: RateLimitPolicy;
    webhookIp: RateLimitPolicy;
    webhookFailure: FailureBackoffPolicy;
  };

  constructor(options: AuthRateLimiterOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxBuckets = Math.max(100, options.maxBuckets ?? DEFAULT_MAX_BUCKETS);
    this.policies = {
      loginIp: options.loginIp ?? { windowMs: 60_000, maxRequests: 30 },
      loginFailure: options.loginFailure ?? {
        windowMs: 15 * 60_000,
        maxFailures: 5,
        baseLockoutMs: 30_000,
        maxLockoutMs: 15 * 60_000
      },
      passwordChange: options.passwordChange ?? { windowMs: 60_000, maxRequests: 15 },
      passwordChangeFailure: options.passwordChangeFailure ?? {
        windowMs: 15 * 60_000,
        maxFailures: 5,
        baseLockoutMs: 30_000,
        maxLockoutMs: 15 * 60_000
      },
      ssoExchangeIp: options.ssoExchangeIp ?? { windowMs: 60_000, maxRequests: 30 },
      refreshIp: options.refreshIp ?? { windowMs: 60_000, maxRequests: 60 },
      webhookIp: options.webhookIp ?? { windowMs: 60_000, maxRequests: 60 },
      webhookFailure: options.webhookFailure ?? {
        windowMs: 10 * 60_000,
        maxFailures: 10,
        baseLockoutMs: 60_000,
        maxLockoutMs: 10 * 60_000
      }
    };
  }

  private evictIfNeeded<T>(map: Map<string, T>, isExpired: (v: T, now: number) => boolean): void {
    const now = this.now();
    if (map.size < this.maxBuckets) return;
    for (const [k, v] of map.entries()) {
      if (isExpired(v, now)) {
        map.delete(k);
      }
    }
    while (map.size >= this.maxBuckets) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  /**
   * 消耗一次滑动固定窗口请求配额；超限时抛出 429 HttpError 并附带 retryAfterSec。
   * @author ding.shichen
   */
  consumeWindow(key: string, policy: RateLimitPolicy, message = "请求过于频繁，请稍后重试。"): void {
    const now = this.now();
    const existing = this.windows.get(key);
    if (!existing || existing.resetAt <= now) {
      this.evictIfNeeded(this.windows, (b, ts) => b.resetAt <= ts);
      this.windows.set(key, { count: 1, resetAt: now + policy.windowMs });
      return;
    }
    if (existing.count >= policy.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      throw new HttpError(429, "RATE_LIMITED", message, { retryAfterSec, key });
    }
    existing.count += 1;
  }

  /**
   * 检查目标是否正处于失败退避/临时锁定期；若被锁定则抛出 429 HttpError。
   * @author ding.shichen
   */
  assertNotLocked(key: string, message = "尝试次数过多，请稍后重试。"): void {
    const now = this.now();
    const bucket = this.failures.get(key);
    if (!bucket) return;
    if (bucket.lockedUntil > now) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.lockedUntil - now) / 1000));
      throw new HttpError(429, "RATE_LIMITED", message, {
        retryAfterSec,
        failures: bucket.failures
      });
    }
    if (bucket.windowEndsAt <= now) {
      this.failures.delete(key);
    }
  }

  /**
   * 记录一次认证失败并按策略递增退避/临时锁定时长。
   * @author ding.shichen
   */
  recordFailure(key: string, policy: FailureBackoffPolicy): { failures: number; lockedUntil: number } {
    const now = this.now();
    const existing = this.failures.get(key);
    let bucket: FailureBucket;
    if (!existing || (existing.windowEndsAt <= now && existing.lockedUntil <= now)) {
      this.evictIfNeeded(this.failures, (b, ts) => b.windowEndsAt <= ts && b.lockedUntil <= ts);
      bucket = { failures: 1, windowEndsAt: now + policy.windowMs, lockedUntil: 0 };
      this.failures.set(key, bucket);
    } else {
      bucket = existing;
      bucket.failures += 1;
      bucket.windowEndsAt = now + policy.windowMs;
    }

    if (bucket.failures >= policy.maxFailures) {
      const exponent = Math.min(10, bucket.failures - policy.maxFailures);
      const lockoutMs = Math.min(policy.maxLockoutMs, policy.baseLockoutMs * 2 ** exponent);
      bucket.lockedUntil = now + lockoutMs;
    }

    return { failures: bucket.failures, lockedUntil: bucket.lockedUntil };
  }

  /**
   * 认证成功后清空连续失败记录。
   * @author ding.shichen
   */
  clearFailure(key: string): void {
    this.failures.delete(key);
  }
}
