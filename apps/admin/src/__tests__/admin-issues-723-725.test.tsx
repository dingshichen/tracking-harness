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
  BrowserPoolStatusSummary,
  CloudSessionSpaceSummary,
  ControlModelSummary,
  ControlProviderSummary,
  SandboxRolloutSummary,
  WebToolUsageStats
} from "@tracking-harness/protocol";
import { AdminToastProvider } from "../components/AdminToast.js";
import { ProvidersModelsView } from "../components/ProvidersModelsView.js";
import { WebToolsView } from "../components/WebToolsView.js";
import { WorkspacesView } from "../components/WorkspacesView.js";
import { makeMockAdminClient, now, registerAdminCleanup } from "./helpers/admin-test-helpers.js";

/**
 * Issues #723-#725 中控台专项回归测试：
 * - #723: 会话空间页未启用/无异常浏览器池「清理过期租约」禁用与降级、标题下方静音短 ID 紧邻 >=24px 复制按钮、镜像筛选芯片带交互图标与边框
 * - #724: 供应商空态唯一 <Button variant="primary"> 主按钮、0 可用模型时 Bot 运行模型后置并默认折叠且标签等高、标准目录同步按钮收纳至 Tab 内消除 1024px 页头折行
 * - #725: 联网工具总开关关闭时子开关以中性灰关闭态呈现并联动降级默认路由区、去除 4 枚内嵌带框子卡、整秒超时显示「20 秒」、零值费用 `$0.00` 中性色
 * @author ding.shichen
 */

registerAdminCleanup();

