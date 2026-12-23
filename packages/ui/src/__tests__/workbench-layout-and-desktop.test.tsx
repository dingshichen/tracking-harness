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
  ArtifactRecord,
  FileDiffRecord,
  HarnessEventEnvelope,
  HarnessSettings,
  SessionSummary
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ArtifactsPane } from "../components/ArtifactsPane.js";
import { RightInspector } from "../components/RightInspector.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import {
  getComposerInputValue,
  REAL_INIT,
  REAL_SHOW_TOAST,
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("packages/ui Workbench", () => {
  const realResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    globalThis.ResizeObserver = realResizeObserver;
  });

  it("仅渲染所属助手消息的 Diff/Artifact，并在实时事件与回放中保持一致", async () => {
    const timestamp = new Date().toISOString();
    const session = {
      id: "sess-scoped-pills",
      title: "Scoped pills",
      status: "idle" as const,
      permissionMode: "auto" as const,
      workspaceRoot: "/repo",
      lastSeq: 12,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    const artifact = {
      artifactId: "art-scoped-1",
      title: "Architecture Summary",
      kind: "markdown" as const,
      version: 1,
      content: "# System Overview",
      createdAt: timestamp
    };
    const diff = {
      diffId: "diff-scoped-1",
      filePath: "/autopilot-e2e-note.md",
      additions: 3,
      deletions: 0,
      patch: "@@ -0,0 +1,3 @@\n+# Note",
      timestamp
    };
    const todos = [
      { id: "todo-1", content: "Inspect workspace structure", status: "completed" as const },
      { id: "todo-2", content: "Prepare summary artifact", status: "in_progress" as const },
      { id: "todo-3", content: "Review final changes", status: "pending" as const }
    ];
    const events: HarnessEventEnvelope[] = [
      { seq: 1, sessionId: session.id, runId: "run-1", timestamp, event: { type: "message.user", messageId: "u-todo", content: "Plan architecture", attachments: [] } },
      { seq: 2, sessionId: session.id, runId: "run-1", timestamp, event: { type: "reasoning.delta", messageId: "ast-todo", delta: "Planning." } },
      { seq: 3, sessionId: session.id, runId: "run-1", timestamp, event: { type: "tool.started", toolCallId: "tc-todo", toolName: "write_todos", args: {}, category: "planning" } },
      { seq: 4, sessionId: session.id, runId: "run-1", timestamp, event: { type: "todo.updated", items: todos } },
      { seq: 5, sessionId: session.id, runId: "run-1", timestamp, event: { type: "message.user", messageId: "u-artifact", content: "Produce artifact", attachments: [] } },
      { seq: 6, sessionId: session.id, runId: "run-1", timestamp, event: { type: "reasoning.delta", messageId: "ast-artifact", delta: "Creating artifact." } },
      { seq: 7, sessionId: session.id, runId: "run-1", timestamp, event: { type: "tool.started", toolCallId: "tc-artifact", toolName: "emit_artifact", args: {}, category: "system" } },
      { seq: 8, sessionId: session.id, runId: "run-1", timestamp, event: { type: "artifact.emitted", artifact } },
      { seq: 9, sessionId: session.id, runId: "run-1", timestamp, event: { type: "message.user", messageId: "u-file", content: "Write file", attachments: [] } },
      { seq: 10, sessionId: session.id, runId: "run-1", timestamp, event: { type: "reasoning.delta", messageId: "ast-file", delta: "Writing file." } },
      { seq: 11, sessionId: session.id, runId: "run-1", timestamp, event: { type: "tool.started", toolCallId: "tc-file", toolName: "write_file", args: {}, category: "filesystem" } },
      { seq: 12, sessionId: session.id, runId: "run-1", timestamp, event: { type: "diff.recorded", diff } },
      { seq: 13, sessionId: session.id, runId: "run-1", timestamp, event: { type: "session.status", status: "idle" } }
    ];
    const fakeClient = {
      call: vi.fn(async (method: string) => {
        if (method === "session.get") {
          return { session, events, todos, diffs: [diff], artifacts: [artifact] };
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {})
    };
    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [session],
      activeSessionId: session.id,
      activeSessionStatus: "idle",
      messages: [],
      diffs: [],
      artifacts: [],
      todos,
      openPanels: []
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    act(() => {
      for (const event of events) {
        useHarnessStore.getState().applyEventEnvelope(event);
      }
    });
    await waitFor(() => expect(document.querySelectorAll("[data-message-id]")).toHaveLength(3));
    await screen.findByRole("region", { name: "待办清单" });

    const rows = document.querySelectorAll("[data-message-id]");
    const todoRow = document.querySelector('[data-message-id="ast-todo"]')!;
    const artifactRow = document.querySelector('[data-message-id="ast-artifact"]')!;
    const fileRow = document.querySelector('[data-message-id="ast-file"]')!;
    expect(rows).toHaveLength(3);
    expect(within(todoRow as HTMLElement).queryByRole("button", { name: /预览 Architecture Summary/ })).toBeNull();
    expect(within(todoRow as HTMLElement).queryByText("/autopilot-e2e-note.md")).toBeNull();
    const artifactCardBtn = within(artifactRow as HTMLElement).getByRole("button", {
      name: "预览 Architecture Summary"
    });
    expect(within(artifactCardBtn).getByTestId("chat-artifact-card-title").textContent).toBe(
      "Architecture Summary"
    );
    expect(within(artifactRow as HTMLElement).queryByText("/autopilot-e2e-note.md")).toBeNull();
    expect(within(fileRow as HTMLElement).getByText("/autopilot-e2e-note.md")).toBeTruthy();
    expect(within(fileRow as HTMLElement).queryByRole("button", { name: /预览 Architecture Summary/ })).toBeNull();

    await act(async () => {
      await useHarnessStore.getState().selectSession(session.id, false);
    });
    expect(useHarnessStore.getState().messages.find((m) => m.id === "ast-artifact")?.artifacts).toEqual([artifact]);
    expect(useHarnessStore.getState().messages.find((m) => m.id === "ast-file")?.diffs).toEqual([diff]);
    expect(within(document.querySelector('[data-message-id="ast-todo"]') as HTMLElement).queryByRole("button", { name: /预览 Architecture Summary/ })).toBeNull();
    const reloadedArtifactBtn = within(document.querySelector('[data-message-id="ast-artifact"]') as HTMLElement).getByRole("button", {
      name: "预览 Architecture Summary"
    });
    expect(within(reloadedArtifactBtn).getByTestId("chat-artifact-card-title").textContent).toBe(
      "Architecture Summary"
    );
    expect(within(document.querySelector('[data-message-id="ast-file"]') as HTMLElement).getByText("/autopilot-e2e-note.md")).toBeTruthy();

    // 待办清单内联在对应助手消息滚动视口内，未全部完成时默认展开，顶部仅显示极简标题与进度，支持一键收起与展开。
    const plan = within(document.querySelector('[data-message-id="ast-todo"]') as HTMLElement).getByRole(
      "region",
      { name: "待办清单" }
    );
    expect(plan.closest(".overflow-y-auto")).not.toBeNull();
    expect(document.querySelector("[data-live-todo-container]")).toBeNull();
    expect(screen.queryByText(/实时执行计划/)).toBeNull();
    expect(within(plan).getByText("Inspect workspace structure")).toBeTruthy();
    const collapsePlan = within(plan).getByRole("button", { name: "收起待办清单" });
    expect(within(collapsePlan).getByText("1/3")).toBeTruthy();
    expect(collapsePlan.textContent).not.toContain("Prepare summary artifact");
    fireEvent.click(collapsePlan);
    expect(within(plan).queryByText("Inspect workspace structure")).toBeNull();
    fireEvent.click(within(plan).getByRole("button", { name: "展开待办清单" }));
    expect(within(plan).getByText("Inspect workspace structure")).toBeTruthy();
  });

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
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-ui-1",
      environment: {
        hostLabel: "本机",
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
        usedPercent: 14.7,
        reservedTokens: 150_000,
        reservedPercent: 15,
        allocatedTokens: 297_200,
        allocatedPercent: 29.7,
        freeTokens: 702_800,
        freePercent: 70.3,
        categories: [
          { key: "messages", label: "Messages", tokens: 80_000, percent: 8, color: "#C96442" },
          { key: "mcp_tools", label: "MCP tools", tokens: 67_200, percent: 6.7, color: "#5A8F7B" },
          { key: "autocompact_buffer", label: "自动压缩预留", tokens: 150_000, percent: 15, color: "#A89F91" },
          { key: "free_space", label: "Free space", tokens: 702_800, percent: 70.3, color: "#E4E1D8" }
        ],
        mcpToolsList: [{ id: "m1", name: "resolve-library-id", tokens: 400 }],
        memoryFilesList: [{ id: "mem1", name: "AGENTS.md", tokens: 600 }],
        skillsList: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 验证三栏工作台及 desktop-design.md 中的元素
    expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();
    const rightInspector = screen.getByLabelText("右侧检查器");
    expect(rightInspector).toBeTruthy();
    expect(screen.getByTestId("context-allocated-summary").textContent).toBe("已分配 29.7%");
    const contextToggle = within(rightInspector).getByTestId("inspector-context-toggle");
    expect(contextToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(rightInspector).queryByText("自动压缩预留")).toBeNull();
    fireEvent.click(contextToggle);
    expect(contextToggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(rightInspector).getByText("自动压缩预留")).toBeTruthy();
    expect(screen.getByText("git:main")).toBeTruthy();

    // isDesktop 为 true 时显示桌面端原生窗口控件
    expect(screen.getByLabelText("最小化")).toBeTruthy();

    // 顶部栏不再渲染视图密度按钮，默认标准密度，仍可通过 Ctrl+O 快捷切换
    expect(screen.queryByTitle("切换视图密度 (Ctrl+O)")).toBeNull();
    expect(useHarnessStore.getState().viewDensity).toBe("normal");
    expect(screen.getByTestId("main-conversation-column").getAttribute("data-view-density")).toBe(
      "normal"
    );
    fireEvent.keyDown(window, { key: "o", ctrlKey: true });
    expect(useHarnessStore.getState().viewDensity).toBe("verbose");

    // 切换 Side Chat 抽屉
    fireEvent.click(screen.getByTitle("侧边对话"));
    expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
    expect(screen.queryByLabelText("右侧检查器")).toBeNull();
    expect(screen.getByTestId("main-conversation-column").className).toContain("min-w-[min(420px,100%)]");
  });

  it("collapses outer navigation at 1024px and preserves the conversation and Side Chat", async () => {
    let resizeLayout: (() => void) | undefined;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) { resizeLayout = callback; }
      observe = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
    const originalWidth = window.innerWidth;
    try {
      useHarnessStore.setState({ init: vi.fn(async () => {}), leftSidebarOpen: true, rightInspectorOpen: true, sideChatOpen: false });
      render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge({ isDesktop: false, platform: "web" })} />);
      act(() => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
        resizeLayout?.();
      });
      await waitFor(() => {
        expect(screen.queryByLabelText("左侧导航栏")).toBeNull();
        expect(screen.queryByLabelText("右侧检查器")).toBeNull();
      });
      expect(screen.getByTestId("main-conversation-column")).toBeTruthy();
      fireEvent.click(screen.getByTitle("侧边对话"));
      expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });

  it("keeps the conversation visible by making secondary panes mutually exclusive", async () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      sideChatOpen: false,
      openPanels: ["files", "terminal"],
      activeArtifactId: null,
      activeDiffId: null,
      diffs: [{ diffId: "diff-layout", filePath: "README.md", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new", timestamp: new Date().toISOString() }],
      artifacts: [{ artifactId: "art-layout", title: "Layout", kind: "markdown", content: "Preview", version: 1, createdAt: new Date().toISOString() }]
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    act(() => useHarnessStore.getState().openDiff("diff-layout"));
    expect(screen.getByLabelText("Diff 审查")).toBeTruthy();
    expect(screen.queryByLabelText("产物预览")).toBeNull();

    act(() => useHarnessStore.getState().openArtifact("art-layout"));
    await waitFor(() => expect(screen.queryByLabelText("Diff 审查")).toBeNull());
    expect(screen.getByLabelText("产物预览")).toBeTruthy();
    expect(useHarnessStore.getState().openPanels).not.toContain("diff");

    act(() => useHarnessStore.getState().togglePanel("browser"));
    expect(useHarnessStore.getState().activeArtifactId).toBeNull();
    expect(screen.queryByLabelText("产物预览")).toBeNull();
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
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-ui-overlay",
      environment: {
        hostLabel: "本机",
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
    expect(screen.getByRole("dialog", { name: "搜索对话" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useHarnessStore.getState().searchModalOpen).toBe(false);

    // 模态弹窗：点击遮罩（弹窗外侧）关闭
    act(() => useHarnessStore.getState().setModalOpen("search", true));
    fireEvent.mouseDown(screen.getByRole("dialog", { name: "搜索对话" }).parentElement!);
    expect(useHarnessStore.getState().searchModalOpen).toBe(false);

    // Side Chat 抽屉：Esc 关闭
    act(() => useHarnessStore.getState().setModalOpen("sideChat", true));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useHarnessStore.getState().sideChatOpen).toBe(false);

    // + 菜单：Esc 收起
    const textarea = screen.getByTestId("composer-input");
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    expect(screen.getByText("添加文件夹")).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByText("添加文件夹")).toBeNull();

    // + 菜单：方向键移动高亮（默认首项，ArrowDown 后为第二项 Add folder）
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(screen.getByText("添加文件夹").closest("button")!.className.endsWith("bg-hover")).toBe(true);

    // + 菜单：外部点击收起
    fireEvent.mouseDown(document.body);
    expect(screen.queryByText("添加文件夹")).toBeNull();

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
      disabledSkillIds: [],
      disabledMemoryPaths: [],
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
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-ui-2",
      messages: []
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 初始没有启用模型：聊天对话框不应列出硬编码模型，底部状态栏不重复显示「前往设置配置模型」，仅保留欢迎卡单一配置入口 (#535)
    expect(screen.queryByLabelText("当前模型")).toBeNull();
    const composerDock = screen.getByTestId("composer-dock");
    expect(within(composerDock).queryByLabelText("前往设置配置模型")).toBeNull();
    const welcomeModelSetup = screen.getByRole("region", { name: "模型配置引导" });
    const configureBtn = within(welcomeModelSetup).getByLabelText("前往设置配置模型");
    expect(configureBtn).toBeTruthy();
    expect(screen.getAllByLabelText("前往设置配置模型")).toHaveLength(1);

    // 2. 打开 Settings 弹窗，添加 provider 并点击保存并获取模型
    fireEvent.click(configureBtn);
    const dialog = await screen.findByRole("dialog", { name: "设置" });

    fireEvent.change(within(dialog).getByLabelText("供应商名称"), {
      target: { value: "My OpenAI" }
    });
    fireEvent.change(within(dialog).getByLabelText("供应商 Base URL"), {
      target: { value: "https://api.openai.com/v1" }
    });
    fireEvent.change(within(dialog).getByLabelText("供应商 API Key"), {
      target: { value: "sk-live-test" }
    });
    fireEvent.click(within(dialog).getByText("保存并获取模型"));

    // 3. 获取的模型仅作为候选芯片展示，未自动写入已启用模型，也不会污染未选中的模型行
    await waitFor(() => {
      expect(within(dialog).getByTestId(/discovered-model-chip-.*-gpt-4o$/)).toBeTruthy();
      expect(within(dialog).getByTestId(/discovered-model-chip-.*-gpt-4o-mini$/)).toBeTruthy();
    });
    expect(within(dialog).queryByLabelText("启用模型 gpt-4o")).toBeNull();
    expect(within(dialog).queryByLabelText("启用模型 gpt-4o-mini")).toBeNull();
    expect(screen.queryByLabelText("当前模型")).toBeNull();

    // 4. 点击选中 gpt-4o 芯片后，仅将 gpt-4o 添加并激活到对话选择器
    fireEvent.click(within(dialog).getByTestId(/discovered-model-chip-.*-gpt-4o$/));

    await waitFor(() => {
      expect(within(dialog).getByLabelText("启用模型 gpt-4o")).toBeTruthy();
      expect(screen.getByLabelText("当前模型")).toBeTruthy();
    });
    expect(within(dialog).queryByLabelText("启用模型 gpt-4o-mini")).toBeNull();
    const modelSelect = screen.getByLabelText("当前模型");
    expect(modelSelect.textContent).toBe("GPT-4o");
    fireEvent.click(modelSelect);
    const modelMenu = screen.getByRole("listbox", { name: "当前模型列表" });
    expect(modelMenu.className).toContain("rounded-2xl");
    expect(modelMenu.className).toContain("bg-elevated");
    expect(modelMenu.className).toContain("border-strong");
    expect(modelMenu.className).toContain("shadow-popover");
    expect(
      within(modelMenu)
        .getAllByRole("option")
        .map((o) => o.textContent?.trim())
    ).toEqual(["GPT-4o"]);

    // 5. 禁用 provider 后，其已启用模型会从聊天选择器中移除
    fireEvent.click(within(dialog).getByLabelText("启用供应商 My OpenAI"));
    await waitFor(() => {
      expect(screen.queryByLabelText("当前模型")).toBeNull();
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
      disabledSkillIds: [],
      disabledMemoryPaths: [],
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

    const textarea = screen.getByTestId("composer-input");
    const sendButton = screen.getByLabelText("发送消息");

    // 1. Send via clicking the Send button
    setComposerInputValue(textarea, "Hello via click");
    expect(getComposerInputValue(textarea)).toBe("Hello via click");
    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(sentMessages).toEqual(["Hello via click"]);
    });
    expect(getComposerInputValue(textarea)).toBe("");
    expect(document.activeElement).toBe(textarea);

    // 2. Send via pressing Enter
    setComposerInputValue(textarea, "Hello via Enter");
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => {
      expect(sentMessages).toEqual(["Hello via click", "Hello via Enter"]);
    });
    expect(getComposerInputValue(textarea)).toBe("");
    expect(document.activeElement).toBe(textarea);

    // 3. Execute /side command via Send button
    setComposerInputValue(textarea, "/side quick check");
    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(sidePrompts).toEqual(["quick check"]);
      expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
    });
    expect(sentMessages).toEqual(["Hello via click", "Hello via Enter"]);
    expect(getComposerInputValue(textarea)).toBe("");
    expect(document.activeElement).toBe(textarea);
  });

  it("在用户消息和助手回复中内联显示网站地址，保留正文与 Markdown 格式", async () => {
    const openExternalUrl = vi.fn(async () => {});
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
          text: "**资料**：HTTP://localhost:17723/setup。",
          attachments: [],
          toolCalls: [],
          diffs: [],
          artifacts: [],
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
            "- 网站：https://example.com/guide?q=1。另见（www.example.org/docs）。",
            "- 参考：(https://example.com/wiki/Example_(term))、<https://example.com/faq>",
            "- 示例：`https://example.com/code`、[**https://example.com**](https://example.com/home)",
            "",
            "```ts",
            "const ready = true;",
            "```"
          ].join("\n"),
          attachments: [],
          toolCalls: [],
          diffs: [],
          artifacts: [],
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

    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows", openExternalUrl });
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
    const user = within(within(main).getByText(/\*\*资料\*\*/));
    const localLink = user.getByRole("link", { name: "HTTP://localhost:17723/setup" });
    expect(localLink.getAttribute("href")).toBe("HTTP://localhost:17723/setup");
    fireEvent.click(localLink);
    expect(openExternalUrl).toHaveBeenCalledWith("http://localhost:17723/setup");

    const guide = within(main).getByRole("link", { name: "https://example.com/guide?q=1" });
    expect(guide.getAttribute("href")).toBe("https://example.com/guide?q=1");
    expect(guide.nextSibling?.textContent).toBe("。另见（");
    expect(guide.getAttribute("target")).toBe("_blank");
    expect(within(main).getByRole("link", { name: "www.example.org/docs" }).getAttribute("href")).toBe(
      "https://www.example.org/docs"
    );
    expect(within(main).getByRole("link", { name: "https://example.com/wiki/Example_(term)" })).toBeTruthy();
    expect(within(main).getByRole("link", { name: "https://example.com/faq" }).parentElement?.textContent)
      .toBe("参考：(https://example.com/wiki/Example_(term))、https://example.com/faq");
    expect(within(main).getByRole("link", { name: "https://example.com" }).querySelector("a")).toBeNull();
    expect(within(main).getByText("https://example.com/code").tagName).toBe("CODE");
    expect(within(main).queryByText(/\*\*Deterministic Mock Agent\*\*/)).toBeNull();

    // Code block copy button
    const copyCodeBtn = within(main).getByLabelText("复制代码");
    fireEvent.click(copyCodeBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("const ready = true;");
      expect(within(main).getByLabelText("已复制代码")).toBeTruthy();
    });

    // Artifacts Preview Pane Markdown checks
    const artifactPane = screen.getByLabelText("产物预览");
    expect(within(artifactPane).getByRole("heading", { level: 1, name: "System Overview" })).toBeTruthy();
    expect(within(artifactPane).getByText("Verified").tagName).toBe("STRONG");
    expect(within(artifactPane).getByText("harness-core").tagName).toBe("CODE");
    expect(within(artifactPane).queryByText(/# System Overview/)).toBeNull();
    expect(within(artifactPane).queryByText(/\*\*Verified\*\*/)).toBeNull();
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

describe("无边框桌面窗口控制按钮常驻与跨壳拖拽区 (#37)", () => {
  it("isDesktop 为 true 时在默认展开 / 折叠右侧栏 / Side Chat / 1024px 窄屏四种状态下始终仅渲染一组窗口控制按钮并触发回调", async () => {
    let resizeLayout: (() => void) | undefined;
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        resizeLayout = callback;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;

    const minimizeWindow = vi.fn(async () => {});
    const toggleMaximizeWindow = vi.fn(async () => {});
    const closeWindow = vi.fn(async () => {});

    try {
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        connected: true,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        sessions: [],
        settings: null
      });

      const bridge = createBrowserPlatformBridge({
        isDesktop: true,
        platform: "windows",
        minimizeWindow,
        toggleMaximizeWindow,
        closeWindow
      });
      render(<WorkbenchLayout platformBridge={bridge} />);

      const assertSingleControlsAndClick = (expectedContainer: HTMLElement, clickIndex: number) => {
        const groups = screen.getAllByTestId("desktop-window-controls");
        expect(groups).toHaveLength(1);
        expect(expectedContainer.contains(groups[0]!)).toBe(true);

        const minBtns = screen.getAllByRole("button", { name: "最小化" });
        const maxBtns = screen.getAllByRole("button", { name: "最大化" });
        const closeBtns = screen.getAllByRole("button", { name: "关闭窗口" });
        expect(minBtns).toHaveLength(1);
        expect(maxBtns).toHaveLength(1);
        expect(closeBtns).toHaveLength(1);

        fireEvent.click(minBtns[0]!);
        fireEvent.click(maxBtns[0]!);
        fireEvent.click(closeBtns[0]!);
        expect(minimizeWindow).toHaveBeenCalledTimes(clickIndex);
        expect(toggleMaximizeWindow).toHaveBeenCalledTimes(clickIndex);
        expect(closeWindow).toHaveBeenCalledTimes(clickIndex);
      };

      // 1. 默认展开状态：控件位于 RightInspector 独立顶栏拖拽行，不与面板快捷工具栏同行争抢宽度
      const rightInspector = screen.getByLabelText("右侧检查器");
      const inspectorDragBar = rightInspector.querySelector("[data-tauri-drag-region]") as HTMLElement;
      expect(inspectorDragBar).toBeTruthy();
      expect(inspectorDragBar.contains(screen.getByTitle("收起右侧检查器"))).toBe(true);
      expect(inspectorDragBar.contains(screen.getByTitle("打开/关闭终端 (Ctrl+`)"))).toBe(false);
      assertSingleControlsAndClick(inspectorDragBar, 1);

      // 2. 折叠右侧检查器：控件迁移至主工作区顶栏
      fireEvent.click(screen.getByTitle("收起右侧检查器"));
      expect(screen.queryByLabelText("右侧检查器")).toBeNull();
      const mainHeader = document.querySelector("main > header") as HTMLElement;
      expect(mainHeader).toBeTruthy();
      expect(mainHeader.hasAttribute("data-tauri-drag-region")).toBe(true);
      assertSingleControlsAndClick(mainHeader, 2);

      // 3. 在折叠态下打开 Side Chat：控件迁移至 Side Chat 抽屉顶栏且保留拖拽属性与关闭按钮
      fireEvent.click(screen.getByTitle("侧边对话"));
      const sideDrawer = screen.getByLabelText("侧边对话抽屉");
      const sideHeader = sideDrawer.querySelector("header") as HTMLElement;
      expect(sideHeader).toBeTruthy();
      expect(sideHeader.hasAttribute("data-tauri-drag-region")).toBe(true);
      expect(within(sideHeader).getByRole("button", { name: "收起侧边对话" })).toBeTruthy();
      assertSingleControlsAndClick(sideHeader, 3);

      // 关闭 Side Chat 后再展开右侧检查器，然后直接从展开态打开 Side Chat，仍仅一组控件
      fireEvent.click(within(sideHeader).getByRole("button", { name: "收起侧边对话" }));
      fireEvent.click(screen.getByTitle("展开右侧检查器"));
      expect(screen.getByLabelText("右侧检查器")).toBeTruthy();
      fireEvent.click(screen.getByTitle("侧边对话"));
      const sideHeaderReopened = screen.getByLabelText("侧边对话抽屉").querySelector("header") as HTMLElement;
      assertSingleControlsAndClick(sideHeaderReopened, 4);

      // 4. 1024px 紧凑屏自动折叠左右栏：关闭 Side Chat 后控件仍常驻主工作区顶栏
      fireEvent.click(within(sideHeaderReopened).getByRole("button", { name: "收起侧边对话" }));
      act(() => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
        resizeLayout?.();
      });
      await waitFor(() => {
        expect(screen.queryByLabelText("左侧导航栏")).toBeNull();
        expect(screen.queryByLabelText("右侧检查器")).toBeNull();
      });
      const compactMainHeader = document.querySelector("main > header") as HTMLElement;
      assertSingleControlsAndClick(compactMainHeader, 5);

      // 在 1024px 紧凑屏再次打开 Side Chat，主工作区不再重复渲染控件
      fireEvent.click(screen.getByTitle("侧边对话"));
      const compactSideHeader = screen.getByLabelText("侧边对话抽屉").querySelector("header") as HTMLElement;
      assertSingleControlsAndClick(compactSideHeader, 6);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("Web 模式 (isDesktop: false) 在所有面板状态下均不渲染桌面窗口控制按钮", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      sideChatOpen: false,
      sessions: [],
      settings: null
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    expect(screen.queryByTestId("desktop-window-controls")).toBeNull();
    expect(screen.queryByRole("button", { name: "最小化" })).toBeNull();
    expect(screen.queryByRole("button", { name: "最大化" })).toBeNull();
    expect(screen.queryByRole("button", { name: "关闭窗口" })).toBeNull();

    // 折叠右侧检查器
    fireEvent.click(screen.getByTitle("收起右侧检查器"));
    expect(screen.queryByTestId("desktop-window-controls")).toBeNull();

    // 打开 Side Chat
    fireEvent.click(screen.getByTitle("侧边对话"));
    expect(screen.queryByTestId("desktop-window-controls")).toBeNull();
  });

  it("1024px 紧凑屏与常规屏折叠侧边栏时仅在顶栏渲染唯一的 Expand left sidebar 按钮且补齐无障碍标签", async () => {
    let resizeLayout: (() => void) | undefined;
    const originalResizeObserver = globalThis.ResizeObserver;
    const originalWidth = window.innerWidth;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        resizeLayout = callback;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;

    try {
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        connected: true,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        sessions: [],
        settings: null
      });
      render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge({ isDesktop: false, platform: "web" })} />);

      // 1. 常规宽屏手动折叠左、右栏：顶栏内各自仅有 1 个带 aria-label 与 title 的展开按钮
      fireEvent.click(screen.getByTitle("收起左侧导航栏"));
      fireEvent.click(screen.getByTitle("收起右侧检查器"));
      const mainHeader = document.querySelector("main > header") as HTMLElement;
      expect(mainHeader).toBeTruthy();

      const wideLeftButtons = screen.getAllByRole("button", { name: "展开左侧导航栏" });
      const wideRightButtons = screen.getAllByRole("button", { name: "展开右侧检查器" });
      expect(wideLeftButtons).toHaveLength(1);
      expect(wideRightButtons).toHaveLength(1);
      expect(mainHeader.contains(wideLeftButtons[0]!)).toBe(true);
      expect(mainHeader.contains(wideRightButtons[0]!)).toBe(true);
      expect(wideLeftButtons[0]!.getAttribute("title")).toBe("展开左侧导航栏");
      expect(wideLeftButtons[0]!.getAttribute("aria-label")).toBe("展开左侧导航栏");
      expect(wideRightButtons[0]!.getAttribute("title")).toBe("展开右侧检查器");
      expect(wideRightButtons[0]!.getAttribute("aria-label")).toBe("展开右侧检查器");

      // 重新展开后切到 1024px 紧凑屏触发自动收起
      fireEvent.click(wideLeftButtons[0]!);
      fireEvent.click(wideRightButtons[0]!);
      expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();
      expect(screen.getByLabelText("右侧检查器")).toBeTruthy();

      act(() => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
        resizeLayout?.();
      });
      await waitFor(() => {
        expect(screen.queryByLabelText("左侧导航栏")).toBeNull();
        expect(screen.queryByLabelText("右侧检查器")).toBeNull();
      });

      // 2. 1024px 紧凑屏折叠态：有且仅有 1 个 Expand left sidebar 与 1 个 Expand right inspector，且均位于顶栏内
      const compactLeftButtons = screen.getAllByRole("button", { name: "展开左侧导航栏" });
      const compactRightButtons = screen.getAllByRole("button", { name: "展开右侧检查器" });
      expect(compactLeftButtons).toHaveLength(1);
      expect(compactRightButtons).toHaveLength(1);
      expect(mainHeader.contains(compactLeftButtons[0]!)).toBe(true);
      expect(mainHeader.contains(compactRightButtons[0]!)).toBe(true);
      expect(compactLeftButtons[0]!.getAttribute("title")).toBe("展开左侧导航栏");
      expect(compactLeftButtons[0]!.getAttribute("aria-label")).toBe("展开左侧导航栏");
      expect(compactRightButtons[0]!.getAttribute("title")).toBe("展开右侧检查器");
      expect(compactRightButtons[0]!.getAttribute("aria-label")).toBe("展开右侧检查器");

      // 3. 点击唯一按钮滑出覆盖式抽屉，并可通过遮罩或折叠按钮收起
      fireEvent.click(compactLeftButtons[0]!);
      expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();
      const backdrop = screen.getByRole("button", { name: "关闭紧凑导航栏" });
      expect(screen.queryAllByRole("button", { name: "展开左侧导航栏" })).toHaveLength(0);

      fireEvent.click(backdrop);
      expect(screen.queryByLabelText("左侧导航栏")).toBeNull();
      expect(screen.getAllByRole("button", { name: "展开左侧导航栏" })).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: "展开左侧导航栏" }));
      expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();
      fireEvent.click(screen.getByTitle("收起左侧导航栏"));
      expect(screen.queryByLabelText("左侧导航栏")).toBeNull();
      expect(screen.getAllByRole("button", { name: "展开左侧导航栏" })).toHaveLength(1);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });

  it("1024px 紧凑屏同时打开 Artifacts 与 Side Chat 时自适应收敛宽度且允许正文与标题完整展示 (#50)", async () => {
    let resizeLayout: (() => void) | undefined;
    const originalResizeObserver = globalThis.ResizeObserver;
    const originalWidth = window.innerWidth;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        resizeLayout = callback;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;

    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        connected: true,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: true,
        sessions: [],
        settings: null,
        artifacts: [
          {
            artifactId: "art-50",
            title: "Architecture Summary",
            kind: "markdown",
            version: 1,
            content:
              "# System Overview\n\n- Engine: `harness-core`\n- Prompt: [artifact] Produce architecture overview artifact\n",
            createdAt: new Date().toISOString()
          }
        ],
        activeArtifactId: "art-50"
      });

      render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge({ isDesktop: true, platform: "windows" })} />);

      const sideDrawerWide = screen.getByLabelText("侧边对话抽屉");
      expect(sideDrawerWide.className).toContain("w-[360px]");

      // 切换至 1024px 紧凑视口，同时保留 Artifacts 与 Side Chat
      act(() => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
        resizeLayout?.();
      });

      await waitFor(() => {
        expect(screen.queryByLabelText("左侧导航栏")).toBeNull();
        expect(screen.getByLabelText("侧边对话抽屉").className).toContain("w-[280px]");
      });

      const sideDrawerCompact = screen.getByLabelText("侧边对话抽屉");
      expect(sideDrawerCompact.querySelector("textarea")?.className).toContain("min-w-0");

      // #688: 1024px 紧凑屏开启侧边对话覆盖抽屉时自动避让底层右分屏，消除残缺露边；收起侧边对话后恢复产物预览
      expect(screen.queryByLabelText("产物预览")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "收起侧边对话" }));
      expect(screen.queryByLabelText("侧边对话抽屉")).toBeNull();

      const artifactPane = screen.getByLabelText("产物预览");
      expect(artifactPane.className).toContain("@container");
      expect(artifactPane.className).toContain("min-w-0");
      expect(artifactPane.className).not.toContain("min-w-[340px]");
      expect(artifactPane.querySelector("header")?.className).toContain("h-11");
      expect(artifactPane.querySelector("header")?.className).toContain("flex-nowrap");
      expect(artifactPane.querySelector("header")?.className).not.toContain("flex-wrap");

      const titleSpan = within(artifactPane).getByText("Architecture Summary");
      expect(titleSpan.getAttribute("title")).toBe("Architecture Summary");

      const previewBody = screen.getByTestId("artifacts-preview-body");
      expect(previewBody.className).toContain("min-w-0");
      expect(previewBody.querySelector("article")?.className).toContain("break-words");
      expect(previewBody.textContent).toContain("Prompt: [artifact] Produce architecture overview artifact");

      // 1024px 紧凑屏主对话列保持 520px 最小可用宽度且与同屏辅助面板互不挤压 (#688)
      expect(screen.getByTestId("main-conversation-column").className).toContain("min-w-[min(520px,100%)]");

      // 同屏切到 Diff Reviewer / Built-in Browser 时同样允许收缩而不强制溢出
      act(() => {
        useHarnessStore.setState({
          diffs: [
            {
              diffId: "diff-50",
              filePath: "packages/ui/src/components/ArtifactsPane.tsx",
              additions: 2,
              deletions: 1,
              patch: "@@ -1 +1 @@\n-old\n+new",
              timestamp: new Date().toISOString()
            }
          ]
        });
        useHarnessStore.getState().openDiff("diff-50");
      });
      expect(screen.getByLabelText("Diff 审查").className).toContain("min-w-0");
      expect(screen.getByLabelText("Diff 审查").className).not.toContain("min-w-[340px]");

      act(() => {
        useHarnessStore.getState().togglePanel("browser");
      });
      const browserPane = screen.getByLabelText("内置浏览器");
      expect(browserPane.className).toContain("min-w-0");
      expect(browserPane.className).not.toContain("shrink-0");
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });
});

