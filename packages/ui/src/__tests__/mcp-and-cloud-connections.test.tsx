// @vitest-environment happy-dom
import path from "node:path";
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
  within
} from "@testing-library/react";
import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import type { HarnessSettings, SkillSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { RightInspector } from "../components/RightInspector.js";
import { BotGroupRightPanel } from "../components/BotGroupRightPanel.js";
import { SettingsModal } from "../components/Modals.js";
import { SettingsMcpSection, SettingsPluginsSection } from "../components/SettingsMcpPluginsSections.js";
import { searchSettings } from "../components/settings/settings-registry.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { ControlCenterClient } from "../client/control-center-client.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import { selectCustomSelectOption, REAL_INIT, registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("packages/ui MCP Connectors 全链路配置与空态引导 (#53)", () => {
  const realClient = useHarnessStore.getState().client;

  function createStatefulSettingsClient(initial?: Partial<HarnessSettings>) {
    let serverSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: [],
      ...initial
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "settings.get") {
        return serverSettings;
      }
      if (method === "settings.update") {
        serverSettings = { ...serverSettings, ...(params as Partial<HarnessSettings>) };
        return serverSettings;
      }
      if (method === "mcp.toggle") {
        const p = params as { id: string; enabled: boolean };
        serverSettings = {
          ...serverSettings,
          mcpServers: serverSettings.mcpServers.map((s) =>
            s.id === p.id ? { ...s, enabled: p.enabled } : s
          )
        };
        return serverSettings.mcpServers.find((s) => s.id === p.id);
      }
      return {};
    });

    const fakeClient = {
      call,
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
    };

    return {
      fakeClient,
      call,
      getServerSettings: () => serverSettings
    };
  }

  afterEach(async () => {
    cleanup();
    await new Promise((r) => setTimeout(r, 0));
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      activeSessionId: null,
      settings: null,
      settingsModalOpen: false,
      settingsFocusSection: null,
      leftSidebarOpen: true,
      rightInspectorOpen: true
    });
    vi.restoreAllMocks();
  });

  it("右侧栏与 + 菜单空态入口均可一步直达 Settings MCP Connectors 表单并聚焦输入框", async () => {
    const { fakeClient } = createStatefulSettingsClient();
    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      },
      sessions: [],
      activeSessionId: null
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 从右侧检查器 CONNECTORS 空态快捷按钮直达（MCP 连接器板块默认折叠，无 0 角标，展开后仅展示按钮）
    const inspector = screen.getByLabelText("右侧检查器");
    expect(within(inspector).queryByTestId("inspector-mcp-count")).toBeNull();
    const mcpToggle = within(inspector).getByTestId("inspector-mcp-toggle");
    expect(mcpToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(mcpToggle);
    const mcpPanel = within(inspector).getByTestId("inspector-mcp-panel");
    expect(mcpPanel.querySelector(".border-dashed")).toBeNull();
    expect(mcpPanel.textContent).not.toMatch(/暂未配置连接器|请在设置或 \+ 菜单中添加/);
    fireEvent.click(within(inspector).getByRole("button", { name: "在设置中添加 MCP 连接器" }));

    const dialog = await screen.findByRole("dialog", { name: "设置" });
    const nameInput = within(dialog).getByLabelText("MCP 连接器名称");
    expect(nameInput).toBeTruthy();
    expect(document.activeElement).toBe(nameInput);

    // 关闭弹窗，再验证 Composer + -> Connectors > 空态快捷按钮
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭弹窗" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /连接器/ }));
    const connectorsSubmenu = screen.getByTestId("composer-plus-submenu-connectors");
    expect(within(connectorsSubmenu).queryByText("暂未配置 MCP 连接器")).toBeNull();
    fireEvent.click(within(connectorsSubmenu).getByRole("menuitem", { name: "添加连接器" }));

    const reopenedDialog = await screen.findByRole("dialog", { name: "设置" });
    const reopenedNameInput = within(reopenedDialog).getByLabelText("MCP 连接器名称");
    expect(document.activeElement).toBe(reopenedNameInput);
    expect(screen.queryByText("暂未配置 MCP 连接器")).toBeNull();

    // 3. 验证右侧栏 MCP tools 折叠清单空态同样提供跳转按钮（先展开上下文板块）
    fireEvent.click(within(reopenedDialog).getByRole("button", { name: "关闭弹窗" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();
    });
    fireEvent.click(within(inspector).getByTestId("inspector-context-toggle"));
    fireEvent.click(within(inspector).getByRole("button", { name: /MCP 工具/ }));
    const mcpAssetsPanel = document.getElementById("context-assets-mcp")!;
    expect(mcpAssetsPanel.textContent).not.toMatch(/暂无已激活|可在设置或 \+ 菜单中启用/);
    fireEvent.click(within(mcpAssetsPanel).getByRole("button", { name: "前往设置配置 MCP" }));
    expect(await screen.findByRole("dialog", { name: "设置" })).toBeTruthy();
  });

  it("Settings MCP 表单拦截空名称、stdio 缺 command 与非法 http(s) URL，不发送 settings.update", async () => {
    const { fakeClient, call } = createStatefulSettingsClient();
    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      settingsModalOpen: true,
      settingsFocusSection: null,
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    render(<SettingsModal />);
    fireEvent.click(screen.getByTestId("settings-nav-mcp"));
    fireEvent.click(screen.getAllByRole("button", { name: "添加连接器" })[0]!);

    // 空名称拦截，同时确认空环境变量列表不展示自动脱敏讲解 (#501)
    expect(screen.getByText("暂未配置环境变量")).toBeTruthy();
    expect(screen.queryByText(/自动脱敏/)).toBeNull();
    expect(screen.getByRole("button", { name: "添加 MCP 环境变量" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存连接器" }));
    expect(screen.getByTestId("mcp-form-error").textContent).toBe("连接器名称不能为空。");
    expect(call).not.toHaveBeenCalled();

    // stdio 缺 command 拦截
    fireEvent.change(screen.getByLabelText("MCP 连接器名称"), { target: { value: "Context7" } });
    fireEvent.click(screen.getByRole("button", { name: "保存连接器" }));
    expect(screen.getByTestId("mcp-form-error").textContent).toBe(
      "Stdio 传输方式必须填写启动命令。"
    );
    expect(call).not.toHaveBeenCalled();

    // streamable_http 缺 URL / 非 http(s):// 拦截，同时确认空请求头列表不展示自动脱敏讲解 (#501)
    selectCustomSelectOption(screen.getByLabelText("MCP 传输方式"), "streamable_http");
    expect(screen.getByText("暂未配置 HTTP 请求头")).toBeTruthy();
    expect(screen.queryByText(/自动脱敏/)).toBeNull();
    expect(screen.getByRole("button", { name: "添加 MCP 请求头" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存连接器" }));
    expect(screen.getByTestId("mcp-form-error").textContent).toBe(
      "HTTP / SSE 传输方式必须填写服务器 URL。"
    );

    fireEvent.change(screen.getByLabelText("MCP 服务器 URL"), {
      target: { value: "ftp://invalid.local/mcp" }
    });
    fireEvent.click(screen.getByRole("button", { name: "保存连接器" }));
    expect(screen.getByTestId("mcp-form-error").textContent).toBe(
      "服务器 URL 必须以 http:// 或 https:// 开头。"
    );

    fireEvent.change(screen.getByLabelText("MCP 服务器 URL"), {
      target: { value: "https://" }
    });
    fireEvent.click(screen.getByRole("button", { name: "保存连接器" }));
    expect(screen.getByTestId("mcp-form-error").textContent).toBe(
      "请输入有效的 http(s):// URL。"
    );
    expect(call).not.toHaveBeenCalled();
  });

  it("Settings 支持 stdio / streamable_http / sse 增删改启停，并与右侧检查器及 + 菜单实时联动", async () => {
    const { fakeClient, call, getServerSettings } = createStatefulSettingsClient();
    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      settings: getServerSettings(),
      sessions: [
        {
          id: "sess-mcp-1",
          title: "MCP Sync Test",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-mcp-1"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 打开 Settings，切换到 MCP 连接器菜单，添加 stdio MCP Server
    fireEvent.click(screen.getByTitle("设置"));
    const dialog = await screen.findByRole("dialog", { name: "设置" });
    fireEvent.click(within(dialog).getByTestId("settings-nav-mcp"));
    fireEvent.click(within(dialog).getAllByRole("button", { name: "添加连接器" })[0]!);
    const stdioEnvEditor = within(dialog).getByTestId("mcp-env-editor");
    expect(stdioEnvEditor.textContent).toContain("环境变量");
    expect(stdioEnvEditor.textContent).not.toContain("环境变量（env）");

    fireEvent.change(within(dialog).getByLabelText("MCP 连接器名称"), {
      target: { value: "Context7" }
    });
    fireEvent.change(within(dialog).getByLabelText("MCP 描述"), {
      target: { value: "Docs lookup MCP" }
    });
    fireEvent.change(within(dialog).getByLabelText("MCP 启动命令"), {
      target: { value: "npx" }
    });
    fireEvent.change(within(dialog).getByLabelText("MCP 启动参数"), {
      target: { value: '-y @upstash/context7-mcp --root "D:\\My Docs"' }
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存连接器" }));

    await waitFor(() => {
      expect(getServerSettings().mcpServers).toHaveLength(1);
    });
    expect(getServerSettings().mcpServers[0]).toMatchObject({
      id: "context7",
      name: "Context7",
      description: "Docs lookup MCP",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp", "--root", "D:\\My Docs"],
      enabled: true
    });

    // 2. 再添加一个 streamable_http MCP Server，然后编辑为 sse
    fireEvent.click(within(dialog).getAllByRole("button", { name: "添加连接器" })[0]!);
    fireEvent.change(within(dialog).getByLabelText("MCP 连接器名称"), {
      target: { value: "Remote Docs" }
    });
    selectCustomSelectOption(within(dialog).getByLabelText("MCP 传输方式"), "streamable_http");
    const httpHeadersEditor = within(dialog).getByTestId("mcp-headers-editor");
    expect(httpHeadersEditor.textContent).toContain("HTTP 请求头");
    expect(httpHeadersEditor.textContent).not.toContain("HTTP 请求头（headers）");
    fireEvent.change(within(dialog).getByLabelText("MCP 服务器 URL"), {
      target: { value: "https://mcp.example.com/mcp" }
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存连接器" }));

    await waitFor(() => {
      expect(getServerSettings().mcpServers).toHaveLength(2);
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "更多操作 Remote Docs" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
    fireEvent.change(within(dialog).getByLabelText("MCP 连接器名称"), {
      target: { value: "Remote Docs SSE" }
    });
    selectCustomSelectOption(within(dialog).getByLabelText("MCP 传输方式"), "sse");
    fireEvent.change(within(dialog).getByLabelText("MCP 服务器 URL"), {
      target: { value: "https://mcp.example.com/sse" }
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "更新连接器" }));

    await waitFor(() => {
      const edited = getServerSettings().mcpServers.find((s) => s.id === "remote-docs");
      expect(edited?.name).toBe("Remote Docs SSE");
      expect(edited?.transport).toBe("sse");
      expect(edited?.url).toBe("https://mcp.example.com/sse");
    });

    // 关闭 Settings，验证右侧检查器与 + 菜单实时同步并支持一键启停
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭弹窗" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();
    });

    const inspector = screen.getByLabelText("右侧检查器");
    fireEvent.click(within(inspector).getByTestId("inspector-mcp-toggle"));
    const c7InspectorBtn = within(inspector).getByRole("button", { name: "切换连接器 Context7" });
    expect(within(c7InspectorBtn).getByText("已启用")).toBeTruthy();

    // 在右侧检查器停用 Context7
    fireEvent.click(c7InspectorBtn);
    await waitFor(() => {
      expect(within(within(inspector).getByRole("button", { name: "切换连接器 Context7" })).getByText("关闭")).toBeTruthy();
    });
    expect(call).toHaveBeenCalledWith("mcp.toggle", { id: "context7", enabled: false });

    // 打开 + -> Connectors > 子菜单确认同步为已停用，再点击切换回已启用 (#706)
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /连接器/ }));
    const connectorsSubmenu = screen.getByTestId("composer-plus-submenu-connectors");
    const c7MenuBtn = within(connectorsSubmenu).getByRole("menuitemcheckbox", {
      name: "切换连接器 Context7"
    });
    expect(c7MenuBtn.getAttribute("aria-checked")).toBe("false");
    expect(within(c7MenuBtn).getByText("已停用")).toBeTruthy();
    fireEvent.click(c7MenuBtn);

    await waitFor(() => {
      const updatedMenuBtn = within(
        screen.getByTestId("composer-plus-submenu-connectors")
      ).getByRole("menuitemcheckbox", {
        name: "切换连接器 Context7"
      });
      expect(updatedMenuBtn.getAttribute("aria-checked")).toBe("true");
      expect(within(updatedMenuBtn).getByText("已启用")).toBeTruthy();
      expect(
        within(within(inspector).getByRole("button", { name: "切换连接器 Context7" })).getByText(
          "已启用"
        )
      ).toBeTruthy();
    });

    // 从 + -> Connectors > 点击 Manage Connectors in Settings 删除连接器并还原空态
    fireEvent.click(
      within(screen.getByTestId("composer-plus-submenu-connectors")).getByRole("menuitem", {
        name: "前往设置管理连接器"
      })
    );
    const reopened = await screen.findByRole("dialog", { name: "设置" });
    fireEvent.click(within(reopened).getByRole("button", { name: "更多操作 Context7" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    fireEvent.click(within(reopened).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(getServerSettings().mcpServers).toHaveLength(1);
    });
    fireEvent.click(within(reopened).getByRole("button", { name: "更多操作 Remote Docs SSE" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    fireEvent.click(within(reopened).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(getServerSettings().mcpServers).toHaveLength(0);
    });

    fireEvent.click(within(reopened).getByRole("button", { name: "关闭弹窗" }));
    await waitFor(() => {
      expect(within(inspector).queryByTestId("inspector-mcp-count")).toBeNull();
      expect(within(inspector).getByRole("button", { name: "在设置中添加 MCP 连接器" })).toBeTruthy();
      expect(within(inspector).queryByText(/暂未配置连接器/)).toBeNull();
    });
  });

  it("保存连接器后在 refreshBaselineContext 挂起期间立即点开编辑，异步收尾不会误关闭或锁死编辑表单", async () => {
    const { fakeClient, call: baseCall, getServerSettings } = createStatefulSettingsClient();
    const sessionGetResolvers: Array<() => void> = [];

    const raceCall = vi.fn(async (method: string, params?: unknown) => {
      if (method === "session.get") {
        await new Promise<void>((resolve) => {
          sessionGetResolvers.push(resolve);
        });
        return {
          session: {
            id: "sess-mcp-race",
            title: "MCP Race",
            status: "idle",
            permissionMode: "auto",
            workspaceRoot: "/repo",
            lastSeq: 0,
            createdAt: "2026-11-23T09:00:00.000Z",
            updatedAt: "2026-11-23T09:00:00.000Z"
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null
        };
      }
      return baseCall(method, params);
    });
    fakeClient.call = raceCall;

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      activeSessionId: "sess-mcp-race",
      messages: [],
      settingsModalOpen: true,
      settingsFocusSection: null,
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    try {
      render(<SettingsModal />);
      const dialog = await screen.findByRole("dialog", { name: "设置" });
      fireEvent.click(within(dialog).getByTestId("settings-nav-mcp"));

      // 1. 新增 Remote Docs，此时 settings.update 先落库触发卡片渲染，而后续 session.get 仍挂起
      fireEvent.click(within(dialog).getAllByRole("button", { name: "添加连接器" })[0]!);
      fireEvent.change(within(dialog).getByLabelText("MCP 连接器名称"), {
        target: { value: "Remote Docs" }
      });
      selectCustomSelectOption(within(dialog).getByLabelText("MCP 传输方式"), "streamable_http");
      fireEvent.change(within(dialog).getByLabelText("MCP 服务器 URL"), {
        target: { value: "https://mcp.example.com/mcp" }
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "保存连接器" }));

      await within(dialog).findByTestId("mcp-item-remote-docs");
      await waitFor(() => {
        expect(sessionGetResolvers).toHaveLength(1);
      });

      // 2. 在上一次保存的 refreshBaselineContext 尚未完成时立即点开 Edit 并修改字段
      fireEvent.click(within(dialog).getByRole("button", { name: "更多操作 Remote Docs" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
      fireEvent.change(within(dialog).getByLabelText("MCP 连接器名称"), {
        target: { value: "Remote Docs SSE" }
      });
      selectCustomSelectOption(within(dialog).getByLabelText("MCP 传输方式"), "sse");
      fireEvent.change(within(dialog).getByLabelText("MCP 服务器 URL"), {
        target: { value: "https://mcp.example.com/sse" }
      });

      // 3. 释放挂起中的 session.get，确认旧提交收尾不会关闭当前编辑表单或置灰 Update 按钮
      await act(async () => {
        sessionGetResolvers.shift()?.();
        await Promise.resolve();
      });

      const nameInput = within(dialog).getByLabelText("MCP 连接器名称") as HTMLInputElement;
      expect(nameInput.value).toBe("Remote Docs SSE");
      const updateBtn = within(dialog).getByRole("button", { name: "更新连接器" }) as HTMLButtonElement;
      expect(updateBtn.disabled).toBe(false);

      // 4. 点击 Update Connector 完成二次保存并释放第二次 session.get
      fireEvent.click(updateBtn);
      await waitFor(() => {
        expect(sessionGetResolvers.length).toBeGreaterThanOrEqual(1);
      });
      await act(async () => {
        while (sessionGetResolvers.length > 0) {
          sessionGetResolvers.shift()?.();
        }
      });

      await waitFor(() => {
        const updated = getServerSettings().mcpServers.find((s) => s.id === "remote-docs");
        expect(updated?.name).toBe("Remote Docs SSE");
        expect(updated?.transport).toBe("sse");
        expect(updated?.url).toBe("https://mcp.example.com/sse");
      });
    } finally {
      useHarnessStore.setState({ activeSessionId: null, messages: [] });
    }
  });

  it("renders project-scoped MCP badges, plaintext rejection alert, local override reset, and refreshes settings on mountFolder (#208)", async () => {
    const projectBase: HarnessSettings["mcpServers"][number] = {
      id: "proj-mcp-208",
      name: "Project Docs",
      transport: "streamable_http",
      url: "https://mcp.project.dev/mcp",
      headers: { Authorization: "Bearer ${PROJECT_MCP_TOKEN}" },
      secretHeaderKeys: ["Authorization"],
      enabled: true,
      toolCount: 0,
      scope: "project",
      hasLocalOverride: false,
      sourcePath: ".tracking-harness/mcp.json"
    };

    const { fakeClient, call } = createStatefulSettingsClient({
      mcpServers: [projectBase],
      workspaceMcpIssues: [
        {
          code: "plaintext_secret_rejected",
          serverId: "proj-leaky",
          serverName: "Leaky Server",
          field: "headers.Authorization",
          message:
            "项目连接器「Leaky Server」的 headers.Authorization 检测到疑似明文凭据，已拒绝加载（请改用 ${环境变量名} 或在本机设置填写）。"
        }
      ]
    });

    const rpcSpy = vi.fn(async (method: string, params?: unknown) => {
      if (method === "workspace.mount") {
        return {
          hostLabel: "This computer",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["/repo-208"],
          activeRoot: "/repo-208",
          vncAvailable: false
        };
      }
      if (method === "workspace.tree") return [];
      if (method === "skills.list") return [];
      if (method === "memories.list") return [];
      if (method === "settings.update") {
        const p = params as Partial<HarnessSettings>;
        const updatedList = (p.mcpServers ?? []).map((srv) => {
          if (srv.id !== "proj-mcp-208") return srv;
          return {
            ...projectBase,
            ...srv,
            scope: "project" as const,
            hasLocalOverride: true
          };
        });
        return call("settings.update", { ...p, mcpServers: updatedList });
      }
      return call(method, params);
    });

    useHarnessStore.setState({
      client: { ...fakeClient, call: rpcSpy } as never,
      connected: true,
      settingsModalOpen: true,
      settingsFocusSection: "mcp"
    });

    await useHarnessStore.getState().mountFolder("/repo-208");
    expect(rpcSpy).toHaveBeenCalledWith("settings.get");

    useHarnessStore.getState().openSettings("mcp");
    await waitFor(() => {
      expect(rpcSpy.mock.calls.filter((c) => c[0] === "settings.get").length).toBeGreaterThanOrEqual(
        2
      );
    });

    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog", { name: "设置" });

    // 1. 渲染项目作用域标签与中文异常说明
    expect(within(dialog).getByTestId("mcp-scope-project-proj-mcp-208").textContent).toBe("项目");
    expect(within(dialog).queryByTestId("mcp-local-override-proj-mcp-208")).toBeNull();
    const issueBanner = within(dialog).getByTestId("workspace-mcp-issues-banner");
    expect(issueBanner.textContent).toContain("headers.Authorization");
    expect(issueBanner.textContent).toContain("检测到疑似明文凭据");

    // 无本机覆盖的项目项不显示删除按钮
    expect(within(dialog).queryByRole("button", { name: "删除连接器 Project Docs" })).toBeNull();

    // 2. 通过「更多操作」菜单编辑并保存本机覆盖后，出现合并的「项目 · 本机覆盖」徽标 (#633)
    fireEvent.click(within(dialog).getByRole("button", { name: "更多操作 Project Docs" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
    fireEvent.change(within(dialog).getByLabelText("MCP 连接器名称"), {
      target: { value: "Project Docs Local" }
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "更新连接器" }));

    await waitFor(() => {
      expect(within(dialog).getByTestId("mcp-scope-project-proj-mcp-208").textContent).toContain(
        "本机覆盖"
      );
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "更多操作 Project Docs Local" }));
    const resetBtn = await screen.findByRole("menuitem", { name: "重置本机覆盖" });
    fireEvent.click(resetBtn);
    fireEvent.click(within(dialog).getByRole("button", { name: "确认重置" }));
    await waitFor(() => {
      expect(rpcSpy).toHaveBeenCalledWith(
        "settings.update",
        expect.objectContaining({ mcpServers: [] })
      );
    });
  });
});

describe("packages/ui MCP 模板目录、env/headers 掩码编辑、连通测试与 Plugins 管理闭环 (#102)", () => {
  const realClient = useHarnessStore.getState().client;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      settingsModalOpen: false,
      settingsFocusSection: null,
      effectiveCatalog: null,
      skills: [],
      executionMode: "local-daemon"
    });
  });

  it("prefills MCP templates, manages masked env/headers KV, tests connections, and updates toolCount live", async () => {
    let serverSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "settings.get") return serverSettings;
      if (method === "settings.update") {
        const patch = params as Partial<HarnessSettings>;
        const nextServers = (patch.mcpServers ?? serverSettings.mcpServers).map((s) => ({
          ...s,
          env: s.env
            ? Object.fromEntries(
                Object.entries(s.env).map(([k, v]) => [
                  k,
                  k.includes("TOKEN") || k.includes("KEY") ? "ghp_••••abcd" : v
                ])
              )
            : undefined
        }));
        serverSettings = { ...serverSettings, ...patch, mcpServers: nextServers };
        return serverSettings;
      }
      if (method === "mcp.test") {
        const payload = params as { id?: string };
        const matchedId = payload.id;
        serverSettings = {
          ...serverSettings,
          mcpServers: serverSettings.mcpServers.map((s) =>
            s.id === matchedId
              ? { ...s, toolCount: 3, lastTestStatus: "ok" as const, lastTestedAt: "2026-11-25T10:00:00.000Z" }
              : s
          )
        };
        return {
          ok: true,
          transport: "stdio" as const,
          toolCount: 3,
          tools: [
            { name: "create_issue", description: "Create issue" },
            { name: "get_pr", description: "Get PR" },
            { name: "search_code", description: "Search code" }
          ],
          latencyMs: 28,
          testedAt: "2026-11-25T10:00:00.000Z"
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        setBaseUrl: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310",
        getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
      } as unknown as typeof realClient,
      connected: true,
      settings: serverSettings,
      skills: [],
      settingsModalOpen: true,
      executionMode: "local-daemon",
      effectiveCatalog: {
        models: [],
        mcpCatalog: [
          {
            id: "org-gh-1",
            orgId: "org-1",
            name: "Org GitHub MCP",
            description: "Organization approved GitHub connector",
            category: "developer",
            transport: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_••••org1" },
            secretEnvKeys: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
            url: null,
            headers: {},
            secretHeaderKeys: [],
            enabled: true,
            createdAt: "2026-11-25T08:00:00.000Z",
            updatedAt: "2026-11-25T08:00:00.000Z"
          }
        ],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["manual", "auto", "plan"],
          systemInstructionsPrefix: "",
          mcpPolicy: {
            allowCustomMcpInSandbox: false,
            allowedTransports: ["stdio", "streamable_http"],
            allowedStdioCommands: ["npx"],
            blockedStdioCommands: ["bash"],
            allowedRemoteHostPatterns: []
          }
        }
      }
    });

    render(<SettingsModal />);
    fireEvent.click(screen.getByTestId("settings-nav-mcp"));

    // 1. 打开模板目录并从组织推荐目录一键预填 (@author ding.shichen)
    fireEvent.click(screen.getByRole("button", { name: "浏览 MCP 模板" }));
    const tplPanel = screen.getByTestId("mcp-templates-panel");
    expect(within(tplPanel).getByTestId("org-mcp-template-org-gh-1")).toBeTruthy();
    expect(within(tplPanel).getByTestId("builtin-mcp-template-tpl-context7")).toBeTruthy();
    fireEvent.click(within(tplPanel).getByRole("button", { name: "使用组织模板 Org GitHub MCP" }));

    expect((screen.getByLabelText("MCP 连接器名称") as HTMLInputElement).value).toBe("Org GitHub MCP");
    expect((screen.getByLabelText("环境变量名 1") as HTMLInputElement).value).toBe("GITHUB_PERSONAL_ACCESS_TOKEN");

    // 2. 填写敏感 env 并追加普通明文 env，验证后者不被误标为 secret；表单内执行实时连通性测试 (@author ding.shichen)
    fireEvent.change(screen.getByLabelText("环境变量值 1"), { target: { value: "ghp_member_secret_abcd" } });
    fireEvent.click(screen.getByRole("button", { name: "添加 MCP 环境变量" }));
    fireEvent.change(screen.getByLabelText("环境变量名 2"), { target: { value: "PUBLIC_MODE" } });
    fireEvent.change(screen.getByLabelText("环境变量值 2"), { target: { value: "debug" } });
    expect((screen.getByLabelText("环境变量值 2") as HTMLInputElement).type).toBe("text");
    fireEvent.click(screen.getByTestId("mcp-test-connection-btn"));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "mcp.test",
        expect.objectContaining({
          server: expect.objectContaining({ name: "Org GitHub MCP" })
        })
      );
      expect(screen.getByTestId("mcp-test-result").textContent).toContain("3 个工具");
    });

    // 3. 保存后编辑连接器，验证服务端掩码回显及用户改写掩码占位时自动清理旧占位符 (@author ding.shichen)
    fireEvent.click(screen.getByRole("button", { name: "保存连接器" }));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-item-org-github-mcp")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "更多操作 Org GitHub MCP" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
    const maskedValInput = screen.getByLabelText("环境变量值 1") as HTMLInputElement;
    expect(maskedValInput.value).toBe("ghp_••••abcd");
    expect((screen.getByLabelText("环境变量值 2") as HTMLInputElement).value).toBe("debug");
    fireEvent.change(maskedValInput, { target: { value: "ghp_••••abcdX" } });
    expect((screen.getByLabelText("环境变量值 1") as HTMLInputElement).value).toBe("X");
    fireEvent.click(within(screen.getByTestId("settings-mcp-section")).getAllByRole("button", { name: "取消" })[0]!);

    // 4. 卡片级快捷测试按钮更新 toolCount (@author ding.shichen)
    fireEvent.click(screen.getByRole("button", { name: "测试连接器 Org GitHub MCP" }));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-tool-count-org-github-mcp").textContent).toContain("3 个工具");
    });
  });

  it("creates, edits, toggles, and deletes Plugins bundling Skills & MCP Connectors and navigates from Composer + menu", async () => {
    const mockSkillList: SkillSummary[] = [
      {
        id: "docs-helper",
        name: "docs-helper",
        description: "Look up docs",
        path: "/skills/docs-helper/SKILL.md",
        scope: "project",
        enabled: false,
        tokensEstimate: 30
      }
    ];
    let serverSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [
        {
          id: "mcp-docs",
          name: "Docs MCP",
          transport: "stdio",
          command: "npx",
          enabled: false,
          toolCount: 2
        }
      ],
      plugins: [],
      disabledSkillIds: ["docs-helper"],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "settings.get") return serverSettings;
      if (method === "skills.list") return mockSkillList;
      if (method === "settings.update") {
        const patch = params as Partial<HarnessSettings>;
        const nextPlugins = patch.plugins ?? serverSettings.plugins;
        const enabledByPlugin = nextPlugins.some((p) => p.enabled && p.mcpServerIds.includes("mcp-docs"));
        serverSettings = {
          ...serverSettings,
          ...patch,
          mcpServers: serverSettings.mcpServers.map((s) =>
            s.id === "mcp-docs" ? { ...s, enabled: enabledByPlugin } : s
          )
        };
        return serverSettings;
      }
      return {};
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        setBaseUrl: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310",
        getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
      } as unknown as typeof realClient,
      connected: true,
      settings: serverSettings,
      skills: mockSkillList,
      settingsModalOpen: false,
      executionMode: "local-daemon"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 从 Composer + -> Plugins -> Manage Plugins in Settings 打开设置并直接聚焦到 Plugins 分区 (@author ding.shichen)
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(within(screen.getByTestId("composer-plus-menu")).getByRole("menuitem", { name: /插件/ }));
    const pluginsSub = screen.getByTestId("composer-plus-submenu-plugins");
    fireEvent.click(within(pluginsSub).getByRole("menuitem", { name: "管理插件" }));

    await waitFor(() => {
      expect(screen.getByTestId("settings-plugins-section")).toBeTruthy();
      expect(screen.getByTestId("plugin-form")).toBeTruthy();
    });

    // 2. 新建插件关联 docs-helper Skill 与 Docs MCP，保存后刷新 skills.list (@author ding.shichen)
    fireEvent.change(screen.getByLabelText("插件名称"), { target: { value: "Docs Suite" } });
    fireEvent.change(screen.getByLabelText("插件描述"), { target: { value: "Docs Skill + MCP" } });
    fireEvent.click(screen.getByLabelText("包含 Skill docs-helper"));
    fireEvent.click(screen.getByLabelText("包含连接器 Docs MCP"));
    fireEvent.click(screen.getByRole("button", { name: "保存插件" }));

    await waitFor(() => {
      expect(screen.getByTestId("plugin-item-docs-suite")).toBeTruthy();
      expect(call).toHaveBeenCalledWith(
        "settings.update",
        expect.objectContaining({
          plugins: [
            expect.objectContaining({
              id: "docs-suite",
              enabled: true,
              skills: ["docs-helper"],
              mcpServerIds: ["mcp-docs"]
            })
          ]
        })
      );
      expect(call).toHaveBeenCalledWith("skills.list");
    });

    // 3. 切换停用与删除插件 (@author ding.shichen)
    fireEvent.click(screen.getByLabelText("启用插件 Docs Suite"));
    await waitFor(() => {
      expect(useHarnessStore.getState().settings?.mcpServers[0]?.enabled).toBe(false);
    });

    fireEvent.click(screen.getByRole("button", { name: "删除插件 Docs Suite" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(screen.queryByTestId("plugin-item-docs-suite")).toBeNull();
    });
  });
});

describe("云端连接收口与一键连接展示 (#375)", () => {
  afterEach(() => {
    cleanup();
  });

  it("enforces cloud connections UI收口, quiet empty state, one-click layout, hidden entrypoints, and local mode preservation (#375)", async () => {
    const residualCustomServers: HarnessSettings["mcpServers"] = [
      {
        id: "local-stdio-secret",
        name: "My Local Stdio",
        transport: "stdio",
        command: "npx",
        args: ["-y", "secret-local-mcp"],
        env: { SECRET_TOKEN: "ghp_••••abcd" },
        enabled: true,
        toolCount: 2,
        lastTestStatus: "error",
        lastTestError: "spawn failed"
      }
    ];
    const baseSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: residualCustomServers,
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    const realToast = useHarnessStore.getState().toastMessage;
    const callSpy = vi.fn(async (method: string) => {
      if (method === "settings.get") return baseSettings;
      return {};
    });

    try {
      useHarnessStore.setState({
        client: {
          call: callSpy,
          subscribe: vi.fn(() => () => {}),
          uploadFile: vi.fn(),
          setBaseUrl: vi.fn(),
          getBaseUrl: () => "http://127.0.0.1:17721",
          getTerminalWsUrl: () => "ws://127.0.0.1:17721/ws/terminal/s1"
        } as never,
        init: vi.fn(async () => {}),
        connected: true,
        authStatus: "authenticated",
        currentUser: {
          id: "u-375",
          email: "member@375.dev",
          displayName: "Member 375",
          platformRole: "user",
          status: "active",
          createdAt: "2026-12-06T00:00:00.000Z"
        },
        executionMode: "cloud",
        settingsModalOpen: false,
        settingsFocusSection: null,
        leftSidebarOpen: false,
        rightInspectorOpen: true,
        environment: {
          mode: "sandbox",
          hostLabel: "云端沙箱",
          platform: "linux",
          workspaceRoots: [],
          activeRoot: "",
          isGitRepo: false,
          vncAvailable: false
        },
        contextSnapshot: {
          totalTokens: 1_000_000,
          usedTokens: 100_000,
          usedPercent: 10,
          reservedTokens: 150_000,
          reservedPercent: 15,
          allocatedTokens: 250_000,
          allocatedPercent: 25,
          categories: [
            { key: "messages", label: "对话消息", tokens: 100_000, percent: 10, color: "#C96442" },
            { key: "autocompact_buffer", label: "自动压缩预留", tokens: 150_000, percent: 15, color: "#A89F91" },
            { key: "free_space", label: "可用空间", tokens: 750_000, percent: 75, color: "#E4E1D8" }
          ],
          mcpToolsList: [],
          memoryFilesList: [],
          skillsList: []
        },
        mcpWarnings: [
          {
            serverId: "local-stdio-secret",
            serverName: "My Local Stdio",
            transport: "stdio",
            error: "spawn failed"
          }
        ],
        settings: baseSettings,
        skills: [],
        memories: [],
        sessions: [],
        activeSessionId: null,
        toastMessage: null
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      const { rerender } = render(<WorkbenchLayout platformBridge={bridge} />);

      // 1) 云端下右侧栏不渲染 MCP 连接器板块与引导，Composer + 菜单不渲染连接器入口，ChatThread 不弹出自定义连接失败卡片
      expect(screen.queryByTestId("inspector-mcp-toggle")).toBeNull();
      expect(screen.queryByText("添加 MCP 连接器")).toBeNull();
      expect(screen.queryByTestId("mcp-runtime-warning-card")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
      const plusMenu = screen.getByTestId("composer-plus-menu");
      expect(within(plusMenu).queryByRole("menuitem", { name: /连接器/ })).toBeNull();
      fireEvent.keyDown(screen.getByTestId("composer-input"), { key: "Escape" });

      // 2) 打开设置弹窗：菜单名称是「连接」，非「MCP 连接器」，无自定义表单/模板库/空态说明/灰掉按钮/「云端不支持自定义」说明
      act(() => {
        useHarnessStore.setState({ settingsModalOpen: true });
      });
      rerender(<WorkbenchLayout platformBridge={bridge} />);
      const dialog = screen.getByRole("dialog", { name: "设置" });
      const mcpNav = within(dialog).getByTestId("settings-nav-mcp");
      expect(mcpNav.textContent).toBe("连接");
      expect(within(dialog).queryByText("MCP 连接器")).toBeNull();

      fireEvent.click(mcpNav);
      const mcpSection = within(dialog).getByTestId("settings-mcp-section");
      expect(within(dialog).getByRole("heading", { name: "连接" })).toBeTruthy();
      const cloudList = within(mcpSection).getByTestId("cloud-connections-list");
      expect(cloudList.textContent).toContain("GitHub");
      expect(within(cloudList).getByRole("button", { name: "连接 GitHub" })).toBeTruthy();
      expect(within(cloudList).queryAllByRole("textbox")).toHaveLength(0);
      expect(within(dialog).queryByRole("button", { name: "添加连接器" })).toBeNull();
      expect(within(dialog).queryByRole("button", { name: "浏览 MCP 模板" })).toBeNull();
      expect(within(dialog).queryByText(/暂无连接|请先添加|云端不支持自定义|暂未配置 MCP 连接器/)).toBeNull();
      expect(mcpSection.textContent).not.toMatch(/个人访问令牌|已同步|MCP|远程服务|连接器|OAuth|Streamable HTTP|使用说明|Client ID/);
      expect(within(dialog).queryByText("My Local Stdio")).toBeNull();

      // 搜索设置不暴露残留自定义连接
      const searchInput = within(dialog).getByTestId("settings-search-input");
      fireEvent.change(searchInput, { target: { value: "My Local Stdio" } });
      expect(within(dialog).getByTestId("settings-search-empty")).toBeTruthy();
      fireEvent.change(searchInput, { target: { value: "连接" } });
      expect(within(dialog).getByTestId("settings-search-hit-cloud-connections")).toBeTruthy();
      fireEvent.click(within(dialog).getByTestId("settings-search-clear"));

      // 插件页在云端保持安静：无「引擎」「上下文监控」「MCP 连接器」「暂未配置插件」等说明文案，保留「添加插件」按钮 (#377)
      fireEvent.click(within(dialog).getByTestId("settings-nav-plugins"));
      const pluginsSection = within(dialog).getByTestId("settings-plugins-section");
      const pluginsPaneText = within(dialog).getByTestId("settings-content-pane").textContent ?? "";
      expect(pluginsPaneText).not.toMatch(/引擎|上下文监控|MCP 连接器|暂未配置插件|点击「添加插件」即可/);
      expect(within(pluginsSection).getByRole("button", { name: "添加插件" })).toBeTruthy();
      fireEvent.click(within(pluginsSection).getByRole("button", { name: "添加插件" }));
      expect(within(dialog).queryByText(/请先在上方添加 MCP 连接器/)).toBeNull();

      // 3) 切回本机模式保留完整「MCP 连接器」与插件原有说明；从本机切回云端不弹提示 toast
      act(() => {
        useHarnessStore.setState({ executionMode: "local-daemon", toastMessage: null });
      });
      rerender(<WorkbenchLayout platformBridge={bridge} />);
      expect(within(dialog).getByTestId("settings-nav-mcp").textContent).toBe("MCP 连接器");
      fireEvent.click(within(dialog).getByTestId("settings-nav-plugins"));
      expect(within(dialog).getByTestId("settings-plugins-section").textContent).not.toContain("引擎");
      fireEvent.click(within(dialog).getByTestId("settings-nav-mcp"));
      expect(within(dialog).getByRole("button", { name: "添加连接器" })).toBeTruthy();
      expect(within(dialog).getByTestId("mcp-item-local-stdio-secret")).toBeTruthy();

      act(() => {
        useHarnessStore.setState({ executionMode: "cloud" });
      });
      rerender(<WorkbenchLayout platformBridge={bridge} />);
      expect(useHarnessStore.getState().toastMessage).toBeNull();
      expect(screen.queryByText(/云端不支持自定义/)).toBeNull();
      cleanup();

      // 4) 云端一键连接展示组件：未连接是按钮，已连接只安静显示账号/名称，不露传输方式/命令/地址/令牌字段
      const connectSpy = vi.fn();
      const disconnectSpy = vi.fn();
      render(
        <SettingsMcpSection
          modalOpen={true}
          cloudConnections={[
            {
              id: "github",
              name: "GitHub",
              connected: false,
              onConnect: connectSpy
            },
            {
              id: "linear",
              name: "Linear",
              connected: true,
              accountLabel: "octocat@375.dev",
              onDisconnect: disconnectSpy
            }
          ]}
        />
      );
      const ghRow = screen.getByTestId("cloud-connection-item-github");
      fireEvent.click(within(ghRow).getByRole("button", { name: "连接 GitHub" }));
      expect(connectSpy).toHaveBeenCalledTimes(1);

      const linearRow = screen.getByTestId("cloud-connection-item-linear");
      expect(linearRow.textContent).toContain("Linear");
      expect(linearRow.textContent).toContain("octocat@375.dev");
      expect(linearRow.textContent).not.toMatch(/Stdio|Streamable HTTP|SSE|https?:\/\/|Token|令牌|命令/);
      fireEvent.click(within(linearRow).getByRole("button", { name: "断开" }));
      expect(disconnectSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId("cloud-connection-disconnect-confirm-linear").textContent).toContain(
        "断开后，你的对话和自己的 Bot 将无法继续访问 Linear。"
      );
      fireEvent.click(within(linearRow).getByTestId("cloud-connection-confirm-disconnect-linear"));
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    } finally {
      useHarnessStore.setState({
        executionMode: "cloud",
        toastMessage: realToast,
        mcpWarnings: [],
        settingsModalOpen: false
      });
    }
  });

  it("strips residual custom mcpServerIds in cloud plugins UI/search, clears MCP caches on mode switch, and omits MCP labels in cloud presets (#375)", async () => {
    const residualServer: HarnessSettings["mcpServers"][number] = {
      id: "local-stdio-secret",
      name: "My Local Stdio",
      transport: "stdio",
      command: "npx",
      args: ["-y", "secret-local-mcp"],
      enabled: true,
      toolCount: 1
    };
    const pluginWithResidual = {
      id: "pl-residual-ui",
      name: "前端能力包",
      description: "",
      enabled: true,
      skills: ["skill-a"],
      mcpServerIds: ["local-stdio-secret"]
    };
    const updatedPluginsSpy = vi.fn(async (_params: unknown) => ({
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto" as const,
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [{ ...pluginWithResidual, mcpServerIds: [] }],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    }));

    const listMcpOAuthSpy = vi.fn(async () => []);
    const realToast = useHarnessStore.getState().toastMessage;
    const realCcClient = useHarnessStore.getState().controlCenterClient;
    const realClient = useHarnessStore.getState().client;
    const realInit = useHarnessStore.getState().init;
    const realPlatformBridge = useHarnessStore.getState().platformBridge;

    try {
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        executionMode: "cloud",
        authStatus: "authenticated",
        connected: true,
        toastMessage: null,
        mcpCapabilitiesByServer: {
          "local-stdio-secret": {
            serverId: "local-stdio-secret",
            serverName: "My Local Stdio",
            enabled: true,
            resources: [],
            prompts: [],
            discoveredAt: "2026-12-06T00:00:00.000Z"
          }
        },
        settings: {
          activeModelId: "",
          providers: [],
          models: [],
          systemInstructions: "",
          permissionMode: "auto",
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          mcpServers: [residualServer],
          plugins: [pluginWithResidual],
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          activeGatewayId: "local-daemon",
          gateways: []
        },
        skills: [
          {
            id: "skill-a",
            name: "Skill A",
            description: "测试技能",
            scope: "global",
            path: "/skills/skill-a/SKILL.md",
            enabled: true,
            tokensEstimate: 120
          }
        ],
        memories: [],
        presets: [
          {
            id: "preset-cloud-1",
            name: "云端预设",
            workspaceRoots: [],
            connectorIds: [],
            permissionMode: "auto",
            createdAt: "2026-12-06T00:00:00.000Z"
          }
        ],
        client: {
          call: vi.fn(async (method: string, params: unknown) => {
            if (method === "settings.update") {
              return updatedPluginsSpy(params);
            }
            return {};
          }),
          subscribe: vi.fn(() => () => {}),
          uploadFile: vi.fn(),
          setBaseUrl: vi.fn(),
          getBaseUrl: () => "http://127.0.0.1:17721",
          getTerminalWsUrl: () => "ws://127.0.0.1:17721/ws/terminal/s1"
        } as never,
        controlCenterClient: {
          ...realCcClient,
          getAccessToken: () => "tok-cloud-375",
          getEffectiveCatalog: vi.fn(async () => ({
            models: [],
            defaultModelId: null,
            policy: null,
            mcpCatalog: [],
            webTools: null
          })),
          listMcpOAuthConnections: listMcpOAuthSpy
        } as never
      });

      // 1) 云端插件列表与编辑保存自动剔除残留自定义 mcpServerIds
      render(<SettingsPluginsSection modalOpen={true} embedded />);
      const card = screen.getByTestId("plugin-item-pl-residual-ui");
      expect(card.textContent).toContain("1 个 Skill");
      expect(card.textContent).not.toMatch(/MCP|连接/);

      fireEvent.click(within(card).getByRole("button", { name: "编辑插件 前端能力包" }));
      fireEvent.click(screen.getByRole("button", { name: "更新插件" }));
      await waitFor(() => {
        expect(updatedPluginsSpy).toHaveBeenCalledTimes(1);
      });
      const submittedParams = updatedPluginsSpy.mock.calls[0]?.[0] as unknown as {
        plugins: Array<{ mcpServerIds: string[] }>;
      };
      expect(submittedParams.plugins[0]?.mcpServerIds).toEqual([]);
      cleanup();

      // 2) searchSettings 在云端搜插件不暴露残留自定义 MCP 数量
      const searchRes = searchSettings("前端能力包", {
        isControlCenterMode: true,
        isDesktop: false,
        hasSettings: true,
        isCloudMode: true,
        settings: useHarnessStore.getState().settings,
        effectiveCatalog: null,
        skills: [],
        memories: []
      });
      const pluginHit = searchRes.hits.find((h) => h.id === "dyn-plugin-pl-residual-ui");
      expect(pluginHit?.description).toBe("插件能力包（1 Skills）");
      expect(pluginHit?.description).not.toMatch(/MCP|连接/);

      // 3) refreshControlCenterData 在云端不发起多余 listMcpOAuthConnections；切入云端清空 mcpCapabilitiesByServer 且不弹 toast
      await act(async () => {
        await useHarnessStore.getState().refreshControlCenterData();
      });
      expect(listMcpOAuthSpy).not.toHaveBeenCalled();

      act(() => {
        useHarnessStore.setState({
          executionMode: "local-daemon",
          toastMessage: null,
          mcpCapabilitiesByServer: {
            "local-stdio-secret": {
              serverId: "local-stdio-secret",
              serverName: "My Local Stdio",
              enabled: true,
              resources: [],
              prompts: [],
              discoveredAt: "2026-12-06T00:00:00.000Z"
            }
          },
          platformBridge: createBrowserPlatformBridge({
            isDesktop: true,
            platform: "windows",
            supportsCloudSessions: true
          })
        });
      });
      await act(async () => {
        await useHarnessStore.getState().switchExecutionMode("cloud");
      });
      expect(useHarnessStore.getState().mcpCapabilitiesByServer).toEqual({});
      expect(useHarnessStore.getState().toastMessage).toBeNull();
    } finally {
      useHarnessStore.setState({
        init: realInit,
        platformBridge: realPlatformBridge,
        executionMode: "cloud",
        toastMessage: realToast,
        controlCenterClient: realCcClient,
        client: realClient,
        mcpCapabilitiesByServer: {},
        presets: []
      });
    }
  });

  it("uses connection labels instead of MCP Tools in cloud RightInspector while preserving local mode (#378)", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      authStatus: "authenticated",
      executionMode: "cloud",
      rightInspectorOpen: true,
      environment: {
        mode: "sandbox",
        hostLabel: "云端沙箱",
        platform: "linux",
        workspaceRoots: [],
        activeRoot: "",
        isGitRepo: false,
        vncAvailable: false
      },
      contextSnapshot: {
        totalTokens: 1_000_000,
        usedTokens: 167_200,
        usedPercent: 16.7,
        reservedTokens: 150_000,
        reservedPercent: 15,
        allocatedTokens: 317_200,
        allocatedPercent: 31.7,
        freeTokens: 682_800,
        freePercent: 68.3,
        categories: [
          { key: "messages", label: "对话消息", tokens: 100_000, percent: 10, color: "#C96442" },
          {
            key: "mcp_tools",
            label: "MCP 工具",
            tokens: 67_200,
            percent: 6.7,
            color: "#5A8F7B",
            detail: "已激活的 1 个 MCP 工具定义"
          },
          { key: "autocompact_buffer", label: "自动压缩预留", tokens: 150_000, percent: 15, color: "#A89F91" },
          { key: "free_space", label: "可用空间", tokens: 682_800, percent: 68.3, color: "#E4E1D8" }
        ],
        mcpToolsList: [{ id: "gh-tool-1", name: "list_pull_requests", source: "GitHub", tokens: 420 }],
        memoryFilesList: [],
        skillsList: []
      },
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      },
      sessions: [],
      activeSessionId: null
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { rerender } = render(<RightInspector platformBridge={bridge} />);

    fireEvent.click(screen.getByTestId("inspector-context-toggle"));
    const panel = screen.getByTestId("inspector-context-panel");
    expect(within(panel).getAllByText("连接工具").length).toBeGreaterThanOrEqual(2);
    expect(within(panel).queryByText(/MCP/)).toBeNull();
    const mcpRow = panel.querySelector('[data-context-row="mcp_tools"]');
    expect(mcpRow?.getAttribute("title")).toBe("已激活的 1 个 连接工具定义");
    const assetBtn = within(panel).getByRole("button", { name: /连接工具/ });
    fireEvent.click(assetBtn);
    expect(within(panel).getByText("list_pull_requests")).toBeTruthy();

    // 云端无连接工具时不渲染工具清单块
    act(() => {
      useHarnessStore.setState({
        contextSnapshot: {
          ...useHarnessStore.getState().contextSnapshot!,
          mcpToolsList: []
        }
      });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    expect(document.getElementById("context-assets-mcp")).toBeNull();
    expect(within(screen.getByTestId("inspector-context-panel")).queryByRole("button", { name: /连接工具|MCP 工具/ })).toBeNull();

    // 本机工作台保持原有「MCP 工具」称呼
    act(() => {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        environment: {
          mode: "local",
          hostLabel: "本机",
          platform: "win32",
          workspaceRoots: ["/repo"],
          activeRoot: "/repo",
          isGitRepo: false,
          vncAvailable: false
        }
      });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    expect(within(screen.getByTestId("inspector-context-panel")).getAllByText("MCP 工具").length).toBeGreaterThanOrEqual(2);
  });

  it("supports cloud one-click GitHub OAuth flow, quiet connected state, consequence-only disconnect confirmation, and PAT fallback on error (#379)", async () => {
    const prevState = useHarnessStore.getState();
    const fakePopup = { focus: vi.fn(), closed: false } as unknown as Window;
    const openSpy = vi.spyOn(window, "open").mockReturnValue(fakePopup);
    const startOAuthMock = vi.fn(async () => ({
      providerId: "github" as const,
      state: "oauth_state_379",
      authorizeUrl: "https://github.com/login/oauth/authorize?state=oauth_state_379",
      clientType: "web" as const,
      connection: {
        id: "github" as const,
        name: "GitHub",
        status: "pending" as const,
        connected: false,
        accountLabel: null,
        accountLogin: null,
        accountName: null,
        accountAvatarUrl: null,
        authMethod: null,
        oauthAvailable: true,
        patFallbackAvailable: true,
        lastError: null,
        updatedAt: null
      }
    }));
    const completeOAuthMock = vi.fn(async () => ({
      id: "github" as const,
      name: "GitHub",
      status: "connected" as const,
      connected: true,
      accountLabel: "@octocat-379",
      accountLogin: "octocat-379",
      accountName: "Octocat 379",
      accountAvatarUrl: null,
      authMethod: "oauth" as const,
      oauthAvailable: true,
      patFallbackAvailable: true,
      lastError: null,
      updatedAt: "2026-12-06T00:00:00Z"
    }));
    const patMock = vi.fn(async (_providerId: "github", _token: string) => ({
      id: "github" as const,
      name: "GitHub",
      status: "connected" as const,
      connected: true,
      accountLabel: "@octocat-pat",
      accountLogin: "octocat-pat",
      accountName: null,
      accountAvatarUrl: null,
      authMethod: "pat" as const,
      oauthAvailable: true,
      patFallbackAvailable: true,
      lastError: null,
      updatedAt: "2026-12-06T00:01:00Z"
    }));
    const disconnectMock = vi.fn(async () => ({
      id: "github" as const,
      name: "GitHub",
      status: "disconnected" as const,
      connected: false,
      accountLabel: null,
      accountLogin: null,
      accountName: null,
      accountAvatarUrl: null,
      authMethod: null,
      oauthAvailable: true,
      patFallbackAvailable: true,
      lastError: null,
      updatedAt: null
    }));
    const listMock = vi.fn(async () => [
      {
        id: "github" as const,
        name: "GitHub",
        status: "disconnected" as const,
        connected: false,
        accountLabel: null,
        accountLogin: null,
        accountName: null,
        accountAvatarUrl: null,
        authMethod: null,
        oauthAvailable: true,
        patFallbackAvailable: true,
        lastError: null,
        updatedAt: null
      }
    ]);
    const rpcCallSpy = vi.fn(async (method: string) => {
      if (method === "settings.get") {
        return {
          ...prevState.settings,
          mcpServers: [
            {
              id: "github",
              name: "GitHub",
              transport: "streamable_http" as const,
              url: "https://api.githubcopilot.com/mcp/",
              templateId: "cloud-one-click:github",
              enabled: true,
              toolCount: 0
            }
          ]
        };
      }
      return undefined;
    });

    try {
      act(() => {
        useHarnessStore.setState({
          authStatus: "authenticated",
          executionMode: "cloud",
          connected: true,
          controlCenterUrl: "http://127.0.0.1:17721",
          controlCenterClient: {
            ...prevState.controlCenterClient,
            getAccessToken: vi.fn(() => "tok-379"),
            listCloudConnections: listMock,
            startCloudConnectionOAuth: startOAuthMock,
            completeCloudConnectionOAuth: completeOAuthMock,
            connectCloudConnectionPat: patMock,
            disconnectCloudConnection: disconnectMock
          } as unknown as ControlCenterClient,
          client: {
            ...prevState.client,
            call: rpcCallSpy
          } as unknown as HarnessRpcClient,
          cloudConnections: [
            {
              id: "github",
              name: "GitHub",
              status: "disconnected",
              connected: false,
              accountLabel: null,
              accountLogin: null,
              accountName: null,
              accountAvatarUrl: null,
              authMethod: null,
              oauthAvailable: true,
              patFallbackAvailable: true,
              lastError: null,
              updatedAt: null
            }
          ]
        });
      });

      const { container } = render(<SettingsMcpSection modalOpen={true} embedded={true} />);
      const section = screen.getByTestId("settings-mcp-section");

      // 1) 初始界面只出现一个主动作按钮「连接 GitHub」，无输入表单、无 PAT 兜底、无内部术语或使用说明
      expect(screen.getByRole("button", { name: "连接 GitHub" })).toBeTruthy();
      expect(container.querySelectorAll("input")).toHaveLength(0);
      expect(screen.queryByTestId("cloud-connection-pat-fallback-btn-github")).toBeNull();
      expect(section.textContent).not.toMatch(
        /个人访问令牌|已同步|MCP|远程服务|连接器|OAuth|Streamable HTTP|Client ID|使用说明|安装 Skill/
      );

      // 2) 点击「连接 GitHub」触发 Web OAuth（带 openerOrigin 且不得带 noopener），忽略非法 origin 消息，仅在合法 origin 回调后静默展示 @octocat-379
      fireEvent.click(screen.getByRole("button", { name: "连接 GitHub" }));
      await waitFor(() =>
        expect(startOAuthMock).toHaveBeenCalledWith("github", {
          clientType: "web",
          openerOrigin: window.location.origin
        })
      );
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(String(openSpy.mock.calls[0]?.[2] ?? "")).not.toContain("noopener");

      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: "https://evil.example.com",
            data: {
              type: "tracking-harness-cloud-connection-callback",
              providerId: "github",
              state: "oauth_state_379",
              code: "gh_auth_code_evil"
            }
          })
        );
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: "",
            data: {
              type: "tracking-harness-cloud-connection-callback",
              providerId: "github",
              state: "oauth_state_379",
              code: "gh_auth_code_empty_origin"
            }
          })
        );
      });
      expect(completeOAuthMock).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: "http://127.0.0.1:17721",
            data: {
              type: "tracking-harness-cloud-connection-callback",
              providerId: "github",
              state: "oauth_state_379",
              code: "gh_auth_code_379"
            }
          })
        );
      });

      await waitFor(() =>
        expect(completeOAuthMock).toHaveBeenCalledWith("github", {
          state: "oauth_state_379",
          code: "gh_auth_code_379"
        })
      );
      await waitFor(() => expect(rpcCallSpy).toHaveBeenCalledWith("settings.get"));

      const row = screen.getByTestId("cloud-connection-item-github");
      expect(row.textContent).toContain("@octocat-379");
      expect(row.textContent).toContain("断开");
      expect(row.textContent).not.toMatch(/已同步|MCP|远程服务|连接器|OAuth|Streamable HTTP/);

      // 3) 断开前仅陈述后果的二次确认：先点取消，再点确认断开
      fireEvent.click(within(row).getByTestId("cloud-connection-disconnect-github"));
      const confirmBox = within(row).getByTestId("cloud-connection-disconnect-confirm-github");
      expect(confirmBox.textContent).toContain("断开后，你的对话和自己的 Bot 将无法继续访问 GitHub。");
      fireEvent.click(within(confirmBox).getByRole("button", { name: "取消" }));
      expect(disconnectMock).not.toHaveBeenCalled();

      fireEvent.click(within(row).getByTestId("cloud-connection-disconnect-github"));
      fireEvent.click(within(row).getByTestId("cloud-connection-confirm-disconnect-github"));
      await waitFor(() => expect(disconnectMock).toHaveBeenCalledWith("github"));
      await waitFor(() => expect(screen.getByRole("button", { name: "连接 GitHub" })).toBeTruthy());

      // 4) 失效与错误态：expired 显示「重新连接」，error/pending 允许展开 PAT 兜底（password 掩码输入框）
      act(() => {
        useHarnessStore.setState({
          cloudConnections: [
            {
              id: "github",
              name: "GitHub",
              status: "expired",
              connected: false,
              accountLabel: "@octocat-379",
              accountLogin: "octocat-379",
              accountName: null,
              accountAvatarUrl: null,
              authMethod: "oauth",
              oauthAvailable: true,
              patFallbackAvailable: true,
              lastError: "GitHub 授权已失效，请重新连接。",
              updatedAt: "2026-12-06T00:00:00Z"
            }
          ]
        });
      });
      await waitFor(() => expect(screen.getByRole("button", { name: "重新连接" })).toBeTruthy());

      const patTrigger = screen.getByTestId("cloud-connection-pat-fallback-btn-github");
      fireEvent.click(patTrigger);
      const patInput = screen.getByTestId("cloud-connection-pat-input-github") as HTMLInputElement;
      expect(patInput.type).toBe("password");
      const fakePatValue = "ghp_ui_test_secret_token_379";
      fireEvent.change(patInput, { target: { value: fakePatValue } });
      fireEvent.click(screen.getByTestId("cloud-connection-pat-submit-github"));
      await waitFor(() => expect(patMock).toHaveBeenCalledWith("github", fakePatValue));
      await waitFor(() =>
        expect(screen.getByTestId("cloud-connection-item-github").textContent).toContain("@octocat-pat")
      );
      expect(container.textContent).not.toContain(fakePatValue);
    } finally {
      openSpy.mockRestore();
      act(() => {
        useHarnessStore.setState({
          controlCenterClient: prevState.controlCenterClient,
          client: prevState.client,
          cloudConnections: prevState.cloudConnections,
          executionMode: prevState.executionMode,
          authStatus: prevState.authStatus,
          connected: prevState.connected
        });
      });
    }
  });

  it("exposes GitHub one-click connection in Desktop local-daemon mode, surfaces PAT directly when oauthAvailable=false, syncs local daemon, and controls per-Bot sharing", async () => {
    const prevState = useHarnessStore.getState();
    const listMock = vi.fn().mockResolvedValue([
      {
        id: "github",
        name: "GitHub",
        status: "disconnected",
        connected: false,
        accountLabel: null,
        accountLogin: null,
        accountName: null,
        accountAvatarUrl: null,
        authMethod: null,
        oauthAvailable: false,
        patFallbackAvailable: true,
        lastError: null,
        updatedAt: null
      }
    ]);
    const patMock = vi.fn().mockResolvedValue({
      id: "github",
      name: "GitHub",
      status: "connected",
      connected: true,
      accountLabel: "@desktop-octocat",
      accountLogin: "desktop-octocat",
      accountName: "Desktop Octocat",
      accountAvatarUrl: null,
      authMethod: "pat",
      oauthAvailable: false,
      patFallbackAvailable: true,
      lastError: null,
      updatedAt: "2026-12-07T00:00:00Z"
    });
    const syncLocalMock = vi.fn().mockResolvedValue(undefined);
    const rpcCallSpy = vi.fn().mockImplementation(async (method: string) => {
      if (method === "settings.get") {
        return {
          ...prevState.settings,
          mcpServers: [
            {
              id: "github",
              name: "GitHub",
              transport: "streamable_http",
              url: "https://api.githubcopilot.com/mcp/",
              templateId: "cloud-one-click:github",
              oauth: { enabled: true, scopes: [], status: "connected" },
              enabled: true,
              toolCount: 4
            }
          ]
        };
      }
      return {};
    });

    try {
      act(() => {
        useHarnessStore.setState({
          executionMode: "local-daemon",
          authStatus: "authenticated",
          connected: true,
          settings: {
            activeModelId: "",
            providers: [],
            models: [],
            systemInstructions: "",
            permissionMode: "auto",
            autocompactThresholdRatio: 0.82,
            autocompactBufferRatio: 0.15,
            mcpServers: [],
            plugins: [],
            disabledSkillIds: [],
            disabledMemoryPaths: [],
            activeGatewayId: "local-daemon",
            gateways: [],
            toolPermissionRules: { allow: [], ask: [], deny: [] }
          },
          controlCenterClient: {
            ...prevState.controlCenterClient,
            getBaseUrl: vi.fn(() => "http://127.0.0.1:17721"),
            getAccessToken: vi.fn(() => "tok-local"),
            listCloudConnections: listMock,
            connectCloudConnectionPat: patMock,
            listMcpOAuthConnections: vi.fn().mockResolvedValue([])
          } as unknown as ControlCenterClient,
          client: {
            ...prevState.client,
            call: rpcCallSpy
          } as unknown as HarnessRpcClient,
          syncLocalDaemonRuntimeContext: syncLocalMock,
          cloudConnections: [
            {
              id: "github",
              name: "GitHub",
              status: "disconnected",
              connected: false,
              accountLabel: null,
              accountLogin: null,
              accountName: null,
              accountAvatarUrl: null,
              authMethod: null,
              oauthAvailable: false,
              patFallbackAvailable: true,
              lastError: null,
              updatedAt: null
            }
          ]
        });
      });

      render(<SettingsMcpSection modalOpen={true} embedded={true} />);
      // 1) 本地模式展示「一键连接」区块，且 oauthAvailable=false 直接露出「使用个人访问令牌」
      const localCloudSection = screen.getByTestId("local-cloud-connections-section");
      const patTrigger = within(localCloudSection).getByTestId("cloud-connection-pat-fallback-btn-github");
      fireEvent.click(patTrigger);
      fireEvent.change(screen.getByTestId("cloud-connection-pat-input-github"), {
        target: { value: "ghp_desktop_local_pat_secret_123" }
      });
      fireEvent.click(screen.getByTestId("cloud-connection-pat-submit-github"));

      await waitFor(() => expect(patMock).toHaveBeenCalledWith("github", "ghp_desktop_local_pat_secret_123"));
      await waitFor(() => expect(syncLocalMock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(rpcCallSpy).toHaveBeenCalledWith("settings.get"));
      await waitFor(() =>
        expect(screen.getByTestId("mcp-one-click-badge-github").textContent).toBe("一键连接")
      );
      expect(screen.queryByRole("button", { name: "编辑连接器 GitHub" })).toBeNull();
      expect(screen.queryByRole("button", { name: "删除连接器 GitHub" })).toBeNull();

      cleanup();

      // 2) Bot 详情面板：本人 Bot 展示共享 GitHub 开关并可关闭；他人共享 Bot 不展示
      const updateBotMock = vi.fn().mockResolvedValue({
        id: "bot_owned",
        name: "我的研发 Bot",
        instructions: "",
        memoryContent: "",
        dmSessionId: "sess_owned_dm",
        isOwner: true,
        allowOwnerConnections: false,
        createdAt: "2026-12-07T00:00:00Z",
        updatedAt: "2026-12-07T00:00:00Z"
      });
      act(() => {
        useHarnessStore.setState({
          executionMode: "cloud",
          rightInspectorOpen: true,
          imRightPanelTab: "details",
          activeSessionId: "sess_owned_dm",
          sessions: [
            {
              id: "sess_owned_dm",
              title: "我的研发 Bot",
              kind: "bot_dm",
              botId: "bot_owned",
              status: "idle",
              permissionMode: "auto",
              workspaceRoot: "",
              lastSeq: 0,
              createdAt: "2026-12-07T00:00:00Z",
              updatedAt: "2026-12-07T00:00:00Z"
            },
            {
              id: "sess_shared_dm",
              title: "同事的 Bot",
              kind: "bot_dm",
              botId: "bot_shared",
              status: "idle",
              permissionMode: "auto",
              workspaceRoot: "",
              lastSeq: 0,
              createdAt: "2026-12-07T00:00:00Z",
              updatedAt: "2026-12-07T00:00:00Z"
            }
          ],
          bots: [
            {
              id: "bot_owned",
              name: "我的研发 Bot",
              dmSessionId: "sess_owned_dm",
              isOwner: true,
              allowOwnerConnections: true,
              createdAt: "2026-12-07T00:00:00Z",
              updatedAt: "2026-12-07T00:00:00Z"
            },
            {
              id: "bot_shared",
              name: "同事的 Bot",
              dmSessionId: "sess_shared_dm",
              isOwner: false,
              createdAt: "2026-12-07T00:00:00Z",
              updatedAt: "2026-12-07T00:00:00Z"
            }
          ],
          cloudConnections: [
            {
              id: "github",
              name: "GitHub",
              status: "connected",
              connected: true,
              accountLabel: "@desktop-octocat",
              accountLogin: "desktop-octocat",
              accountName: "Desktop Octocat",
              accountAvatarUrl: null,
              authMethod: "pat",
              oauthAvailable: false,
              patFallbackAvailable: true,
              lastError: null,
              updatedAt: "2026-12-07T00:00:00Z"
            }
          ],
          updateCloudBot: updateBotMock
        });
      });

      render(<BotGroupRightPanel platformBridge={createBrowserPlatformBridge()} />);
      expect(screen.getByTestId("im-detail-bot-github-status").textContent).toContain("@desktop-octocat");
      fireEvent.click(screen.getByTestId("im-detail-bot-allow-connections-toggle"));
      await waitFor(() =>
        expect(updateBotMock).toHaveBeenCalledWith({
          botId: "bot_owned",
          allowOwnerConnections: false
        })
      );

      // 授权失效时应明确显示「授权已失效」与「重新连接」，而非笼统显示「未连接」
      act(() => {
        useHarnessStore.setState({
          cloudConnections: [
            {
              id: "github",
              name: "GitHub",
              status: "expired",
              connected: false,
              accountLabel: "@desktop-octocat",
              accountLogin: "desktop-octocat",
              accountName: "Desktop Octocat",
              accountAvatarUrl: null,
              authMethod: "pat",
              oauthAvailable: false,
              patFallbackAvailable: true,
              lastError: "GitHub 授权已失效，请重新连接。",
              updatedAt: "2026-12-07T00:00:00Z"
            }
          ]
        });
      });
      await waitFor(() => {
        expect(screen.getByTestId("im-detail-bot-github-status").textContent).toContain("授权已失效");
        expect(screen.getByTestId("im-detail-connect-github-btn").textContent).toContain("重新连接");
      });

      // 切换到非 owner 共享 Bot 时隐藏该开关
      act(() => {
        useHarnessStore.setState({ activeSessionId: "sess_shared_dm" });
      });
      await waitFor(() => {
        expect(screen.queryByTestId("im-detail-bot-connections")).toBeNull();
      });
    } finally {
      act(() => {
        useHarnessStore.setState({
          controlCenterClient: prevState.controlCenterClient,
          client: prevState.client,
          cloudConnections: prevState.cloudConnections,
          syncLocalDaemonRuntimeContext: prevState.syncLocalDaemonRuntimeContext,
          updateCloudBot: prevState.updateCloudBot,
          executionMode: prevState.executionMode,
          authStatus: prevState.authStatus,
          connected: prevState.connected,
          settings: prevState.settings,
          sessions: prevState.sessions,
          bots: prevState.bots,
          activeSessionId: prevState.activeSessionId,
          rightInspectorOpen: prevState.rightInspectorOpen,
          imRightPanelTab: prevState.imRightPanelTab
        });
      });
    }
  });

  it("keeps local RightInspector empty asset lists and connectors quiet without 0 badge while preserving cloud quiet state (#491)", async () => {
    const prevState = useHarnessStore.getState();
    const openSettingsMock = vi.fn();
    const setModalOpenMock = vi.fn();

    try {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "authenticated",
        connected: true,
        rightInspectorOpen: true,
        activeSessionId: null,
        activeEphemeralSession: null,
        sessions: [],
        openSettings: openSettingsMock,
        setModalOpen: setModalOpenMock,
        environment: {
          mode: "local",
          hostLabel: "本机",
          platform: "win32",
          workspaceRoots: ["/repo"],
          activeRoot: "/repo",
          isGitRepo: false,
          vncAvailable: false
        },
        contextSnapshot: {
          usedTokens: 0,
          totalTokens: 200_000,
          usedPercent: 0,
          reservedTokens: 30_000,
          reservedPercent: 15,
          allocatedTokens: 30_000,
          allocatedPercent: 15,
          freeTokens: 170_000,
          freePercent: 85,
          categories: [],
          mcpToolsList: [],
          memoryFilesList: [],
          skillsList: []
        },
        settings: {
          activeModelId: "",
          providers: [],
          models: [],
          systemInstructions: "",
          permissionMode: "auto",
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          mcpServers: [],
          plugins: [],
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          activeGatewayId: "local-daemon",
          gateways: []
        }
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      const { rerender } = render(<RightInspector platformBridge={bridge} />);
      const inspector = screen.getByLabelText("右侧检查器");

      // 1. 本地连接器为空时标题旁不挂 0 角标，保留 MCP 连接器术语，齿轮按钮直达设置
      expect(within(inspector).getByText("MCP 连接器")).toBeTruthy();
      expect(within(inspector).queryByTestId("inspector-mcp-count")).toBeNull();
      fireEvent.click(within(inspector).getByRole("button", { name: "在设置中管理 MCP 连接器" }));
      expect(openSettingsMock).toHaveBeenCalledWith("mcp");

      // 展开连接器板块：无虚线框和讲解文案，仅保留添加按钮
      fireEvent.click(within(inspector).getByTestId("inspector-mcp-toggle"));
      const mcpPanel = within(inspector).getByTestId("inspector-mcp-panel");
      expect(mcpPanel.querySelector(".border-dashed")).toBeNull();
      expect(mcpPanel.textContent).not.toMatch(/暂未配置连接器|请在设置或 \+ 菜单中添加/);
      fireEvent.click(within(mcpPanel).getByRole("button", { name: "在设置中添加 MCP 连接器" }));
      expect(openSettingsMock).toHaveBeenCalledTimes(2);

      // 2. 展开上下文及空清单：仅保留直达按钮，去除「暂无已激活 / 暂未加载」说明，保留 MCP / Skills 原词
      fireEvent.click(within(inspector).getByTestId("inspector-context-toggle"));
      fireEvent.click(within(inspector).getByRole("button", { name: /MCP 工具/ }));
      fireEvent.click(within(inspector).getByRole("button", { name: /记忆文件/ }));
      fireEvent.click(within(inspector).getByRole("button", { name: /Skills/ }));

      const mcpAssets = document.getElementById("context-assets-mcp")!;
      const memoryAssets = document.getElementById("context-assets-memory")!;
      const skillsAssets = document.getElementById("context-assets-skills")!;

      expect(mcpAssets.textContent).not.toMatch(/暂无已激活|可在设置或 \+ 菜单中启用/);
      expect(memoryAssets.textContent).not.toContain("暂未加载");
      expect(skillsAssets.textContent).not.toContain("暂未加载");

      fireEvent.click(within(mcpAssets).getByRole("button", { name: "前往设置配置 MCP" }));
      expect(openSettingsMock).toHaveBeenCalledTimes(3);
      fireEvent.click(within(memoryAssets).getByRole("button", { name: "打开自定义设置" }));
      expect(setModalOpenMock).toHaveBeenCalledWith("customize", true);
      fireEvent.click(within(skillsAssets).getByRole("button", { name: "打开自定义设置" }));
      expect(setModalOpenMock).toHaveBeenCalledTimes(2);

      // 3. 本地存在至少一个连接器时恢复显示 enabled/total 计数角标
      act(() => {
        useHarnessStore.setState({
          settings: {
            ...useHarnessStore.getState().settings!,
            mcpServers: [
              {
                id: "ctx7",
                name: "Context7",
                transport: "stdio",
                command: "npx",
                args: [],
                enabled: false,
                toolCount: 0
              }
            ]
          }
        });
      });
      rerender(<RightInspector platformBridge={bridge} />);
      expect(within(inspector).getByTestId("inspector-mcp-count").textContent).toBe("0/1");

      // 4. 云端空态继续保持安静：不展示连接器板块或空 MCP 工具清单，记忆/Skills 无暂未加载文案
      act(() => {
        useHarnessStore.setState({
          executionMode: "cloud",
          environment: {
            mode: "sandbox",
            hostLabel: "云端沙箱",
            platform: "linux",
            workspaceRoots: ["/workspace"],
            activeRoot: "/workspace",
            isGitRepo: false,
            vncAvailable: false
          },
          settings: {
            ...useHarnessStore.getState().settings!,
            mcpServers: []
          }
        });
      });
      rerender(<RightInspector platformBridge={bridge} />);
      expect(within(inspector).queryByTestId("inspector-mcp-toggle")).toBeNull();
      expect(within(inspector).queryByTestId("inspector-mcp-count")).toBeNull();
      expect(document.getElementById("context-assets-mcp")).toBeNull();
      expect(document.getElementById("context-assets-memory")?.textContent).not.toContain("暂未加载");
      expect(document.getElementById("context-assets-skills")?.textContent).not.toContain("暂未加载");
    } finally {
      act(() => {
        useHarnessStore.setState({
          executionMode: prevState.executionMode,
          authStatus: prevState.authStatus,
          connected: prevState.connected,
          rightInspectorOpen: prevState.rightInspectorOpen,
          activeSessionId: prevState.activeSessionId,
          activeEphemeralSession: prevState.activeEphemeralSession,
          sessions: prevState.sessions,
          openSettings: prevState.openSettings,
          setModalOpen: prevState.setModalOpen,
          environment: prevState.environment,
          contextSnapshot: prevState.contextSnapshot,
          settings: prevState.settings
        });
      });
    }
  });
});
