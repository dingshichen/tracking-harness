// @vitest-environment happy-dom
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AdminBotSummary,
  ControlModelSummary,
  ControlProviderSummary,
  EffectiveCatalogResponse,
  OrgWebToolsSettings,
  UsageDashboardStats,
  WebToolUsageStats
} from "@tracking-harness/protocol";
import { AdminToastProvider } from "../components/AdminToast.js";
import { AuditLogsView } from "../components/AuditLogsView.js";
import { BotsView } from "../components/BotsView.js";
import { MyResourcesView } from "../components/MyResourcesView.js";
import { MyUsageView } from "../components/MyUsageView.js";
import { ProvidersModelsView } from "../components/ProvidersModelsView.js";
import { QuotasUsageView } from "../components/QuotasUsageView.js";
import { WebToolsView } from "../components/WebToolsView.js";
import { makeMockAdminClient, now, registerAdminCleanup } from "./helpers/admin-test-helpers.js";

/**
 * Issues #729 / #731 / #732 / #749 / #750 中控台专项回归测试：
 * - #729: TableEmptyState 区分初始零数据与筛选无命中（附一键重置筛选），BotsView 页头等高控件、空页静默、贴底划线 Tab 与 SegmentedControl
 * - #731: MyResourcesView 去三层嵌套、全角括号计数、显式未限制/未配置策略项、高危跳过权限 danger 分级与 0 模型引导空态
 * - #732: MyUsageView 个人估算费用标题、$0.00 中性色、四卡副标题对齐、默认近 7 天周期与零调用空态层次
 * - #749: WebToolsView 总开关关闭时子开关中性关闭禁用、路由选择器不可用提示，保存/刷新/重登后再开启恢复原配置
 * - #750: ProvidersModelsView 空态单主按钮与页头按钮尺寸统一、无模型时折叠与明确禁用原因、添加供应商后渐进展示模型配置
 * @author ding.shichen
 */

registerAdminCleanup();

const emptyDashboard: UsageDashboardStats = {
  range: "7d",
  from: now,
  to: now,
  totals: {
    requests: 0,
    totalRequests: 0,
    quotaRejectedRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    orgTokens: 0,
    orgCostUsd: 0,
    personalByokTokens: 0,
    personalByokCostUsd: 0
  },
  byModel: [],
  byUser: [],
  byWorkspace: [],
  byDay: []
};

const emptyWebToolStats: WebToolUsageStats = {
  range: "30d",
  totalRequests: 0,
  searchRequests: 0,
  fetchRequests: 0,
  successCount: 0,
  notFoundCount: 0,
  deniedCount: 0,
  errorCount: 0,
  successRate: 0,
  avgLatencyMs: 0,
  estimatedCostUsd: 0
};

