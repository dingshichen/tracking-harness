// @vitest-environment happy-dom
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
import type { HarnessEventEnvelope, HarnessSettings, SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { SideChatDrawer } from "../components/SideChatDrawer.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  getComposerInputValue,
  REAL_INIT,
  REAL_SET_ACTIVE_MODEL,
  registerUiWorkbenchHooks,
  setComposerInputValue
} from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

describe("Side Chat 会话隔离、无模型引导与交互健壮性 (#66)", () => {
  const realClient = useHarnessStore.getState().client;

  const makeSideChatSettings = (enabled = true): HarnessSettings => ({
    activeModelId: enabled ? "p-sc::mock-echo" : "",
    providers: [
      {
        id: "p-sc",
        name: "Mock Provider",
        type: "mock",
        enabled: true,
        baseUrl: ""
      }
    ],
    models: enabled
      ? [
          {
            id: "p-sc::mock-echo",
            providerId: "p-sc",
            provider: "mock",
            model: "mock-echo",
            label: "Mock Echo",
            enabled: true,
            reasoningEffort: "high",
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      : [],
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
  });

  const makeSessionSummary = (id: string, title: string): SessionSummary => ({
    id,
    title,
    status: "idle",
    permissionMode: "auto",
    workspaceRoot: "/repo",
    lastSeq: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      connected: false,
      sessions: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      settings: null,
      authStatus: "unauthenticated",
      executionMode: "cloud",
      sideChatOpen: false,
      sideChatMessages: [],
      sideChatLoading: false,
      sideChatModelWarning: false
    });
  });

  it("在途 Side Chat 请求期间切换会话会重置加载态且旧响应或报错不污染新会话", async () => {
    const sessA = makeSessionSummary("sess-sc-a", "Session A");
    const sessB = makeSessionSummary("sess-sc-b", "Session B");

    const pendingRequests: Array<{
      sessionId: string;
      prompt: string;
      resolve: (v: { sideChatId: string; answer: string }) => void;
      reject: (err: Error) => void;
    }> = [];

    const fakeClient = {
      call: vi.fn((method: string, params?: unknown) => {
        if (method === "session.get") {
          const { sessionId } = params as { sessionId: string };
          const session = sessionId === sessB.id ? sessB : sessA;
          return Promise.resolve({
            session,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            context: null
          });
        }
        if (method === "session.sideChat") {
          const p = params as { sessionId: string; sideChatId: string; prompt: string };
          return new Promise<{ sideChatId: string; answer: string }>((resolve, reject) => {
            pendingRequests.push({
              sessionId: p.sessionId,
              prompt: p.prompt,
              resolve,
              reject
            });
          });
        }
        return Promise.resolve({});
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310"
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sessA, sessB],
      activeSessionId: sessA.id,
      activeSessionStatus: "idle",
      settings: makeSideChatSettings(true),
      sideChatOpen: true,
      sideChatMessages: [],
      sideChatLoading: false
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const sideInput = screen.getByRole("textbox", { name: "输入侧边追问" }) as HTMLInputElement;
    const sendBtn = screen.getByRole("button", { name: "发送侧边追问" }) as HTMLButtonElement;

    // 1. 在会话 A 发起第一次 Side Chat，请求在途中
    fireEvent.change(sideInput, { target: { value: "Question from A" } });
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(pendingRequests).toHaveLength(1);
    });
    expect(useHarnessStore.getState().sideChatLoading).toBe(true);
    expect(useHarnessStore.getState().sideChatMessages).toHaveLength(2);
    expect(sendBtn.disabled).toBe(true);

    // 2. 请求尚未返回时切换至会话 B：loading 必须立即重置为 false 且消息清空
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessB.id, true);
    });

    expect(useHarnessStore.getState().activeSessionId).toBe(sessB.id);
    expect(useHarnessStore.getState().sideChatLoading).toBe(false);
    expect(useHarnessStore.getState().sideChatMessages).toEqual([]);

    // 3. 会话 B 的发送按钮解锁，立即在会话 B 发起新提问
    fireEvent.change(sideInput, { target: { value: "Question from B" } });
    expect(sendBtn.disabled).toBe(false);
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(pendingRequests).toHaveLength(2);
    });
    expect(useHarnessStore.getState().sideChatLoading).toBe(true);
    expect(useHarnessStore.getState().sideChatMessages.map((m) => m.text)).toEqual([
      "Question from B",
      ""
    ]);

    // 4. 会话 A 的迟到响应返回，严禁污染会话 B 的消息或提前把 sideChatLoading 置为 false
    await act(async () => {
      pendingRequests[0]!.resolve({ sideChatId: "ignored-a", answer: "Stale answer from A" });
      await Promise.resolve();
    });

    expect(useHarnessStore.getState().sideChatLoading).toBe(true);
    expect(useHarnessStore.getState().sideChatMessages.map((m) => m.text)).toEqual([
      "Question from B",
      ""
    ]);
    expect(screen.queryByText("Stale answer from A")).toBeNull();

    // 5. 会话 B 自己完成响应后正常收口
    await act(async () => {
      pendingRequests[1]!.resolve({ sideChatId: "ok-b", answer: "Fresh answer for B" });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(useHarnessStore.getState().sideChatLoading).toBe(false);
    });
    expect(screen.getByText("Fresh answer for B")).toBeTruthy();

    // 6. 再次测试在途请求异常报错并在切走后 reject 的场景，同样不得污染目标会话
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessA.id, true);
    });
    fireEvent.change(sideInput, { target: { value: "Failing A" } });
    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(pendingRequests).toHaveLength(3);
    });

    await act(async () => {
      await useHarnessStore.getState().selectSession(sessB.id, true);
    });
    expect(useHarnessStore.getState().sideChatLoading).toBe(false);

    await act(async () => {
      pendingRequests[2]!.reject(new Error("Network dropped on A"));
      await Promise.resolve();
    });
    expect(useHarnessStore.getState().sideChatMessages).toEqual([]);
    expect(useHarnessStore.getState().sideChatLoading).toBe(false);
    expect(screen.queryByText(/Network dropped on A/)).toBeNull();
  });

  it("未配置可用模型时阻止盲目调用 session.sideChat 并展示温和 Settings 引导", async () => {
    const sess = makeSessionSummary("sess-sc-nomodel", "No Model");
    const callMock = vi.fn(async () => ({ answer: "should not be called" }));

    useHarnessStore.setState({
      client: {
        call: callMock,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        setBaseUrl: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      authStatus: "authenticated",
      executionMode: "local-daemon",
      settings: makeSideChatSettings(false),
      sideChatOpen: true,
      sideChatMessages: [],
      sideChatLoading: false
    });

    render(
      <ContextMenuProvider>
        <SideChatDrawer />
      </ContextMenuProvider>
    );

    const sideDrawer = screen.getByLabelText("侧边对话抽屉");
    expect(within(sideDrawer).getByText("暂未配置可用模型")).toBeTruthy();
    expect(within(sideDrawer).queryByText(/请先在设置中添加供应商并启用模型/)).toBeNull();

    const sideInput = within(sideDrawer).getByRole("textbox", {
      name: "输入侧边追问"
    }) as HTMLTextAreaElement;
    const sendBtn = within(sideDrawer).getByRole("button", {
      name: "发送侧边追问"
    }) as HTMLButtonElement;
    expect(sideInput.disabled).toBe(true);
    expect(sendBtn.disabled).toBe(true);

    await act(async () => {
      await useHarnessStore.getState().sendSideChat("Direct store call without model");
    });

    // 严禁盲目发起 RPC，也不应将报错堆进气泡
    expect(callMock).not.toHaveBeenCalledWith("session.sideChat", expect.anything());
    expect(useHarnessStore.getState().sideChatMessages).toEqual([]);

    // 云端模式下同样保持简短状态，不出现联系管理员或设置教程文案 (#494)
    act(() => {
      useHarnessStore.setState({ executionMode: "cloud" });
    });
    expect(within(sideDrawer).getByText("暂未配置可用模型")).toBeTruthy();
    expect(within(sideDrawer).queryByText(/请联系管理员发布模型/)).toBeNull();

    // 点击配置模型直达设置弹窗并聚焦到供应商分区 (#698)
    fireEvent.click(within(sideDrawer).getByTestId("side-chat-configure-model-btn"));
    expect(useHarnessStore.getState().settingsModalOpen).toBe(true);
    expect(useHarnessStore.getState().settingsFocusSection).toBe("providers");
  });

  it("支持输入框语义标签、IME isComposing 防误提交、顶栏清空重置与不打断回看的自动滚动", async () => {
    const sess = makeSessionSummary("sess-sc-ux", "Side Chat UX");
    let resolveInFlight: ((v: { sideChatId: string; answer: string }) => void) | null = null;
    const sentPrompts: string[] = [];

    const fakeClient = {
      call: vi.fn((method: string, params?: unknown) => {
        if (method === "session.sideChat") {
          const p = params as { sideChatId: string; prompt: string };
          sentPrompts.push(p.prompt);
          if (p.prompt === "In-flight question") {
            return new Promise<{ sideChatId: string; answer: string }>((resolve) => {
              resolveInFlight = resolve;
            });
          }
          return Promise.resolve({ sideChatId: p.sideChatId, answer: `Echo: ${p.prompt}` });
        }
        return Promise.resolve({});
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310"
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      settings: makeSideChatSettings(true),
      sideChatOpen: true,
      sideChatMessages: [],
      sideChatLoading: false
    });

    render(
      <ContextMenuProvider>
        <SideChatDrawer />
      </ContextMenuProvider>
    );

    // 初始空态时不显示清空按钮
    expect(screen.queryByRole("button", { name: "清空侧边对话" })).toBeNull();

    const listEl = screen.getByTestId("side-chat-messages");
    let mockScrollHeight = 600;
    let mockScrollTop = 0;
    Object.defineProperty(listEl, "scrollHeight", {
      configurable: true,
      get: () => mockScrollHeight
    });
    Object.defineProperty(listEl, "clientHeight", {
      configurable: true,
      get: () => 200
    });
    Object.defineProperty(listEl, "scrollTop", {
      configurable: true,
      get: () => mockScrollTop,
      set: (v: number) => {
        mockScrollTop = v;
      }
    });
    const scrollToSpy = vi.fn((opts?: ScrollToOptions) => {
      if (typeof opts?.top === "number") {
        mockScrollTop = opts.top;
      }
    });
    Object.defineProperty(listEl, "scrollTo", {
      configurable: true,
      value: scrollToSpy
    });

    const sideInput = screen.getByRole("textbox", { name: "输入侧边追问" }) as HTMLInputElement;

    // 1. IME isComposing 期间按 Enter 不触发提交
    fireEvent.change(sideInput, { target: { value: "ceshi" } });
    fireEvent.keyDown(sideInput, { key: "Enter", isComposing: true });
    fireEvent.compositionStart(sideInput);
    fireEvent.keyDown(sideInput, { key: "Enter" });
    expect(sentPrompts).toEqual([]);
    expect(sideInput.value).toBe("ceshi");

    // 2. 结束组合后按 Enter 正常提交，并自动平滑滚动到底部
    fireEvent.compositionEnd(sideInput);
    fireEvent.keyDown(sideInput, { key: "Enter" });

    await waitFor(() => {
      expect(sentPrompts).toEqual(["ceshi"]);
    });
    expect(sideInput.value).toBe("");
    await waitFor(() => {
      expect(screen.getByText("Echo: ceshi")).toBeTruthy();
    });
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 600, behavior: "smooth" });

    // 3. 用户手动向上滚动回看（距底部 > 32px）时，流式更新不得强行拉回底部
    scrollToSpy.mockClear();
    mockScrollHeight = 720;
    mockScrollTop = 40;
    fireEvent.scroll(listEl);

    act(() => {
      useHarnessStore.setState((s) => ({
        sideChatMessages: [
          ...s.sideChatMessages,
          { id: "side-stream-1", role: "assistant", text: "Streaming token" }
        ]
      }));
    });
    expect(scrollToSpy).not.toHaveBeenCalled();

    // 用户滚回底部（距底部 <= 32px）后，后续增量恢复自动滚动
    mockScrollTop = 510;
    fireEvent.scroll(listEl);
    mockScrollHeight = 760;
    act(() => {
      useHarnessStore.setState((s) => ({
        sideChatMessages: s.sideChatMessages.map((m) =>
          m.id === "side-stream-1" ? { ...m, text: "Streaming token continued" } : m
        )
      }));
    });
    await waitFor(() => {
      expect(scrollToSpy).toHaveBeenCalledWith({ top: 760, behavior: "auto" });
    });

    // 4. 在途请求期间经两步内联确认清空并重置 loading，迟到旧响应不得回写 (#698)
    fireEvent.change(sideInput, { target: { value: "In-flight question" } });
    fireEvent.keyDown(sideInput, { key: "Enter" });
    await waitFor(() => {
      expect(useHarnessStore.getState().sideChatLoading).toBe(true);
    });

    const clearBtn = screen.getByRole("button", { name: "清空侧边对话" });
    fireEvent.click(clearBtn);
    expect(useHarnessStore.getState().sideChatMessages.length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("side-chat-confirm-clear-btn"));

    expect(useHarnessStore.getState().sideChatMessages).toEqual([]);
    expect(useHarnessStore.getState().sideChatLoading).toBe(false);
    expect(screen.queryByRole("button", { name: "清空侧边对话" })).toBeNull();

    await act(async () => {
      resolveInFlight?.({ sideChatId: "stale-cleared", answer: "Should be discarded" });
      await Promise.resolve();
    });
    expect(useHarnessStore.getState().sideChatMessages).toEqual([]);
    expect(screen.queryByText("Should be discarded")).toBeNull();
  });
});

