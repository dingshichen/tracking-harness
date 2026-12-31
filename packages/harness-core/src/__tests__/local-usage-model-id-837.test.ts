import { describe, expect, it } from "vitest";
import { HarnessEngine } from "../index.js";
import { HarnessTraceLogger } from "../trace/trace-logger.js";
import { SessionRuntimeState } from "../engine/session-runtime-state.js";
import { UsageAndTraceService } from "../engine/usage-and-trace-service.js";
import { createInMemoryDriver } from "./helpers/harness-core-helpers.js";

function formatLocalTodayKey(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

describe("Issue #837: 本地 Token 用量按稳定模型配置 modelId 区分同名自定义供应商模型", () => {
  it("两个自定义 OpenAI 兼容供应商共用相同上游模型名 shared-alias 时按 modelId 拆行，同配置重复调用继续合并", async () => {
    const driver = createInMemoryDriver();
    const service = new UsageAndTraceService({
      driver,
      traceLogger: new HarnessTraceLogger({}),
      runtimeState: new SessionRuntimeState(driver)
    });

    await service.recordLocalUsage({
      inputTokens: 6,
      outputTokens: 4,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 10,
      source: "local_direct",
      providerType: "openai",
      modelId: "custom-vendor-a",
      modelKey: "shared-alias",
      modelLabel: "Vendor A"
    });

    await service.recordLocalUsage({
      inputTokens: 7,
      outputTokens: 3,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 10,
      source: "local_direct",
      providerType: "openai",
      modelId: "custom-vendor-b",
      modelKey: "shared-alias",
      modelLabel: "Vendor B"
    });

    const summaryAfterTwo = await service.getLocalUsageSummary("today");
    expect(summaryAfterTwo.totals.totalTokens).toBe(20);
    expect(summaryAfterTwo.totals.turns).toBe(2);
    expect(summaryAfterTwo.byModel).toHaveLength(2);

    const rowA = summaryAfterTwo.byModel.find((m) => m.modelId === "custom-vendor-a");
    const rowB = summaryAfterTwo.byModel.find((m) => m.modelId === "custom-vendor-b");
    expect(rowA).toMatchObject({
      modelId: "custom-vendor-a",
      modelKey: "shared-alias",
      modelLabel: "Vendor A",
      source: "local_direct",
      providerType: "openai",
      totalTokens: 10,
      turns: 1
    });
    expect(rowB).toMatchObject({
      modelId: "custom-vendor-b",
      modelKey: "shared-alias",
      modelLabel: "Vendor B",
      source: "local_direct",
      providerType: "openai",
      totalTokens: 10,
      turns: 1
    });

    // 同一模型配置再次调用仍正确合并到 Vendor A，不污染 Vendor B
    await service.recordLocalUsage({
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 15,
      source: "local_direct",
      providerType: "openai",
      modelId: "custom-vendor-a",
      modelKey: "shared-alias",
      modelLabel: "Vendor A"
    });

    const summaryAfterThird = await service.getLocalUsageSummary("today");
    expect(summaryAfterThird.totals.totalTokens).toBe(35);
    expect(summaryAfterThird.totals.turns).toBe(3);
    expect(summaryAfterThird.byModel).toHaveLength(2);
    expect(summaryAfterThird.byModel.find((m) => m.modelId === "custom-vendor-a")).toMatchObject({
      modelLabel: "Vendor A",
      totalTokens: 25,
      turns: 2
    });
    expect(summaryAfterThird.byModel.find((m) => m.modelId === "custom-vendor-b")).toMatchObject({
      modelLabel: "Vendor B",
      totalTokens: 10,
      turns: 1
    });
  });

  it("历史旧存储记录（不含 modelId）仍可正常读取汇总，且与新带 modelId 记录共存不误合并", async () => {
    const driver = createInMemoryDriver();
    const todayKey = formatLocalTodayKey();
    await driver.persistence.kvStore.put(["usage", "daily_v1"], todayKey, {
      date: todayKey,
      entries: [
        {
          inputTokens: 12,
          outputTokens: 8,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 20,
          source: "local_direct",
          providerType: "openai",
          modelKey: "shared-alias",
          modelLabel: "Legacy Model",
          turns: 2
        }
      ]
    });

    const engine = new HarnessEngine({ driver });
    const legacyOnly = await engine.getLocalUsageSummary("today");
    expect(legacyOnly.totals.totalTokens).toBe(20);
    expect(legacyOnly.byModel).toHaveLength(1);
    expect(legacyOnly.byModel[0]).toMatchObject({
      modelKey: "shared-alias",
      modelLabel: "Legacy Model",
      totalTokens: 20,
      turns: 2
    });
    expect(legacyOnly.byModel[0]?.modelId).toBeUndefined();

    // 写入一条携带 modelId 的同名新记录后，旧记录保留独立行而不被新配置覆盖
    const service = new UsageAndTraceService({
      driver,
      traceLogger: new HarnessTraceLogger({}),
      runtimeState: new SessionRuntimeState(driver)
    });
    await service.recordLocalUsage({
      inputTokens: 5,
      outputTokens: 5,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 10,
      source: "local_direct",
      providerType: "openai",
      modelId: "vendor-new",
      modelKey: "shared-alias",
      modelLabel: "Vendor New"
    });

    const combined = await engine.getLocalUsageSummary("today");
    expect(combined.totals.totalTokens).toBe(30);
    expect(combined.totals.turns).toBe(3);
    expect(combined.byModel).toHaveLength(2);
    expect(combined.byModel.find((m) => !m.modelId)).toMatchObject({
      modelLabel: "Legacy Model",
      totalTokens: 20,
      turns: 2
    });
    expect(combined.byModel.find((m) => m.modelId === "vendor-new")).toMatchObject({
      modelLabel: "Vendor New",
      totalTokens: 10,
      turns: 1
    });
  });
});