describe("Issue #729: Cross-page TableEmptyState initial vs filtered states & BotsView header/tabs", () => {
  it("distinguishes initial empty state from filtered no-match with one-click reset across BotsView, WebToolsView, QuotasUsageView and AuditLogsView", async () => {
    const listBotsSpy = vi.fn(async () => ({ items: [] as AdminBotSummary[], total: 0 }));
    const listBotTicketsSpy = vi.fn(async () => ({ items: [], total: 0 }));
    const client = makeMockAdminClient({
      getBotsOverview: vi.fn(async () => ({
        totalBots: 0,
        activeBots: 0,
        disabledBots: 0,
        workingBots: 0,
        errorBots: 0,
        offlineBots: 0,
        runningTickets: 0,
        queuedTickets: 0,
        attentionTickets: 0,
        errorTickets: 0,
        failedEffects: 0,
        pendingEffects: 0
      })),
      listBots: listBotsSpy,
      listBotTickets: listBotTicketsSpy
    });

    const botsRender = render(
      <AdminToastProvider>
        <BotsView client={client} canWrite />
      </AdminToastProvider>
    );

    // 1. 0 Bot 初始空态：不误报「没有匹配的结果」，无重置按钮，且不显示亮橙自动刷新开关
    const botsEmpty = await screen.findByTestId("bots-empty-state");
    expect(botsEmpty.getAttribute("data-empty-state")).toBe("initial");
    expect(botsEmpty.textContent).toContain("暂无 Bot");
    expect(botsEmpty.textContent).not.toContain("没有匹配的结果");
    expect(within(botsEmpty).queryByTestId("bots-empty-state-reset")).toBeNull();
    expect(screen.queryByTestId("bots-auto-refresh-toggle")).toBeNull();

    // 二级 Tab 贴底划线（容器无 pb-2，激活 Tab 为 border-accent）且工位/列表复用 SegmentedControl
    const tablist = screen.getByTestId("bots-view-tablist");
    expect(tablist.className).not.toContain("pb-2");
    const botsTab = screen.getByTestId("bots-view-tab-bots");
    expect(botsTab.className).toContain("border-b-2");
    expect(botsTab.className).toContain("border-accent");
    expect(screen.getByTestId("bots-layout-segmented")).toBeTruthy();

    // 输入筛选词后 0 命中：显示「没有匹配的结果」并支持一键「重置筛选」
    fireEvent.change(screen.getByLabelText("按名称搜索 Bot"), { target: { value: "not-found" } });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await waitFor(() => {
      expect(screen.getByTestId("bots-empty-state").getAttribute("data-empty-state")).toBe("filtered");
    });
    expect(screen.getByTestId("bots-empty-state").textContent).toContain("没有匹配的结果");
    fireEvent.click(screen.getByTestId("bots-empty-state-reset"));
    await waitFor(() => {
      expect((screen.getByLabelText("按名称搜索 Bot") as HTMLInputElement).value).toBe("");
      expect(screen.getByTestId("bots-empty-state").getAttribute("data-empty-state")).toBe("initial");
    });

    // 切到「全部任务 / 异常」0 数据时显示「暂无任务工单」
    fireEvent.click(screen.getByTestId("bots-view-tab-tickets"));
    const ticketsEmpty = await screen.findByTestId("bot-tickets-empty-state");
    expect(ticketsEmpty.getAttribute("data-empty-state")).toBe("initial");
    expect(ticketsEmpty.textContent).toContain("暂无任务工单");
    expect(ticketsEmpty.textContent).not.toContain("没有匹配的结果");
    botsRender.unmount();

    // 2. 有 Bot 时：页头显示与「刷新」按钮等高同圆角（h-8 rounded-xl）的自动刷新开关
    const populatedBot: AdminBotSummary = {
      id: "bot-729",
      orgId: "org-1",
      ownerUserId: "u-1",
      ownerEmail: "alice@acme.dev",
      ownerDisplayName: "Alice",
      ownerBotCount: 1,
      name: "研发助手",
      status: "active",
      createdAt: now,
      updatedAt: now
    };
    const populatedBotsRender = render(
      <AdminToastProvider>
        <BotsView
          client={makeMockAdminClient({
            listBots: vi.fn(async () => ({ items: [populatedBot], total: 1 }))
          })}
          canWrite
        />
      </AdminToastProvider>
    );
    const autoRefreshEl = await screen.findByTestId("bots-auto-refresh-toggle");
    expect(autoRefreshEl.className).toContain("rounded-xl");
    expect(autoRefreshEl.className).toContain("h-8");
    populatedBotsRender.unmount();

    // 3. WebToolsView 初始空态显示「暂无联网调用记录」，筛选无命中显示「没有匹配的结果」+ 重置按钮
    const webToolsClient = makeMockAdminClient({
      getWebToolUsage: vi.fn(async () => ({ stats: emptyWebToolStats, logs: [], total: 0 }))
    });
    const webToolsRender = render(
      <AdminToastProvider>
        <WebToolsView client={webToolsClient} canWrite />
      </AdminToastProvider>
    );
    const webToolsEmpty = await screen.findByTestId("web-tools-usage-empty-state");
    expect(webToolsEmpty.getAttribute("data-empty-state")).toBe("initial");
    expect(webToolsEmpty.textContent).toContain("暂无联网调用记录");
    fireEvent.change(screen.getByLabelText("搜索联网调用关键词或成员"), {
      target: { value: "deepseek.com" }
    });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await waitFor(() => {
      expect(screen.getByTestId("web-tools-usage-empty-state").getAttribute("data-empty-state")).toBe("filtered");
    });
    fireEvent.click(screen.getByTestId("web-tools-usage-empty-state-reset"));
    await waitFor(() => {
      expect(screen.getByTestId("web-tools-usage-empty-state").getAttribute("data-empty-state")).toBe("initial");
    });
    webToolsRender.unmount();

    // 4. QuotasUsageView 与 AuditLogsView 初始空态与筛选重置
    const quotasClient = makeMockAdminClient({
      getUsageDashboard: vi.fn(async () => emptyDashboard),
      listUsageLogs: vi.fn(async () => ({ items: [], total: 0 }))
    });
    const quotasRender = render(
      <AdminToastProvider>
        <QuotasUsageView client={quotasClient} canWrite orgId="org-1" orgName="Acme" />
      </AdminToastProvider>
    );
    const quotasEmpty = await screen.findByTestId("usage-logs-empty-state");
    expect(quotasEmpty.getAttribute("data-empty-state")).toBe("initial");
    expect(quotasEmpty.textContent).toContain("当前时段暂无调用流水");
    fireEvent.change(screen.getByLabelText("搜索网关调用模型或用户"), {
      target: { value: "gpt-5" }
    });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await waitFor(() => {
      expect(screen.getByTestId("usage-logs-empty-state").getAttribute("data-empty-state")).toBe("filtered");
    });
    fireEvent.click(screen.getByTestId("usage-logs-empty-state-reset"));
    await waitFor(() => {
      expect(screen.getByTestId("usage-logs-empty-state").getAttribute("data-empty-state")).toBe("initial");
    });
    quotasRender.unmount();

    const auditClient = makeMockAdminClient({
      listAuditLogs: vi.fn(async () => ({ items: [], total: 0 }))
    });
    render(
      <AdminToastProvider>
        <AuditLogsView client={auditClient} />
      </AdminToastProvider>
    );
    const auditEmpty = await screen.findByTestId("audit-logs-empty-state");
    expect(auditEmpty.getAttribute("data-empty-state")).toBe("initial");
    expect(auditEmpty.textContent).toContain("暂无审计日志");
    fireEvent.change(screen.getByLabelText("搜索审计日志"), { target: { value: "nonexistent" } });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await waitFor(() => {
      expect(screen.getByTestId("audit-logs-empty-state").getAttribute("data-empty-state")).toBe("filtered");
    });
    fireEvent.click(screen.getByTestId("audit-logs-empty-state-reset"));
    await waitFor(() => {
      expect(screen.getByTestId("audit-logs-empty-state").getAttribute("data-empty-state")).toBe("initial");
    });
  });
});

