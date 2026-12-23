// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { EffectiveCatalogResponse, HarnessSettings, MemoryFileSummary, SkillSummary } from "@tracking-harness/protocol";
import { SettingsModal } from "../components/Modals.js";
import { searchSettings } from "../components/settings/settings-registry.js";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore, type SettingsSection } from "../store/useHarnessStore.js";

function createTestSettings(overrides?: Partial<HarnessSettings>): HarnessSettings {
  return {
    activeModelId: "prov-1::gpt-4o",
    providers: [
      {
        id: "prov-1",
        name: "My OpenAI",
        type: "openai",
        baseUrl: "https://api.openai.com/v1",
        enabled: true
      }
    ],
    models: [
      {
        id: "prov-1::gpt-4o",
        providerId: "prov-1",
        provider: "openai",
        model: "gpt-4o",
        label: "GPT-4o",
        enabled: true,
        supportsVision: true,
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        reasoningEffort: "medium",
        contextWindowTokens: 128_000,
        maxOutputTokens: 16_384,
        temperature: 0.2,
        fallbackModels: []
      }
    ],
    systemInstructions: "Always answer in concise Chinese.",
    permissionMode: "auto",
    toolPermissionRules: { allow: [], ask: [], deny: [] },
    autocompactThresholdRatio: 0.82,
    autocompactBufferRatio: 0.15,
    mcpServers: [
      {
        id: "context7-mcp",
        name: "Context7 Docs",
        description: "Documentation lookup connector",
        transport: "stdio",
        command: "npx",
        enabled: true,
        toolCount: 2
      }
    ],
    plugins: [
      {
        id: "docs-bundle",
        name: "Docs Bundle",
        description: "Docs skill + MCP",
        enabled: true,
        skills: ["repo-audit"],
        mcpServerIds: ["context7-mcp"]
      }
    ],
    disabledSkillIds: [],
    disabledMemoryPaths: [],
    activeGatewayId: "local-daemon",
    gateways: [],
    worktreePreferences: {
      worktreeBranchPrefix: "th/",
      defaultUseWorktree: false,
      defaultAllowRemoteControl: true
    },
    autoArchivePolicy: { enabled: false, inactiveDays: 30, skipPinned: true },
    ...overrides
  };
}

const SAMPLE_SKILLS: SkillSummary[] = [
  {
    id: "repo-audit",
    name: "repo-audit",
    description: "Audit repository health",
    path: "/workspace/.agents/skills/repo-audit/SKILL.md",
    scope: "project",
    enabled: true,
    tokensEstimate: 120
  }
];

const SAMPLE_MEMORIES: MemoryFileSummary[] = [
  {
    path: "/memories/AGENTS.md",
    title: "项目 AGENTS.md",
    scope: "project",
    enabled: true,
    tokensEstimate: 45
  }
];

