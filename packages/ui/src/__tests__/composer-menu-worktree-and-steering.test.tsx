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
import type {
  EnvironmentInfo,
  HarnessSettings,
  Project,
  SessionSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { computePlusMenuPosition, computePlusSubMenuPosition } from "../components/ComposerDock.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  getComposerInputValue,
  REAL_INIT,
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("Composer + 级联子菜单 Portal 定位与完整键盘导航 (#52)", () => {
  it("computePlusMenuPosition 与 computePlusSubMenuPosition 在分屏与窄视口下保持零裁切与水平翻转", () => {
    // 1. 1440x900 打开 Diff Review 时（主对话栏 469px），Portal 不受父栏限制，子菜单在主菜单右侧完整展开
    const mainPos = computePlusMenuPosition(
      { left: 260, top: 810, bottom: 860 },
      { width: 256, height: 210 },
      { width: 1440, height: 900 }
    );
    expect(mainPos).toEqual({ left: 260, top: 592 });

    const subRight = computePlusSubMenuPosition(
      { left: mainPos.left, top: mainPos.top, right: mainPos.left + 256, bottom: mainPos.top + 210, width: 256, height: 210 },
      { top: 710, bottom: 744 },
      { width: 224, height: 88 },
      { width: 1440, height: 900 }
    );
    expect(subRight.left).toBe(524);
    expect(subRight.left + 224).toBeLessThanOrEqual(1440 - 8);
    expect(subRight.top).toBe(704);

    // 2. 主菜单靠近右缘时，子菜单自动向主菜单左侧翻转
    const flipped = computePlusSubMenuPosition(
      { left: 1150, top: 600, right: 1406, bottom: 810, width: 256, height: 210 },
      { top: 720, bottom: 754 },
      { width: 224, height: 90 },
      { width: 1440, height: 900 }
    );
    expect(flipped.left).toBe(1150 - 224 - 8);
    expect(flipped.left).toBeGreaterThanOrEqual(8);

    // 3. 极窄视口与底缘碰撞时，夹紧到视口安全边距内
    const clamped = computePlusSubMenuPosition(
      { left: 8, top: 650, right: 264, bottom: 860, width: 256, height: 210 },
      { top: 830, bottom: 864 },
      { width: 224, height: 120 },
      { width: 420, height: 768 }
    );
    expect(clamped.left).toBeGreaterThanOrEqual(8);
    expect(clamped.left + 224).toBeLessThanOrEqual(420 - 8);
    expect(clamped.top).toBe(768 - 120 - 8);
  });

  it("将 + 主菜单及 Connectors/Plugins 子菜单通过 Portal 挂载到 document.body 并支持完整键盘导航与状态切换", async () => {
    let serverSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [
        { id: "mcp-1", name: "Context7", transport: "stdio", enabled: true, toolCount: 2 },
        { id: "mcp-2", name: "Playwright MCP", transport: "stdio", enabled: false, toolCount: 5 }
      ],
      plugins: [
        { id: "plg-1", name: "Code Reviewer", description: "Reviews code", enabled: true, skills: [], mcpServerIds: [] },
        { id: "plg-2", name: "Docs Sync", description: "Syncs docs", enabled: false, skills: [], mcpServerIds: [] }
      ],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    const fakeClient = {
      call: vi.fn(async (method: string, params?: unknown) => {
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
        if (method === "settings.get") {
          return serverSettings;
        }
        if (method === "settings.update") {
          const patch = params as Partial<HarnessSettings>;
          serverSettings = {
            ...serverSettings,
            ...patch,
            plugins: patch.plugins ?? serverSettings.plugins
          };
          return serverSettings;
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      settings: serverSettings,
      sessions: [
        {
          id: "sess-plus-52",
          title: "Plus Menu Portal Test",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-plus-52",
      sideChatOpen: true
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const conversationCol = screen.getByTestId("main-conversation-column");
    const textarea = screen.getByTestId("composer-input");

    // 1. 打开 + 菜单：按钮应使用居中的 SVG 图标而非文本字符 "+"，且 Portal 必须位于 document.body
    const plusBtn = screen.getByRole("button", { name: "添加上下文" });
    expect(plusBtn.textContent).toBe("");
    const plusSvg = plusBtn.querySelector("svg");
    expect(plusSvg).toBeTruthy();
    expect(plusSvg?.getAttribute("class")).toContain("h-4 w-4");
    fireEvent.click(plusBtn);
    const plusMenu = screen.getByTestId("composer-plus-menu");
    expect(document.body.contains(plusMenu)).toBe(true);
    expect(conversationCol.contains(plusMenu)).toBe(false);

    // 2. 键盘方向键导航到 Connectors (第 4 项)，按 ArrowRight 展开并进入子菜单
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "ArrowRight" });

    const connectorsSub = screen.getByTestId("composer-plus-submenu-connectors");
    expect(conversationCol.contains(connectorsSub)).toBe(false);
    const connectorItems = within(connectorsSub).getAllByRole("menuitemcheckbox");
    expect(connectorItems[0]!.getAttribute("data-highlighted")).toBe("true");
    expect(connectorItems[0]!.getAttribute("aria-checked")).toBe("true");
    expect(connectorItems[1]!.getAttribute("aria-checked")).toBe("false");
    expect(connectorItems[1]!.textContent).toContain("已停用");

    // 3. 子菜单内 ArrowDown 移动到第二项并按 Enter 切换状态，应调用 mcp.toggle 且保持菜单开启
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(connectorItems[1]!.getAttribute("data-highlighted")).toBe("true");
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => {
      expect(fakeClient.call).toHaveBeenCalledWith("mcp.toggle", { id: "mcp-2", enabled: true });
      const updated = within(connectorsSub).getAllByRole("menuitemcheckbox")[1]!;
      expect(updated.textContent).toContain("已启用");
      expect(updated.getAttribute("aria-checked")).toBe("true");
    });

    // 在 Portal 子菜单内点击 mouseDown 不应被外部点击监听误收起
    fireEvent.mouseDown(connectorItems[0]!);
    expect(screen.getByTestId("composer-plus-submenu-connectors")).toBeTruthy();

    // 4. 按 ArrowLeft 返回主菜单，主菜单保留高亮在 Connectors，再 ArrowDown 到 Plugins 并按 Enter 进入
    fireEvent.keyDown(textarea, { key: "ArrowLeft" });
    expect(screen.queryByTestId("composer-plus-submenu-connectors")).toBeNull();
    expect(within(plusMenu).getByText("连接器").closest("button")!.className).toContain("bg-hover");

    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "Enter" });

    const pluginsSub = screen.getByTestId("composer-plus-submenu-plugins");
    expect(conversationCol.contains(pluginsSub)).toBe(false);
    const pluginItems = within(pluginsSub).getAllByRole("menuitemcheckbox");
    expect(pluginItems[0]!.getAttribute("data-highlighted")).toBe("true");
    expect(pluginItems[1]!.textContent).toContain("已停用");

    // 5. Plugins 子菜单内 ArrowDown -> Enter 切换启用状态，ArrowUp 回到首项
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => {
      expect(fakeClient.call).toHaveBeenCalledWith("settings.update", {
        plugins: expect.arrayContaining([
          expect.objectContaining({ id: "plg-2", enabled: true })
        ])
      });
      expect(within(pluginsSub).getAllByRole("menuitemcheckbox")[1]!.textContent).toContain("已启用");
    });

    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(within(pluginsSub).getAllByRole("menuitemcheckbox")[0]!.getAttribute("data-highlighted")).toBe("true");

    // 6. 按 Escape 仅收起 + 浮层，不应误关闭已打开的 Side Chat 抽屉
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByTestId("composer-plus-menu")).toBeNull();
    expect(screen.queryByTestId("composer-plus-submenu-plugins")).toBeNull();
    expect(useHarnessStore.getState().sideChatOpen).toBe(true);

    // 7. 鼠标 hover 再 click Connectors 不会因先触发 hover 而把子菜单关闭
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    const connectorsBtn = within(screen.getByTestId("composer-plus-menu")).getByRole("menuitem", {
      name: /连接器/
    });
    fireEvent.mouseEnter(connectorsBtn);
    fireEvent.click(connectorsBtn);
    expect(screen.getByTestId("composer-plus-submenu-connectors")).toBeTruthy();

    // 外部点击应正常收起
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId("composer-plus-menu")).toBeNull();
  });

  it("Connectors 与 Plugins 为空时键盘进入子菜单、移动与返回不会异常", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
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
        gateways: []
      },
      sessions: [],
      sideChatOpen: false
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    const textarea = screen.getByTestId("composer-input");

    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "ArrowRight" });
    expect(screen.getByRole("menuitem", { name: "添加连接器" })).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "ArrowLeft" });
    expect(screen.queryByRole("menuitem", { name: "添加连接器" })).toBeNull();

    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(screen.getByRole("menuitem", { name: "管理插件" })).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByTestId("composer-plus-menu")).toBeNull();
  });
});