describe("Issue #731: MyResourcesView flat layout, risk-graded bypass_permissions, explicit empty policies & guidance", () => {
  it("renders flat divide-y layout without nested gray cards, grades bypass_permissions as danger, shows explicit unset policy rows, and guides empty model state", async () => {
    const emptyCatalog: EffectiveCatalogResponse = {
      models: [],
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["auto", "manual", "accept_edits", "plan", "bypass_permissions"],
        deniedTools: [],
        systemInstructionsPrefix: ""
      }
    };

    const emptyRender = render(
      <MyResourcesView
        client={makeMockAdminClient({
          getMyCatalog: vi.fn(async () => emptyCatalog)
        })}
      />
    );

    // 1. 0 模型空态提供联系管理员或配置个人 BYOK 引导
    const emptyBox = await screen.findByTestId("my-resources-models-empty");
    expect(emptyBox.textContent).toContain("暂未获得组织模型授权");
    expect(emptyBox.textContent).toContain("BYOK");

    // 2. 策略区使用扁平 divide-y，不嵌套 bg-sidebar 灰盒
    const policyList = screen.getByTestId("my-resources-policy-list");
    expect(policyList.className).toContain("divide-y");
    expect(screen.getByTestId("my-resources-permission-modes").className).not.toContain("bg-sidebar");

    // 3. 权限模式不堆砌 5 枚胶囊：默认项为 accent，高危跳过权限为 danger，其余普通模式转为轻量文本
    const permRow = screen.getByTestId("my-resources-permission-modes");
    const badges = permRow.querySelectorAll("[data-status-tone]");
    expect(badges.length).toBe(2);
    expect(within(permRow).getByText("自动（默认）").getAttribute("data-status-tone")).toBe("accent");
    expect(within(permRow).getByText("跳过权限").getAttribute("data-status-tone")).toBe("danger");
    expect(screen.getByTestId("my-resources-secondary-modes").textContent).toContain("手动确认");
    expect(screen.getByTestId("my-resources-secondary-modes").textContent).toContain("规划");

    // 4. 未配置禁用工具与统一系统指令显式展示「未限制」「未配置」
    expect(screen.getByTestId("my-resources-denied-tools-row").textContent).toContain("强制禁用工具");
    expect(screen.getByTestId("my-resources-denied-tools-empty").textContent).toBe("未限制");
    expect(screen.getByTestId("my-resources-system-instructions-row").textContent).toContain("统一系统指令");
    expect(screen.getByTestId("my-resources-system-instructions-empty").textContent).toBe("未配置");
    emptyRender.unmount();

    // 5. 有授权模型态：标题用全角括号，行容器用扁平 divide-y 而非 bg-sidebar 嵌套灰卡
    const models = await makeMockAdminClient().listModels();
    render(
      <MyResourcesView
        client={makeMockAdminClient({
          getMyCatalog: vi.fn(async () => ({
            models,
            policy: emptyCatalog.policy
          }))
        })}
      />
    );
    expect(await screen.findByText("已授权的组织模型（1）")).toBeTruthy();
    const listEl = screen.getByTestId("my-resources-models-list");
    expect(listEl.className).toContain("divide-y");
    const rowEl = screen.getByTestId(`my-resources-model-row-${models[0]!.id}`);
    expect(rowEl.className).not.toContain("bg-sidebar");
  });
});

