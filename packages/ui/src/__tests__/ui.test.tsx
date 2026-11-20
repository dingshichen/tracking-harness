// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessSettings } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { CustomizeModal, RoutinesModal, SettingsModal } from "../components/Modals.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { HarnessRpcClient } from "../client/harness-client.js";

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
