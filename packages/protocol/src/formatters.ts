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