describe("Issue #732: MyUsageView personal cost label, neutral $0.00, aligned KPI hints, 7d default & compact empty layout", () => {
  it("uses personal org-model cost label with neutral $0.00, defaults to 7d, aligns all 4 KPI subtitles, and pairs empty cards cleanly", async () => {
    const getMyUsage = vi.fn(async () => ({
      dashboard: emptyDashboard,
      logs: [],
      logsTotal: 0
    }));

    render(
      <MyUsageView
        client={makeMockAdminClient({
          getMyUsage,
          getMyQuotas: vi.fn(async () => [])
        })}
      />
    );

    const view = await screen.findByTestId("portal-my-usage-view");

    // 1. 默认统计周期统一为近 7 天，侧栏与页头命名统一为「我的用量」
    expect(getMyUsage).toHaveBeenCalledWith("7d", expect.any(Object));
    expect(within(view).getByRole("heading", { level: 1 }).textContent).toBe("我的用量");
    const rangeGroup = within(view).getByTestId("my-usage-range-segmented");
    expect(within(rangeGroup).getByRole("button", { name: "近 7 天" }).getAttribute("aria-pressed")).toBe("true");

    // 2. 第 3 张 KPI 标题为「个人估算费用（组织模型）」，零值 $0.00 使用中性色（不亮橙）
    const costCard = within(view).getByTestId("my-usage-org-cost-card");
    expect(costCard.textContent).toContain("个人估算费用（组织模型）");
    expect(costCard.textContent).not.toContain("组织支出");
    const zeroVal = within(costCard).getByText("$0.00");
    expect(zeroVal.className).toContain("text-fg");
    expect(zeroVal.className).not.toContain("text-status-accent-fg");

    // 3. 4 张 KPI 卡片全部包含副标题，底部对齐一致
    expect(within(view).getByTestId("my-usage-requests-card").textContent).toContain("当前时段无请求");
    expect(within(view).getByTestId("my-usage-tokens-card").textContent).toContain("输入 0 / 输出 0");
    expect(costCard.textContent).toContain("仅统计组织托管模型");
    expect(within(view).getByTestId("my-usage-models-card").textContent).toContain("当前时段无活跃天数");

    // 4. 零调用空态将配额与按模型统计并排双列，流水空态提供快捷切换近 30 天按钮
    expect(within(view).getByTestId("my-usage-summary-pair-grid").className).toContain("lg:grid-cols-2");
    fireEvent.click(within(view).getByTestId("my-usage-logs-switch-30d-btn"));
    await waitFor(() => {
      expect(getMyUsage).toHaveBeenCalledWith("30d", expect.any(Object));
    });

    cleanup();

    // 5. 非零个人组织模型费用恢复 accent 强调色
    const paidDashboard: UsageDashboardStats = {
      ...emptyDashboard,
      totals: {
        ...emptyDashboard.totals,
        requests: 2,
        totalRequests: 2,
        totalTokens: 2000,
        inputTokens: 1200,
        outputTokens: 800,
        costUsd: 0.45,
        orgTokens: 2000,
        orgCostUsd: 0.45
      }
    };
    render(
      <MyUsageView
        client={makeMockAdminClient({
          getMyUsage: vi.fn(async () => ({ dashboard: paidDashboard, logs: [], logsTotal: 0 })),
          getMyQuotas: vi.fn(async () => [])
        })}
      />
    );
    const paidCard = await screen.findByTestId("my-usage-org-cost-card");
    expect(within(paidCard).getByText("$0.45").className).toContain("text-status-accent-fg");
  });
});

