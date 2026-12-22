// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  LocalUsageHeatmap,
  OrganizationSummary,
  PermissionMode,
  UsageHeatmapResponse
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { ControlCenterClient } from "../client/control-center-client.js";
import { AccountUsageSection } from "../components/AccountUsageSection.js";
import { UsageHeatmapSection } from "../components/UsageHeatmapSection.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  buildHeatmapViewModel,
  computeHeatmapLevel,
  mergeUsageHeatmapDays
} from "../utils/usage-heatmap.js";
import { registerUiWorkbenchHooks, selectCustomSelectOption } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

function makeOrg(id = "org-1"): OrganizationSummary {
  const now = "2026-12-06T00:00:00.000Z";
  return {
    id,
    slug: id,
    name: "Acme Org",
    status: "active",
    defaultPermissionMode: "auto",
    allowedPermissionModes: ["auto", "manual", "plan", "accept_edits"] as PermissionMode[],
    maxSandboxes: 5,
    maxRunningSandboxes: 2,
    maxRunningSessionSpaces: 2,
    maxRetainedSessionSpaces: 10,
    sessionSpaceRetentionDays: 30,
    sandboxImage: "img",
    systemInstructionsPrefix: "",
    createdAt: now,
    updatedAt: now
  };
}

describe("Tokens 消耗热力图纯算法与合并口径 (#418)", () => {
  it("正确合并中控网关与桌面本机直连、剔除重复 org_gateway 与 mock、并计算真实消耗与缓存命中率", () => {
    const gateway: UsageHeatmapResponse = {
      timezone: "Asia/Shanghai",
      earliestDate: "2026-12-05",
      days: [
        {
          date: "2026-12-05",
          requests: 10,
          inputTokens: 8000,
          outputTokens: 2000,
          cachedInputTokens: 6000,
          reasoningTokens: 0,
          totalTokens: 10_000,
          realTokens: 4000,
          costUsd: 0.42
        }
      ]
    };
    const local: LocalUsageHeatmap = {
      timezone: "Asia/Shanghai",
      earliestDate: "2026-12-05",
      days: [
        {
          date: "2026-12-05",
          bySource: {
            // 重复记录，合并时必须剔除
            org_gateway: {
              inputTokens: 8000,
              outputTokens: 2000,
              cachedInputTokens: 6000,
              reasoningTokens: 0,
              totalTokens: 10_000,
              turns: 10
            },
            // 本地直连，必须累加
            local_direct: {
              inputTokens: 2000,
              outputTokens: 500,
              cachedInputTokens: 500,
              reasoningTokens: 0,
              totalTokens: 2500,
              turns: 3
            },
            // Mock 流量，必须剔除
            mock: {
              inputTokens: 90_000,
              outputTokens: 10_000,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 100_000,
              turns: 99
            },
            unknown: {
              inputTokens: 0,
              outputTokens: 0,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 0,
              turns: 0
            }
          }
        }
      ]
    };

    const mergedAll = mergeUsageHeatmapDays({
      gatewayDays: gateway.days,
      localHeatmap: local,
      sourceFilter: "all"
    });
    const dayAll = mergedAll.get("2026-12-05");
    expect(dayAll).toMatchObject({
      requests: 13,
      inputTokens: 10_000,
      outputTokens: 2500,
      cachedInputTokens: 6500,
      totalTokens: 12_500,
      realTokens: 6000,
      costUsd: 0.42,
      gatewayTokens: 10_000,
      localTokens: 2500,
      hasGateway: true,
      hasLocal: true
    });

    const mergedLocalOnly = mergeUsageHeatmapDays({
      gatewayDays: gateway.days,
      localHeatmap: local,
      sourceFilter: "local"
    });
    expect(mergedLocalOnly.get("2026-12-05")).toMatchObject({
      requests: 3,
      totalTokens: 2500,
      realTokens: 2000,
      costUsd: 0
    });
  });

  it("按周一至周日 53 周对齐分段，并在展开更早记录后共享全局色阶上限", () => {
    // 2026-12-06 为周日：第 0 段起止严格为 2025-12-01（周一）至 2026-12-06（周日）
    const mergedMap = mergeUsageHeatmapDays({
      gatewayDays: [
        {
          date: "2025-11-30", // 比第 0 段早 1 天 -> 落入第 1 段末尾（周日）
          requests: 4,
          inputTokens: 4000,
          outputTokens: 1000,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 5000,
          realTokens: 5000,
          costUsd: 0.2
        },
        {
          date: "2026-12-06",
          requests: 8,
          inputTokens: 16_000,
          outputTokens: 4000,
          cachedInputTokens: 10_000,
          reasoningTokens: 0,
          totalTokens: 20_000,
          realTokens: 10_000,
          costUsd: 0.8
        }
      ]
    });

    const collapsed = buildHeatmapViewModel({
      mergedMap,
      metric: "totalTokens",
      expanded: false,
      todayKey: "2026-12-06"
    });
    expect(collapsed.hasOlderHistory).toBe(true);
    expect(collapsed.totalHistoricalSegments).toBe(2);
    expect(collapsed.segments).toHaveLength(1);
    expect(collapsed.segments[0]?.startDate).toBe("2025-12-01");
    expect(collapsed.segments[0]?.endDate).toBe("2026-12-06");
    expect(collapsed.segments[0]?.weeks).toHaveLength(53);
    expect(collapsed.kpis.totalTokens).toBe(20_000);
    expect(collapsed.kpis.realTokens).toBe(10_000);
    expect(collapsed.kpis.cacheHitRate).toBeCloseTo(10_000 / 16_000, 5);

    const expanded = buildHeatmapViewModel({
      mergedMap,
      metric: "totalTokens",
      expanded: true,
      todayKey: "2026-12-06"
    });
    expect(expanded.segments).toHaveLength(2);
    expect(expanded.segments[1]?.endDate).toBe("2025-11-30");
    expect(expanded.segments[1]?.startDate).toBe("2024-11-25");
    expect(expanded.kpis.totalTokens).toBe(25_000);
    // 同值共享全局最大值 20_000：5000 -> sqrt(0.25)=0.5 -> level 2; 20_000 -> level 4
    expect(computeHeatmapLevel(5000, expanded.maxMetricValue)).toBe(2);
    expect(computeHeatmapLevel(20_000, expanded.maxMetricValue)).toBe(4);
  });
});

