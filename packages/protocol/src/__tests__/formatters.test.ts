import { describe, expect, it } from "vitest";
import { formatUsdAmount } from "../formatters.js";

/**
 * 统一美元金额格式化工具单测 (#543)。
 * @author ding.shichen
 */
describe("formatUsdAmount (#543)", () => {
  it("formats zero, null, undefined, negative, and non-finite inputs as $0.00", () => {
    expect(formatUsdAmount(0)).toBe("$0.00");
    expect(formatUsdAmount(null)).toBe("$0.00");
    expect(formatUsdAmount(undefined)).toBe("$0.00");
    expect(formatUsdAmount(-3.2)).toBe("$0.00");
    expect(formatUsdAmount(Number.NaN)).toBe("$0.00");
    expect(formatUsdAmount(Number.POSITIVE_INFINITY)).toBe("$0.00");
  });

  it("uses 4 decimal places only when strictly between 0 and 1 cent", () => {
    expect(formatUsdAmount(0.0001)).toBe("$0.0001");
    expect(formatUsdAmount(0.0025)).toBe("$0.0025");
    expect(formatUsdAmount(0.0099)).toBe("$0.0099");
  });

  it("uses 2 decimal places for amounts >= $0.01", () => {
    expect(formatUsdAmount(0.01)).toBe("$0.01");
    expect(formatUsdAmount(1.5)).toBe("$1.50");
    expect(formatUsdAmount(12.345)).toBe("$12.35");
    expect(formatUsdAmount(500)).toBe("$500.00");
  });
});
