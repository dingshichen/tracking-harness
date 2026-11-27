import { CronPattern } from "croner";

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
 * 校验 Cron 表达式是否符合 croner 解析规范（支持 5/6/7 段表达式与 @daily 等标准别名）。
 * @author ding.shichen
 */
export function validateCronExpression(expression: string): CronValidationResult {
  const trimmed = expression.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: "Cron expression cannot be empty."
    };
  }

  try {
    new CronPattern(trimmed);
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
