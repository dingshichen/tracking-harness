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
import {
  type CloudSessionSpaceRuntimeDetail,
  type CloudSessionSpaceSummary,
  type ControlProviderSummary,
  type WebToolProviderSummary
} from "@tracking-harness/protocol";
import { resolveDefaultAdminControlCenterUrl, savePersistedAdminSession } from "../api/admin-client.js";
import { App } from "../App.js";
import { OverviewView } from "../components/OverviewView.js";
import { now, makeTokens, makeMockAdminClient, registerAdminCleanup } from "./helpers/admin-test-helpers.js";

registerAdminCleanup();

describe("apps/admin web tools, runtime & overview", () => {
  it("displays local-process DB path, hides redundant archive and confirms delete (#246)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-91"
    });

    const cloudSessionActionSpy = vi.fn(async () => ({ ok: true }));

    const spLocal: CloudSessionSpaceSummary = {
      sessionId: "sess-space-local-1",
      orgId: "org-1",
      ownerUserId: "u-member",
      ownerEmail: "member@acme.dev",
      ownerDisplayName: "Carl Member",
      title: "Local Process Session Space",
      sessionStatus: "idle",
      spaceId: "csp_sess-space-local-1",
      spaceStatus: "running",
      sandboxImage: "local-process",
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now
    };

    const runtimeLocal: CloudSessionSpaceRuntimeDetail = {
      space: spLocal,
      health: { ok: true, mode: "local", vncAvailable: false },
      sessions: [
        {
          id: "sess-active-1",
          title: "Active Work",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/tmp/sp-local-1",
          lastSeq: 12,
          isArchived: false,
          createdAt: now,
          updatedAt: now
        },
        {
          id: "sess-archived-2",
          title: "Archived Work",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/tmp/sp-local-1",
          lastSeq: 4,
          isArchived: true,
          createdAt: now,
          updatedAt: now
        }
      ],
      storageStats: {
        workspaceBytes: 128000,
        dataBytes: 98304,
        dbBytes: 65536,
        browserProfileBytes: 0,
        memoriesBytes: 512,
        skillsBytes: 1024,
        fileCount: 7,
        dbPath: ".tracking-harness/harness.db",
        collectedAt: now
      },
      routines: [
        {
          id: "rtn-runtime-daily",
          name: "Daily Morning Check",
          prompt: "Check repository health",
          scheduleCron: "0 9 * * *",
          webhookEnabled: false,
          enabled: true,
          workspaceId: "sess-space-local-1",
          lastStatus: "idle"
        }
      ]
    };

    const mockClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listSessionSpaces: vi.fn(async () => [spLocal]),
      getSessionSpaceRuntimeDetail: vi.fn(async () => runtimeLocal),
      cloudSessionAction: cloudSessionActionSpy
    });

    render(<App initialClient={mockClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    const nav = screen.getByLabelText("中控台导航");
    fireEvent.click(within(nav).getByText("运行数据巡检"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-runtime-view")).toBeTruthy();
    });

    // 1) local-process 模式路径与非零存储指标及例行任务时区标注
    expect(await screen.findByTestId("runtime-db-path")).toBeTruthy();
    expect(screen.getByTestId("runtime-db-path").textContent).toBe(".tracking-harness/harness.db");
    expect(screen.getByTestId("runtime-db-bytes").textContent).toBe("64.0 KB");
    expect(screen.getByTestId("runtime-counts").textContent).toBe("2 / 7");
    expect(
      within(screen.getByTestId("admin-routine-item-rtn-runtime-daily")).getByText(
        "0 9 * * *（北京时间）"
      )
    ).toBeTruthy();

    // 2) 会话行操作收敛进「更多」菜单，已归档会话不再重复显示「归档会话」(#246 #659)
    const activeRow = screen.getByTestId("runtime-session-row-sess-active-1");
    const archivedRow = screen.getByTestId("runtime-session-row-sess-archived-2");
    fireEvent.click(within(activeRow).getByTestId("runtime-session-more-sess-active-1"));
    expect(await screen.findByRole("menuitem", { name: "归档会话 Active Work" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.click(within(archivedRow).getByTestId("runtime-session-more-sess-archived-2"));
    expect(screen.queryByRole("menuitem", { name: /归档会话/ })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });

    // 3) 删除会话必须经过明确二次确认弹窗，并传入行级 sessionId (#246 #659)
    fireEvent.click(within(activeRow).getByTestId("runtime-session-more-sess-active-1"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除会话 Active Work" }));
    expect(cloudSessionActionSpy).not.toHaveBeenCalled();
    const confirmModal = await screen.findByTestId("runtime-confirm-modal");
    expect(confirmModal).toBeTruthy();

    // 取消后关闭弹窗，不执行删除
    fireEvent.click(within(confirmModal).getByRole("button", { name: "取消" }));
    expect(screen.queryByTestId("runtime-confirm-modal")).toBeNull();
    expect(cloudSessionActionSpy).not.toHaveBeenCalled();

    // 再次点击删除并确认，才发起删除请求（传入行级 sess-active-1）
    fireEvent.click(within(activeRow).getByTestId("runtime-session-more-sess-active-1"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除会话 Active Work" }));
    const confirmModal2 = await screen.findByTestId("runtime-confirm-modal");
    fireEvent.click(within(confirmModal2).getByRole("button", { name: "确认删除会话 Active Work" }));
    await waitFor(() => {
      expect(cloudSessionActionSpy).toHaveBeenCalledWith("sess-active-1", "delete");
    });
  });

  it("renders WebToolsView for org_admin and hides write actions for auditor", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-web-tools"
    });
    const wtpItem: WebToolProviderSummary = {
      id: "wtp-ds-1",
      orgId: "org-1",
      name: "DeepSeek 官方联网搜索",
      type: "deepseek",
      baseUrl: "https://api.deepseek.com",
      credentialSource: "direct",
      linkedLlmProviderId: null,
      linkedLlmProviderName: null,
      apiKeyMasked: "sk-d...9999",
      apiKeyEnv: null,
      hasApiKey: true,
      extraConfig: {},
      enabled: true,
      remark: null,
      lastCheckedAt: now,
      lastCheckStatus: "ok",
      lastCheckLatencyMs: 95,
      createdAt: now,
      updatedAt: now
    };
    const updateCfgSpy = vi.fn(async (patch) => ({
      enabled: true,
      searchEnabled: true,
      fetchEnabled: true,
      defaultSearchProviderId: "wtp-ds-1",
      defaultFetchProviderId: "wtp-ds-1",
      fallbackSearchProviderIds: [],
      fallbackFetchProviderIds: [],
      defaultSearchCount: 10,
      defaultLocalization: "",
      maxFetchContentChars: 40000,
      timeoutMs: 20000,
      allowDomainPatterns: [],
      denyDomainPatterns: [],
      ...patch
    }));

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listWebToolProviders: vi.fn(async () => [wtpItem]),
      updateWebToolsConfig: updateCfgSpy
    });
    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    await screen.findByTestId("web-tools-view");
    expect(screen.getByText("DeepSeek 官方联网搜索")).toBeTruthy();
    expect(screen.getByTestId("add-web-tool-provider-btn")).toBeTruthy();

    // 勾选总开关并保存
    const enableCheckbox = screen.getByLabelText(/启用组织联网工具/);
    fireEvent.click(enableCheckbox);
    fireEvent.click(screen.getByTestId("save-web-tools-config-btn"));
    await waitFor(() => {
      expect(updateCfgSpy).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
    });

    // 切换为 auditor：导航可见，但所有写按钮隐藏
    cleanup();
    window.history.replaceState({}, "", "/");
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-web-tools"
    });
    const auditorClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      listWebToolProviders: vi.fn(async () => [wtpItem])
    });
    render(<App initialClient={auditorClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    await screen.findByTestId("web-tools-view");
    expect(screen.queryByTestId("add-web-tool-provider-btn")).toBeNull();
    expect(screen.queryByTestId("save-web-tools-config-btn")).toBeNull();
  });

  it("uses defined surface tokens, supports Escape/IME form closing with title, and sets default cursor on WebToolsView for auditor (#154)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-154-web-tools"
    });

    const primaryProvider: WebToolProviderSummary = {
      id: "wtp-ds-1",
      orgId: "org-1",
      name: "DeepSeek 官方联网搜索",
      type: "deepseek",
      baseUrl: "https://api.deepseek.com",
      credentialSource: "direct",
      linkedLlmProviderId: null,
      linkedLlmProviderName: null,
      apiKeyMasked: "sk-d...1111",
      apiKeyEnv: null,
      hasApiKey: true,
      extraConfig: {},
      enabled: true,
      remark: null,
      lastCheckedAt: now,
      lastCheckStatus: "ok",
      lastCheckLatencyMs: 90,
      createdAt: now,
      updatedAt: now
    };
    const backupProvider: WebToolProviderSummary = {
      ...primaryProvider,
      id: "wtp-ds-2",
      name: "DeepSeek 备用节点",
      apiKeyMasked: "sk-d...2222"
    };

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      getWebToolsConfig: vi.fn(async () => ({
        enabled: true,
        searchEnabled: true,
        fetchEnabled: true,
        defaultSearchProviderId: "wtp-ds-1",
        defaultFetchProviderId: "wtp-ds-1",
        fallbackSearchProviderIds: [],
        fallbackFetchProviderIds: [],
        defaultSearchCount: 10,
        defaultLocalization: "",
        maxFetchContentChars: 40000,
        timeoutMs: 20000,
        allowDomainPatterns: [],
        denyDomainPatterns: []
      })),
      listWebToolProviders: vi.fn(async () => [primaryProvider, backupProvider])
    });

    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    const view = await screen.findByTestId("web-tools-view");
    await screen.findByTestId("web-tool-provider-row-wtp-ds-1");

    // 1. 全视图不得残留未定义的 --bg-surface，且各控件绑定正确表面令牌
    expect(view.innerHTML).not.toContain("--bg-surface");

    const defaultSearchSelect = within(view).getByLabelText("默认搜索供应商") as HTMLSelectElement;
    const defaultFetchSelect = within(view).getByLabelText("默认抓取供应商") as HTMLSelectElement;
    expect(defaultSearchSelect.classList).toContain("bg-composer");
    expect(defaultFetchSelect.classList).toContain("bg-composer");
    expect(defaultSearchSelect.style.backgroundColor).toBe("");
    expect(defaultFetchSelect.style.backgroundColor).toBe("");

    const fallbackChips = within(view)
      .getAllByText("DeepSeek 备用节点")
      .map((el) => el.closest('button[role="checkbox"]'))
      .filter((el): el is HTMLButtonElement => Boolean(el));
    expect(fallbackChips).toHaveLength(2);
    for (const chip of fallbackChips) {
      expect(chip.classList).toContain("bg-composer");
      expect(chip.style.backgroundColor).toBe("");
      expect(chip.className).toContain("cursor-pointer");
    }
    // 全视图不再残留原生 checkbox (#562)
    expect(view.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);

    // 展开高级参数分区后核对 6 项输入均绑定 bg-composer 表面令牌 (#557)
    const advancedToggle = within(view).getByTestId("web-tools-advanced-toggle");
    expect(advancedToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(advancedToggle);
    expect(advancedToggle.getAttribute("aria-expanded")).toBe("true");
    for (const labelRe of [
      /默认返回条数/,
      /默认本地化地区\/IP/,
      /单页最大返回字符数/,
      /请求超时（毫秒）/,
      /允许抓取域名白名单/,
      /禁止抓取域名黑名单/
    ]) {
      const inputEl = within(view).getByLabelText(labelRe) as HTMLInputElement;
      expect(inputEl.classList).toContain("bg-composer");
      expect(inputEl.style.backgroundColor).toBe("");
    }

    const rowEl = within(view).getByTestId("web-tool-provider-row-wtp-ds-1");
    expect(rowEl.classList).toContain("bg-sidebar");
    expect(rowEl.style.backgroundColor).toBe("");
    // 时间区间切换使用统一 SegmentedControl (#562 #569)
    const rangeSegmented = within(view).getByTestId("web-tools-range-segmented");
    expect(rangeSegmented.classList).toContain("bg-sidebar");
    const todayBtn = within(rangeSegmented).getByRole("button", { name: "今日" });
    expect(todayBtn.style.backgroundColor).toBe("");
    const sevenDaysBtn = within(rangeSegmented).getByRole("button", { name: "近 7 天" });
    expect(sevenDaysBtn.style.backgroundColor).toBe("");

    // 2. 新增与编辑表单迁移至 AdminModal，支持 IME 保护与 Escape 关闭 (#628)
    const addBtn = within(view).getByTestId("add-web-tool-provider-btn");
    fireEvent.click(addBtn);

    const providerModal = screen.getByTestId("web-tool-provider-modal");
    const providerForm = within(providerModal).getByTestId("web-tool-provider-form");
    expect(within(providerModal).getByText("添加联网供应商")).toBeTruthy();

    // IME 组字期间按 Escape 不得关闭弹窗
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(screen.queryByTestId("web-tool-provider-form")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("web-tool-provider-form")).toBeNull();
    });

    // 通过行内「更多」菜单进入编辑态后按 Escape 关闭并重置编辑上下文
    const rowEl154 = within(view).getByTestId("web-tool-provider-row-wtp-ds-1");
    fireEvent.click(within(rowEl154).getByRole("button", { name: "更多操作 DeepSeek 官方联网搜索" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
    expect(screen.getByText("编辑联网供应商")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("web-tool-provider-form")).toBeNull();
    });
    fireEvent.click(addBtn);
    expect(screen.getByText("添加联网供应商")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("web-tool-provider-form")).toBeNull();
    });

    // 管理员态 3 个策略开关保持 cursor-pointer (#552 使用 Switch 原语)
    for (const testId of ["web-tools-enabled-toggle", "web-tools-search-toggle", "web-tools-fetch-toggle"]) {
      const cardEl = within(view).getByTestId(testId);
      const sw = within(cardEl).getByRole("switch") as HTMLButtonElement;
      expect(sw.disabled).toBe(false);
      expect(cardEl.className).toContain("cursor-pointer");
      expect(cardEl.className).not.toContain("cursor-default");
      expect(cardEl.className).not.toContain("opacity-75");
    }

    // 3. auditor 只读模式下 3 个开关与回退芯片切换为 cursor-default opacity-75 且写操作不可见
    cleanup();
    window.history.replaceState({}, "", "/");
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-154-web-tools"
    });
    const auditorClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      getWebToolsConfig: vi.fn(async () => ({
        enabled: true,
        searchEnabled: true,
        fetchEnabled: true,
        defaultSearchProviderId: "wtp-ds-1",
        defaultFetchProviderId: "wtp-ds-1",
        fallbackSearchProviderIds: [],
        fallbackFetchProviderIds: [],
        defaultSearchCount: 10,
        defaultLocalization: "",
        maxFetchContentChars: 40000,
        timeoutMs: 20000,
        allowDomainPatterns: [],
        denyDomainPatterns: []
      })),
      listWebToolProviders: vi.fn(async () => [primaryProvider, backupProvider])
    });

    render(<App initialClient={auditorClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    const auditorView = await screen.findByTestId("web-tools-view");
    await screen.findByTestId("web-tool-provider-row-wtp-ds-1");
    expect(auditorView.innerHTML).not.toContain("--bg-surface");

    for (const testId of ["web-tools-enabled-toggle", "web-tools-search-toggle", "web-tools-fetch-toggle"]) {
      const cardEl = within(auditorView).getByTestId(testId);
      const sw = within(cardEl).getByRole("switch") as HTMLButtonElement;
      expect(sw.disabled).toBe(true);
      expect(cardEl.className).toContain("cursor-default");
      expect(cardEl.className).toContain("opacity-75");
      expect(cardEl.className).not.toContain("cursor-pointer");
    }

    const auditorFallbackChips = within(auditorView)
      .getAllByText("DeepSeek 备用节点")
      .map((el) => el.closest('button[role="checkbox"]'))
      .filter((el): el is HTMLButtonElement => Boolean(el));
    expect(auditorFallbackChips).toHaveLength(2);
    for (const chip of auditorFallbackChips) {
      expect(chip.className).toContain("cursor-default");
      expect(chip.className).toContain("opacity-75");
      expect(chip.className).not.toContain("cursor-pointer");
    }

    expect(within(auditorView).queryByTestId("add-web-tool-provider-btn")).toBeNull();
    expect(within(auditorView).queryByTestId("save-web-tools-config-btn")).toBeNull();
  });

  it("handles WebToolsView disabled sub-toggles, policy status bar, credential labels, collapse button guard, action notices and auditor empty state (#161)", async () => {
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-admin-161-web-tools"
    });

    const deepseekLlmProvider: ControlProviderSummary = {
      id: "prov-ds-llm-1",
      orgId: "org-1",
      ownerUserId: null,
      scope: "org",
      name: "组织 DeepSeek 主线路",
      type: "deepseek",
      baseUrl: "https://api.deepseek.com",
      apiKeyMasked: "sk-ds****8899",
      hasApiKey: true,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };

    const webToolStore: WebToolProviderSummary[] = [];
    let currentConfig = {
      enabled: false,
      searchEnabled: true,
      fetchEnabled: true,
      defaultSearchProviderId: null as string | null,
      defaultFetchProviderId: null as string | null,
      fallbackSearchProviderIds: [] as string[],
      fallbackFetchProviderIds: [] as string[],
      defaultSearchCount: 10,
      defaultLocalization: "",
      maxFetchContentChars: 40000,
      timeoutMs: 20000,
      allowDomainPatterns: [] as string[],
      denyDomainPatterns: [] as string[]
    };

    const updateCfgSpy = vi.fn(async (patch) => {
      currentConfig = { ...currentConfig, ...patch };
      return { ...currentConfig };
    });

    const createWebToolSpy = vi.fn(async (input) => {
      const created: WebToolProviderSummary = {
        id: "wtp-161",
        orgId: "org-1",
        name: input.name,
        type: input.type,
        baseUrl: input.baseUrl ?? "https://api.deepseek.com",
        credentialSource: input.credentialSource ?? "direct",
        linkedLlmProviderId: input.linkedLlmProviderId ?? null,
        linkedLlmProviderName:
          input.credentialSource === "linked_llm_provider" ? "组织 DeepSeek 主线路" : null,
        apiKeyMasked: input.credentialSource === "direct" ? "sk-wt****1610" : null,
        apiKeyEnv: input.apiKeyEnv ?? null,
        hasApiKey: true,
        extraConfig: {},
        enabled: input.enabled ?? true,
        remark: input.remark ?? null,
        lastCheckedAt: null,
        lastCheckStatus: null,
        lastCheckLatencyMs: null,
        createdAt: now,
        updatedAt: now
      };
      webToolStore.push(created);
      return created;
    });

    const updateWebToolSpy = vi.fn(async (id, patch) => {
      const idx = webToolStore.findIndex((item) => item.id === id);
      const updated: WebToolProviderSummary = {
        ...webToolStore[idx]!,
        ...patch,
        name: patch.name ?? webToolStore[idx]!.name,
        enabled: patch.enabled ?? webToolStore[idx]!.enabled,
        updatedAt: now
      };
      webToolStore[idx] = updated;
      return updated;
    });

    const deleteWebToolSpy = vi.fn(async (id) => {
      const idx = webToolStore.findIndex((item) => item.id === id);
      if (idx >= 0) webToolStore.splice(idx, 1);
      return { deleted: true };
    });

    const adminClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("org_admin")),
      listProviders: vi.fn(async () => [deepseekLlmProvider]),
      getWebToolsConfig: vi.fn(async () => ({ ...currentConfig })),
      updateWebToolsConfig: updateCfgSpy,
      listWebToolProviders: vi.fn(async () => [...webToolStore]),
      createWebToolProvider: createWebToolSpy,
      updateWebToolProvider: updateWebToolSpy,
      deleteWebToolProvider: deleteWebToolSpy
    });

    render(<App initialClient={adminClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });

    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    const view = await screen.findByTestId("web-tools-view");

    // 1. 总开关关闭时：两个子开关使用 Switch (role="switch")，具备禁用视觉降阶（opacity-60 + cursor-not-allowed）与提示 (#552)
    const searchToggleCard = await within(view).findByTestId("web-tools-search-toggle");
    const fetchToggleCard = within(view).getByTestId("web-tools-fetch-toggle");
    const searchSwitch = within(searchToggleCard).getByRole("switch", { name: "开放网页搜索" }) as HTMLButtonElement;
    const fetchSwitch = within(fetchToggleCard).getByRole("switch", { name: "开放网页抓取" }) as HTMLButtonElement;
    expect(searchSwitch.disabled).toBe(true);
    expect(fetchSwitch.disabled).toBe(true);
    expect(searchToggleCard.className).toContain("opacity-60");
    expect(searchToggleCard.className).toContain("cursor-not-allowed");
    expect(fetchToggleCard.className).toContain("opacity-60");
    expect(fetchToggleCard.className).toContain("cursor-not-allowed");
    expect(searchToggleCard.textContent).toContain("需先启用组织联网工具");
    expect(fetchToggleCard.textContent).toContain("需先启用组织联网工具");

    // 策略状态栏在正常态保持安静，草稿变更时显示未保存提示
    const statusBar = within(view).getByTestId("web-tools-policy-status-bar");
    expect(within(statusBar).queryByText("已同步")).toBeNull();
    const saveCfgBtn = within(statusBar).getByTestId("save-web-tools-config-btn") as HTMLButtonElement;
    expect(saveCfgBtn.disabled).toBe(true);

    const enableSwitch = within(view).getByRole("switch", { name: "启用组织联网工具" }) as HTMLButtonElement;
    fireEvent.click(enableSwitch);
    expect(searchSwitch.disabled).toBe(false);
    expect(fetchSwitch.disabled).toBe(false);
    expect(searchToggleCard.className).toContain("cursor-pointer");
    expect(searchToggleCard.className).not.toContain("opacity-60");
    expect(searchToggleCard.textContent).not.toContain("需先启用组织联网工具");
    expect(within(statusBar).getByTestId("web-tools-config-unsaved-notice")).toBeTruthy();
    expect(saveCfgBtn.disabled).toBe(false);

    fireEvent.click(within(statusBar).getByTestId("discard-web-tools-config-btn"));
    expect(within(statusBar).queryByTestId("web-tools-config-unsaved-notice")).toBeNull();
    expect(within(statusBar).queryByText("已同步")).toBeNull();
    expect(searchSwitch.disabled).toBe(true);

    fireEvent.click(enableSwitch);
    fireEvent.click(saveCfgBtn);
    await waitFor(() => {
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain("已保存并同步");
      expect(within(statusBar).queryByText("已同步")).toBeNull();
    });

    // 2. 管理员空态中文化且不含 Search & Fetch；点击新增弹出 AdminModal (#628)
    expect(within(view).queryByTestId("web-tool-providers-empty")).toBeNull();

    const toggleFormBtn = within(view).getByTestId("add-web-tool-provider-btn");
    expect(toggleFormBtn.textContent).toContain("新增联网供应商");
    fireEvent.click(toggleFormBtn);

    const modal = screen.getByTestId("web-tool-provider-modal");
    const form = within(modal).getByTestId("web-tool-provider-form");
    expect(form.textContent).not.toContain("Search & Fetch");

    // 3. 三种凭据来源均具可见 <label> 与 aria-label，独立密钥保持 password 且不含白皮书式加密长文
    const linkedSelect = within(form).getByLabelText("关联组织模型供应商") as HTMLButtonElement;
    expect(linkedSelect.getAttribute("data-select-trigger")).toBe("true");
    expect(linkedSelect.getAttribute("aria-haspopup")).toBe("listbox");

    fireEvent.click(within(form).getByRole("button", { name: "服务端环境变量" }));
    const envInput = within(form).getByLabelText("服务端环境变量名") as HTMLInputElement;
    expect(envInput.type).toBe("text");

    fireEvent.click(within(form).getByRole("button", { name: "独立托管密钥" }));
    const apiKeyInput = within(form).getByLabelText(/独立 API Key/) as HTMLInputElement;
    expect(apiKeyInput.type).toBe("password");
    expect(form.textContent).not.toContain("AES-256-GCM");

    fireEvent.change(apiKeyInput, { target: { value: "sk-secret-web-161" } });
    fireEvent.click(within(form).getByRole("button", { name: "确认添加" }));

    await waitFor(() => {
      const viewport = screen.getByTestId("admin-toast-viewport");
      expect(viewport.textContent).toContain("已添加联网供应商「DeepSeek 官方联网搜索」");
    });

    // 关闭操作成功提示条
    for (const closeBtn of screen.getAllByRole("button", { name: "关闭通知" })) {
      fireEvent.click(closeBtn);
    }
    expect(screen.queryByTestId("admin-toast-viewport")).toBeNull();

    // 4. 行内操作收敛至「测速 + 更多 ⋯」菜单；编辑/启停/删除均从右下角弹出通知 (#628)
    const rowInitial = await within(view).findByTestId("web-tool-provider-row-wtp-161");
    fireEvent.click(within(rowInitial).getByRole("button", { name: "更多操作 DeepSeek 官方联网搜索" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
    const editModal = screen.getByTestId("web-tool-provider-modal");
    const editForm = within(editModal).getByTestId("web-tool-provider-form");
    expect(within(editModal).getByText("编辑联网供应商")).toBeTruthy();

    const nameInput = within(editForm).getByLabelText("展示名称") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "DeepSeek 主线路" } });
    fireEvent.click(within(editForm).getByRole("button", { name: "保存修改" }));

    await waitFor(() => {
      expect(updateWebToolSpy).toHaveBeenCalled();
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
        "已更新联网供应商「DeepSeek 主线路」"
      );
    });

    const row = await within(view).findByTestId("web-tool-provider-row-wtp-161");
    fireEvent.click(within(row).getByRole("button", { name: "更多操作 DeepSeek 主线路" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "停用" }));
    await waitFor(() => {
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
        "已停用联网供应商「DeepSeek 主线路」"
      );
    });

    fireEvent.click(within(row).getByRole("button", { name: "更多操作 DeepSeek 主线路" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    fireEvent.click(within(row).getByRole("button", { name: "确认删除 DeepSeek 主线路" }));
    await waitFor(() => {
      expect(deleteWebToolSpy).toHaveBeenCalledWith("wtp-161");
      expect(screen.getByTestId("admin-toast-viewport").textContent).toContain(
        "已删除联网供应商「DeepSeek 主线路」"
      );
    });

    // 5. auditor 只读角色在列表为空时仅见只读引导文案，不含操作按钮与 Search & Fetch
    cleanup();
    window.history.replaceState({}, "", "/");
    savePersistedAdminSession({
      controlCenterUrl: resolveDefaultAdminControlCenterUrl(),
      refreshToken: "rt-auditor-161-web-tools"
    });
    const auditorClient = makeMockAdminClient({
      refreshWithToken: vi.fn(async () => makeTokens("auditor")),
      getWebToolsConfig: vi.fn(async () => ({
        ...currentConfig,
        enabled: false
      })),
      listWebToolProviders: vi.fn(async () => [])
    });

    render(<App initialClient={auditorClient} />);
    await waitFor(() => {
      expect(screen.getByTestId("admin-overview-view")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByLabelText("中控台导航")).getByText("联网工具"));
    const auditorView = await screen.findByTestId("web-tools-view");

    expect(within(auditorView).queryByTestId("web-tool-providers-empty")).toBeNull();
    expect(within(auditorView).queryByTestId("add-web-tool-provider-btn")).toBeNull();
    expect(within(auditorView).queryByTestId("save-web-tools-config-btn")).toBeNull();
    expect(within(auditorView).queryByTestId("web-tools-policy-status-bar")).toBeNull();

    for (const testId of ["web-tools-enabled-toggle", "web-tools-search-toggle", "web-tools-fetch-toggle"]) {
      const cardEl = within(auditorView).getByTestId(testId);
      const sw = within(cardEl).getByRole("switch") as HTMLButtonElement;
      expect(sw.disabled).toBe(true);
      expect(cardEl.className).toContain("cursor-default");
    }
  });

  it("keeps the overview quiet without data and shows model calls without protocols and quota warnings after refresh (#394, #450)", async () => {
    const overview = await makeMockAdminClient().getOverview();
    const getOverview = vi.fn(async () => ({ ...overview, errorSessionSpaces: 2 }))
      .mockResolvedValueOnce({ ...overview, modelHealth: [], quotaWarnings: [] });
    render(<OverviewView client={makeMockAdminClient({ getOverview })} />);

    expect(await screen.findByText("今日模型调用")).toBeTruthy();
    expect(screen.queryByText("模型网关健康度")).toBeNull();
    expect(screen.getByText("3 / 8")).toBeTruthy();
    expect(screen.queryByText(/异常空间:\s*0/)).toBeNull();
    expect(screen.queryByText("暂无模型调用记录")).toBeNull();
    expect(screen.queryByText(/仅展示调用过组织托管模型/)).toBeNull();
    expect(screen.getByTestId("admin-overview-model-health-empty")).toBeTruthy();
    expect(screen.getByText("配额使用预警")).toBeTruthy();
    expect(screen.queryByText("当前无高水位配额预警")).toBeNull();
    expect(screen.queryByText(/达到或接近上限/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText("异常空间: 2")).toBeTruthy();
    const calls = within(screen.getByRole("table"));
    expect(calls.getAllByRole("columnheader").map((header) => header.textContent))
      .toEqual(["模型", "请求/错误", "成功率", "均耗"]);
    expect(calls.getAllByRole("cell").map((cell) => cell.textContent))
      .toEqual(["GPT-4o Enterprise", "18 / 0", "100.0%", "620 ms"]);
    expect(screen.getByText("Acme Corp")).toBeTruthy();
    expect(screen.getByText("（组织 · 每月）")).toBeTruthy();
    expect(screen.getByText("85%")).toBeTruthy();
    expect(screen.queryByText(/达到或接近上限/)).toBeNull();
    expect(getOverview).toHaveBeenCalledTimes(2);
  });
});