describe("Tokens 消耗热力图 UI、筛选联动与左下角快捷菜单 (#418)", () => {
  const realClient = useHarnessStore.getState().client;

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useHarnessStore.setState({
      client: realClient,
      platformBridge: null,
      authStatus: "unauthenticated",
      currentUser: null,
      activeOrg: null,
      orgRole: null,
      organizations: [],
      executionMode: "cloud",
      myUsageRange: "30d",
      myUsageDashboard: null,
      myUsageHeatmap: null,
      myUsageLogs: [],
      selectedHeatmapDate: null,
      selectedDateLogs: [],
      selectedDateLogsLoading: false,
      selectedDateLogsError: null,
      myQuotas: [],
      myAuthSessions: [],
      localUsageSummary: null,
      localUsageHeatmap: null,
      accountUsageLoading: false,
      accountUsageDetailsLoading: false,
      accountUsageError: null,
      settingsModalOpen: false,
      settingsFocusSection: null,
      sessions: [],
      sessionGroups: [],
      activeSessionId: null,
      messages: [],
      settings: null
    });
  });

  it("支持 Desktop 来源筛选、度量切换、多段展开与点击日期筛选当日请求", async () => {
    const getLogsByDateSpy = vi
      .spyOn(ControlCenterClient.prototype, "getMyUsageLogsByDate")
      .mockResolvedValue({
        items: [
          {
            id: "day-log-1",
            requestId: "req-day-1",
            orgId: "org-1",
            userId: "u-1",
            workspaceId: "ws-1",
            providerId: "p-1",
            modelId: "m-1",
            providerType: "openai",
            modelKey: "gpt-5-heatmap",
            reasoningEffort: "medium",
            billingSource: "org",
            callSource: "interactive",
            inputTokens: 10_000,
            outputTokens: 2000,
            cachedInputTokens: 8000,
            reasoningTokens: 0,
            totalTokens: 12_000,
            costUsd: 1.25,
            latencyMs: 240,
            httpStatus: 200,
            status: "ok",
            createdAt: "2026-12-06T10:00:00.000Z"
          }
        ],
        total: 1
      });

    const ccClient = useHarnessStore.getState().controlCenterClient;
    ccClient.setTokens("jwt-test", "rt-test");

    useHarnessStore.setState({
      executionMode: "local-daemon",
      currentUser: {
        id: "u-1",
        email: "u1@acme.dev",
        displayName: "U1",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z"
      },
      activeOrg: makeOrg("org-1"),
      myUsageHeatmap: {
        timezone: "Asia/Shanghai",
        earliestDate: "2025-10-01",
        days: [
          {
            date: "2025-10-01",
            requests: 2,
            inputTokens: 1000,
            outputTokens: 500,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 1500,
            realTokens: 1500,
            costUsd: 0.1
          },
          {
            date: "2026-12-06",
            requests: 10,
            inputTokens: 10_000,
            outputTokens: 2000,
            cachedInputTokens: 8000,
            reasoningTokens: 0,
            totalTokens: 12_000,
            realTokens: 4000,
            costUsd: 1.25
          }
        ]
      },
      localUsageHeatmap: {
        timezone: "Asia/Shanghai",
        earliestDate: "2026-12-06",
        days: [
          {
            date: "2026-12-06",
            bySource: {
              org_gateway: { inputTokens: 10_000, outputTokens: 2000, cachedInputTokens: 8000, reasoningTokens: 0, totalTokens: 12_000, turns: 10 },
              local_direct: { inputTokens: 2000, outputTokens: 1000, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 3000, turns: 4 },
              mock: { inputTokens: 50_000, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 50_000, turns: 50 },
              unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
            }
          }
        ]
      },
      myUsageLogs: [
        {
          id: "recent-1",
          requestId: "req-recent-1",
          orgId: "org-1",
          userId: "u-1",
          workspaceId: "ws-1",
          providerId: "p-1",
          modelId: "m-1",
          providerType: "openai",
          modelKey: "claude-recent-fallback",
          billingSource: "org",
          callSource: "interactive",
          inputTokens: 100,
          outputTokens: 50,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150,
          costUsd: 0.01,
          latencyMs: 120,
          httpStatus: 200,
          status: "ok",
          createdAt: "2026-12-05T10:00:00.000Z"
        }
      ]
    });

    const { rerender } = render(
      <div>
        <UsageHeatmapSection todayKey="2026-12-06" />
        <AccountUsageSection mode="usage" />
      </div>
    );

    // 验证合并后 KPI（近 53 周：网关 12k/10次 + 本地直连 3k/4轮；mock 被剔除）
    const standalone = screen.getAllByTestId("usage-heatmap-section")[0]!;
    expect(within(standalone).getByTestId("heatmap-kpi-cost").textContent).toBe("$1.25");
    expect(within(standalone).getByTestId("heatmap-kpi-requests").textContent).toBe("14");
    expect(within(standalone).getByTestId("heatmap-kpi-real-tokens").textContent).toBe("7k");
    // cacheHitRate = 8000 / (10000 + 2000) = 66.7%
    expect(within(standalone).getByTestId("heatmap-kpi-cache-hit").textContent).toBe("66.7%");

    // 确认已移除问号公式 tip、教学说明与「不计 USD」重复提示
    expect(within(standalone).queryByTestId("heatmap-help-real-tokens")).toBeNull();
    expect(within(standalone).queryByTestId("heatmap-help-cache-hit")).toBeNull();
    expect(standalone.textContent).not.toContain("最近 53 周的每日用量");
    expect(standalone.textContent).not.toContain("不计 USD");

    // 切换仅查看「本地直连」
    fireEvent.click(within(standalone).getByTestId("heatmap-source-local"));
    expect(within(standalone).getByTestId("heatmap-kpi-cost").textContent).toBe("$0.00");
    expect(within(standalone).getByTestId("heatmap-kpi-requests").textContent).toBe("4");
    expect(within(standalone).getByTestId("heatmap-kpi-real-tokens").textContent).toBe("3k");

    // 切回「全部来源」并切换度量指标为「预估费用」
    fireEvent.click(within(standalone).getByTestId("heatmap-source-all"));
    selectCustomSelectOption(within(standalone).getByTestId("heatmap-metric-select"), "costUsd");

    // 展开更早 53 周分段（包含 2025-10-01）
    expect(within(standalone).queryByTestId("heatmap-segment-1")).toBeNull();
    fireEvent.click(within(standalone).getByTestId("heatmap-expand-toggle"));
    expect(within(standalone).getByTestId("heatmap-segment-1")).toBeTruthy();
    expect(within(standalone).getByTestId("heatmap-kpi-requests").textContent).toBe("16");

    // 悬停并点击 2026-12-06 单元格筛选当天请求日志
    const cell = within(standalone).getByTestId("heatmap-cell-2026-12-06");
    fireEvent.mouseEnter(cell);
    expect(within(standalone).getByTestId("heatmap-hover-detail").textContent).toContain("2026年12月6日");
    expect(within(standalone).getByTestId("heatmap-hover-detail").textContent).toContain("网关 12k · 本机 3k");

    fireEvent.click(cell);
    await waitFor(() => {
      expect(getLogsByDateSpy).toHaveBeenCalledWith("2026-12-06", expect.any(String), 100);
      expect(screen.queryByTestId("heatmap-selected-date-banner")).toBeNull();
      expect(screen.getByTestId("gateway-usage-logs-title").textContent).toContain("当日请求");
      expect(screen.getByTestId("gateway-usage-logs-title").textContent).toContain("2026年12月6日");
      expect(screen.getByTestId("gateway-usage-logs-card").textContent).toContain("推理强度");
      expect(screen.getByTestId("gateway-usage-logs-card").textContent).toContain("gpt-5-heatmap");
      expect(screen.getByTestId("gateway-usage-logs-card").textContent).toContain("中");
    });

    // 清除日期后恢复范围驱动的请求列表
    fireEvent.click(screen.getByTestId("clear-heatmap-date-btn"));
    expect(screen.queryByTestId("heatmap-selected-date-banner")).toBeNull();
    expect(screen.getByTestId("gateway-usage-logs-title").textContent).toBe("请求列表");
    expect(screen.getByTestId("gateway-usage-logs-card").textContent).toContain("claude-recent-fallback");
    expect(screen.getByTestId("gateway-usage-logs-card").textContent).toContain("—");

    // 切到云端模式时，来源切换条自动隐藏；无更早历史时不渲染展开入口
    act(() => {
      useHarnessStore.setState({
        executionMode: "cloud",
        myUsageHeatmap: {
          timezone: "Asia/Shanghai",
          earliestDate: "2026-12-06",
          days: [
            {
              date: "2026-12-06",
              requests: 1,
              inputTokens: 100,
              outputTokens: 50,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 150,
              realTokens: 150,
              costUsd: 0.01
            }
          ]
        }
      });
    });
    rerender(<UsageHeatmapSection todayKey="2026-12-06" />);
    expect(screen.queryByTestId("heatmap-source-filter")).toBeNull();
    expect(screen.queryByTestId("heatmap-expand-toggle")).toBeNull();
  });

  it("Web 云端与 Desktop 左下角个人菜单均提供「Tokens 消耗热力图」快捷入口，点击直达设置热力图界面", async () => {
    const now = new Date().toISOString();
    vi.spyOn(ControlCenterClient.prototype, "getMe").mockResolvedValue({
      user: {
        id: "u-menu",
        email: "menu@acme.dev",
        displayName: "Menu Tester",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: makeOrg("org-1"),
      orgRole: "member",
      organizations: [{ orgId: "org-1", orgSlug: "org-1", orgName: "Acme Org", role: "member" }],
      currentSessionId: "auth-1"
    });
    vi.spyOn(ControlCenterClient.prototype, "getMyUsage").mockResolvedValue({
      dashboard: {
        range: "30d",
        from: now,
        to: now,
        totals: {
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          orgCostUsd: 0,
          personalByokCostUsd: 0,
          orgTokens: 0,
          personalByokTokens: 0
        },
        byUser: [],
        byModel: [],
        byWorkspace: [],
        byDay: []
      },
      logs: []
    });
    const getHeatmapSpy = vi
      .spyOn(ControlCenterClient.prototype, "getMyUsageHeatmap")
      .mockResolvedValue({ timezone: "Asia/Shanghai", earliestDate: null, days: [] });
    vi.spyOn(ControlCenterClient.prototype, "getMyQuotas").mockResolvedValue([]);
    vi.spyOn(ControlCenterClient.prototype, "listMySessions").mockResolvedValue([]);

    const ccClient = useHarnessStore.getState().controlCenterClient;
    ccClient.setTokens("jwt-menu", "rt-menu");

    useHarnessStore.setState({
      authStatus: "authenticated",
      executionMode: "cloud",
      leftSidebarOpen: true,
      currentUser: {
        id: "u-menu",
        email: "menu@acme.dev",
        displayName: "Menu Tester",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: makeOrg("org-1"),
      organizations: [{ orgId: "org-1", orgSlug: "org-1", orgName: "Acme Org", role: "member" }]
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    fireEvent.click(screen.getByRole("button", { name: /Menu Tester/i }));
    expect(screen.getByTestId("sidebar-account-usage-btn").textContent).toContain("账户与安全");
    const heatmapShortcut = screen.getByTestId("sidebar-usage-heatmap-btn");
    expect(heatmapShortcut.textContent).toContain("Tokens 消耗热力图");

    fireEvent.click(heatmapShortcut);

    const dialog = await screen.findByRole("dialog", { name: "设置" });
    await waitFor(() => {
      expect(within(dialog).getByTestId("usage-heatmap-section")).toBeTruthy();
      expect(getHeatmapSpy).toHaveBeenCalled();
    });
  });

  it("近 53 周区间内指标全为 0 时隐藏热力图网格与图例，仅渲染单行安静空态并保留 KPI 条 (#540)", () => {
    useHarnessStore.setState({
      executionMode: "cloud",
      myUsageHeatmap: {
        timezone: "Asia/Shanghai",
        earliestDate: null,
        days: []
      },
      localUsageHeatmap: null,
      selectedHeatmapDate: null,
      accountUsageLoading: false
    });

    const { rerender } = render(<UsageHeatmapSection todayKey="2026-12-06" />);

    expect(screen.getByTestId("usage-overview-kpis")).toBeTruthy();
    expect(screen.getByTestId("heatmap-kpi-requests").textContent).toBe("0");
    expect(screen.getByTestId("usage-heatmap-empty").textContent).toContain("暂无用量记录");
    expect(screen.queryByTestId("heatmap-segment-0")).toBeNull();
    expect(screen.queryByRole("grid")).toBeNull();
    expect(screen.queryByText("少")).toBeNull();
    expect(screen.queryByText("多")).toBeNull();

    // 存在任意一天用量数据时恢复热力图网格与图例
    act(() => {
      useHarnessStore.setState({
        myUsageHeatmap: {
          timezone: "Asia/Shanghai",
          earliestDate: "2026-12-06",
          days: [
            {
              date: "2026-12-06",
              requests: 1,
              inputTokens: 100,
              outputTokens: 50,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 150,
              realTokens: 150,
              costUsd: 0.01
            }
          ]
        }
      });
    });

    rerender(<UsageHeatmapSection todayKey="2026-12-06" />);
    expect(screen.queryByTestId("usage-heatmap-empty")).toBeNull();
    expect(screen.getByTestId("heatmap-segment-0")).toBeTruthy();
    expect(screen.getByRole("grid")).toBeTruthy();
    expect(screen.getByText("少")).toBeTruthy();
    expect(screen.getByText("多")).toBeTruthy();
  });
});
