import { z } from "zod";

/**
 * 执行追踪采集深度级别枚举 Schema：`summary` 为默认常驻轻量摘要，`full` 为按需开启的深度追踪。
 * @author ding.shichen
 */
export const TraceLevelSchema = z.enum(["summary", "full"]);
/**
 * 执行追踪采集深度级别类型。
 * @author ding.shichen
 */
export type TraceLevel = z.infer<typeof TraceLevelSchema>;

/**
 * 深度追踪自动回退时长（小时）：0 表示保持开启不自动关闭，其余为 2 小时 / 24 小时 / 7 天。
 * @author ding.shichen
 */
export const TraceAutoResetHoursSchema = z.union([
  z.literal(0),
  z.literal(2),
  z.literal(24),
  z.literal(168)
]);
/**
 * 深度追踪自动回退时长类型。
 * @author ding.shichen
 */
export type TraceAutoResetHours = z.infer<typeof TraceAutoResetHoursSchema>;

export const DEFAULT_TRACE_AUTO_RESET_HOURS: TraceAutoResetHours = 24;
export const DEFAULT_TRACE_MAX_STORAGE_MB = 100;
export const DEFAULT_TRACE_MAX_PAYLOAD_CHARS = 131_072;

/**
 * 执行追踪与分析策略配置数据结构 Schema。
 * @author ding.shichen
 */
export const TracePolicySchema = z.object({
  enabled: z.boolean().default(false),
  enabledAt: z.string().optional(),
  autoResetHours: TraceAutoResetHoursSchema.default(DEFAULT_TRACE_AUTO_RESET_HOURS),
  maxStorageMb: z.number().int().min(10).max(1024).default(DEFAULT_TRACE_MAX_STORAGE_MB),
  maxPayloadChars: z.number().int().min(8192).max(1_048_576).default(DEFAULT_TRACE_MAX_PAYLOAD_CHARS),
  echoDetailToStdout: z.boolean().default(false)
});
/**
 * 执行追踪与分析策略配置类型。
 * @author ding.shichen
 */
export type TracePolicy = z.infer<typeof TracePolicySchema>;

/**
 * 执行追踪策略部分更新 Schema（不注入默认值，防止部分更新覆盖已有字段）。
 * @author ding.shichen
 */
export const TracePolicyPatchSchema = z.object({
  enabled: z.boolean().optional(),
  enabledAt: z.string().nullable().optional(),
  autoResetHours: TraceAutoResetHoursSchema.optional(),
  maxStorageMb: z.number().int().min(10).max(1024).optional(),
  maxPayloadChars: z.number().int().min(8192).max(1_048_576).optional(),
  echoDetailToStdout: z.boolean().optional()
});
/**
 * 执行追踪策略部分更新类型。
 * @author ding.shichen
 */
export type TracePolicyPatch = z.infer<typeof TracePolicyPatchSchema>;

/**
 * 规范化自动回退小时数为受支持选项。
 * @author ding.shichen
 */
export function normalizeTraceAutoResetHours(raw?: number | null): TraceAutoResetHours {
  if (raw === 0 || raw === 2 || raw === 24 || raw === 168) {
    return raw;
  }
  return DEFAULT_TRACE_AUTO_RESET_HOURS;
}

/**
 * 规范化执行追踪策略对象。
 * @author ding.shichen
 */
export function normalizeTracePolicy(
  raw?: (Partial<Omit<TracePolicy, "enabledAt">> & { enabledAt?: string | null }) | null,
  defaults?: Partial<TracePolicy> | null
): TracePolicy {
  const mergedEnabled = raw?.enabled ?? defaults?.enabled ?? false;
  const rawEnabledAt =
    raw?.enabledAt === null ? undefined : (raw?.enabledAt ?? defaults?.enabledAt);
  const autoResetHours = normalizeTraceAutoResetHours(
    raw?.autoResetHours ?? defaults?.autoResetHours
  );
  const maxStorageMbRaw = raw?.maxStorageMb ?? defaults?.maxStorageMb ?? DEFAULT_TRACE_MAX_STORAGE_MB;
  const maxStorageMb = Math.min(1024, Math.max(10, Math.round(maxStorageMbRaw)));
  const maxPayloadCharsRaw =
    raw?.maxPayloadChars ?? defaults?.maxPayloadChars ?? DEFAULT_TRACE_MAX_PAYLOAD_CHARS;
  const maxPayloadChars = Math.min(1_048_576, Math.max(8192, Math.round(maxPayloadCharsRaw)));
  const echoDetailToStdout = raw?.echoDetailToStdout ?? defaults?.echoDetailToStdout ?? false;

  return {
    enabled: mergedEnabled,
    ...(rawEnabledAt ? { enabledAt: rawEnabledAt } : {}),
    autoResetHours,
    maxStorageMb,
    maxPayloadChars,
    echoDetailToStdout
  };
}

/**
 * 根据用户追踪配置、环境变量覆盖及当前时间，计算本次运行实际生效的追踪级别与过期信息。
 * @author ding.shichen
 */
export function resolveEffectiveTraceLevel(
  policy?: Partial<TracePolicy> | null,
  envOverride?: string | null,
  nowMs: number = Date.now()
): {
  level: TraceLevel;
  source: "env_override" | "user_enabled" | "auto_expired" | "default_summary";
  expired: boolean;
  expiresAt?: string;
} {
  const normalizedEnv = envOverride?.trim().toLowerCase();
  if (normalizedEnv === "full" || normalizedEnv === "summary") {
    return {
      level: normalizedEnv,
      source: "env_override",
      expired: false
    };
  }

  if (!policy?.enabled) {
    return {
      level: "summary",
      source: "default_summary",
      expired: false
    };
  }

  const autoResetHours = normalizeTraceAutoResetHours(policy.autoResetHours);
  if (autoResetHours > 0 && policy.enabledAt) {
    const enabledAtMs = Date.parse(policy.enabledAt);
    if (Number.isFinite(enabledAtMs)) {
      const expiresAtMs = enabledAtMs + autoResetHours * 3_600_000;
      if (nowMs >= expiresAtMs) {
        return {
          level: "summary",
          source: "auto_expired",
          expired: true,
          expiresAt: new Date(expiresAtMs).toISOString()
        };
      }
      return {
        level: "full",
        source: "user_enabled",
        expired: false,
        expiresAt: new Date(expiresAtMs).toISOString()
      };
    }
  }

  return {
    level: "full",
    source: "user_enabled",
    expired: false
  };
}
