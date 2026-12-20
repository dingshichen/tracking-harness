/**
 * 跨工作台与中控台统一的美元金额格式化函数：
 * 默认保留两位小数（如 $0.00、$500.00），仅在大于 0 且小于 1 美分时保留四位小数（如 $0.0025）。
 *
 * @author ding.shichen
 */
export function formatUsdAmount(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd) || usd <= 0) {
    return "$0.00";
  }
  if (usd < 0.01) {
    return `$${usd.toFixed(4)}`;
  }
  return `$${usd.toFixed(2)}`;
}

/**
 * 跨工作台与中控台统一的上下文窗口/输出上限 Token 易读格式化函数：
 * `>= 1,000,000` 显示为 `M`（如 `1M`、`1.5M`、`2M`），`>= 1,000` 显示为 `K`（如 `128K`、`200K`）。
 *
 * @author ding.shichen
 */
export function formatContextWindowTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) {
    return "—";
  }
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    const formatted = Number.isInteger(millions)
      ? String(millions)
      : String(Number(millions.toFixed(1)));
    return `${formatted}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;
    const formatted = Number.isInteger(thousands)
      ? String(thousands)
      : String(Math.round(thousands));
    return `${formatted}K`;
  }
  return String(Math.round(tokens));
}
