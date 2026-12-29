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
import { DEFAULT_MCP_SECURITY_POLICY, type EffectiveCatalogResponse, type OrgMcpCatalogItem, type OrganizationSummary } from "@tracking-harness/protocol";
import {
  AdminControlCenterClient,
  resolveDefaultAdminControlCenterUrl,
  savePersistedAdminSession
} from "../api/admin-client.js";
import { App } from "../App.js";
import { AdminToastProvider } from "../components/AdminToast.js";
import { McpCatalogView } from "../components/McpCatalogView.js";
import { MyResourcesView } from "../components/MyResourcesView.js";
import {
  readCustomSelectOptions,
  now,
  makeOrg,
  makeTokens,
  makeMockAdminClient,
  createDeferred,
  registerAdminCleanup
} from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

describe("apps/admin security policy & MCP catalog", () => {
  it("#103 manages org deniedTools policy in PolicyView, propagates to MyResourcesView, and allows reasoningEffort='off' in ModelMetadataEditor", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-103"
    });
    const currentOrg: OrganizationSummary = {
      ...makeOrg(),
      deniedTools: ["delete"]
    };
    const updateOrgSpy = vi.fn(async (patch: Partial<OrganizationSummary>) => ({
      ...currentOrg,
      ...patch,
      deniedTools: patch.deniedTools ?? currentOrg.deniedTools
    }));
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      getOrganization: vi.fn(async () => currentOrg),
      updateOrganization: updateOrgSpy as AdminControlCenterClient["updateOrganization"],
      getMyCatalog: vi.fn(async () => ({
        models: [],
        defaultModelId: undefined,
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["manual", "auto", "plan"] as OrganizationSummary["allowedPermissionModes"],
          deniedTools: ["delete", "execute"],
          systemInstructionsPrefix: "Follow corporate policy."
        }
      }))
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("安全策略"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-policy-view")).toBeTruthy();
    });

    // 初始展示已有规则并允许添加自定义/通配符规则后提交
    const list = await screen.findByTestId("policy-denied-tools-list");
    expect(within(list).getByText("delete")).toBeTruthy();

    fireEvent.change(screen.getByTestId("policy-denied-tools-input"), {
      target: { value: "execute, mcp__danger_*" }
    });
    fireEvent.click(screen.getByTestId("policy-denied-tools-add-btn"));
    expect(within(screen.getByTestId("policy-denied-tools-list")).getByText("execute")).toBeTruthy();
    expect(within(screen.getByTestId("policy-denied-tools-list")).getByText("mcp__danger_*")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "保存组织策略" }));
    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          deniedTools: ["delete", "execute", "mcp__danger_*"]
        })
      );
    });

    // 我的模型与策略视图展示组织强制禁用工具
    fireEvent.click(within(nav).getByText("我的模型与策略"));
    await waitFor(() => {
      expect(screen.getByTestId("portal-my-resources-view")).toBeTruthy();
    });
    const myDenied = await screen.findByTestId("my-resources-denied-tools");
    expect(within(myDenied).getByText("execute")).toBeTruthy();

    // 供应商与模型编辑区弹出模态框后支持将默认推理强度设为 off（快速模式）与 max（「最高」）
    fireEvent.click(within(nav).getByText("供应商与模型"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-providers-view")).toBeTruthy();
    });
    fireEvent.click(await screen.findByTestId("admin-provider-add-model-btn-prov-org-1"));
    const modal = await screen.findByTestId("admin-model-editor-modal");
    const addForm = within(modal).getByTestId("admin-add-model-form-prov-org-1");
    const reasoningToggle = within(addForm).getByLabelText("支持深度推理");
    if (reasoningToggle.getAttribute("aria-checked") !== "true") {
      fireEvent.click(reasoningToggle);
    }
    const offEffortBtn = within(addForm).getByTestId("admin-model-effort-off");
    fireEvent.click(offEffortBtn);
    const maxEffortBtn = within(addForm).getByRole("button", { name: "最高" });
    fireEvent.click(maxEffortBtn);
    const effortSelect = within(addForm).getByLabelText("默认思考强度") as HTMLButtonElement;
    const effortOpts = readCustomSelectOptions(effortSelect);
    expect(effortOpts.some((o) => o.value === "off")).toBe(true);
    expect(effortOpts.some((o) => o.value === "max" && o.text === "最高")).toBe(true);
  });

  it("keeps empty personal resources quiet and shows models and policy after refresh (#452)", async () => {
    const models = await makeMockAdminClient().listModels();
    const initial = createDeferred<EffectiveCatalogResponse>();
    const policy: EffectiveCatalogResponse["policy"] = {
      defaultPermissionMode: "auto",
      allowedPermissionModes: ["auto"],
      deniedTools: [],
      systemInstructionsPrefix: ""
    };
    const getMyCatalog = vi.fn(async (): Promise<EffectiveCatalogResponse> => ({
      models,
      policy: { ...policy, deniedTools: ["execute"], systemInstructionsPrefix: "遵守组织安全要求" }
    })).mockImplementationOnce(() => initial.promise);
    render(<MyResourcesView client={makeMockAdminClient({ getMyCatalog })} />);

    expect(screen.getByText("已授权的组织模型")).toBeTruthy();
    expect(screen.getByText("组织安全策略摘要")).toBeTruthy();
    expect(screen.queryByText("暂无策略信息")).toBeNull();
    expect(screen.queryByText("默认权限模式")).toBeNull();

    initial.resolve({ models: [], policy });
    expect(await screen.findByText("允许权限模式")).toBeTruthy();
    expect(screen.getByText("自动（默认）")).toBeTruthy();
    expect(screen.getByText("已授权的组织模型")).toBeTruthy();
    expect(screen.queryByText(/暂未分配可用组织模型/)).toBeNull();
    expect(screen.getByTestId("my-resources-denied-tools-empty").textContent).toBe("未限制");
    expect(screen.getByTestId("my-resources-system-instructions-empty").textContent).toBe("未配置");

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText("已授权的组织模型（1）")).toBeTruthy();
    expect(screen.getByText("GPT-4o Enterprise")).toBeTruthy();
    expect(within(screen.getByTestId("my-resources-denied-tools")).getByText("execute")).toBeTruthy();
    expect(screen.getByText("统一系统指令")).toBeTruthy();
    expect(screen.getByText("遵守组织安全要求")).toBeTruthy();
    expect(screen.queryByText(/前缀/)).toBeNull();
    expect(getMyCatalog).toHaveBeenCalledTimes(2);
  });

  it("hides MCP catalog navigation and removes cloud sandbox MCP policy card from PolicyView (#375)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin"
    });
    const updateOrgSpy = vi.fn(async (patch) => ({
      ...makeOrg(),
      ...patch
    }));

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      updateOrganization: updateOrgSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    expect(within(nav).queryByText("MCP 目录")).toBeNull();

    // 切换到安全策略，确认不渲染云端沙箱自定义 MCP 策略卡片与开关，且保存时不再传 mcpPolicy (@author ding.shichen)
    fireEvent.click(within(nav).getByText("安全策略"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-policy-view")).toBeTruthy();
    });
    expect(screen.queryByTestId("admin-mcp-policy-card")).toBeNull();
    expect(screen.queryByLabelText("允许成员在云端沙箱使用目录外自定义 MCP")).toBeNull();
    expect(screen.queryByText(/允许自定义|仅限组织目录/)).toBeNull();

    fireEvent.click(screen.getByTestId("policy-section-advanced-toggle"));
    const prefixInput = screen.getByLabelText("组织强制前置系统提示词约束");
    fireEvent.change(prefixInput, { target: { value: "严格遵守组织安全基线" } });
    fireEvent.click(screen.getByRole("button", { name: "保存组织策略" }));

    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledTimes(1);
    });
    const payload = updateOrgSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.systemInstructionsPrefix).toBe("严格遵守组织安全基线");
    expect(payload.mcpPolicy).toBeUndefined();
  });

  it("renders read-only McpCatalogView component without write buttons when mounted directly (#102)", async () => {
    const existingItem: OrgMcpCatalogItem = {
      id: "org_mcp_docs",
      orgId: "org-1",
      name: "Docs Readonly",
      description: "Readonly catalog entry",
      category: "docs",
      transport: "streamable_http",
      command: null,
      args: [],
      env: {},
      secretEnvKeys: [],
      url: "https://docs.example.com/mcp",
      headers: { Authorization: "Bearer ••••1234" },
      secretHeaderKeys: ["Authorization"],
      enabled: true,
      createdAt: now,
      updatedAt: now
    };

    const mockClient = makeMockAdminClient({
      listOrgMcpCatalog: vi.fn(async () => [existingItem])
    });

    render(
      <AdminToastProvider>
        <McpCatalogView client={mockClient} canWrite={false} />
      </AdminToastProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("admin-mcp-catalog-item-org_mcp_docs")).toBeTruthy();
    });

    expect(screen.queryByRole("button", { name: "发布推荐 MCP" })).toBeNull();
    expect(screen.queryByRole("button", { name: "编辑 MCP Docs Readonly" })).toBeNull();
    expect(screen.queryByRole("button", { name: "删除 MCP Docs Readonly" })).toBeNull();
  });

  it("tracks PolicyView dirty state, discards changes, clears savedNotice on subsequent edits, and links default mode with allowed modes", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-135-policy"
    });

    const initialOrg: OrganizationSummary = {
      ...makeOrg(),
      defaultPermissionMode: "auto",
      allowedPermissionModes: ["manual", "plan", "auto"],
      deniedTools: ["delete"],
      mcpPolicy: { ...DEFAULT_MCP_SECURITY_POLICY }
    };
    const updateOrgSpy = vi.fn(async (patch: Partial<OrganizationSummary>) => ({
      ...initialOrg,
      ...patch,
      deniedTools: patch.deniedTools ?? initialOrg.deniedTools,
      mcpPolicy: patch.mcpPolicy ?? initialOrg.mcpPolicy
    }));

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      getOrganization: vi.fn(async () => initialOrg),
      updateOrganization: updateOrgSpy as AdminControlCenterClient["updateOrganization"]
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("安全策略"));
    const policyView = await screen.findByTestId("admin-policy-view");
    const saveBar = await within(policyView).findByTestId("policy-save-bar");

    // 1. 初始干净态：保存栏位于表单上方，无未保存提示、无放弃按钮、未改动隐藏保存主按钮 (#727)
    expect(within(saveBar).queryByRole("button", { name: "保存组织策略" })).toBeNull();
    expect(within(saveBar).queryByText("存在未保存变更")).toBeNull();
    expect(within(saveBar).queryByTestId("policy-unsaved-notice")).toBeNull();
    expect(within(saveBar).queryByTestId("policy-discard-btn")).toBeNull();
    expect(within(saveBar).queryByTestId("policy-saved-notice")).toBeNull();

    // 2. 点击快捷添加禁用工具后：立即进入未保存变更态、展示保存与放弃按钮并可回滚
    fireEvent.click(within(policyView).getByRole("button", { name: "+ execute" }));
    expect(within(saveBar).getByText("存在未保存变更")).toBeTruthy();
    expect(within(saveBar).queryByTestId("policy-unsaved-notice")).toBeNull();
    const saveBtn = within(saveBar).getByRole("button", { name: "保存组织策略" }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    const discardBtn = within(saveBar).getByTestId("policy-discard-btn");
    fireEvent.click(discardBtn);
    expect(within(saveBar).queryByText("存在未保存变更")).toBeNull();
    expect(within(within(policyView).getByTestId("policy-denied-tools-list")).queryByText("execute")).toBeNull();
    expect(within(saveBar).queryByRole("button", { name: "保存组织策略" })).toBeNull();

    // 3. 取消勾选当前默认模式 auto，验证默认权限模式下拉框仅剩允许项并自动联动切换
    const defaultSelect = within(policyView).getByLabelText("默认权限模式") as HTMLButtonElement;
    expect(readCustomSelectOptions(defaultSelect).map((o) => o.value)).toEqual(["auto", "manual", "plan"]);
    expect(defaultSelect.getAttribute("data-value")).toBe("auto");

    fireEvent.click(within(policyView).getByTestId("policy-mode-toggle-auto"));
    expect(readCustomSelectOptions(defaultSelect).map((o) => o.value)).toEqual(["manual", "plan"]);
    expect(defaultSelect.getAttribute("data-value")).toBe("manual");

    // 4. 展开高级分区修改系统前置提示词并保存，验证全局通知弹出且脏态归零
    fireEvent.click(within(policyView).getByTestId("policy-section-advanced-toggle"));
    fireEvent.change(within(policyView).getByLabelText("组织强制前置系统提示词约束"), {
      target: { value: "严格遵守组织安全红线" }
    });
    fireEvent.click(within(saveBar).getByRole("button", { name: "保存组织策略" }));
    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultPermissionMode: "manual",
          allowedPermissionModes: ["manual", "plan"],
          systemInstructionsPrefix: "严格遵守组织安全红线"
        })
      );
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("已保存组织安全策略");
    });
    expect(within(saveBar).queryByText("存在未保存变更")).toBeNull();
    expect(within(saveBar).queryByRole("button", { name: "保存组织策略" })).toBeNull();

    // 5. 保存后发生任何二次修改，重新展示未保存徽章与可用保存按钮（无多余旁白）
    fireEvent.click(within(policyView).getByRole("button", { name: "+ browser_*" }));
    expect(within(saveBar).getByText("存在未保存变更")).toBeTruthy();
    expect(within(saveBar).queryByTestId("policy-unsaved-notice")).toBeNull();
    expect((within(saveBar).getByRole("button", { name: "保存组织策略" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("enforces inline two-step confirm, Escape cancellation, busy lock, and auditor isolation on McpCatalogView and InlineConfirmAction (#135)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-135-mcp"
    });

    const catalogItems: OrgMcpCatalogItem[] = [
      {
        id: "org_mcp_ctx7",
        orgId: "org-1",
        name: "Context7 Docs",
        description: "Documentation retrieval MCP",
        category: "docs",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: {},
        secretEnvKeys: [],
        url: null,
        headers: {},
        secretHeaderKeys: [],
        enabled: true,
        createdAt: now,
        updatedAt: now
      }
    ];
    let delDef: ReturnType<typeof createDeferred<{ deleted: boolean }>> | null = null;
    const deleteMcpSpy = vi.fn(async () => {
      if (delDef) return delDef.promise;
      catalogItems.splice(0, catalogItems.length);
      return { deleted: true };
    });

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listOrgMcpCatalog: vi.fn(async () => [...catalogItems]),
      deleteOrgMcpCatalogItem: deleteMcpSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    const nav = screen.getByLabelText("中控台导航");

    // 先验证 WorkspacesView 的 Escape 取消确认态（从「更多」菜单触发删除，#563）
    fireEvent.click(within(nav).getByText("会话空间"));
    const wsRow = await screen.findByTestId("admin-workspace-row-sess-space-1");
    fireEvent.click(within(wsRow).getByTestId("admin-workspace-more-sess-space-1"));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除会话空间 Default Cloud Session" }));
    expect(within(wsRow).getByTestId("workspace-delete-confirm-sess-space-1")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(wsRow).queryByTestId("workspace-delete-confirm-sess-space-1")).toBeNull();

    // 验证 McpCatalogView 两步确认、Escape 取消、按钮取消、并发锁与错误重试（直接挂载组件）
    cleanup();
    render(
      <AdminToastProvider>
        <McpCatalogView client={mockClient} canWrite={true} />
      </AdminToastProvider>
    );
    const mcpCard = await screen.findByTestId("admin-mcp-catalog-item-org_mcp_ctx7");
    fireEvent.click(within(mcpCard).getByRole("button", { name: "删除 MCP Context7 Docs" }));
    expect(deleteMcpSpy).not.toHaveBeenCalled();
    expect(within(mcpCard).getByTestId("mcp-delete-confirm-org_mcp_ctx7")).toBeTruthy();

    // 按 Escape 取消确认态
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(mcpCard).queryByTestId("mcp-delete-confirm-org_mcp_ctx7")).toBeNull();
    expect(deleteMcpSpy).not.toHaveBeenCalled();

    // 再次进入确认态后点击「取消」
    fireEvent.click(within(mcpCard).getByRole("button", { name: "删除 MCP Context7 Docs" }));
    fireEvent.click(within(mcpCard).getByRole("button", { name: "取消" }));
    expect(within(mcpCard).queryByTestId("mcp-delete-confirm-org_mcp_ctx7")).toBeNull();

    // 再次进入确认态并执行删除（挂起期间防双击 + 禁止 Escape 提前取消 + 失败显示 alert）
    fireEvent.click(within(mcpCard).getByRole("button", { name: "删除 MCP Context7 Docs" }));
    delDef = createDeferred<{ deleted: boolean }>();
    const confirmBtn = within(mcpCard).getByRole("button", { name: "确认删除 MCP Context7 Docs" }) as HTMLButtonElement;
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(deleteMcpSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(confirmBtn.disabled).toBe(true);
      expect((within(mcpCard).getByRole("button", { name: "停用" }) as HTMLButtonElement).disabled).toBe(true);
    });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(mcpCard).getByTestId("mcp-delete-confirm-org_mcp_ctx7")).toBeTruthy();

    delDef.reject(new Error("MCP catalog item delete failed"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("MCP catalog item delete failed");
      expect(confirmBtn.disabled).toBe(false);
    });

    delDef = null;
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(deleteMcpSpy).toHaveBeenCalledTimes(2);
      expect(deleteMcpSpy).toHaveBeenLastCalledWith("org_mcp_ctx7");
      expect(screen.queryByTestId("admin-mcp-catalog-item-org_mcp_ctx7")).toBeNull();
    });

    // 验证 auditor 只读角色下 MCP 目录删除触发与确认控件隐藏
    cleanup();
    const auditorMcpItems: OrgMcpCatalogItem[] = [
      {
        id: "org_mcp_ctx7",
        orgId: "org-1",
        name: "Context7 Docs",
        description: "Documentation retrieval MCP",
        category: "docs",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: {},
        secretEnvKeys: [],
        url: null,
        headers: {},
        secretHeaderKeys: [],
        enabled: true,
        createdAt: now,
        updatedAt: now
      }
    ];
    const auditorClient = makeMockAdminClient({
      listOrgMcpCatalog: vi.fn(async () => auditorMcpItems)
    });
    render(
      <AdminToastProvider>
        <McpCatalogView client={auditorClient} canWrite={false} />
      </AdminToastProvider>
    );
    await screen.findByTestId("admin-mcp-catalog-item-org_mcp_ctx7");
    expect(screen.queryByRole("button", { name: /删除 MCP / })).toBeNull();
    expect(screen.queryByTestId("mcp-delete-confirm-org_mcp_ctx7")).toBeNull();
  });

  it("enforces cloud session-space limits in PolicyView, hides workspace quota targets, and removes workspaces from MyResourcesView (#246)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-246"
    });
    const updateOrgSpy = vi.fn(async (patch: Partial<OrganizationSummary>) => ({
      ...makeOrg(),
      ...patch
    }));
    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      updateOrganization: updateOrgSpy as AdminControlCenterClient["updateOrganization"]
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    expect(await screen.findByText("运行中 / 保留会话空间")).toBeTruthy();
    expect(screen.queryByText(/最大工作区总数/)).toBeNull();

    const nav = screen.getByLabelText("中控台导航");
    expect(within(nav).queryByText("工作区与沙箱")).toBeNull();
    expect(within(nav).queryByText("我的工作区与模型")).toBeNull();
    expect(within(nav).getByText("会话空间")).toBeTruthy();
    expect(within(nav).getByText("我的模型与策略")).toBeTruthy();

    // 1. PolicyView: 展开「资源与保留」后核对三项会话空间限额且不含 "最大工作区总数"
    fireEvent.click(within(nav).getByText("安全策略"));
    const policyView = await screen.findByTestId("admin-policy-view");
    expect(policyView.textContent).not.toContain("最大工作区总数");
    fireEvent.click(within(policyView).getByTestId("policy-section-resources-toggle"));
    expect(within(policyView).getByLabelText("最大同时运行会话空间数")).toBeTruthy();
    expect(within(policyView).getByLabelText("最大保留会话空间数")).toBeTruthy();
    expect(within(policyView).getByLabelText("会话空间保留天数")).toBeTruthy();

    fireEvent.change(within(policyView).getByLabelText("最大同时运行会话空间数"), {
      target: { value: "6" }
    });
    fireEvent.change(within(policyView).getByLabelText("最大保留会话空间数"), {
      target: { value: "15" }
    });
    fireEvent.change(within(policyView).getByLabelText("会话空间保留天数"), {
      target: { value: "14" }
    });
    fireEvent.change(within(policyView).getByLabelText("闲置自动停止（分钟）"), {
      target: { value: "20" }
    });
    fireEvent.click(within(policyView).getByRole("button", { name: "保存组织策略" }));
    await waitFor(() => {
      expect(updateOrgSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          maxRunningSessionSpaces: 6,
          maxRetainedSessionSpaces: 15,
          sessionSpaceRetentionDays: 14,
          sessionSpaceIdleTimeoutMinutes: 20
        })
      );
    });

    // 2. QuotasUsageView: 点击「新增配额」弹出 AdminModal，核对目标维度不含工作区 (#564)
    fireEvent.click(within(nav).getByText("配额与用量"));
    const quotasView = await screen.findByTestId("admin-quotas-usage-view");
    const addQuotaBtn = await within(quotasView).findByTestId("admin-quotas-add-btn");
    fireEvent.click(addQuotaBtn);
    const quotaModal = await screen.findByTestId("quota-editor-modal");
    const targetTypeTrigger = within(quotaModal).getByLabelText("目标维度");
    const targetTypeOpts = readCustomSelectOptions(targetTypeTrigger);
    expect(targetTypeOpts.map((o) => o.value)).toEqual(["org", "user", "model"]);
    expect(targetTypeOpts.some((o) => o.text.includes("工作区"))).toBe(false);
    fireEvent.keyDown(window, { key: "Escape" });

    // 3. MyResourcesView: 不包含工作区列表与创建表单
    fireEvent.click(within(nav).getByText("我的模型与策略"));
    const myRes = await screen.findByTestId("portal-my-resources-view");
    expect(myRes.textContent).not.toContain("新建工作区");
    expect(within(myRes).queryByPlaceholderText(/工作区/)).toBeNull();
  });
});
