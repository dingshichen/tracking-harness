// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HarnessSettings,
  SessionGroup,
  SessionSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { CustomizeModal, RoutinesModal, SettingsModal } from "../components/Modals.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { HarnessRpcClient } from "../client/harness-client.js";

const REAL_INIT = useHarnessStore.getState().init;

afterEach(() => {
  cleanup();
});

describe("packages/ui Workbench", () => {
  it("renders LeftSidebar, Center Chat, RightInspector, and switches modes & density", async () => {
    // 在隔离的 UI 组件测试中阻止真实网络初始化请求
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-ui-1",
          title: "Design Review",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-ui-1",
      environment: {
        hostLabel: "This computer",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["/repo"],
        activeRoot: "/repo/tracking_harness",
        gitBranch: "main",
        gitDirtyCount: 2,
        vncAvailable: false
      },
      contextSnapshot: {
        usedTokens: 147_200,
        totalTokens: 1_000_000,
        usedPercent: 15,
        categories: [
          { key: "messages", label: "Messages", tokens: 80_000, percent: 8, color: "#C96442" },
          { key: "autocompact_buffer", label: "Autocompact buffer", tokens: 150_000, percent: 15, color: "#A89F91" }
        ],
        mcpToolsList: [{ id: "m1", name: "resolve-library-id", tokens: 400 }],
        memoryFilesList: [{ id: "mem1", name: "AGENTS.md", tokens: 600 }],
        skillsList: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 验证三栏工作台及 desktop-design.md 中的元素
    expect(screen.getByLabelText("Left Sidebar")).toBeTruthy();
    expect(screen.getByLabelText("Right Inspector Sidebar")).toBeTruthy();
    expect(screen.getByText("15% used")).toBeTruthy();
    expect(screen.getByText("Autocompact buffer")).toBeTruthy();
    expect(screen.getByText("git:main")).toBeTruthy();

    // isDesktop 为 true 时显示桌面端原生窗口控件
    expect(screen.getByLabelText("Minimize")).toBeTruthy();

    // 循环切换视图密度：normal -> verbose -> summary
    const densityBtn = screen.getByTitle("Cycle View Density (Ctrl+O)");
    fireEvent.click(densityBtn);
    expect(useHarnessStore.getState().viewDensity).toBe("verbose");

    // 切换 Side Chat 抽屉
    fireEvent.click(screen.getByTitle("Open Side Chat (Ctrl+;)"));
    expect(screen.getByLabelText("Side Chat Drawer")).toBeTruthy();
  });

  it("dismisses overlays via Esc/outside click, moves + menu highlight with arrow keys, and Ctrl+U opens uploads", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-ui-overlay",
          title: "Overlay Review",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-ui-overlay",
      environment: {
        hostLabel: "This computer",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["/repo"],
        activeRoot: "/repo/tracking_harness",
        gitBranch: "main",
        gitDirtyCount: 0,
        vncAvailable: false
      },
      contextSnapshot: {
        usedTokens: 0,
        totalTokens: 1_000_000,
        usedPercent: 0,
        categories: [],
        mcpToolsList: [],
        memoryFilesList: [],
        skillsList: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 模态弹窗（ModalBackdrop 共用）：Esc 关闭
    act(() => useHarnessStore.getState().setModalOpen("search", true));
    expect(screen.getByRole("dialog", { name: "Search Conversations" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useHarnessStore.getState().searchModalOpen).toBe(false);

    // 模态弹窗：点击遮罩（弹窗外侧）关闭
    act(() => useHarnessStore.getState().setModalOpen("search", true));
    fireEvent.mouseDown(screen.getByRole("dialog", { name: "Search Conversations" }).parentElement!);
    expect(useHarnessStore.getState().searchModalOpen).toBe(false);

    // Side Chat 抽屉：Esc 关闭
    act(() => useHarnessStore.getState().setModalOpen("sideChat", true));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useHarnessStore.getState().sideChatOpen).toBe(false);

    // + 菜单：Esc 收起
    const textarea = screen.getByPlaceholderText("Type / for commands");
    fireEvent.click(screen.getByRole("button", { name: "Add context" }));
    expect(screen.getByText("Add folder")).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByText("Add folder")).toBeNull();

    // + 菜单：方向键移动高亮（默认首项，ArrowDown 后为第二项 Add folder）
    fireEvent.click(screen.getByRole("button", { name: "Add context" }));
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(screen.getByText("Add folder").closest("button")!.className.endsWith("bg-[var(--bg-hover)]")).toBe(true);

    // + 菜单：外部点击收起
    fireEvent.mouseDown(document.body);
    expect(screen.queryByText("Add folder")).toBeNull();

    // Ctrl+U：阻止浏览器默认行为（fireEvent 返回 false 表示已 preventDefault）
    expect(fireEvent.keyDown(window, { key: "u", ctrlKey: true })).toBe(false);
  });

  it("lets user add provider, fetch models in one click, and only shows enabled models in chat selector", async () => {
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
      activeGatewayId: "local-daemon",
      gateways: []
    };

    const fakeClient = {
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "settings.update") {
          serverSettings = { ...serverSettings, ...(params as Partial<HarnessSettings>) };
          return serverSettings;
        }
        if (method === "provider.fetchModels") {
          return {
            models: [
              { model: "gpt-4o", label: "GPT-4o" },
              { model: "gpt-4o-mini", label: "GPT-4o mini" }
            ]
          };
        }
        if (method === "session.updateMode") {
          const p = params as { sessionId: string; modelId?: string };
          return {
            ...useHarnessStore.getState().sessions[0]!,
            modelId: p.modelId
          };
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
      settingsModalOpen: false,
      sessions: [
        {
          id: "sess-ui-2",
          title: "Provider Flow",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-ui-2"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 初始没有启用模型：聊天对话框不应列出硬编码模型
    expect(screen.queryByLabelText("Active Model")).toBeNull();
    const configureBtn = screen.getByLabelText("Configure Model in Settings");
    expect(configureBtn).toBeTruthy();

    // 2. 打开 Settings 弹窗，添加 provider 并点击 Save & Fetch Models
    fireEvent.click(configureBtn);
    const dialog = await screen.findByRole("dialog", { name: "Settings · Providers & Gateway" });

    fireEvent.change(within(dialog).getByLabelText("Provider Name"), {
      target: { value: "My OpenAI" }
    });
    fireEvent.change(within(dialog).getByLabelText("Provider Base URL"), {
      target: { value: "https://api.openai.com/v1" }
    });
    fireEvent.change(within(dialog).getByLabelText("Provider API Key"), {
      target: { value: "sk-live-test" }
    });
    fireEvent.click(within(dialog).getByText("Save & Fetch Models"));

    // 3. 获取的模型显示在 Settings 中（默认禁用），且仍不出现在聊天选择器中
    await waitFor(() => {
      expect(within(dialog).getByLabelText("Enable model gpt-4o")).toBeTruthy();
      expect(within(dialog).getByLabelText("Enable model gpt-4o-mini")).toBeTruthy();
    });
    expect(screen.queryByLabelText("Active Model")).toBeNull();

    // 4. 仅启用 gpt-4o
    fireEvent.click(within(dialog).getByLabelText("Enable model gpt-4o"));

    await waitFor(() => {
      const modelSelect = screen.getByLabelText("Active Model") as HTMLSelectElement;
      const optionLabels = Array.from(modelSelect.options).map((o) => o.text);
      expect(optionLabels).toEqual(["GPT-4o · xhigh"]);
    });

    // 5. 禁用 provider 后，其已启用模型会从聊天选择器中移除
    fireEvent.click(within(dialog).getByLabelText("Enable provider My OpenAI"));
    await waitFor(() => {
      expect(screen.queryByLabelText("Active Model")).toBeNull();
    });
  });

  it("createBrowserPlatformBridge resolves defaultServerUrl without letting empty overrides clobber fallbacks", () => {
    const win = window as unknown as { __HARNESS_URL__?: string };
    const previous = win.__HARNESS_URL__;
    try {
      delete win.__HARNESS_URL__;
      expect(createBrowserPlatformBridge().defaultServerUrl).toBe("http://127.0.0.1:14310");
      expect(
        createBrowserPlatformBridge({ defaultServerUrl: undefined }).defaultServerUrl
      ).toBe("http://127.0.0.1:14310");
      expect(createBrowserPlatformBridge({ defaultServerUrl: "  " }).defaultServerUrl).toBe(
        "http://127.0.0.1:14310"
      );

      win.__HARNESS_URL__ = "http://127.0.0.1:14411";
      expect(
        createBrowserPlatformBridge({ defaultServerUrl: undefined }).defaultServerUrl
      ).toBe("http://127.0.0.1:14411");

      expect(
        createBrowserPlatformBridge({ defaultServerUrl: "http://127.0.0.1:14390" }).defaultServerUrl
      ).toBe("http://127.0.0.1:14390");
    } finally {
      if (previous === undefined) {
        delete win.__HARNESS_URL__;
      } else {
        win.__HARNESS_URL__ = previous;
      }
    }
  });

  it("clears and keeps focus on Composer after Send click, Enter submit, and /side command", async () => {
    const sentMessages: string[] = [];
    const sidePrompts: string[] = [];

    const fakeClient = {
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "session.send") {
          const p = params as { content: string };
          sentMessages.push(p.content);
          return {};
        }
        if (method === "session.list") {
          return useHarnessStore.getState().sessions;
        }
        if (method === "session.sideChat") {
          const p = params as { prompt: string };
          sidePrompts.push(p.prompt);
          return { answer: "Side **verified** with `ok`." };
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
    };

    const settings: HarnessSettings = {
      activeModelId: "p1::mock-echo-agent",
      providers: [
        {
          id: "p1",
          name: "Mock",
          type: "mock",
          enabled: true,
          baseUrl: ""
        }
      ],
      models: [
        {
          id: "p1::mock-echo-agent",
          providerId: "p1",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Agent",
          enabled: true,
          reasoningEffort: "xhigh",
          contextWindowTokens: 128_000,
          maxOutputTokens: 16_384,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      settings,
      sideChatOpen: false,
      sideChatMessages: [],
      sideChatLoading: false,
      sessions: [
        {
          id: "sess-composer-1",
          title: "Composer Regression",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-composer-1",
      activeSessionStatus: "idle",
      messages: [],
      artifacts: [],
      activeArtifactId: null
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const textarea = screen.getByPlaceholderText("Type / for commands") as HTMLTextAreaElement;
    const sendButton = screen.getByLabelText("Send message");

    // 1. Send via clicking the Send button
    fireEvent.change(textarea, { target: { value: "Hello via click" } });
    expect(textarea.value).toBe("Hello via click");
    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(sentMessages).toEqual(["Hello via click"]);
    });
    expect(textarea.value).toBe("");
    expect(document.activeElement).toBe(textarea);

    // 2. Send via pressing Enter
    fireEvent.change(textarea, { target: { value: "Hello via Enter" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => {
      expect(sentMessages).toEqual(["Hello via click", "Hello via Enter"]);
    });
    expect(textarea.value).toBe("");
    expect(document.activeElement).toBe(textarea);

    // 3. Execute /side command via Send button
    fireEvent.change(textarea, { target: { value: "/side quick check" } });
    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(sidePrompts).toEqual(["quick check"]);
      expect(screen.getByLabelText("Side Chat Drawer")).toBeTruthy();
    });
    expect(sentMessages).toEqual(["Hello via click", "Hello via Enter"]);
    expect(textarea.value).toBe("");
    expect(document.activeElement).toBe(textarea);
  });

  it("renders rich Markdown in Assistant replies and Artifacts preview without raw syntax markers", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-md-1",
          title: "Markdown Rendering",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 2,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-md-1",
      activeSessionStatus: "idle",
      messages: [
        {
          id: "m-user-1",
          role: "user",
          text: "Summarize architecture",
          attachments: [],
          toolCalls: [],
          diffs: [],
          createdAt: new Date().toISOString()
        },
        {
          id: "m-ast-1",
          role: "assistant",
          text: [
            "## Summary",
            "",
            "Running on **Deterministic Mock Agent** with *editorial* typography and `write_todos`.",
            "",
            "> Key architectural boundary preserved.",
            "",
            "- Engine: `harness-core`",
            "- Docs: [Design Spec](https://example.com/spec)",
            "",
            "```ts",
            "const ready = true;",
            "```"
          ].join("\n"),
          attachments: [],
          toolCalls: [],
          diffs: [],
          createdAt: new Date().toISOString()
        }
      ],
      artifacts: [
        {
          artifactId: "art-md-1",
          title: "Architecture Summary",
          kind: "markdown",
          version: 1,
          content: "# System Overview\n\n- Engine: `harness-core`\n- Status: **Verified**\n",
          createdAt: new Date().toISOString()
        }
      ],
      activeArtifactId: "art-md-1"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // Chat Markdown checks
    const main = screen.getByRole("main");
    expect(within(main).getByRole("heading", { level: 2, name: "Summary" })).toBeTruthy();
    const boldEl = within(main).getByText("Deterministic Mock Agent");
    expect(boldEl.tagName).toBe("STRONG");
    expect(within(main).getByText("editorial").tagName).toBe("EM");
    expect(within(main).getAllByText("write_todos")[0]?.tagName).toBe("CODE");
    expect(within(main).getByText("Key architectural boundary preserved.").closest("blockquote")).toBeTruthy();
    expect(within(main).getByRole("link", { name: "Design Spec" }).getAttribute("href")).toBe(
      "https://example.com/spec"
    );
    expect(within(main).queryByText(/\*\*Deterministic Mock Agent\*\*/)).toBeNull();

    // Code block copy button
    const copyCodeBtn = within(main).getByLabelText("Copy code");
    fireEvent.click(copyCodeBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("const ready = true;");
      expect(within(main).getByLabelText("Copied code")).toBeTruthy();
    });

    // Artifacts Preview Pane Markdown checks
    const artifactPane = screen.getByLabelText("Artifacts Preview Pane");
    expect(within(artifactPane).getByRole("heading", { level: 1, name: "System Overview" })).toBeTruthy();
    expect(within(artifactPane).getByText("Verified").tagName).toBe("STRONG");
    expect(within(artifactPane).getByText("harness-core").tagName).toBe("CODE");
    expect(within(artifactPane).queryByText(/# System Overview/)).toBeNull();
    expect(within(artifactPane).queryByText(/\*\*Verified\*\*/)).toBeNull();
  });
});

describe("packages/ui form state sync & feedback", () => {
  const baseSettings: HarnessSettings = {
    activeModelId: "",
    providers: [],
    models: [],
    systemInstructions: "",
    permissionMode: "auto",
    autocompactThresholdRatio: 0.82,
    autocompactBufferRatio: 0.15,
    mcpServers: [],
    plugins: [],
    activeGatewayId: "local-daemon",
    gateways: []
  };

  it("Customize 回显服务端已保存的系统指令，并给出保存结果", async () => {
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "settings.update") {
        return { ...baseSettings, ...(params as Partial<HarnessSettings>) };
      }
      return {};
    });
    useHarnessStore.setState({
      client: { call } as never,
      settings: { ...baseSettings, systemInstructions: "Always answer in concise Chinese." },
      customizeModalOpen: true,
      skills: [],
      memories: []
    });

    render(<CustomizeModal />);
    expect(screen.getByDisplayValue("Always answer in concise Chinese.")).toBeTruthy();

    fireEvent.click(screen.getByText("Save Instructions"));
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(call).toHaveBeenCalledWith("settings.update", {
      systemInstructions: "Always answer in concise Chinese."
    });
  });

  it("Routines 空表单提交时给出必填提示且不调用保存", () => {
    const upsertRoutine = vi.fn(async () => {});
    useHarnessStore.setState({ routinesModalOpen: true, routines: [], upsertRoutine });

    render(<RoutinesModal />);
    fireEvent.click(screen.getByText("Add Routine"));

    expect(screen.getByText("Routine name and prompt are required.")).toBeTruthy();
    expect(upsertRoutine).not.toHaveBeenCalled();
  });

  it("Settings 连接失败时在弹窗内展示错误，即使未加载 settings 也可见网关输入", async () => {
    useHarnessStore.setState({
      settingsModalOpen: true,
      settings: null,
      connected: false,
      connectionError: null,
      setServerUrl: vi.fn(async () => {
        useHarnessStore.setState({ connected: false, connectionError: "Failed to fetch" });
      })
    });

    render(<SettingsModal />);
    fireEvent.change(screen.getByPlaceholderText(/http:\/\/127\.0\.0\.1:14310 or/), {
      target: { value: "http://127.0.0.1:19999" }
    });
    fireEvent.click(screen.getByText("Connect"));

    expect(await screen.findByText("Failed to connect: Failed to fetch")).toBeTruthy();
  });

  it("断线顶部状态条提供 Retry 按钮，以当前网关地址重新初始化", async () => {
    const init = vi.fn(async () => {});
    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    useHarnessStore.setState({
      init,
      connected: false,
      connectionError: "Failed to fetch",
      client: { getBaseUrl: () => "http://127.0.0.1:19999", call: vi.fn(async () => ({})) } as never,
      sessions: [],
      activeSessionId: null,
      settings: baseSettings
    });

    render(<WorkbenchLayout platformBridge={bridge} />);
    init.mockClear();
    fireEvent.click(screen.getByText("Retry"));

    expect(init).toHaveBeenCalledWith("http://127.0.0.1:19999");
  });
});

describe("packages/ui 偏好持久化（刷新后保持主题与当前会话）", () => {
  const PREFS_KEY = "tracking-harness:ui-prefs";
  // 前面的用例会把 init 替换为 mock，这里在收集阶段保存真实实现
  const realInit = useHarnessStore.getState().init;

  afterEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("dark");
    useHarnessStore.setState({ theme: "light" });
    vi.restoreAllMocks();
  });

  it("切换深色主题会写入 localStorage 并同步 <html> 的 dark 类", () => {
    useHarnessStore.setState({ theme: "light" });
    useHarnessStore.getState().toggleTheme();

    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}").theme).toBe("dark");
  });

  it("init 优先恢复上次选中的会话，且该会话不存在时回退到第一个", async () => {
    const session = (id: string) => ({
      id,
      title: id,
      status: "idle",
      workbenchMode: "cowork",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const sessions = [session("sess-a"), session("sess-b")];
    vi.spyOn(HarnessRpcClient.prototype, "call").mockImplementation((async (
      method: string,
      params?: { sessionId?: string }
    ) => {
      if (method === "session.list") return sessions;
      if (method === "session.get") {
        const found = sessions.find((s) => s.id === params?.sessionId);
        return { session: found, events: [], todos: [], diffs: [], artifacts: [] };
      }
      return [];
    }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});
    useHarnessStore.setState({ init: realInit });

    localStorage.setItem(PREFS_KEY, JSON.stringify({ activeSessionId: "sess-b" }));
    await useHarnessStore.getState().init("http://127.0.0.1:19999");
    expect(useHarnessStore.getState().activeSessionId).toBe("sess-b");

    localStorage.setItem(PREFS_KEY, JSON.stringify({ activeSessionId: "sess-gone" }));
    await useHarnessStore.getState().init("http://127.0.0.1:19999");
    expect(useHarnessStore.getState().activeSessionId).toBe("sess-a");
  });
});

describe("packages/ui 中文右键菜单与会话管理功能", () => {
  it("全局阻止浏览器原生右键菜单，并在空白区域与输入框展示对应中文菜单", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText, readText: vi.fn(async () => "粘贴内容") },
      configurable: true
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-ctx-global",
          title: "全局菜单测试",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      sessionGroups: [],
      settings: null,
      sideChatOpen: false,
      activeSessionId: "sess-ctx-global",
      messages: [
        {
          id: "m-ast-code",
          role: "assistant",
          text: "```ts\nconst answer = 42;\n```",
          attachments: [],
          toolCalls: [],
          diffs: [],
          createdAt: new Date().toISOString()
        }
      ],
      workspaceTree: [
        { name: "src", path: "/src", kind: "directory", children: [{ name: "app.ts", path: "/src/app.ts", kind: "file" }] }
      ],
      openPanels: ["files"]
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 头部空白区右键应阻止原生菜单并展示工作区中文菜单
    const header = document.querySelector("header")!;
    const headerAllowed = fireEvent.contextMenu(header, { clientX: 400, clientY: 20 });
    expect(headerAllowed).toBe(false);
    const menu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(within(menu).getByText("新建对话")).toBeTruthy();
    expect(within(menu).getByText("打开侧边对话")).toBeTruthy();
    expect(within(menu).getByText("打开全局设置")).toBeTruthy();

    // 2. 输入框右键应展示中文编辑菜单并可执行全选/复制/清空
    const textarea = screen.getByPlaceholderText("Type / for commands") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Hello Context Menu" } });
    textarea.setSelectionRange(0, 5);
    const inputAllowed = fireEvent.contextMenu(textarea, { clientX: 300, clientY: 600 });
    expect(inputAllowed).toBe(false);
    const editMenu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(within(editMenu).getByText("剪切")).toBeTruthy();
    expect(within(editMenu).getByText("复制")).toBeTruthy();
    expect(within(editMenu).getByText("粘贴")).toBeTruthy();
    expect(within(editMenu).getByText("全选")).toBeTruthy();
    fireEvent.click(within(editMenu).getByText("复制"));
    expect(writeText).toHaveBeenCalledWith("Hello");

    // 3. 文件树节点右键：引用路径到输入框
    const fileBtn = screen.getByText("app.ts").closest("button")!;
    fireEvent.contextMenu(fileBtn, { clientX: 180, clientY: 200 });
    const fileMenu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(within(fileMenu).getByText("预览文件内容")).toBeTruthy();
    fireEvent.click(within(fileMenu).getByText("在对话中引用 (@路径)"));
    await waitFor(() => {
      expect(textarea.value).toContain("@/src/app.ts");
    });

    // 4. 代码块右键：复制代码 / 插入代码到输入框
    const codeEl = document.querySelector("pre code")!;
    fireEvent.contextMenu(codeEl, { clientX: 450, clientY: 320 });
    const codeMenu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(within(codeMenu).getByText("复制整段代码")).toBeTruthy();
    expect(within(codeMenu).getByText("在侧边对话中解释此代码")).toBeTruthy();
    fireEvent.click(within(codeMenu).getByText("插入代码到输入框"));
    await waitFor(() => {
      expect(textarea.value).toContain("const answer = 42;");
    });
  });

  it("对话记录右键呈现完整中文菜单并实现标记未读、置顶、重命名、分组、归档与删除功能", async () => {
    const now = new Date().toISOString();
    let dbSessions: SessionSummary[] = [
      {
        id: "sess-1",
        title: "需求讨论一",
        status: "idle",
        workbenchMode: "cowork",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 1,
        isUnread: false,
        isPinned: false,
        isArchived: false,
        createdAt: now,
        updatedAt: now
      },
      {
        id: "sess-2",
        title: "代码重构二",
        status: "idle",
        workbenchMode: "cowork",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 1,
        isUnread: false,
        isPinned: false,
        isArchived: false,
        createdAt: now,
        updatedAt: now
      }
    ];
    let dbGroups: SessionGroup[] = [];

    const fakeClient = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "session.list") return dbSessions;
        if (method === "session.get") {
          const found = dbSessions.find((s) => s.id === params?.sessionId) ?? dbSessions[0]!;
          return { session: found, events: [], todos: [], diffs: [], artifacts: [] };
        }
        if (method === "session.update") {
          const sid = String(params?.sessionId);
          dbSessions = dbSessions.map((s) => {
            if (s.id !== sid) return s;
            return {
              ...s,
              ...(params?.title !== undefined ? { title: String(params.title) } : {}),
              ...(params?.isUnread !== undefined ? { isUnread: Boolean(params.isUnread) } : {}),
              ...(params?.isPinned !== undefined ? { isPinned: Boolean(params.isPinned) } : {}),
              ...(params?.isArchived !== undefined ? { isArchived: Boolean(params.isArchived) } : {}),
              ...(params?.groupId !== undefined
                ? { groupId: params.groupId === null ? undefined : String(params.groupId) }
                : {})
            };
          });
          return dbSessions.find((s) => s.id === sid)!;
        }
        if (method === "session.delete") {
          const sid = String(params?.sessionId);
          dbSessions = dbSessions.filter((s) => s.id !== sid);
          return { deleted: true };
        }
        if (method === "sessionGroup.list") return dbGroups;
        if (method === "sessionGroup.create") {
          const grp = {
            id: `grp-${dbGroups.length + 1}`,
            name: String(params?.name ?? "分组"),
            sortOrder: dbGroups.length,
            createdAt: now,
            updatedAt: now
          };
          dbGroups = [...dbGroups, grp];
          return grp;
        }
        if (method === "sessionGroup.delete") {
          const gid = String(params?.groupId);
          dbGroups = dbGroups.filter((g) => g.id !== gid);
          dbSessions = dbSessions.map((s) =>
            s.groupId === gid ? { ...s, groupId: undefined } : s
          );
          return { deleted: true };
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
      sessions: dbSessions,
      sessionGroups: [],
      settings: null,
      activeSessionId: "sess-1"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const sidebar = screen.getByLabelText("Left Sidebar");

    // 1. 右键“需求讨论一”：检查与截图完全一致的中文菜单项与快捷键提示
    const row1 = sidebar.querySelector('[data-session-id="sess-1"]')!;
    fireEvent.contextMenu(row1, { clientX: 120, clientY: 220 });
    const menu1 = screen.getByRole("menu", { name: "上下文菜单" });
    expect(within(menu1).getByText("标记为未读")).toBeTruthy();
    expect(within(menu1).getByText("U")).toBeTruthy();
    expect(within(menu1).getByText("置顶")).toBeTruthy();
    expect(within(menu1).getByText("P")).toBeTruthy();
    expect(within(menu1).getByText("重命名")).toBeTruthy();
    expect(within(menu1).getByText("R")).toBeTruthy();
    expect(within(menu1).getByText("移动到分组")).toBeTruthy();
    expect(within(menu1).getByText("归档")).toBeTruthy();
    expect(within(menu1).getByText("A")).toBeTruthy();
    expect(within(menu1).getByText("删除")).toBeTruthy();
    expect(within(menu1).getByText("D")).toBeTruthy();

    // 2. 点击“标记为未读”并验证未读标记，点击该会话后自动清除
    fireEvent.click(within(menu1).getByText("标记为未读"));
    await waitFor(() => {
      expect(within(sidebar).getByLabelText("未读")).toBeTruthy();
    });
    // 再次右键应显示“标记为已读”
    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-1"]')!, {
      clientX: 120,
      clientY: 220
    });
    expect(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("标记为已读")).toBeTruthy();
    // 按键盘快捷键 P 置顶“需求讨论一”
    fireEvent.keyDown(window, { key: "p" });
    await waitFor(() => {
      expect(within(sidebar).getByText("置顶")).toBeTruthy();
    });

    // 3. 点击“需求讨论一”清除未读
    fireEvent.click(within(sidebar).getByText("需求讨论一"));
    await waitFor(() => {
      expect(within(sidebar).queryByLabelText("未读")).toBeNull();
    });

    // 4. 右键“代码重构二” -> 重命名（R）
    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-2"]')!, {
      clientX: 120,
      clientY: 280
    });
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("重命名"));
    const renameInput = await within(sidebar).findByLabelText("重命名对话");
    fireEvent.change(renameInput, { target: { value: "已重构会话" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    await waitFor(() => {
      expect(within(sidebar).getByText("已重构会话")).toBeTruthy();
    });

    // 5. 右键“已重构会话” -> 移动到分组 -> + 新建分组...
    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-2"]')!, {
      clientX: 120,
      clientY: 280
    });
    fireEvent.mouseEnter(
      within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("移动到分组").closest("button")!
    );
    const subMenu = screen.getByRole("menu", { name: "子菜单" });
    fireEvent.click(within(subMenu).getByText("+ 新建分组..."));
    const groupDialog = await screen.findByRole("dialog", { name: "新建分组" });
    fireEvent.change(within(groupDialog).getByPlaceholderText(/输入分组名称/), {
      target: { value: "日常研发" }
    });
    fireEvent.click(within(groupDialog).getByText("确定"));
    await waitFor(() => {
      expect(within(sidebar).getByText("日常研发")).toBeTruthy();
    });

    // 6. 归档“需求讨论一”并验证底部“已归档”折叠区与恢复
    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-1"]')!, {
      clientX: 120,
      clientY: 220
    });
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("归档"));
    await waitFor(() => {
      expect(within(sidebar).getByText("已归档")).toBeTruthy();
    });
    fireEvent.click(within(sidebar).getByText("已归档"));
    const archivedRow = sidebar.querySelector('[data-session-id="sess-1"]')!;
    fireEvent.contextMenu(archivedRow, { clientX: 120, clientY: 420 });
    expect(
      within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("取消归档")
    ).toBeTruthy();

    // 7. 删除“需求讨论一”（点击删除 -> 二次确认）
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("删除"));
    const delDialog = await screen.findByRole("dialog", { name: "删除对话" });
    fireEvent.click(within(delDialog).getByText("确认删除"));
    await waitFor(() => {
      expect(sidebar.querySelector('[data-session-id="sess-1"]')).toBeNull();
    });
  });

  it("删除唯一激活对话后彻底清空列表且不立即重建同名占位会话，发送新消息时自动建新会话", async () => {
    const now = new Date().toISOString();
    let dbSessions: SessionSummary[] = [
      {
        id: "sess-only",
        title: "New conversation",
        status: "idle",
        workbenchMode: "cowork",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 0,
        isUnread: false,
        isPinned: false,
        isArchived: false,
        createdAt: now,
        updatedAt: now
      }
    ];
    let createdCount = 0;

    const fakeClient = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "session.delete") {
          const sid = String(params?.sessionId);
          dbSessions = dbSessions.filter((s) => s.id !== sid);
          return { deleted: true };
        }
        if (method === "session.create") {
          createdCount += 1;
          const created: SessionSummary = {
            id: `sess-auto-${createdCount}`,
            title: "New conversation",
            status: "idle",
            workbenchMode: "cowork",
            permissionMode: "auto",
            workspaceRoot: "/repo",
            lastSeq: 0,
            isUnread: false,
            isPinned: false,
            isArchived: false,
            createdAt: now,
            updatedAt: now
          };
          dbSessions = [created, ...dbSessions];
          return created;
        }
        if (method === "session.get") {
          const found = dbSessions.find((s) => s.id === params?.sessionId) ?? dbSessions[0]!;
          return { session: found, events: [], todos: [], diffs: [], artifacts: [] };
        }
        if (method === "session.send") {
          return { runId: "run-1", accepted: true };
        }
        if (method === "session.list") {
          return dbSessions;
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
      sessions: dbSessions,
      sessionGroups: [],
      settings: null,
      activeSessionId: "sess-only"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("Left Sidebar");

    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-only"]')!, {
      clientX: 120,
      clientY: 220
    });
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("删除"));
    const delDialog = await screen.findByRole("dialog", { name: "删除对话" });
    fireEvent.click(within(delDialog).getByText("确认删除"));

    await waitFor(() => {
      expect(sidebar.querySelector('[data-session-id="sess-only"]')).toBeNull();
      expect(within(sidebar).getByText("暂无对话记录")).toBeTruthy();
    });
    expect(useHarnessStore.getState().sessions).toHaveLength(0);
    expect(useHarnessStore.getState().activeSessionId).toBeNull();
    expect(createdCount).toBe(0);

    // 清空后发送消息应自动创建新会话
    await act(async () => {
      await useHarnessStore.getState().sendMessage("重新开始对话");
    });
    expect(createdCount).toBe(1);
    expect(useHarnessStore.getState().activeSessionId).toBe("sess-auto-1");
  });

  it("删除请求失败时保留对话并展示明确错误提示，不静默关闭弹窗", async () => {
    const now = new Date().toISOString();
    const fakeClient = {
      call: vi.fn(async (method: string) => {
        if (method === "session.delete") {
          throw new Error("Method not found: session.delete");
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
      sessions: [
        {
          id: "sess-fail",
          title: "删除失败测试",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      sessionGroups: [],
      settings: null,
      activeSessionId: "sess-fail"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("Left Sidebar");

    fireEvent.contextMenu(sidebar.querySelector('[data-session-id="sess-fail"]')!, {
      clientX: 120,
      clientY: 220
    });
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("删除"));
    const delDialog = await screen.findByRole("dialog", { name: "删除对话" });
    fireEvent.click(within(delDialog).getByText("确认删除"));

    const alert = await within(delDialog).findByRole("alert");
    expect(alert.textContent).toContain("Method not found: session.delete");
    expect(sidebar.querySelector('[data-session-id="sess-fail"]')).not.toBeNull();
    expect(useHarnessStore.getState().sessions).toHaveLength(1);
  });

  it("并发执行 init（模拟 StrictMode 双重挂载）不会创建重复的初始会话", async () => {
    const now = new Date().toISOString();
    const dbSessions: SessionSummary[] = [];
    let createCalls = 0;

    vi.spyOn(HarnessRpcClient.prototype, "call").mockImplementation((async (
      method: string,
      params?: Record<string, unknown>
    ) => {
      if (method === "session.list") return [...dbSessions];
      if (method === "sessionGroup.list") return [];
      if (method === "session.create") {
        createCalls += 1;
        const created: SessionSummary = {
          id: `sess-init-${createCalls}`,
          title: "New conversation",
          status: "idle",
          workbenchMode: "cowork",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        };
        dbSessions.push(created);
        return created;
      }
      if (method === "session.get") {
        const found = dbSessions.find((s) => s.id === params?.sessionId) ?? dbSessions[0]!;
        return { session: found, events: [], todos: [], diffs: [], artifacts: [] };
      }
      if (method === "settings.get") {
        return {
          activeModelId: "",
          providers: [],
          models: [],
          systemInstructions: "",
          permissionMode: "auto",
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          mcpServers: [],
          plugins: [],
          activeGatewayId: "local-daemon",
          gateways: []
        };
      }
      return [];
    }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    try {
      useHarnessStore.setState({ init: REAL_INIT, sessions: [], activeSessionId: null });
      await Promise.all([
        useHarnessStore.getState().init("http://127.0.0.1:19998"),
        useHarnessStore.getState().init("http://127.0.0.1:19998")
      ]);
      expect(createCalls).toBe(1);
      expect(useHarnessStore.getState().sessions).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