describe("Issue #723: WorkspacesView browser pool reap button, muted session ID copy & interactive rollout filter chips", () => {
  it("disables/downgrades reap button when disabled or healthy, shows muted short sessionId with >=24px copy hit target, and styles rollout filter chips interactively", async () => {
    const spaces: CloudSessionSpaceSummary[] = [
      {
        sessionId: "sess_20261221_abcdefgh123456",
        orgId: "org-1",
        ownerUserId: "u-1",
        ownerDisplayName: "Alice Admin",
        ownerEmail: "alice@acme.dev",
        title: "默认工作区会话",
        sessionStatus: "idle",
        spaceId: "csp_1",
        spaceStatus: "running",
        sandboxImage: "tracking-harness/sandbox:latest",
        sandboxImageId: "sha256:newversion1234",
        targetSandboxImageId: "sha256:newversion1234",
        upgradeState: "current",
        activeWorkCount: 0,
        busyReasons: [],
        lastActiveAt: now,
        createdAt: now,
        updatedAt: now
      }
    ];
    const rollout: SandboxRolloutSummary = {
      targetImage: "tracking-harness/sandbox:latest",
      targetImageId: "sha256:newversion1234",
      totalSpaces: 1,
      currentCount: 1,
      upgradedCount: 0,
      pendingBusyCount: 0,
      upgradingCount: 0,
      stoppedOutdatedCount: 0,
      failedCount: 0,
      botSpacesOutdatedCount: 0,
      lastScanAt: now
    };
    const disabledPool: BrowserPoolStatusSummary = {
      enabled: false,
      mode: "disabled",
      warmTarget: 0,
      maxSlots: 5,
      orgMaxSlots: 5,
      totalSlots: 0,
      idleSlots: 0,
      leasedSlots: 0,
      takeoverSlots: 0,
      errorSlots: 0,
      slots: []
    };

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true
    });

    const client = makeMockAdminClient({
      listSessionSpacesPage: vi.fn(async () => ({ items: spaces, total: 1 })),
      getSandboxRolloutStatus: vi.fn(async () => ({ rollout, controlPlane: null })),
      getBrowserPoolStatus: vi.fn(async () => disabledPool)
    });

    render(
      <AdminToastProvider>
        <WorkspacesView client={client} canWrite onInspectRuntime={() => {}} />
      </AdminToastProvider>
    );

    // 1. 顶部可点击镜像筛选芯片具备非胶囊圆角、交互边框与 Filter/Check 图标，明显区隔于表格内静态徽章
    const filterChip = await screen.findByTestId("rollout-filter-current");
    expect(filterChip.className).toContain("rounded-lg");
    expect(filterChip.className).not.toContain("rounded-full");
    expect(filterChip.className).toContain("border-strong/60");
    expect(filterChip.querySelector("svg")).toBeTruthy();

    // 点击激活筛选后切换为激活高亮态
    fireEvent.click(filterChip);
    expect(filterChip.getAttribute("aria-pressed")).toBe("true");
    expect(filterChip.className).toContain("border-accent");
    expect(filterChip.className).toContain("bg-accent-soft");

    // 2. 会话标题下方展示静音短 ID，且复制按钮紧邻 ID、热区 >= 24px (h-6 w-6)
    const row = screen.getByTestId("admin-workspace-row-sess_20261221_abcdefgh123456");
    const shortIdEl = within(row).getByTestId("admin-workspace-id-sess_20261221_abcdefgh123456");
    expect(shortIdEl.textContent).toBe("sess_2026122…");
    expect(shortIdEl.getAttribute("title")).toBe("sess_20261221_abcdefgh123456");
    const copyBtn = within(row).getByTestId("admin-workspace-copy-id-sess_20261221_abcdefgh123456");
    expect(copyBtn.className).toContain("h-6");
    expect(copyBtn.className).toContain("w-6");
    expect(shortIdEl.parentElement).toBe(copyBtn.parentElement);

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("sess_20261221_abcdefgh123456");
    });

    // 3. 弹性浏览器池未启用时「清理过期租约」禁用且为中性 secondary 风格（非红色 danger）
    const disabledReapBtn = screen.getByTestId("browser-pool-reap-btn") as HTMLButtonElement;
    expect(disabledReapBtn.disabled).toBe(true);
    expect(disabledReapBtn.className).not.toContain("text-danger");
    expect(disabledReapBtn.className).toContain("bg-elevated");

    cleanup();

    // 4. 启用且无异常实例时仍保持 secondary 按钮；存在异常实例时升级为 danger
    const healthyPool: BrowserPoolStatusSummary = {
      ...disabledPool,
      enabled: true,
      mode: "docker",
      totalSlots: 1,
      leasedSlots: 1,
      slots: [
        {
          slotId: "br-1",
          status: "leased",
          takeoverActive: false,
          scopeKind: "session_space",
          scopeId: "sess_1",
          sessionsServed: 1,
          createdAt: now,
          expiresAt: now
        }
      ]
    };
    const healthyClient = makeMockAdminClient({
      listSessionSpacesPage: vi.fn(async () => ({ items: spaces, total: 1 })),
      getBrowserPoolStatus: vi.fn(async () => healthyPool)
    });
    render(
      <AdminToastProvider>
        <WorkspacesView client={healthyClient} canWrite onInspectRuntime={() => {}} />
      </AdminToastProvider>
    );
    const healthyReapBtn = (await screen.findByTestId("browser-pool-reap-btn")) as HTMLButtonElement;
    expect(healthyReapBtn.disabled).toBe(false);
    expect(healthyReapBtn.className).not.toContain("text-danger");

    cleanup();

    const errorPool: BrowserPoolStatusSummary = {
      ...healthyPool,
      errorSlots: 1
    };
    const errorClient = makeMockAdminClient({
      listSessionSpacesPage: vi.fn(async () => ({ items: spaces, total: 1 })),
      getBrowserPoolStatus: vi.fn(async () => errorPool)
    });
    render(
      <AdminToastProvider>
        <WorkspacesView client={errorClient} canWrite onInspectRuntime={() => {}} />
      </AdminToastProvider>
    );
    const errorReapBtn = (await screen.findByTestId("browser-pool-reap-btn")) as HTMLButtonElement;
    expect(errorReapBtn.disabled).toBe(false);
    expect(errorReapBtn.className).toContain("text-danger");
  });
});