describe("Issue #749: WebToolsView master/child switch consistency across toggle, save, refresh & relogin", () => {
  it("shows neutral disabled child switches and unavailable routing selects when master is off, and restores child preferences after refresh and remount", async () => {
    let persistedConfig: OrgWebToolsSettings = {
      enabled: true,
      searchEnabled: true,
      fetchEnabled: true,
      defaultSearchProviderId: null,
      defaultFetchProviderId: null,
      fallbackSearchProviderIds: [],
      fallbackFetchProviderIds: [],
      defaultSearchCount: 10,
      defaultLocalization: "",
      maxFetchContentChars: 40000,
      timeoutMs: 20000,
      allowDomainPatterns: [],
      denyDomainPatterns: []
    };

    const client = makeMockAdminClient({
      getWebToolsConfig: vi.fn(async () => ({ ...persistedConfig })),
      updateWebToolsConfig: vi.fn(async (patch) => {
        persistedConfig = { ...persistedConfig, ...patch };
        return { ...persistedConfig };
      }),
      getWebToolUsage: vi.fn(async () => ({ stats: emptyWebToolStats, logs: [], total: 0 }))
    });

    const firstRender = render(
      <AdminToastProvider>
        <WebToolsView client={client} canWrite />
      </AdminToastProvider>
    );

    const mainSwitch = (await screen.findByTestId("web-tools-enabled-switch")) as HTMLButtonElement;
    const searchSwitch = screen.getByTestId("web-tools-search-switch") as HTMLButtonElement;
    const fetchSwitch = screen.getByTestId("web-tools-fetch-switch") as HTMLButtonElement;

    // 初始开启态
    expect(mainSwitch.getAttribute("aria-checked")).toBe("true");
    expect(searchSwitch.getAttribute("aria-checked")).toBe("true");
    expect(fetchSwitch.getAttribute("aria-checked")).toBe("true");

    // 关闭总开关：子开关立刻变为中性关闭且禁用，默认供应商选择器同步禁用并显示不可用提示
    fireEvent.click(mainSwitch);
    expect(mainSwitch.getAttribute("aria-checked")).toBe("false");
    expect(searchSwitch.disabled).toBe(true);
    expect(fetchSwitch.disabled).toBe(true);
    expect(searchSwitch.getAttribute("aria-checked")).toBe("false");
    expect(fetchSwitch.getAttribute("aria-checked")).toBe("false");
    expect(searchSwitch.className).toContain("bg-switch-off");
    expect(searchSwitch.className).not.toContain("bg-accent");
    expect(fetchSwitch.className).toContain("bg-switch-off");
    expect(fetchSwitch.className).not.toContain("bg-accent");
    expect((screen.getByLabelText("默认搜索供应商") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("默认抓取供应商") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("web-tools-search-provider-disabled-hint").textContent).toContain("总开关已关闭");
    expect(screen.getByTestId("web-tools-fetch-provider-disabled-hint").textContent).toContain("总开关已关闭");

    // 保存配置并点击刷新
    fireEvent.click(screen.getByTestId("save-web-tools-config-btn"));
    await waitFor(() => {
      expect(persistedConfig.enabled).toBe(false);
      // 底层管理员原有子开关配置完好保留
      expect(persistedConfig.searchEnabled).toBe(true);
      expect(persistedConfig.fetchEnabled).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      expect(screen.getByTestId("web-tools-search-switch").getAttribute("aria-checked")).toBe("false");
    });

    // 模拟重新登录（组件卸载并重新挂载）
    firstRender.unmount();
    render(
      <AdminToastProvider>
        <WebToolsView client={client} canWrite />
      </AdminToastProvider>
    );

    const remountMain = (await screen.findByTestId("web-tools-enabled-switch")) as HTMLButtonElement;
    const remountSearch = screen.getByTestId("web-tools-search-switch") as HTMLButtonElement;
    const remountFetch = screen.getByTestId("web-tools-fetch-switch") as HTMLButtonElement;
    expect(remountMain.getAttribute("aria-checked")).toBe("false");
    expect(remountSearch.disabled).toBe(true);
    expect(remountSearch.getAttribute("aria-checked")).toBe("false");
    expect(remountFetch.disabled).toBe(true);
    expect(remountFetch.getAttribute("aria-checked")).toBe("false");

    // 重新开启总开关后恢复原有子开关配置，不丢失管理员选择
    fireEvent.click(remountMain);
    expect(remountSearch.disabled).toBe(false);
    expect(remountSearch.getAttribute("aria-checked")).toBe("true");
    expect(remountSearch.className).toContain("bg-accent");
    expect(remountFetch.disabled).toBe(false);
    expect(remountFetch.getAttribute("aria-checked")).toBe("true");
    expect((screen.getByLabelText("默认搜索供应商") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText("默认抓取供应商") as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("Issue #750: ProvidersModelsView single CTA button parity, disabled reasoning reason & progressive disclosure", () => {
  it("keeps single CTA with identical Button md sizing, explains disabled reasoning selects at 0 models, and progressively expands after adding first provider/model", async () => {
    const prov: ControlProviderSummary = {
      id: "prov-750",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      name: "OpenAI 主线路",
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKeyMasked: "sk-****7500",
      hasApiKey: true,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    const model: ControlModelSummary = {
      id: "mdl-750",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      providerId: "prov-750",
      providerType: "openai",
      providerName: "OpenAI 主线路",
      modelKey: "gpt-4o",
      label: "GPT-4o",
      enabled: true,
      supportsVision: true,
      supportsReasoning: false,
      supportedReasoningEfforts: [],
      reasoningEffort: "off",
      contextWindowTokens: 128000,
      maxOutputTokens: 16384,
      temperature: 0.2,
      fallbackModelIds: [],
      inputPricePerMtok: 2.5,
      outputPricePerMtok: 10,
      currency: "USD",
      visibility: "org_all",
      grantedUserIds: [],
      createdAt: now,
      updatedAt: now
    };

    let currentProviders: ControlProviderSummary[] = [];
    let currentModels: ControlModelSummary[] = [];

    const client = makeMockAdminClient({
      listProviders: vi.fn(async () => [...currentProviders]),
      listModels: vi.fn(async () => [...currentModels]),
      createProvider: vi.fn(async () => {
        currentProviders = [prov];
        currentModels = [model];
        return prov;
      })
    });

    render(
      <AdminToastProvider>
        <ProvidersModelsView client={client} canWrite />
      </AdminToastProvider>
    );

    // 1. 0 供应商空态仅保留空态卡片内唯一主按钮，且复用标准 Button size="md" 尺寸规范（px-3.5 py-2）
    const emptyAddBtn = await screen.findByTestId("admin-providers-empty-add-btn");
    expect(screen.queryByTestId("admin-providers-add-btn")).toBeNull();
    expect(emptyAddBtn.className).toContain("px-3.5");
    expect(emptyAddBtn.className).toContain("py-2");
    expect(emptyAddBtn.className).not.toContain("px-4");

    // 2. 0 可用模型时 Bot 运行模型与会话媒体默认模型默认折叠，手动展开时推理强度显示明确禁用原因「请先添加并启用组织模型」
    const botToggle = screen.getByTestId("admin-bot-model-header-toggle");
    expect(botToggle.getAttribute("aria-expanded")).toBe("false");
    expect(botToggle.textContent).toContain("添加供应商并启用模型后可配置");

    fireEvent.click(botToggle);
    const execModelSelect = screen.getByTestId("admin-bot-model-select") as HTMLButtonElement;
    const execReasoningSelect = screen.getByTestId("admin-bot-reasoning-effort-select") as HTMLButtonElement;
    expect(execModelSelect.disabled).toBe(true);
    expect(execReasoningSelect.disabled).toBe(true);
    expect(execReasoningSelect.textContent).toContain("请先添加并启用组织模型");

    // 再次折叠，随后通过空态主按钮添加首个供应商
    fireEvent.click(botToggle);
    expect(botToggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(emptyAddBtn);
    const modal = await screen.findByTestId("admin-create-provider-modal");
    fireEvent.change(within(modal).getByLabelText("组织供应商名称"), {
      target: { value: "OpenAI 主线路" }
    });
    fireEvent.click(within(modal).getByRole("button", { name: "保存供应商" }));

    // 3. 添加首个供应商并加载可用模型后：页头出现主按钮（与空态同 Button size="md" 规范），模型策略自动渐进展开
    const headerAddBtn = await screen.findByTestId("admin-providers-add-btn");
    expect(headerAddBtn.className).toContain("px-3.5");
    expect(headerAddBtn.className).toContain("py-2");
    expect(headerAddBtn.className).not.toContain("py-1.5");

    await waitFor(() => {
      expect(screen.getByTestId("admin-bot-model-header-toggle").getAttribute("aria-expanded")).toBe("true");
    });
    // 非推理模型加载后，推理强度明确提示「当前模型不支持深度推理」
    const postReasoningSelect = screen.getByTestId("admin-bot-reasoning-effort-select") as HTMLButtonElement;
    expect(postReasoningSelect.disabled).toBe(true);
    expect(postReasoningSelect.textContent).toContain("当前模型不支持深度推理");
  });
});
