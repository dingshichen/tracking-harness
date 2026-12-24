// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { type ControlModelSummary, type ControlProviderSummary, type OrganizationSummary } from "@tracking-harness/protocol";
import {
  AdminControlCenterClient,
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "../api/admin-client.js";
import { App } from "../App.js";
import {
  getCustomSelectListbox,
  selectCustomSelectOption,
  readCustomSelectOptions,
  now,
  makeOrg,
  makeTokens,
  makeMockAdminClient,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

describe("apps/admin providers, model catalog & quotas", () => {
  it("syncs model catalog, auto-fills capabilities by linking known model, and allows manual overrides", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-catalog"
    });
    const upsertModelSpy = vi.fn(async (input) => ({
      id: "mdl-new-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org" as const,
      providerType: "openai" as const,
      providerName: "Enterprise OpenAI",
      createdAt: now,
      updatedAt: now,
      ...input,
      reasoningEffort: input.reasoningEffort ?? "high",
      enabled: input.enabled ?? true,
      visibility: input.visibility ?? ("org_all" as const),
      fallbackModelIds: input.fallbackModelIds ?? [],
      inputPricePerMtok: input.inputPricePerMtok ?? 0,
      outputPricePerMtok: input.outputPricePerMtok ?? 0,
      currency: input.currency ?? "USD"
    }));
    const syncSpy = vi.fn(async () => ({
      syncStatus: {
        lastSyncedAt: now,
        status: "ok" as const,
        totalModels: 52,
        sources: []
      },
      total: 52
    }));

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      upsertModel: upsertModelSpy,
      syncModelCatalog: syncSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("供应商与模型"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-providers-view")).toBeTruthy();
    });

    // 1. 切换至「标准模型目录」并触发同步标准目录
    fireEvent.click(screen.getByTestId("admin-models-tab-catalog"));
    fireEvent.click(screen.getByRole("button", { name: "同步标准目录" }));
    await waitFor(() => {
      expect(syncSpy).toHaveBeenCalledTimes(1);
    });
    expect((await screen.findByTestId("admin-toast-viewport")).textContent).toContain("已同步 52 个标准模型元数据");
    fireEvent.click(screen.getByTestId("admin-models-tab-providers"));

    // 2. 展开供应商详情默认不渲染内联空白表单；点击「新增模型」弹出浮动模态框并支持下拉搜索过滤
    expect(screen.queryByTestId("admin-add-model-form-prov-org-1")).toBeNull();
    fireEvent.click(screen.getByTestId("admin-provider-add-model-btn-prov-org-1"));
    const modal = await screen.findByTestId("admin-model-editor-modal");
    expect(modal.getAttribute("role")).toBe("dialog");

    const addForm = within(modal).getByTestId("admin-add-model-form-prov-org-1");
    expect(within(addForm).queryByLabelText("搜索知名模型")).toBeNull();
    expect(within(addForm).queryByLabelText("筛选知名模型厂商")).toBeNull();

    fireEvent.change(within(addForm).getByLabelText("为 prov-org-1 添加模型 ID"), {
      target: { value: "my-proxy/claude-custom" }
    });

    // 通过下拉列表内建本地搜索框过滤并选择关联已知大模型
    const catalogSelect = within(addForm).getByLabelText("选择关联知名模型");
    fireEvent.click(catalogSelect);
    const catalogListbox = getCustomSelectListbox(catalogSelect);
    const searchInput = within(catalogListbox).getByLabelText("过滤关联已知大模型") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "sonnet" } });
    fireEvent.click(
      Array.from(catalogListbox.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
        (el) => el.dataset.value === "anthropic/claude-sonnet-4-5"
      )!
    );

    const visionToggle = within(addForm).getByLabelText("输入模态：图像");
    const ctxInput = within(addForm).getByLabelText("最大上下文长度") as HTMLInputElement;
    expect(visionToggle.getAttribute("aria-pressed")).toBe("true");
    expect(ctxInput.value).toBe("200000");

    // 3. 手动覆写最大上下文长度为 300000 后提交
    fireEvent.change(ctxInput, { target: { value: "300000" } });
    fireEvent.click(within(addForm).getByRole("button", { name: "添加模型" }));

    await waitFor(() => {
      expect(upsertModelSpy).toHaveBeenCalledTimes(1);
    });
    expect(upsertModelSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "prov-org-1",
        modelKey: "my-proxy/claude-custom",
        catalogModelId: "anthropic/claude-sonnet-4-5",
        supportsVision: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
        contextWindowTokens: 300_000
      })
    );
    await waitFor(() => {
      expect(screen.queryByTestId("admin-model-editor-modal")).toBeNull();
    });
  });

  it("persists dark theme preference, expands audit detail JSON, and renders quota labels with USD unit and target selectors (#92)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-92"
    });
    const upsertQuotaSpy = vi.fn(async (input) => ({
      id: "q-new-92",
      orgId: "org-1",
      targetType: input.targetType,
      targetId: input.targetId,
      period: input.period,
      maxCostUsd: input.maxCostUsd ?? null,
      maxTotalTokens: input.maxTotalTokens ?? null,
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now
    }));
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      upsertQuota: upsertQuotaSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    // 1) 左下账户入口展示首字母头像与中文角色名 (#345/#719)，审计页状态徽章使用语义类而非内联样式
    expect(screen.queryByTestId("sidebar-user-card")).toBeNull();
    expect(screen.getByTestId("sidebar-account-role").textContent).toBe("组织管理员");
    const overviewBtn = within(screen.getByLabelText("中控台导航")).getByText("配额与用量");
    fireEvent.click(overviewBtn);
    await waitFor(() => {
      expect(screen.getByTestId("admin-quotas-usage-view")).toBeTruthy();
    });
    const statusBadge = document.querySelector("[data-status-tone]") as HTMLElement | null;
    if (statusBadge) {
      expect(statusBadge.style.backgroundColor).toBe("");
    }

    // 2) 切换深色主题并刷新（重挂载）校验持久化（#345 位于左下账户菜单内）
    fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
    fireEvent.click(screen.getByRole("button", { name: "深色" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(window.localStorage.getItem("tracking-harness:admin-theme")).toBe("dark");

    cleanup();
    render(<App initialClient={mockClient} />);
    // #589: 刷新（重挂载）后保持停留在刷新前的菜单（配额与用量），地址同步保留 ?tab=quotas
    await waitFor(() => {
      expect(screen.getByTestId("admin-quotas-usage-view")).toBeTruthy();
    });
    expect(window.location.search).toBe("?tab=quotas");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
    expect(screen.getByRole("button", { name: "浅色" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("sidebar-account-trigger"));

    // 3) 配额与用量：有规则时表单默认收起，点开「新增配额」后验证全部字段可见 label、USD 单位与目标对象选择器
    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("配额与用量"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-quotas-usage-view")).toBeTruthy();
    });
    const addQuotaBtn = screen.getByTestId("admin-quotas-add-btn");
    expect(addQuotaBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("quota-create-form")).toBeNull();
    fireEvent.click(addQuotaBtn);
    expect(addQuotaBtn.getAttribute("aria-expanded")).toBe("true");

    const quotaForm = screen.getByTestId("quota-create-form");
    const targetTypeSelect = within(quotaForm).getByLabelText("目标维度") as HTMLButtonElement;
    const targetIdSelect = within(quotaForm).getByLabelText("目标对象") as HTMLButtonElement;
    expect(within(quotaForm).getByLabelText("周期")).toBeTruthy();
    expect(within(quotaForm).getByLabelText("费用上限 (USD)")).toBeTruthy();
    expect(within(quotaForm).getByLabelText("Token 上限")).toBeTruthy();
    expect(within(quotaForm).getByText("USD")).toBeTruthy();
    expect(readCustomSelectOptions(targetIdSelect)[0]?.text).toBe("Acme Corp");
    expect(readCustomSelectOptions(targetIdSelect)[0]?.text).not.toContain("org-1");

    // 切换为 user 与 model 维度时自动提供可读下拉选项并提交正确 ID
    selectCustomSelectOption(targetTypeSelect, "user");
    const userTargetSelect = within(quotaForm).getByLabelText("目标对象") as HTMLButtonElement;
    expect(readCustomSelectOptions(userTargetSelect).some((o) => o.text.includes("Alice Admin"))).toBe(true);

    selectCustomSelectOption(targetTypeSelect, "model");
    const modelTargetSelect = within(quotaForm).getByLabelText("目标对象") as HTMLButtonElement;
    expect(readCustomSelectOptions(modelTargetSelect).some((o) => o.text.includes("GPT-4o Enterprise"))).toBe(true);
    selectCustomSelectOption(modelTargetSelect, "m-1");
    fireEvent.click(within(quotaForm).getByRole("button", { name: "确认新增" }));

    await waitFor(() => {
      expect(upsertQuotaSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          targetType: "model",
          targetId: "m-1",
          period: "monthly",
          maxCostUsd: 100
        })
      );
    });

    // 4) 审计日志：使用 .slim-scroll 容器、简洁按钮摘要、展开结构化键值与可折叠原始 JSON (#568)
    fireEvent.click(within(nav).getByText("审计日志"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-audit-logs-view")).toBeTruthy();
    });

    const tableContainer = await screen.findByTestId("audit-logs-table-container");
    expect(tableContainer.classList.contains("slim-scroll")).toBe(true);

    const detailToggle = screen.getByTestId("audit-detail-toggle-aud-1");
    expect(detailToggle.textContent).not.toContain('{"scope":"org"}');
    expect(detailToggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(detailToggle);
    expect(detailToggle.getAttribute("aria-expanded")).toBe("true");
    const expandedRow = screen.getByTestId("audit-detail-row-aud-1");
    expect(within(expandedRow).getByTestId("audit-detail-kv-aud-1").textContent).toContain("组织");
    fireEvent.click(within(expandedRow).getByTestId("audit-detail-raw-toggle-aud-1"));
    expect(expandedRow.textContent).toContain('"scope": "org"');
    const pre = expandedRow.querySelector("pre");
    expect(pre?.classList.contains("slim-scroll")).toBe(true);

    fireEvent.click(detailToggle);
    expect(screen.queryByTestId("audit-detail-row-aud-1")).toBeNull();
  });

  it("renders ProvidersModelsView loading/empty guide cards, supports Escape close with aria-expanded and success notice, enforces auditor isolation, and keeps sidebar brand readable (#146)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-146-providers"
    });

    const providerList: ControlProviderSummary[] = [];
    const createProviderSpy = vi.fn(async (input) => {
      const created: ControlProviderSummary = {
        id: "prov-new-146",
        orgId: "org-1",
        ownerUserId: null,
        scope: "org",
        name: input.name,
        type: input.type,
        baseUrl: input.baseUrl ?? null,
        apiKeyMasked: "sk-****1460",
        hasApiKey: true,
        enabled: true,
        createdAt: now,
        updatedAt: now
      };
      providerList.push(created);
      return created;
    });

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listProviders: vi.fn(async () => [...providerList]),
      listModels: vi.fn(async () => []),
      createProvider: createProviderSpy
    });

    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const brand = screen.getByTestId("admin-sidebar-brand");
    expect(brand.getAttribute("title")).toBe("Acme Corp");
    expect(within(brand).getByText("Acme Corp")).toBeTruthy();
    expect(within(brand).queryByText("Tracking Harness")).toBeNull();
    expect(within(brand).queryByText("中控中心")).toBeNull();

    // 切换到「供应商与模型」验证空态引导卡片：仅展示唯一主按钮，页头不重复双橙色 CTA (#146 #724)
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    const emptyCard = await screen.findByTestId("admin-providers-empty");
    expect(within(emptyCard).getByText("尚未配置任何组织供应商")).toBeTruthy();
    expect(screen.queryByTestId("admin-providers-add-btn")).toBeNull();

    const emptyAddBtn = within(emptyCard).getByTestId("admin-providers-empty-add-btn");
    expect(emptyAddBtn.getAttribute("aria-expanded")).toBe("false");

    // 点击空态按钮打开新增供应商居中弹窗，再按 Escape 关闭
    fireEvent.click(emptyAddBtn);
    expect(emptyAddBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("admin-create-provider-modal")).toBeTruthy();
    expect(screen.getByText("添加组织级模型供应商")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByText("添加组织级模型供应商")).toBeNull();
      expect(emptyAddBtn.getAttribute("aria-expanded")).toBe("false");
    });

    // 再次展开表单并创建供应商，验证成功提示条及页头新增按钮出现
    fireEvent.click(emptyAddBtn);
    fireEvent.change(screen.getByLabelText("组织供应商名称"), {
      target: { value: "企业 OpenAI 主线路" }
    });
    fireEvent.click(screen.getByRole("button", { name: "保存供应商" }));

    await waitFor(() => {
      expect(createProviderSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
        "已添加组织供应商「企业 OpenAI 主线路」"
      );
      expect(screen.getByTestId("admin-provider-card-prov-new-146")).toBeTruthy();
    });

    // 验证只读审计员在空态下仅见只读提示且不渲染任何写操作按钮
    cleanup();
    window.history.replaceState({}, "", "/");
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-146-providers"
    });
    const auditorClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      listProviders: vi.fn(async () => []),
      listModels: vi.fn(async () => [])
    });
    render(<App initialClient={auditorClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    const auditorEmpty = await screen.findByTestId("admin-providers-empty");
    expect(auditorEmpty.textContent).not.toMatch(/请联系组织管理员|可用模型/);
    expect(screen.queryByTestId("admin-providers-add-btn")).toBeNull();
    expect(screen.queryByTestId("admin-providers-empty-add-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: /新增组织供应商/ })).toBeNull();
  });

  it("supports multi-select granted users via DropdownButton without closing on pick", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-dropdown"
    });
    let currentModels: ControlModelSummary[] = [
      {
        id: "m-1",
        providerId: "prov-org-1",
        orgId: "org-1",
        ownerUserId: null,
        scope: "org",
        providerType: "openai",
        providerName: "Enterprise OpenAI",
        modelKey: "gpt-4o",
        label: "GPT-4o Enterprise",
        enabled: true,
        reasoningEffort: "high",
        contextWindowTokens: 128000,
        maxOutputTokens: 16384,
        temperature: 0.2,
        fallbackModelIds: [],
        inputPricePerMtok: 2.5,
        outputPricePerMtok: 10,
        currency: "USD",
        visibility: "org_all",
        grantedUserIds: [],
        createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-01T00:00:00.000Z"
      }
    ];
    const upsertModelSpy = vi.fn(async (input: { visibility?: "org_all" | "selected_users"; grantedUserIds?: string[] }) => {
      currentModels = [
        {
          ...currentModels[0]!,
          visibility: input.visibility ?? currentModels[0]!.visibility,
          grantedUserIds: input.grantedUserIds ?? currentModels[0]!.grantedUserIds ?? []
        }
      ];
      return currentModels[0]!;
    });

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listModels: vi.fn(async () => currentModels),
      upsertModel: upsertModelSpy as AdminControlCenterClient["upsertModel"]
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("供应商与模型"));
    const providersView = await screen.findByTestId("admin-providers-view");

    const visibilitySelect = within(providersView).getByLabelText("gpt-4o 可见范围");
    selectCustomSelectOption(visibilitySelect, "selected_users");

    await waitFor(() => {
      expect(upsertModelSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          visibility: "selected_users"
        })
      );
    });

    const modelRow = await within(providersView).findByTestId("admin-model-row-m-1");
    expect(modelRow.textContent).toContain("已授权 0 人");

    fireEvent.click(within(modelRow).getByTestId("admin-model-more-m-1"));
    fireEvent.click(screen.getByTestId("admin-model-members-btn-m-1"));

    const membersModal = await screen.findByTestId("admin-model-members-modal");
    fireEvent.click(within(membersModal).getByRole("switch", { name: "授权成员 org_admin@acme.dev" }));
    fireEvent.click(within(membersModal).getByRole("switch", { name: "授权成员 member@acme.dev" }));
    fireEvent.click(within(membersModal).getByRole("button", { name: "保存授权" }));

    await waitFor(() => {
      expect(upsertModelSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          visibility: "selected_users",
          grantedUserIds: ["u-org_admin", "u-member"]
        })
      );
      expect(modelRow.textContent).toContain("已授权 2 人");
    });
  });

  it("configures organization-wide Bot running model in ProvidersModelsView and enforces auditor read-only isolation", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-bot-model"
    });

    const prov: ControlProviderSummary = {
      id: "prov-bot-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      name: "OpenAI 主线路",
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKeyMasked: "sk-****8888",
      hasApiKey: true,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    const modelA: ControlModelSummary = {
      id: "mod-bot-a",
      providerId: prov.id,
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      providerType: "openai",
      providerName: prov.name,
      modelKey: "gpt-5.2",
      label: "GPT-5.2",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      reasoningEffort: "high",
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModelIds: [],
      inputPricePerMtok: 0,
      outputPricePerMtok: 0,
      currency: "USD",
      visibility: "org_all",
      createdAt: now,
      updatedAt: now
    };
    let currentOrg = makeOrg();
    const updateOrgSpy = vi.fn(
      async (patch: {
        botModelId?: string | null;
        botReasoningEffort?: string | null;
        botRouterModelId?: string | null;
        botRouterReasoningEffort?: string | null;
        botMaxWorkers?: number;
      }) => {
        currentOrg = {
          ...currentOrg,
          botModelId: patch.botModelId ?? null,
          botReasoningEffort: (patch.botReasoningEffort ?? null) as OrganizationSummary["botReasoningEffort"],
          botRouterModelId: patch.botRouterModelId ?? null,
          botRouterReasoningEffort: (patch.botRouterReasoningEffort ??
            null) as OrganizationSummary["botRouterReasoningEffort"],
          botMaxWorkers: patch.botMaxWorkers ?? currentOrg.botMaxWorkers ?? 3
        };
        return currentOrg;
      }
    );

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listProviders: vi.fn(async () => [prov]),
      listModels: vi.fn(async () => [modelA]),
      getOrganization: vi.fn(async () => currentOrg),
      updateOrganization: updateOrgSpy as AdminControlCenterClient["updateOrganization"]
    });

    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    const botModelCard = await screen.findByTestId("admin-bot-model-card");
    const selectTrigger = within(botModelCard).getByTestId("admin-bot-model-select");
    const opts = readCustomSelectOptions(selectTrigger);
    expect(opts.some((o) => o.value === "mod-bot-a" && o.text.includes("GPT-5.2"))).toBe(true);

    // 选择执行模型、推理强度（「最高」）、调度模型与并行上限并保存
    fireEvent.click(selectTrigger);
    const listbox = getCustomSelectListbox(selectTrigger);
    const targetOpt = Array.from(listbox.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (el) => el.dataset.value === "mod-bot-a"
    )!;
    fireEvent.click(targetOpt);

    const botEffortSelect = within(botModelCard).getByTestId("admin-bot-reasoning-effort-select");
    expect(readCustomSelectOptions(botEffortSelect).some((o) => o.value === "max" && o.text === "最高")).toBe(true);
    selectCustomSelectOption(botEffortSelect, "max");

    const routerSelect = within(botModelCard).getByTestId("admin-bot-router-model-select");
    selectCustomSelectOption(routerSelect, "mod-bot-a");
    const routerEffortSelect = within(botModelCard).getByTestId("admin-bot-router-reasoning-effort-select");
    selectCustomSelectOption(routerEffortSelect, "low");

    const maxWorkersInput = within(botModelCard).getByTestId("admin-bot-max-workers-input") as HTMLInputElement;
    fireEvent.change(maxWorkersInput, { target: { value: "6" } });

    fireEvent.click(within(botModelCard).getByTestId("admin-bot-model-save-btn"));

    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith({
        botModelId: "mod-bot-a",
        botReasoningEffort: "max",
        botRouterModelId: "mod-bot-a",
        botRouterReasoningEffort: "low",
        botMaxWorkers: 6
      });
      expect(within(screen.getByTestId("admin-model-row-mod-bot-a")).getByText("Bot 执行")).toBeTruthy();
      expect(within(screen.getByTestId("admin-model-row-mod-bot-a")).getByText("Bot 调度")).toBeTruthy();
      // Bot 运行模型卡片头部不再渲染重复配置值胶囊 (#560)
      expect(within(botModelCard).queryByText("推理：最高")).toBeNull();
      expect(within(botModelCard).queryByText("并发上限：6")).toBeNull();
    });

    // 审计员仅只读查看，不可保存
    cleanup();
    window.history.replaceState({}, "", "/");
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-bot-model"
    });
    const auditorClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      listProviders: vi.fn(async () => [prov]),
      listModels: vi.fn(async () => [modelA]),
      getOrganization: vi.fn(async () => currentOrg)
    });
    render(<App initialClient={auditorClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    const auditorCard = await screen.findByTestId("admin-bot-model-card");
    expect((within(auditorCard).getByTestId("admin-bot-model-select") as HTMLButtonElement).disabled).toBe(true);
    expect((within(auditorCard).getByTestId("admin-bot-reasoning-effort-select") as HTMLButtonElement).disabled).toBe(true);
    expect((within(auditorCard).getByTestId("admin-bot-router-model-select") as HTMLButtonElement).disabled).toBe(true);
    expect((within(auditorCard).getByTestId("admin-bot-max-workers-input") as HTMLInputElement).disabled).toBe(true);
    expect(within(auditorCard).queryByTestId("admin-bot-model-save-btn")).toBeNull();
  });

  it("supports editing org providers, switching credential source direct<->env, and toggling enabled state with auditor isolation", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-provider-edit"
    });

    let currentProvider: ControlProviderSummary = {
      id: "prov-org-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      name: "Enterprise OpenAI",
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKeyMasked: "sk-****org1",
      apiKeyEnv: null,
      hasApiKey: true,
      enabled: true,
      remark: "默认主线路",
      createdAt: now,
      updatedAt: now
    };

    const updateProviderSpy = vi.fn(async (providerId: string, patch: Partial<{
      name: string;
      type: "openai" | "anthropic" | "google-genai" | "deepseek" | "mock";
      baseUrl: string;
      apiKey: string;
      apiKeyEnv: string;
      enabled: boolean;
      remark: string;
    }>) => {
      expect(providerId).toBe("prov-org-1");
      const nextApiKeyEnv =
        patch.apiKeyEnv !== undefined ? patch.apiKeyEnv || null : currentProvider.apiKeyEnv;
      let nextMasked = currentProvider.apiKeyMasked;
      if (patch.apiKey !== undefined) {
        nextMasked = patch.apiKey ? "sk-****new9" : null;
      }
      currentProvider = {
        ...currentProvider,
        name: patch.name ?? currentProvider.name,
        type: patch.type ?? currentProvider.type,
        baseUrl: patch.baseUrl !== undefined ? patch.baseUrl || null : currentProvider.baseUrl,
        apiKeyMasked: nextMasked,
        apiKeyEnv: nextApiKeyEnv,
        hasApiKey: Boolean(nextMasked || nextApiKeyEnv),
        enabled: patch.enabled !== undefined ? patch.enabled : currentProvider.enabled,
        remark: patch.remark !== undefined ? patch.remark || null : currentProvider.remark
      };
      return currentProvider;
    });

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listProviders: vi.fn(async () => [currentProvider]),
      listModels: vi.fn(async () => []),
      updateProvider: updateProviderSpy as AdminControlCenterClient["updateProvider"]
    });

    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    const card = await screen.findByTestId("admin-provider-card-prov-org-1");

    // 1. 打开编辑弹窗修改名称、协议、Base URL、备注并保留原有密钥（未填 apiKey 时不覆盖）
    fireEvent.click(within(card).getByTestId("admin-provider-more-prov-org-1"));
    fireEvent.click(screen.getByTestId("admin-provider-edit-btn-prov-org-1"));
    const modal = await screen.findByTestId("admin-provider-editor-modal");
    selectCustomSelectOption(within(modal).getByLabelText("编辑组织供应商协议类型"), "deepseek");
    fireEvent.change(within(modal).getByLabelText("编辑组织供应商名称"), {
      target: { value: "企业 DeepSeek 专线" }
    });
    fireEvent.change(within(modal).getByLabelText("编辑组织供应商 Base URL"), {
      target: { value: "https://relay.acme.dev/v1" }
    });
    fireEvent.change(within(modal).getByLabelText("编辑组织供应商备注"), {
      target: { value: "北京机房备用" }
    });
    fireEvent.click(within(modal).getByRole("button", { name: "保存修改" }));

    await waitFor(() => {
      expect(updateProviderSpy).toHaveBeenCalledWith("prov-org-1", {
        name: "企业 DeepSeek 专线",
        type: "deepseek",
        baseUrl: "https://relay.acme.dev/v1",
        apiKeyEnv: "",
        enabled: true,
        remark: "北京机房备用"
      });
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
        "已更新组织供应商「企业 DeepSeek 专线」"
      );
      expect(screen.queryByTestId("admin-provider-editor-modal")).toBeNull();
    });

    // 2. 再次编辑并切换至环境变量模式，先校验非法变量名拦截再提交合法变量名
    fireEvent.click(
      within(screen.getByTestId("admin-provider-card-prov-org-1")).getByTestId(
        "admin-provider-more-prov-org-1"
      )
    );
    fireEvent.click(screen.getByTestId("admin-provider-edit-btn-prov-org-1"));
    const envModal = await screen.findByTestId("admin-provider-editor-modal");
    fireEvent.click(within(envModal).getByRole("radio", { name: /环境变量（apiKeyEnv）/ }));
    fireEvent.change(within(envModal).getByLabelText("编辑组织供应商 API Key 环境变量"), {
      target: { value: "99-BAD" }
    });
    fireEvent.click(within(envModal).getByRole("button", { name: "保存修改" }));
    expect(within(envModal).getByRole("alert").textContent).toContain("不能以数字开头");

    fireEvent.change(within(envModal).getByLabelText("编辑组织供应商 API Key 环境变量"), {
      target: { value: "ACME_DEEPSEEK_KEY" }
    });
    fireEvent.click(within(envModal).getByRole("button", { name: "保存修改" }));

    await waitFor(() => {
      expect(updateProviderSpy).toHaveBeenLastCalledWith(
        "prov-org-1",
        expect.objectContaining({
          apiKey: "",
          apiKeyEnv: "ACME_DEEPSEEK_KEY"
        })
      );
      expect(screen.getByText("环境变量:ACME_DEEPSEEK_KEY")).toBeTruthy();
    });

    // 3. 卡片「更多」菜单快速停用/启用供应商
    fireEvent.click(
      within(screen.getByTestId("admin-provider-card-prov-org-1")).getByTestId(
        "admin-provider-more-prov-org-1"
      )
    );
    const toggleBtn = screen.getByTestId("admin-provider-toggle-btn-prov-org-1");
    expect(toggleBtn.textContent).toContain("停用");
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(updateProviderSpy).toHaveBeenLastCalledWith("prov-org-1", { enabled: false });
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
        "已停用组织供应商「企业 DeepSeek 专线」"
      );
      expect(screen.getByText("已停用")).toBeTruthy();
    });

    // 4. 审计员只读隔离：不渲染操作菜单与编辑/启停按钮
    cleanup();
    window.history.replaceState({}, "", "/");
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-provider-edit"
    });
    const auditorClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      listProviders: vi.fn(async () => [currentProvider]),
      listModels: vi.fn(async () => [])
    });
    render(<App initialClient={auditorClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    const auditorCard = await screen.findByTestId("admin-provider-card-prov-org-1");
    expect(within(auditorCard).queryByTestId("admin-provider-more-prov-org-1")).toBeNull();
    expect(within(auditorCard).queryByTestId("admin-provider-edit-btn-prov-org-1")).toBeNull();
    expect(within(auditorCard).queryByTestId("admin-provider-toggle-btn-prov-org-1")).toBeNull();
  });

  it("renames OpenAI to OpenAI Completions 协议 and supports OpenAI Responses 协议 in create & edit forms (#442)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-openai-protocols"
    });
    let providersList: ControlProviderSummary[] = [];
    const createProviderSpy = vi.fn(async (input: { name: string; type: ControlProviderSummary["type"]; baseUrl?: string }) => {
      const created: ControlProviderSummary = {
        id: `prov-new-${providersList.length + 1}`,
        orgId: "org-1",
        ownerUserId: null,
        scope: "org",
        name: input.name,
        type: input.type,
        baseUrl: input.baseUrl ?? null,
        apiKeyMasked: "sk-...9999",
        apiKeyEnv: null,
        hasApiKey: true,
        enabled: true,
        remark: null,
        lastCheckedAt: null,
        lastCheckStatus: null,
        lastCheckLatencyMs: null,
        createdAt: now,
        updatedAt: now
      };
      providersList = [created, ...providersList];
      return created;
    });

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listProviders: vi.fn(async () => providersList),
      listModels: vi.fn(async () => []),
      createProvider: createProviderSpy as AdminControlCenterClient["createProvider"]
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("供应商与模型"));
    const addBtn = await screen.findByTestId("admin-providers-empty-add-btn");
    fireEvent.click(addBtn);

    const typeSelect = screen.getByLabelText("组织供应商协议类型");
    const optionTexts = readCustomSelectOptions(typeSelect).map((o) => o.text);
    expect(optionTexts).toContain("OpenAI Completions 协议");
    expect(optionTexts).toContain("OpenAI Responses 协议");
    expect(optionTexts.some((t) => t.includes("OpenAI / 兼容协议"))).toBe(false);

    selectCustomSelectOption(typeSelect, "openai-responses");
    fireEvent.change(screen.getByLabelText("组织供应商名称"), {
      target: { value: "企业 Responses 主线路" }
    });
    fireEvent.click(screen.getByRole("button", { name: "保存供应商" }));

    await waitFor(() => {
      expect(createProviderSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "企业 Responses 主线路",
          type: "openai-responses"
        })
      );
      const card = screen.getByTestId("admin-provider-card-prov-new-1");
      expect(within(card).getByText("OpenAI Responses 协议")).toBeTruthy();
    });

    // 验证编辑弹窗协议选项同样包含准确的新名称
    fireEvent.click(screen.getByTestId("admin-provider-more-prov-new-1"));
    fireEvent.click(screen.getByTestId("admin-provider-edit-btn-prov-new-1"));
    const editModal = await screen.findByTestId("admin-provider-editor-modal");
    const editOptions = readCustomSelectOptions(
      within(editModal).getByLabelText("编辑组织供应商协议类型")
    ).map((o) => o.text);
    expect(editOptions).toContain("OpenAI Completions 协议");
    expect(editOptions).toContain("OpenAI Responses 协议");
    expect(editOptions.some((t) => t.includes("OpenAI / 兼容协议"))).toBe(false);
  });
});