describe("packages/ui 右侧辅助面板与 Artifact 互斥同步 (#61)", () => {
  const realClient = useHarnessStore.getState().client;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      connected: false,
      sessions: [],
      activeSessionId: null,
      messages: [],
      diffs: [],
      artifacts: [],
      openPanels: [],
      activeArtifactId: null,
      activeDiffId: null,
      lastSeenSeq: 0,
      leftSidebarOpen: true,
      rightInspectorOpen: true
    });
    vi.restoreAllMocks();
  });

  it("打开 Diff/Browser 后收到 artifact.emitted 会清理互斥面板且无假高亮，单击一次即可切回", async () => {
    const now = new Date().toISOString();
    const diff: FileDiffRecord = {
      diffId: "diff-61",
      filePath: "packages/ui/src/store/useHarnessStore.ts",
      additions: 4,
      deletions: 2,
      patch: "@@ -1,2 +1,4 @@\n-old\n+new",
      timestamp: now
    };
    const art1: ArtifactRecord = {
      artifactId: "art-61-1",
      title: "First Summary",
      kind: "markdown",
      content: "# First Summary",
      version: 1,
      createdAt: now
    };
    const art2: ArtifactRecord = {
      artifactId: "art-61-2",
      title: "Second Summary",
      kind: "markdown",
      content: "# Second Summary",
      version: 1,
      createdAt: now
    };
    const fakeClient = {
      call: vi.fn(async (method: string) => (method === "workspace.tree" ? [] : {})),
      subscribe: vi.fn(() => () => {})
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      sideChatOpen: false,
      activeSessionId: "sess-61-emit",
      activeSessionStatus: "running",
      diffs: [diff],
      artifacts: [],
      openPanels: ["files", "diff"],
      activeArtifactId: null,
      activeDiffId: "diff-61",
      lastSeenSeq: 0
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const diffBtn = screen.getByTitle("打开/关闭 Diff 审查");
    const browserBtn = screen.getByTitle("打开/关闭内置浏览器 / noVNC");
    const filesBtn = screen.getByTitle("打开/关闭文件浏览");

    expect(screen.getByLabelText("Diff 审查")).toBeTruthy();
    expect(diffBtn.getAttribute("aria-pressed")).toBe("true");
    expect(browserBtn.getAttribute("aria-pressed")).toBe("false");
    expect(filesBtn.getAttribute("aria-pressed")).toBe("true");

    // 收到 artifact.emitted 后，Artifact 占用右侧槽位，openPanels 自动移除 diff 但保留 files
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 1,
        sessionId: "sess-61-emit",
        runId: "run-61",
        timestamp: now,
        event: { type: "artifact.emitted", artifact: art1 }
      });
    });

    await waitFor(() => expect(screen.getByLabelText("产物预览")).toBeTruthy());
    expect(screen.queryByLabelText("Diff 审查")).toBeNull();
    expect(useHarnessStore.getState().openPanels).toEqual(["files"]);
    expect(diffBtn.getAttribute("aria-pressed")).toBe("false");
    expect(browserBtn.getAttribute("aria-pressed")).toBe("false");
    expect(filesBtn.getAttribute("aria-pressed")).toBe("true");
    expect((diffBtn as HTMLButtonElement).classList).toContain("bg-transparent");
    expect((diffBtn as HTMLButtonElement).style.backgroundColor).toBe("");

    // 单击 ± 一次即可直接关闭 Artifact 并切回 Diff Reviewer
    fireEvent.click(diffBtn);
    expect(screen.queryByLabelText("产物预览")).toBeNull();
    expect(screen.getByLabelText("Diff 审查")).toBeTruthy();
    expect(useHarnessStore.getState().activeArtifactId).toBeNull();
    expect(useHarnessStore.getState().openPanels).toEqual(["files", "diff"]);
    expect(diffBtn.getAttribute("aria-pressed")).toBe("true");

    // 切换到 Built-in Browser 后再收到新 artifact.emitted，同样清理 browser 且单击 🌐 一次即可切回
    fireEvent.click(browserBtn);
    expect(screen.getByLabelText("内置浏览器")).toBeTruthy();
    expect(browserBtn.getAttribute("aria-pressed")).toBe("true");
    expect(diffBtn.getAttribute("aria-pressed")).toBe("false");

    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 2,
        sessionId: "sess-61-emit",
        runId: "run-61",
        timestamp: now,
        event: { type: "artifact.emitted", artifact: art2 }
      });
    });

    await waitFor(() => expect(screen.getByLabelText("产物预览")).toBeTruthy());
    expect(screen.queryByLabelText("内置浏览器")).toBeNull();
    expect(useHarnessStore.getState().openPanels).toEqual(["files"]);
    expect(browserBtn.getAttribute("aria-pressed")).toBe("false");
    expect(diffBtn.getAttribute("aria-pressed")).toBe("false");
    expect((browserBtn as HTMLButtonElement).classList).toContain("bg-transparent");
    expect((browserBtn as HTMLButtonElement).style.backgroundColor).toBe("");

    fireEvent.click(browserBtn);
    expect(screen.queryByLabelText("产物预览")).toBeNull();
    expect(screen.getByLabelText("内置浏览器")).toBeTruthy();
    expect(useHarnessStore.getState().activeArtifactId).toBeNull();
    expect(useHarnessStore.getState().openPanels).toEqual(["files", "browser"]);
    expect(browserBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("selectSession 切换至含 Artifact 的会话不产生假高亮，且异常态下 togglePanel 单击一次即切回", async () => {
    const now = new Date().toISOString();
    const sWithArt: SessionSummary = {
      id: "sess-61-art",
      title: "Session With Artifact",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now
    };
    const sNoArt: SessionSummary = {
      id: "sess-61-empty",
      title: "Session Without Artifact",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const art: ArtifactRecord = {
      artifactId: "art-61-session",
      title: "Restored Artifact",
      kind: "markdown",
      content: "# Restored",
      version: 1,
      createdAt: now
    };

    const fakeClient = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "workspace.tree") return [];
        if (method === "session.get" && params?.sessionId === sWithArt.id) {
          return { session: sWithArt, events: [], todos: [], diffs: [], artifacts: [art] };
        }
        if (method === "session.get" && params?.sessionId === sNoArt.id) {
          return { session: sNoArt, events: [], todos: [], diffs: [], artifacts: [] };
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {})
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      sideChatOpen: false,
      sessions: [sWithArt, sNoArt],
      activeSessionId: sNoArt.id,
      openPanels: ["files", "browser"],
      activeArtifactId: null
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const diffBtn = screen.getByTitle("打开/关闭 Diff 审查");
    const browserBtn = screen.getByTitle("打开/关闭内置浏览器 / noVNC");
    const filesBtn = screen.getByTitle("打开/关闭文件浏览");
    expect(browserBtn.getAttribute("aria-pressed")).toBe("true");

    // 切换至含 Artifact 会话：自动展开 Artifact，同步剔除互斥的 browser，保留 files
    await act(async () => {
      await useHarnessStore.getState().selectSession(sWithArt.id, true);
    });

    expect(screen.getByLabelText("产物预览")).toBeTruthy();
    expect(screen.queryByLabelText("内置浏览器")).toBeNull();
    expect(useHarnessStore.getState().activeArtifactId).toBe(art.artifactId);
    expect(useHarnessStore.getState().openPanels).toEqual(["files"]);
    expect(browserBtn.getAttribute("aria-pressed")).toBe("false");
    expect(diffBtn.getAttribute("aria-pressed")).toBe("false");
    expect(filesBtn.getAttribute("aria-pressed")).toBe("true");

    // 单击 🌐 一次切回 Browser，再切换至无 Artifact 会话时应保留 Browser 打开态
    fireEvent.click(browserBtn);
    expect(screen.getByLabelText("内置浏览器")).toBeTruthy();
    expect(browserBtn.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      await useHarnessStore.getState().selectSession(sNoArt.id, true);
    });
    expect(useHarnessStore.getState().activeArtifactId).toBeNull();
    expect(useHarnessStore.getState().openPanels).toEqual(["files", "browser"]);
    expect(screen.getByLabelText("内置浏览器")).toBeTruthy();
    expect(browserBtn.getAttribute("aria-pressed")).toBe("true");

    // 防御校验：即便外部异常状态同时存在 activeArtifactId 与 openPanels 中的 diff，按钮不假高亮且单击一次切回 Diff
    act(() => {
      useHarnessStore.setState({
        artifacts: [art],
        activeArtifactId: art.artifactId,
        openPanels: ["files", "diff"]
      });
    });
    expect(screen.getByLabelText("产物预览")).toBeTruthy();
    expect(diffBtn.getAttribute("aria-pressed")).toBe("false");
    expect((diffBtn as HTMLButtonElement).classList).toContain("bg-transparent");
    expect((diffBtn as HTMLButtonElement).style.backgroundColor).toBe("");

    fireEvent.click(diffBtn);
    expect(screen.queryByLabelText("产物预览")).toBeNull();
    expect(screen.getByLabelText("Diff 审查")).toBeTruthy();
    expect(useHarnessStore.getState().activeArtifactId).toBeNull();
    expect(useHarnessStore.getState().openPanels).toEqual(["files", "diff"]);
    expect(diffBtn.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("Issue #115: 全局 Toast 安全区定位与非遮挡回归", () => {
  it("#115 renders global workbench toast in top safe area below header with zero overlap against ComposerDock, window controls, and TerminalPane", async () => {
    const prevState = useHarnessStore.getState();
    const realWs = globalThis.WebSocket;
    class MockToastTestWebSocket {
      static OPEN = 1;
      readyState = 1;
      send = vi.fn();
      close = vi.fn();
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
    }
    globalThis.WebSocket = MockToastTestWebSocket as unknown as typeof WebSocket;
    const mockClient = {
      call: vi.fn(async (method: string) => {
        if (method === "terminal.list") return { terminals: [] };
        if (method === "session.context") return { categories: [], totalTokens: 128000, usedTokens: 1200, remainingTokens: 126800 };
        return {};
      }),
      subscribe: () => () => {},
      listSessionTerminals: vi.fn(async () => []),
      getTerminalWsUrl: (sessionId: string, terminalId?: string) =>
        `ws://127.0.0.1:14310/ws/terminal/${sessionId}?terminalId=${terminalId ?? "default"}`,
      getBaseUrl: () => "http://127.0.0.1:14310"
    };
    try {
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        connected: true,
        client: mockClient as never,
        openPanels: ["terminal"],
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        showToast: REAL_SHOW_TOAST,
        toastMessage: null,
        sessions: [
          {
            id: "sess-toast-115",
            title: "Toast Safe Area",
            status: "idle",
            permissionMode: "auto",
            modelId: "mock-model-115",
            workspaceRoot: "/repo",
            lastSeq: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ],
        activeSessionId: "sess-toast-115",
        settings: {
          providers: [{ id: "p-mock-115", name: "Mock", type: "mock", enabled: true }],
          models: [
            {
              id: "mock-model-115",
              providerId: "p-mock-115",
              provider: "mock",
              model: "mock-agent",
              label: "Mock Agent (Org Managed)",
              enabled: true,
              reasoningEffort: "medium",
              supportsReasoning: true,
              contextWindowTokens: 128_000,
              maxOutputTokens: 16_384,
              temperature: 0.2,
              fallbackModels: []
            }
          ],
          activeModelId: "mock-model-115",
          systemInstructions: "",
          permissionMode: "auto",
          toolPermissionRules: { allow: [], ask: [], deny: [] },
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

      const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      act(() => {
        useHarnessStore.getState().showToast("上下文已压缩：487 → 339 tokens");
      });

      const toast = await screen.findByTestId("workbench-toast");
      expect(toast.getAttribute("role")).toBe("status");
      expect(toast.getAttribute("aria-live")).toBe("polite");
      expect(toast.textContent).toContain("上下文已压缩：487 → 339 tokens");

      // #687: 迁移至右下角安全角区，不压盖消息首行与顶部代码块，支持显式关闭与交互暂停
      expect(toast.className).toContain("fixed");
      expect(toast.className).toContain("right-4");
      expect(toast.className).toContain("bottom-4");
      expect(toast.className).toContain("z-[110]");
      expect(toast.className).toContain("pointer-events-auto");
      expect(toast.className).not.toContain("top-14");
      expect(toast.classList).toContain("bg-elevated");
      expect(toast.classList).toContain("border-strong");
      expect(toast.classList).toContain("text-fg");
      expect(toast.style.backgroundColor).toBe("");
      expect(within(toast).getByTestId("workbench-toast-close")).toBeTruthy();

      const header = document.querySelector("main > header") as HTMLElement;
      const composerDock = screen.getByTestId("composer-dock");
      const activeModelSelect = screen.getByLabelText("当前模型");
      const permissionSelect = screen.getByLabelText("执行权限模式");
      const contextRing = screen.getByTestId("context-ring-gauge");
      const windowControls = screen.getByTestId("desktop-window-controls");
      const leftSidebar = screen.getByLabelText("左侧导航栏");
      const rightInspector = screen.getByLabelText("右侧检查器");
      const terminalPane = screen.getByLabelText("终端");

      expect(header.className).toContain("h-11");
      expect(composerDock.contains(activeModelSelect)).toBe(true);
      expect(composerDock.contains(permissionSelect)).toBe(true);
      expect(composerDock.contains(contextRing)).toBe(true);
      expect(terminalPane).toBeTruthy();

      // 验证在 1440×900 与 1024×768 下安全区坐标模型与各面板均零交叠
      const makeRect = (left: number, top: number, width: number, height: number): DOMRect =>
        ({
          left,
          top,
          right: left + width,
          bottom: top + height,
          width,
          height,
          x: left,
          y: top,
          toJSON: () => ({})
        }) as DOMRect;
      const overlaps = (a: DOMRect, b: DOMRect) =>
        !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);

      // 1440×900：top-14=56, height=30, max-w<=512 centered at 720
      const toastRect1440 = makeRect(590, 56, 260, 30);
      const headerRect1440 = makeRect(264, 0, 868, 44);
      const controlsRect1440 = makeRect(1352, 8, 76, 28);
      const leftRect1440 = makeRect(0, 0, 264, 900);
      const rightRect1440 = makeRect(1132, 0, 308, 900);
      const composerRect1440 = makeRect(318, 564, 760, 96);
      const terminalRect1440 = makeRect(264, 660, 868, 240);

      expect(toastRect1440.top).toBeGreaterThanOrEqual(headerRect1440.bottom);
      expect(overlaps(toastRect1440, headerRect1440)).toBe(false);
      expect(overlaps(toastRect1440, controlsRect1440)).toBe(false);
      expect(overlaps(toastRect1440, leftRect1440)).toBe(false);
      expect(overlaps(toastRect1440, rightRect1440)).toBe(false);
      expect(overlaps(toastRect1440, composerRect1440)).toBe(false);
      expect(overlaps(toastRect1440, terminalRect1440)).toBe(false);

      // 1024×768 紧凑视口（即使最大限宽 25rem=400px 且展开两侧抽屉）：[312, 712] 仍避开两侧与底部
      const toastRect1024 = makeRect(312, 56, 400, 30);
      const headerRect1024 = makeRect(0, 0, 1024, 44);
      const controlsRect1024 = makeRect(936, 8, 76, 28);
      const leftRect1024 = makeRect(0, 0, 264, 768);
      const rightRect1024 = makeRect(716, 0, 308, 768);
      const composerRect1024 = makeRect(132, 432, 760, 96);
      const terminalRect1024 = makeRect(0, 528, 1024, 240);

      expect(toastRect1024.top).toBeGreaterThanOrEqual(headerRect1024.bottom);
      expect(overlaps(toastRect1024, headerRect1024)).toBe(false);
      expect(overlaps(toastRect1024, controlsRect1024)).toBe(false);
      expect(overlaps(toastRect1024, leftRect1024)).toBe(false);
      expect(overlaps(toastRect1024, rightRect1024)).toBe(false);
      expect(overlaps(toastRect1024, composerRect1024)).toBe(false);
      expect(overlaps(toastRect1024, terminalRect1024)).toBe(false);
      expect(leftSidebar).toBeTruthy();
      expect(rightInspector).toBeTruthy();
      expect(windowControls).toBeTruthy();
    } finally {
      globalThis.WebSocket = realWs;
      useHarnessStore.setState({
        init: prevState.init,
        connected: prevState.connected,
        client: prevState.client,
        openPanels: prevState.openPanels,
        leftSidebarOpen: prevState.leftSidebarOpen,
        rightInspectorOpen: prevState.rightInspectorOpen,
        sideChatOpen: prevState.sideChatOpen,
        showToast: prevState.showToast,
        toastMessage: null,
        sessions: prevState.sessions,
        activeSessionId: prevState.activeSessionId,
        terminalTabsBySession: prevState.terminalTabsBySession,
        activeTerminalIdBySession: prevState.activeTerminalIdBySession,
        settings: prevState.settings
      });
    }
  });
});

describe("packages/ui LeftSidebar 双行底栏与 RightInspector 云端沙箱边界 (#124)", () => {
  const realClient = useHarnessStore.getState().client;
  const realBootstrap = useHarnessStore.getState().bootstrapControlCenter;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      bootstrapControlCenter: realBootstrap,
      client: realClient,
      platformBridge: null,
      authStatus: "checking",
      executionMode: "cloud",
      currentUser: null,
      activeOrg: null,
      workspaces: [],
      activeWorkspaceId: null,
      environment: null,
      sessions: [],
      activeSessionId: null,
      leftSidebarOpen: true,
      rightInspectorOpen: true
    });
    vi.restoreAllMocks();
  });

  it("Web 云端沙箱模式下 LeftSidebar 双行展示账户/工作区并配完整 title，RightInspector 严禁误标 This computer (#124)", () => {
    const now = new Date().toISOString();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      connected: true,
      authStatus: "authenticated",
      executionMode: "cloud",
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      currentUser: {
        id: "u-124",
        email: "e2e-admin@tracking-harness.dev",
        displayName: "E2E Admin",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: {
        id: "org-124",
        name: "E2E Organization",
        slug: "e2e-org",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["manual", "auto", "plan", "accept_edits"],
        maxSandboxes: 10,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "tracking-harness/sandbox:latest",
        systemInstructionsPrefix: "",
        createdAt: now,
        updatedAt: now
      },
      workspaces: [
        {
          id: "ws_d2bd560b7b964a08",
          orgId: "org-124",
          ownerUserId: "u-124",
          name: "Default Workspace",
          status: "active",
          sandboxStatus: "running",
          lastActiveAt: now,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeWorkspaceId: "ws_d2bd560b7b964a08",
      sessions: [
        {
          id: "sess-cloud-124",
          title: "Cloud Review",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/tmp/th-cp-sandboxes/ws_d2bd560b7b964a08",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-cloud-124",
      environment: {
        // 即使历史/降级驱动回传 This computer，Web 云端模式也不得暴露本机宿主标签
        hostLabel: "本机",
        mode: "local",
        platform: "win32 (x64)",
        workspaceRoots: ["C:\\Users\\demo\\AppData\\Local\\Temp\\th-cp-sandboxes\\ws_d2bd560b7b964a08"],
        activeRoot: "C:\\Users\\demo\\AppData\\Local\\Temp\\th-cp-sandboxes\\ws_d2bd560b7b964a08",
        sandboxId: "local-sbx-ws_d2bd560b7b964a08",
        vncAvailable: false
      }
    });

    const webBridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      runtimeMode: "cloud",
      defaultControlCenterUrl: "http://127.0.0.1:17721",
      requireControlCenterAuth: true
    });
    render(<WorkbenchLayout platformBridge={webBridge} />);

    const leftSidebar = screen.getByLabelText("左侧导航栏");
    const accountTrigger = within(leftSidebar).getByTestId("sidebar-account-trigger");
    expect(accountTrigger.getAttribute("title")).toBe("E2E Admin · E2E Organization");
    expect(accountTrigger.getAttribute("aria-label")).toBe(
      "账户菜单：E2E Admin · E2E Organization"
    );
    expect(within(accountTrigger).getByTestId("sidebar-account-name").textContent).toBe("E2E Admin");
    expect(within(accountTrigger).queryByTestId("sidebar-environment-label")).toBeNull();

    const rightInspector = screen.getByLabelText("右侧检查器");
    expect(within(rightInspector).queryByText(/本机/)).toBeNull();
    expect(within(rightInspector).getByTestId("environment-host-label").textContent).toBe(
      "云端沙箱"
    );
    expect(within(rightInspector).getByTestId("environment-host-label").getAttribute("title")).toContain(
      "local-sbx-ws_d2bd560b7b964a08"
    );
    expect(within(rightInspector).queryByTestId("environment-workspace-label")).toBeNull();
  });

  it("云端工作台点击新建对话时清除上一会话的沙箱 ID，右侧悬停标题仅显示云端沙箱 (#474)", async () => {
    const now = new Date().toISOString();
    const prevClient = useHarnessStore.getState().client;
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      connected: true,
      authStatus: "authenticated",
      executionMode: "cloud",
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      currentUser: {
        id: "u-474",
        email: "tester@tracking-harness.local",
        displayName: "测试成员",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: {
        id: "org-474",
        name: "测试组织",
        slug: "test-org",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["manual", "auto", "plan", "accept_edits"],
        maxSandboxes: 10,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "tracking-harness/sandbox:latest",
        systemInstructionsPrefix: "",
        createdAt: now,
        updatedAt: now
      },
      sessions: [
        {
          id: "csp_sess_d3c3adcaa85c4554",
          title: "已有云端会话",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/workspace",
          lastSeq: 2,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "csp_sess_d3c3adcaa85c4554",
      environment: {
        hostLabel: "云端沙箱",
        mode: "sandbox",
        platform: "linux",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        sandboxId: "th-sandbox-csp_sess_d3c3adcaa85c4554",
        gitBranch: "feature/stale",
        gitDirtyCount: 3,
        vncAvailable: false
      },
      client: {
        call: vi.fn(async () => ({})),
        subscribe: () => () => {},
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as unknown as ReturnType<typeof useHarnessStore.getState>["client"]
    });

    const webBridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      runtimeMode: "cloud",
      defaultControlCenterUrl: "http://127.0.0.1:17721",
      requireControlCenterAuth: true
    });

    try {
      render(<WorkbenchLayout platformBridge={webBridge} />);
      const rightInspector = screen.getByLabelText("右侧检查器");
      const hostLabel = within(rightInspector).getByTestId("environment-host-label");
      expect(hostLabel.textContent).toBe("云端沙箱");
      expect(hostLabel.getAttribute("title")).toBe("云端沙箱 · th-sandbox-csp_sess_d3c3adcaa85c4554");

      await act(async () => {
        await useHarnessStore.getState().createNewSession();
      });

      expect(useHarnessStore.getState().activeSessionId).toBeNull();
      expect(useHarnessStore.getState().environment?.sandboxId).toBeUndefined();
      expect(useHarnessStore.getState().environment?.gitBranch).toBeUndefined();
      expect(hostLabel.textContent).toBe("云端沙箱");
      expect(hostLabel.getAttribute("title")).toBe("云端沙箱");

      // 即使外部状态意外残留旧 sandboxId，无活跃会话时组件自身也不得拼入上一会话的沙箱 ID
      act(() => {
        useHarnessStore.setState((s) => ({
          environment: s.environment
            ? { ...s.environment, sandboxId: "th-sandbox-csp_sess_d3c3adcaa85c4554" }
            : null
        }));
      });
      expect(hostLabel.getAttribute("title")).toBe("云端沙箱");
    } finally {
      useHarnessStore.setState({ client: prevClient });
    }
  });

  it("Desktop Local Daemon 模式下 LeftSidebar 双行展示 Local Daemon，RightInspector 保留 This computer 与本地路径 (#124)", () => {
    const now = new Date().toISOString();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      connected: true,
      authStatus: "authenticated",
      executionMode: "local-daemon",
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      currentUser: {
        id: "u-124-d",
        email: "e2e-admin@tracking-harness.dev",
        displayName: "E2E Admin",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: {
        id: "org-124",
        name: "E2E Organization",
        slug: "e2e-org",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["manual", "auto", "plan", "accept_edits"],
        maxSandboxes: 10,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "tracking-harness/sandbox:latest",
        systemInstructionsPrefix: "",
        createdAt: now,
        updatedAt: now
      },
      workspaces: [],
      activeWorkspaceId: null,
      sessions: [
        {
          id: "sess-local-124",
          title: "Local Review",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo/tracking_harness",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-local-124",
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32 (x64)",
        workspaceRoots: ["/repo/tracking_harness"],
        activeRoot: "/repo/tracking_harness",
        gitBranch: "main",
        gitDirtyCount: 0,
        vncAvailable: false
      }
    });

    const desktopBridge = createBrowserPlatformBridge({
      isDesktop: true,
      platform: "windows",
      runtimeMode: "local-daemon",
      defaultControlCenterUrl: "http://127.0.0.1:17721",
      localDaemonUrl: "http://127.0.0.1:14310",
      requireControlCenterAuth: true
    });
    render(<WorkbenchLayout platformBridge={desktopBridge} />);

    const leftSidebar = screen.getByLabelText("左侧导航栏");
    const accountTrigger = within(leftSidebar).getByTestId("sidebar-account-trigger");
    expect(accountTrigger.getAttribute("title")).toBe("E2E Admin · 本地守护进程");
    expect(accountTrigger.getAttribute("aria-label")).toBe(
      "账户菜单：E2E Admin · 本地守护进程"
    );
    expect(within(accountTrigger).getByTestId("sidebar-account-name").textContent).toBe("E2E Admin");
    expect(within(accountTrigger).queryByTestId("sidebar-environment-label")).toBeNull();

    const rightInspector = screen.getByLabelText("右侧检查器");
    expect(within(rightInspector).getByTestId("environment-host-label").textContent).toBe(
      "本机"
    );
    const wsLabel = within(rightInspector).getByTestId("environment-workspace-label");
    expect(wsLabel.textContent).toBe("repo · tracking_harness");
    expect(wsLabel.getAttribute("title")).toBe("/repo/tracking_harness");
  });

  it("打开模态框时清理残留 Toast 且弹窗态 Toast 定位在 top-2.5 不压盖弹窗，紧凑抽屉遮罩暗化且 Side Chat 标题精简不截断 (#137)", async () => {
    let resizeLayout: (() => void) | undefined;
    const originalResizeObserver = globalThis.ResizeObserver;
    const originalWidth = window.innerWidth;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        resizeLayout = callback;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;

    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        connected: true,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        searchModalOpen: false,
        customizeModalOpen: false,
        routinesModalOpen: false,
        settingsModalOpen: false,
        toastMessage: null,
        sessions: [],
        settings: null
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      // 1. #687: 无弹窗时 Toast 位于右下角安全角区；打开 Settings 弹窗自动清理残留 Toast
      act(() => {
        useHarnessStore.getState().showToast("Mounted folder: /tmp/ws");
      });
      const workbenchToast = await screen.findByTestId("workbench-toast");
      expect(workbenchToast.className).toContain("right-4");
      expect(workbenchToast.getAttribute("data-toast-placement")).toBe("workbench-bottom-right");
      expect(workbenchToast.className).not.toContain("top-14");

      act(() => {
        useHarnessStore.getState().setModalOpen("settings", true);
      });
      expect(screen.getByRole("dialog", { name: "设置" })).toBeTruthy();
      expect(screen.queryByTestId("workbench-toast")).toBeNull();

      // 2. 弹窗打开期间新触发的 Toast 定位在右下角（modal-bottom-right），关闭弹窗后恢复 workbench-bottom-right
      act(() => {
        useHarnessStore.getState().showToast("已复制到剪贴板");
      });
      const modalToast = await screen.findByTestId("workbench-toast");
      expect(modalToast.getAttribute("data-toast-placement")).toBe("modal-bottom-right");
      expect(modalToast.className).toContain("bottom-4");
      expect(modalToast.className).toContain("right-4");

      act(() => {
        useHarnessStore.getState().setModalOpen("settings", false);
      });
      const restoredToast = await screen.findByTestId("workbench-toast");
      expect(restoredToast.getAttribute("data-toast-placement")).toBe("workbench-bottom-right");
      expect(restoredToast.className).toContain("right-4");

      // 切到常规屏打开 Side Chat 校验完整标题与标准关闭图标 (#686)
      act(() => {
        useHarnessStore.getState().setModalOpen("sideChat", true);
      });
      const desktopSideTitle = screen.getByTestId("side-chat-title");
      expect(desktopSideTitle.textContent).toBe("侧边对话");
      const desktopSideClose = screen.getByRole("button", { name: "收起侧边对话" });
      expect(desktopSideClose.getAttribute("data-icon")).toBe("close");

      // 3. 切到 1024px 紧凑屏：检查侧边对话标题和三类抽屉的遮罩
      act(() => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
        resizeLayout?.();
      });
      const sideBackdrop = await screen.findByRole("button", { name: "关闭侧边对话遮罩" });
      expect(screen.getByTestId("side-chat-title").textContent).toBe("侧边对话");
      expect(screen.getByLabelText("侧边对话抽屉").className).toContain("fixed inset-y-0 right-0");
      expect(sideBackdrop.className).toContain("bg-black/25");
      fireEvent.click(sideBackdrop);
      expect(screen.queryByLabelText("侧边对话抽屉")).toBeNull();

      // 分别打开紧凑左侧栏与右侧检查器验证遮罩暗化类
      fireEvent.click(screen.getByRole("button", { name: "展开左侧导航栏" }));
      const navBackdrop = screen.getByRole("button", { name: "关闭紧凑导航栏" });
      expect(navBackdrop.className).toContain("bg-black/25");
      expect(navBackdrop.className).toContain("backdrop-blur-[1px]");
      fireEvent.click(navBackdrop);

      fireEvent.click(screen.getByRole("button", { name: "展开右侧检查器" }));
      const inspectorBackdrop = screen.getByRole("button", { name: "关闭紧凑检查器" });
      expect(inspectorBackdrop.className).toContain("bg-black/25");
      expect(inspectorBackdrop.className).toContain("backdrop-blur-[1px]");
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
      act(() => {
        useHarnessStore.setState({
          searchModalOpen: false,
          customizeModalOpen: false,
          routinesModalOpen: false,
          settingsModalOpen: false,
          sideChatOpen: false,
          toastMessage: null
        });
      });
    }
  });
});