describe("packages/ui Composer + 级联子菜单底边夹紧与 Settings 入口全键盘可达性 (#76)", () => {
  it("computePlusSubMenuPosition 夹紧底部触发项使底边不越过 mainRect.bottom 并计算 maxHeight 避免遮挡 Composer", () => {
    const mainPos = computePlusMenuPosition(
      { left: 260, top: 800, bottom: 856 },
      { width: 256, height: 220 },
      { width: 1440, height: 900 }
    );
    const mainRect = {
      left: mainPos.left,
      top: mainPos.top,
      right: mainPos.left + 256,
      bottom: mainPos.top + 220,
      width: 256,
      height: 220
    };
    expect(mainRect.bottom).toBeLessThan(800);

    // 底部 Connectors / Plugins 触发项，子菜单高 160px 时底边必须向上收口贴紧 mainRect.bottom
    const bottomTriggered = computePlusSubMenuPosition(
      mainRect,
      { top: mainRect.bottom - 38, bottom: mainRect.bottom - 4 },
      { width: 224, height: 160 },
      { width: 1440, height: 900 }
    );
    expect(bottomTriggered.top + 160).toBeLessThanOrEqual(mainRect.bottom);
    expect(bottomTriggered.top).toBe(mainRect.bottom - 160);

    // 超长列表场景下通过 maxHeight 限制并用滚动承载，依然不得穿透 mainRect.bottom 或视口顶边距
    const overflowing = computePlusSubMenuPosition(
      mainRect,
      { top: mainRect.bottom - 38, bottom: mainRect.bottom - 4 },
      { width: 224, height: 980 },
      { width: 1440, height: 900 }
    );
    expect(overflowing.top).toBe(8);
    expect(overflowing.maxHeight).toBe(mainRect.bottom - 8);
    expect(overflowing.top + overflowing.maxHeight).toBe(mainRect.bottom);

    // 主菜单靠右侧时向左翻转且底部仍然不超过 mainRect.bottom
    const flipped = computePlusSubMenuPosition(
      { left: 1160, top: 520, right: 1416, bottom: 740, width: 256, height: 220 },
      { top: 700, bottom: 734 },
      { width: 224, height: 150 },
      { width: 1440, height: 900 }
    );
    expect(flipped.left).toBe(1160 - 224 - 8);
    expect(flipped.top + 150).toBeLessThanOrEqual(740);
  });

  it("空连接器态下可通过键盘高亮并回车触发 Add Connector in Settings 打开 Settings MCP", async () => {
    const scrollIntoViewMock = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewMock;
    try {
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        connected: true,
        settingsModalOpen: false,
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
        },
        sessions: []
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);
      const textarea = screen.getByTestId("composer-input");

      fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowRight" });

      const sub = screen.getByTestId("composer-plus-submenu-connectors");
      const addItem = within(sub).getByRole("menuitem", { name: "添加连接器" });
      expect(addItem.getAttribute("data-highlighted")).toBe("true");
      expect(scrollIntoViewMock).toHaveBeenCalled();

      fireEvent.keyDown(textarea, { key: "Enter" });
      const dialog = await screen.findByRole("dialog", { name: "设置" });
      expect(within(dialog).getByLabelText("MCP 连接器名称")).toBe(document.activeElement);
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("有连接器态下 ArrowDown 到 Manage Connectors in Settings 具备高亮与 Enter 跳转能力", async () => {
    const scrollIntoViewMock = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewMock;
    try {
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        connected: true,
        settingsModalOpen: false,
        settingsFocusSection: null,
        settings: {
          activeModelId: "",
          providers: [],
          models: [],
          systemInstructions: "",
          permissionMode: "auto",
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          mcpServers: [
            { id: "m1", name: "Context7", transport: "stdio", enabled: true, toolCount: 2 },
            { id: "m2", name: "Github MCP", transport: "sse", enabled: false, toolCount: 1 }
          ],
          plugins: [],
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          activeGatewayId: "local-daemon",
          gateways: []
        },
        sessions: []
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);
      const textarea = screen.getByTestId("composer-input");

      fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowRight" });

      const sub = screen.getByTestId("composer-plus-submenu-connectors");
      const toggleItems = within(sub).getAllByRole("menuitemcheckbox");
      const actionItems = within(sub).getAllByRole("menuitem");
      expect(toggleItems).toHaveLength(2);
      expect(actionItems).toHaveLength(1);
      expect(actionItems[0]!.textContent).toContain("前往设置管理连接器");

      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(actionItems[0]!.getAttribute("data-highlighted")).toBe("true");
      expect(scrollIntoViewMock).toHaveBeenCalled();

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(toggleItems[1]!.getAttribute("data-highlighted")).toBe("true");
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(actionItems[0]!.getAttribute("data-highlighted")).toBe("true");

      fireEvent.keyDown(textarea, { key: "Enter" });
      const dialog = await screen.findByRole("dialog", { name: "设置" });
      expect(within(dialog).getByRole("button", { name: "添加连接器" })).toBe(document.activeElement);
      expect(within(dialog).getByTestId("settings-mcp-section")).toBeTruthy();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });
});

describe("packages/ui 运行中主输入框停止与补充指令", () => {
  const realSteerRun = useHarnessStore.getState().steerRun;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      steerRun: realSteerRun,
      activeSessionId: null,
      activeSessionStatus: "idle",
      sessions: [],
      sendShortcut: "enter"
    });
    vi.restoreAllMocks();
  });

  it("运行中在主输入框停止和补充指令，且保留草稿及输入法保护", async () => {
    const abortRun = vi.spyOn(useHarnessStore.getState(), "abortRun").mockResolvedValue();
    const steerRun = vi.fn(async () => {});
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      activeSessionId: "sess-steer-44",
      activeSessionStatus: "running",
      sendShortcut: "enter",
      sessions: [
        {
          id: "sess-steer-44",
          title: "Running Steer Session",
          status: "running",
          permissionMode: "auto",
          workspaceRoot: "/tmp/ws",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      steerRun
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const capsule = within(screen.getByTestId("composer-capsule"));
    const steerInput = capsule.getByRole("textbox", { name: "向运行中的助手发送补充指令" });
    expect(steerInput).toBe(screen.getByTestId("composer-input"));
    expect(screen.getAllByRole("button", { name: "停止" })).toEqual([capsule.getByTestId("composer-stop-btn")]);
    expect(capsule.queryByRole("button", { name: "发送消息" })).toBeNull();
    expect(capsule.queryByRole("button", { name: "发送补充指令" })).toBeNull();

    setComposerInputValue(steerInput, "zhongwen");
    fireEvent.click(capsule.getByRole("button", { name: "停止" }));
    expect(abortRun).toHaveBeenCalledExactlyOnceWith();
    expect(steerRun).not.toHaveBeenCalled();
    expect(getComposerInputValue(steerInput)).toBe("zhongwen");

    fireEvent.keyDown(steerInput, { key: "Enter", isComposing: true });
    expect(steerRun).not.toHaveBeenCalled();
    expect(getComposerInputValue(steerInput)).toBe("zhongwen");

    fireEvent.compositionStart(steerInput);
    fireEvent.keyDown(steerInput, { key: "Enter" });
    fireEvent.keyDown(steerInput, { key: "Enter", keyCode: 229 });
    expect(steerRun).not.toHaveBeenCalled();
    expect(getComposerInputValue(steerInput)).toBe("zhongwen");
    fireEvent.compositionEnd(steerInput);

    fireEvent.keyDown(steerInput, { key: "Enter", shiftKey: true });
    expect(steerRun).not.toHaveBeenCalled();
    expect(getComposerInputValue(steerInput)).toBe("zhongwen\n");

    // 3. 普通 Enter 提交纠偏并清空输入
    setComposerInputValue(steerInput, "Focus on unit tests");
    fireEvent.keyDown(steerInput, { key: "Enter" });
    await waitFor(() => {
      expect(steerRun).toHaveBeenCalledTimes(1);
    });
    expect(steerRun).toHaveBeenLastCalledWith("Focus on unit tests");
    expect(getComposerInputValue(steerInput)).toBe("");

    setComposerInputValue(steerInput, "Skip lint step");
    const steerSendBtn = capsule.getByRole("button", { name: "发送补充指令" });
    expect(steerSendBtn.getAttribute("title")).toBe("发送补充指令");
    fireEvent.click(steerSendBtn);
    fireEvent.keyDown(steerInput, { key: "Enter" });
    await waitFor(() => expect(getComposerInputValue(steerInput)).toBe(""));
    expect(steerRun).toHaveBeenCalledTimes(2);
    expect(steerRun).toHaveBeenLastCalledWith("Skip lint step");

    act(() => useHarnessStore.setState({ sendShortcut: "ctrl_enter" }));
    steerRun.mockRejectedValueOnce(new Error("网络不可用"));
    setComposerInputValue(steerInput, "保留这条补充指令");
    fireEvent.keyDown(steerInput, { key: "Enter" });
    expect(steerRun).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(steerInput, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(screen.getByTestId("workbench-toast").textContent).toContain("发送补充指令失败"));
    expect(steerRun).toHaveBeenCalledTimes(3);

    act(() => useHarnessStore.setState({ activeSessionStatus: "paused" }));
    expect(capsule.queryByRole("button", { name: "停止" })).toBeNull();
    expect(capsule.getByRole("button", { name: "发送消息" })).toBeTruthy();
    expect(getComposerInputValue(steerInput)).toBe("保留这条补充指令\n");
  });
});

