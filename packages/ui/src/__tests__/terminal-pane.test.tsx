// @vitest-environment happy-dom
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor
} from "@testing-library/react";
import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import { TerminalPane } from "../components/TerminalPane.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

const terminalMocks = vi.hoisted(() => ({
  terminals: [] as Array<{
    options: { theme?: { background?: string; foreground?: string }; screenReaderMode?: boolean };
    cols: number;
    rows: number;
    clear: ReturnType<typeof vi.fn>;
    scrollToBottom: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    buffer?: unknown;
    resize: (cols: number, rows: number) => void;
    onResizeCallback?: (size: { cols: number; rows: number }) => void;
  }>,
  nextSize: { cols: 80, rows: 24 }
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: { theme?: { background?: string; foreground?: string }; screenReaderMode?: boolean };
    cols = 80;
    rows = 24;
    clear = vi.fn();
    scrollToBottom = vi.fn();
    hasSelection = vi.fn(() => false);
    getSelection = vi.fn(() => "");
    buffer?: unknown;
    open = vi.fn();
    loadAddon = vi.fn((addon: { activate: (terminal: unknown) => void }) => addon.activate(this));
    dispose = vi.fn();
    focus = vi.fn();
    write = vi.fn();
    writeln = vi.fn();
    onResizeCallback?: (size: { cols: number; rows: number }) => void;

    constructor(options: { theme?: { background?: string; foreground?: string }; screenReaderMode?: boolean }) {
      this.options = options;
      terminalMocks.terminals.push(this);
    }

    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      this.onResizeCallback?.({ cols, rows });
    }

    onData() {
      return { dispose: vi.fn() };
    }

    onResize(callback: (size: { cols: number; rows: number }) => void) {
      this.onResizeCallback = callback;
      return { dispose: vi.fn() };
    }
  }
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    terminal?: { resize: (cols: number, rows: number) => void };

    activate(terminal: { resize: (cols: number, rows: number) => void }) {
      this.terminal = terminal;
    }

    fit = vi.fn(() => {
      this.terminal?.resize(terminalMocks.nextSize.cols, terminalMocks.nextSize.rows);
    });

    proposeDimensions() {
      return terminalMocks.nextSize;
    }
  }
}));

registerUiWorkbenchHooks();

