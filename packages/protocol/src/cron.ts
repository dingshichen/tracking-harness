import { CronPattern } from "croner";

/**
 * 例行任务 Cron 默认时区（面向国内用户的约定基准时区：北京时间）。
 * @author ding.shichen
 */
export const DEFAULT_ROUTINE_TIMEZONE = "Asia/Shanghai";

/**
 * Cron 表达式校验结果。
 * @author ding.shichen
 */
export interface CronValidationResult {
  /** 表达式是否合法 */
  valid: boolean;
  /** 校验失败时的错误提示信息 */
  error?: string;
}

/**
 * Cron 表达式格式无效时的用户可操作错误提示（不暴露底层解析库报错原文）。
 * @author ding.shichen
 */
export const INVALID_CRON_EXPRESSION_MESSAGE =
  "Invalid cron expression. Use a 5-field format (e.g. 0 9 * * *) or a standard alias like @daily.";

/**
 * 时区标识无效时的错误提示（需符合标准 IANA 时区名称）。
 * @author ding.shichen
 */
export const INVALID_CRON_TIMEZONE_MESSAGE =
  "Invalid timezone. Use an IANA timezone identifier (e.g. Asia/Shanghai).";

/**
 * 校验 IANA 时区标识是否合法（同时兼容 Intl 与 croner 解析要求，拒绝 GMT+8 等非标准缩写）。
 * @author ding.shichen
 */
export function validateCronTimezone(timezone: string): CronValidationResult {
  const trimmed = timezone.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: "Timezone cannot be empty."
    };
  }

  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return { valid: true };
  } catch {
    return {
      valid: false,
      error: INVALID_CRON_TIMEZONE_MESSAGE
    };
  }
}

/**
 * 判断 IANA 时区标识是否合法。
 * @author ding.shichen
 */
export function isValidCronTimezone(timezone: string): boolean {
  return validateCronTimezone(timezone).valid;
}

/**
 * 解析例行任务生效时区；未指定或留白（含存量历史记录）时统一按北京时间（Asia/Shanghai）解释。
 * @author ding.shichen
 */
export function resolveRoutineTimezone(timezone?: string | null): string {
  const trimmed = typeof timezone === "string" ? timezone.trim() : "";
  return trimmed || DEFAULT_ROUTINE_TIMEZONE;
}

/**
 * 将例行任务时区格式化为界面展示用的极简中文标注。
 * @author ding.shichen
 */
export function formatRoutineTimezoneLabel(timezone?: string | null): string {
  const resolved = resolveRoutineTimezone(timezone);
  return resolved === DEFAULT_ROUTINE_TIMEZONE ? "北京时间" : resolved;
}

/**
 * 校验 Cron 表达式是否符合 croner 解析规范（支持 5/6/7 段表达式与 @daily 等标准别名），并绑定明确时区上下文。
 * @author ding.shichen
 */
export function validateCronExpression(
  expression: string,
  timezone = DEFAULT_ROUTINE_TIMEZONE
): CronValidationResult {
  const trimmed = expression.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: "Cron expression cannot be empty."
    };
  }

  const resolvedTz = resolveRoutineTimezone(timezone);
  try {
    new CronPattern(trimmed, resolvedTz);
    return { valid: true };
  } catch {
    return {
      valid: false,
      error: INVALID_CRON_EXPRESSION_MESSAGE
    };
  }
}

/**
 * 判断 Cron 表达式是否合法。
 * @author ding.shichen
 */
export function isValidCronExpression(expression: string): boolean {
  return validateCronExpression(expression).valid;
}