describe("Issue #724: ProvidersModelsView single empty CTA, folded/reordered Bot card at 0 models & compact 1024px header", () => {
  it("renders single primary CTA on empty state, reorders and folds Bot model card at 0 enabled models, aligns label heights, and moves catalog sync inside catalog tab", async () => {
    const emptyClient = makeMockAdminClient({
      listProviders: vi.fn(async () => []),
      listModels: vi.fn(async () => [])
    });

    render(
      <AdminToastProvider>
        <ProvidersModelsView client={emptyClient} canWrite />
      </AdminToastProvider>
    );

    const emptyCard = await screen.findByTestId("admin-providers-empty");
    const botCard = screen.getByTestId("admin-bot-model-card");

    // 1. 0 供应商空态不重复渲染页头主按钮，仅保留空态卡片内统一 Button 原语主按钮
    expect(screen.queryByTestId("admin-providers-add-btn")).toBeNull();
    const emptyAddBtn = within(emptyCard).getByTestId("admin-providers-empty-add-btn");
    expect(emptyAddBtn.className).toContain("bg-accent");
    expect(emptyAddBtn.className).toContain("focus-visible:ring-2");

    // 2. 0 可用模型时供应商空态位于 Bot 运行模型卡片之前，且 Bot 运行模型卡片默认折叠
    const pos = emptyCard.compareDocumentPosition(botCard);
    expect(Boolean(pos & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    const botToggle = within(botCard).getByTestId("admin-bot-model-header-toggle");
    expect(botToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(botCard).queryByTestId("admin-bot-model-select")).toBeNull();

    // 点击整行头部可手动展开，且左右 4 个字段标签使用统一 h-4 行高对齐基线
    fireEvent.click(botToggle);
    expect(botToggle.getAttribute("aria-expanded")).toBe("true");
    const labels = Array.from(botCard.querySelectorAll("label"));
    expect(labels.length).toBeGreaterThanOrEqual(4);
    for (const label of labels) {
      expect(label.className).toContain("h-4");
      expect(label.className).toContain("leading-4");
    }

    // 3. 页头具备 lg:flex-nowrap 防 1024px 折行，且标准目录同步按钮收纳在「标准模型目录」Tab 内部
    const header = screen.getByTestId("admin-providers-header");
    expect(header.className).toContain("lg:flex-nowrap");
    fireEvent.click(screen.getByTestId("admin-models-tab-catalog"));
    const catalogBrowser = await screen.findByTestId("admin-model-catalog-browser");
    expect(within(catalogBrowser).getByTestId("admin-catalog-sync-btn")).toBeTruthy();
    expect(within(header).queryByTestId("admin-catalog-sync-btn")).toBeNull();

    cleanup();

    // 4. 存在已启用模型时，页头恢复新增按钮且 Bot 运行模型卡片默认展开
    const prov: ControlProviderSummary = {
      id: "prov-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      name: "Enterprise OpenAI",
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKeyMasked: "sk-****1111",
      hasApiKey: true,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    const model: ControlModelSummary = {
      id: "mdl-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      providerId: "prov-1",
      providerType: "openai",
      providerName: "Enterprise OpenAI",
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
    const populatedClient = makeMockAdminClient({
      listProviders: vi.fn(async () => [prov]),
      listModels: vi.fn(async () => [model])
    });
    render(
      <AdminToastProvider>
        <ProvidersModelsView client={populatedClient} canWrite />
      </AdminToastProvider>
    );
    expect(await screen.findByTestId("admin-providers-add-btn")).toBeTruthy();
    const expandedBotToggle = screen.getByTestId("admin-bot-model-header-toggle");
    expect(expandedBotToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("admin-bot-model-select")).toBeTruthy();
  });
});

describe("Issue #725: WebToolsView disabled sub-switch neutral state, borderless sections, formatted timeout & neutral zero cost", () => {
  it("renders disabled sub-switches in neutral off state, disables routing selects when master switch is off, removes nested borders, formats timeout seconds and uses neutral zero cost", async () => {
    const zeroStats: WebToolUsageStats = {
      range: "7d",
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

    const client = makeMockAdminClient({
      getWebToolsConfig: vi.fn(async () => ({
        enabled: false,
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
      })),
      getWebToolUsage: vi.fn(async () => ({ stats: zeroStats, logs: [], total: 0 }))
    });

    render(
      <AdminToastProvider>
        <WebToolsView client={client} canWrite />
      </AdminToastProvider>
    );

    const view = await screen.findByTestId("web-tools-view");

    // 1. 总开关关闭时：两个子开关虽底层偏好为 true，但视觉/状态以中性灰关闭态呈现（不亮橙）
    const mainSwitch = within(view).getByTestId("web-tools-enabled-switch") as HTMLButtonElement;
    const searchSwitch = within(view).getByTestId("web-tools-search-switch") as HTMLButtonElement;
    const fetchSwitch = within(view).getByTestId("web-tools-fetch-switch") as HTMLButtonElement;
    expect(mainSwitch.getAttribute("aria-checked")).toBe("false");
    expect(searchSwitch.disabled).toBe(true);
    expect(fetchSwitch.disabled).toBe(true);
    expect(searchSwitch.getAttribute("aria-checked")).toBe("false");
    expect(fetchSwitch.getAttribute("aria-checked")).toBe("false");
    expect(searchSwitch.className).toContain("bg-switch-off");
    expect(searchSwitch.className).not.toContain("bg-accent");
    expect(fetchSwitch.className).toContain("bg-switch-off");
    expect(fetchSwitch.className).not.toContain("bg-accent");

    // 2. 默认路由区联动降级禁用
    const routingSection = within(view).getByTestId("web-tools-routing-section");
    expect(routingSection.className).toContain("opacity-55");
    expect((within(view).getByLabelText("默认搜索供应商") as HTMLButtonElement).disabled).toBe(true);
    expect((within(view).getByLabelText("默认抓取供应商") as HTMLButtonElement).disabled).toBe(true);

    // 打开总开关后：子开关恢复开启态且路由下拉框恢复可编辑
    fireEvent.click(mainSwitch);
    expect(searchSwitch.disabled).toBe(false);
    expect(searchSwitch.getAttribute("aria-checked")).toBe("true");
    expect(searchSwitch.className).toContain("bg-accent");
    expect(routingSection.className).not.toContain("opacity-55");
    expect((within(view).getByLabelText("默认搜索供应商") as HTMLButtonElement).disabled).toBe(false);
    expect((within(view).getByLabelText("默认抓取供应商") as HTMLButtonElement).disabled).toBe(false);

    // 3. 去除大白卡内 4 枚带边框子卡，改用无圆角外框的 divide-subtle 分段结构
    const togglesStrip = within(view).getByTestId("web-tools-toggles-strip");
    expect(togglesStrip.className).toContain("divide-subtle");
    expect(within(view).getByTestId("web-tools-enabled-toggle").className).not.toContain("rounded-xl");
    expect(within(view).getByTestId("web-tools-search-toggle").className).not.toContain("rounded-xl");
    expect(within(view).getByTestId("web-tools-fetch-toggle").className).not.toContain("rounded-xl");
    expect(within(view).getByTestId("web-tools-advanced-section").className).not.toContain("rounded-xl");

    // 4. 整秒超时格式化为「20 秒」而非「20000 ms」
    const advSummary = within(view).getByTestId("web-tools-advanced-summary");
    expect(advSummary.textContent).toContain("超时 20 秒");
    expect(advSummary.textContent).not.toContain("20000 ms");

    // 5. 零值估算调用费用 `$0.00` 使用中性色，不亮橙色
    const costEl = within(view).getByTestId("web-tools-estimated-cost");
    expect(costEl.textContent).toBe("$0.00");
    expect(costEl.className).toContain("text-fg-muted");
    expect(costEl.className).not.toContain("text-status-accent-fg");

    cleanup();

    // 6. 非零费用使用强调色
    const paidClient = makeMockAdminClient({
      getWebToolUsage: vi.fn(async () => ({
        stats: {
          ...zeroStats,
          totalRequests: 12,
          searchRequests: 12,
          successCount: 12,
          successRate: 1,
          avgLatencyMs: 240,
          estimatedCostUsd: 0.36
        },
        logs: [],
        total: 0
      }))
    });
    render(
      <AdminToastProvider>
        <WebToolsView client={paidClient} canWrite />
      </AdminToastProvider>
    );
    const paidCostEl = await screen.findByTestId("web-tools-estimated-cost");
    expect(paidCostEl.textContent).toBe("$0.36");
    expect(paidCostEl.className).toContain("text-status-accent-fg");
  });
});