describe("packages/ui TerminalPane 尺寸同步、主题与工具栏", () => {
  const realClient = useHarnessStore.getState().client;
  const realTogglePanel = useHarnessStore.getState().togglePanel;
  const realWebSocket = globalThis.WebSocket;
  const realResizeObserver = globalThis.ResizeObserver;
  const realRequestAnimationFrame = globalThis.requestAnimationFrame;
  const realCancelAnimationFrame = globalThis.cancelAnimationFrame;
  let sockets: Array<{
    url: string;
    readyState: number;
    send: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    onopen: (() => void) | null;
    onclose: (() => void) | null;
    onerror: (() => void) | null;
    onmessage: ((event: { data: string }) => void) | null;
  }> = [];
  let resizeCallback: (() => void) | null = null;

  afterEach(() => {
    globalThis.WebSocket = realWebSocket;
    globalThis.ResizeObserver = realResizeObserver;
    globalThis.requestAnimationFrame = realRequestAnimationFrame;
    globalThis.cancelAnimationFrame = realCancelAnimationFrame;
    terminalMocks.terminals.length = 0;
    terminalMocks.nextSize = { cols: 80, rows: 24 };
    useHarnessStore.setState({
      activeSessionId: null,
      client: realClient,
      theme: "light",
      togglePanel: realTogglePanel,
      terminalTabsBySession: {},
      activeTerminalIdBySession: {},
      openPanels: []
    });
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    vi.restoreAllMocks();
  });

  it("在连接及容器尺寸变化时同步 PTY，切换主题且支持清屏与拖拽", async () => {
    sockets = [];
    resizeCallback = null;
    class MockWebSocket {
      static OPEN = 1;
      url: string;
      readyState = 0;
      send = vi.fn();
      close = vi.fn();
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
    }
    class MockResizeObserver {
      constructor(callback: () => void) {
        resizeCallback = callback;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    }
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    };
    globalThis.cancelAnimationFrame = vi.fn();
    useHarnessStore.setState({
      activeSessionId: "sess-terminal",
      client: { getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/sess-terminal" } as never,
      theme: "light"
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);

    render(<TerminalPane />);
    await waitFor(() => expect(sockets).toHaveLength(1));
    expect(screen.getByRole("status", { name: "终端连接：连接中" })).toBeTruthy();
    expect(terminalMocks.terminals[0]!.options.theme).toMatchObject({
      background: "#f3f1ea",
      foreground: "#1f1e1d"
    });
    expect(sockets[0]!.send).not.toHaveBeenCalled();

    act(() => {
      sockets[0]!.readyState = MockWebSocket.OPEN;
      sockets[0]!.onopen?.();
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByLabelText("终端 1: 已连接")).toBeTruthy();
    expect(sockets[0]!.send).toHaveBeenCalledWith(JSON.stringify({ type: "resize", cols: 80, rows: 24 }));

    act(() => {
      terminalMocks.nextSize = { cols: 132, rows: 38 };
      resizeCallback?.();
    });
    expect(terminalMocks.terminals[0]!.cols).toBe(132);
    expect(sockets[0]!.send).toHaveBeenCalledTimes(2);
    expect(sockets[0]!.send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: "resize", cols: 132, rows: 38 })
    );

    act(() => {
      useHarnessStore.setState({ theme: "dark" });
    });
    expect(terminalMocks.terminals[0]!.options.theme).toMatchObject({
      background: "#161513",
      foreground: "#eceae4"
    });
    fireEvent.click(screen.getByRole("button", { name: "清空终端" }));
    expect(terminalMocks.terminals[0]!.clear).toHaveBeenCalledOnce();

    const separator = screen.getByRole("separator", { name: "调整终端高度" });
    fireEvent.keyDown(separator, { key: "ArrowUp" });
    expect(screen.getByRole("region", { name: "终端" }).style.height).toBe("256px");
    fireEvent.pointerDown(separator, { button: 0, clientY: 300, pointerId: 1 });
    fireEvent.pointerMove(separator, { clientY: 260 });
    expect(screen.getByRole("region", { name: "终端" }).style.height).toBe("296px");
    fireEvent.pointerUp(separator, { pointerId: 1 });
    expect(document.body.style.cursor).toBe("");

    act(() => {
      sockets[0]!.readyState = 3;
      sockets[0]!.onclose?.();
    });
    expect(screen.getByRole("status", { name: "终端连接：已断开" })).toBeTruthy();
  });

  it("顶栏清屏按钮与右键清屏菜单均调用 clearTerminal 保留折行提示符前缀", async () => {
    sockets = [];
    class MockWebSocket {
      static OPEN = 1;
      url: string;
      readyState = 0;
      send = vi.fn();
      close = vi.fn();
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
    }
    class MockResizeObserver {
      observe = vi.fn();
      disconnect = vi.fn();
    }
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    };
    globalThis.cancelAnimationFrame = vi.fn();
    useHarnessStore.setState({
      activeSessionId: "sess-terminal-clear",
      client: { getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/sess-terminal-clear" } as never
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);

    render(
      <ContextMenuProvider>
        <TerminalPane />
      </ContextMenuProvider>
    );
    await waitFor(() => expect(terminalMocks.terminals).toHaveLength(1));

    const makeRow = (text: string, isWrapped: boolean) => ({
      isWrapped,
      length: text.length,
      getCell: (x: number) => {
        const ch = text[x] ?? "";
        return {
          getWidth: () => (ch ? 1 : 1),
          getChars: () => ch,
          getCode: () => (ch ? ch.charCodeAt(0) : 0),
          getFgColorMode: () => 0,
          getBgColorMode: () => 0,
          getFgColor: () => 0,
          getBgColor: () => 0,
          isBold: () => 0,
          isItalic: () => 0,
          isDim: () => 0,
          isUnderline: () => 0,
          isBlink: () => 0,
          isInverse: () => 0,
          isInvisible: () => 0,
          isStrikethrough: () => 0,
          isOverline: () => 0,
          isFgRGB: () => false,
          isBgRGB: () => false,
          isFgPalette: () => false,
          isBgPalette: () => false,
          isFgDefault: () => true,
          isBgDefault: () => true,
          isAttributeDefault: () => true
        };
      }
    });
    const rows = [
      makeRow("old history line", false),
      makeRow("PS C:\\Users\\forev\\AppData\\Local\\Temp\\th-autopilot-e2e-", false),
      makeRow("WCM02B\\workspace> ", true)
    ];
    const termMock = terminalMocks.terminals[0]!;
    termMock.cols = 54;
    termMock.buffer = {
      active: {
        type: "normal",
        baseY: 0,
        cursorY: 2,
        cursorX: 18,
        length: rows.length,
        getLine: (y: number) => rows[y],
        getNullCell: () => rows[0]!.getCell(999)
      }
    };
    termMock.write.mockImplementation((_data: string, cb?: () => void) => cb?.());

    fireEvent.click(screen.getByRole("button", { name: "清空终端" }));
    expect(termMock.clear).toHaveBeenCalledTimes(1);
    expect(termMock.write).toHaveBeenCalledTimes(1);
    expect(String(termMock.write.mock.calls[0]![0])).toContain(
      "PS C:\\Users\\forev\\AppData\\Local\\Temp\\th-autopilot-e2e-WCM02B\\workspace> "
    );

    fireEvent.contextMenu(screen.getByRole("region", { name: "终端" }));
    const clearMenuItem = await screen.findByRole("menuitem", { name: "清屏" });
    fireEvent.click(clearMenuItem);
    expect(termMock.clear).toHaveBeenCalledTimes(2);
    expect(termMock.write).toHaveBeenCalledTimes(2);
  });

  it("支持同一会话内多终端标签新建、切换保留输出缓冲、独立状态指示、重命名与关闭销毁 (#100)", async () => {
    sockets = [];
    class MockWebSocket {
      static OPEN = 1;
      url: string;
      readyState = 0;
      send = vi.fn();
      close = vi.fn();
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
    }
    class MockResizeObserver {
      observe = vi.fn();
      disconnect = vi.fn();
    }
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    };
    globalThis.cancelAnimationFrame = vi.fn();

    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    const clientMock = {
      getTerminalWsUrl: (sessionId: string, terminalId?: string) =>
        terminalId
          ? `ws://127.0.0.1:14310/ws/terminal/${sessionId}/${terminalId}`
          : `ws://127.0.0.1:14310/ws/terminal/${sessionId}`,
      call: vi.fn(async (method: string, params: unknown) => {
        rpcCalls.push({ method, params });
        if (method === "terminal.list") return [];
        if (method === "terminal.close") return { closed: true };
        return { ...(params as Record<string, unknown>), alive: true };
      })
    };

    useHarnessStore.setState({
      activeSessionId: "sess-multi-term",
      openPanels: ["terminal"],
      client: clientMock as never
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(220);

    render(
      <ContextMenuProvider>
        <TerminalPane />
      </ContextMenuProvider>
    );

    await waitFor(() => expect(sockets).toHaveLength(1));
    expect(sockets[0]!.url).toMatch(/\/ws\/terminal\/sess-multi-term\/term_/);
    act(() => {
      sockets[0]!.readyState = MockWebSocket.OPEN;
      sockets[0]!.onopen?.();
    });
    expect(screen.getByRole("tab", { name: /终端 1/ })).toBeTruthy();

    // 新建第二个终端标签
    fireEvent.click(screen.getByRole("button", { name: "新建终端" }));
    await waitFor(() => expect(sockets).toHaveLength(2));
    expect(sockets[1]!.url).not.toBe(sockets[0]!.url);
    expect(screen.getByRole("tab", { name: /终端 2/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("status", { name: "终端连接：连接中" })).toBeTruthy();

    act(() => {
      sockets[1]!.readyState = MockWebSocket.OPEN;
      sockets[1]!.onopen?.();
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByLabelText("终端 2: 已连接")).toBeTruthy();

    // 各标签独立写入输出且互不丢失，让 Terminal 1 断开后状态独立呈现
    act(() => {
      sockets[0]!.onmessage?.({ data: "alpha-buffer-line\r\n" });
      sockets[1]!.onmessage?.({ data: "beta-buffer-line\r\n" });
      sockets[0]!.readyState = 3;
      sockets[0]!.onclose?.();
    });
    expect(terminalMocks.terminals[0]!.write).toHaveBeenCalledWith("alpha-buffer-line\r\n");
    expect(terminalMocks.terminals[1]!.write).toHaveBeenCalledWith("beta-buffer-line\r\n");
    // 当前激活为 Terminal 2，正常已连接时顶栏不常驻「已连接」，各标签圆点仍独立区分状态
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByLabelText("终端 2: 已连接")).toBeTruthy();
    expect(screen.getByLabelText("终端 1: 已断开")).toBeTruthy();

    // 切换回 Terminal 1：不销毁 Terminal 2 的 WebSocket 与缓冲，且顶栏显示已断开与重连入口
    fireEvent.click(screen.getByRole("tab", { name: /终端 1/ }));
    expect(screen.getByRole("status", { name: "终端连接：已断开" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "重连终端" })).toBeTruthy();
    expect(sockets[1]!.close).not.toHaveBeenCalled();

    // 双击 Terminal 2 重命名（含 IME isComposing 保护）
    fireEvent.doubleClick(screen.getByRole("tab", { name: /终端 2/ }));
    const renameInput = screen.getByRole("textbox", { name: "重命名 终端 2" });
    fireEvent.change(renameInput, { target: { value: "Dev Server" } });
    fireEvent.keyDown(renameInput, { key: "Enter", keyCode: 229, isComposing: true });
    expect(screen.queryByRole("textbox", { name: "重命名 终端 2" })).toBeTruthy();
    fireEvent.keyDown(renameInput, { key: "Enter", isComposing: false });
    await waitFor(() => expect(screen.getByRole("tab", { name: /Dev Server/ })).toBeTruthy());
    expect(
      rpcCalls.some(
        (c) =>
          c.method === "terminal.rename" &&
          (c.params as { title?: string }).title === "Dev Server"
      )
    ).toBe(true);

    // 关闭重命名后的终端标签 -> 触发 terminal.close 销毁后端 PTY
    fireEvent.click(screen.getByRole("button", { name: "关闭 Dev Server" }));
    await waitFor(() =>
      expect(rpcCalls.some((c) => c.method === "terminal.close")).toBe(true)
    );
    expect(screen.queryByRole("tab", { name: /Dev Server/ })).toBeNull();
    expect(screen.getByRole("tab", { name: /终端 1/ })).toBeTruthy();
  });

  it("没有会话或尚无终端标签时，顶栏不显示「已断开」(#512)", () => {
    useHarnessStore.setState({
      activeSessionId: null,
      terminalTabsBySession: {},
      activeTerminalIdBySession: {}
    });

    const { rerender } = render(<TerminalPane />);
    expect(screen.getByText("请先选择或新建一个会话以打开终端。")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText("已断开")).toBeNull();
    expect(screen.queryByRole("button", { name: "重连终端" })).toBeNull();

    // 已有会话但终端标签尚未同步出来（空列表）
    useHarnessStore.setState({
      activeSessionId: "sess-empty-tabs",
      terminalTabsBySession: { "sess-empty-tabs": [] },
      activeTerminalIdBySession: {},
      syncSessionTerminals: vi.fn(async () => {}) as never
    });
    rerender(<TerminalPane />);
    expect(screen.getByText("暂无活跃终端标签页。")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "新建终端" }).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText("已断开")).toBeNull();
    expect(screen.queryByRole("button", { name: "重连终端" })).toBeNull();
  });
});