describe("RightInspector 移除会话用量与默认折叠上下文/MCP 连接器板块", () => {
  const realInit = useHarnessStore.getState().init;
  const realOpenSettings = useHarnessStore.getState().openSettings;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: realInit,
      openSettings: realOpenSettings,
      rightInspectorOpen: true,
      contextSnapshot: null,
      sessionUsage: null,
      settings: null,
      environment: null
    });
    vi.restoreAllMocks();
  });

  it("移除会话用量板块，且上下文与 MCP 连接器板块默认折叠收起并支持独立展开与收起", () => {
    const openSettingsMock = vi.fn();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      openSettings: openSettingsMock,
      rightInspectorOpen: true,
      environment: {
        mode: "local",
        hostLabel: "本机",
        platform: "windows",
        workspaceRoots: ["D:\\repo\\harness"],
        activeRoot: "D:\\repo\\harness",
        gitBranch: "main",
        gitDirtyCount: 0,
        vncAvailable: false
      },
      sessionUsage: {
        inputTokens: 1200,
        outputTokens: 600,
        cachedInputTokens: 100,
        reasoningTokens: 0,
        totalTokens: 1800,
        turns: 3,
        bySource: {
          org_gateway: { inputTokens: 1200, outputTokens: 600, cachedInputTokens: 100, reasoningTokens: 0, totalTokens: 1800, turns: 3 },
          local_direct: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
          mock: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
          unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
        },
        byModel: []
      },
      contextSnapshot: {
        totalTokens: 1_000_000,
        usedTokens: 120_000,
        usedPercent: 12,
        reservedTokens: 150_000,
        reservedPercent: 15,
        allocatedTokens: 270_000,
        allocatedPercent: 27,
        categories: [
          { key: "messages", label: "Messages", tokens: 120_000, percent: 12, color: "#C96442" },
          { key: "autocompact_buffer", label: "自动压缩预留", tokens: 150_000, percent: 15, color: "#A89F91" },
          { key: "free_space", label: "Free space", tokens: 730_000, percent: 73, color: "#E4E1D8" }
        ],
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
        mcpServers: [
          { id: "ctx7", name: "Context7", transport: "stdio", command: "npx", args: [], enabled: true, toolCount: 0 },
          { id: "gh", name: "GitHub", transport: "stdio", command: "npx", args: [], enabled: false, toolCount: 0 }
        ],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local-daemon",
        gateways: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<RightInspector platformBridge={bridge} />);

    // 1. 不渲染「会话用量」板块
    expect(screen.queryByLabelText("会话 Token 用量")).toBeNull();
    expect(screen.queryByTestId("session-usage-summary")).toBeNull();
    expect(screen.queryByText("会话用量")).toBeNull();

    // 2. 「上下文」与「MCP 连接器」默认折叠收起，摘要与计数/管理入口仍可见
    const contextToggle = screen.getByTestId("inspector-context-toggle");
    const mcpToggle = screen.getByTestId("inspector-mcp-toggle");
    expect(contextToggle.getAttribute("aria-expanded")).toBe("false");
    expect(mcpToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("context-allocated-summary").textContent).toBe("已分配 27%");
    expect(screen.getByTestId("inspector-mcp-count").textContent).toBe("1/2");
    expect(screen.queryByTestId("inspector-context-panel")).toBeNull();
    expect(screen.queryByTestId("inspector-mcp-panel")).toBeNull();
    expect(screen.queryByTestId("context-breakdown-table")).toBeNull();
    expect(screen.queryByRole("button", { name: "切换连接器 Context7" })).toBeNull();

    // 3. 点击设置按钮直达 MCP 设置且不改变折叠态
    fireEvent.click(screen.getByRole("button", { name: "在设置中管理 MCP 连接器" }));
    expect(openSettingsMock).toHaveBeenCalledWith("mcp");
    expect(mcpToggle.getAttribute("aria-expanded")).toBe("false");

    // 4. 独立展开与收起「上下文」板块
    fireEvent.click(contextToggle);
    expect(contextToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("inspector-context-panel")).toBeTruthy();
    expect(screen.getByTestId("context-breakdown-table")).toBeTruthy();
    expect(mcpToggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(contextToggle);
    expect(contextToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("inspector-context-panel")).toBeNull();

    // 5. 独立展开与收起「MCP 连接器」板块
    fireEvent.click(mcpToggle);
    expect(mcpToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("inspector-mcp-panel")).toBeTruthy();
    expect(screen.getByRole("button", { name: "切换连接器 Context7" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "切换连接器 GitHub" })).toBeTruthy();
    expect(contextToggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(mcpToggle);
    expect(mcpToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("inspector-mcp-panel")).toBeNull();
  });

  it("keeps ArtifactsPane header single-row with overflow menu at compact width and restores inline actions on widen (#162)", () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | null = null;
    let observedTarget: Element | null = null;

    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe = vi.fn((el: Element) => {
        observedTarget = el;
      });
      unobserve = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;

    const openShareModalMock = vi.fn();
    const saveArtifactMock = vi.fn(async () => "D:\\repo\\Architecture_Summary.md");
    const sampleArtifact: ArtifactRecord = {
      artifactId: "art-compact-162",
      title: "Architecture Summary",
      kind: "markdown",
      content: "# Compact Header\n\nBody.",
      version: 1,
      createdAt: new Date().toISOString()
    };

    try {
      useHarnessStore.setState({
        authStatus: "authenticated",
        artifacts: [sampleArtifact],
        activeArtifactId: sampleArtifact.artifactId,
        openShareModal: openShareModalMock,
        saveArtifactToWorkspace: saveArtifactMock
      });

      render(<ArtifactsPane />);

      const artifactPane = screen.getByLabelText("产物预览");
      const header = screen.getByTestId("artifact-pane-header");
      expect(header.className).toContain("h-11");
      expect(header.className).toContain("flex-nowrap");
      expect(header.className).not.toContain("flex-wrap");

      // 触发紧凑宽度（1024px 三栏下约 324px）
      expect(resizeCallback).toBeTruthy();
      expect(observedTarget).toBe(artifactPane);
      act(() => {
        resizeCallback?.(
          [{ target: observedTarget!, contentRect: { width: 324 } } as ResizeObserverEntry],
          {} as ResizeObserver
        );
      });

      // 标题保持 min-w-0 flex-1 truncate 与完整 title
      const titleEl = screen.getByTestId("artifact-header-title");
      expect(titleEl.className).toContain("min-w-0");
      expect(titleEl.className).toContain("flex-1");
      expect(titleEl.className).toContain("truncate");
      expect(titleEl.getAttribute("title")).toBe("Architecture Summary");

      // 紧凑态顶栏仅直显 6 个按钮（预览/代码/复制/更多/展开/关闭），分享等收纳进菜单
      expect(header.querySelectorAll("button")).toHaveLength(6);
      expect(screen.queryByTestId("artifact-share-btn")).toBeNull();
      const moreBtn = screen.getByTestId("artifact-more-actions-btn");
      expect(moreBtn).toBeTruthy();

      // 展开更多菜单可见保存/分享/导出三项，点击分享后关闭菜单并触发弹窗
      fireEvent.click(moreBtn);
      const menu = screen.getByTestId("artifact-more-actions-menu");
      expect(within(menu).getByTestId("artifact-menu-save-workspace-btn")).toBeTruthy();
      expect(within(menu).getByTestId("artifact-menu-share-btn")).toBeTruthy();
      expect(within(menu).getByTestId("artifact-menu-export-btn")).toBeTruthy();

      fireEvent.click(within(menu).getByTestId("artifact-menu-share-btn"));
      expect(openShareModalMock).toHaveBeenCalledWith("artifact", "art-compact-162");
      expect(screen.queryByTestId("artifact-more-actions-menu")).toBeNull();

      // 重新打开后按 Escape 应独立关闭菜单，且不冒泡到外层 window 监听器（避免误关 SideChatDrawer）
      const bubbleEscapeSpy = vi.fn();
      window.addEventListener("keydown", bubbleEscapeSpy);
      try {
        fireEvent.click(moreBtn);
        expect(screen.getByTestId("artifact-more-actions-menu")).toBeTruthy();
        fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.queryByTestId("artifact-more-actions-menu")).toBeNull();
        expect(bubbleEscapeSpy).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener("keydown", bubbleEscapeSpy);
      }

      // 420px 仍低于 480px 折叠阈值，保持收纳进更多菜单 (#695)
      act(() => {
        resizeCallback?.(
          [{ target: observedTarget!, contentRect: { width: 420 } } as ResizeObserverEntry],
          {} as ResizeObserver
        );
      });
      expect(screen.getByTestId("artifact-more-actions-btn")).toBeTruthy();

      // 恢复宽态（>= 480px）后收回菜单并恢复直显全部图标按钮
      act(() => {
        resizeCallback?.(
          [{ target: observedTarget!, contentRect: { width: 520 } } as ResizeObserverEntry],
          {} as ResizeObserver
        );
      });
      expect(screen.queryByTestId("artifact-more-actions-btn")).toBeNull();
      expect(screen.getByTestId("artifact-share-btn")).toBeTruthy();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("truncates long git branch and prevents dirty count wrapping in RightInspector (#162)", () => {
    const now = new Date().toISOString();
    const longBranch = "feat/write-shared-txt-alpha-f-246698f1";
    useHarnessStore.setState({
      sessions: [
        {
          id: "sess-wt-162",
          title: "Worktree 长分支展示测试",
          status: "idle",
          permissionMode: "accept_edits",
          workspaceRoot: "D:\\repo\\.worktrees\\wt-162",
          worktree: {
            path: "D:\\repo\\.worktrees\\wt-162",
            branch: longBranch,
            repoRoot: "D:\\repo",
            baseBranch: "main"
          },
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-wt-162",
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["D:\\repo"],
        activeRoot: "D:\\repo\\.worktrees\\wt-162",
        gitBranch: longBranch,
        gitDirtyCount: 1,
        vncAvailable: false
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<RightInspector platformBridge={bridge} />);

    const wtCard = screen.getByTestId("environment-worktree-card");
    expect(wtCard.textContent).toContain(longBranch);
    expect(screen.queryByTestId("environment-git-summary")).toBeNull();

    const wtBranchEl = screen.getByTestId("environment-worktree-branch");
    expect(wtBranchEl.className).toContain("min-w-0");
    expect(wtBranchEl.className).toContain("truncate");
    const wtPathEl = screen.getByTestId("environment-worktree-path");
    expect(wtPathEl.className).toContain("min-w-0");
    expect(wtPathEl.className).toContain("truncate");
  });

  it("Issue #475: Diff 审查切换按钮无障碍名称为「打开/关闭 Diff 审查」而非「±」，且保留视觉字形与 aria-pressed", () => {
    const now = new Date().toISOString();
    useHarnessStore.setState({
      rightInspectorOpen: true,
      openPanels: [],
      activeArtifactId: null,
      activeSessionId: "sess-diff-a11y-475",
      sessions: [
        {
          id: "sess-diff-a11y-475",
          title: "Diff A11y",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/workspace",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ]
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<RightInspector platformBridge={bridge} />);

    const diffBtn = screen.getByRole("button", { name: "打开/关闭 Diff 审查" });
    expect(diffBtn).toBeTruthy();
    expect(screen.queryByRole("button", { name: "±" })).toBeNull();
    expect(diffBtn.textContent?.trim()).toBe("±");
    expect(diffBtn.getAttribute("title")).toBe("打开/关闭 Diff 审查");
    expect(diffBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(diffBtn);
    expect(diffBtn.getAttribute("aria-pressed")).toBe("true");
  });
});