describe("packages/ui 对话框底栏工作目录菜单与 Worktree 开关", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    useHarnessStore.setState({
      init: REAL_INIT,
      activeSessionId: null,
      activeEphemeralSession: null,
      sessions: [],
      messages: [],
      pendingSessionUseWorktree: false,
      pendingSessionIsEphemeral: false,
      recentWorkspaceRoots: [],
      environment: null
    });
  });

  it("renders workspace folder popover, searches/switches recent folders, toggles git branches, and manages Worktree checkbox states", async () => {
    const now = "2026-11-28T12:00:00.000Z";
    const repoEnv: EnvironmentInfo = {
      hostLabel: "This computer",
      mode: "local",
      platform: "win32",
      workspaceRoots: ["D:/work/tracking_harness"],
      activeRoot: "D:/work/tracking_harness",
      isGitRepo: true,
      gitRepoRoot: "D:/work/tracking_harness",
      gitBranch: "main",
      vncAvailable: false
    };
    const otherEnv: EnvironmentInfo = {
      hostLabel: "This computer",
      mode: "local",
      platform: "win32",
      workspaceRoots: ["D:/work/chatd-v13"],
      activeRoot: "D:/work/chatd-v13",
      isGitRepo: false,
      vncAvailable: false
    };
    const projectMain: Project = {
      id: "proj-main",
      name: "Tracking Harness",
      directories: [
        {
          id: "pdir-1",
          path: "D:/work/tracking_harness",
          isPrimary: true,
          sortOrder: 0,
          addedAt: now
        }
      ],
      createdAt: now,
      updatedAt: now
    };
    const projectChatd: Project = {
      id: "proj-chatd",
      name: "chatd-v13",
      directories: [
        {
          id: "pdir-2",
          path: "D:/work/chatd-v13",
          isPrimary: true,
          sortOrder: 0,
          addedAt: now
        }
      ],
      createdAt: now,
      updatedAt: now
    };
    const regularSession: SessionSummary = {
      id: "sess-reg-footer",
      title: "普通已有会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "D:/work/tracking_harness",
      projectId: projectMain.id,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    let serverProjects: Project[] = [projectMain, projectChatd];
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.mount") {
        return params?.rootPath === "D:/work/chatd-v13" ? otherEnv : repoEnv;
      }
      if (method === "project.list") {
        return serverProjects;
      }
      if (method === "project.create") {
        const created: Project = {
          id: "proj-picked",
          name: String(params?.name ?? "picked-repo"),
          directories: Array.isArray(params?.directoryPaths)
            ? (params.directoryPaths as string[]).map((p, idx) => ({
                id: `pdir-new-${idx}`,
                path: p,
                isPrimary: idx === 0,
                sortOrder: idx,
                addedAt: now
              }))
            : [],
          createdAt: now,
          updatedAt: now
        };
        serverProjects = [created, ...serverProjects];
        return created;
      }
      if (method === "workspace.gitBranches") {
        return {
          isGitRepo: true,
          currentBranch: "main",
          branches: [
            { name: "main", current: true },
            { name: "feat/footer-popover", current: false }
          ]
        };
      }
      if (method === "workspace.checkoutBranch") {
        return {
          ...repoEnv,
          gitBranch: String(params?.branch ?? "main")
        };
      }
      if (method === "workspace.tree") return [];
      if (method === "skills.list") return [];
      if (method === "memories.list") return [];
      if (method === "workspace.contextPreview") return null;
      if (method === "session.get") {
        return {
          session: regularSession,
          events: [],
          artifacts: [],
          diffs: [],
          todos: [],
          environment: repoEnv
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      activeSessionId: null,
      activeEphemeralSession: null,
      pendingSessionProjectId: projectMain.id,
      pendingSessionUseWorktree: false,
      pendingSessionIsEphemeral: false,
      sessions: [regularSession],
      projects: serverProjects,
      recentWorkspaceRoots: ["D:/work/tracking_harness", "D:/work/chatd-v13"],
      environment: repoEnv,
      settings: {
        activeModelId: "prov-1::gpt",
        permissionMode: "auto",
        systemInstructions: "",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        providers: [{ id: "prov-1", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "prov-1::gpt",
            providerId: "prov-1",
            provider: "mock",
            model: "mock-model",
            label: "Mock Model",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: [],
        worktreePreferences: { worktreeBranchPrefix: "th/", defaultUseWorktree: false, defaultAllowRemoteControl: true }
      }
    });

    const pickFolderMock = vi.fn(async () => "D:/work/picked-repo");
    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    render(<WorkbenchLayout platformBridge={{ ...bridge, pickFolder: pickFolderMock }} />);

    // 1. 底栏展示当前项目按钮、独立 Git 分支按钮与 Worktree 开关
    expect(screen.queryByTestId("composer-send-shortcut-hint")).toBeNull();
    const wsBtn = screen.getByTestId("composer-workspace-btn");
    expect(wsBtn.textContent).toContain("Tracking Harness");
    expect(wsBtn.getAttribute("title")).toContain("D:/work/tracking_harness");
    expect(screen.getByTestId("composer-worktree-toggle")).toBeTruthy();

    // 2. 点击独立 Git 分支按钮弹出分支菜单并切换分支
    const branchBtn = screen.getByTestId("composer-branch-btn");
    expect(branchBtn.textContent).toContain("main");
    fireEvent.click(branchBtn);

    const branchPopover = await screen.findByTestId("composer-branch-popover");
    await waitFor(() => {
      expect(within(branchPopover).getAllByTestId("workspace-branch-option")).toHaveLength(2);
    });
    const featOption = within(branchPopover)
      .getAllByTestId("workspace-branch-option")
      .find((el) => el.getAttribute("data-branch-name") === "feat/footer-popover");
    expect(featOption).toBeTruthy();
    await act(async () => {
      fireEvent.click(featOption!);
    });
    expect(call).toHaveBeenCalledWith("workspace.checkoutBranch", {
      branch: "feat/footer-popover"
    });
    expect(useHarnessStore.getState().environment?.gitBranch).toBe("feat/footer-popover");

    // 3. 点击项目按钮弹出项目菜单：支持搜索项目并切换项目（且不再内嵌分支菜单）
    fireEvent.click(wsBtn);
    const popover = await screen.findByTestId("composer-workspace-popover");
    expect(within(popover).queryByTestId("workspace-branch-trigger")).toBeNull();
    expect(within(popover).getAllByTestId("workspace-project-item").length).toBeGreaterThanOrEqual(2);

    const searchInput = within(popover).getByTestId("workspace-folder-search-input");
    fireEvent.change(searchInput, { target: { value: "chatd" } });
    const filteredItems = within(popover).getAllByTestId("workspace-project-item");
    expect(filteredItems).toHaveLength(1);
    expect(filteredItems[0]!.textContent).toContain("chatd-v13");

    // 4. 切换至非 Git 项目后，隐藏独立分支按钮与 Worktree 开关
    await act(async () => {
      fireEvent.click(within(filteredItems[0]!).getByRole("menuitem"));
    });
    expect(call).toHaveBeenCalledWith("workspace.mount", { rootPath: "D:/work/chatd-v13" });
    expect(screen.getByTestId("composer-workspace-btn").textContent).toContain("chatd-v13");
    expect(screen.queryByTestId("composer-branch-btn")).toBeNull();
    expect(screen.queryByTestId("composer-worktree-toggle")).toBeNull();

    // 点击「新建项目」弹出对话框，点击选择文件夹调用 platformBridge.pickFolder
    fireEvent.click(screen.getByTestId("composer-workspace-btn"));
    const popover3 = await screen.findByTestId("composer-workspace-popover");
    fireEvent.click(within(popover3).getByTestId("workspace-create-project-btn"));
    const createDialog = await screen.findByTestId("create-project-dialog");
    await act(async () => {
      fireEvent.click(within(createDialog).getByTestId("create-project-pick-dir-btn"));
    });
    expect(pickFolderMock).toHaveBeenCalledTimes(1);

    // 5. 选中已有普通会话后隐藏 Worktree 开关
    await act(async () => {
      await useHarnessStore.getState().selectSession(regularSession.id, true);
    });
    expect(screen.queryByTestId("composer-worktree-toggle")).toBeNull();
  });

  it("本地对话模式下带 Worktree 会话切换项目后同步更新会话根目录与底栏显示，且次要刷新异常不误报失败", async () => {
    const now = "2026-11-30T08:00:00.000Z";
    const projAlpha: Project = {
      id: "proj-alpha",
      name: "repo-alpha",
      directories: [
        { id: "d1", path: "D:/work/repo-alpha", isPrimary: true, sortOrder: 0, addedAt: now }
      ],
      createdAt: now,
      updatedAt: now
    };
    const projPicked: Project = {
      id: "proj-picked",
      name: "picked-folder",
      directories: [
        { id: "d2", path: "D:/work/picked-folder", isPrimary: true, sortOrder: 0, addedAt: now }
      ],
      createdAt: now,
      updatedAt: now
    };
    const wtSession: SessionSummary = {
      id: "sess-local-wt",
      title: "本地 Worktree 会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "D:/work/worktrees/wt-1",
      projectId: projAlpha.id,
      worktree: {
        path: "D:/work/worktrees/wt-1",
        branch: "th/demo",
        repoRoot: "D:/work/repo-alpha",
        baseBranch: "main"
      },
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const nextEnv: EnvironmentInfo = {
      hostLabel: "本机",
      mode: "local",
      platform: "win32 (x64)",
      workspaceRoots: ["D:/work/picked-folder"],
      activeRoot: "D:/work/picked-folder",
      isGitRepo: false,
      vncAvailable: false
    };
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.setProject") {
        expect(params).toEqual({ sessionId: wtSession.id, projectId: projPicked.id });
        return {
          session: {
            ...wtSession,
            projectId: projPicked.id,
            workspaceRoot: "D:/work/picked-folder",
            worktree: undefined
          },
          environment: nextEnv
        };
      }
      if (method === "project.list") return [projPicked, projAlpha];
      if (method === "workspace.tree") {
        throw new Error("Tree load timeout");
      }
      if (method === "skills.list") {
        throw new Error("Skills list unavailable");
      }
      if (method === "memories.list") return [];
      if (method === "workspace.contextPreview") return null;
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: false,
      executionMode: "local-daemon",
      sessions: [wtSession],
      localSessions: [wtSession],
      projects: [projAlpha, projPicked],
      activeSessionId: wtSession.id,
      activeSessionStatus: "idle",
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32 (x64)",
        workspaceRoots: ["D:/work/worktrees/wt-1"],
        activeRoot: "D:/work/worktrees/wt-1",
        isGitRepo: true,
        gitRepoRoot: "D:/work/repo-alpha",
        gitBranch: "th/demo",
        vncAvailable: false
      }
    });

    const bridge = createBrowserPlatformBridge({
      isDesktop: true,
      runtimeMode: "local-daemon",
      platform: "windows"
    });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 初始展示原项目名
    expect(screen.getByTestId("composer-workspace-btn").textContent).toContain("repo-alpha");

    // 点击项目选择器 -> 切换到 picked-folder 项目
    fireEvent.click(screen.getByTestId("composer-workspace-btn"));
    const popover = await screen.findByTestId("composer-workspace-popover");
    const targetProjectItem = within(popover)
      .getAllByTestId("workspace-project-item")
      .find((el) => el.getAttribute("data-project-id") === projPicked.id);
    await act(async () => {
      fireEvent.click(within(targetProjectItem!).getByRole("menuitem"));
    });

    await waitFor(() => {
      expect(screen.getByTestId("composer-workspace-btn").textContent).toContain("picked-folder");
    });
    const updatedSession = useHarnessStore
      .getState()
      .sessions.find((s) => s.id === wtSession.id);
    expect(updatedSession?.projectId).toBe(projPicked.id);
    expect(updatedSession?.workspaceRoot).toBe("D:/work/picked-folder");
    expect(updatedSession?.worktree).toBeUndefined();
    expect(useHarnessStore.getState().connected).toBe(true);
    expect(useHarnessStore.getState().toastMessage?.text).toContain("已切换项目");
    expect(call).toHaveBeenCalledWith("workspace.tree", {
      sessionId: wtSession.id,
      maxDepth: 3
    });
  });

  it("任务运行中点击新建项目不触发目录选择并给出中文提示", async () => {
    const now = "2026-11-30T08:05:00.000Z";
    const runningSession: SessionSummary = {
      id: "sess-running-pick",
      title: "运行中会话",
      status: "running",
      permissionMode: "auto",
      workspaceRoot: "D:/work/repo-alpha",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const pickFolderMock = vi.fn(async () => "D:/work/other");

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      executionMode: "local-daemon",
      sessions: [runningSession],
      activeSessionId: runningSession.id,
      activeSessionStatus: "running"
    });

    const bridge = createBrowserPlatformBridge({
      isDesktop: true,
      runtimeMode: "local-daemon",
      platform: "windows"
    });
    render(<WorkbenchLayout platformBridge={{ ...bridge, pickFolder: pickFolderMock }} />);

    fireEvent.click(screen.getByTestId("composer-workspace-btn"));
    const popover = await screen.findByTestId("composer-workspace-popover");
    fireEvent.click(within(popover).getByTestId("workspace-create-project-btn"));

    expect(pickFolderMock).not.toHaveBeenCalled();
    expect(useHarnessStore.getState().toastMessage?.text).toContain("任务运行中暂不支持切换项目");
  });

  it("发送消息后 0ms 乐观渲染单行动态过程栏，随思考与工具调用实时跳变且交错渲染不刷屏", async () => {
    const now = "2026-11-28T06:09:59.000Z";
    const sess: SessionSummary = {
      id: "sess-stream-ux",
      title: "Streaming Activity UX",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "D:/work/tracking_harness",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    let resolveSendRpc!: (val: { runId: string; accepted: boolean }) => void;
    const sendRpcPromise = new Promise<{ runId: string; accepted: boolean }>((resolve) => {
      resolveSendRpc = resolve;
    });

    const call = vi.fn(async (method: string) => {
      if (method === "session.send") return sendRpcPromise;
      if (method === "session.list") return [sess];
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      viewDensity: "normal",
      messages: [],
      settings: {
        activeModelId: "prov-1::gpt",
        permissionMode: "auto",
        systemInstructions: "",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        providers: [{ id: "prov-1", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "prov-1::gpt",
            providerId: "prov-1",
            provider: "mock",
            model: "mock-model",
            label: "Mock Model",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: [],
        worktreePreferences: { worktreeBranchPrefix: "th/", defaultUseWorktree: false, defaultAllowRemoteControl: true }
      },
      lastSeenSeq: 0
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 发起发送但服务端尚未返回首包：0ms 立即展示用户气泡与单行「正在思考…」状态栏
    let sendDonePromise!: Promise<boolean>;
    act(() => {
      sendDonePromise = useHarnessStore.getState().sendMessage("重构流式过程展示");
    });

    expect(screen.getByText("重构流式过程展示")).toBeTruthy();
    const activityBar = screen.getByTestId("agent-activity-bar");
    expect(activityBar.getAttribute("data-activity-state")).toBe("running");
    expect(screen.getByTestId("agent-activity-label").textContent).toBe("正在思考…");
    expect(screen.queryByTestId("agent-activity-drawer")).toBeNull();
    const toggleBtn = screen.getByTestId("agent-activity-toggle");
    expect(toggleBtn.className).not.toContain("border");
    expect(toggleBtn.className).not.toContain("bg-sidebar");
    expect(screen.queryByTestId("agent-activity-step-count")).toBeNull();

    // 2. 服务端推送 message.user 与思考分片：乐观气泡平滑对账不重复，单行文案实时跟随最新思考行
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 1,
        sessionId: sess.id,
        runId: "run-s1",
        timestamp: "2026-11-28T06:10:00.000Z",
        event: {
          type: "message.user",
          messageId: "usr-real-1",
          content: "重构流式过程展示",
          attachments: []
        }
      });
      apply({
        seq: 2,
        sessionId: sess.id,
        runId: "run-s1",
        timestamp: "2026-11-28T06:10:00.200Z",
        event: {
          type: "reasoning.delta",
          messageId: "ast-real-1",
          delta: "第一步：检查协议层事件定义\n第二步：定位 ChatThread 渲染入口",
          segmentIndex: 0
        }
      });
    });

    expect(container.querySelectorAll('[data-message-role="user"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-message-role="assistant"]')).toHaveLength(1);
    expect(screen.getByTestId("agent-activity-label").textContent).toBe(
      "正在思考 · 第二步：定位 ChatThread 渲染入口"
    );

    // 3. 工具启动首帧空参数 -> tool.updated 增量补全文件路径：仍在同一行动态刷新目标文件名且无 N/M 步计数
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 3,
        sessionId: sess.id,
        runId: "run-s1",
        timestamp: "2026-11-28T06:10:00.500Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-edit-1",
          toolName: "edit_file",
          args: {},
          category: "filesystem",
          messageId: "ast-real-1",
          segmentIndex: 0
        }
      });
    });
    expect(screen.getByTestId("agent-activity-label").textContent).toBe("正在编辑 文件");
    expect(screen.queryByTestId("agent-activity-step-count")).toBeNull();

    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 4,
        sessionId: sess.id,
        runId: "run-s1",
        timestamp: "2026-11-28T06:10:00.700Z",
        event: {
          type: "tool.updated",
          toolCallId: "tc-edit-1",
          toolName: "edit_file",
          args: { file_path: "/packages/ui/src/components/ChatThread.tsx" },
          messageId: "ast-real-1",
          segmentIndex: 0
        }
      });
    });
    expect(screen.getByTestId("agent-activity-label").textContent).toBe(
      "正在编辑 components/ChatThread.tsx"
    );

    // 4. 工具完成 + 过渡正文 + 第二段工具执行 + 最终正文：呈现交错时间线且每段过程仅占一行淡过程，无「调用了 N 个工具」
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 5,
        sessionId: sess.id,
        runId: "run-s1",
        timestamp: "2026-11-28T06:10:02.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-edit-1",
          toolName: "edit_file",
          result: "Edited ChatThread.tsx",
          durationMs: 120,
          isError: false,
          messageId: "ast-real-1"
        }
      });
      apply({
        seq: 6,
        sessionId: sess.id,
        runId: "run-s1",
        timestamp: "2026-11-28T06:10:02.200Z",
        event: {
          type: "token.delta",
          messageId: "ast-real-1",
          delta: "已完成组件改造，接下来运行单元测试验证：",
          segmentIndex: 1
        }
      });
      apply({
        seq: 7,
        sessionId: sess.id,
        runId: "run-s1",
        timestamp: "2026-11-28T06:10:02.500Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-exec-2",
          toolName: "execute",
          args: { command: "pnpm test" },
          category: "shell",
          messageId: "ast-real-1",
          segmentIndex: 2
        }
      });
    });

    const barsDuringStep2 = screen.getAllByTestId("agent-activity-bar");
    expect(barsDuringStep2).toHaveLength(2);
    expect(within(barsDuringStep2[0]!).getByTestId("agent-activity-label").textContent).toBe(
      "编辑了 components/ChatThread.tsx"
    );
    expect(within(barsDuringStep2[0]!).getByTestId("agent-activity-label").textContent).not.toContain(
      "调用了"
    );
    expect(within(barsDuringStep2[1]!).getByTestId("agent-activity-label").textContent).toBe(
      "正在执行命令 pnpm test"
    );
    expect(screen.getByText("已完成组件改造，接下来运行单元测试验证：")).toBeTruthy();

    await act(async () => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 8,
        sessionId: sess.id,
        runId: "run-s1",
        timestamp: "2026-11-28T06:10:03.500Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-exec-2",
          toolName: "execute",
          result: "All tests passed",
          durationMs: 950,
          isError: false,
          messageId: "ast-real-1"
        }
      });
      apply({
        seq: 9,
        sessionId: sess.id,
        runId: "run-s1",
        timestamp: "2026-11-28T06:10:03.700Z",
        event: {
          type: "token.delta",
          messageId: "ast-real-1",
          delta: "\n\n所有测试均已通过。",
          segmentIndex: 3
        }
      });
      apply({
        seq: 10,
        sessionId: sess.id,
        runId: "run-s1",
        timestamp: "2026-11-28T06:10:03.900Z",
        event: {
          type: "message.completed",
          messageId: "ast-real-1",
          content: "已完成组件改造，接下来运行单元测试验证：\n\n所有测试均已通过。",
          reasoning: "第一步：检查协议层事件定义\n第二步：定位 ChatThread 渲染入口"
        }
      });
      apply({
        seq: 11,
        sessionId: sess.id,
        runId: "run-s1",
        timestamp: "2026-11-28T06:10:04.000Z",
        event: { type: "session.status", status: "idle" }
      });
      resolveSendRpc({ runId: "run-s1", accepted: true });
      await sendDonePromise;
    });

    // 整轮对话仍然只有 1 条助手消息气泡，内部包含 2 条单行过程 + 2 段正文
    expect(container.querySelectorAll('[data-message-role="assistant"]')).toHaveLength(1);
    expect(screen.getByText("所有测试均已通过。")).toBeTruthy();

    // 5. 点击第一条单行过程展开步骤列表（max-h-72 + slim-scroll），步骤先展示可读文字而非直接铺 JSON
    const firstToggle = screen.getAllByTestId("agent-activity-toggle")[0]!;
    fireEvent.click(firstToggle);
    const drawer = screen.getByTestId("agent-activity-drawer");
    expect(drawer.className).toContain("max-h-72");
    expect(drawer.className).toContain("slim-scroll");
    expect(screen.getByTestId("agent-reasoning-content").textContent).toContain(
      "第一步：检查协议层事件定义"
    );
    const editStep = container.querySelector('[data-tool-call-id="tc-edit-1"]') as HTMLElement;
    expect(editStep).toBeTruthy();
    expect(editStep.textContent).toContain("编辑了 components/ChatThread.tsx");
    expect(editStep.textContent).not.toContain("edit_file");
    expect(editStep.querySelector("pre")).toBeNull();
    // 进一步点开步骤查看可读摘要，再点击「查看原始参数」才铺开 JSON
    fireEvent.click(within(editStep).getByRole("button"));
    expect(editStep.textContent).toContain("文件：/packages/ui/src/components/ChatThread.tsx");
    expect(editStep.querySelector("pre")).toBeNull();
    fireEvent.click(within(editStep).getByTestId("tool-step-raw-toggle"));
    expect(editStep.querySelector("pre")?.textContent).toContain("file_path");

    // 6. 切换至摘要（summary）密度隐藏常规过程但保留正文；切换至详细（verbose）密度自动展开全部步骤
    act(() => {
      useHarnessStore.getState().setViewDensity("summary");
    });
    expect(screen.queryByTestId("agent-activity-bar")).toBeNull();
    expect(screen.getByText("所有测试均已通过。")).toBeTruthy();

    act(() => {
      useHarnessStore.getState().setViewDensity("verbose");
    });
    expect(screen.getAllByTestId("agent-activity-drawer")).toHaveLength(2);
  });
});