describe("packages/ui Side Chat 与右侧检查器互斥同步及 1024px 紧凑抽屉 (#69)", () => {
  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      sideChatOpen: false,
      artifacts: [],
      activeArtifactId: null,
      contextSnapshot: null
    });
  });

  it("Side Chat 打开时单击右侧检查器三处入口均立即切换显示检查器，且 ContextRingGauge 文案与实际可见态一致 (#69)", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: false,
      sideChatOpen: true,
      sessions: [],
      settings: null,
      contextSnapshot: {
        usedTokens: 405,
        totalTokens: 1_000_000,
        usedPercent: 0.04,
        reservedTokens: 150_000,
        reservedPercent: 15,
        allocatedTokens: 150_405,
        allocatedPercent: 15,
        freeTokens: 849_595,
        freePercent: 85,
        categories: [
          { key: "messages", label: "Messages", tokens: 405, percent: 0.04, color: "#C96442" },
          { key: "autocompact_buffer", label: "自动压缩预留", tokens: 150_000, percent: 15, color: "#A89F91" },
          { key: "free_space", label: "Free space", tokens: 849_595, percent: 85, color: "#E4E1D8" }
        ],
        mcpToolsList: [],
        memoryFilesList: [],
        skillsList: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 情形 A：sideChatOpen=true 且 rightInspectorOpen=false
    expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
    expect(screen.queryByLabelText("右侧检查器")).toBeNull();
    const ring = screen.getByTestId("context-ring-gauge");
    expect(ring.getAttribute("aria-label")).toContain("点击展开上下文检视");
    expect(ring.textContent).toContain("点击展开上下文检视");

    // 1. #686: Side Chat 展开时主顶栏收敛重复的「展开右侧检查器」，点击底部 ContextRingGauge 单次切回 RightInspector
    expect(screen.queryByRole("button", { name: "展开右侧检查器" })).toBeNull();
    fireEvent.click(ring);
    expect(screen.queryByLabelText("侧边对话抽屉")).toBeNull();
    expect(screen.getByLabelText("右侧检查器")).toBeTruthy();
    expect(useHarnessStore.getState().sideChatOpen).toBe(false);
    expect(useHarnessStore.getState().rightInspectorOpen).toBe(true);
    expect(ring.getAttribute("aria-label")).toContain("点击收起上下文检视");
    expect(ring.textContent).toContain("点击收起上下文检视");

    // 情形 B：从检查器展开态打开 Side Chat（sideChatOpen=true 且 rightInspectorOpen=true）
    fireEvent.click(screen.getByTitle("侧边对话"));
    expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
    expect(screen.queryByLabelText("右侧检查器")).toBeNull();
    expect(ring.getAttribute("aria-label")).toContain("点击展开上下文检视");
    expect(ring.textContent).toContain("点击展开上下文检视");
    expect(screen.queryByRole("button", { name: "展开右侧检查器" })).toBeNull();

    // 2. 点击底部 ContextRingGauge 应单次点击关闭 Side Chat 并立即展示 RightInspector
    fireEvent.click(ring);
    expect(screen.queryByLabelText("侧边对话抽屉")).toBeNull();
    expect(screen.getByLabelText("右侧检查器")).toBeTruthy();
    expect(ring.getAttribute("aria-label")).toContain("点击收起上下文检视");

    // 3. 再次打开 Side Chat 后点击左侧栏 Toggle inspector panel，同样一次生效
    fireEvent.click(screen.getByTitle("侧边对话"));
    expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
    fireEvent.click(screen.getByTitle("打开/关闭右侧检查器"));
    expect(screen.queryByLabelText("侧边对话抽屉")).toBeNull();
    expect(screen.getByLabelText("右侧检查器")).toBeTruthy();
  });

  it("1024px 紧凑屏展开 RightInspector 使用固定覆盖抽屉并支持遮罩与 Esc 关闭且保留分屏与窗口控件 (#69)", async () => {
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
        sessions: [],
        settings: null,
        artifacts: [
          {
            artifactId: "art-69",
            title: "Compact Drawer Check",
            kind: "markdown",
            version: 1,
            content: "# Ready",
            createdAt: new Date().toISOString()
          }
        ],
        activeArtifactId: "art-69"
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      // 切换到 1024px 紧凑屏，默认自动折叠两侧边栏
      act(() => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
        resizeLayout?.();
      });
      await waitFor(() => {
        expect(screen.queryByLabelText("左侧导航栏")).toBeNull();
        expect(screen.queryByLabelText("右侧检查器")).toBeNull();
      });

      // 打开 Side Chat 时收敛主顶栏重复检查器按钮，经 ContextRingGauge 立即切换为 RightInspector 固定覆盖抽屉
      fireEvent.click(screen.getByTitle("侧边对话"));
      expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "展开右侧检查器" })).toBeNull();
      fireEvent.click(screen.getByTestId("context-ring-gauge"));
      expect(screen.queryByLabelText("侧边对话抽屉")).toBeNull();

      const inspector = screen.getByLabelText("右侧检查器");
      const drawerWrapper = inspector.parentElement as HTMLElement;
      expect(drawerWrapper.className).toContain("fixed");
      expect(drawerWrapper.className).toContain("inset-y-0");
      expect(drawerWrapper.className).toContain("right-0");
      expect(drawerWrapper.className).toContain("z-50");

      const backdrop = screen.getByRole("button", { name: "关闭紧凑检查器" });
      expect(backdrop.className).toContain("fixed");
      expect(backdrop.className).toContain("inset-0");
      expect(backdrop.className).toContain("z-40");

      // 主对话列保障 >= 520px 且与 Artifacts 分屏保留，桌面窗口控件唯一留在 RightInspector 顶栏 (#688)
      expect(screen.getByLabelText("产物预览")).toBeTruthy();
      expect(screen.getByTestId("main-conversation-column").className).toContain("min-w-[min(520px,100%)]");
      const controlsInInspector = screen.getAllByTestId("desktop-window-controls");
      expect(controlsInInspector).toHaveLength(1);
      expect(inspector.contains(controlsInInspector[0]!)).toBe(true);

      // 若模态弹窗打开时按 Esc 优先关闭弹窗而非收起检查器
      act(() => useHarnessStore.getState().setModalOpen("settings", true));
      expect(screen.getByRole("dialog", { name: "设置" })).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();
      expect(screen.getByLabelText("右侧检查器")).toBeTruthy();

      // 无弹窗时按 Esc 应关闭紧凑检查器抽屉并把窗口控件归还主顶栏
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByLabelText("右侧检查器")).toBeNull();
      const mainHeader = document.querySelector("main > header") as HTMLElement;
      const controlsInHeader = screen.getAllByTestId("desktop-window-controls");
      expect(controlsInHeader).toHaveLength(1);
      expect(mainHeader.contains(controlsInHeader[0]!)).toBe(true);

      // 再次展开并通过点击遮罩关闭
      fireEvent.click(screen.getByRole("button", { name: "展开右侧检查器" }));
      expect(screen.getByLabelText("右侧检查器")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "关闭紧凑检查器" }));
      expect(screen.queryByLabelText("右侧检查器")).toBeNull();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });
});