describe("SettingsModal 分栏菜单与全局搜索", () => {
  const realClient = useHarnessStore.getState().client;
  const realLoadAccountUsageData = useHarnessStore.getState().loadAccountUsageData;
  const realRefreshCustomizeAssets = useHarnessStore.getState().refreshCustomizeAssets;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      loadAccountUsageData: realLoadAccountUsageData,
      refreshCustomizeAssets: realRefreshCustomizeAssets,
      platformBridge: null,
      authStatus: "unauthenticated",
      currentUser: null,
      activeOrg: null,
      organizations: [],
      executionMode: "cloud",
      effectiveCatalog: null,
      settings: null,
      skills: [],
      memories: [],
      viewDensity: "normal",
      settingsModalOpen: false,
      settingsFocusSection: null
    });
    vi.restoreAllMocks();
  });

  it("非中控模式隐藏账户与用量菜单，按菜单分类独立展示内容并支持指令与 Skills 管理", async () => {
    const updateSettingsSpy = vi.fn(async (patch: Record<string, unknown>) => {
      const prev = useHarnessStore.getState().settings!;
      const next = { ...prev, ...patch } as HarnessSettings;
      useHarnessStore.setState({ settings: next });
      return next;
    });
    const refreshSpy = vi.fn(async () => {});

    useHarnessStore.setState({
      platformBridge: createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
      authStatus: "unauthenticated",
      currentUser: null,
      settings: createTestSettings(),
      skills: SAMPLE_SKILLS,
      memories: SAMPLE_MEMORIES,
      settingsModalOpen: true,
      settingsFocusSection: null,
      updateSettings: updateSettingsSpy as never,
      refreshCustomizeAssets: refreshSpy
    });

    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog", { name: "设置" });

    // 1. 默认首屏为「常规与外观」，不应渲染其他分类面板，且隐藏中控专属菜单
    expect(within(dialog).getByTestId("settings-appearance-section")).toBeTruthy();
    expect(within(dialog).queryByTestId("settings-permissions-section")).toBeNull();
    expect(within(dialog).queryByTestId("settings-nav-account")).toBeNull();
    expect(within(dialog).queryByTestId("settings-nav-usage")).toBeNull();

    // 2. 切换至「指令与记忆」，可保存系统指令并看到记忆文件
    fireEvent.click(within(dialog).getByTestId("settings-nav-instructions"));
    expect(within(dialog).getByTestId("settings-instructions-section")).toBeTruthy();
    expect(within(dialog).getByTestId("memory-item-/memories/AGENTS.md")).toBeTruthy();
    expect(refreshSpy).toHaveBeenCalled();

    const textarea = within(dialog).getByLabelText("自定义系统指令") as HTMLTextAreaElement;
    expect(textarea.value).toBe("Always answer in concise Chinese.");
    fireEvent.change(textarea, { target: { value: "Prefer strict TypeScript." } });
    fireEvent.click(within(dialog).getByTestId("settings-instructions-save-btn"));
    await waitFor(() => {
      expect(updateSettingsSpy).toHaveBeenCalledWith({
        systemInstructions: "Prefer strict TypeScript."
      });
      expect(within(dialog).getByTestId("settings-instructions-feedback").textContent).toBe("已保存");
    });

    // 3. 切换至「Skills」，展示已发现技能
    fireEvent.click(within(dialog).getByTestId("settings-nav-skills"));
    expect(within(dialog).getByTestId("settings-skills-section")).toBeTruthy();
    expect(within(dialog).getByTestId("skill-item-repo-audit")).toBeTruthy();

    // 4. 切换至「对话与上下文」，同时包含上下文压缩与自动归档
    fireEvent.click(within(dialog).getByTestId("settings-nav-session"));
    expect(within(dialog).getByTestId("settings-compaction-section")).toBeTruthy();
    expect(within(dialog).getByTestId("settings-auto-archive-section")).toBeTruthy();
  });

  it("未加载设置时从模型供应商页直接切换到「网关与连接」(#451)", () => {
    useHarnessStore.setState({ settings: null, settingsModalOpen: true });
    render(<SettingsModal />);

    fireEvent.click(screen.getByTestId("settings-nav-providers"));
    const pane = screen.getByTestId("settings-content-pane");
    expect(pane.textContent).toBe("模型与供应商网关与连接");

    const searchInput = screen.getByRole("textbox", { name: "搜索设置" });
    fireEvent.change(searchInput, { target: { value: "模型供应商与模型列表" } });
    expect(within(pane).getByTestId("settings-search-empty")).toBeTruthy();
    fireEvent.keyDown(searchInput, { key: "Escape" });

    fireEvent.click(within(pane).getByRole("button", { name: "网关与连接" }));

    expect(screen.getByTestId("settings-nav-gateway").getAttribute("aria-current")).toBe("page");
    expect(within(pane).getByRole("textbox", { name: "网关或本地守护进程地址" })).toBeTruthy();
    expect(within(pane).getByRole("button", { name: "连接" })).toBeTruthy();
  });

  it("中控模式下显示并拆分「账户与安全」与「用量与配额」菜单，按需懒加载用量数据", async () => {
    const loadUsageSpy = vi.fn(async () => {});
    const now = new Date().toISOString();
    useHarnessStore.setState({
      platformBridge: createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
      authStatus: "authenticated",
      currentUser: {
        id: "u-1",
        email: "alice@example.com",
        displayName: "Alice",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: {
        id: "org-1",
        slug: "org-1",
        name: "Acme Org",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["auto", "manual", "plan", "accept_edits"],
        maxSandboxes: 5,
        maxRunningSandboxes: 2,
        maxRunningSessionSpaces: 2,
        maxRetainedSessionSpaces: 5,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "img",
        systemInstructionsPrefix: "",
        createdAt: now,
        updatedAt: now
      },
      organizations: [{ orgId: "org-1", orgSlug: "org-1", orgName: "Acme Org", role: "org_admin" }],
      settings: createTestSettings(),
      settingsModalOpen: true,
      loadAccountUsageData: loadUsageSpy
    });

    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    expect(within(dialog).getByTestId("settings-nav-account")).toBeTruthy();
    expect(within(dialog).getByTestId("settings-nav-usage")).toBeTruthy();

    // 切到「账户与安全」：仅渲染资料与设备会话，不渲染热力图与配额
    fireEvent.click(within(dialog).getByTestId("settings-nav-account"));
    await waitFor(() => {
      expect(loadUsageSpy).toHaveBeenCalledTimes(1);
    });
    expect(within(dialog).getByTestId("account-display-name").textContent).toBe("Alice");
    expect(within(dialog).queryByTestId("usage-heatmap-section")).toBeNull();

    // 切到「用量与配额」：渲染热力图与配额，不渲染个人资料与设备会话
    fireEvent.click(within(dialog).getByTestId("settings-nav-usage"));
    await waitFor(() => {
      expect(loadUsageSpy).toHaveBeenCalledTimes(2);
    });
    expect(within(dialog).getByTestId("usage-heatmap-section")).toBeTruthy();
    expect(within(dialog).queryByTestId("account-display-name")).toBeNull();
  });

  it("支持设置搜索：中文/英文/动态实体检索、环境感知过滤、键盘直达与 Esc 分级退出", async () => {
    useHarnessStore.setState({
      platformBridge: createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
      authStatus: "unauthenticated",
      currentUser: null,
      settings: createTestSettings(),
      skills: SAMPLE_SKILLS,
      memories: SAMPLE_MEMORIES,
      settingsModalOpen: true,
      refreshCustomizeAssets: vi.fn(async () => {})
    });

    const { rerender } = render(<SettingsModal />);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    const searchInput = within(dialog).getByTestId("settings-search-input") as HTMLInputElement;

    // 1. Web 端且非中控态：搜“休眠”或“配额”不应出现 Desktop/中控专属设置项，且左栏保留完整分类不形成双空态 (#699)
    fireEvent.change(searchInput, { target: { value: "休眠" } });
    expect(within(dialog).getByTestId("settings-search-empty")).toBeTruthy();
    expect(within(dialog).queryByTestId("settings-sidebar-empty")).toBeNull();
    expect(within(dialog).getByTestId("settings-nav-appearance")).toBeTruthy();

    // 2. 切为 Desktop 端后搜“休眠”可正常命中
    act(() => {
      useHarnessStore.setState({
        platformBridge: createBrowserPlatformBridge({ isDesktop: true, platform: "windows" })
      });
    });
    rerender(<SettingsModal />);
    expect(within(dialog).getByTestId("settings-search-hit-appearance-prevent-sleep")).toBeTruthy();

    // 3. 搜索框非空时按 Esc 优先清空搜索而非关闭弹窗
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(searchInput.value).toBe("");
    expect(useHarnessStore.getState().settingsModalOpen).toBe(true);

    // 4. 本机模式下英文别名搜索“worktree”并按 Enter 跳转至对应菜单
    act(() => {
      useHarnessStore.setState({ executionMode: "local-daemon" });
    });
    rerender(<SettingsModal />);
    fireEvent.change(searchInput, { target: { value: "worktree" } });
    expect(within(dialog).getByTestId("settings-nav-count-worktree").textContent).toBe("2");
    expect(within(dialog).getByTestId("settings-search-hit-worktree-preferences")).toBeTruthy();
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(searchInput.value).toBe("");
    expect(within(dialog).getByTestId("settings-worktree-preferences-section")).toBeTruthy();

    // 5. 动态实体名搜索：输入已配置的连接器名称 “Context7” 并点击结果直达 MCP 菜单
    act(() => {
      useHarnessStore.setState({ executionMode: "local-daemon" });
    });
    rerender(<SettingsModal />);
    fireEvent.change(searchInput, { target: { value: "Context7" } });
    const dynHit = within(dialog).getByTestId("settings-search-hit-dyn-mcp-context7-mcp");
    fireEvent.click(dynHit);
    expect(within(dialog).getByTestId("settings-mcp-section")).toBeTruthy();
    expect(searchInput.value).toBe("");

    // 6. 搜索框为空时按 Esc 正常关闭弹窗
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useHarnessStore.getState().settingsModalOpen).toBe(false);
  });

  it("搜索仅展示标题和分类，不索引静态说明文字，但仍能检索动态条目 (#449)", () => {
    useHarnessStore.setState({
      settings: createTestSettings(),
      settingsModalOpen: true,
      executionMode: "local-daemon",
      refreshCustomizeAssets: vi.fn(async () => {})
    });
    render(<SettingsModal />);
    const searchInput = screen.getByRole("textbox", { name: "搜索设置" });

    fireEvent.change(searchInput, { target: { value: "夜间" } });
    expect(screen.getByTestId("settings-search-hit-appearance-theme").textContent).toBe(
      "主题模式偏好设置 · 常规与外观"
    );
    expect(screen.getByRole("status").textContent).toBe("找到 1 项匹配设置");

    fireEvent.change(searchInput, { target: { value: "自动同步界面主题" } });
    expect(screen.getByTestId("settings-search-empty")).toBeTruthy();

    fireEvent.change(searchInput, { target: { value: "Documentation lookup" } });
    const connector = screen.getByTestId("settings-search-hit-dyn-mcp-context7-mcp");
    expect(connector.textContent).toContain("Context7 Docs");
    expect(connector.textContent).toContain("Documentation lookup");
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(screen.getByTestId("settings-mcp-section")).toBeTruthy();
  });

  it("只在策略确实禁用工具且权限设置可见时返回禁用列表 (#449)", () => {
    const context = {
      isControlCenterMode: true,
      isDesktop: false,
      hasSettings: true,
      settings: createTestSettings(),
      skills: [],
      memories: []
    };
    const catalog: EffectiveCatalogResponse = {
      models: [],
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["auto"],
        systemInstructionsPrefix: "",
        deniedTools: []
      }
    };
    const query = "组织策略禁用列表";

    expect(searchSettings(query, { ...context, effectiveCatalog: null }).hits).toHaveLength(0);
    expect(searchSettings(query, { ...context, effectiveCatalog: catalog }).hits).toHaveLength(0);
    const catalogWithDeniedTools = { ...catalog, policy: { ...catalog.policy, deniedTools: ["execute"] } };
    expect(searchSettings(query, { ...context, effectiveCatalog: catalogWithDeniedTools }).hits).toMatchObject([
      { anchorId: "permissions-org-denied" }
    ]);
    expect(searchSettings(query, {
      ...context, hasSettings: false, settings: null, effectiveCatalog: catalogWithDeniedTools
    }).hits).toHaveLength(0);
  });

  it("openSettings(section) 覆盖全部 14 种 SettingsSection 并定位到对应菜单", async () => {
    const now = new Date().toISOString();
    useHarnessStore.setState({
      platformBridge: createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
      authStatus: "authenticated",
      currentUser: {
        id: "u-sec",
        email: "sec@example.com",
        displayName: "Sec User",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: {
        id: "org-1",
        slug: "org-1",
        name: "Acme Org",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["auto", "manual", "plan", "accept_edits"],
        maxSandboxes: 5,
        maxRunningSandboxes: 2,
        maxRunningSessionSpaces: 2,
        maxRetainedSessionSpaces: 5,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "img",
        systemInstructionsPrefix: "",
        createdAt: now,
        updatedAt: now
      },
      organizations: [{ orgId: "org-1", orgSlug: "org-1", orgName: "Acme Org", role: "member" }],
      settings: createTestSettings(),
      skills: SAMPLE_SKILLS,
      memories: SAMPLE_MEMORIES,
      loadAccountUsageData: vi.fn(async () => {}),
      refreshCustomizeAssets: vi.fn(async () => {})
    });

    const cases: Array<{ section: SettingsSection; expectedTestId: string }> = [
      { section: "appearance", expectedTestId: "settings-appearance-section" },
      { section: "account", expectedTestId: "account-display-name" },
      { section: "usage", expectedTestId: "usage-heatmap-section" },
      { section: "usageHeatmap", expectedTestId: "usage-heatmap-section" },
      { section: "providers", expectedTestId: "control-center-providers-section" },
      { section: "permissions", expectedTestId: "settings-permissions-section" },
      { section: "compaction", expectedTestId: "settings-compaction-section" },
      { section: "autoArchive", expectedTestId: "settings-auto-archive-section" },
      { section: "worktree", expectedTestId: "settings-worktree-preferences-section" },
      { section: "gateway", expectedTestId: "settings-gateway-section" },
      { section: "instructions", expectedTestId: "settings-instructions-section" },
      { section: "skills", expectedTestId: "settings-skills-section" },
      { section: "mcp", expectedTestId: "settings-mcp-section" },
      { section: "plugins", expectedTestId: "settings-plugins-section" }
    ];

    render(<SettingsModal />);

    for (const item of cases) {
      act(() => {
        useHarnessStore.getState().openSettings(item.section);
      });
      await waitFor(() => {
        expect(screen.getByTestId(item.expectedTestId)).toBeTruthy();
      });
      act(() => {
        useHarnessStore.getState().setModalOpen("settings", false);
      });
    }
  });

  it("在「常规与外观」中默认选中标准对话视图密度，支持切换与设置搜索直达", async () => {
    useHarnessStore.setState({
      platformBridge: createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
      authStatus: "unauthenticated",
      currentUser: null,
      settings: createTestSettings(),
      executionMode: "local-daemon",
      settingsModalOpen: true,
      viewDensity: "normal"
    });

    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    const appearance = within(dialog).getByTestId("settings-appearance-section");

    expect(
      within(appearance).getByTestId("view-density-option-normal").getAttribute("aria-checked")
    ).toBe("true");
    fireEvent.click(within(appearance).getByTestId("view-density-option-summary"));
    expect(useHarnessStore.getState().viewDensity).toBe("summary");
    expect(
      within(appearance).getByTestId("view-density-option-summary").getAttribute("aria-checked")
    ).toBe("true");

    fireEvent.click(within(appearance).getByTestId("view-density-option-verbose"));
    expect(useHarnessStore.getState().viewDensity).toBe("verbose");

    // 切到其他菜单后通过搜索「视图密度」直达「常规与外观」
    fireEvent.click(within(dialog).getByTestId("settings-nav-permissions"));
    expect(within(dialog).queryByTestId("settings-appearance-section")).toBeNull();

    const searchInput = within(dialog).getByTestId("settings-search-input") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "视图密度" } });
    const hit = within(dialog).getByTestId("settings-search-hit-appearance-view-density");
    fireEvent.click(hit);
    expect(within(dialog).getByTestId("settings-appearance-section")).toBeTruthy();

    // 通过搜索“远程接管”直达 Git Worktree 中的默认允许远程接管开关 (#168)
    fireEvent.change(searchInput, { target: { value: "远程接管" } });
    const rcHit = within(dialog).getByTestId("settings-search-hit-remote-control-default");
    fireEvent.click(rcHit);
    expect(within(dialog).getByTestId("settings-worktree-preferences-section")).toBeTruthy();
    expect(
      within(dialog).getByTestId("default-remote-control-toggle").getAttribute("aria-checked")
    ).toBe("true");
  });

  it("关闭「新建会话默认允许远程接管」并保存后更新设置并在重新打开时保持关闭 (#210)", async () => {
    const updateSettingsSpy = vi.fn(async (patch: Record<string, unknown>) => {
      const prev = useHarnessStore.getState().settings!;
      const next = {
        ...prev,
        ...patch,
        worktreePreferences: {
          ...prev.worktreePreferences,
          ...((patch.worktreePreferences as Record<string, unknown> | undefined) ?? {})
        }
      } as HarnessSettings;
      useHarnessStore.setState({ settings: next });
      return next;
    });

    useHarnessStore.setState({
      platformBridge: createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
      authStatus: "unauthenticated",
      currentUser: null,
      settings: createTestSettings(),
      executionMode: "local-daemon",
      settingsModalOpen: true,
      updateSettings: updateSettingsSpy as never
    });

    const { rerender } = render(<SettingsModal />);
    const dialog = screen.getByRole("dialog", { name: "设置" });

    fireEvent.click(within(dialog).getByTestId("settings-nav-worktree"));
    const section = within(dialog).getByTestId("settings-worktree-preferences-section");
    const toggle = within(section).getByTestId("default-remote-control-toggle");
    const saveBtn = within(section).getByTestId("save-worktree-preferences-btn") as HTMLButtonElement;

    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(saveBtn.disabled).toBe(true);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(saveBtn.disabled).toBe(false);

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(updateSettingsSpy).toHaveBeenCalledWith({
        worktreePreferences: {
          worktreeBranchPrefix: "th/",
          defaultUseWorktree: false,
          defaultAllowRemoteControl: false
        }
      });
      expect(within(section).getByTestId("worktree-preferences-feedback").textContent).toContain(
        "默认关闭远程接管"
      );
    });
    expect(useHarnessStore.getState().settings?.worktreePreferences?.defaultAllowRemoteControl).toBe(
      false
    );

    // 关闭弹窗后重新打开，开关仍保持关闭
    act(() => {
      useHarnessStore.setState({ settingsModalOpen: false });
    });
    rerender(<SettingsModal />);
    act(() => {
      useHarnessStore.setState({ settingsModalOpen: true });
    });
    rerender(<SettingsModal />);

    const reopenedDialog = screen.getByRole("dialog", { name: "设置" });
    fireEvent.click(within(reopenedDialog).getByTestId("settings-nav-worktree"));
    expect(
      within(reopenedDialog).getByTestId("default-remote-control-toggle").getAttribute("aria-checked")
    ).toBe("false");
  });

  it("omits instructional intro copy and density tool-call descriptions in appearance settings (#400)", () => {
    useHarnessStore.setState({
      platformBridge: createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
      authStatus: "unauthenticated",
      currentUser: null,
      settings: createTestSettings(),
      settingsModalOpen: true,
      settingsFocusSection: "appearance"
    });

    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    expect(dialog.textContent).not.toContain("设置界面外观、对话信息密度");
    expect(dialog.textContent).not.toContain("精简工具调用详情");
    expect(dialog.textContent).not.toContain("保留常用操作和结果详情");
    expect(dialog.textContent).not.toContain("完整展示推理轨迹与原始参数");
    expect(within(dialog).getByTestId("view-density-option-summary").textContent?.trim()).toBe("摘要");
    expect(within(dialog).getByTestId("view-density-option-normal").textContent?.trim()).toBe("标准");
    expect(within(dialog).getByTestId("view-density-option-verbose").textContent?.trim()).toBe("详细");
  });

  it("设置搜索无结果时不显示「可尝试搜索」建议词，仅保留空态提示与返回按钮 (#493)", () => {
    useHarnessStore.setState({
      platformBridge: createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
      authStatus: "unauthenticated",
      currentUser: null,
      executionMode: "local-daemon",
      settings: createTestSettings(),
      settingsModalOpen: true,
      refreshCustomizeAssets: vi.fn(async () => {})
    });

    const { rerender } = render(<SettingsModal />);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    const searchInput = within(dialog).getByTestId("settings-search-input") as HTMLInputElement;

    fireEvent.change(searchInput, { target: { value: "不存在的设置项xyz" } });
    const emptyBox = within(dialog).getByTestId("settings-search-empty");
    expect(emptyBox.textContent).toBe("未找到与“不存在的设置项xyz”相关的设置项返回设置分类");
    expect(emptyBox.textContent).not.toContain("可尝试搜索");
    expect(within(emptyBox).getByRole("button", { name: "返回设置分类" })).toBeTruthy();

    // 云端模式下同样保持安静空态，不展示建议搜索词
    act(() => {
      useHarnessStore.setState({ executionMode: "cloud", authStatus: "authenticated" });
    });
    rerender(<SettingsModal />);
    const cloudEmptyBox = within(dialog).getByTestId("settings-search-empty");
    expect(cloudEmptyBox.textContent).toBe("未找到与“不存在的设置项xyz”相关的设置项返回设置分类");
    expect(cloudEmptyBox.textContent).not.toContain("可尝试搜索");

    // 点击「返回设置分类」清空搜索并恢复设置内容
    fireEvent.click(within(cloudEmptyBox).getByRole("button", { name: "返回设置分类" }));
    expect(searchInput.value).toBe("");
    expect(within(dialog).queryByTestId("settings-search-results")).toBeNull();

    // 命中设置项时结果列表保持正常
    fireEvent.change(searchInput, { target: { value: "主题" } });
    expect(within(dialog).getByTestId("settings-search-hit-appearance-theme")).toBeTruthy();
  });
});
