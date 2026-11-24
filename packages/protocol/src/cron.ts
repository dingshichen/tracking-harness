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
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const cleaned = raw.replace(/^CronPattern:\s*/i, "").replace(/\.$/, "");
    return {
      valid: false,
      error: `Invalid cron expression: ${cleaned} (e.g. "0 9 * * *").`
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