describe("上下文自动与手动压缩闭环（RightInspector 立即压缩、/compact、Settings 阈值）(#95)", () => {
  const realClient = useHarnessStore.getState().client;
  const realUpdateSettings = useHarnessStore.getState().updateSettings;
  const realCompactSession = useHarnessStore.getState().compactSession;
  const realSendMessage = useHarnessStore.getState().sendMessage;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      updateSettings: realUpdateSettings,
      compactSession: realCompactSession,
      sendMessage: realSendMessage,
      setActiveModel: REAL_SET_ACTIVE_MODEL,
      connected: false,
      authStatus: "unauthenticated",
      sessions: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      messages: [],
      compactions: [],
      compactingSessionId: null,
      contextSnapshot: null,
      settings: null,
      settingsModalOpen: false,
      settingsFocusSection: null
    });
  });

  it("支持 RightInspector 立即压缩、Composer /compact 聚焦压缩及 Settings 阈值与缓冲区配置实时联动", async () => {
    const sess: SessionSummary = {
      id: "sess-ui-compact",
      title: "UI Compaction Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      modelId: "prov-mock::mock-echo-agent",
      lastSeq: 2,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    let currentSettings: HarnessSettings = {
      activeModelId: "prov-mock::mock-echo-agent",
      providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::mock-echo-agent",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Agent",
          enabled: true,
          supportsVision: true,
          supportsReasoning: false,
          reasoningEffort: "low",
          contextWindowTokens: 100_000,
          maxOutputTokens: 8_192,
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

    const initialSnapshot = {
      usedTokens: 64_000,
      totalTokens: 100_000,
      usedPercent: 64,
      autocompactThresholdRatio: 0.82,
      thresholdTokens: 82_000,
      categories: [
        { key: "messages" as const, label: "Messages", tokens: 60_000, percent: 60, color: "#C96442" },
        { key: "system_prompt" as const, label: "System prompt", tokens: 4_000, percent: 4, color: "#7B6AA8" },
        { key: "autocompact_buffer" as const, label: "自动压缩预留", tokens: 15_000, percent: 15, color: "#A8A49B" },
        { key: "free_space" as const, label: "Free space", tokens: 21_000, percent: 21, color: "#E6E4DD" }
      ],
      mcpToolsList: [],
      memoryFilesList: [],
      skillsList: []
    };

    const subscribers = new Set<(env: HarnessEventEnvelope) => void>();
    const compactMock = vi.fn(async (params: { sessionId: string; focus?: string }) => {
      const nextRatio = currentSettings.autocompactThresholdRatio;
      const nextBufRatio = currentSettings.autocompactBufferRatio;
      const nextAfterTokens = params.focus ? 14_000 : 18_000;
      const nextSnapshot = {
        usedTokens: nextAfterTokens,
        totalTokens: 100_000,
        usedPercent: Math.round((nextAfterTokens / 100_000) * 100),
        autocompactThresholdRatio: nextRatio,
        thresholdTokens: Math.round(100_000 * nextRatio),
        categories: [
          {
            key: "messages",
            label: "Messages",
            tokens: nextAfterTokens - 4_000,
            percent: (nextAfterTokens - 4_000) / 1000,
            color: "#C96442"
          },
          { key: "system_prompt", label: "System prompt", tokens: 4_000, percent: 4, color: "#7B6AA8" },
          {
            key: "autocompact_buffer",
            label: "自动压缩预留",
            tokens: Math.round(100_000 * nextBufRatio),
            percent: Math.round(nextBufRatio * 100),
            color: "#A8A49B"
          },
          {
            key: "free_space",
            label: "Free space",
            tokens: 100_000 - nextAfterTokens - Math.round(100_000 * nextBufRatio),
            percent: 100 - Math.round((nextAfterTokens / 100_000) * 100) - Math.round(nextBufRatio * 100),
            color: "#E6E4DD"
          }
        ],
        mcpToolsList: [],
        memoryFilesList: [],
        skillsList: []
      };
      const evt: HarnessEventEnvelope = {
        seq: 10 + compactMock.mock.calls.length,
        sessionId: params.sessionId,
        runId: "compact-ui-1",
        timestamp: new Date().toISOString(),
        event: {
          type: "context.compacted",
          trigger: "manual",
          ...(params.focus ? { focus: params.focus } : {}),
          beforeTokens: 64_000,
          afterTokens: nextAfterTokens,
          summarizedCount: 6,
          preservedCount: 0,
          summaryPreview: "Compacted conversation brief"
        }
      };
      subscribers.forEach((cb) => cb(evt));
      return {
        compacted: true,
        beforeTokens: 64_000,
        afterTokens: nextAfterTokens,
        summarizedMessages: 6,
        preservedMessages: 0,
        snapshot: nextSnapshot
      };
    });

    const callMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.compact") {
        return compactMock(params as { sessionId: string; focus?: string });
      }
      if (method === "settings.update") {
        currentSettings = {
          ...currentSettings,
          ...(params as Partial<HarnessSettings>)
        };
        return currentSettings;
      }
      if (method === "session.get") {
        const bufTokens = Math.round(100_000 * currentSettings.autocompactBufferRatio);
        return {
          session: sess,
          events: [],
          context: {
            ...initialSnapshot,
            autocompactThresholdRatio: currentSettings.autocompactThresholdRatio,
            thresholdTokens: Math.round(100_000 * currentSettings.autocompactThresholdRatio),
            categories: [
              { key: "messages", label: "Messages", tokens: 60_000, percent: 60, color: "#C96442" },
              { key: "system_prompt", label: "System prompt", tokens: 4_000, percent: 4, color: "#7B6AA8" },
              {
                key: "autocompact_buffer",
                label: "自动压缩预留",
                tokens: bufTokens,
                percent: Math.round(currentSettings.autocompactBufferRatio * 100),
                color: "#A8A49B"
              },
              {
                key: "free_space",
                label: "Free space",
                tokens: 100_000 - 64_000 - bufTokens,
                percent: 36 - Math.round(currentSettings.autocompactBufferRatio * 100),
                color: "#E6E4DD"
              }
            ]
          },
          pendingInterrupt: null
        };
      }
      return {};
    });

    const sendSpy = vi.fn(async () => true);
    useHarnessStore.setState({
      client: {
        call: callMock,
        subscribe: vi.fn((_sid: string, cb: (env: HarnessEventEnvelope) => void) => {
          subscribers.add(cb);
          return () => subscribers.delete(cb);
        }),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      compactSession: realCompactSession,
      updateSettings: realUpdateSettings,
      sendMessage: sendSpy,
      connected: true,
      authStatus: "unauthenticated",
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      messages: [
        {
          id: "u1",
          role: "user",
          text: "Long conversation round 1",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: new Date().toISOString()
        },
        {
          id: "a1",
          role: "assistant",
          text: "Detailed architecture analysis",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: new Date().toISOString()
        }
      ],
      compactions: [],
      contextSnapshot: initialSnapshot,
      settings: currentSettings,
      modelCatalog: [],
      settingsModalOpen: false,
      rightInspectorOpen: true
    });

    // 手动接入事件处理器以模拟 WS context.compacted 推送
    subscribers.add((env) => {
      const ev = env.event;
      if (ev.type === "context.compacted") {
        useHarnessStore.setState((s) => ({
          compactions: [
            ...s.compactions,
            {
              id: `${env.runId}-${env.seq}`,
              trigger: ev.trigger,
              focus: ev.focus,
              beforeTokens: ev.beforeTokens,
              afterTokens: ev.afterTokens,
              summarizedCount: ev.summarizedCount,
              timestamp: env.timestamp
            }
          ]
        }));
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 展开上下文板块后，RightInspector 显示 Auto-compact @ 82% 与 立即压缩按钮
    fireEvent.click(screen.getByTestId("inspector-context-toggle"));
    expect(screen.getByTestId("context-threshold-link").textContent).toContain("自动压缩阈值 82%");
    const compactBtn = screen.getByTestId("compact-context-btn") as HTMLButtonElement;
    expect(compactBtn.disabled).toBe(false);

    // 2. 点击「立即压缩」，上下文占用率明显下降并展示压缩回执与聊天横幅
    fireEvent.click(compactBtn);
    await waitFor(() => {
      expect(compactMock).toHaveBeenCalledWith({ sessionId: sess.id });
      expect(screen.getByTestId("right-inspector-compaction-receipt").textContent).toContain("64k → 18k");
    });
    expect(screen.getByTestId("chat-compaction-banner").textContent).toContain("上下文已手动压缩");

    // 3. 在 Composer 输入 /compact <focus> 应执行 session.compact 而非发送普通消息
    const composerInput = screen.getByTestId("composer-input");
    setComposerInputValue(composerInput, "/");
    const slashPalette = screen.getByTestId("composer-slash-palette");
    expect(within(slashPalette).getByRole("button", { name: /^\/compact 压缩历史对话为摘要$/ })).toBeTruthy();
    expect(within(slashPalette).getByRole("button", { name: /^\/side 打开侧边对话$/ })).toBeTruthy();
    // 权限指令使用精简英文直连命令（/auto、/manual、/accept_edits、/plan、/bypass_permissions），且输入英文/中文关键词均可筛选
    expect(within(slashPalette).getByTestId("slash-mode-item-auto").textContent).toContain("/auto");
    expect(within(slashPalette).getByTestId("slash-mode-item-manual").textContent).toContain("/manual");
    expect(within(slashPalette).getByTestId("slash-mode-item-accept_edits").textContent).toContain("/accept_edits");
    expect(within(slashPalette).getByTestId("slash-mode-item-plan").textContent).toContain("/plan");
    expect(within(slashPalette).getByTestId("slash-mode-item-bypass_permissions").textContent).toContain("/bypass_permissions");
    expect(slashPalette.textContent).not.toContain("/mode ");

    // 按英文与中文关键词均可筛选 /plan 并点击执行
    setComposerInputValue(composerInput, "/plan");
    const enFilteredPalette = screen.getByTestId("composer-slash-palette");
    expect(within(enFilteredPalette).getByTestId("slash-mode-item-plan")).toBeTruthy();
    expect(within(enFilteredPalette).queryByTestId("slash-mode-item-auto")).toBeNull();

    setComposerInputValue(composerInput, "/规划");
    const filteredPalette = screen.getByTestId("composer-slash-palette");
    expect(within(filteredPalette).getByTestId("slash-mode-item-plan")).toBeTruthy();
    expect(within(filteredPalette).queryByTestId("slash-mode-item-auto")).toBeNull();
    fireEvent.click(within(filteredPalette).getByTestId("slash-mode-item-plan"));
    expect(getComposerInputValue(composerInput)).toBe("");

    setComposerInputValue(composerInput, "/compact Keep TS contracts");
    fireEvent.keyDown(composerInput, { key: "Enter", code: "Enter" });
    await waitFor(() => {
      expect(compactMock).toHaveBeenCalledWith({
        sessionId: sess.id,
        focus: "Keep TS contracts"
      });
    });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(getComposerInputValue(composerInput)).toBe("");
    expect(screen.getByTestId("chat-compaction-banner").textContent).toContain("保留焦点：Keep TS contracts");

    // 4. 点击 Auto-compact @ 82% 快捷入口打开 Settings 并聚焦 Context Compaction 区域
    fireEvent.click(screen.getByTestId("context-threshold-link"));
    const compactionSection = await screen.findByTestId("settings-compaction-section");
    expect(compactionSection).toBeTruthy();

    // 5. 验证输入框越界自动钳位（threshold < 40 -> 40, buffer > 30 -> 30），随后保存合理值并实时回传 RightInspector
    const thresholdNumberInput = screen.getByLabelText(
      "自动压缩阈值数值（%）"
    ) as HTMLInputElement;
    const bufferNumberInput = screen.getByLabelText(
      "自动压缩预留缓冲数值（%）"
    ) as HTMLInputElement;

    fireEvent.change(thresholdNumberInput, { target: { value: "20" } });
    fireEvent.blur(thresholdNumberInput);
    expect(thresholdNumberInput.value).toBe("40");

    fireEvent.change(bufferNumberInput, { target: { value: "45" } });
    fireEvent.blur(bufferNumberInput);
    expect(bufferNumberInput.value).toBe("30");

    fireEvent.change(thresholdNumberInput, { target: { value: "65" } });
    fireEvent.change(bufferNumberInput, { target: { value: "22" } });
    fireEvent.click(screen.getByTestId("save-compaction-settings-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("compaction-settings-feedback").textContent).toContain(
        "达到 65% 时自动压缩，预留缓冲 22%"
      );
    });
    expect(screen.getByTestId("context-threshold-link").textContent).toContain("自动压缩阈值 65%");
    expect(screen.getByTestId("context-sub-summary").textContent).toContain("预留 22k (22%)");

    // 6. 点击 Reset Defaults 恢复 82% / 15%
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    await waitFor(() => {
      expect(screen.getByTestId("context-threshold-link").textContent).toContain("自动压缩阈值 82%");
      expect(screen.getByTestId("context-sub-summary").textContent).toContain("预留 15k (15%)");
    });
  });

  it("keeps SideChatDrawer header and empty message list quiet without redundant copy (#509)", () => {
    useHarnessStore.setState({
      sideChatOpen: true,
      sideChatMessages: [],
      sideChatLoading: false,
      sideChatModelWarning: false,
      activeSessionId: "sess-quiet-509",
      settings: {
        activeModelId: "p-sc::mock-echo",
        providers: [{ id: "p-sc", name: "Mock Provider", type: "mock", enabled: true, baseUrl: "" }],
        models: [
          {
            id: "p-sc::mock-echo",
            providerId: "p-sc",
            provider: "mock",
            model: "mock-echo",
            label: "Mock Echo",
            enabled: true,
            reasoningEffort: "high",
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
      }
    });

    render(<SideChatDrawer />);

    expect(screen.getByTestId("side-chat-title").textContent).toBe("侧边对话");
    expect(screen.queryByText(/只读继承主线程上下文/)).toBeNull();
    expect(screen.queryByText(/随时发起临时查证或追问/)).toBeNull();
    expect(screen.getByTestId("side-chat-empty-state")).toBeTruthy();
  });
});
