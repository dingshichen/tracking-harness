// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { act, cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WORKTREE_BRANCH_PREFIX } from "@tracking-harness/protocol";
import type {
  ArtifactRecord,
  ContextSnapshot,
  EnvironmentInfo,
  EnvironmentPreset,
  FileDiffRecord,
  HarnessEventEnvelope,
  HarnessSettings,
  MemoryFileSummary,
  PermissionMode,
  RoutineDefinition,
  SessionGroup,
  SessionSearchParams,
  SessionSummary,
  SkillSummary,
  TurnCheckpoint
} from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import {
  computePlusMenuPosition,
  computePlusSubMenuPosition
} from "../components/ComposerDock.js";
import {
  resolveWorkspacePaneLayout,
  WorkbenchLayout
} from "../components/WorkbenchLayout.js";
import { PendingInterruptCard } from "../components/ChatThread.js";
import { CodeBlock, MarkdownContent } from "../components/MarkdownContent.js";
import { DiffReviewerPane } from "../components/DiffReviewerPane.js";
import { TerminalPane } from "../components/TerminalPane.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { FileTreePane } from "../components/FileTreePane.js";
import { FilePreviewModal } from "../components/FilePreviewModal.js";
import { ArtifactsPane } from "../components/ArtifactsPane.js";
import { BuiltInBrowserPane } from "../components/BuiltInBrowserPane.js";
import { VncTakeoverViewport } from "../components/VncTakeoverViewport.js";
import { AccountUsageSection } from "../components/AccountUsageSection.js";
import { AppearancePreferencesSection } from "../components/AppearancePreferencesSection.js";
import { ControlCenterProvidersSection } from "../components/ControlCenterSettingsSection.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { SidebarListRow, SidebarRowActionButton } from "../components/SidebarListRow.js";
import { RightInspector } from "../components/RightInspector.js";
import { SideChatDrawer } from "../components/SideChatDrawer.js";
import { LoginView } from "../components/LoginView.js";
import { CustomizeModal, RoutinesModal, SettingsModal } from "../components/Modals.js";
import { OrgShareModal, OrgSharePreviewModal } from "../components/OrgShareModals.js";
import { SettingsMcpSection } from "../components/SettingsMcpPluginsSections.js";
import { InstructionsAndMemoryPanel } from "../components/settings/SettingsPanels.js";
import {
  resolveSessionControlRole,
  useHarnessStore,
  type PendingInterruptState
} from "../store/useHarnessStore.js";
import { ControlCenterClient } from "../client/control-center-client.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import { SKELETON_SHOW_DELAY_MS } from "../primitives/index.js";
import { buildSplitRows, parseUnifiedDiff } from "../utils/unified-diff.js";
import {
  buildSessionRowTooltip,
  formatSessionSyncStatusLabel,
  resolveSessionSyncMeta
} from "../utils/cloud-session-sync.js";
import {
  buildArtifactExportFileName,
  resolveArtifactFileExtension,
  resolveArtifactWorkspacePath
} from "../utils/artifact-export.js";
import { arrayBufferToBase64 } from "../utils/file-encoding.js";
import {
  MAX_ATTACHMENT_UPLOAD_BYTES,
  extractFilesFromClipboardData,
  extractFilesFromDataTransfer,
  formatUploadFailureReason,
  hasDraggableFiles,
  prepareBrowserFileForUpload,
  resolveBrowserUploadFileName,
  shouldPreventPasteDefault
} from "../utils/attachment-upload.js";
import { formatSessionTitleForDisplay, getTakeoverNextStepHint } from "../utils/labels.js";
import { WorktreePreferencesSection } from "../components/WorktreePreferencesSection.js";
import { ProviderKeySourceField } from "../components/ProviderKeySourceField.js";
import { readScopedActiveSessionId } from "../utils/preferences.js";
import {
  clearAllSessionBuckets,
  clearCloudSessionBuckets,
  DEFAULT_SESSION_BUCKET_CACHE_TTL_MS,
  getValidSessionBucketCache,
  resolveSessionBucketKey,
  setSessionBucketCacheTtlMs,
  upsertSessionBucketActiveSession,
  upsertSessionBucketList
} from "../utils/session-memory-cache.js";
import {
  computeCodeChallengeS256,
  generateCodeVerifier,
  resolveControlCenterPortalUrl
} from "../utils/sso-pkce.js";

function getCustomSelectListbox(trigger: HTMLElement): HTMLElement {
  const listboxId = trigger.getAttribute("aria-controls");
  const listbox = listboxId ? document.getElementById(listboxId) : screen.getByRole("listbox");
  if (!listbox) {
    throw new Error(`未找到自定义下拉列表: ${trigger.getAttribute("aria-label") ?? ""}`);
  }
  return listbox;
}

function selectCustomSelectOption(trigger: HTMLElement, value: string): void {
  if (trigger.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(trigger);
  }
  const listbox = getCustomSelectListbox(trigger);
  const option = Array.from(listbox.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
    (el) => el.dataset.value === value
  );
  if (!option) {
    throw new Error(`未找到下拉选项 data-value="${value}"`);
  }
  fireEvent.click(option);
}

function readCustomSelectOptions(
  trigger: HTMLElement
): Array<{ value: string; text: string; disabled: boolean }> {
  const wasOpen = trigger.getAttribute("aria-expanded") === "true";
  if (!wasOpen) {
    fireEvent.click(trigger);
  }
  const listbox = getCustomSelectListbox(trigger);
  const items = Array.from(listbox.querySelectorAll<HTMLButtonElement>('[role="option"]')).map(
    (el) => ({
      value: el.dataset.value ?? "",
      text: el.textContent?.trim() ?? "",
      disabled: el.disabled
    })
  );
  if (!wasOpen) {
    fireEvent.click(trigger);
  }
  return items;
}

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

const REAL_INIT = useHarnessStore.getState().init;
const REAL_SHOW_TOAST = useHarnessStore.getState().showToast;
const REAL_SET_ACTIVE_MODEL = useHarnessStore.getState().setActiveModel;
const REAL_FETCH = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = vi.fn(async () => {
    throw new TypeError("Network requests are disabled in ui.test.tsx");
  }) as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = REAL_FETCH;
});

// 隔离本机可能正在运行的 14310 开发守护进程，避免单测误连真实本地服务并污染状态（免疫 vi.restoreAllMocks）
// @author ding.shichen
const ORIGINAL_FETCH = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost):14310(?:\/|$)/.test(url)) {
    return Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:14310"));
  }
  return ORIGINAL_FETCH.call(globalThis, input, init);
}) as typeof fetch;
if (typeof window !== "undefined" && window.fetch !== globalThis.fetch) {
  window.fetch = globalThis.fetch;
}

afterEach(() => {
  cleanup();
  useHarnessStore.setState({
    executionMode: "local-daemon",
    authStatus: "unauthenticated",
    currentUser: null,
    cloudLastActiveSessionId: null,
    activeWorkspaceId: null,
    platformBridge: null,
    searchModalOpen: false,
    customizeModalOpen: false,
    routinesModalOpen: false,
    settingsModalOpen: false,
    settingsFocusSection: null,
    shareModalOpen: false,
    shareTargetArtifactId: null,
    sharedPreviewOpen: false,
    sharedPreviewDetail: null,
    sharedPreviewError: null,
    orgShares: [],
    mcpOAuthConnections: [],
    sideChatOpen: false,
    sideChatMessages: [],
    sideChatLoading: false,
    sideChatModelWarning: false,
    openPanels: [],
    activeArtifactId: null,
    sessionsLoading: false,
    isShowingCachedBucket: false,
    backgroundRefreshError: null,
    loadingSessionId: null,
    sessionLoadError: null,
    modelCatalog: [],
    setActiveModel: REAL_SET_ACTIVE_MODEL
  });
  clearAllSessionBuckets();
  setSessionBucketCacheTtlMs(DEFAULT_SESSION_BUCKET_CACHE_TTL_MS);
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
});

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
    expect(screen.getByRole("status", { name: "终端连接：已连接" })).toBeTruthy();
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
    expect(screen.getByRole("status", { name: "终端连接：已连接" })).toBeTruthy();

    // 各标签独立写入输出且互不丢失，让 Terminal 1 断开后状态独立呈现
    act(() => {
      sockets[0]!.onmessage?.({ data: "alpha-buffer-line\r\n" });
      sockets[1]!.onmessage?.({ data: "beta-buffer-line\r\n" });
      sockets[0]!.readyState = 3;
      sockets[0]!.onclose?.();
    });
    expect(terminalMocks.terminals[0]!.write).toHaveBeenCalledWith("alpha-buffer-line\r\n");
    expect(terminalMocks.terminals[1]!.write).toHaveBeenCalledWith("beta-buffer-line\r\n");
    // 当前激活为 Terminal 2，仍为 Connected，而 Terminal 1 独立显示 Disconnected
    expect(screen.getByRole("status", { name: "终端连接：已连接" })).toBeTruthy();
    expect(screen.getByLabelText("终端 1: 已断开")).toBeTruthy();

    // 切换回 Terminal 1：不销毁 Terminal 2 的 WebSocket 与缓冲，且状态切换为 Disconnected
    fireEvent.click(screen.getByRole("tab", { name: /终端 1/ }));
    expect(screen.getByRole("status", { name: "终端连接：已断开" })).toBeTruthy();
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
});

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
    const events: HarnessEventEnvelope[] = [
      { seq: 1, sessionId: session.id, runId: "run-1", timestamp, event: { type: "message.user", messageId: "u-todo", content: "Plan architecture", attachments: [] } },
      { seq: 2, sessionId: session.id, runId: "run-1", timestamp, event: { type: "reasoning.delta", messageId: "ast-todo", delta: "Planning." } },
      { seq: 3, sessionId: session.id, runId: "run-1", timestamp, event: { type: "tool.started", toolCallId: "tc-todo", toolName: "write_todos", args: {}, category: "planning" } },
      { seq: 4, sessionId: session.id, runId: "run-1", timestamp, event: { type: "message.user", messageId: "u-artifact", content: "Produce artifact", attachments: [] } },
      { seq: 5, sessionId: session.id, runId: "run-1", timestamp, event: { type: "reasoning.delta", messageId: "ast-artifact", delta: "Creating artifact." } },
      { seq: 6, sessionId: session.id, runId: "run-1", timestamp, event: { type: "tool.started", toolCallId: "tc-artifact", toolName: "emit_artifact", args: {}, category: "system" } },
      { seq: 7, sessionId: session.id, runId: "run-1", timestamp, event: { type: "artifact.emitted", artifact } },
      { seq: 8, sessionId: session.id, runId: "run-1", timestamp, event: { type: "message.user", messageId: "u-file", content: "Write file", attachments: [] } },
      { seq: 9, sessionId: session.id, runId: "run-1", timestamp, event: { type: "reasoning.delta", messageId: "ast-file", delta: "Writing file." } },
      { seq: 10, sessionId: session.id, runId: "run-1", timestamp, event: { type: "tool.started", toolCallId: "tc-file", toolName: "write_file", args: {}, category: "filesystem" } },
      { seq: 11, sessionId: session.id, runId: "run-1", timestamp, event: { type: "diff.recorded", diff } },
      { seq: 12, sessionId: session.id, runId: "run-1", timestamp, event: { type: "session.status", status: "idle" } }
    ];
    const todos = [
      { id: "todo-1", content: "Inspect workspace structure", status: "completed" as const },
      { id: "todo-2", content: "Prepare summary artifact", status: "in_progress" as const },
      { id: "todo-3", content: "Review final changes", status: "pending" as const }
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
    await screen.findByRole("region", { name: "实时执行计划" });

    act(() => {
      for (const event of events) {
        useHarnessStore.getState().applyEventEnvelope(event);
      }
    });
    await waitFor(() => expect(document.querySelectorAll("[data-message-id]")).toHaveLength(3));

    const rows = document.querySelectorAll("[data-message-id]");
    const todoRow = document.querySelector('[data-message-id="ast-todo"]')!;
    const artifactRow = document.querySelector('[data-message-id="ast-artifact"]')!;
    const fileRow = document.querySelector('[data-message-id="ast-file"]')!;
    expect(rows).toHaveLength(3);
    expect(within(todoRow as HTMLElement).queryByRole("button", { name: "Architecture Summary (v1)" })).toBeNull();
    expect(within(todoRow as HTMLElement).queryByText("/autopilot-e2e-note.md")).toBeNull();
    expect(within(artifactRow as HTMLElement).getByRole("button", { name: "Architecture Summary (v1)" })).toBeTruthy();
    expect(within(artifactRow as HTMLElement).queryByText("/autopilot-e2e-note.md")).toBeNull();
    expect(within(fileRow as HTMLElement).getByText("/autopilot-e2e-note.md")).toBeTruthy();
    expect(within(fileRow as HTMLElement).queryByRole("button", { name: "Architecture Summary (v1)" })).toBeNull();

    await act(async () => {
      await useHarnessStore.getState().selectSession(session.id, false);
    });
    expect(useHarnessStore.getState().messages.find((m) => m.id === "ast-artifact")?.artifacts).toEqual([artifact]);
    expect(useHarnessStore.getState().messages.find((m) => m.id === "ast-file")?.diffs).toEqual([diff]);
    expect(within(document.querySelector('[data-message-id="ast-todo"]') as HTMLElement).queryByRole("button", { name: "Architecture Summary (v1)" })).toBeNull();
    expect(within(document.querySelector('[data-message-id="ast-artifact"]') as HTMLElement).getByRole("button", { name: "Architecture Summary (v1)" })).toBeTruthy();
    expect(within(document.querySelector('[data-message-id="ast-file"]') as HTMLElement).getByText("/autopilot-e2e-note.md")).toBeTruthy();

    // 执行清单不属于消息滚动视口，滚到底部仍固定保留，可一键收起再展开。
    const plan = screen.getByRole("region", { name: "实时执行计划" });
    expect(plan.closest(".overflow-y-auto")).toBeNull();
    const togglePlan = screen.getByRole("button", { name: "收起执行计划" });
    expect(within(togglePlan).getByText("已完成 1/3")).toBeTruthy();
    fireEvent.click(togglePlan);
    expect(screen.queryByText("Inspect workspace structure")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开执行计划" }));
    expect(screen.getByText("Inspect workspace structure")).toBeTruthy();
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
    fireEvent.click(screen.getByTitle("打开侧边对话 (Ctrl+;)"));
    expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
    expect(screen.queryByLabelText("右侧检查器")).toBeNull();
    expect(screen.getByTestId("main-conversation-column").className).toContain("min-w-[420px]");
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
      fireEvent.click(screen.getByTitle("打开侧边对话 (Ctrl+;)"));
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
    const textarea = screen.getByPlaceholderText("输入 / 查看快捷命令");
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
      activeSessionId: "sess-ui-2"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 初始没有启用模型：聊天对话框不应列出硬编码模型
    expect(screen.queryByLabelText("当前模型")).toBeNull();
    const configureBtn = within(screen.getByTestId("composer-dock")).getByLabelText(
      "前往设置配置模型"
    );
    expect(configureBtn).toBeTruthy();

    // 2. 打开 Settings 弹窗，添加 provider 并点击 Save & Fetch Models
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

    // 3. 获取的模型显示在 Settings 中（默认禁用），且仍不出现在聊天选择器中
    await waitFor(() => {
      expect(within(dialog).getByLabelText("启用模型 gpt-4o")).toBeTruthy();
      expect(within(dialog).getByLabelText("启用模型 gpt-4o-mini")).toBeTruthy();
    });
    expect(screen.queryByLabelText("当前模型")).toBeNull();

    // 4. 仅启用 gpt-4o
    fireEvent.click(within(dialog).getByLabelText("启用模型 gpt-4o"));

    await waitFor(() => {
      expect(screen.getByLabelText("当前模型")).toBeTruthy();
    });
    fireEvent.click(screen.getByLabelText("当前模型"));
    const modelMenu = screen.getByRole("listbox", { name: "当前模型列表" });
    expect(modelMenu.className).toContain("rounded-2xl");
    expect(modelMenu.className).toContain("bg-elevated");
    expect(modelMenu.className).toContain("border-strong");
    expect(modelMenu.className).toContain("shadow-popover");
    expect(
      within(modelMenu)
        .getAllByRole("option")
        .map((o) => o.textContent?.trim())
    ).toEqual(["GPT-4o · 极高"]);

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

    const textarea = screen.getByPlaceholderText("输入 / 查看快捷命令") as HTMLTextAreaElement;
    const sendButton = screen.getByLabelText("发送消息");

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
      expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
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
    disabledSkillIds: [],
    disabledMemoryPaths: [],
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

    fireEvent.click(screen.getByText("保存指令"));
    expect(await screen.findByText("已保存")).toBeTruthy();
    expect(call).toHaveBeenCalledWith("settings.update", {
      systemInstructions: "Always answer in concise Chinese."
    });
  });

  it("Routines 空表单提交时给出必填提示且不调用保存", () => {
    const upsertRoutine = vi.fn(async () => {});
    useHarnessStore.setState({ routinesModalOpen: true, routines: [], upsertRoutine });

    render(<RoutinesModal />);
    fireEvent.click(screen.getByText("添加例行任务"));

    expect(screen.getByText("例行任务名称与提示词不能为空。")).toBeTruthy();
    expect(upsertRoutine).not.toHaveBeenCalled();
  });

  it("Routines 非法 Cron 提交时行内红字报错、不发送 RPC 且不显示成功提示", () => {
    const upsertRoutine = vi.fn(async () => {});
    useHarnessStore.setState({ routinesModalOpen: true, routines: [], upsertRoutine });

    render(<RoutinesModal />);
    const nameLabel = screen.getByText("任务名称");
    const cronLabel = screen.getByText("定时 Cron（可选）");
    const promptLabel = screen.getByText("任务提示词");
    const nameInput = screen.getByLabelText("例行任务名称");
    const cronInput = screen.getByLabelText("Cron 表达式");
    const promptInput = screen.getByLabelText("例行任务提示词");

    expect(nameLabel.getAttribute("for")).toBe("routine-name-input");
    expect(nameInput.id).toBe("routine-name-input");
    expect(cronLabel.getAttribute("for")).toBe("routine-cron-input");
    expect(cronInput.id).toBe("routine-cron-input");
    expect(promptLabel.getAttribute("for")).toBe("routine-prompt-input");
    expect(promptInput.id).toBe("routine-prompt-input");

    fireEvent.change(nameInput, {
      target: { value: "Invalid Cron Probe" }
    });
    fireEvent.change(cronInput, {
      target: { value: "not a cron at all" }
    });
    fireEvent.change(promptInput, {
      target: { value: "Should be blocked" }
    });
    fireEvent.click(screen.getByText("添加例行任务"));

    const errorEl = screen.getByTestId("routine-cron-error");
    expect(errorEl.textContent).toContain("Cron 表达式格式无效");
    expect(errorEl.textContent).toContain("0 9 * * *");
    expect(errorEl.textContent).toContain("手动/Webhook 触发");
    expect(errorEl.textContent).not.toContain("Invalid cron expression");
    expect(errorEl.textContent).not.toMatch(/configuration entry|illegal characters|CronPattern/i);
    // 错误提示需放在两列输入行下方并占满表单宽度，避免挤在右半列破坏两列对齐
    expect(nameInput.closest(".grid-cols-2")).toBeTruthy();
    expect(nameInput.closest(".grid-cols-2")).toBe(cronInput.closest(".grid-cols-2"));
    expect(errorEl.closest(".grid-cols-2")).toBeNull();
    expect(errorEl.className).toContain("w-full");
    expect(cronInput.getAttribute("aria-invalid")).toBe("true");
    expect(screen.queryByText("例行任务已添加。")).toBeNull();
    expect(upsertRoutine).not.toHaveBeenCalled();

    // 修正为合法 Cron 后应立即清除行内错误
    fireEvent.change(cronInput, { target: { value: "0 9 * * *" } });
    expect(screen.queryByTestId("routine-cron-error")).toBeNull();
    expect(cronInput.getAttribute("aria-invalid")).toBe("false");
  });

  it("Routines 修正非法 Cron 或清空为手动触发后可正常保存", async () => {
    const upsertRoutine = vi.fn(async () => {});
    useHarnessStore.setState({ routinesModalOpen: true, routines: [], upsertRoutine });

    render(<RoutinesModal />);
    fireEvent.change(screen.getByLabelText("例行任务名称"), {
      target: { value: "Recovered Routine" }
    });
    const cronInput = screen.getByLabelText("Cron 表达式");
    fireEvent.change(cronInput, {
      target: { value: "99 * * * *" }
    });
    fireEvent.change(screen.getByLabelText("例行任务提示词"), {
      target: { value: "Run check" }
    });
    fireEvent.click(screen.getByText("添加例行任务"));
    expect(screen.getByTestId("routine-cron-error")).toBeTruthy();
    expect(upsertRoutine).not.toHaveBeenCalled();

    fireEvent.change(cronInput, { target: { value: "*/5 * * * *" } });
    expect(screen.queryByTestId("routine-cron-error")).toBeNull();
    expect(cronInput.getAttribute("aria-invalid")).toBe("false");

    fireEvent.click(screen.getByText("添加例行任务"));
    await waitFor(() => {
      expect(screen.getByText("例行任务已添加。")).toBeTruthy();
    });
    expect(upsertRoutine).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Recovered Routine",
        prompt: "Run check",
        scheduleCron: "*/5 * * * *"
      })
    );

    // 清空 Cron 作为手动例行任务也应放行并传 undefined
    fireEvent.change(screen.getByLabelText("例行任务名称"), {
      target: { value: "Manual Routine" }
    });
    fireEvent.change(cronInput, { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("例行任务提示词"), {
      target: { value: "Manual run" }
    });
    fireEvent.click(screen.getByText("添加例行任务"));
    await waitFor(() => {
      expect(upsertRoutine).toHaveBeenCalledTimes(2);
    });
    expect(upsertRoutine).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "Manual Routine",
        scheduleCron: undefined
      })
    );
  });

  it("Routines 新建表单默认不勾选 Webhook，仅在显式勾选后提交 webhookEnabled: true，并在关闭重开后恢复默认关闭", async () => {
    const realUpsertRoutine = useHarnessStore.getState().upsertRoutine;
    const upsertRoutine = vi.fn(async () => {});
    useHarnessStore.setState({ routinesModalOpen: true, routines: [], upsertRoutine });

    try {
      render(<RoutinesModal />);
      const getWebhookCheckbox = () =>
        screen.getByLabelText("启用 Webhook 触发") as HTMLInputElement;

      expect(getWebhookCheckbox().checked).toBe(false);

      fireEvent.change(screen.getByLabelText("例行任务名称"), {
        target: { value: "Daily Summary" }
      });
      fireEvent.change(screen.getByLabelText("例行任务提示词"), {
        target: { value: "Summarize commits" }
      });
      fireEvent.click(screen.getByText("添加例行任务"));

      await waitFor(() => {
        expect(upsertRoutine).toHaveBeenCalledTimes(1);
      });
      expect(upsertRoutine).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Daily Summary",
          prompt: "Summarize commits",
          webhookEnabled: false
        })
      );

      // 勾选后通过关闭按钮关闭再打开，应重置为未勾选
      fireEvent.click(getWebhookCheckbox());
      expect(getWebhookCheckbox().checked).toBe(true);
      fireEvent.click(screen.getByLabelText("关闭弹窗"));
      expect(useHarnessStore.getState().routinesModalOpen).toBe(false);

      act(() => {
        useHarnessStore.getState().setModalOpen("routines", true);
      });
      expect(getWebhookCheckbox().checked).toBe(false);

      // 勾选后经 store 直接关闭（如 Esc / 遮罩 / triggerRoutine）再打开，同样应重置为未勾选
      fireEvent.click(getWebhookCheckbox());
      expect(getWebhookCheckbox().checked).toBe(true);
      act(() => {
        useHarnessStore.getState().setModalOpen("routines", false);
      });
      act(() => {
        useHarnessStore.getState().setModalOpen("routines", true);
      });
      expect(getWebhookCheckbox().checked).toBe(false);

      // 显式勾选并提交后，payload 的 webhookEnabled 为 true 且表单复选框恢复默认关闭
      fireEvent.click(getWebhookCheckbox());
      expect(getWebhookCheckbox().checked).toBe(true);
      fireEvent.change(screen.getByLabelText("例行任务名称"), {
        target: { value: "Webhook Release Watch" }
      });
      fireEvent.change(screen.getByLabelText("例行任务提示词"), {
        target: { value: "Deploy preview on webhook" }
      });
      fireEvent.click(screen.getByText("添加例行任务"));

      await waitFor(() => {
        expect(upsertRoutine).toHaveBeenCalledTimes(2);
      });
      expect(upsertRoutine).toHaveBeenLastCalledWith(
        expect.objectContaining({
          name: "Webhook Release Watch",
          prompt: "Deploy preview on webhook",
          webhookEnabled: true
        })
      );
      expect(getWebhookCheckbox().checked).toBe(false);
    } finally {
      useHarnessStore.setState({ upsertRoutine: realUpsertRoutine });
    }
  });

  it("Routines 列表行区分 Webhook 开启状态并展示一行提示词摘要", () => {
    useHarnessStore.setState({
      routinesModalOpen: true,
      routines: [
        {
          id: "r-cron-only",
          name: "Cron Only Job",
          prompt: "Run nightly lint\nand unit tests",
          scheduleCron: "0 2 * * *",
          webhookEnabled: false,
          enabled: true,
          workspaceId: "default",
          lastStatus: "idle"
        },
        {
          id: "r-webhook-on",
          name: "External Webhook Job",
          prompt: "Handle external CI dispatch",
          scheduleCron: "0 9 * * *",
          webhookEnabled: true,
          enabled: true,
          workspaceId: "default",
          lastStatus: "success"
        }
      ]
    });

    render(<RoutinesModal />);

    const offRow = within(screen.getByTestId("routine-item-r-cron-only"));
    expect(offRow.getByText("Cron Only Job")).toBeTruthy();
    expect(offRow.queryByTestId("routine-webhook-badge")).toBeNull();
    expect(offRow.queryByText("Webhook 已启用")).toBeNull();
    expect(offRow.getByTestId("routine-prompt-summary").textContent).toBe(
      "Run nightly lint and unit tests"
    );
    expect(offRow.getByText("Cron：0 2 * * * · 状态：空闲")).toBeTruthy();

    const onRow = within(screen.getByTestId("routine-item-r-webhook-on"));
    expect(onRow.getByText("External Webhook Job")).toBeTruthy();
    expect(onRow.getByTestId("routine-webhook-badge").textContent).toBe("Webhook 已启用");
    expect(onRow.getByTestId("routine-prompt-summary").textContent).toBe(
      "Handle external CI dispatch"
    );
    expect(onRow.getByText("Cron：0 9 * * * · 状态：成功")).toBeTruthy();
  });

  it("Routines 弹窗支持启停切换、保留原 ID 编辑更新、Webhook URL 复制与报错告警 (#77)", async () => {
    const prev = useHarnessStore.getState();
    const origClipboard = navigator.clipboard;
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText }
    });

    try {
      const routinesState: RoutineDefinition[] = [
        {
          id: "rtn-edit-1",
          name: "Release Gate",
          prompt: "Check CI and release tags",
          scheduleCron: "0 */6 * * *",
          webhookEnabled: true,
          enabled: true,
          workspaceId: "ws-prod",
          lastStatus: "idle"
        }
      ];
      let currentRoutines: RoutineDefinition[] = [...routinesState];
      const upsertRoutine = vi.fn(async (next: RoutineDefinition) => {
        currentRoutines = currentRoutines.map((r) => (r.id === next.id ? next : r));
        useHarnessStore.setState({ routines: currentRoutines });
      });
      const triggerRoutine = vi.fn(async () => {
        throw new Error("No enabled model configured");
      });
      const deleteRoutine = vi.fn(async () => {});

      useHarnessStore.setState({
        routinesModalOpen: true,
        activeWorkspaceId: "ws-prod",
        client: { getBaseUrl: () => "http://127.0.0.1:17721" } as never,
        routines: currentRoutines,
        upsertRoutine,
        triggerRoutine,
        deleteRoutine
      });

      render(<RoutinesModal />);
      const row = within(screen.getByTestId("routine-item-rtn-edit-1"));

      // 1) Webhook URL 展示与一键复制
      const expectedUrl = "http://127.0.0.1:17721/webhooks/rtn-edit-1?workspaceId=ws-prod";
      expect(row.getByTestId("routine-webhook-url").textContent).toBe(expectedUrl);
      fireEvent.click(row.getByRole("button", { name: "复制 Release Gate 的 Webhook URL" }));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(expectedUrl);
        expect(row.getByText("已复制")).toBeTruthy();
      });

      // 2) 暂停与恢复切换即时调用 upsertRoutine 并展示 paused 徽章与弱化态
      fireEvent.click(row.getByRole("button", { name: "暂停例行任务 Release Gate" }));
      await waitFor(() => {
        expect(upsertRoutine).toHaveBeenCalledWith(
          expect.objectContaining({ id: "rtn-edit-1", enabled: false })
        );
        expect(row.getByTestId("routine-paused-badge").textContent).toBe("已暂停");
        expect(screen.getByTestId("routine-item-rtn-edit-1").style.opacity).toBe("0.72");
      });

      // 3) 编辑模式：回填字段、修改名称与 Cron 并保留原 id 与 enabled: false 状态
      fireEvent.click(row.getByRole("button", { name: "编辑例行任务 Release Gate" }));
      expect(screen.getByText("编辑例行任务")).toBeTruthy();
      expect((screen.getByLabelText("例行任务名称") as HTMLInputElement).value).toBe("Release Gate");
      fireEvent.change(screen.getByLabelText("例行任务名称"), {
        target: { value: "Release Gate v2" }
      });
      fireEvent.change(screen.getByLabelText("Cron 表达式"), {
        target: { value: "0 */4 * * *" }
      });
      fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

      await waitFor(() => {
        expect(upsertRoutine).toHaveBeenLastCalledWith(
          expect.objectContaining({
            id: "rtn-edit-1",
            name: "Release Gate v2",
            scheduleCron: "0 */4 * * *",
            enabled: false,
            webhookEnabled: true
          })
        );
        expect(screen.getByText("例行任务已更新。")).toBeTruthy();
      });

      // 4) 编辑模式 Cancel 重置表单；恢复启用并检验操作失败时以 role="alert" 提示
      const updatedRow = within(screen.getByTestId("routine-item-rtn-edit-1"));
      fireEvent.click(updatedRow.getByRole("button", { name: "编辑例行任务 Release Gate v2" }));
      expect(screen.getByText("编辑例行任务")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "取消编辑例行任务" }));
      expect(screen.getByText("创建例行任务")).toBeTruthy();

      fireEvent.click(updatedRow.getByRole("button", { name: "启用例行任务 Release Gate v2" }));
      await waitFor(() => {
        expect(updatedRow.queryByTestId("routine-paused-badge")).toBeNull();
      });

      expect(updatedRow.getByRole("button", { name: "删除例行任务 Release Gate v2" })).toBeTruthy();
      fireEvent.click(updatedRow.getByRole("button", { name: "运行例行任务 Release Gate v2" }));
      const alertBox = await screen.findByRole("alert");
      expect(alertBox.textContent).toContain("No enabled model configured");
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
      useHarnessStore.setState({
        routinesModalOpen: prev.routinesModalOpen,
        activeWorkspaceId: prev.activeWorkspaceId,
        client: prev.client,
        routines: prev.routines,
        upsertRoutine: prev.upsertRoutine,
        triggerRoutine: prev.triggerRoutine,
        deleteRoutine: prev.deleteRoutine
      });
    }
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
    fireEvent.change(screen.getByPlaceholderText(/http:\/\/127\.0\.0\.1:14310 或/), {
      target: { value: "http://127.0.0.1:19999" }
    });
    fireEvent.click(screen.getByText("连接"));

    expect(await screen.findByText("连接失败：Failed to fetch")).toBeTruthy();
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
    fireEvent.click(screen.getByText("重试"));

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
          artifacts: [],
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
    const textarea = screen.getByPlaceholderText("输入 / 查看快捷命令") as HTMLTextAreaElement;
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

    const sidebar = screen.getByLabelText("左侧导航栏");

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
    const sidebar = screen.getByLabelText("左侧导航栏");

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
    const sidebar = screen.getByLabelText("左侧导航栏");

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

  it("并发执行 init（模拟 StrictMode 双重挂载）保持空欢迎态而不创建冗余占位会话", async () => {
    const now = new Date().toISOString();
    const dbSessions: SessionSummary[] = [];
    let createCalls = 0;

    const callSpy = vi.spyOn(HarnessRpcClient.prototype, "call").mockImplementation((async (
      method: string,
      params?: Record<string, unknown>
    ) => {
      if (method === "session.list") return [...dbSessions];
      if (method === "sessionGroup.list") return [];
      if (method === "session.create") {
        createCalls += 1;
        const created: SessionSummary = {
          id: `sess-init-${createCalls}`,
          title: String(params?.title ?? "New conversation"),
          status: "idle",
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
          disabledSkillIds: [],
          disabledMemoryPaths: [],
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
      expect(createCalls).toBe(0);
      expect(useHarnessStore.getState().sessions).toHaveLength(0);
      expect(useHarnessStore.getState().activeSessionId).toBeNull();
      expect(callSpy.mock.calls.filter(([m]) => m === "session.list")).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("packages/ui PendingInterruptCard 校验、无障碍语义、状态重置与防重提交", () => {
  const realClient = useHarnessStore.getState().client;
  const realSubmitClarification = useHarnessStore.getState().submitClarification;
  const realSubmitApproval = useHarnessStore.getState().submitApproval;
  const realSubmitTakeover = useHarnessStore.getState().submitTakeover;

  afterEach(() => {
    useHarnessStore.setState({
      client: realClient,
      activeSessionId: null,
      pendingInterrupt: null,
      interruptSubmitting: false,
      interruptError: null,
      submitClarification: realSubmitClarification,
      submitApproval: realSubmitApproval,
      submitTakeover: realSubmitTakeover
    });
  });

  const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });

  it("未选态及纯空白输入时禁止盲目提交空答案，选中预设或输入文本后可提交", async () => {
    const submitClarification = vi.fn(async () => {});
    const interrupt: PendingInterruptState = {
      kind: "clarification",
      interruptId: "int-clarify-1",
      title: "Clarify task scope",
      description: "Please confirm how you want me to proceed.",
      questions: [
        {
          id: "output_format",
          question: "Which output format should be generated?",
          multiSelect: false,
          allowFreeText: true,
          options: [
            { id: "md", label: "Markdown Report", recommended: true },
            { id: "json", label: "Structured JSON" }
          ]
        }
      ]
    };

    useHarnessStore.setState({
      activeSessionId: "sess-clarify-1",
      pendingInterrupt: interrupt,
      interruptSubmitting: false,
      interruptError: null,
      submitClarification
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    // 1. 初始未选态：单选组、未勾选态、Recommended 徽章存在，Continue 禁用
    expect(screen.getByRole("radiogroup", { name: "Which output format should be generated?" })).toBeTruthy();
    const mdRadio = screen.getByRole("radio", { name: /Markdown Report/ });
    const jsonRadio = screen.getByRole("radio", { name: /Structured JSON/ });
    expect(mdRadio.getAttribute("aria-checked")).toBe("false");
    expect(jsonRadio.getAttribute("aria-checked")).toBe("false");
    expect(within(mdRadio).getByText("推荐")).toBeTruthy();

    const continueBtn = screen.getByRole("button", { name: "继续" }) as HTMLButtonElement;
    expect(continueBtn.disabled).toBe(true);
    fireEvent.click(continueBtn);
    expect(submitClarification).not.toHaveBeenCalled();

    // 2. 纯空格输入依然禁用，按 Enter 不得提交
    const customInput = screen.getByPlaceholderText("或输入自定义偏好...");
    fireEvent.change(customInput, { target: { value: "   " } });
    expect(continueBtn.disabled).toBe(true);
    fireEvent.keyDown(customInput, { key: "Enter" });
    expect(submitClarification).not.toHaveBeenCalled();

    // 3. 点选单选项后，aria-checked 更新、Continue 解锁并提交对应答案
    fireEvent.click(mdRadio);
    expect(mdRadio.getAttribute("aria-checked")).toBe("true");
    expect(jsonRadio.getAttribute("aria-checked")).toBe("false");
    expect(continueBtn.disabled).toBe(false);

    // 4. 在单选输入有效自定义文本会清除预设选中，按 Enter 可直接提交
    fireEvent.change(customInput, { target: { value: "YAML Summary" } });
    expect(mdRadio.getAttribute("aria-checked")).toBe("false");
    fireEvent.keyDown(customInput, { key: "Enter" });
    await waitFor(() => {
      expect(submitClarification).toHaveBeenCalledWith({ output_format: "YAML Summary" });
    });

    // 5. 切回点击预设选项会清空自由文本，并点击 Continue 提交预设选项
    submitClarification.mockClear();
    fireEvent.click(jsonRadio);
    expect((customInput as HTMLInputElement).value).toBe("");
    fireEvent.click(continueBtn);
    await waitFor(() => {
      expect(submitClarification).toHaveBeenCalledWith({ output_format: "json" });
    });
  });

  it("支持多选题提示、全答校验及合并预设与自定义答案提交", async () => {
    const submitClarification = vi.fn(async () => {});
    useHarnessStore.setState({
      activeSessionId: "sess-clarify-multi",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-multi",
        title: "Audit Scope",
        questions: [
          {
            id: "targets",
            question: "Which surfaces should be audited?",
            multiSelect: true,
            allowFreeText: true,
            options: [
              { id: "web", label: "Web Workbench" },
              { id: "desktop", label: "Desktop Shell" }
            ]
          },
          {
            id: "depth",
            question: "Select depth",
            multiSelect: false,
            allowFreeText: false,
            options: [
              { id: "quick", label: "Quick" },
              { id: "full", label: "Full" }
            ]
          }
        ]
      },
      submitClarification
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    expect(screen.getByText("可多选")).toBeTruthy();
    expect(screen.getByText("已回答 0/2")).toBeTruthy();
    const webCheckbox = screen.getByRole("checkbox", { name: "Web Workbench" });
    const desktopCheckbox = screen.getByRole("checkbox", { name: "Desktop Shell" });
    const continueBtn = screen.getByRole("button", { name: "继续" }) as HTMLButtonElement;

    // 仅回答第 1 题时仍不能提交
    fireEvent.click(webCheckbox);
    expect(webCheckbox.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("已回答 1/2")).toBeTruthy();
    expect(continueBtn.disabled).toBe(true);

    // 取消勾选后恢复 0/2
    fireEvent.click(webCheckbox);
    expect(webCheckbox.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("已回答 0/2")).toBeTruthy();

    // 勾选两项并填写自由文本，同时完成第 2 题后可提交
    fireEvent.click(webCheckbox);
    fireEvent.click(desktopCheckbox);
    fireEvent.change(screen.getByPlaceholderText("或输入自定义偏好..."), {
      target: { value: "CLI" }
    });
    fireEvent.click(screen.getByRole("radio", { name: "Full" }));
    expect(screen.getByText("已回答 2/2")).toBeTruthy();
    expect(continueBtn.disabled).toBe(false);

    fireEvent.click(continueBtn);
    await waitFor(() => {
      expect(submitClarification).toHaveBeenCalledWith({
        targets: ["web", "desktop", "CLI"],
        depth: "full"
      });
    });
  });

  it("切换 interruptId 时自动重置已选答案与自定义输入", () => {
    useHarnessStore.setState({
      activeSessionId: "sess-clarify-reset",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-first",
        title: "First Step",
        questions: [
          {
            id: "fmt",
            question: "Pick format",
            multiSelect: false,
            allowFreeText: true,
            options: [{ id: "md", label: "Markdown" }]
          }
        ]
      }
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    fireEvent.click(screen.getByRole("radio", { name: "Markdown" }));
    const input = screen.getByPlaceholderText("或输入自定义偏好...") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Old custom text" } });
    expect(input.value).toBe("Old custom text");

    // 切换到新中断 ID，本地表单必须完全重置
    act(() => {
      useHarnessStore.setState({
        pendingInterrupt: {
          kind: "clarification",
          interruptId: "int-second",
          title: "Second Step",
          questions: [
            {
              id: "fmt",
              question: "Pick format",
              multiSelect: false,
              allowFreeText: true,
              options: [{ id: "md", label: "Markdown" }]
            }
          ]
        }
      });
    });

    expect(screen.getByText("Second Step")).toBeTruthy();
    const nextRadio = screen.getByRole("radio", { name: "Markdown" });
    const nextInput = screen.getByPlaceholderText("或输入自定义偏好...") as HTMLInputElement;
    const nextContinue = screen.getByRole("button", { name: "继续" }) as HTMLButtonElement;
    expect(nextRadio.getAttribute("aria-checked")).toBe("false");
    expect(nextInput.value).toBe("");
    expect(nextContinue.disabled).toBe(true);
  });

  it("澄清/审批/接管卡片在提交期间禁用按钮防重复点击，且失败时保留卡片并提示错误", async () => {
    let resolveRpc!: () => void;
    let rejectNext = true;
    const fakeCall = vi.fn(
      () =>
        new Promise<{ resumed: boolean }>((resolve, reject) => {
          resolveRpc = () => {
            if (rejectNext) {
              reject(new Error("RPC connection lost"));
            } else {
              resolve({ resumed: true });
            }
          };
        })
    );

    useHarnessStore.setState({
      client: { call: fakeCall } as never,
      activeSessionId: "sess-interrupt-guard",
      pendingInterrupt: {
        kind: "approval",
        interruptId: "int-approval-1",
        toolName: "run_shell",
        args: { command: "pnpm test" },
        description: "Run test suite"
      },
      interruptSubmitting: false,
      interruptError: null
    });

    render(<PendingInterruptCard platformBridge={bridge} />);

    const approveBtn = screen.getByRole("button", { name: "批准执行" }) as HTMLButtonElement;
    const rejectBtn = screen.getByRole("button", { name: "拒绝" }) as HTMLButtonElement;

    // 1. 连续快速点击 Approve Execution，只发出一次 RPC 且两个按钮均进入禁用加载态
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    fireEvent.click(rejectBtn);

    expect(fakeCall).toHaveBeenCalledTimes(1);
    expect(approveBtn.disabled).toBe(true);
    expect(rejectBtn.disabled).toBe(true);
    expect(approveBtn.getAttribute("aria-busy")).toBe("true");
    expect(useHarnessStore.getState().pendingInterrupt).not.toBeNull();

    // 2. 模拟 RPC 失败：卡片不丢失、显示错误信息并恢复可点击
    await act(async () => {
      resolveRpc();
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("RPC connection lost");
    });
    expect(approveBtn.disabled).toBe(false);
    expect(rejectBtn.disabled).toBe(false);
    expect(useHarnessStore.getState().pendingInterrupt?.interruptId).toBe("int-approval-1");

    // 3. 重试成功后自动清空 pendingInterrupt
    rejectNext = false;
    fireEvent.click(approveBtn);
    await act(async () => {
      resolveRpc();
    });
    await waitFor(() => {
      expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    });

    // 4. 验证 Takeover 卡片同样具备提交中防重与成功后关闭行为
    act(() => {
      useHarnessStore.setState({
        pendingInterrupt: {
          kind: "takeover",
          interruptId: "int-takeover-1",
          reason: "captcha",
          url: "https://example.com/login",
          message: "Please solve verification"
        },
        interruptSubmitting: false,
        interruptError: null
      });
    });

    const resumeBtn = screen.getByRole("button", {
      name: "我已完成，交还 Agent"
    }) as HTMLButtonElement;
    const abortBtn = screen.getByRole("button", { name: "取消接管" }) as HTMLButtonElement;

    fireEvent.click(resumeBtn);
    fireEvent.click(resumeBtn);
    expect(fakeCall).toHaveBeenCalledTimes(3);
    expect(resumeBtn.disabled).toBe(true);
    expect(abortBtn.disabled).toBe(true);

    await act(async () => {
      resolveRpc();
    });
    await waitFor(() => {
      expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    });
  });

  it("澄清卡片在提交中禁用选项与 Continue 防重复点击，失败时保留答案并支持重试", async () => {
    let resolveRpc!: () => void;
    let shouldFail = true;
    const fakeCall = vi.fn(
      () =>
        new Promise<{ resumed: boolean }>((resolve, reject) => {
          resolveRpc = () => {
            if (shouldFail) reject(new Error("Temporary network timeout"));
            else resolve({ resumed: true });
          };
        })
    );

    useHarnessStore.setState({
      client: { call: fakeCall } as never,
      activeSessionId: "sess-clarify-retry",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-clarify-retry",
        title: "Clarify scope",
        questions: [
          {
            id: "fmt",
            question: "Pick output",
            multiSelect: false,
            allowFreeText: false,
            options: [{ id: "md", label: "Markdown Report", recommended: true }]
          }
        ]
      },
      interruptSubmitting: false,
      interruptError: null
    });

    render(<PendingInterruptCard platformBridge={bridge} />);
    const mdRadio = screen.getByRole("radio", { name: /Markdown Report/ }) as HTMLButtonElement;
    const continueBtn = screen.getByRole("button", { name: "继续" }) as HTMLButtonElement;

    fireEvent.click(mdRadio);
    fireEvent.click(continueBtn);
    fireEvent.click(continueBtn);

    expect(fakeCall).toHaveBeenCalledTimes(1);
    expect(continueBtn.disabled).toBe(true);
    expect(continueBtn.getAttribute("aria-busy")).toBe("true");
    expect(mdRadio.disabled).toBe(true);

    await act(async () => {
      resolveRpc();
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Temporary network timeout");
    });
    expect(continueBtn.disabled).toBe(false);
    expect(mdRadio.disabled).toBe(false);
    expect(mdRadio.getAttribute("aria-checked")).toBe("true");

    shouldFail = false;
    fireEvent.click(continueBtn);
    await act(async () => {
      resolveRpc();
    });
    await waitFor(() => {
      expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    });
  });
});

describe("packages/ui Unified Diff 解析、Inline/Split 批注与 FileTree 自动同步 (#8)", () => {
  const realClient = useHarnessStore.getState().client;
  const realRefreshTree = useHarnessStore.getState().refreshWorkspaceTree;

  afterEach(() => {
    useHarnessStore.setState({
      client: realClient,
      diffs: [],
      activeDiffId: null,
      inlineComments: [],
      workspaceTree: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      lastSeenSeq: 0,
      refreshWorkspaceTree: realRefreshTree
    });
    vi.restoreAllMocks();
  });

  it("parseUnifiedDiff 正确过滤元数据头并追踪新增文件与多 hunk 删改的真实行号", () => {
    const newFilePatch = [
      "Index: /autopilot-e2e-note.md",
      "===================================================================",
      "--- /autopilot-e2e-note.md\tbefore",
      "+++ /autopilot-e2e-note.md\tafter",
      "@@ -0,0 +1,3 @@",
      "+# Generated Note",
      "+",
      "+Prompt: [write:/autopilot-e2e-note.md] Write sample verification note",
      ""
    ].join("\n");

    const parsedNew = parseUnifiedDiff(newFilePatch);
    expect(parsedNew.hunks).toHaveLength(1);
    expect(parsedNew.hunks[0]!.header).toBe("@@ -0,0 +1,3 @@");
    expect(parsedNew.hunks[0]!.lines.map((l) => ({
      kind: l.kind,
      oldLine: l.oldLine,
      newLine: l.newLine,
      content: l.content
    }))).toEqual([
      { kind: "add", oldLine: null, newLine: 1, content: "# Generated Note" },
      { kind: "add", oldLine: null, newLine: 2, content: "" },
      {
        kind: "add",
        oldLine: null,
        newLine: 3,
        content: "Prompt: [write:/autopilot-e2e-note.md] Write sample verification note"
      }
    ]);

    const multiHunkPatch = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 1111111..2222222 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -2,3 +2,4 @@ function init()",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      "+const c = 30;",
      " return a + b;",
      "@@ -18,2 +19,2 @@ function done()",
      "-return false;",
      "+return true;",
      "\\ No newline at end of file",
      ""
    ].join("\n");

    const parsedMulti = parseUnifiedDiff(multiHunkPatch);
    expect(parsedMulti.hunks).toHaveLength(2);
    expect(parsedMulti.hunks[0]!.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ["context", 2, 2],
      ["del", 3, null],
      ["add", null, 3],
      ["add", null, 4],
      ["context", 4, 5]
    ]);
    expect(parsedMulti.hunks[1]!.lines.map((l) => [l.kind, l.oldLine, l.newLine, Boolean(l.noNewlineAtEof)])).toEqual([
      ["del", 18, null, false],
      ["add", null, 19, true]
    ]);

    const splitRows = buildSplitRows(parsedMulti.hunks[0]!.lines);
    expect(splitRows).toEqual([
      {
        left: parsedMulti.hunks[0]!.lines[0]!,
        right: parsedMulti.hunks[0]!.lines[0]!
      },
      {
        left: parsedMulti.hunks[0]!.lines[1]!,
        right: parsedMulti.hunks[0]!.lines[2]!
      },
      {
        left: null,
        right: parsedMulti.hunks[0]!.lines[3]!
      },
      {
        left: parsedMulti.hunks[0]!.lines[4]!,
        right: parsedMulti.hunks[0]!.lines[4]!
      }
    ]);
  });

  it("DiffReviewerPane 回合运行时禁用提交，失败保留批注且成功后仅清空已提交项", async () => {
    const comments = [
      { id: "cmt-running-1", filePath: "/demo.ts", line: 1, side: "after" as const, comment: "保留这条批注" }
    ];
    const call = vi.fn().mockRejectedValueOnce(new Error("RPC unavailable"));
    useHarnessStore.setState({
      client: { call } as unknown as HarnessRpcClient,
      activeSessionId: "sess-running",
      activeSessionStatus: "running",
      inlineComments: comments,
      showToast: vi.fn()
    });

    const { rerender } = render(<DiffReviewerPane />);
    const disabledButton = screen.getByRole("button", { name: "回合结束后可提交" }) as HTMLButtonElement;
    expect(disabledButton.disabled).toBe(true);
    expect(disabledButton.title).toBe("请等待当前回合结束后再提交批注");
    fireEvent.click(disabledButton);
    expect(call).not.toHaveBeenCalled();

    await useHarnessStore.getState().submitInlineComments();
    expect(useHarnessStore.getState().inlineComments).toEqual(comments);
    expect(useHarnessStore.getState().showToast).toHaveBeenCalledWith(
      "回合进行中，请在回合结束后再提交批注"
    );

    useHarnessStore.setState({ activeSessionStatus: "idle" });
    rerender(<DiffReviewerPane />);
    await useHarnessStore.getState().submitInlineComments();
    expect(useHarnessStore.getState().inlineComments).toEqual(comments);
    expect(useHarnessStore.getState().showToast).toHaveBeenCalledWith(
      "批注提交失败：RPC unavailable"
    );

    let resolveCall!: (value: { runId: string; accepted: boolean }) => void;
    call.mockImplementationOnce(
      () => new Promise((resolve) => { resolveCall = resolve; })
    );
    const submitPromise = useHarnessStore.getState().submitInlineComments();
    useHarnessStore.getState().addInlineComment({
      filePath: "/demo.ts",
      line: 2,
      side: "after",
      comment: "等待 RPC 时新增的批注"
    });
    resolveCall({ runId: "run-review", accepted: true });
    await submitPromise;
    // 线上载荷必须剥离客户端 id，保持协议 InlineDiffComment 形状
    expect(call).toHaveBeenLastCalledWith("session.submitDiffComments", {
      sessionId: "sess-running",
      comments: [{ filePath: "/demo.ts", line: 1, side: "after", comment: "保留这条批注" }]
    });
    expect(useHarnessStore.getState().inlineComments).toEqual([
      expect.objectContaining({
        filePath: "/demo.ts",
        line: 2,
        side: "after",
        comment: "等待 RPC 时新增的批注"
      })
    ]);
  });

  it("Diff 批注列表按文件分组且删除按稳定 id 精确定位，任意顺序不误删他文件批注 (#26)", () => {
    const patchFor = (filePath: string, content: string) =>
      [
        `--- ${filePath}\tbefore`,
        `+++ ${filePath}\tafter`,
        "@@ -0,0 +1 @@",
        `+${content}`,
        ""
      ].join("\n");

    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-alpha",
          filePath: "/alpha.md",
          additions: 1,
          deletions: 0,
          patch: patchFor("/alpha.md", "alpha line"),
          timestamp: new Date().toISOString()
        },
        {
          diffId: "diff-beta",
          filePath: "/beta.md",
          additions: 1,
          deletions: 0,
          patch: patchFor("/beta.md", "beta line"),
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-alpha",
      inlineComments: []
    });

    const addComment = (filePath: string, comment: string) =>
      useHarnessStore
        .getState()
        .addInlineComment({ filePath, line: 1, side: "after", comment });

    const remainingComments = () =>
      useHarnessStore
        .getState()
        .inlineComments.map(({ filePath, comment }) => `${filePath} — ${comment}`);

    // probe5 顺序：先 beta 后 alpha，查看 alpha 时删除视觉非首条（alpha 组内条目）
    const betaId = addComment("/beta.md", "KEEP: beta note must survive");
    const alphaId = addComment("/alpha.md", "DELETE: alpha note should be removed");
    expect(betaId).not.toBe(alphaId);

    const { unmount } = render(<DiffReviewerPane />);
    let pane = screen.getByLabelText("Diff 审查");

    // 列表按文件分组：当前查看文件置顶并带归属标识，Submit 计数与全局批注一致
    let groups = Array.from(pane.querySelectorAll("[data-comment-group]"));
    expect(groups.map((g) => g.getAttribute("data-comment-file"))).toEqual([
      "/alpha.md",
      "/beta.md"
    ]);
    expect(groups[0]!.getAttribute("data-comment-group-active")).toBe("true");
    expect(groups[1]!.getAttribute("data-comment-group-active")).toBe("false");
    expect(groups[0]!.textContent).toContain("当前文件");
    expect(groups[0]!.textContent).not.toContain("Current file");
    expect(
      within(pane).getByRole("button", { name: "提交 2 条批注" })
    ).toBeTruthy();

    fireEvent.click(
      within(pane).getByRole("button", {
        name: "删除 /alpha.md:1（变更后）的行内批注"
      })
    );
    expect(remainingComments()).toEqual(["/beta.md — KEEP: beta note must survive"]);
    expect(
      within(pane).getByRole("button", { name: "提交 1 条批注" })
    ).toBeTruthy();

    // probe1 镜像顺序：重置后先 alpha 后 beta，仍查看 alpha，删除他文件的 beta 批注
    let alphaId2 = "";
    let betaId2 = "";
    act(() => {
      useHarnessStore.setState({ inlineComments: [], activeDiffId: "diff-alpha" });
      alphaId2 = addComment("/alpha.md", "KEEP: alpha note must survive");
      betaId2 = addComment("/beta.md", "DELETE: beta note should be removed");
    });
    fireEvent.click(
      within(pane).getByRole("button", {
        name: "删除 /beta.md:1（变更后）的行内批注"
      })
    );
    expect(remainingComments()).toEqual(["/alpha.md — KEEP: alpha note must survive"]);
    expect(useHarnessStore.getState().inlineComments[0]!.id).toBe(alphaId2);
    expect(betaId2).not.toBe(alphaId2);

    // 切换到 beta 文件后分组置顶随之切换；同 target 两条批注按 id 各删各的
    act(() => {
      useHarnessStore.getState().openDiff("diff-beta");
      addComment("/beta.md", "KEEP: beta first note");
      addComment("/beta.md", "DELETE: second beta note");
    });
    groups = Array.from(pane.querySelectorAll("[data-comment-group]"));
    expect(groups.map((g) => g.getAttribute("data-comment-file"))).toEqual([
      "/beta.md",
      "/alpha.md"
    ]);
    expect(groups[0]!.getAttribute("data-comment-group-active")).toBe("true");
    // beta 组两条同 target 批注（aria-label 相同）：点击第二条删除按钮只删第二条
    fireEvent.click(
      within(pane).getAllByRole("button", {
        name: "删除 /beta.md:1（变更后）的行内批注"
      })[1]!
    );
    expect(remainingComments()).toEqual([
      "/alpha.md — KEEP: alpha note must survive",
      "/beta.md — KEEP: beta first note"
    ]);
    fireEvent.click(
      within(pane).getByRole("button", {
        name: "删除 /beta.md:1（变更后）的行内批注"
      })
    );
    expect(remainingComments()).toEqual(["/alpha.md — KEEP: alpha note must survive"]);
    unmount();

    // store 级兜底：removeInlineComment 只认稳定 id，未知 id 不影响任何批注
    useHarnessStore.getState().removeInlineComment("no-such-comment-id");
    expect(remainingComments()).toEqual(["/alpha.md — KEEP: alpha note must survive"]);
  });

  it("DiffReviewerPane 展示真实行号、不强制断词、支持 Enter/Escape 行内批注与 Inline/Split 切换", () => {
    const newFilePatch = [
      "Index: /autopilot-e2e-note.md",
      "===================================================================",
      "--- /autopilot-e2e-note.md\tbefore",
      "+++ /autopilot-e2e-note.md\tafter",
      "@@ -0,0 +1,3 @@",
      "+# Generated Note",
      "+",
      "+Prompt: [write:/autopilot-e2e-note.md] Write sample verification note",
      ""
    ].join("\n");

    const editPatch = [
      "Index: /src/demo.ts",
      "===================================================================",
      "--- /src/demo.ts\tbefore",
      "+++ /src/demo.ts\tafter",
      "@@ -10,3 +10,3 @@",
      " const keep = true;",
      "-const oldName = 'legacy';",
      "+const newName = 'modern';",
      " export { keep };",
      ""
    ].join("\n");

    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-new-1",
          filePath: "/autopilot-e2e-note.md",
          additions: 3,
          deletions: 0,
          patch: newFilePatch,
          timestamp: new Date().toISOString()
        },
        {
          diffId: "diff-edit-2",
          filePath: "/src/demo.ts",
          additions: 1,
          deletions: 1,
          patch: editPatch,
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-new-1",
      inlineComments: []
    });

    render(<DiffReviewerPane />);
    const pane = screen.getByLabelText("Diff 审查");

    // 1. 不得把元数据头作为代码行渲染
    expect(within(pane).queryByText(/Index: \/autopilot-e2e-note\.md/)).toBeNull();
    expect(within(pane).queryByText(/===+/)).toBeNull();
    expect(within(pane).queryByText(/--- \/autopilot-e2e-note\.md/)).toBeNull();

    // 2. Hunk 头独立渲染且不可作为代码行批注
    const hunkHeader = pane.querySelector("[data-diff-hunk-header]")!;
    expect(hunkHeader).toBeTruthy();
    expect(hunkHeader.textContent).toContain("@@ -0,0 +1,3 @@");
    fireEvent.click(hunkHeader);
    expect(within(pane).queryByPlaceholderText(/Inline comment on line/)).toBeNull();

    // 3. 真实行号必须为 1, 2, 3（不出现 4..9），且代码行禁用 break-all
    const codeRows = Array.from(pane.querySelectorAll("[data-diff-line-kind]"));
    expect(codeRows).toHaveLength(3);
    expect(codeRows.map((el) => el.getAttribute("data-new-line"))).toEqual(["1", "2", "3"]);
    const codeSpans = Array.from(pane.querySelectorAll("[data-diff-code]"));
    for (const span of codeSpans) {
      expect(span.className).toContain("whitespace-pre");
      expect(span.className).not.toContain("break-all");
    }

    // 4. 点击第 1 行并按 Escape 取消，不产生批注
    fireEvent.click(codeRows[0]!);
    const inputEsc = within(pane).getByPlaceholderText("添加第 1 行的批注...");
    fireEvent.change(inputEsc, { target: { value: "Draft comment" } });
    fireEvent.keyDown(inputEsc, { key: "Escape" });
    expect(within(pane).queryByPlaceholderText("添加第 1 行的批注...")).toBeNull();
    expect(useHarnessStore.getState().inlineComments).toHaveLength(0);

    // 5. 再次点击第 1 行并按 Enter 提交批注，目标行号必须为 1 + side: "after"
    fireEvent.click(codeRows[0]!);
    const inputEnter = within(pane).getByPlaceholderText("添加第 1 行的批注...");
    fireEvent.change(inputEnter, { target: { value: "Verify heading format" } });
    fireEvent.keyDown(inputEnter, { key: "Enter" });
    expect(useHarnessStore.getState().inlineComments).toEqual([
      expect.objectContaining({
        filePath: "/autopilot-e2e-note.md",
        line: 1,
        side: "after",
        comment: "Verify heading format"
      })
    ]);

    // 6. 切换到 /src/demo.ts 并切到 Split 并排视图，分别验证删除行 (oldLine: 11, side: before) 与新增行 (newLine: 11, side: after)
    selectCustomSelectOption(within(pane).getByLabelText("选择变更文件"), "diff-edit-2");
    const splitBtn = within(pane).getByRole("button", { name: "并排" });
    fireEvent.click(splitBtn);
    expect(splitBtn.getAttribute("aria-pressed")).toBe("true");
    expect(pane.querySelector('[data-diff-view="split"]')).toBeTruthy();

    const delCell = pane.querySelector('[data-split-side="left"][data-diff-line-kind="del"]')!;
    const addCell = pane.querySelector('[data-split-side="right"][data-diff-line-kind="add"]')!;
    expect(delCell.getAttribute("data-old-line")).toBe("11");
    expect(addCell.getAttribute("data-new-line")).toBe("11");

    fireEvent.click(delCell);
    const delInput = within(pane).getByPlaceholderText("添加第 11 行的批注...");
    fireEvent.change(delInput, { target: { value: "Keep legacy fallback?" } });
    fireEvent.keyDown(delInput, { key: "Enter" });

    fireEvent.click(addCell);
    const addInput = within(pane).getByPlaceholderText("添加第 11 行的批注...");
    fireEvent.change(addInput, { target: { value: "Export newName" } });
    fireEvent.keyDown(addInput, { key: "Enter" });

    expect(useHarnessStore.getState().inlineComments).toEqual([
      expect.objectContaining({
        filePath: "/autopilot-e2e-note.md",
        line: 1,
        side: "after",
        comment: "Verify heading format"
      }),
      expect.objectContaining({
        filePath: "/src/demo.ts",
        line: 11,
        side: "before",
        comment: "Keep legacy fallback?"
      }),
      expect.objectContaining({
        filePath: "/src/demo.ts",
        line: 11,
        side: "after",
        comment: "Export newName"
      })
    ]);
  });

  it("Inline 与 Split 的长行均保留不可折行内容宽度并可横向滚动到行尾 (#20)", () => {
    const longLineTail = "Write sample verification note with a reachable final character.";
    const longLine = `Prompt: ${"long-line-".repeat(12)}${longLineTail}`;
    expect(longLine.length).toBeGreaterThanOrEqual(120);
    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-long-line",
          filePath: "/long-line.md",
          additions: 1,
          deletions: 0,
          patch: [
            "--- /long-line.md\tbefore",
            "+++ /long-line.md\tafter",
            "@@ -0,0 +1 @@",
            `+${longLine}`,
            ""
          ].join("\n"),
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-long-line"
    });
    render(<DiffReviewerPane />);
    const pane = screen.getByLabelText("Diff 审查");

    // happy-dom 不执行真实布局；以不可折行内容的宽度模拟浏览器 scrollWidth。
    // 这同时校验 Inline 不再以 flex-basis: 0% 裁切代码，Split 保留单元格独立滚动。
    const setScrollableWidth = (container: Element, code: Element, intrinsicCodeWidth: boolean) => {
      expect(code.textContent).toContain(longLineTail);
      expect(code.classList).toContain("whitespace-pre");
      Object.defineProperties(container, {
        clientWidth: { configurable: true, value: 320 },
        scrollWidth: {
          configurable: true,
          get: () => intrinsicCodeWidth && !code.classList.contains("min-w-max")
            ? 320
            : Math.max(320, (code.textContent?.length ?? 0) * 7)
        }
      });
    };

    const inlineContainer = pane.querySelector('[data-diff-view="inline"]')!;
    const inlineCode = inlineContainer.querySelector('[data-diff-line-kind="add"] [data-diff-code]')!;
    expect(inlineCode.classList).toContain("min-w-max");
    expect(inlineCode.classList).toContain("flex-1");
    expect(inlineCode.classList).not.toContain("break-all");
    expect(inlineContainer.classList).toContain("slim-scroll");
    setScrollableWidth(inlineContainer, inlineCode, true);
    expect(inlineContainer.scrollWidth).toBeGreaterThan(inlineContainer.clientWidth);
    inlineContainer.scrollLeft = inlineContainer.scrollWidth - inlineContainer.clientWidth;
    expect(inlineContainer.scrollLeft).toBe(inlineContainer.scrollWidth - inlineContainer.clientWidth);
    expect(inlineContainer.textContent).toContain(longLineTail);
    expect(pane.querySelector('[data-col="new-line"]')?.textContent).toBe("1");

    fireEvent.click(within(pane).getByRole("button", { name: "并排" }));
    const splitCode = pane.querySelector('[data-split-side="right"][data-diff-line-kind="add"] [data-diff-code]')!;
    expect(splitCode.textContent).toContain(longLineTail);
    expect(splitCode.classList).toContain("slim-scroll");
    expect(splitCode.classList).toContain("overflow-x-auto");
    expect(splitCode.classList).toContain("whitespace-pre");
    setScrollableWidth(splitCode, splitCode, false);
    expect(splitCode.scrollWidth).toBeGreaterThan(splitCode.clientWidth);
    splitCode.scrollLeft = splitCode.scrollWidth - splitCode.clientWidth;
    expect(splitCode.scrollLeft).toBe(splitCode.scrollWidth - splitCode.clientWidth);
    expect(splitCode.textContent).toContain(longLineTail);
  });

  it("DiffReviewerPane 独立文件选择器不被批注挤压、带完整路径 title、文案统一英文且 Inline 行号与 Hunk 粘性固定 (#38)", () => {
    const longLineTail = "END_OF_VERY_LONG_DIFF_LINE";
    const longLine = `${"segment_".repeat(20)}${longLineTail}`;
    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-alpha-38",
          filePath: "/autopilot-e2e-note.md",
          additions: 2,
          deletions: 0,
          patch: [
            "--- /autopilot-e2e-note.md\tbefore",
            "+++ /autopilot-e2e-note.md\tafter",
            "@@ -0,0 +1,2 @@",
            "+# Title",
            `+${longLine}`,
            ""
          ].join("\n"),
          timestamp: new Date().toISOString()
        },
        {
          diffId: "diff-beta-38",
          filePath: "/packages/ui/src/components/VeryLongComponentName.tsx",
          additions: 1,
          deletions: 0,
          patch: [
            "--- /packages/ui/src/components/VeryLongComponentName.tsx\tbefore",
            "+++ /packages/ui/src/components/VeryLongComponentName.tsx\tafter",
            "@@ -0,0 +1 @@",
            "+export const ok = true;",
            ""
          ].join("\n"),
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-alpha-38",
      activeSessionStatus: "idle",
      inlineComments: [
        {
          id: "c1",
          filePath: "/autopilot-e2e-note.md",
          line: 1,
          side: "after",
          comment: "First review note"
        },
        {
          id: "c2",
          filePath: "/packages/ui/src/components/VeryLongComponentName.tsx",
          line: 1,
          side: "after",
          comment: "Second review note"
        }
      ]
    });

    const { rerender } = render(<DiffReviewerPane />);
    const pane = screen.getByLabelText("Diff 审查");
    const header = pane.querySelector("header")!;
    const fileSelect = within(header).getByLabelText("选择变更文件") as HTMLButtonElement;
    const submitBtn = within(header).getByTestId("submit-inline-comments");

    // 1. 文件选择器位于独立整行，不与 Submit 按钮并排挤压，且附带完整路径 title tooltip
    expect(fileSelect.getAttribute("title")).toBe("/autopilot-e2e-note.md");
    expect(fileSelect.className).toContain("w-full");
    expect(fileSelect.className).toContain("min-w-[140px]");
    expect(fileSelect.className).not.toContain("max-w-[210px]");
    expect(fileSelect.parentElement?.contains(submitBtn)).toBe(false);

    // 2. 切换文件后 title 同步更新，且面板主界面文案统一为英文
    selectCustomSelectOption(fileSelect, "diff-beta-38");
    expect(fileSelect.getAttribute("title")).toBe("/packages/ui/src/components/VeryLongComponentName.tsx");
    selectCustomSelectOption(fileSelect, "diff-alpha-38");
    expect(pane.textContent).toContain("提交 2 条批注");
    expect(pane.textContent).toContain("当前文件");
    expect(pane.textContent).not.toContain("Wait for turn to finish");
    expect(pane.textContent).not.toContain("Current file");

    useHarnessStore.setState({ activeSessionStatus: "running" });
    rerender(<DiffReviewerPane />);
    expect(within(header).getByTestId("submit-inline-comments").textContent).toContain("回合结束后可提交");
    expect(pane.textContent).not.toContain("Wait for turn to finish");

    // 3. Inline 视图 Hunk 头文字与左侧行号+符号列均具备 sticky left-0 与不透明背景，横滑至行尾不滚出
    const inlineContainer = pane.querySelector('[data-diff-view="inline"]') as HTMLElement;
    const hunkText = pane.querySelector("[data-diff-hunk-header] [data-diff-hunk-text]") as HTMLElement;
    const gutters = Array.from(pane.querySelectorAll("[data-diff-gutter]")) as HTMLElement[];
    expect(hunkText).toBeTruthy();
    expect(hunkText.classList).toContain("sticky");
    expect(hunkText.classList).toContain("left-0");
    expect(hunkText.classList).toContain("bg-sidebar");
    expect(hunkText.style.backgroundColor).toBe("");

    expect(gutters).toHaveLength(2);
    for (const gutter of gutters) {
      expect(gutter.classList).toContain("sticky");
      expect(gutter.classList).toContain("left-0");
      expect(gutter.classList).toContain("z-10");
      expect(gutter.classList).toContain("bg-elevated");
      expect(gutter.style.backgroundColor).toBe("");
      expect(gutter.querySelector('[data-col="old-line"]')).toBeTruthy();
      expect(gutter.querySelector('[data-col="new-line"]')).toBeTruthy();
    }

    Object.defineProperties(inlineContainer, {
      clientWidth: { configurable: true, value: 320 },
      scrollWidth: { configurable: true, value: 1400 }
    });
    inlineContainer.scrollLeft = inlineContainer.scrollWidth - inlineContainer.clientWidth;
    expect(inlineContainer.scrollLeft).toBe(1080);
    expect(gutters[0]!.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      inlineContainer.getBoundingClientRect().left
    );
    expect(hunkText.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      inlineContainer.getBoundingClientRect().left
    );
  });

  it("Diff 批注列表超长正文自动换行展示全文、带完整 title 提示且保留路径/行号/side 与精确删除 (#49)", () => {
    const longComment =
      "Please preserve backward compatibility for callers using legacy options and verify https://example.com/very/long/unbroken/endpoint/segment_without_spaces before submitting END_OF_LONG_REVIEW_COMMENT";
    const secondComment = "Keep original validation guard for empty input payloads";

    useHarnessStore.setState({
      diffs: [
        {
          diffId: "diff-49-a",
          filePath: "/packages/ui/src/components/DiffReviewerPane.tsx",
          additions: 1,
          deletions: 1,
          patch: [
            "--- /packages/ui/src/components/DiffReviewerPane.tsx\tbefore",
            "+++ /packages/ui/src/components/DiffReviewerPane.tsx\tafter",
            "@@ -10,1 +10,1 @@",
            "-const oldMode = true;",
            "+const newMode = true;",
            ""
          ].join("\n"),
          timestamp: new Date().toISOString()
        }
      ],
      activeDiffId: "diff-49-a",
      inlineComments: [
        {
          id: "c-49-long",
          filePath: "/packages/ui/src/components/DiffReviewerPane.tsx",
          line: 10,
          side: "after",
          comment: longComment
        },
        {
          id: "c-49-before",
          filePath: "/packages/ui/src/components/DiffReviewerPane.tsx",
          line: 10,
          side: "before",
          comment: secondComment
        }
      ]
    });

    render(<DiffReviewerPane />);
    const pane = screen.getByLabelText("Diff 审查");
    const list = pane.querySelector("[data-inline-comment-list]") as HTMLElement;
    expect(list).toBeTruthy();
    expect(list.classList).toContain("overflow-y-auto");

    const items = Array.from(list.querySelectorAll("[data-inline-comment-item]")) as HTMLElement[];
    expect(items).toHaveLength(2);

    const firstItem = items[0]!;
    const firstText = firstItem.querySelector("span[data-inline-comment-text]") as HTMLElement;
    expect(firstText).toBeTruthy();
    expect(firstText.textContent).toBe(longComment);
    expect(firstText.textContent).toContain("END_OF_LONG_REVIEW_COMMENT");
    expect(firstText.getAttribute("title")).toBe(longComment);
    expect(firstText.classList).toContain("whitespace-pre-wrap");
    expect(firstText.classList).toContain("break-words");
    expect(firstText.classList).not.toContain("truncate");
    expect(firstText.classList).not.toContain("whitespace-nowrap");
    expect(firstText.style.overflowWrap).toBe("anywhere");
    expect(firstText.parentElement?.classList.contains("truncate")).toBe(false);

    expect(firstItem.textContent).toContain(
      "/packages/ui/src/components/DiffReviewerPane.tsx:10"
    );
    expect(firstItem.textContent).toContain("（变更后）");

    const secondItem = items[1]!;
    const secondText = secondItem.querySelector("span[data-inline-comment-text]") as HTMLElement;
    expect(secondText.textContent).toBe(secondComment);
    expect(secondText.getAttribute("title")).toBe(secondComment);
    expect(secondItem.textContent).toContain("（变更前）");

    fireEvent.click(
      within(list).getByRole("button", {
        name: "删除 /packages/ui/src/components/DiffReviewerPane.tsx:10（变更后）的行内批注"
      })
    );
    expect(useHarnessStore.getState().inlineComments).toEqual([
      expect.objectContaining({
        id: "c-49-before",
        comment: secondComment
      })
    ]);
    expect(
      list.querySelectorAll("[data-inline-comment-item]")
    ).toHaveLength(1);
    expect(list.textContent).toContain(secondComment);
    expect(list.textContent).not.toContain("END_OF_LONG_REVIEW_COMMENT");
  });

  it("收到 diff.recorded / 文件工具完成事件与展开 FileTreePane 时自动刷新 workspaceTree", async () => {
    let serverTree = [
      { name: "README.md", path: "/README.md", kind: "file" as const, size: 64 }
    ];
    const treeSpy = vi.fn(async () => serverTree);
    const fakeClient = {
      call: vi.fn(async (method: string) => {
        if (method === "workspace.tree") return treeSpy();
        return {};
      }),
      subscribe: vi.fn(() => () => {})
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      activeSessionId: "sess-tree-sync",
      lastSeenSeq: 0,
      workspaceTree: serverTree,
      diffs: [],
      messages: [],
      refreshWorkspaceTree: realRefreshTree
    });

    // 1. 收到 diff.recorded 时防抖自动刷新目录树
    serverTree = [
      { name: "README.md", path: "/README.md", kind: "file" as const, size: 64 },
      { name: "autopilot-e2e-note.md", path: "/autopilot-e2e-note.md", kind: "file" as const, size: 92 }
    ];
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: "sess-tree-sync",
        runId: "run-1",
        seq: 1,
        timestamp: new Date().toISOString(),
        event: {
          type: "diff.recorded",
          diff: {
            diffId: "diff-1",
            filePath: "/autopilot-e2e-note.md",
            additions: 3,
            deletions: 0,
            patch: "@@ -0,0 +1,1 @@\n+# Note\n",
            timestamp: new Date().toISOString()
          }
        }
      });
    });

    await waitFor(() => {
      expect(treeSpy).toHaveBeenCalledTimes(1);
      expect(
        useHarnessStore.getState().workspaceTree.some((n) => n.name === "autopilot-e2e-note.md")
      ).toBe(true);
    });

    // 2. 收到非错误 write_file tool.completed 事件也自动防抖同步刷新
    serverTree = [
      ...serverTree,
      { name: "extra-note.md", path: "/extra-note.md", kind: "file" as const, size: 12 }
    ];
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: "sess-tree-sync",
        runId: "run-1",
        seq: 2,
        timestamp: new Date().toISOString(),
        event: {
          type: "tool.completed",
          toolCallId: "tc-1",
          toolName: "write_file",
          result: "ok",
          durationMs: 12,
          isError: false
        }
      });
    });

    await waitFor(() => {
      expect(treeSpy).toHaveBeenCalledTimes(2);
      expect(
        useHarnessStore.getState().workspaceTree.some((n) => n.name === "extra-note.md")
      ).toBe(true);
    });

    // 3. FileTreePane 首次打开挂载时主动拉取最新目录树
    serverTree = [
      ...serverTree,
      { name: "opened-sync.md", path: "/opened-sync.md", kind: "file" as const, size: 16 }
    ];
    render(<FileTreePane />);
    await waitFor(() => {
      expect(screen.getByText("opened-sync.md")).toBeTruthy();
    });
  });

  it("renders consistent allocated/active context budget metrics, ring gauge tooltip, and empty asset inventory feedback", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      rightInspectorOpen: true,
      sessions: [
        {
          id: "sess-ctx-consistency",
          title: "Context Consistency",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-ctx-consistency",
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
          { key: "messages", label: "Messages", tokens: 142, percent: 0.01, color: "#C96442" },
          { key: "mcp_tools", label: "MCP tools", tokens: 0, percent: 0, color: "#5A8F7B" },
          { key: "system_tools", label: "System tools", tokens: 60, percent: 0.01, color: "#4F7CAC" },
          { key: "system_prompt", label: "System prompt", tokens: 203, percent: 0.02, color: "#8E7CC3" },
          { key: "skills", label: "Skills", tokens: 0, percent: 0, color: "#D19A45" },
          { key: "memory_files", label: "Memory files", tokens: 0, percent: 0, color: "#7C8B99" },
          { key: "autocompact_buffer", label: "自动压缩预留", tokens: 150_000, percent: 15, color: "#A89F91" },
          { key: "free_space", label: "Free space", tokens: 849_595, percent: 85, color: "#E4E1D8" }
        ],
        mcpToolsList: [],
        memoryFilesList: [],
        skillsList: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 顶部汇总、子摘要、堆叠进度条与 Composer 环形指示器口径一致（上下文板块默认折叠，展开后展示明细）
    expect(screen.getByTestId("context-allocated-summary").textContent).toBe("已分配 15%");
    const contextToggle = screen.getByTestId("inspector-context-toggle");
    expect(contextToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("context-sub-summary")).toBeNull();
    fireEvent.click(contextToggle);
    expect(contextToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("context-sub-summary").textContent).toContain("已用 405 (<0.1%)");
    expect(screen.getByTestId("context-sub-summary").textContent).toContain("预留 150k (15%)");

    const messagesRow = document.querySelector('[data-context-row="messages"]');
    expect(messagesRow?.textContent).toContain("<0.1%");
    const freeRow = document.querySelector('[data-context-row="free_space"]');
    expect(freeRow?.textContent).toContain("85%");

    const bufferSeg = document.querySelector('[data-context-segment="autocompact_buffer"]') as HTMLElement | null;
    expect(bufferSeg).toBeTruthy();
    expect(bufferSeg?.className).toContain("bg-ctx-buffer");
    expect(parseFloat(bufferSeg?.style.width ?? "")).toBeCloseTo(15, 5);
    const messagesSeg = document.querySelector('[data-context-segment="messages"]') as HTMLElement | null;
    expect(messagesSeg?.className).toContain("bg-ctx-messages");
    const promptSeg = document.querySelector('[data-context-segment="system_prompt"]') as HTMLElement | null;
    expect(promptSeg?.className).toContain("bg-ctx-prompt");
    expect(
      [...document.querySelectorAll("[data-context-segment]")].map((el) => el.getAttribute("data-context-segment"))
    ).toEqual(["messages", "system_prompt", "system_tools", "autocompact_buffer"]);
    expect(
      [...document.querySelectorAll("[data-context-row]")].map((el) => el.getAttribute("data-context-row"))
    ).toEqual([
      "messages",
      "system_prompt",
      "skills",
      "system_tools",
      "mcp_tools",
      "memory_files",
      "autocompact_buffer",
      "free_space"
    ]);

    const ringGauge = screen.getByTestId("context-ring-gauge");
    expect(ringGauge.getAttribute("data-allocated-percent")).toBe("15");
    expect(ringGauge.getAttribute("aria-label")).toContain("已分配 15%");
    expect(ringGauge.getAttribute("aria-label")).toContain("活跃已用 405（<0.1%）");

    // 2. 空资产清单按钮带 aria-expanded，点击后展示清晰的空态指引
    const mcpBtn = screen.getByRole("button", { name: /MCP 工具/ });
    const memBtn = screen.getByRole("button", { name: /记忆文件/ });
    const skillsBtn = screen.getByRole("button", { name: /Skills/i });

    expect(mcpBtn.getAttribute("aria-expanded")).toBe("false");
    expect(memBtn.getAttribute("aria-expanded")).toBe("false");
    expect(skillsBtn.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(mcpBtn);
    fireEvent.click(memBtn);
    fireEvent.click(skillsBtn);

    expect(mcpBtn.getAttribute("aria-expanded")).toBe("true");
    expect(memBtn.getAttribute("aria-expanded")).toBe("true");
    expect(skillsBtn.getAttribute("aria-expanded")).toBe("true");

    expect(screen.getByText(/暂无已激活的 MCP 工具/)).toBeTruthy();
    const memoryPanel = document.getElementById("context-assets-memory")!;
    const skillsPanel = document.getElementById("context-assets-skills")!;
    expect(within(memoryPanel).getByText("暂未加载记忆文件")).toBeTruthy();
    expect(within(memoryPanel).getByRole("button", { name: "打开自定义设置" })).toBeTruthy();
    expect(memoryPanel.textContent).not.toContain("AGENTS.md");
    expect(memoryPanel.textContent).not.toContain(".tracking-harness/MEMORY.md");
    expect(within(skillsPanel).getByText("暂未加载 Skills")).toBeTruthy();
    expect(within(skillsPanel).getByRole("button", { name: "打开自定义设置" })).toBeTruthy();
    expect(skillsPanel.textContent).not.toContain(".tracking-harness/skills/");
    expect(skillsPanel.textContent).not.toContain(".agents/skills/");
    expect(skillsPanel.textContent).not.toContain("~/.agents/skills/");
  });
});

describe("packages/ui 冷启动去重与空会话欢迎引导 (#13)", () => {
  const realClient = useHarnessStore.getState().client;

  afterEach(() => {
    cleanup();
    localStorage.clear();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      connected: false,
      connectionError: null,
      sessions: [],
      sessionGroups: [],
      activeSessionId: null,
      openPanels: [],
      messages: [],
      settings: null,
      settingsModalOpen: false,
      pendingComposerInsertion: null
    });
    vi.restoreAllMocks();
  });

  it("React.StrictMode 双重挂载与尾部斜杠 URL 并发 init 仅创建 1 条初始会话", async () => {
    const now = new Date().toISOString();
    const dbSessions: SessionSummary[] = [];
    let createCalls = 0;

    vi.spyOn(HarnessRpcClient.prototype, "call").mockImplementation((async (
      method: string,
      params?: Record<string, unknown>
    ) => {
      // 模拟真实网络延迟，确保 StrictMode 第二次挂载时首个 init 仍在飞行中
      await Promise.resolve();
      if (method === "session.list") return [...dbSessions];
      if (method === "sessionGroup.list") return [];
      if (method === "session.create") {
        createCalls += 1;
        const created: SessionSummary = {
          id: `sess-strict-${createCalls}`,
          title: "New conversation",
          status: "idle",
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
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          activeGatewayId: "local-daemon",
          gateways: []
        };
      }
      if (method === "workspace.env") {
        return {
          hostLabel: "本机",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["/repo"],
          activeRoot: "/repo",
          vncAvailable: false
        };
      }
      return [];
    }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    useHarnessStore.setState({ init: REAL_INIT, sessions: [], activeSessionId: null });
    const bridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      defaultServerUrl: "http://127.0.0.1:19997"
    });

    render(
      <React.StrictMode>
        <WorkbenchLayout platformBridge={bridge} />
      </React.StrictMode>
    );

    await waitFor(() => {
      expect(useHarnessStore.getState().connected).toBe(true);
    });

    expect(createCalls).toBe(0);
    expect(useHarnessStore.getState().activeSessionId).toBeNull();
    expect(useHarnessStore.getState().sessions).toHaveLength(0);
    const sidebar = screen.getByLabelText("左侧导航栏");
    expect(sidebar.querySelectorAll("[data-session-id]")).toHaveLength(0);
    expect(within(sidebar).getByText("暂无对话记录")).toBeTruthy();

    // 并发调用仅尾部斜杠差异的相同地址也应复用同一初始化请求
    await Promise.all([
      useHarnessStore.getState().init("http://127.0.0.1:19997"),
      useHarnessStore.getState().init("http://127.0.0.1:19997/")
    ]);
    expect(createCalls).toBe(0);

    // 仅在发送消息后才创建 1 条对话记录
    await act(async () => {
      await useHarnessStore.getState().sendMessage("Start first message");
    });
    expect(createCalls).toBe(1);
    expect(useHarnessStore.getState().activeSessionId).toBe("sess-strict-1");
    expect(sidebar.querySelectorAll("[data-session-id]")).toHaveLength(1);
  });

  it("空会话欢迎页展示快捷提示卡片与无模型温和引导，点击可填入输入框并打开 Settings", async () => {
    const emptySettings: HarnessSettings = {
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

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      openPanels: [],
      settings: emptySettings,
      settingsModalOpen: false,
      sessions: [
        {
          id: "sess-welcome-1",
          title: "New conversation",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-welcome-1",
      messages: []
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 未配置模型时展示温和引导，点击一步直达 Settings
    expect(screen.getByText("暂未配置可用模型")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("region", { name: "模型配置引导" })).getByRole("button", { name: "前往设置配置模型" }));
    expect(useHarnessStore.getState().settingsModalOpen).toBe(true);
    expect(screen.getByRole("dialog", { name: "设置" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useHarnessStore.getState().settingsModalOpen).toBe(false);

    // 2. 欢迎页已精简：不再渲染 4 个示例问题快捷卡片
    expect(document.querySelectorAll("button[data-starter-prompt]").length).toBe(0);
    expect(screen.queryByRole("button", { name: /梳理仓库架构/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /审查本地 Git 变更/ })).toBeNull();

    // 3. 配置并启用模型后，无模型引导自动消失
    act(() => {
      useHarnessStore.setState({
        settings: {
          ...emptySettings,
          activeModelId: "p1::mock-echo-agent",
          providers: [
            { id: "p1", name: "Mock", type: "mock", enabled: true }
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
          ]
        }
      });
    });

    expect(screen.queryByText("暂未配置可用模型")).toBeNull();
    expect(document.querySelectorAll("button[data-starter-prompt]").length).toBe(0);
  });

  it("无关滚动容器（如主聊天区切换会话重置 scrollTop）不会误关侧边栏右键菜单，滚动锚点祖先容器时正常关闭", async () => {
    const now = new Date().toISOString();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      openPanels: [],
      sessions: [
        {
          id: "sess-ctx-scroll-1",
          title: "Scroll Isolation Session",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-ctx-scroll-1",
      messages: []
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const sidebar = screen.getByLabelText("左侧导航栏");
    const row = sidebar.querySelector('[data-session-id="sess-ctx-scroll-1"]') as HTMLElement;
    expect(row).toBeTruthy();

    // 右键左侧会话行打开中文上下文菜单
    fireEvent.contextMenu(row, { clientX: 80, clientY: 160 });
    expect(screen.getByRole("menu", { name: "上下文菜单" })).toBeTruthy();

    // 模拟主工作区聊天视口因切换会话或流式输出触发 scroll，不应关闭侧边栏右键菜单
    const chatViewport = document.querySelector("main .slim-scroll") as HTMLElement;
    expect(chatViewport).toBeTruthy();
    fireEvent.scroll(chatViewport);
    expect(screen.getByRole("menu", { name: "上下文菜单" })).toBeTruthy();

    // 滚动左侧边栏自身（菜单锚点的祖先滚动容器）时应自动关闭菜单
    const sidebarScroll = sidebar.querySelector(".slim-scroll") as HTMLElement;
    expect(sidebarScroll).toBeTruthy();
    fireEvent.scroll(sidebarScroll);
    expect(screen.queryByRole("menu", { name: "上下文菜单" })).toBeNull();
  });

  it("并发乱序返回的旧 selectSession 不会覆盖后发起的新会话选择", async () => {
    const now = new Date().toISOString();
    const s1: SessionSummary = {
      id: "sess-slow",
      title: "Slow Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const s2: SessionSummary = {
      id: "sess-fast",
      title: "Fast Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };

    let resolveSlow!: (val: unknown) => void;
    const slowPromise = new Promise((resolve) => {
      resolveSlow = resolve;
    });

    const mockClient = {
      call: vi.fn((method: string, params?: Record<string, unknown>) => {
        if (method === "session.get" && params?.sessionId === "sess-slow") {
          return slowPromise;
        }
        if (method === "session.get" && params?.sessionId === "sess-fast") {
          return Promise.resolve({
            session: s2,
            events: [],
            todos: [],
            diffs: [],
            artifacts: []
          });
        }
        return Promise.resolve({});
      }),
      subscribe: vi.fn(() => vi.fn())
    };

    useHarnessStore.setState({
      client: mockClient as never,
      sessions: [s1, s2],
      activeSessionId: null
    });

    const pSlow = useHarnessStore.getState().selectSession("sess-slow", true);
    const pFast = useHarnessStore.getState().selectSession("sess-fast", true);
    await pFast;

    expect(useHarnessStore.getState().activeSessionId).toBe("sess-fast");
    expect(mockClient.subscribe).toHaveBeenCalledTimes(1);
    expect(mockClient.subscribe).toHaveBeenLastCalledWith("sess-fast", 0, expect.any(Function));

    // 旧请求后到达时必须被丢弃，不能覆写 activeSessionId 或重复订阅
    resolveSlow({
      session: s1,
      events: [],
      todos: [],
      diffs: [],
      artifacts: []
    });
    await pSlow;

    expect(useHarnessStore.getState().activeSessionId).toBe("sess-fast");
    expect(mockClient.subscribe).toHaveBeenCalledTimes(1);
  });
});

describe("packages/ui 对话代码块与 Verbose 工具参数长行可见横滑（Issue #21）", () => {
  // 与 Issue #21 截图一致的单行超长工具 JSON：结尾必须能读到 "structure" 剩余部分与闭合结构
  const LONG_LINE = `Updated todo list to ${JSON.stringify([
    { content: "Inspect workspace structure", status: "completed" },
    { content: "Prepare summary artifact", status: "in_progress" }
  ])}`;
  const LONG_LINE_TAIL = 'workspace structure","status":"completed"}';

  const realInit = useHarnessStore.getState().init;

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useHarnessStore.setState({
      init: realInit,
      messages: [],
      pendingInterrupt: null,
      viewDensity: "normal",
      activeSessionStatus: "idle"
    });
  });

  /**
   * happy-dom 不做真实排版，scrollWidth/clientWidth 恒为 0。
   * 这里按 Issue 验收标准在 320px 容器上模拟排版结果：不折行的长行内容宽 1600px。
   * 断言仍走真实 DOM 的 className / overflow / textContent / scrollLeft 通路。
   */
  const stubViewportMetrics = (pre: HTMLElement) => {
    vi.spyOn(pre, "scrollWidth", "get").mockReturnValue(1600);
    vi.spyOn(pre, "clientWidth", "get").mockReturnValue(320);
  };

  const renderNarrowCodeBlock = (compact = false) => {
    useHarnessStore.setState({ init: vi.fn(async () => {}) });
    const { container } = render(
      <div style={{ width: 320 }}>
        <CodeBlock code={LONG_LINE} language="json" compact={compact} />
      </div>
    );
    const pre = container.querySelector("pre");
    expect(pre).toBeTruthy();
    return pre as HTMLPreElement;
  };

  /** 未换行分支的公共断言：slim-scroll + 可横滑 + 行尾完整保留在 DOM 中 */
  const expectScrollableLongLine = (pre: HTMLPreElement) => {
    expect(pre.className).toContain("slim-scroll");
    expect(pre.className).toMatch(/overflow-(x-)?auto/);
    expect(getComputedStyle(pre).overflowX).not.toBe("hidden");
    expect(getComputedStyle(pre).whiteSpace).not.toMatch(/pre-wrap|normal/);
    // 全文（含行尾子串与闭合结构）必须完整存在，而不是被截断渲染
    expect(pre.textContent).toContain(LONG_LINE_TAIL);
    expect(pre.textContent?.endsWith("]")).toBe(true);

    stubViewportMetrics(pre);
    expect(pre.scrollWidth).toBeGreaterThan(pre.clientWidth);
    // scrollLeft 可以滚到行尾
    pre.scrollLeft = pre.scrollWidth - pre.clientWidth;
    expect(pre.scrollLeft).toBe(1280);
    pre.scrollLeft = 0;
  };

  it("对话代码块（Result summary）长行挂 slim-scroll 且可滚到行尾", () => {
    expectScrollableLongLine(renderNarrowCodeBlock());
  });

  it("compact 代码块同样保留可见横滑", () => {
    expectScrollableLongLine(renderNarrowCodeBlock(true));
  });

  it("MarkdownContent 围栏代码块（工具结果 Result summary）同样可横滑读全", () => {
    useHarnessStore.setState({ init: vi.fn(async () => {}) });
    const { container } = render(
      <div style={{ width: 320 }}>
        <MarkdownContent content={`Completed step using tool \`write_todos\`.\n\nResult summary:\n\`\`\`\n${LONG_LINE}\n\`\`\``} />
      </div>
    );
    const pre = container.querySelector("pre");
    expect(pre).toBeTruthy();
    expectScrollableLongLine(pre as HTMLPreElement);
  });

  const renderVerboseToolCapsule = () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      viewDensity: "verbose",
      activeSessionStatus: "idle",
      pendingInterrupt: null,
      messages: [
        {
          id: "msg-longline-1",
          role: "assistant",
          text: "Completed step using tool `write_file`.",
          toolCalls: [
            {
              toolCallId: "tc-longline-1",
              toolName: "write_file",
              args: {
                file_path: "/autopilot/notes.md",
                content: `Prompt: [write:/autopilot/notes.md] ${"x".repeat(220)}`
              },
              category: "editing",
              result: LONG_LINE,
              status: "complete"
            }
          ],
          diffs: [],
          artifacts: [],
          createdAt: new Date().toISOString()
        }
      ]
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);
    // 工具胶囊头部的名称是 span.font-code（正文里同名 inline code 不匹配 span 选择器）
    const label = Array.from(container.querySelectorAll("span.font-code")).find(
      (el) => el.textContent === "write_file"
    );
    expect(label).toBeTruthy();
    return label!.closest("div.my-1\\.5") as HTMLElement;
  };

  it("Verbose 工具参数与结果 <pre> 均挂 slim-scroll 且可滚到行尾", () => {
    const capsule = renderVerboseToolCapsule();
    expect(capsule).toBeTruthy();
    const pres = Array.from(capsule.querySelectorAll("pre"));
    // Verbose 展开后应有参数与结果两个 <pre>
    expect(pres).toHaveLength(2);
    for (const pre of pres) {
      expect(pre.className).toContain("slim-scroll");
      expect(getComputedStyle(pre).overflowX).not.toBe("hidden");
      stubViewportMetrics(pre);
      expect(pre.scrollWidth).toBeGreaterThan(pre.clientWidth);
      pre.scrollLeft = pre.scrollWidth - pre.clientWidth;
      expect(pre.scrollLeft).toBe(1280);
      pre.scrollLeft = 0;
    }
    // 结果行尾（structure 剩余部分与闭合结构）完整保留
    expect(pres[1]!.textContent).toContain(LONG_LINE_TAIL);
  });

  it("审批卡片参数 <pre> 同样保留可见横滑", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      viewDensity: "normal",
      messages: [],
      pendingInterrupt: {
        kind: "approval",
        interruptId: "int-longline-1",
        toolName: "execute",
        args: { command: LONG_LINE },
        description: "Run long command"
      }
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    render(<PendingInterruptCard platformBridge={bridge} />);
    const pre = document.querySelector("pre");
    expect(pre).toBeTruthy();
    expect(pre!.className).toContain("slim-scroll");
    stubViewportMetrics(pre as HTMLPreElement);
    expect((pre as HTMLPreElement).scrollWidth).toBeGreaterThan((pre as HTMLPreElement).clientWidth);
  });
});

describe("packages/ui 模态弹窗 aria-modal、初始焦点、Tab 焦点圈定与关闭归还 (#25)", () => {
  const setupWorkbench = () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      openPanels: [],
      sideChatOpen: false,
      searchModalOpen: false,
      customizeModalOpen: false,
      routinesModalOpen: false,
      settingsModalOpen: false,
      routines: [],
      skills: [],
      memories: [],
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
      sessions: [
        {
          id: "sess-modal-1",
          title: "Modal Focus Trap Session",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-modal-1",
      messages: []
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    return render(<WorkbenchLayout platformBridge={bridge} />);
  };

  it("Search / Customize / Routines / Settings 均声明 aria-modal=true、打开移入初始焦点、隔离背景并在关闭后归还焦点", () => {
    const { container } = setupWorkbench();

    const cases: Array<{
      getTrigger: () => HTMLElement;
      dialogName: string;
      checkInitialFocus: (dialog: HTMLElement) => void;
    }> = [
      {
        getTrigger: () => screen.getByRole("button", { name: "搜索" }),
        dialogName: "搜索对话",
        checkInitialFocus: (dialog) => {
          expect(document.activeElement).toBe(
            within(dialog).getByPlaceholderText(
              "搜索对话标题、消息内容、工具输出或产物..."
            )
          );
        }
      },
      {
        getTrigger: () => screen.getByRole("button", { name: "自定义" }),
        dialogName: "自定义指令、Skills 与记忆",
        checkInitialFocus: (dialog) => {
          expect(document.activeElement).toBe(
            within(dialog).getByPlaceholderText(/定义编码规范/)
          );
        }
      },
      {
        getTrigger: () => screen.getByRole("button", { name: "例行任务" }),
        dialogName: "后台例行任务与自动化",
        checkInitialFocus: (dialog) => {
          expect(document.activeElement).toBe(within(dialog).getByLabelText("例行任务名称"));
        }
      },
      {
        getTrigger: () => screen.getByTitle("设置"),
        dialogName: "设置",
        checkInitialFocus: (dialog) => {
          expect(document.activeElement).toBe(within(dialog).getByLabelText("搜索设置"));
        }
      }
    ];

    for (const c of cases) {
      const trigger = c.getTrigger();
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      fireEvent.click(trigger);

      const dialog = screen.getByRole("dialog", { name: c.dialogName });
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(trigger);
      c.checkInitialFocus(dialog);

      // 背景工作台容器必须被 inert + aria-hidden 隔离
      expect(container.hasAttribute("inert")).toBe(true);
      expect(container.getAttribute("aria-hidden")).toBe("true");

      // Esc 关闭后恢复背景可交互性，并将焦点归还触发按钮
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: c.dialogName })).toBeNull();
      expect(container.hasAttribute("inert")).toBe(false);
      expect(container.getAttribute("aria-hidden")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    }
  });

  it("Routines 弹窗圈定 Tab / Shift+Tab 循环并拦截 focusin 逃逸，右键菜单仍保持可交互", () => {
    const { container } = setupWorkbench();
    const routinesBtn = screen.getByRole("button", { name: "例行任务" });
    routinesBtn.focus();
    fireEvent.click(routinesBtn);

    const dialog = screen.getByRole("dialog", { name: "后台例行任务与自动化" });
    const closeBtn = within(dialog).getByRole("button", { name: "关闭弹窗" });
    const routineNameInput = within(dialog).getByLabelText("例行任务名称");
    const addRoutineBtn = within(dialog).getByRole("button", { name: "添加例行任务" });

    expect(document.activeElement).toBe(routineNameInput);

    // 首控件（header 关闭按钮）按 Shift+Tab 回绕到尾控件（Add Routine）
    closeBtn.focus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(addRoutineBtn);

    // 尾控件按 Tab 回绕到首控件（Close modal），连续循环不逃逸
    for (let i = 0; i < 6; i++) {
      fireEvent.keyDown(window, { key: "Tab" });
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(closeBtn);

      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(addRoutineBtn);
    }

    // 即使外部尝试 focusin 到背景按钮，也必须被立刻拉回 dialog 内
    const browserToggle = container.querySelector(
      'button[title="打开/关闭内置浏览器 / noVNC"]'
    ) as HTMLElement;
    expect(browserToggle).toBeTruthy();
    fireEvent.focusIn(browserToggle);
    expect(dialog.contains(document.activeElement)).toBe(true);

    // 弹窗内打开右键菜单不应被标记为 inert
    fireEvent.contextMenu(routineNameInput, { clientX: 200, clientY: 200 });
    const menu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(menu.closest("[inert]")).toBeNull();
    // 先按 Esc 关闭右键菜单，弹窗仍保持打开；再按 Esc 才关闭弹窗
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("dialog", { name: "后台例行任务与自动化" })).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(routinesBtn);
  });

  it("LeftSidebar 删除确认弹窗在 StrictMode 下保留确认按钮 autoFocus 并隔离背景侧栏", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-del-focus",
          title: "Delete Focus Guard",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-del-focus",
      sessionGroups: [],
      settings: null
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(
      <React.StrictMode>
        <WorkbenchLayout platformBridge={bridge} />
      </React.StrictMode>
    );

    const sidebar = screen.getByLabelText("左侧导航栏");
    const sessionRowBtn = within(sidebar).getByRole("button", { name: "Delete Focus Guard" });
    sessionRowBtn.focus();
    // 使用键盘快捷键 d 触发删除确认弹窗
    fireEvent.keyDown(sessionRowBtn, { key: "d" });

    const delDialog = screen.getByRole("dialog", { name: "删除对话" });
    expect(delDialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(within(delDialog).getByRole("button", { name: "确认删除" }));
    expect(container.hasAttribute("inert")).toBe(true);

    // 取消关闭后焦点归还原会话行按钮
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "删除对话" })).toBeNull();
    expect(container.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(sessionRowBtn);
  });
});

describe("packages/ui BuiltInBrowserPane 可访问性、sandbox 隔离与 noVNC 接管 (#27)", () => {
  afterEach(() => {
    useHarnessStore.setState({
      pendingInterrupt: null,
      openPanels: [],
      environment: null,
      theme: "light",
      artifacts: [],
      activeArtifactId: null
    });
  });

  it("关闭按钮与地址栏具备可访问名称，iframe sandbox 默认去除 allow-same-origin 并拦截伪协议", () => {
    useHarnessStore.setState({
      pendingInterrupt: null,
      openPanels: ["browser"],
      environment: null,
      theme: "light"
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<BuiltInBrowserPane platformBridge={bridge} />);

    const closeBtn = screen.getByRole("button", { name: "关闭内置浏览器" });
    expect(closeBtn.getAttribute("title")).toBe("关闭内置浏览器");

    const addressInput = screen.getByLabelText("浏览器地址") as HTMLInputElement;
    expect(addressInput.type).toBe("url");
    expect(addressInput.value).toBe("");

    // 默认空态不预先挂载 iframe，避免无条件请求外网
    expect(screen.queryByTitle("内置浏览器")).toBeNull();

    // 面板内所有按钮必须有可访问名称或文本
    const unlabeledButtons = Array.from(container.querySelectorAll("button")).filter((btn) => {
      const text = (btn.textContent || "").trim();
      const aria = (btn.getAttribute("aria-label") || "").trim();
      const title = (btn.getAttribute("title") || "").trim();
      return !text && !aria && !title;
    });
    expect(unlabeledButtons).toHaveLength(0);

    // 提交同源或合法 HTTP 地址可挂载并更新 iframe src，且 sandbox 仍保持严格隔离
    fireEvent.change(addressInput, { target: { value: "http://127.0.0.1:17723/preview" } });
    fireEvent.click(screen.getByRole("button", { name: "前往" }));
    const iframe = screen.getByTitle("内置浏览器") as HTMLIFrameElement;
    const sandboxTokens = (iframe.getAttribute("sandbox") || "").split(/\s+/).filter(Boolean);
    expect(sandboxTokens).toContain("allow-scripts");
    expect(sandboxTokens).toContain("allow-forms");
    expect(sandboxTokens).not.toContain("allow-same-origin");
    expect(iframe.getAttribute("src")).toBe("http://127.0.0.1:17723/preview");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");

    // 提交 javascript: 等不安全伪协议应被拦截，不更新 iframe src
    fireEvent.change(addressInput, { target: { value: "javascript:alert(1)" } });
    fireEvent.submit(addressInput.closest("form")!);
    expect(screen.getByRole("alert").textContent).toContain("http:// 或 https://");
    expect(iframe.getAttribute("src")).toBe("http://127.0.0.1:17723/preview");

    // 点击关闭按钮应关闭 browser 面板
    fireEvent.click(closeBtn);
    expect(useHarnessStore.getState().openPanels).not.toContain("browser");
  });

  it("通过 role 查询可命中关闭按钮与地址栏，且显式 label 与错误校验属性关联完整 (#42)", () => {
    useHarnessStore.setState({
      pendingInterrupt: null,
      openPanels: ["browser"],
      environment: null,
      theme: "light"
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<BuiltInBrowserPane platformBridge={bridge} />);

    const closeBtn = screen.getByRole("button", { name: /关闭内置浏览器/ });
    expect(closeBtn.getAttribute("aria-label")).toBe("关闭内置浏览器");
    expect(closeBtn.getAttribute("title")).toBe("关闭内置浏览器");

    const navForm = screen.getByRole("form", { name: "浏览器导航栏" });
    expect(navForm).toBeTruthy();

    const addressInput = screen.getByRole("textbox", { name: /浏览器地址/ }) as HTMLInputElement;
    expect(addressInput.type).toBe("url");
    expect(addressInput.id).toBeTruthy();
    expect(addressInput.getAttribute("aria-label")).toBe("浏览器地址");
    expect(addressInput.getAttribute("aria-invalid")).toBe("false");
    expect(addressInput.getAttribute("aria-describedby")).toBeNull();

    const linkedLabel = container.querySelector(`label[for="${addressInput.id}"]`);
    expect(linkedLabel?.textContent?.trim()).toBe("浏览器地址");

    // 非法地址提交后应通过 aria-invalid 与 aria-describedby 关联错误提示
    fireEvent.change(addressInput, { target: { value: "not-a-url" } });
    fireEvent.click(screen.getByRole("button", { name: "前往" }));
    const alert = screen.getByRole("alert");
    expect(alert.id).toBeTruthy();
    expect(addressInput.getAttribute("aria-invalid")).toBe("true");
    expect(addressInput.getAttribute("aria-describedby")).toBe(alert.id);

    // 重新输入后自动清除错误状态关联
    fireEvent.change(addressInput, { target: { value: "https://example.com" } });
    expect(addressInput.getAttribute("aria-invalid")).toBe("false");
    expect(addressInput.getAttribute("aria-describedby")).toBeNull();

    fireEvent.click(closeBtn);
    expect(useHarnessStore.getState().openPanels).not.toContain("browser");
  });

  it("空态默认不发起外网请求，支持快捷本地预览、刷新与返回空态，且双主题无 bg-white 硬编码 (#59)", () => {
    useHarnessStore.setState({
      pendingInterrupt: null,
      openPanels: ["browser"],
      environment: null,
      theme: "dark"
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<BuiltInBrowserPane platformBridge={bridge} />);

    // 1. 面板内任何元素都不应硬编码 bg-white，视口容器跟随 bg-canvas 与 dark colorScheme
    expect(container.querySelector(".bg-white")).toBeNull();
    const viewport = screen.getByTestId("browser-viewport-container");
    expect(viewport.classList).toContain("bg-canvas");
    expect(viewport.style.backgroundColor).toBe("");
    expect(viewport.style.colorScheme).toBe("dark");

    // 2. 空态默认不向 example.com 发起请求，且刷新/返回空态按钮带可访问标签并处于禁用态
    const emptyStateEl = screen.getByTestId("browser-empty-state");
    expect(emptyStateEl).toBeTruthy();
    expect(emptyStateEl.textContent).not.toContain("在上方地址栏输入");
    expect(emptyStateEl.textContent).not.toContain("隔离沙箱预览");
    expect(emptyStateEl.textContent).not.toContain("已保护宿主会话与 Cookie");
    expect(screen.queryByTitle("内置浏览器")).toBeNull();
    expect(container.querySelector('iframe[src*="example.com"]')).toBeNull();

    const reloadBtn = screen.getByRole("button", { name: "刷新页面" }) as HTMLButtonElement;
    const clearBtn = screen.getByRole("button", { name: "返回起始页" }) as HTMLButtonElement;
    expect(reloadBtn.getAttribute("title")).toBe("刷新页面");
    expect(clearBtn.getAttribute("title")).toBe("返回起始页");
    expect(reloadBtn.disabled).toBe(true);
    expect(clearBtn.disabled).toBe(true);

    // 3. 点击空态本地预览示例提示加载对应 iframe 并激活刷新与清除控制
    const presetBtn = container.querySelector(
      'button[data-browser-preset="http://127.0.0.1:3000"]'
    ) as HTMLButtonElement;
    expect(presetBtn).toBeTruthy();
    fireEvent.click(presetBtn);

    const addressInput = screen.getByLabelText("浏览器地址") as HTMLInputElement;
    expect(addressInput.value).toBe("http://127.0.0.1:3000");
    expect(reloadBtn.disabled).toBe(false);
    expect(clearBtn.disabled).toBe(false);

    const firstIframe = screen.getByTitle("内置浏览器") as HTMLIFrameElement;
    expect(firstIframe.getAttribute("src")).toBe("http://127.0.0.1:3000");
    expect(firstIframe.className).not.toContain("bg-white");
    expect(firstIframe.classList).toContain("bg-canvas");
    expect(firstIframe.style.backgroundColor).toBe("");
    expect(firstIframe.style.colorScheme).toBe("dark");

    // 4. 点击刷新按钮安全重载 iframe（通过 key 变更重新挂载，保持无 allow-same-origin 隔离）
    fireEvent.click(reloadBtn);
    const reloadedIframe = screen.getByTitle("内置浏览器") as HTMLIFrameElement;
    expect(reloadedIframe).not.toBe(firstIframe);
    expect(reloadedIframe.getAttribute("src")).toBe("http://127.0.0.1:3000");
    expect((reloadedIframe.getAttribute("sandbox") || "").split(/\s+/)).not.toContain(
      "allow-same-origin"
    );

    // 5. 切回浅色模式后 iframe colorScheme 同步跟随
    act(() => {
      useHarnessStore.setState({ theme: "light" });
    });
    expect(screen.getByTestId("browser-viewport-container").style.colorScheme).toBe("light");
    expect((screen.getByTitle("内置浏览器") as HTMLIFrameElement).style.colorScheme).toBe(
      "light"
    );

    // 6. 点击返回空态应卸载 iframe 并清空地址栏
    fireEvent.click(clearBtn);
    expect(screen.queryByTitle("内置浏览器")).toBeNull();
    expect(screen.getByTestId("browser-empty-state")).toBeTruthy();
    expect(addressInput.value).toBe("");
    expect(reloadBtn.disabled).toBe(true);
    expect(clearBtn.disabled).toBe(true);
  });

  it("ArtifactsPane HTML 与 SVG 预览 iframe 移除 bg-white 并跟随主题背景与 colorScheme (#59)", () => {
    useHarnessStore.setState({
      theme: "dark",
      artifacts: [
        {
          artifactId: "art-html-59",
          title: "Theme Card",
          kind: "html",
          content: "<div>Preview</div>",
          version: 1,
          createdAt: new Date().toISOString()
        },
        {
          artifactId: "art-svg-59",
          title: "Vector Diagram",
          kind: "svg",
          content: "<svg viewBox='0 0 10 10'><circle cx='5' cy='5' r='4'/></svg>",
          version: 1,
          createdAt: new Date().toISOString()
        }
      ],
      activeArtifactId: "art-html-59"
    });

    render(<ArtifactsPane />);
    const previewBody = screen.getByTestId("artifacts-preview-body");
    const htmlIframe = within(previewBody).getByTitle("Theme Card") as HTMLIFrameElement;
    expect(htmlIframe.className).not.toContain("bg-white");
    expect(htmlIframe.classList).toContain("bg-canvas");
    expect(htmlIframe.style.backgroundColor).toBe("");
    expect(htmlIframe.style.colorScheme).toBe("dark");
    expect(htmlIframe.getAttribute("sandbox")).toBe("allow-scripts");

    act(() => {
      useHarnessStore.setState({ activeArtifactId: "art-svg-59", theme: "light" });
    });
    const svgIframe = within(previewBody).getByTitle("Vector Diagram") as HTMLIFrameElement;
    expect(svgIframe.className).not.toContain("bg-white");
    expect(svgIframe.classList).toContain("bg-canvas");
    expect(svgIframe.style.backgroundColor).toBe("");
    expect(svgIframe.style.colorScheme).toBe("light");
    expect(svgIframe.getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("ArtifactsPane 顶栏短标题完整展示且长标题携带 title 与无障碍名称并保留 Preview/Code 切换 (#22)", () => {
    const originalWidth = window.innerWidth;
    const originalResizeObserver = globalThis.ResizeObserver;
    const longTitle =
      "Enterprise Multi-Tenant Control Plane Architecture & Security Boundary Specification Summary";

    globalThis.ResizeObserver = class {
      observe = vi.fn();
      unobserve = vi.fn();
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
            artifactId: "art-short-22",
            title: "Architecture Summary",
            kind: "markdown",
            version: 1,
            content: "# System Overview\n\n- Engine: `harness-core`\n",
            createdAt: new Date().toISOString()
          },
          {
            artifactId: "art-long-22",
            title: longTitle,
            kind: "markdown",
            version: 1,
            content: "# Detailed Spec\n\nLong title artifact body.\n",
            createdAt: new Date().toISOString()
          }
        ],
        activeArtifactId: "art-short-22"
      });

      render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);

      // 无论面板处于何种宽度，顶栏始终保持单行 h-11 flex-nowrap 不折行且标题容器 min-w-0 flex-1（#155 / #162）
      expect(screen.getByLabelText("右侧检查器")).toBeTruthy();
      const artifactPane = screen.getByLabelText("产物预览");
      expect(artifactPane.className).toContain("@container");
      const header = artifactPane.querySelector("header") as HTMLElement;
      expect(header.className).toContain("h-11");
      expect(header.className).toContain("flex-nowrap");
      expect(header.className).not.toContain("flex-wrap");

      const shortTitleEl = within(artifactPane).getByRole("heading", {
        name: "Architecture Summary"
      });
      expect(shortTitleEl.textContent).toBe("Architecture Summary");
      expect(shortTitleEl.getAttribute("title")).toBe("Architecture Summary");
      expect(shortTitleEl.getAttribute("aria-label")).toBe("Architecture Summary");
      expect(shortTitleEl.parentElement?.className).toContain("min-w-0");
      expect(shortTitleEl.parentElement?.className).toContain("flex-1");
      expect(shortTitleEl.parentElement?.className).not.toContain("min-w-[min(100%,220px)]");
      expect(shortTitleEl.className).toContain("min-w-0");
      expect(shortTitleEl.className).toContain("flex-1");
      expect(shortTitleEl.className).toContain("truncate");
      expect(shortTitleEl.scrollWidth).toBeLessThanOrEqual(shortTitleEl.clientWidth);

      // 切换到长标题产物：保留截断样式与完整 tooltip / aria-label
      act(() => {
        useHarnessStore.getState().openArtifact("art-long-22");
      });
      const longTitleEl = within(artifactPane).getByRole("heading", { name: longTitle });
      expect(longTitleEl.textContent).toBe(longTitle);
      expect(longTitleEl.getAttribute("title")).toBe(longTitle);
      expect(longTitleEl.getAttribute("aria-label")).toBe(longTitle);
      expect(longTitleEl.className).toContain("truncate");
      expect(longTitleEl.className).toContain("min-w-0");

      // 不改变 Preview / Code 切换行为
      fireEvent.click(within(artifactPane).getByRole("button", { name: "代码" }));
      expect(screen.getByTestId("artifacts-preview-body").querySelector("pre")?.textContent).toContain(
        "# Detailed Spec"
      );
      fireEvent.click(within(artifactPane).getByRole("button", { name: "预览" }));
      expect(screen.getByTestId("artifacts-preview-body").querySelector("h1")?.textContent).toBe(
        "Detailed Spec"
      );
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });

  it("存在 takeover vncUrl 时保留 noVNC 接管视图与关闭按钮可访问性", () => {
    const renderTakeoverViewport = vi.fn(({ vncUrl }: { vncUrl: string }) => (
      <div data-testid="mock-novnc-viewport">{vncUrl}</div>
    ));
    useHarnessStore.setState({
      openPanels: ["browser"],
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-takeover-browser",
        reason: "captcha",
        url: "https://example.com/login",
        vncUrl: "ws://127.0.0.1:6080/websockify",
        message: "Complete verification"
      }
    });
    const bridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      renderTakeoverViewport
    });
    render(<BuiltInBrowserPane platformBridge={bridge} />);

    expect(screen.getByText("远程接管 (noVNC)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "收起接管画面" })).toBeTruthy();
    expect(screen.getByTestId("takeover-reason-badge").textContent).toBe("验证码");
    expect(screen.getByTestId("takeover-target-url").textContent).toBe("https://example.com/login");
    expect(screen.getByRole("button", { name: "我已完成，交还 Agent" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "取消接管" })).toBeTruthy();
    expect(screen.queryByLabelText("浏览器地址")).toBeNull();
    expect(screen.queryByTitle("内置浏览器")).toBeNull();
    expect(renderTakeoverViewport).toHaveBeenCalledWith({
      vncUrl: "ws://127.0.0.1:6080/websockify"
    });
    expect(screen.getByTestId("mock-novnc-viewport").textContent).toBe(
      "ws://127.0.0.1:6080/websockify"
    );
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

      // 1. 默认展开状态：控件位于 RightInspector 顶栏
      const rightInspector = screen.getByLabelText("右侧检查器");
      expect(rightInspector.querySelector("[data-tauri-drag-region]")).toBeTruthy();
      assertSingleControlsAndClick(rightInspector, 1);

      // 2. 折叠右侧检查器：控件迁移至主工作区顶栏
      fireEvent.click(screen.getByTitle("收起右侧检查器"));
      expect(screen.queryByLabelText("右侧检查器")).toBeNull();
      const mainHeader = document.querySelector("main > header") as HTMLElement;
      expect(mainHeader).toBeTruthy();
      expect(mainHeader.hasAttribute("data-tauri-drag-region")).toBe(true);
      assertSingleControlsAndClick(mainHeader, 2);

      // 3. 在折叠态下打开 Side Chat：控件迁移至 Side Chat 抽屉顶栏且保留拖拽属性与关闭按钮
      fireEvent.click(screen.getByTitle("打开侧边对话 (Ctrl+;)"));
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
      fireEvent.click(screen.getByTitle("打开侧边对话 (Ctrl+;)"));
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
      fireEvent.click(screen.getByTitle("打开侧边对话 (Ctrl+;)"));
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
    fireEvent.click(screen.getByTitle("打开侧边对话 (Ctrl+;)"));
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
      expect(sideDrawerCompact.querySelector("input")?.className).toContain("min-w-0");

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

      // 主对话列保持 420px 最小可用宽度且与同屏辅助面板互不挤压
      expect(screen.getByTestId("main-conversation-column").className).toContain("min-w-[420px]");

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
    expect(subRight.left).toBe(520);
    expect(subRight.left + 224).toBeLessThanOrEqual(1440 - 8);
    expect(subRight.top).toBe(704);

    // 2. 主菜单靠近右缘时，子菜单自动向主菜单左侧翻转
    const flipped = computePlusSubMenuPosition(
      { left: 1150, top: 600, right: 1406, bottom: 810, width: 256, height: 210 },
      { top: 720, bottom: 754 },
      { width: 224, height: 90 },
      { width: 1440, height: 900 }
    );
    expect(flipped.left).toBe(1150 - 224 - 4);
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
    const textarea = screen.getByPlaceholderText("输入 / 查看快捷命令");

    // 1. 打开 + 菜单：Portal 必须位于 document.body，不在带有 overflow-hidden 的 main-conversation-column 内
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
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
    const connectorItems = within(connectorsSub).getAllByRole("menuitem");
    expect(connectorItems[0]!.getAttribute("data-highlighted")).toBe("true");
    expect(connectorItems[1]!.textContent).toContain("关闭");

    // 3. 子菜单内 ArrowDown 移动到第二项并按 Enter 切换状态，应调用 mcp.toggle 且保持菜单开启
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(connectorItems[1]!.getAttribute("data-highlighted")).toBe("true");
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => {
      expect(fakeClient.call).toHaveBeenCalledWith("mcp.toggle", { id: "mcp-2", enabled: true });
      expect(within(connectorsSub).getAllByRole("menuitem")[1]!.textContent).toContain("开启");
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
    const pluginItems = within(pluginsSub).getAllByRole("menuitem");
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
      expect(within(pluginsSub).getAllByRole("menuitem")[1]!.textContent).toContain("已启用");
    });

    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(within(pluginsSub).getAllByRole("menuitem")[0]!.getAttribute("data-highlighted")).toBe("true");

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
    const textarea = screen.getByPlaceholderText("输入 / 查看快捷命令");

    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "ArrowRight" });
    expect(screen.getByText("暂未配置 MCP 连接器")).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "ArrowLeft" });
    expect(screen.queryByText("暂未配置 MCP 连接器")).toBeNull();

    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(screen.getByText("当前会话未加载插件")).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByTestId("composer-plus-menu")).toBeNull();
  });
});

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

    // 1. 从右侧检查器 CONNECTORS 空态快捷按钮直达（MCP 连接器板块默认折叠，先展开）
    const inspector = screen.getByLabelText("右侧检查器");
    const mcpToggle = within(inspector).getByTestId("inspector-mcp-toggle");
    expect(mcpToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(mcpToggle);
    expect(within(inspector).getByText("暂未配置连接器，请在设置或 + 菜单中添加 MCP 服务。")).toBeTruthy();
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
    expect(within(connectorsSubmenu).getByText("暂未配置 MCP 连接器")).toBeTruthy();
    fireEvent.click(within(connectorsSubmenu).getByRole("menuitem", { name: "前往设置添加连接器" }));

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
    fireEvent.click(within(inspector).getByRole("button", { name: "前往设置配置 MCP" }));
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
    fireEvent.click(screen.getByRole("button", { name: "添加连接器" }));

    // 空名称拦截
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

    // streamable_http 缺 URL / 非 http(s):// 拦截
    selectCustomSelectOption(screen.getByLabelText("MCP 传输方式"), "streamable_http");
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
    fireEvent.click(within(dialog).getByRole("button", { name: "添加连接器" }));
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
    fireEvent.click(within(dialog).getByRole("button", { name: "添加连接器" }));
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

    fireEvent.click(within(dialog).getByRole("button", { name: "编辑连接器 Remote Docs" }));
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

    // 打开 + -> Connectors > 子菜单确认同步为 Off，再点击切换回 On
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /连接器/ }));
    const connectorsSubmenu = screen.getByTestId("composer-plus-submenu-connectors");
    const c7MenuBtn = within(connectorsSubmenu).getByRole("menuitem", {
      name: "切换连接器 Context7"
    });
    expect(within(c7MenuBtn).getByText("关闭")).toBeTruthy();
    fireEvent.click(c7MenuBtn);

    await waitFor(() => {
      expect(
        within(
          within(screen.getByTestId("composer-plus-submenu-connectors")).getByRole("menuitem", {
            name: "切换连接器 Context7"
          })
        ).getByText("开启")
      ).toBeTruthy();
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
    fireEvent.click(within(reopened).getByRole("button", { name: "删除连接器 Context7" }));
    await waitFor(() => {
      expect(getServerSettings().mcpServers).toHaveLength(1);
    });
    fireEvent.click(within(reopened).getByRole("button", { name: "删除连接器 Remote Docs SSE" }));
    await waitFor(() => {
      expect(getServerSettings().mcpServers).toHaveLength(0);
    });

    fireEvent.click(within(reopened).getByRole("button", { name: "关闭弹窗" }));
    await waitFor(() => {
      expect(within(inspector).getByText("暂未配置连接器，请在设置或 + 菜单中添加 MCP 服务。")).toBeTruthy();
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
      fireEvent.click(within(dialog).getByRole("button", { name: "添加连接器" }));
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
      fireEvent.click(within(dialog).getByRole("button", { name: "编辑连接器 Remote Docs" }));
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

    // 2. 编辑并保存本机覆盖后，出现「本机覆盖」徽标与「重置本机覆盖」按钮
    fireEvent.click(within(dialog).getByRole("button", { name: "编辑连接器 Project Docs" }));
    fireEvent.change(within(dialog).getByLabelText("MCP 连接器名称"), {
      target: { value: "Project Docs Local" }
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "更新连接器" }));

    await waitFor(() => {
      expect(within(dialog).getByTestId("mcp-local-override-proj-mcp-208").textContent).toBe(
        "本机覆盖"
      );
    });

    const resetBtn = within(dialog).getByRole("button", {
      name: "重置项目连接器 Project Docs Local 的本机覆盖"
    });
    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(rpcSpy).toHaveBeenCalledWith(
        "settings.update",
        expect.objectContaining({ mcpServers: [] })
      );
    });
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

describe("packages/ui Composer 大文件上传编码与目录挂载容错 (#60)", () => {
  const realClient = useHarnessStore.getState().client;
  const realMountFolder = useHarnessStore.getState().mountFolder;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      mountFolder: realMountFolder,
      showToast: REAL_SHOW_TOAST,
      pendingAttachments: [],
      toastMessage: null,
      sessions: [],
      activeSessionId: null,
      settings: null
    });
    vi.restoreAllMocks();
  });

  it("arrayBufferToBase64 安全分块编码空数组、>=256KB 与 1MB 全字节二进制不发生栈溢出", () => {
    expect(arrayBufferToBase64(new ArrayBuffer(0))).toBe("");

    for (const size of [260 * 1024, 1024 * 1024]) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = i & 0xff;
      }
      const encoded = arrayBufferToBase64(bytes.buffer);
      expect(encoded).toBe(Buffer.from(bytes).toString("base64"));
    }
  });

  it(">=256KB 二进制文件经 handleBrowserFileChange 正常编码并展示非侵入式上传加载态", async () => {
    const size = 260 * 1024;
    const rawBytes = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      rawBytes[i] = (i * 13 + 7) & 0xff;
    }

    let resolveUpload!: (att: {
      id: string;
      kind: "image";
      name: string;
      path: string;
      mimeType?: string;
      sizeBytes?: number;
    }) => void;
    const uploadFile = vi.fn(
      (_input: { name: string; contentBase64: string; mimeType?: string }) =>
        new Promise<{
          id: string;
          kind: "image";
          name: string;
          path: string;
          mimeType?: string;
          sizeBytes?: number;
        }>((resolve) => {
          resolveUpload = resolve;
        })
    );

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessions: [
        {
          id: "sess-upload-big",
          title: "Large Upload",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-upload-big"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const fileInput = screen.getByLabelText("上传文件或图片") as HTMLInputElement;
    const bigFile = new File([rawBytes], "large-screenshot.png", { type: "image/png" });
    Object.defineProperty(bigFile, "arrayBuffer", {
      value: async () => rawBytes.buffer
    });

    fireEvent.change(fileInput, { target: { files: [bigFile] } });

    const loadingBadge = await screen.findByTestId("composer-upload-loading");
    expect(loadingBadge.textContent).toContain("正在上传文件...");
    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
    });

    const callArg = uploadFile.mock.calls[0]?.[0];
    expect(callArg?.name).toBe("large-screenshot.png");
    expect(callArg?.mimeType).toBe("image/png");
    expect(callArg?.contentBase64).toBe(Buffer.from(rawBytes).toString("base64"));

    await act(async () => {
      resolveUpload({
        id: "att-big-1",
        kind: "image",
        name: "large-screenshot.png",
        path: "/.tracking-harness/uploads/large-screenshot.png",
        mimeType: "image/png",
        sizeBytes: size
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("composer-upload-loading")).toBeNull();
    });
    const bar = screen.getByTestId("composer-attachments-bar");
    expect(within(bar).getByText("large-screenshot.png")).toBeTruthy();
    expect(useHarnessStore.getState().pendingAttachments).toHaveLength(1);
    expect(fileInput.value).toBe("");
  });

  it("单个文件编码或 uploadFile 失败时展示行内错误且不阻断同批次其余文件或产生 unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const uploadFile = vi.fn(async (input: { name: string }) => {
      if (input.name === "broken-upload.png") {
        throw new Error("Upload failed (413): Payload Too Large");
      }
      return {
        id: "att-ok-1",
        kind: "file" as const,
        name: input.name,
        path: `/.tracking-harness/uploads/${input.name}`
      };
    });

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessions: [
        {
          id: "sess-upload-err",
          title: "Upload Error Handling",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-upload-err"
    });

    try {
      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      const fileInput = screen.getByLabelText("上传文件或图片") as HTMLInputElement;
      const badReadFile = new File([new Uint8Array([1, 2])], "unreadable.bin", {
        type: "application/octet-stream"
      });
      Object.defineProperty(badReadFile, "arrayBuffer", {
        value: async () => {
          throw new Error("Disk read failed");
        }
      });

      const failedRpcBytes = new Uint8Array([3, 4, 5]);
      const failedRpcFile = new File([failedRpcBytes], "broken-upload.png", { type: "image/png" });
      Object.defineProperty(failedRpcFile, "arrayBuffer", {
        value: async () => failedRpcBytes.buffer
      });

      const okBytes = new Uint8Array([65, 66, 67]);
      const okFile = new File([okBytes], "notes.txt", { type: "text/plain" });
      Object.defineProperty(okFile, "arrayBuffer", {
        value: async () => okBytes.buffer
      });

      fireEvent.change(fileInput, {
        target: { files: [badReadFile, failedRpcFile, okFile] }
      });

      const errAlert = await screen.findByTestId("composer-upload-error");
      expect(errAlert.getAttribute("role")).toBe("alert");
      expect(errAlert.textContent).toContain("unreadable.bin");
      expect(errAlert.textContent).toContain("Disk read failed");
      expect(errAlert.textContent).toContain("broken-upload.png");
      expect(errAlert.textContent).toContain("Payload Too Large");

      await waitFor(() => {
        expect(useHarnessStore.getState().pendingAttachments).toHaveLength(1);
      });
      expect(useHarnessStore.getState().pendingAttachments[0]?.name).toBe("notes.txt");
      expect(screen.queryByTestId("composer-upload-loading")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "关闭上传错误提示" }));
      expect(screen.queryByTestId("composer-upload-error")).toBeNull();
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("目录挂载条支持自动聚焦、IME 保护的 Enter 提交、防重提交、失败保留输入与 Escape 收起", async () => {
    let rejectPendingMount!: (err: Error) => void;
    let resolveSuccessMount!: () => void;
    let callCount = 0;
    const mountFolder = vi.fn((_path: string) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectPendingMount = reject;
        });
      }
      return new Promise<void>((resolve) => {
        resolveSuccessMount = resolve;
      });
    });

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn()
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      mountFolder,
      showToast: REAL_SHOW_TOAST,
      sessions: [
        {
          id: "sess-mount-60",
          title: "Mount Flow",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-mount-60"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 通过 + -> Add folder 打开目录挂载条并自动聚焦输入框
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件夹" }));

    const folderInput = screen.getByLabelText("工作区目录路径") as HTMLInputElement;
    expect(document.activeElement).toBe(folderInput);

    // 2. IME 组合态按 Enter 不提交
    fireEvent.change(folderInput, { target: { value: "/invalid/workspace/path" } });
    fireEvent.keyDown(folderInput, { key: "Enter", isComposing: true });
    expect(mountFolder).not.toHaveBeenCalled();

    // 3. 正常按 Enter 提交；加载期间禁用重复提交
    fireEvent.keyDown(folderInput, { key: "Enter" });
    expect(mountFolder).toHaveBeenCalledTimes(1);
    expect(mountFolder).toHaveBeenCalledWith("/invalid/workspace/path");

    const mountBtn = screen.getByRole("button", { name: "正在挂载..." }) as HTMLButtonElement;
    expect(mountBtn.disabled).toBe(true);
    fireEvent.click(mountBtn);
    fireEvent.keyDown(folderInput, { key: "Enter" });
    expect(mountFolder).toHaveBeenCalledTimes(1);

    // 4. RPC 失败后保留输入条、保留路径并在条内展示 role="alert" 错误信息
    await act(async () => {
      rejectPendingMount(new Error("ENOENT: no such file or directory"));
    });

    const errAlert = await screen.findByTestId("folder-mount-error");
    expect(errAlert.getAttribute("role")).toBe("alert");
    expect(errAlert.textContent).toContain("ENOENT: no such file or directory");
    expect(screen.getByTestId("folder-mount-bar")).toBeTruthy();
    expect(folderInput.value).toBe("/invalid/workspace/path");
    expect(document.activeElement).toBe(folderInput);

    // 5. 按 Escape 收起目录挂载条并归还焦点到主输入框
    fireEvent.keyDown(folderInput, { key: "Escape" });
    expect(screen.queryByTestId("folder-mount-bar")).toBeNull();
    const composerTextarea = screen.getByPlaceholderText("输入 / 查看快捷命令");
    expect(document.activeElement).toBe(composerTextarea);

    // 6. 再次打开并提交有效目录，成功后关闭输入条并弹出轻提示
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件夹" }));
    const reopenedInput = screen.getByLabelText("工作区目录路径") as HTMLInputElement;
    expect(document.activeElement).toBe(reopenedInput);
    expect(screen.queryByTestId("folder-mount-error")).toBeNull();

    fireEvent.change(reopenedInput, { target: { value: "/valid/project" } });
    fireEvent.keyDown(reopenedInput, { key: "Enter" });
    expect(mountFolder).toHaveBeenCalledTimes(2);
    expect(mountFolder).toHaveBeenLastCalledWith("/valid/project");

    await act(async () => {
      resolveSuccessMount();
    });

    await waitFor(() => {
      expect(screen.queryByTestId("folder-mount-bar")).toBeNull();
    });
    expect(useHarnessStore.getState().toastMessage?.text).toContain("/valid/project");
  });

  it("Composer 附件移除按钮与挂载目录取消按钮具备可区分的 aria-label 与 title (#43)", () => {
    const mountFolder = vi.fn(async () => {});
    const att1 = {
      id: "att-chip-1",
      name: "spec.md",
      path: "/tmp/spec.md",
      kind: "file" as const,
      mimeType: "text/markdown",
      sizeBytes: 128
    };
    const att2 = {
      id: "att-chip-2",
      name: "diagram.png",
      path: "/tmp/diagram.png",
      kind: "image" as const,
      mimeType: "image/png",
      sizeBytes: 256
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      activeSessionId: "sess-a11y-43",
      activeSessionStatus: "idle",
      sessions: [
        {
          id: "sess-a11y-43",
          title: "Chip A11y Session",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/tmp/ws",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      pendingAttachments: [att1, att2],
      mountFolder
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 两个附件移除按钮各自具备包含文件名的可访问名称与 title，且点击只移除目标附件
    const removeSpecBtn = screen.getByRole("button", { name: "移除附件 spec.md" });
    const removeDiagramBtn = screen.getByRole("button", { name: "移除附件 diagram.png" });
    expect(removeSpecBtn.getAttribute("title")).toBe("移除附件 spec.md");
    expect(removeDiagramBtn.getAttribute("title")).toBe("移除附件 diagram.png");

    fireEvent.click(removeSpecBtn);
    expect(useHarnessStore.getState().pendingAttachments.map((a) => a.id)).toEqual(["att-chip-2"]);
    expect(screen.queryByRole("button", { name: "移除附件 spec.md" })).toBeNull();
    expect(screen.getByRole("button", { name: "移除附件 diagram.png" })).toBeTruthy();

    // 2. 打开目录挂载行后，取消按钮具备 aria-label="取消挂载文件夹" 与 title，点击后关闭输入行且不触发挂载
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件夹" }));
    const cancelMountBtn = screen.getByRole("button", { name: "取消挂载文件夹" });
    expect(cancelMountBtn.getAttribute("title")).toBe("取消挂载文件夹 (Esc)");

    fireEvent.click(cancelMountBtn);
    expect(screen.queryByTestId("folder-mount-bar")).toBeNull();
    expect(mountFolder).not.toHaveBeenCalled();
  });

  it("HarnessRpcClient.uploadFile 在服务端返回错误响应时保留状态码与错误详情", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Request body is too large" }), {
          status: 413,
          headers: { "Content-Type": "application/json" }
        })
      )
      .mockResolvedValueOnce(new Response("Gateway timeout", { status: 504 }));

    const client = new HarnessRpcClient("http://127.0.0.1:14310");
    await expect(
      client.uploadFile({ name: "huge.png", contentBase64: "AAAA", mimeType: "image/png" })
    ).rejects.toThrow("文件上传失败 (413)：Request body is too large");

    await expect(
      client.uploadFile({ name: "retry.png", contentBase64: "AAAA", mimeType: "image/png" })
    ).rejects.toThrow("文件上传失败 (504)：Gateway timeout");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("桌面端 pickFiles 与 pickFolder 失败时捕获异常并给出反馈且无 unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const mountFolder = vi.fn(async () => {
      throw new Error("Permission denied");
    });

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn()
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      mountFolder,
      showToast: REAL_SHOW_TOAST,
      sessions: [
        {
          id: "sess-desktop-60",
          title: "Desktop Picker Errors",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-desktop-60"
    });

    try {
      const bridge = {
        ...createBrowserPlatformBridge({ isDesktop: true, platform: "windows" }),
        pickFiles: vi.fn(async () => {
          throw new Error("Native dialog cancelled abnormally");
        }),
        pickFolder: vi.fn(async () => "/protected/dir")
      };
      render(<WorkbenchLayout platformBridge={bridge} />);

      fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /添加文件或图片/ }));

      const errAlert = await screen.findByTestId("composer-upload-error");
      expect(errAlert.getAttribute("role")).toBe("alert");
      expect(errAlert.textContent).toContain("Native dialog cancelled abnormally");

      fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "添加文件夹" }));

      await waitFor(() => {
        expect(mountFolder).toHaveBeenCalledWith("/protected/dir");
        expect(useHarnessStore.getState().toastMessage?.text).toContain("Permission denied");
      });
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("桌面端 pickFiles 返回图片 mimeType 时原样透传给 uploadFile 并生成 image 附件胶囊 (#176)", async () => {
    const uploadFile = vi.fn(
      async (input: { name: string; contentBase64: string; mimeType?: string }) => ({
        id: "att-desktop-img-176",
        kind: "image" as const,
        name: input.name,
        path: `/.tracking-harness/uploads/${input.name}`,
        mimeType: input.mimeType,
        sizeBytes: 12
      })
    );

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-desktop-176",
          title: "Desktop Picker MIME",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      activeSessionId: "sess-desktop-176"
    });

    const bridge = {
      ...createBrowserPlatformBridge({ isDesktop: true, platform: "windows" }),
      pickFiles: vi.fn(async () => [
        {
          name: "snapshot.png",
          path: "C:\\temp\\snapshot.png",
          mimeType: "image/png",
          contentBase64: "iVBORw0KGgo="
        }
      ])
    };
    render(<WorkbenchLayout platformBridge={bridge} />);

    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /添加文件或图片/ }));

    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
    });
    expect(uploadFile).toHaveBeenCalledWith({
      name: "snapshot.png",
      contentBase64: "iVBORw0KGgo=",
      mimeType: "image/png",
      sessionId: "sess-desktop-176"
    });

    const bar = await screen.findByTestId("composer-attachments-bar");
    expect(bar.textContent).toContain("snapshot.png");
  });

  it("MCP 运行时连接失败展示脱敏中文提示并同步设置失败态，无失败时不渲染提示 (#180)", async () => {
    const now = new Date().toISOString();
    const brokenServer = {
      id: "mcp-broken-180",
      name: "故障连接器",
      transport: "streamable_http" as const,
      url: "https://mcp.example.invalid/mcp",
      enabled: true,
      toolCount: 2
    };
    const replayDetail = {
      session: {
        id: "sess-mcp-replay-180",
        title: "MCP Failure Replay",
        status: "idle" as const,
        permissionMode: "auto" as const,
        workspaceRoot: "/repo",
        lastSeq: 4,
        createdAt: now,
        updatedAt: now
      },
      events: [
        {
          seq: 1,
          sessionId: "sess-mcp-replay-180",
          runId: "run-180",
          timestamp: now,
          event: {
            type: "message.user" as const,
            messageId: "msg-u-180",
            content: "请使用 MCP",
            attachments: []
          }
        },
        {
          seq: 2,
          sessionId: "sess-mcp-replay-180",
          runId: "run-180",
          timestamp: now,
          event: {
            type: "mcp.warning" as const,
            failures: [
              {
                serverId: "mcp-broken-180",
                serverName: "故障连接器",
                transport: "streamable_http" as const,
                error: "connect ECONNREFUSED 127.0.0.1:19 ([REDACTED])"
              }
            ]
          }
        },
        {
          seq: 3,
          sessionId: "sess-mcp-replay-180",
          runId: "run-180",
          timestamp: now,
          event: {
            type: "message.completed" as const,
            messageId: "msg-a-180",
            content: "已收到请求。"
          }
        },
        {
          seq: 4,
          sessionId: "sess-mcp-replay-180",
          runId: "run-180",
          timestamp: now,
          event: {
            type: "session.status" as const,
            status: "idle" as const,
            previousStatus: "running" as const
          }
        }
      ],
      todos: [],
      diffs: [],
      artifacts: [],
      checkpoints: []
    };

    let liveListener: ((env: unknown) => void) | null = null;
    const realOpenSettings = useHarnessStore.getState().openSettings;
    const openSettingsSpy = vi.fn((...args: Parameters<typeof realOpenSettings>) =>
      realOpenSettings(...args)
    );

    try {
      useHarnessStore.setState({
        client: {
          call: vi.fn(async (method: string) => {
            if (method === "session.get") return replayDetail;
            return {};
          }),
          subscribe: vi.fn((_sid: string, _afterSeq: number, cb: (env: unknown) => void) => {
            liveListener = cb;
            return () => {
              liveListener = null;
            };
          }),
          uploadFile: vi.fn()
        } as never,
        init: vi.fn(async () => {}),
        connected: true,
        sessions: [replayDetail.session],
        activeSessionId: "sess-mcp-replay-180",
        settings: {
          activeModelId: "",
          systemInstructions: "",
          permissionMode: "auto",
          activeGatewayId: "local",
          providers: [],
          models: [],
          mcpServers: [brokenServer],
          plugins: [],
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          gateways: [],
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          toolPermissionRules: { allow: [], ask: [], deny: [] },
          worktreePreferences: {
            defaultUseWorktree: false,
            worktreeBranchPrefix: "th/",
            defaultAllowRemoteControl: true
          }
        },
        openSettings: openSettingsSpy
      });

      // 1) 初始无失败时绝对不渲染 mcp-runtime-warning-card
      render(<WorkbenchLayout platformBridge={createBrowserPlatformBridge()} />);
      expect(screen.queryByTestId("mcp-runtime-warning-card")).toBeNull();

      // 2) 通过回放还原包含 mcp.warning 的会话（即使已结束为 idle 仍保留提醒）
      await useHarnessStore.getState().selectSession("sess-mcp-replay-180");
      const replayCard = await screen.findByTestId("mcp-runtime-warning-card");
      expect(replayCard.textContent).toContain("MCP 连接器「故障连接器」不可用");
      expect(replayCard.textContent).toContain("connect ECONNREFUSED");

      // 点击关闭提醒后卡片消失
      fireEvent.click(within(replayCard).getByRole("button", { name: "关闭提醒" }));
      await waitFor(() => {
        expect(screen.queryByTestId("mcp-runtime-warning-card")).toBeNull();
      });

      // 3) 实时事件到达 mcp.warning 时同时渲染卡片并更新 settings.mcpServers 失败态
      expect(liveListener).not.toBeNull();
      liveListener!({
        seq: 5,
        sessionId: "sess-mcp-replay-180",
        runId: "run-180-live",
        timestamp: now,
        event: {
          type: "mcp.warning",
          failures: [
            {
              serverId: "mcp-broken-180",
              serverName: "故障连接器",
              transport: "streamable_http",
              error: "连接超时（5000ms）。"
            }
          ]
        }
      });
      const liveCard = await screen.findByTestId("mcp-runtime-warning-card");
      expect(liveCard.textContent).toContain("连接超时（5000ms）。");
      const updatedServer = useHarnessStore
        .getState()
        .settings?.mcpServers.find((s) => s.id === "mcp-broken-180");
      expect(updatedServer?.lastTestStatus).toBe("error");
      expect(updatedServer?.lastTestError).toBe("连接超时（5000ms）。");
      expect(updatedServer?.toolCount).toBe(0);

      // 4) 点击打开设置跳转到 mcp 标签并展示失败状态徽章与脱敏原因
      fireEvent.click(within(liveCard).getByRole("button", { name: "打开设置" }));
      expect(openSettingsSpy).toHaveBeenCalledWith("mcp");
      const errBadge = await screen.findByTestId("mcp-status-error-mcp-broken-180");
      expect(errBadge.textContent).toContain("连接失败");
      const errLine = await screen.findByTestId("mcp-last-error-mcp-broken-180");
      expect(errLine.textContent).toContain("连接超时（5000ms）。");
    } finally {
      useHarnessStore.setState({
        openSettings: realOpenSettings,
        settingsModalOpen: false,
        settingsFocusSection: null,
        mcpWarnings: []
      });
    }
  });
});

describe("packages/ui 会话切换 Diff 批注与待发附件草稿隔离 (#51)", () => {
  const realClient = useHarnessStore.getState().client;

  const makeSessionSummary = (
    id: string,
    title: string,
    extra: Partial<{ isArchived: boolean }> = {}
  ) => ({
    id,
    title,
    status: "idle" as const,
    permissionMode: "auto" as const,
    workspaceRoot: "/repo",
    lastSeq: 0,
    isArchived: extra.isArchived ?? false,
    createdAt: "2026-11-23T09:00:00.000Z",
    updatedAt: "2026-11-23T09:00:00.000Z"
  });

  const makeDiffRecord = (diffId: string, filePath: string, lineContent: string) => ({
    diffId,
    filePath,
    additions: 1,
    deletions: 0,
    patch: [
      `--- ${filePath}\tbefore`,
      `+++ ${filePath}\tafter`,
      "@@ -0,0 +1 @@",
      `+${lineContent}`,
      ""
    ].join("\n"),
    timestamp: "2026-11-23T09:00:00.000Z"
  });

  const makeAttachment = (id: string, name: string) => ({
    id,
    kind: "file" as const,
    name,
    path: `/.tracking-harness/uploads/${name}`,
    mimeType: "text/plain",
    sizeBytes: 128
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      showToast: REAL_SHOW_TOAST,
      sessions: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      messages: [],
      pendingAttachments: [],
      todos: [],
      diffs: [],
      artifacts: [],
      activeArtifactId: null,
      activeDiffId: null,
      openPanels: [],
      inlineComments: [],
      sessionDrafts: {},
      sideChatMessages: [],
      navHistory: [],
      navCursor: -1,
      toastMessage: null
    });
    vi.restoreAllMocks();
  });

  it("切换会话与新建会话严格隔离 inlineComments / pendingAttachments / activeDiffId，禁止误提交并在切回时恢复草稿", async () => {
    const sessA = makeSessionSummary("sess-51-a", "Session A");
    const sessB = makeSessionSummary("sess-51-b", "Session B");
    const sessC = makeSessionSummary("sess-51-c", "Session C (New)");
    const diffA = makeDiffRecord("diff-51-a", "/src/alpha.ts", "export const a = 1;");
    const diffB = makeDiffRecord("diff-51-b", "/src/beta.ts", "export const b = 2;");

    const details: Record<string, Record<string, unknown>> = {
      [sessA.id]: {
        session: sessA,
        events: [],
        todos: [],
        diffs: [diffA],
        artifacts: [],
        context: null
      },
      [sessB.id]: {
        session: sessB,
        events: [],
        todos: [],
        diffs: [diffB],
        artifacts: [],
        context: null
      },
      [sessC.id]: {
        session: sessC,
        events: [],
        todos: [],
        diffs: [],
        artifacts: [],
        context: null
      }
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        return details[String(params?.sessionId)];
      }
      if (method === "session.create") {
        return sessC;
      }
      if (method === "session.send") {
        return { runId: "run-b-1" };
      }
      if (method === "session.list") {
        return [sessC, sessB, sessA];
      }
      if (method === "session.submitDiffComments") {
        return { runId: "run-diff-1", accepted: true };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      sessions: [sessA, sessB],
      activeSessionId: sessA.id,
      activeSessionStatus: "idle",
      diffs: [diffA],
      activeDiffId: diffA.diffId,
      inlineComments: [],
      pendingAttachments: [],
      sessionDrafts: {}
    });

    // 1. 在会话 A 添加未提交 Diff 批注与待发附件
    const commentAId = useHarnessStore.getState().addInlineComment({
      filePath: "/src/alpha.ts",
      line: 1,
      side: "after",
      comment: "Session A private review comment"
    });
    const attA = makeAttachment("att-a-1", "secret-a.txt");
    useHarnessStore.getState().addPendingAttachment(attA);
    expect(useHarnessStore.getState().inlineComments).toHaveLength(1);
    expect(useHarnessStore.getState().pendingAttachments).toEqual([attA]);

    // 2. 切换到会话 B：批注、附件、activeDiffId 必须完全隔离清空
    await useHarnessStore.getState().selectSession(sessB.id, true);
    let state = useHarnessStore.getState();
    expect(state.activeSessionId).toBe(sessB.id);
    expect(state.inlineComments).toEqual([]);
    expect(state.pendingAttachments).toEqual([]);
    expect(state.activeDiffId).toBeNull();
    expect(state.diffs).toEqual([diffB]);

    // 3. 在会话 B 调用 submitInlineComments 不得误发会话 A 的批注
    await useHarnessStore.getState().submitInlineComments();
    expect(
      call.mock.calls.filter(([method]) => method === "session.submitDiffComments")
    ).toHaveLength(0);

    // 4. 在会话 B 添加 B 自己的附件并发送消息，确认仅携带 B 自己的附件
    const attB = makeAttachment("att-b-1", "public-b.txt");
    useHarnessStore.getState().addPendingAttachment(attB);
    await useHarnessStore.getState().sendMessage("Hello from session B");
    expect(call).toHaveBeenCalledWith("session.send", {
      sessionId: sessB.id,
      content: "Hello from session B",
      attachments: [attB]
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual([]);

    // 5. 点击新建会话：进入干净草稿态，零残留，且不提前调用 session.create
    await useHarnessStore.getState().createNewSession();
    state = useHarnessStore.getState();
    expect(state.activeSessionId).toBeNull();
    expect(state.inlineComments).toEqual([]);
    expect(state.pendingAttachments).toEqual([]);
    expect(state.activeDiffId).toBeNull();
    expect(call).not.toHaveBeenCalledWith("session.create", expect.anything());

    // 在新草稿态发送首条消息后，才创建会话 C
    await useHarnessStore.getState().sendMessage("Hello from session C");
    state = useHarnessStore.getState();
    expect(state.activeSessionId).toBe(sessC.id);
    expect(call).toHaveBeenCalledWith("session.create", expect.objectContaining({ title: "Hello from session C" }));

    // 6. 切回会话 A：完整恢复 A 未提交的批注与附件，不混入 B/C 数据
    await useHarnessStore.getState().selectSession(sessA.id, true);
    state = useHarnessStore.getState();
    expect(state.activeSessionId).toBe(sessA.id);
    expect(state.inlineComments).toEqual([
      expect.objectContaining({
        id: commentAId,
        filePath: "/src/alpha.ts",
        comment: "Session A private review comment"
      })
    ]);
    expect(state.pendingAttachments).toEqual([attA]);
    expect(state.activeDiffId).toBeNull();
  });

  it("DiffReviewerPane 与 ComposerDock 在切会话时立即清空未添加编辑框、隐藏前会话批注与附件，切回后恢复", async () => {
    const sessA = makeSessionSummary("sess-ui-a", "UI Session A");
    const sessB = makeSessionSummary("sess-ui-b", "UI Session B");
    const diffA = makeDiffRecord("diff-ui-a", "/ui/a.ts", "const fromA = true;");

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        if (params?.sessionId === sessA.id) {
          return {
            session: sessA,
            events: [],
            todos: [],
            diffs: [diffA],
            artifacts: [],
            context: null
          };
        }
        return {
          session: sessB,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null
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
      sessions: [sessA, sessB],
      activeSessionId: sessA.id,
      activeSessionStatus: "idle",
      diffs: [diffA],
      activeDiffId: diffA.diffId,
      openPanels: ["diff"],
      activeArtifactId: null,
      inlineComments: [],
      pendingAttachments: [],
      sessionDrafts: {}
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 在会话 A 添加一条正式批注 + 打开第二条未提交半成品编辑器 + 添加待发附件
    const diffPane = screen.getByLabelText("Diff 审查");
    const lineBtn = within(diffPane).getByRole("button", { name: /在第 1 行添加批注/ });
    fireEvent.click(lineBtn);
    const editorInput = within(diffPane).getByLabelText("第 1 行批注");
    fireEvent.change(editorInput, { target: { value: "Committed draft on A" } });
    fireEvent.keyDown(editorInput, { key: "Enter" });

    expect(within(diffPane).getByRole("button", { name: "提交 1 条批注" })).toBeTruthy();
    expect(within(diffPane).getByText("Committed draft on A")).toBeTruthy();

    // 重新点开第 1 行并键入半成品文字（不按 Enter）
    fireEvent.click(lineBtn);
    const halfEditor = within(diffPane).getByLabelText("第 1 行批注") as HTMLInputElement;
    fireEvent.change(halfEditor, { target: { value: "Unfinished typing in A" } });
    expect(halfEditor.value).toBe("Unfinished typing in A");

    act(() => {
      useHarnessStore.getState().addPendingAttachment(makeAttachment("att-ui-a", "a-spec.pdf"));
    });
    expect(within(screen.getByTestId("composer-attachments-bar")).getByText("a-spec.pdf")).toBeTruthy();

    // 切换到会话 B：A 的批注、按钮、半成品编辑器、附件条必须全部消失
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessB.id, true);
    });
    expect(within(diffPane).queryByTestId("submit-inline-comments")).toBeNull();
    expect(within(diffPane).queryByText("Committed draft on A")).toBeNull();
    expect(within(diffPane).queryByLabelText("第 1 行批注")).toBeNull();
    expect(within(diffPane).getByText("当前会话暂未记录任何文件修改。")).toBeTruthy();
    expect(screen.queryByTestId("composer-attachments-bar")).toBeNull();

    // 切回会话 A：已添加批注与待发附件恢复，半成品输入框保持干净关闭态
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessA.id, true);
    });
    expect(within(diffPane).getByRole("button", { name: "提交 1 条批注" })).toBeTruthy();
    expect(within(diffPane).getByText("Committed draft on A")).toBeTruthy();
    expect(within(diffPane).queryByLabelText("第 1 行批注")).toBeNull();
    expect(within(screen.getByTestId("composer-attachments-bar")).getByText("a-spec.pdf")).toBeTruthy();
  });

  it("归档与删除会话回退到另一会话或空画布时不泄漏草稿，且删除会话同步清除其草稿缓存", async () => {
    const sessA = makeSessionSummary("sess-arch-a", "Archive A");
    const sessB = makeSessionSummary("sess-arch-b", "Archive B");

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.update") {
        const id = String(params?.sessionId);
        const base = id === sessA.id ? sessA : sessB;
        return { ...base, isArchived: Boolean(params?.isArchived) };
      }
      if (method === "session.get") {
        const id = String(params?.sessionId);
        const target = id === sessA.id ? sessA : sessB;
        return {
          session: target,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null
        };
      }
      if (method === "session.delete") {
        return { deleted: true };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      sessions: [sessA, sessB],
      activeSessionId: sessA.id,
      activeDiffId: "diff-arch-a",
      inlineComments: [],
      pendingAttachments: [],
      sessionDrafts: {}
    });

    useHarnessStore.getState().addInlineComment({
      filePath: "/arch.ts",
      line: 3,
      side: "after",
      comment: "Draft on A before archive"
    });
    useHarnessStore.getState().addPendingAttachment(makeAttachment("att-arch-a", "arch-a.png"));

    // 1. 归档当前会话 A -> 自动回退到会话 B，零泄漏
    await useHarnessStore.getState().toggleSessionArchive(sessA.id);
    let state = useHarnessStore.getState();
    expect(state.activeSessionId).toBe(sessB.id);
    expect(state.inlineComments).toEqual([]);
    expect(state.pendingAttachments).toEqual([]);
    expect(state.activeDiffId).toBeNull();
    expect(state.sessionDrafts[sessA.id]?.inlineComments).toHaveLength(1);
    expect(state.sessionDrafts[sessA.id]?.pendingAttachments).toHaveLength(1);

    // 2. 在会话 B 添加草稿后也归档 B -> 无可用回退会话，落入空画布且全部清空
    useHarnessStore.getState().addInlineComment({
      filePath: "/arch-b.ts",
      line: 5,
      side: "after",
      comment: "Draft on B before empty canvas"
    });
    useHarnessStore.getState().addPendingAttachment(makeAttachment("att-arch-b", "arch-b.png"));
    useHarnessStore.setState({ activeDiffId: "diff-arch-b" });

    await useHarnessStore.getState().toggleSessionArchive(sessB.id);
    state = useHarnessStore.getState();
    expect(state.activeSessionId).toBeNull();
    expect(state.inlineComments).toEqual([]);
    expect(state.pendingAttachments).toEqual([]);
    expect(state.activeDiffId).toBeNull();

    // 3. 删除非活跃会话 A：立即清除 sessionDrafts[sessA.id]
    const deletedA = await useHarnessStore.getState().deleteSession(sessA.id);
    expect(deletedA).toBe(true);
    expect(useHarnessStore.getState().sessionDrafts[sessA.id]).toBeUndefined();

    // 4. 选中会话 B 恢复其草稿后删除当前活跃会话 B：落回空画布且彻底清除草稿缓存
    await useHarnessStore.getState().selectSession(sessB.id, false);
    expect(useHarnessStore.getState().inlineComments).toHaveLength(1);
    expect(useHarnessStore.getState().pendingAttachments).toHaveLength(1);

    const deletedB = await useHarnessStore.getState().deleteSession(sessB.id);
    expect(deletedB).toBe(true);
    state = useHarnessStore.getState();
    expect(state.activeSessionId).toBeNull();
    expect(state.inlineComments).toEqual([]);
    expect(state.pendingAttachments).toEqual([]);
    expect(state.activeDiffId).toBeNull();
    expect(state.sessionDrafts[sessB.id]).toBeUndefined();
  });

  it("异步提交批注与异步文件上传期间切换会话时不会跨会话串扰或复活已提交批注", async () => {
    const sessA = makeSessionSummary("sess-race-a", "Race A");
    const sessB = makeSessionSummary("sess-race-b", "Race B");

    let resolveSubmit!: (value: { runId: string; accepted: boolean }) => void;
    let resolveUpload!: (att: ReturnType<typeof makeAttachment>) => void;

    const call = vi.fn((method: string, params?: Record<string, unknown>) => {
      if (method === "session.submitDiffComments") {
        return new Promise((resolve) => {
          resolveSubmit = resolve as typeof resolveSubmit;
        });
      }
      if (method === "session.get") {
        const target = params?.sessionId === sessA.id ? sessA : sessB;
        return Promise.resolve({
          session: target,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null
        });
      }
      return Promise.resolve({});
    });

    const uploadFile = vi.fn(
      () =>
        new Promise<ReturnType<typeof makeAttachment>>((resolve) => {
          resolveUpload = resolve;
        })
    );

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sessA, sessB],
      activeSessionId: sessA.id,
      activeSessionStatus: "idle",
      inlineComments: [],
      pendingAttachments: [],
      sessionDrafts: {}
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 在会话 A 添加批注并发起异步提交，同时发起异步文件上传
    useHarnessStore.getState().addInlineComment({
      filePath: "/race.ts",
      line: 10,
      side: "after",
      comment: "Submitting from A"
    });
    const submitPromise = useHarnessStore.getState().submitInlineComments();

    const fileInput = screen.getByLabelText("上传文件或图片") as HTMLInputElement;
    const raw = new Uint8Array([1, 2, 3, 4]);
    const file = new File([raw], "race-from-a.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: async () => raw.buffer });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await screen.findByTestId("composer-upload-loading");

    // 2. RPC 与上传尚未完成时切换到会话 B，并在 B 添加 B 自己的批注
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessB.id, true);
    });
    expect(screen.queryByTestId("composer-upload-loading")).toBeNull();
    useHarnessStore.getState().addInlineComment({
      filePath: "/race-b.ts",
      line: 2,
      side: "after",
      comment: "Keep on B"
    });

    // 3. 此时会话 A 的提交与上传先后返回：不得影响会话 B，且切回 A 时已提交批注不复活、上传附件归属 A
    await act(async () => {
      resolveSubmit({ runId: "run-race-a", accepted: true });
      await submitPromise;
      resolveUpload(makeAttachment("att-race-a", "race-from-a.txt"));
    });

    await waitFor(() => {
      expect(useHarnessStore.getState().sessionDrafts[sessA.id]?.pendingAttachments).toHaveLength(1);
    });
    expect(useHarnessStore.getState().activeSessionId).toBe(sessB.id);
    expect(useHarnessStore.getState().pendingAttachments).toEqual([]);
    expect(useHarnessStore.getState().inlineComments).toEqual([
      expect.objectContaining({ comment: "Keep on B" })
    ]);

    await act(async () => {
      await useHarnessStore.getState().selectSession(sessA.id, true);
    });
    expect(useHarnessStore.getState().inlineComments).toEqual([]);
    expect(useHarnessStore.getState().pendingAttachments).toEqual([
      expect.objectContaining({ name: "race-from-a.txt" })
    ]);
  });
});

describe("packages/ui 错误事件双路径展示、失败工具胶囊区分与 sendMessage 附件保护 (#64)", () => {
  const realClient = useHarnessStore.getState().client;

  const makeSessionSummary = (id: string, title: string, status: SessionSummary["status"] = "idle"): SessionSummary => ({
    id,
    title,
    status,
    permissionMode: "auto",
    workspaceRoot: "/repo",
    lastSeq: 0,
    createdAt: "2026-11-23T09:00:00.000Z",
    updatedAt: "2026-11-23T09:00:00.000Z"
  });

  const makeMockSettings = (): HarnessSettings => ({
    activeModelId: "prov-mock::mock-echo-agent",
    providers: [
      {
        id: "prov-mock",
        type: "mock",
        name: "Mock Provider",
        enabled: true
      }
    ],
    models: [
      {
        id: "prov-mock::mock-echo-agent",
        providerId: "prov-mock",
        provider: "mock",
        model: "mock-echo-agent",
        label: "Mock Agent",
        enabled: true,
        supportsVision: true,
        reasoningEffort: "medium",
        contextWindowTokens: 128_000,
        maxOutputTokens: 8192,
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
  });

  const makeAttachment = (id: string, name: string) => ({
    id,
    kind: "file" as const,
    name,
    path: `/.tracking-harness/uploads/${name}`,
    mimeType: "text/plain",
    sizeBytes: 256
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      showToast: REAL_SHOW_TOAST,
      sessions: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      messages: [],
      pendingAttachments: [],
      todos: [],
      diffs: [],
      artifacts: [],
      settings: null,
      viewDensity: "normal",
      sessionError: null,
      pendingInterrupt: null,
      sessionDrafts: {},
      lastSeenSeq: 0,
      toastMessage: null,
      settingsModalOpen: false,
      settingsFocusSection: null
    });
    vi.restoreAllMocks();
  });

  it("实时 error 事件与刷新回放均渲染 role=\"alert\" 错误卡片、结束 isStreaming，并在恢复或打开设置时正常交互", async () => {
    const sessLive = makeSessionSummary("sess-64-live", "Live Error");
    const sessReplay = makeSessionSummary("sess-64-replay", "Replay Error", "error");
    const sessRecovered = makeSessionSummary("sess-64-recovered", "Recovered Session", "idle");

    const replayEvents: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: sessReplay.id,
        runId: "run-r1",
        timestamp: "2026-11-23T09:10:00.000Z",
        event: {
          type: "message.user",
          messageId: "u-r1",
          content: "Inspect model quota",
          attachments: []
        }
      },
      {
        seq: 2,
        sessionId: sessReplay.id,
        runId: "run-r1",
        timestamp: "2026-11-23T09:10:01.000Z",
        event: {
          type: "token.delta",
          messageId: "ast-r1",
          delta: "Partial response before crash..."
        }
      },
      {
        seq: 3,
        sessionId: sessReplay.id,
        runId: "run-r1",
        timestamp: "2026-11-23T09:10:02.000Z",
        event: {
          type: "error",
          code: "ENGINE_EXECUTION_ERROR",
          message: "Rate limit exceeded (429)",
          recoverable: true
        }
      },
      {
        seq: 4,
        sessionId: sessReplay.id,
        runId: "run-r1",
        timestamp: "2026-11-23T09:10:03.000Z",
        event: {
          type: "session.status",
          status: "error",
          reason: "Rate limit exceeded (429)"
        }
      }
    ];

    const recoveredEvents: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: sessRecovered.id,
        runId: "run-rec-1",
        timestamp: "2026-11-23T09:11:00.000Z",
        event: {
          type: "error",
          code: "ENGINE_EXECUTION_ERROR",
          message: "Old transient failure",
          recoverable: true
        }
      },
      {
        seq: 2,
        sessionId: sessRecovered.id,
        runId: "run-rec-2",
        timestamp: "2026-11-23T09:12:00.000Z",
        event: {
          type: "session.status",
          status: "running"
        }
      },
      {
        seq: 3,
        sessionId: sessRecovered.id,
        runId: "run-rec-2",
        timestamp: "2026-11-23T09:12:01.000Z",
        event: {
          type: "message.completed",
          messageId: "ast-rec-2",
          content: "All good now."
        }
      },
      {
        seq: 4,
        sessionId: sessRecovered.id,
        runId: "run-rec-2",
        timestamp: "2026-11-23T09:12:02.000Z",
        event: {
          type: "session.status",
          status: "idle"
        }
      }
    ];

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        const id = String(params?.sessionId);
        const session =
          id === sessReplay.id ? sessReplay : id === sessRecovered.id ? sessRecovered : sessLive;
        const events =
          id === sessReplay.id ? replayEvents : id === sessRecovered.id ? recoveredEvents : [];
        return { session, events, todos: [], diffs: [], artifacts: [], context: null };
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
      sessions: [sessLive, sessReplay, sessRecovered],
      activeSessionId: sessLive.id,
      activeSessionStatus: "running",
      settings: makeMockSettings(),
      lastSeenSeq: 0
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 实时推送流式片段与未完成工具，随后推送 error 与 session.status: "error"
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 1,
        sessionId: sessLive.id,
        runId: "run-1",
        timestamp: "2026-11-23T09:00:01.000Z",
        event: { type: "message.user", messageId: "u-1", content: "Run check", attachments: [] }
      });
      apply({
        seq: 2,
        sessionId: sessLive.id,
        runId: "run-1",
        timestamp: "2026-11-23T09:00:02.000Z",
        event: { type: "token.delta", messageId: "ast-1", delta: "Checking provider..." }
      });
      apply({
        seq: 3,
        sessionId: sessLive.id,
        runId: "run-1",
        timestamp: "2026-11-23T09:00:03.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-hanging",
          toolName: "read_file",
          args: { file_path: "/secret" },
          category: "filesystem"
        }
      });
      apply({
        seq: 4,
        sessionId: sessLive.id,
        runId: "run-1",
        timestamp: "2026-11-23T09:00:04.000Z",
        event: {
          type: "error",
          code: "ENGINE_EXECUTION_ERROR",
          message: "Invalid API key (401)",
          recoverable: true
        }
      });
      apply({
        seq: 5,
        sessionId: sessLive.id,
        runId: "run-1",
        timestamp: "2026-11-23T09:00:05.000Z",
        event: { type: "session.status", status: "error", reason: "Invalid API key (401)" }
      });
    });

    let state = useHarnessStore.getState();
    expect(state.activeSessionStatus).toBe("error");
    expect(state.messages[1]?.isStreaming).toBe(false);
    expect(state.messages[1]?.toolCalls[0]).toMatchObject({ status: "complete", isError: true });
    expect(state.sessionError).toMatchObject({
      code: "ENGINE_EXECUTION_ERROR",
      message: "Invalid API key (401)"
    });

    const alertCard = await screen.findByTestId("session-error-card");
    expect(alertCard.getAttribute("role")).toBe("alert");
    expect(within(alertCard).getByTestId("session-error-code").textContent).toBe("ENGINE_EXECUTION_ERROR");
    expect(within(alertCard).getByTestId("session-error-message").textContent).toBe("Invalid API key (401)");

    // 点击 Open Settings 非侵入式引导进入设置弹窗
    fireEvent.click(within(alertCard).getByRole("button", { name: /打开设置/ }));
    expect(useHarnessStore.getState().settingsModalOpen).toBe(true);
    act(() => {
      useHarnessStore.getState().setModalOpen("settings", false);
    });

    // 下一轮收到 session.status: "running" 或 "idle" 时自动清除错误卡片
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 6,
        sessionId: sessLive.id,
        runId: "run-2",
        timestamp: "2026-11-23T09:01:00.000Z",
        event: { type: "session.status", status: "running" }
      });
    });
    expect(screen.queryByTestId("session-error-card")).toBeNull();

    // 2. 历史回放路径：选中包含未收尾流式片段与 error 事件的会话
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessReplay.id, false);
    });
    state = useHarnessStore.getState();
    expect(state.messages.find((m) => m.id === "ast-r1")?.isStreaming).toBe(false);
    expect(state.sessionError).toMatchObject({
      code: "ENGINE_EXECUTION_ERROR",
      message: "Rate limit exceeded (429)"
    });
    const replayAlert = await screen.findByTestId("session-error-card");
    expect(within(replayAlert).getByTestId("session-error-message").textContent).toBe(
      "Rate limit exceeded (429)"
    );

    // 3. 历史已恢复到 running -> idle 的会话不保留旧错误卡片
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessRecovered.id, false);
    });
    expect(useHarnessStore.getState().sessionError).toBeNull();
    expect(screen.queryByTestId("session-error-card")).toBeNull();
  });

  it("tool.completed (isError: true) 在胶囊与 Summary 密度下展示明确失败图标、Failed 徽章及错误输出底色", async () => {
    const sess = makeSessionSummary("sess-64-tools", "Tool Failure");
    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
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
      settings: makeMockSettings(),
      lastSeenSeq: 0
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 1,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:00.000Z",
        event: { type: "message.user", messageId: "u-t1", content: "Check files", attachments: [] }
      });
      apply({
        seq: 2,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:01.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-ok",
          toolName: "ls",
          args: { path: "/" },
          category: "filesystem"
        }
      });
      apply({
        seq: 3,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:02.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-ok",
          toolName: "ls",
          result: "README.md",
          durationMs: 12,
          isError: false
        }
      });
      apply({
        seq: 4,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:03.000Z",
        event: {
          type: "tool.started",
          toolCallId: "tc-err",
          toolName: "write_file",
          args: { file_path: "/readonly/out.txt", content: "hi" },
          category: "filesystem"
        }
      });
      apply({
        seq: 5,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:04.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-err",
          toolName: "write_file",
          result: "Error: EACCES permission denied writing /readonly/out.txt",
          durationMs: 18,
          isError: true
        }
      });
      apply({
        seq: 6,
        sessionId: sess.id,
        runId: "run-t1",
        timestamp: "2026-11-23T09:20:05.000Z",
        event: {
          type: "message.completed",
          messageId: "ast_run-t1",
          content: "Write failed due to permissions."
        }
      });
    });

    // 标准密度下常规成功工具折叠在单行动态过程栏内，失败胶囊自动外露并可直接展开查看错误输出
    expect(container.querySelector('[data-tool-name="ls"]')).toBeNull();
    const errCapsule = container.querySelector('[data-tool-name="write_file"]') as HTMLElement;
    expect(errCapsule).toBeTruthy();

    expect(errCapsule.getAttribute("data-tool-status")).toBe("error");
    expect(errCapsule.classList).toContain("border-diff-del-fg");
    expect(within(errCapsule).getByTestId("tool-call-failed-badge").textContent).toBe("失败");
    expect((errCapsule.querySelector("svg") as SVGElement).classList).toContain("text-diff-del-fg");

    // 展开失败胶囊，断言输出区带错误态底色、边框与 .slim-scroll
    fireEvent.click(within(errCapsule).getByRole("button"));
    const errorOutput = within(errCapsule).getByTestId("tool-call-error-output");
    expect(errorOutput.textContent).toContain("EACCES permission denied");
    expect(errorOutput.className).toContain("slim-scroll");
    expect(errorOutput.classList).toContain("bg-diff-del-bg");
    expect(errorOutput.classList).toContain("border-diff-del-fg");
    expect(errorOutput.style.backgroundColor).toBe("");

    // 点击单行过程栏后可展开查看内部已完成的常规工具胶囊
    fireEvent.click(screen.getByTestId("agent-activity-toggle"));
    const okCapsule = container.querySelector('[data-tool-name="ls"]') as HTMLElement;
    expect(okCapsule).toBeTruthy();
    expect(okCapsule.getAttribute("data-tool-status")).toBe("complete");
    expect(within(okCapsule).queryByTestId("tool-call-failed-badge")).toBeNull();
    expect((okCapsule.querySelector("svg") as SVGElement).classList).toContain("text-diff-add-fg");

    // 切换到 Summary 视图密度：成功胶囊折叠隐藏，失败胶囊仍保持可见
    act(() => {
      useHarnessStore.getState().setViewDensity("summary");
    });
    expect(container.querySelector('[data-tool-name="ls"]')).toBeNull();
    expect(container.querySelector('[data-tool-name="write_file"][data-tool-status="error"]')).toBeTruthy();
  });

  it("session.send RPC 失败时保留 pendingAttachments 与输入文本，并展示明确 Toast 与错误卡片", async () => {
    const sess = makeSessionSummary("sess-64-send-fail", "Send Failure");
    const att = makeAttachment("att-64-1", "diagnostic-log.txt");

    const call = vi.fn(async (method: string) => {
      if (method === "session.send") {
        throw new Error("Gateway timeout (504)");
      }
      if (method === "session.list") {
        return [sess];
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
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      pendingAttachments: [att],
      sessionDrafts: {
        [sess.id]: { inlineComments: [], pendingAttachments: [att] }
      },
      settings: makeMockSettings()
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 直接调用 store.sendMessage 失败：不抛未捕获异常、保留附件并给出 Toast 与错误卡片
    let sentOk = true;
    await act(async () => {
      sentOk = await useHarnessStore.getState().sendMessage("Analyze log attachment");
    });
    expect(sentOk).toBe(false);
    expect(useHarnessStore.getState().pendingAttachments).toEqual([att]);
    expect(useHarnessStore.getState().sessionDrafts[sess.id]?.pendingAttachments).toEqual([att]);
    expect(useHarnessStore.getState().toastMessage?.text).toContain("Gateway timeout (504)");
    expect(useHarnessStore.getState().sessionError).toMatchObject({
      code: "SEND_MESSAGE_ERROR",
      message: "Gateway timeout (504)"
    });
    expect(within(screen.getByTestId("composer-attachments-bar")).getByText("diagnostic-log.txt")).toBeTruthy();
    expect(within(screen.getByTestId("session-error-card")).getByText("Gateway timeout (504)")).toBeTruthy();

    // 2. 通过 Composer UI 点击发送失败：输入文字与附件条均自动保留
    const textarea = screen.getByPlaceholderText("输入 / 查看快捷命令") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Retry sending with attachment" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect((screen.getByPlaceholderText("输入 / 查看快捷命令") as HTMLTextAreaElement).value).toBe(
        "Retry sending with attachment"
      );
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual([att]);
    expect(within(screen.getByTestId("composer-attachments-bar")).getByText("diagnostic-log.txt")).toBeTruthy();
  });

  it("用户消息气泡在实时事件与刷新回放中均展示附件胶囊、类型图标与完整文件名 tooltip（Issue #65）", async () => {
    const sessLive = makeSessionSummary("sess-65-live", "Live Attachments");
    const sessReplay = makeSessionSummary("sess-65-replay", "Replay Attachments");
    const longFileName =
      "very-long-architecture-specification-document-v2-final-reviewed-2026-edition.pdf";
    const fileAtt = {
      id: "att-65-file",
      kind: "file" as const,
      name: longFileName,
      path: `/.tracking-harness/uploads/${longFileName}`,
      mimeType: "application/pdf",
      sizeBytes: 15360
    };
    const imgAtt = {
      id: "att-65-img",
      kind: "image" as const,
      name: "wireframe-preview.png",
      path: "/.tracking-harness/uploads/wireframe-preview.png",
      mimeType: "image/png",
      sizeBytes: 24576
    };

    const replayEvents: HarnessEventEnvelope[] = [
      {
        seq: 1,
        sessionId: sessReplay.id,
        runId: "run-replay-65",
        timestamp: "2026-11-23T10:00:00.000Z",
        event: {
          type: "message.user",
          messageId: "u-replay-att-only",
          content: "",
          attachments: [imgAtt]
        }
      },
      {
        seq: 2,
        sessionId: sessReplay.id,
        runId: "run-replay-65",
        timestamp: "2026-11-23T10:00:01.000Z",
        event: {
          type: "message.completed",
          messageId: "ast-replay-65",
          content: "Inspected wireframe-preview.png."
        }
      },
      {
        seq: 3,
        sessionId: sessReplay.id,
        runId: "run-replay-65-2",
        timestamp: "2026-11-23T10:00:02.000Z",
        event: {
          type: "message.user",
          messageId: "u-replay-text-att",
          content: "Please review both files",
          attachments: [fileAtt, imgAtt]
        }
      }
    ];

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        if (params?.sessionId === sessReplay.id) {
          return {
            session: sessReplay,
            events: replayEvents,
            todos: [],
            diffs: [],
            artifacts: [],
            context: null
          };
        }
        return {
          session: sessLive,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null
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
      sessions: [sessLive, sessReplay],
      activeSessionId: sessLive.id,
      activeSessionStatus: "idle",
      messages: [],
      settings: makeMockSettings()
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 实时推送带文本与附件的用户消息，以及纯附件用户消息
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 1,
        sessionId: sessLive.id,
        runId: "run-live-65",
        timestamp: "2026-11-23T10:01:00.000Z",
        event: {
          type: "message.user",
          messageId: "u-live-text-att",
          content: "Check attached spec and mockup",
          attachments: [fileAtt, imgAtt]
        }
      });
      apply({
        seq: 2,
        sessionId: sessLive.id,
        runId: "run-live-65-2",
        timestamp: "2026-11-23T10:01:05.000Z",
        event: {
          type: "message.user",
          messageId: "u-live-att-only",
          content: "",
          attachments: [imgAtt]
        }
      });
    });

    const liveTextAttRow = container.querySelector('[data-user-message-id="u-live-text-att"]') as HTMLElement;
    expect(liveTextAttRow).toBeTruthy();
    expect(within(liveTextAttRow).getByText("Check attached spec and mockup")).toBeTruthy();
    const livePills = within(liveTextAttRow).getByTestId("user-message-attachments");
    const longPill = livePills.querySelector(`[data-attachment-id="${fileAtt.id}"]`) as HTMLElement;
    expect(longPill).toBeTruthy();
    expect(longPill.getAttribute("title")).toBe(longFileName);
    expect(longPill.querySelector("span.truncate")?.textContent).toBe(longFileName);
    expect(within(longPill).getByText("15 KB")).toBeTruthy();
    const imgPill = livePills.querySelector(`[data-attachment-id="${imgAtt.id}"]`) as HTMLElement;
    expect(imgPill.getAttribute("data-attachment-kind")).toBe("image");
    expect(imgPill.getAttribute("title")).toBe("wireframe-preview.png");
    expect(within(imgPill).getByText("24 KB")).toBeTruthy();

    // 纯附件用户消息不应渲染多余空白 <p> 段落
    const liveAttOnlyRow = container.querySelector('[data-user-message-id="u-live-att-only"]') as HTMLElement;
    expect(liveAttOnlyRow).toBeTruthy();
    expect(liveAttOnlyRow.querySelector("p")).toBeNull();
    expect(within(liveAttOnlyRow).getByText("wireframe-preview.png")).toBeTruthy();

    // 2. 切换/回放历史会话：通过 buildMessagesFromEvents 渲染完全一致的附件胶囊
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessReplay.id, true);
    });

    const replayAttOnlyRow = container.querySelector('[data-user-message-id="u-replay-att-only"]') as HTMLElement;
    expect(replayAttOnlyRow).toBeTruthy();
    expect(replayAttOnlyRow.querySelector("p")).toBeNull();
    expect(within(replayAttOnlyRow).getByTestId("user-message-attachments")).toBeTruthy();
    expect(within(replayAttOnlyRow).getByText("wireframe-preview.png")).toBeTruthy();

    const replayTextAttRow = container.querySelector('[data-user-message-id="u-replay-text-att"]') as HTMLElement;
    expect(replayTextAttRow).toBeTruthy();
    expect(within(replayTextAttRow).getByText("Please review both files")).toBeTruthy();
    const replayPills = within(replayTextAttRow).getByTestId("user-message-attachments");
    expect(replayPills.querySelector(`[data-attachment-id="${fileAtt.id}"]`)?.getAttribute("title")).toBe(
      longFileName
    );
    expect(replayPills.querySelector(`[data-attachment-id="${imgAtt.id}"]`)).toBeTruthy();
  });

  it("仅挂载附件不输入文字时可点击发送与按 Enter 发送，兼顾未配置模型提示、isRunning 禁用与失败保留（Issue #65）", async () => {
    const sess = makeSessionSummary("sess-65-send-only", "Attachment Only Send");
    const att1 = {
      id: "att-65-only-1",
      kind: "image" as const,
      name: "diagram-only.png",
      path: "/.tracking-harness/uploads/diagram-only.png",
      mimeType: "image/png",
      sizeBytes: 4096
    };
    const att2 = makeAttachment("att-65-only-2", "notes-only.txt");
    let failNextSend = false;
    const sentPayloads: Array<Record<string, unknown>> = [];

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.send") {
        if (failNextSend) {
          throw new Error("Simulated network error");
        }
        sentPayloads.push(params ?? {});
        const attachments = (params?.attachments as Array<typeof att1>) ?? [];
        useHarnessStore.getState().applyEventEnvelope({
          seq: sentPayloads.length,
          sessionId: sess.id,
          runId: `run-65-${sentPayloads.length}`,
          timestamp: new Date().toISOString(),
          event: {
            type: "message.user",
            messageId: `u-65-${sentPayloads.length}`,
            content: String(params?.content ?? ""),
            attachments
          }
        });
        return { runId: `run-65-${sentPayloads.length}`, accepted: true };
      }
      if (method === "session.list") {
        return [sess];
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
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      pendingAttachments: [],
      settings: {
        ...makeMockSettings(),
        activeModelId: "",
        models: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);
    const sendButton = screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement;
    const textarea = screen.getByPlaceholderText("输入 / 查看快捷命令") as HTMLTextAreaElement;

    // 1. 无文本且无附件时按钮禁用
    expect(sendButton.disabled).toBe(true);

    // 2. 挂载附件后即使无文本也解锁发送；未配置模型时点击发送提示配置模型而非发出 RPC
    act(() => {
      useHarnessStore.getState().addPendingAttachment(att1);
    });
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    expect(
      screen.getByText(/暂未配置(?:可用|已启用的)模型，请先在设置中添加供应商并启用模型。/)
    ).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());

    // 3. 运行态（isRunning）下即使有附件仍禁用发送按钮
    act(() => {
      useHarnessStore.setState({
        settings: makeMockSettings(),
        activeSessionStatus: "running"
      });
    });
    expect(sendButton.disabled).toBe(true);

    // 4. 恢复 idle 后点击 Send 按钮发送纯附件消息
    act(() => {
      useHarnessStore.setState({ activeSessionStatus: "idle" });
    });
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(sentPayloads).toHaveLength(1);
    });
    expect(sentPayloads[0]).toEqual({
      sessionId: sess.id,
      content: "",
      attachments: [att1]
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual([]);
    expect(sendButton.disabled).toBe(true);
    const firstBubble = container.querySelector('[data-user-message-id="u-65-1"]') as HTMLElement;
    expect(firstBubble).toBeTruthy();
    expect(firstBubble.querySelector("p")).toBeNull();
    expect(within(firstBubble).getByText("diagram-only.png")).toBeTruthy();

    // 5. 仅挂载附件且仅输入空格后按 Enter：先测试 RPC 失败时保留附件，再测试重试成功发送
    act(() => {
      useHarnessStore.getState().addPendingAttachment(att2);
    });
    failNextSend = true;
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      expect(screen.getByTestId("session-error-card")).toBeTruthy();
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual([att2]);

    failNextSend = false;
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      expect(sentPayloads).toHaveLength(2);
    });
    expect(sentPayloads[1]).toEqual({
      sessionId: sess.id,
      content: "",
      attachments: [att2]
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual([]);
    const secondBubble = container.querySelector('[data-user-message-id="u-65-2"]') as HTMLElement;
    expect(secondBubble).toBeTruthy();
    expect(within(secondBubble).getByText("notes-only.txt")).toBeTruthy();
  });

  it("中断挂起期工具胶囊展示等待输入态而非绿色完成，刷新回放与恢复转绿表现一致（Issue #68）", async () => {
    const sessLive = makeSessionSummary("sess-68-live", "Live Clarify");
    const sessReplay = makeSessionSummary("sess-68-replay", "Replay Clarify", "awaiting_clarification");
    const sessLegacyReplay = makeSessionSummary(
      "sess-68-legacy",
      "Legacy Clarify",
      "awaiting_clarification"
    );
    const sessResumed = makeSessionSummary("sess-68-resumed", "Resumed Mid Run", "running");

    const buildReplayEvents = (
      sessionId: string,
      includePrematureMessageCompleted: boolean,
      includeResumeRunning = false
    ): HarnessEventEnvelope[] => {
      const ts = "2026-11-24T08:00:00.000Z";
      const list: HarnessEventEnvelope[] = [
        {
          seq: 1,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: { type: "message.user", messageId: "u-1", content: "[clarify] audit", attachments: [] }
        },
        {
          seq: 2,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: { type: "session.status", status: "running" }
        },
        {
          seq: 3,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: { type: "reasoning.delta", messageId: "ast-1", delta: "Checking files first." }
        },
        {
          seq: 4,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: {
            type: "tool.started",
            toolCallId: "tc-ls",
            toolName: "ls",
            args: { path: "/" },
            category: "filesystem"
          }
        },
        {
          seq: 5,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: {
            type: "tool.completed",
            toolCallId: "tc-ls",
            toolName: "ls",
            result: "README.md",
            durationMs: 5,
            isError: false
          }
        },
        {
          seq: 6,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: {
            type: "tool.started",
            toolCallId: "tc-clarify",
            toolName: "request_clarification",
            args: { title: "Clarify task scope" },
            category: "system"
          }
        },
        {
          seq: 7,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: { type: "session.status", status: "awaiting_clarification" }
        },
        {
          seq: 8,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: {
            type: "clarification.requested",
            interruptId: "int-68-1",
            title: "Clarify task scope",
            questions: [
              {
                id: "output_format",
                question: "Which output format should be generated?",
                multiSelect: false,
                allowFreeText: true,
                options: [
                  { id: "md", label: "Markdown Report", recommended: true },
                  { id: "json", label: "Structured JSON" }
                ]
              }
            ]
          }
        }
      ];
      if (includePrematureMessageCompleted) {
        list.push({
          seq: 9,
          sessionId,
          runId: "run-r1",
          timestamp: ts,
          event: {
            type: "message.completed",
            messageId: "ast-1",
            content: "",
            reasoning: "Checking files first."
          }
        });
      }
      if (includeResumeRunning) {
        list.push({
          seq: 10,
          sessionId,
          runId: "run-r2",
          timestamp: ts,
          event: { type: "session.status", status: "running" }
        });
      }
      return list;
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "");
        if (sid === sessReplay.id) {
          return {
            session: sessReplay,
            events: buildReplayEvents(sessReplay.id, false),
            todos: [],
            diffs: [],
            artifacts: []
          };
        }
        if (sid === sessLegacyReplay.id) {
          return {
            session: sessLegacyReplay,
            events: buildReplayEvents(sessLegacyReplay.id, true),
            todos: [],
            diffs: [],
            artifacts: []
          };
        }
        if (sid === sessResumed.id) {
          return {
            session: sessResumed,
            events: buildReplayEvents(sessResumed.id, false, true),
            todos: [],
            diffs: [],
            artifacts: []
          };
        }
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
      sessions: [sessLive, sessReplay, sessLegacyReplay, sessResumed],
      activeSessionId: sessLive.id,
      activeSessionStatus: "idle",
      viewDensity: "normal",
      settings: makeMockSettings(),
      lastSeenSeq: 0
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 实时流路径：已完成前置工具为绿色 complete，挂起工具为 awaiting-input 且带陶土橙等待图标与徽章
    act(() => {
      for (const env of buildReplayEvents(sessLive.id, false)) {
        useHarnessStore.getState().applyEventEnvelope(env);
      }
    });

    // 标准密度下等待输入的工具胶囊自动外露，已完成常规工具折叠在单行过程栏中，展开后可见绿色 complete
    expect(container.querySelector('[data-tool-name="ls"]')).toBeNull();
    const clarifyCapsule = container.querySelector('[data-tool-name="request_clarification"]') as HTMLElement;
    expect(clarifyCapsule).toBeTruthy();
    fireEvent.click(screen.getByTestId("agent-activity-toggle"));
    const lsCapsule = container.querySelector('[data-tool-name="ls"]') as HTMLElement;
    expect(lsCapsule.getAttribute("data-tool-status")).toBe("complete");
    expect((lsCapsule.querySelector("svg") as SVGElement).classList).toContain("text-diff-add-fg");

    expect(clarifyCapsule.getAttribute("data-tool-status")).toBe("awaiting-input");
    expect(within(clarifyCapsule).getByTestId("tool-call-awaiting-badge").textContent).toBe(
      "等待输入"
    );
    expect((clarifyCapsule.querySelector("svg") as SVGElement).classList).toContain("text-accent");
    expect(screen.getByText("Clarify task scope")).toBeTruthy();

    // Summary 密度下仍保留 awaiting-input 胶囊，已完成胶囊则折叠
    act(() => {
      useHarnessStore.getState().setViewDensity("summary");
    });
    expect(container.querySelector('[data-tool-name="ls"]')).toBeNull();
    expect(
      container.querySelector('[data-tool-name="request_clarification"][data-tool-status="awaiting-input"]')
    ).toBeTruthy();
    act(() => {
      useHarnessStore.getState().setViewDensity("normal");
    });

    // 2. 刷新回放路径（含历史提前 message.completed 日志）均保持等待输入态一致
    for (const replayId of [sessReplay.id, sessLegacyReplay.id]) {
      await act(async () => {
        await useHarnessStore.getState().selectSession(replayId, false);
      });
      const replayedCapsule = container.querySelector(
        '[data-tool-name="request_clarification"]'
      ) as HTMLElement;
      expect(replayedCapsule.getAttribute("data-tool-status")).toBe("awaiting-input");
      expect(within(replayedCapsule).getByTestId("tool-call-awaiting-badge").textContent).toBe(
        "等待输入"
      );
      expect(screen.getByText("Clarify task scope")).toBeTruthy();
    }

    // 3. 恢复后进入 running 状态，刷新回放不再残存幽灵澄清卡片，单行过程栏实时展示正在请求澄清
    await act(async () => {
      await useHarnessStore.getState().selectSession(sessResumed.id, false);
    });
    expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    expect(screen.queryByText("Clarify task scope")).toBeNull();
    expect(screen.getByTestId("agent-activity-label").textContent).toContain("正在请求需求澄清");
    fireEvent.click(screen.getByTestId("agent-activity-toggle"));
    expect(
      container.querySelector('[data-tool-name="request_clarification"]')?.getAttribute("data-tool-status")
    ).toBe("running");

    // 4. 实时流收到 tool.completed + idle 后转为绿色完成态
    act(() => {
      const apply = useHarnessStore.getState().applyEventEnvelope;
      apply({
        seq: 11,
        sessionId: sessResumed.id,
        runId: "run-r2",
        timestamp: "2026-11-24T08:00:05.000Z",
        event: {
          type: "tool.completed",
          toolCallId: "tc-clarify",
          toolName: "request_clarification",
          result: '{"status":"clarified"}',
          durationMs: 25,
          isError: false
        }
      });
      apply({
        seq: 12,
        sessionId: sessResumed.id,
        runId: "run-r2",
        timestamp: "2026-11-24T08:00:06.000Z",
        event: {
          type: "message.completed",
          messageId: "ast-2",
          content: "Report generated."
        }
      });
      apply({
        seq: 13,
        sessionId: sessResumed.id,
        runId: "run-r2",
        timestamp: "2026-11-24T08:00:07.000Z",
        event: { type: "session.status", status: "idle" }
      });
    });

    const settledCapsule = container.querySelector(
      '[data-tool-name="request_clarification"]'
    ) as HTMLElement;
    expect(settledCapsule.getAttribute("data-tool-status")).toBe("complete");
    expect(within(settledCapsule).queryByTestId("tool-call-awaiting-badge")).toBeNull();
    expect((settledCapsule.querySelector("svg") as SVGElement).classList).toContain("text-diff-add-fg");

    // 5. 验证 awaiting_approval 与 awaiting_takeover 工具胶囊同样显示等待输入态
    act(() => {
      useHarnessStore.setState({
        activeSessionStatus: "awaiting_approval",
        pendingInterrupt: {
          kind: "approval",
          interruptId: "int-app-68",
          toolName: "write_file",
          args: { file_path: "/x.txt" },
          description: "Approve write_file"
        },
        messages: [
          {
            id: "ast-app",
            role: "assistant",
            text: "",
            toolCalls: [
              {
                toolCallId: "tc-app",
                toolName: "write_file",
                args: { file_path: "/x.txt" },
                category: "filesystem",
                status: "running"
              }
            ],
            diffs: [],
            artifacts: [],
            createdAt: "2026-11-24T08:01:00.000Z",
            isStreaming: true
          }
        ]
      });
    });
    expect(
      container.querySelector('[data-tool-name="write_file"]')?.getAttribute("data-tool-status")
    ).toBe("awaiting-input");

    act(() => {
      useHarnessStore.setState({
        activeSessionStatus: "awaiting_takeover",
        pendingInterrupt: {
          kind: "takeover",
          interruptId: "int-take-68",
          reason: "captcha",
          url: "https://example.com/login",
          message: "Solve captcha"
        },
        messages: [
          {
            id: "ast-take",
            role: "assistant",
            text: "",
            toolCalls: [
              {
                toolCallId: "tc-take",
                toolName: "browser_request_takeover",
                args: {},
                category: "browser",
                status: "running"
              }
            ],
            diffs: [],
            artifacts: [],
            createdAt: "2026-11-24T08:02:00.000Z",
            isStreaming: true
          }
        ]
      });
    });
    expect(
      container
        .querySelector('[data-tool-name="browser_request_takeover"]')
        ?.getAttribute("data-tool-status")
    ).toBe("awaiting-input");
  });

  it("中断挂起期间锁定 Composer 普通消息发送与 store.sendMessage 并发入口，同时保留 / 本地指令（Issue #68）", async () => {
    const sess = makeSessionSummary("sess-68-composer", "Composer Guard", "awaiting_clarification");
    const newSess = makeSessionSummary("sess-68-new", "New Session", "idle");
    const att = makeAttachment("att-68-guard", "spec.md");

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.sideChat") {
        return { sideChatId: String(params?.sideChatId ?? "s1"), answer: "Side explanation" };
      }
      if (method === "session.create") {
        return newSess;
      }
      if (method === "session.get") {
        return { session: newSess, events: [], todos: [], diffs: [], artifacts: [] };
      }
      if (method === "session.list") {
        return [sess, newSess];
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
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "awaiting_clarification",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-guard-1",
        title: "Clarify task scope",
        questions: [
          {
            id: "fmt",
            question: "Select format",
            multiSelect: false,
            allowFreeText: false,
            options: [{ id: "md", label: "Markdown" }]
          }
        ]
      },
      messages: [
        {
          id: "u-guard",
          role: "user",
          text: "[clarify] test",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: "2026-11-24T08:05:00.000Z"
        }
      ],
      settings: makeMockSettings(),
      sideChatOpen: false,
      sideChatMessages: []
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 引导条与输入框占位符提示等待上方确认
    expect(screen.getByTestId("composer-interrupt-guard").textContent).toContain(
      "等待你在上方回答澄清问题后继续"
    );
    const textarea = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    expect(textarea.placeholder).toBe("请先处理上方的待确认提示...");
    const sendButton = screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement;

    // 2. 输入普通消息或挂载附件时禁用发送按钮，按 Enter 也不会触发 session.send
    fireEvent.change(textarea, { target: { value: "Bypass clarification card" } });
    expect(sendButton.disabled).toBe(true);
    fireEvent.keyDown(textarea, { key: "Enter" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());
    expect(useHarnessStore.getState().pendingInterrupt?.interruptId).toBe("int-guard-1");

    act(() => {
      useHarnessStore.getState().addPendingAttachment(att);
    });
    expect(sendButton.disabled).toBe(true);

    // 3. 直接调用 store.sendMessage 同样被拒绝，且保留 pendingInterrupt 与附件
    let directSendOk = true;
    await act(async () => {
      directSendOk = await useHarnessStore.getState().sendMessage("Direct store bypass");
    });
    expect(directSendOk).toBe(false);
    expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());
    expect(useHarnessStore.getState().pendingInterrupt?.interruptId).toBe("int-guard-1");
    expect(useHarnessStore.getState().pendingAttachments).toEqual([att]);

    // 4. 保留 / 本地指令：/side 与 /new 在中断挂起期间均可正常执行
    fireEvent.change(textarea, { target: { value: "/side explain options" } });
    expect(sendButton.disabled).toBe(false);
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "session.sideChat",
        expect.objectContaining({ sessionId: sess.id, prompt: "explain options" })
      );
    });

    fireEvent.change(textarea, { target: { value: "/new" } });
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    await waitFor(() => {
      expect(useHarnessStore.getState().activeSessionId).toBeNull();
      expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    });
    expect(call).not.toHaveBeenCalledWith("session.create", expect.anything());
    expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());

    // 复位 sideChat 状态避免影响后续用例
    act(() => {
      useHarnessStore.setState({ sideChatOpen: false, sideChatMessages: [] });
    });
  });
});

describe("Control Center auth, BYOK providers & workspace sidebar", () => {
  it("LoginView renders browser SSO guide without embedded password inputs and triggers startBrowserSsoLogin", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      setControlCenterUrl: prev.setControlCenterUrl,
      checkControlCenterStatus: prev.checkControlCenterStatus,
      startBrowserSsoLogin: prev.startBrowserSsoLogin,
      cancelBrowserSsoLogin: prev.cancelBrowserSsoLogin
    };

    const checkStatus = vi
      .fn()
      .mockResolvedValueOnce({
        initialized: false,
        oidcEnabled: false,
        registrationAllowed: false,
        portalUrl: "http://127.0.0.1:17722"
      })
      .mockResolvedValueOnce({
        initialized: true,
        oidcEnabled: false,
        registrationAllowed: false,
        portalUrl: "http://127.0.0.1:17722"
      });
    const setCcUrlSpy = vi.fn();
    const startSsoSpy = vi.fn(async () => {});
    const cancelSsoSpy = vi.fn(async () => {});

    try {
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        authError: null,
        ssoFlowState: "idle",
        ssoAuthorizeUrl: null,
        controlCenterUrl: "http://127.0.0.1:17721",
        controlCenterPortalUrl: "http://127.0.0.1:17722",
        setControlCenterUrl: setCcUrlSpy,
        checkControlCenterStatus: checkStatus,
        startBrowserSsoLogin: startSsoSpy,
        cancelBrowserSsoLogin: cancelSsoSpy
      });

      const bridge = createBrowserPlatformBridge({
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        defaultControlCenterPortalUrl: "http://127.0.0.1:17722",
        requireControlCenterAuth: true
      });

      const firstRender = render(<LoginView platformBridge={bridge} />);
      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "Tracking Harness" })).toBeTruthy();
        expect(screen.getByRole("button", { name: /前往浏览器初始化并登录/ })).toBeTruthy();
      });
      expect(screen.queryByLabelText("Control Center URL")).toBeNull();
      expect(screen.queryByLabelText("Email")).toBeNull();
      expect(screen.queryByLabelText("Password")).toBeNull();
      expect(screen.queryByText(/通过浏览器中控门户/)).toBeNull();
      expect(screen.queryByText(/首次部署将在浏览器/)).toBeNull();
      expect(screen.queryByText(/点击下方按钮后/)).toBeNull();
      expect(screen.queryByText(/中控门户地址/)).toBeNull();
      expect(setCcUrlSpy).toHaveBeenCalledWith("http://127.0.0.1:17721");
      expect(checkStatus).toHaveBeenCalledWith("http://127.0.0.1:17721");

      fireEvent.click(screen.getByTestId("sso-browser-login-btn"));
      await waitFor(() => {
        expect(startSsoSpy).toHaveBeenCalledTimes(1);
      });

      firstRender.unmount();

      useHarnessStore.setState({
        ssoFlowState: "waiting_browser",
        ssoAuthorizeUrl: "http://127.0.0.1:17722/sso/authorize?state=abc"
      });
      render(<LoginView platformBridge={bridge} />);
      const waitingPanel = screen.getByTestId("sso-waiting-browser-panel");
      expect(waitingPanel).toBeTruthy();
      expect(within(waitingPanel).getByText("在浏览器中完成登录")).toBeTruthy();
      expect(screen.queryByText(/已为您打开中控门户网页/)).toBeNull();
      expect(screen.queryByTestId("sso-manual-url-box")).toBeNull();
      expect(screen.getByRole("button", { name: "重新打开" })).toBeTruthy();
      const copyBtn = screen.getByRole("button", { name: "复制链接" });
      expect(copyBtn).toBeTruthy();
      fireEvent.click(copyBtn);
      await waitFor(() => {
        expect(screen.getByTestId("sso-manual-url-box").textContent).toContain(
          "http://127.0.0.1:17722/sso/authorize?state=abc"
        );
      });
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(cancelSsoSpy).toHaveBeenCalledTimes(1);

      cleanup();
      useHarnessStore.setState({ ssoFlowState: "idle", ssoAuthorizeUrl: null });
      render(<LoginView platformBridge={{ ...bridge, isDesktop: true, platform: "windows" }} />);
      expect(screen.queryByLabelText("Control Center URL")).toBeNull();
      expect(screen.queryByText(/桌面端通过本地守护进程在本地运行/)).toBeNull();
    } finally {
      useHarnessStore.setState(realActions);
    }
  });

  it("LoginView renders frameless drag regions and window controls on Desktop without affecting Web", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      setControlCenterUrl: prev.setControlCenterUrl,
      checkControlCenterStatus: prev.checkControlCenterStatus,
      startBrowserSsoLogin: prev.startBrowserSsoLogin,
      cancelBrowserSsoLogin: prev.cancelBrowserSsoLogin
    };

    const minimizeWindow = vi.fn(async () => {});
    const toggleMaximizeWindow = vi.fn(async () => {});
    const closeWindow = vi.fn(async () => {});
    const checkStatus = vi.fn(async () => ({
      initialized: true,
      oidcEnabled: false,
      registrationAllowed: false,
      portalUrl: "http://127.0.0.1:17722"
    }));

    try {
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        authError: null,
        ssoFlowState: "idle",
        ssoAuthorizeUrl: null,
        controlCenterUrl: "http://127.0.0.1:17721",
        controlCenterPortalUrl: "http://127.0.0.1:17722",
        setControlCenterUrl: vi.fn(),
        checkControlCenterStatus: checkStatus,
        startBrowserSsoLogin: vi.fn(async () => {}),
        cancelBrowserSsoLogin: vi.fn(async () => {})
      });

      const webBridge = createBrowserPlatformBridge({
        isDesktop: false,
        platform: "web",
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        defaultControlCenterPortalUrl: "http://127.0.0.1:17722",
        requireControlCenterAuth: true
      });
      const desktopBridge = {
        ...webBridge,
        isDesktop: true,
        platform: "windows" as const,
        minimizeWindow,
        toggleMaximizeWindow,
        closeWindow
      };

      // 1. Web 模式不渲染桌面顶栏、窗口控制按钮及拖拽区域
      const webRender = render(<LoginView platformBridge={webBridge} />);
      expect(screen.queryByTestId("login-window-header")).toBeNull();
      expect(screen.queryByTestId("desktop-window-controls")).toBeNull();
      expect(document.querySelector("[data-tauri-drag-region]")).toBeNull();
      webRender.unmount();

      // 2. Desktop idle 状态：渲染拖拽顶栏、画布拖拽区、唯一窗口控制按钮与卡片免拖拽标记
      const idleRender = render(<LoginView platformBridge={desktopBridge} />);
      await waitFor(() => {
        expect(screen.getByTestId("login-window-header")).toBeTruthy();
      });
      const header = screen.getByTestId("login-window-header");
      const canvas = screen.getByTestId("login-drag-canvas");
      expect(header.hasAttribute("data-tauri-drag-region")).toBe(true);
      expect(canvas.hasAttribute("data-tauri-drag-region")).toBe(true);
      expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);
      const card = canvas.querySelector('[data-tauri-drag-region="false"]');
      expect(card).toBeTruthy();
      expect(card?.hasAttribute("data-no-drag")).toBe(true);

      fireEvent.click(within(header).getByRole("button", { name: "最小化" }));
      fireEvent.click(within(header).getByRole("button", { name: "最大化" }));
      fireEvent.click(within(header).getByRole("button", { name: "关闭窗口" }));
      expect(minimizeWindow).toHaveBeenCalledTimes(1);
      expect(toggleMaximizeWindow).toHaveBeenCalledTimes(1);
      expect(closeWindow).toHaveBeenCalledTimes(1);
      idleRender.unmount();

      // 3. Desktop waiting_browser 状态
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        ssoFlowState: "waiting_browser",
        ssoAuthorizeUrl: "http://127.0.0.1:17722/sso/authorize?state=xyz"
      });
      const waitingRender = render(<LoginView platformBridge={desktopBridge} />);
      expect(screen.getByTestId("login-window-header").hasAttribute("data-tauri-drag-region")).toBe(true);
      expect(screen.getByTestId("login-drag-canvas").hasAttribute("data-tauri-drag-region")).toBe(true);
      expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);
      expect(screen.getByTestId("login-drag-canvas").querySelector('[data-tauri-drag-region="false"]')).toBeTruthy();
      waitingRender.unmount();

      // 4. Desktop checking / exchanging 状态
      for (const statePatch of [
        { authStatus: "checking" as const, ssoFlowState: "idle" as const },
        { authStatus: "unauthenticated" as const, ssoFlowState: "exchanging" as const }
      ]) {
        useHarnessStore.setState(statePatch);
        const loadingRender = render(<LoginView platformBridge={desktopBridge} />);
        expect(screen.getByTestId("login-window-header").hasAttribute("data-tauri-drag-region")).toBe(true);
        expect(screen.getByTestId("login-drag-canvas").hasAttribute("data-tauri-drag-region")).toBe(true);
        expect(screen.getAllByTestId("desktop-window-controls")).toHaveLength(1);
        loadingRender.unmount();
      }
    } finally {
      useHarnessStore.setState(realActions);
    }
  });

  it("startBrowserSsoLogin supports Desktop loopback flow and exchanges PKCE code", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      checkControlCenterStatus: prev.checkControlCenterStatus,
      completeSsoExchange: prev.completeSsoExchange
    };
    const startLoopback = vi.fn(async () => ({
      port: 54321,
      redirectUri: "http://127.0.0.1:54321/auth/callback"
    }));
    let capturedUrl = "";
    const openExternalUrl = vi.fn(async (url: string) => {
      capturedUrl = url;
    });
    const awaitLoopback = vi.fn(async (expectedState: string) => ({
      code: "sso_" + "a".repeat(32),
      state: expectedState
    }));
    const completeSsoExchange = vi.fn(async () => {});

    try {
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        controlCenterUrl: "http://127.0.0.1:17721",
        controlCenterPortalUrl: "http://127.0.0.1:17722",
        platformBridge: createBrowserPlatformBridge({
          isDesktop: true,
          platform: "windows",
          runtimeMode: "local-daemon",
          defaultControlCenterUrl: "http://127.0.0.1:17721",
          defaultControlCenterPortalUrl: "http://127.0.0.1:17722",
          startSsoLoopback: startLoopback,
          awaitSsoLoopback: awaitLoopback,
          openExternalUrl
        }),
        checkControlCenterStatus: vi.fn(async () => ({
          initialized: true,
          oidcEnabled: false,
          registrationAllowed: false,
          portalUrl: "http://127.0.0.1:17722"
        })),
        completeSsoExchange
      });

      await useHarnessStore.getState().startBrowserSsoLogin();

      expect(startLoopback).toHaveBeenCalledTimes(1);
      expect(openExternalUrl).toHaveBeenCalledTimes(1);
      const parsedAuthUrl = new URL(capturedUrl);
      expect(parsedAuthUrl.origin).toBe("http://127.0.0.1:17722");
      expect(parsedAuthUrl.pathname).toBe("/sso/authorize");
      expect(parsedAuthUrl.searchParams.get("client")).toBe("desktop");
      expect(parsedAuthUrl.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:54321/auth/callback");
      expect(parsedAuthUrl.searchParams.get("code_challenge_method")).toBe("S256");

      expect(completeSsoExchange).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "sso_" + "a".repeat(32),
          redirectUri: "http://127.0.0.1:54321/auth/callback",
          clientType: "desktop"
        })
      );
    } finally {
      useHarnessStore.setState(realActions);
    }
  });

  it("handles browser popup postMessage callback with origin/state validation and same-page /auth/callback redirect", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      checkControlCenterStatus: prev.checkControlCenterStatus,
      completeSsoExchange: prev.completeSsoExchange
    };
    const completeSsoExchange = vi.fn(async () => {});
    let openedUrl = "";
    const mockPopup = { closed: false, close: vi.fn() } as unknown as Window;
    const openSpy = vi.spyOn(window, "open").mockImplementation((url) => {
      openedUrl = String(url ?? "");
      return mockPopup;
    });

    try {
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        controlCenterUrl: "http://127.0.0.1:17721",
        controlCenterPortalUrl: "http://127.0.0.1:17722",
        platformBridge: createBrowserPlatformBridge({
          defaultControlCenterUrl: "http://127.0.0.1:17721",
          defaultControlCenterPortalUrl: "http://127.0.0.1:17722",
          requireControlCenterAuth: true
        }),
        checkControlCenterStatus: vi.fn(async () => ({
          initialized: true,
          oidcEnabled: false,
          registrationAllowed: false,
          portalUrl: "http://127.0.0.1:17722"
        })),
        completeSsoExchange
      });

      await useHarnessStore.getState().startBrowserSsoLogin();
      const state = new URL(openedUrl).searchParams.get("state")!;
      expect(useHarnessStore.getState().ssoFlowState).toBe("waiting_browser");

      // 1. 非同源消息必须被忽略
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://evil.example.com",
          data: { type: "th-sso-callback", code: "sso_bad", state }
        })
      );
      expect(completeSsoExchange).not.toHaveBeenCalled();

      // 2. 错误 state 必须被忽略
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: { type: "th-sso-callback", code: "sso_wrong_state", state: "wrong-state" }
        })
      );
      expect(completeSsoExchange).not.toHaveBeenCalled();

      // 3. 合法同源 + state 匹配消息触发换取
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: { type: "th-sso-callback", code: "sso_" + "b".repeat(32), state }
        })
      );
      await waitFor(() => {
        expect(completeSsoExchange).toHaveBeenCalledWith(
          expect.objectContaining({
            code: "sso_" + "b".repeat(32),
            clientType: "web"
          })
        );
      });
    } finally {
      openSpy.mockRestore();
      useHarnessStore.setState(realActions);
    }
  });

  it("computes PKCE S256 challenge and starts browser SSO when crypto.subtle is unavailable (non-secure HTTP origin)", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      checkControlCenterStatus: prev.checkControlCenterStatus,
      completeSsoExchange: prev.completeSsoExchange
    };
    const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const originalCrypto = globalThis.crypto;

    // 1. 先用原生 crypto.subtle 计算基准值，验证非安全上下文降级实现与标准 SHA-256 完全一致
    const boundaryInputs = [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "a".repeat(128),
      generateCodeVerifier()
    ];
    const expectedChallenges = await Promise.all(
      boundaryInputs.map((input) => computeCodeChallengeS256(input))
    );

    let openedUrl = "";
    const mockPopup = { closed: false, close: vi.fn() } as unknown as Window;
    const openSpy = vi.spyOn(window, "open").mockImplementation((url) => {
      openedUrl = String(url ?? "");
      return mockPopup;
    });

    try {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: {
          getRandomValues: <T extends ArrayBufferView>(arr: T) => originalCrypto.getRandomValues(arr)
        }
      });

      expect(globalThis.crypto.subtle).toBeUndefined();

      // RFC 7636 Appendix B 标准测试向量 & NIST 空串/abc 向量
      await expect(
        computeCodeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
      ).resolves.toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
      await expect(computeCodeChallengeS256("")).resolves.toBe(
        "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU"
      );
      await expect(computeCodeChallengeS256("abc")).resolves.toBe(
        "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0"
      );

      for (let i = 0; i < boundaryInputs.length; i += 1) {
        await expect(computeCodeChallengeS256(boundaryInputs[i]!)).resolves.toBe(
          expectedChallenges[i]
        );
      }

      expect(
        resolveControlCenterPortalUrl({ controlCenterUrl: "http://127.0.0.1:17721" })
      ).toBe("http://127.0.0.1:17722");

      useHarnessStore.setState({
        authStatus: "unauthenticated",
        controlCenterUrl: "http://172.31.128.29:17721",
        controlCenterPortalUrl: "http://172.31.128.29:17722",
        platformBridge: createBrowserPlatformBridge({
          defaultControlCenterUrl: "http://172.31.128.29:17721",
          defaultControlCenterPortalUrl: "http://172.31.128.29:17722",
          requireControlCenterAuth: true
        }),
        checkControlCenterStatus: vi.fn(async () => ({
          initialized: true,
          oidcEnabled: false,
          registrationAllowed: false,
          portalUrl: "http://172.31.128.29:17722"
        })),
        completeSsoExchange: vi.fn(async () => {})
      });

      await useHarnessStore.getState().startBrowserSsoLogin();

      const state = useHarnessStore.getState();
      expect(state.ssoFlowState).toBe("waiting_browser");
      expect(state.authError).toBeNull();
      const parsed = new URL(openedUrl);
      expect(parsed.origin).toBe("http://172.31.128.29:17722");
      expect(parsed.pathname).toBe("/sso/authorize");
      expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
      expect(parsed.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    } finally {
      await useHarnessStore.getState().cancelBrowserSsoLogin();
      openSpy.mockRestore();
      if (originalCryptoDescriptor) {
        Object.defineProperty(globalThis, "crypto", originalCryptoDescriptor);
      }
      useHarnessStore.setState(realActions);
    }
  });

  it("bootstrapControlCenter clears stale session when saved controlCenterUrl differs from startup config", async () => {
    const saveAuthSession = vi.fn(async () => {});
    const loadAuthSession = vi.fn(async () => ({
      controlCenterUrl: "http://127.0.0.1:19999",
      refreshToken: "stale-refresh-token"
    }));
    const bridge = createBrowserPlatformBridge({
      defaultControlCenterUrl: "http://127.0.0.1:14455",
      requireControlCenterAuth: true,
      loadAuthSession,
      saveAuthSession
    });

    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    expect(saveAuthSession).toHaveBeenCalledWith(null);
    expect(useHarnessStore.getState().controlCenterUrl).toBe("http://127.0.0.1:14455");
    expect(useHarnessStore.getState().authStatus).toBe("unauthenticated");
  });

  it("ControlCenterProvidersSection blocks custom providers in Web cloud mode and enables local direct providers on Desktop", async () => {
    const setActiveModel = vi.fn(async () => {});
    const upsertProvider = vi.fn(async () => {});
    const fetchAndSyncProviderModels = vi.fn(async () => 2);

    const baseState = {
      settings: {
        activeModelId: "org-m-1",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto" as const,
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "gw-1",
        gateways: []
      },
      effectiveCatalog: {
        models: [
          {
            id: "org-m-1",
            providerId: "prov-org-1",
            providerName: "Corp OpenAI",
            providerType: "openai" as const,
            scope: "org" as const,
            modelKey: "gpt-4o",
            label: "GPT-4o Corp",
            enabled: true,
            reasoningEffort: "high" as const,
            contextWindowTokens: 128000,
            maxOutputTokens: 16384,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        policy: {
          defaultPermissionMode: "auto" as const,
          allowedPermissionModes: ["code", "ask", "plan", "auto"] as ("code" | "ask" | "plan" | "auto")[],
          systemInstructionsPrefix: ""
        },
        defaultModelId: "org-m-1"
      },
      myUsageDashboard: {
        range: "30d" as const,
        from: new Date(Date.now() - 30 * 86400_000).toISOString(),
        to: new Date().toISOString(),
        totals: {
          requests: 3,
          inputTokens: 1500,
          outputTokens: 500,
          totalTokens: 2000,
          costUsd: 0.02,
          orgCostUsd: 0.02,
          personalByokCostUsd: 0,
          orgTokens: 2000,
          personalByokTokens: 0
        },
        byUser: [],
        byModel: [],
        byWorkspace: [],
        byDay: []
      },
      setActiveModel,
      upsertProvider,
      fetchAndSyncProviderModels
    };

    // 1. Web Cloud Sandbox 模式：仅展示只读组织模型，严禁出现任何添加自定义供应商入口
    useHarnessStore.setState({
      ...baseState,
      executionMode: "cloud"
    });
    render(<ControlCenterProvidersSection />);
    const webSection = screen.getByTestId("control-center-providers-section");
    expect(within(webSection).getByTestId("org-model-item-org-m-1")).toBeTruthy();
    expect(within(webSection).getByText("GPT-4o Corp")).toBeTruthy();
    expect(within(webSection).queryByTestId("local-custom-providers-section")).toBeNull();
    expect(within(webSection).queryByRole("button", { name: /Add Custom Provider/i })).toBeNull();

    cleanup();

    // 2. Desktop Local Daemon 模式：保留组织模型（走中控网关）并支持本地直连自定义供应商
    useHarnessStore.setState({
      ...baseState,
      executionMode: "local-daemon"
    });
    render(<ControlCenterProvidersSection />);
    const desktopSection = screen.getByTestId("control-center-providers-section");
    expect(within(desktopSection).getByTestId("org-model-item-org-m-1")).toBeTruthy();
    expect(within(desktopSection).getByTestId("local-custom-providers-section")).toBeTruthy();

    fireEvent.click(within(desktopSection).getByRole("button", { name: "添加自定义供应商" }));
    selectCustomSelectOption(within(desktopSection).getByLabelText("自定义供应商协议类型"), "deepseek");
    fireEvent.change(within(desktopSection).getByLabelText("自定义供应商名称"), {
      target: { value: "My Local DeepSeek" }
    });
    fireEvent.change(within(desktopSection).getByLabelText("自定义供应商 Base URL"), {
      target: { value: "http://127.0.0.1:11434/v1" }
    });
    fireEvent.change(within(desktopSection).getByLabelText("自定义供应商 API Key"), {
      target: { value: "sk-local-key-7890" }
    });
    fireEvent.click(within(desktopSection).getByRole("button", { name: "保存并获取模型" }));

    await waitFor(() => {
      expect(upsertProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "My Local DeepSeek",
          type: "deepseek",
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "sk-local-key-7890",
          enabled: true,
          scope: "local",
          managed: false
        })
      );
      expect(fetchAndSyncProviderModels).toHaveBeenCalledTimes(1);
    });
  });

  it("LeftSidebar hides workspaces and local daemon switcher in Web cloud mode and hides cloud workspaces on Desktop", async () => {
    const logoutFromControlCenter = vi.fn(async () => {});
    const now = new Date().toISOString();

    const commonUser = {
      id: "u-1",
      email: "dev@company.com",
      displayName: "Dev User",
      platformRole: "user" as const,
      status: "active" as const,
      createdAt: now
    };
    const commonOrg = {
      id: "org-1",
      name: "Engineering",
      slug: "engineering",
      status: "active" as const,
      defaultPermissionMode: "auto" as const,
      allowedPermissionModes: ["ask", "auto"] as ("ask" | "auto")[],
      maxSandboxes: 10,
      maxRunningSandboxes: 5,
      maxRunningSessionSpaces: 5,
      maxRetainedSessionSpaces: 10,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "tracking-harness-sandbox:latest",
      systemInstructionsPrefix: "",
      createdAt: now,
      updatedAt: now
    };

    // 1. Web Cloud Sandbox 模式：不渲染工作区列表、不渲染新建工作区输入框、不渲染本地切换
    useHarnessStore.setState({
      leftSidebarOpen: true,
      platformBridge: createBrowserPlatformBridge({
        runtimeMode: "cloud",
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        requireControlCenterAuth: true
      }),
      currentUser: commonUser,
      activeOrg: commonOrg,
      workspaces: [],
      activeWorkspaceId: null,
      executionMode: "cloud",
      sessions: [],
      sessionGroups: [],
      logoutFromControlCenter
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    const webTrigger = screen.getByRole("button", { name: /Dev User/ });
    expect(within(webTrigger).queryByTestId("sidebar-environment-label")).toBeNull();
    fireEvent.click(webTrigger);

    expect(screen.getByText("dev@company.com · Engineering")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "本地守护进程" })).toBeNull();
    expect(screen.queryByPlaceholderText("新工作区名称...")).toBeNull();
    expect(screen.queryByTestId("desktop-cloud-workspace-bar")).toBeNull();

    cleanup();

    // 2. Desktop Local Daemon 模式：无 Workspaces，无 Cloud Sandbox 模式切换器，且精简底栏副标题与本地运行时栏
    useHarnessStore.setState({
      leftSidebarOpen: true,
      platformBridge: createBrowserPlatformBridge({
        isDesktop: true,
        runtimeMode: "local-daemon",
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        localDaemonUrl: "http://127.0.0.1:14310",
        requireControlCenterAuth: true
      }),
      currentUser: commonUser,
      activeOrg: commonOrg,
      workspaces: [],
      activeWorkspaceId: null,
      executionMode: "local-daemon",
      sessions: [],
      sessionGroups: [],
      logoutFromControlCenter
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    const desktopTrigger = screen.getByRole("button", { name: /Dev User/ });
    expect(within(desktopTrigger).getByTestId("sidebar-account-name").textContent).toBe("Dev User");
    expect(within(desktopTrigger).queryByTestId("sidebar-environment-label")).toBeNull();
    fireEvent.click(desktopTrigger);

    expect(screen.queryByText("Workspaces")).toBeNull();
    expect(screen.queryByTestId("sidebar-desktop-cloud-workspaces")).toBeNull();
    expect(screen.queryByRole("button", { name: "云端沙箱" })).toBeNull();
    expect(screen.queryByText("本地运行时")).toBeNull();
    expect(screen.queryByText("http://127.0.0.1:14310")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /账号与用量/ }));
    cleanup();
    const openPortalSpy = vi.fn(async () => {});
    useHarnessStore.setState({ openControlCenterPortal: openPortalSpy });
    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: /Dev User/ }));
    fireEvent.click(screen.getByRole("button", { name: /账号与用量/ }));
    expect(openPortalSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Dev User/ }));
    fireEvent.click(screen.getByRole("button", { name: /退出登录/ }));
    expect(logoutFromControlCenter).toHaveBeenCalledTimes(1);
  });

  it("useHarnessStore skips Control Center token refresh for local direct models and refreshes expiring org models", async () => {
    const syncSpy = vi.fn(async () => {});
    useHarnessStore.setState({
      executionMode: "local-daemon",
      authStatus: "authenticated",
      managedTokenExpiresAt: new Date(Date.now() + 10_000).toISOString(),
      activeSessionId: "sess-1",
      sessions: [
        {
          id: "sess-1",
          title: "Test",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/tmp",
          modelId: "local-m-1",
          lastSeq: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ],
      settings: {
        activeModelId: "local-m-1",
        providers: [
          {
            id: "prov-org",
            name: "Org",
            type: "openai",
            enabled: true,
            scope: "org",
            managed: true
          },
          {
            id: "prov-local",
            name: "Local",
            type: "openai",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "sk-local",
            enabled: true,
            scope: "local",
            managed: false
          }
        ],
        models: [
          {
            id: "org-m-1",
            providerId: "prov-org",
            provider: "openai",
            model: "gpt-4o",
            label: "Org GPT-4o",
            enabled: true,
            reasoningEffort: "high",
            contextWindowTokens: 128000,
            maxOutputTokens: 16384,
            temperature: 0.2,
            fallbackModels: [],
            scope: "org",
            managed: true
          },
          {
            id: "local-m-1",
            providerId: "prov-local",
            provider: "openai",
            model: "llama3.3",
            label: "Local Llama",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 64000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: [],
            scope: "local",
            managed: false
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
      },
      syncLocalDaemonRuntimeContext: syncSpy
    });

    // 1. 当前模型为本地自定义直连模型 -> 不触发中控续期
    await useHarnessStore.getState().ensureFreshLocalDaemonRuntimeContextIfNeeded();
    expect(syncSpy).not.toHaveBeenCalled();

    // 2. 切换为即将过期的组织模型 -> 自动触发中控续期
    await useHarnessStore.getState().ensureFreshLocalDaemonRuntimeContextIfNeeded("org-m-1");
    expect(syncSpy).toHaveBeenCalledTimes(1);
  });
});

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
    expect(
      within(sideDrawer).getByText(
        /暂未配置(?:可用|已启用的)模型，请先在设置中添加供应商并启用模型。/
      )
    ).toBeTruthy();

    const sideInput = within(sideDrawer).getByRole("textbox", {
      name: "输入侧边追问"
    }) as HTMLInputElement;
    fireEvent.change(sideInput, { target: { value: "Verify without model" } });
    fireEvent.click(within(sideDrawer).getByRole("button", { name: "发送侧边追问" }));

    await act(async () => {
      await useHarnessStore.getState().sendSideChat("Direct store call without model");
    });

    // 严禁盲目发起 RPC，也不应清空用户输入或将报错堆进气泡
    expect(callMock).not.toHaveBeenCalledWith("session.sideChat", expect.anything());
    expect(useHarnessStore.getState().sideChatMessages).toEqual([]);
    expect(sideInput.value).toBe("Verify without model");

    // 云端模式下显示组织模型专属引导文案
    act(() => {
      useHarnessStore.setState({ executionMode: "cloud" });
    });
    expect(
      within(sideDrawer).getByText(
        "当前暂未分配可用的组织模型，请联系管理员发布模型或打开设置查看。"
      )
    ).toBeTruthy();

    // 点击 Open Settings 直达设置弹窗并聚焦到供应商分区
    fireEvent.click(within(sideDrawer).getByRole("button", { name: "打开设置" }));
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

    // 4. 在途请求期间点击 Clear side chat 立即清空并重置 loading，迟到旧响应不得回写
    fireEvent.change(sideInput, { target: { value: "In-flight question" } });
    fireEvent.keyDown(sideInput, { key: "Enter" });
    await waitFor(() => {
      expect(useHarnessStore.getState().sideChatLoading).toBe(true);
    });

    const clearBtn = screen.getByRole("button", { name: "清空侧边对话" });
    fireEvent.click(clearBtn);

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

    // 1. 点击顶栏 Expand right inspector 应单次点击关闭 Side Chat 并立即展示 RightInspector
    fireEvent.click(screen.getByRole("button", { name: "展开右侧检查器" }));
    expect(screen.queryByLabelText("侧边对话抽屉")).toBeNull();
    expect(screen.getByLabelText("右侧检查器")).toBeTruthy();
    expect(useHarnessStore.getState().sideChatOpen).toBe(false);
    expect(useHarnessStore.getState().rightInspectorOpen).toBe(true);
    expect(ring.getAttribute("aria-label")).toContain("点击收起上下文检视");
    expect(ring.textContent).toContain("点击收起上下文检视");

    // 情形 B：从检查器展开态打开 Side Chat（sideChatOpen=true 且 rightInspectorOpen=true）
    fireEvent.click(screen.getByTitle("打开侧边对话 (Ctrl+;)"));
    expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
    expect(screen.queryByLabelText("右侧检查器")).toBeNull();
    expect(ring.getAttribute("aria-label")).toContain("点击展开上下文检视");
    expect(ring.textContent).toContain("点击展开上下文检视");
    expect(screen.getByRole("button", { name: "展开右侧检查器" })).toBeTruthy();

    // 2. 点击底部 ContextRingGauge 应单次点击关闭 Side Chat 并立即展示 RightInspector
    fireEvent.click(ring);
    expect(screen.queryByLabelText("侧边对话抽屉")).toBeNull();
    expect(screen.getByLabelText("右侧检查器")).toBeTruthy();
    expect(ring.getAttribute("aria-label")).toContain("点击收起上下文检视");

    // 3. 再次打开 Side Chat 后点击左侧栏 Toggle inspector panel，同样一次生效
    fireEvent.click(screen.getByTitle("打开侧边对话 (Ctrl+;)"));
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

      // 打开 Side Chat，再直接点击 Expand right inspector -> 立即切换为 RightInspector 固定覆盖抽屉
      fireEvent.click(screen.getByTitle("打开侧边对话 (Ctrl+;)"));
      expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "展开右侧检查器" }));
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

      // 主对话列与 Artifacts 分屏保留，桌面窗口控件唯一留在 RightInspector 顶栏
      expect(screen.getByLabelText("产物预览")).toBeTruthy();
      expect(screen.getByTestId("main-conversation-column").className).toContain("min-w-[420px]");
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

describe("packages/ui RightInspector Environment presets (#70)", () => {
  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      presets: [],
      activePresetId: null,
      environment: null,
      settings: null,
      sessions: [],
      activeSessionId: null
    });
  });

  it("supports naming, saving, listing, applying, deleting, and error feedback for Environment presets (#70)", async () => {
    let serverPresets: EnvironmentPreset[] = [];
    let currentRoot = "/repo/alpha";
    let failNextMount = false;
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
          id: "context7",
          name: "Context7",
          description: "Docs lookup",
          transport: "stdio",
          command: "npx",
          args: [],
          enabled: true,
          toolCount: 0
        },
        {
          id: "github",
          name: "GitHub",
          description: "Issues & PRs",
          transport: "stdio",
          command: "npx",
          args: [],
          enabled: false,
          toolCount: 0
        }
      ],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };
    const baseSession: SessionSummary = {
      id: "sess-preset-1",
      title: "Preset Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: currentRoot,
      lastSeq: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    let currentSession: SessionSummary = { ...baseSession };

    const makeFakeClient = () => ({
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "session.list") return [currentSession];
        if (method === "sessionGroup.list") return [];
        if (method === "settings.get") return serverSettings;
        if (method === "skills.list") return [];
        if (method === "memories.list") return [];
        if (method === "preset.list") return serverPresets;
        if (method === "routine.list") return [];
        if (method === "workspace.tree") return [];
        if (method === "workspace.env") {
          return {
            hostLabel: "本机",
            mode: "local",
            platform: "win32",
            workspaceRoots: [currentRoot],
            activeRoot: currentRoot,
            gitBranch: "main",
            gitDirtyCount: 0,
            vncAvailable: false
          };
        }
        if (method === "session.get") {
          return {
            session: currentSession,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            environment: {
              hostLabel: "本机",
              mode: "local",
              platform: "win32",
              workspaceRoots: [currentRoot],
              activeRoot: currentRoot,
              gitBranch: "main",
              gitDirtyCount: 0,
              vncAvailable: false
            },
            context: { usedTokens: 0, totalTokens: 1_000_000, usedPercent: 0, categories: [] }
          };
        }
        if (method === "preset.save") {
          const p = params as EnvironmentPreset;
          serverPresets = [p, ...serverPresets.filter((item) => item.id !== p.id)];
          return p;
        }
        if (method === "preset.delete") {
          const { id } = params as { id: string };
          serverPresets = serverPresets.filter((item) => item.id !== id);
          return { deleted: true };
        }
        if (method === "workspace.mount") {
          const { rootPath } = params as { sessionId: string; rootPath: string };
          if (failNextMount) {
            failNextMount = false;
            throw new Error(`Directory not found: ${rootPath}`);
          }
          currentRoot = rootPath;
          currentSession = { ...currentSession, workspaceRoot: rootPath };
          return {
            hostLabel: "本机",
            mode: "local",
            platform: "win32",
            workspaceRoots: [currentRoot],
            activeRoot: currentRoot,
            gitBranch: "main",
            gitDirtyCount: 0,
            vncAvailable: false
          };
        }
        if (method === "session.updateMode") {
          const { permissionMode } = params as { sessionId: string; permissionMode?: PermissionMode };
          if (permissionMode) {
            currentSession = { ...currentSession, permissionMode };
          }
          return currentSession;
        }
        if (method === "mcp.toggle") {
          const { id, enabled } = params as { id: string; enabled: boolean };
          serverSettings = {
            ...serverSettings,
            mcpServers: serverSettings.mcpServers.map((s) => (s.id === id ? { ...s, enabled } : s))
          };
          return serverSettings.mcpServers.find((s) => s.id === id);
        }
        return {};
      }),
      subscribe: vi.fn(() => () => {}),
      uploadFile: vi.fn(),
      setBaseUrl: vi.fn(),
      getBaseUrl: () => "http://127.0.0.1:14310",
      getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s1"
    });

    const fakeClient = makeFakeClient();
    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [currentSession],
      activeSessionId: currentSession.id,
      settings: serverSettings,
      presets: [],
      activePresetId: null,
      rightInspectorOpen: true,
      sideChatOpen: false,
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32",
        workspaceRoots: [currentRoot],
        activeRoot: currentRoot,
        gitBranch: "main",
        gitDirtyCount: 0,
        vncAvailable: false
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    const rightInspector = screen.getByLabelText("右侧检查器");

    // 1. 点击 Save 弹出可编辑名称输入框并默认回填目录名，Esc 取消不保存
    fireEvent.click(within(rightInspector).getByRole("button", { name: "保存" }));
    const nameInput = within(rightInspector).getByLabelText("预设名称") as HTMLInputElement;
    expect(nameInput.value).toBe("repo · alpha");
    fireEvent.keyDown(nameInput, { key: "Escape" });
    expect(within(rightInspector).queryByLabelText("预设名称")).toBeNull();
    expect(within(rightInspector).queryByTestId("environment-presets-list")).toBeNull();

    // 2. 再次点击 Save 并输入自定义名称，Enter 确认保存后立即展示在预设列表
    fireEvent.click(within(rightInspector).getByRole("button", { name: "保存" }));
    const nameInput2 = within(rightInspector).getByLabelText("预设名称") as HTMLInputElement;
    fireEvent.change(nameInput2, { target: { value: "Alpha Review" } });
    fireEvent.submit(within(rightInspector).getByTestId("env-preset-save-form"));

    await waitFor(() => {
      expect(within(rightInspector).getByTestId("environment-presets-list")).toBeTruthy();
    });
    expect(within(rightInspector).getByRole("button", { name: "应用预设 Alpha Review" })).toBeTruthy();
    const firstPresetId = useHarnessStore.getState().presets[0]!.id;
    expect(within(rightInspector).getByTestId(`env-preset-item-${firstPresetId}`).getAttribute("data-preset-active")).toBe("true");

    // 3. 切换目录、权限模式与 MCP 连接器后保存第二个预设
    await act(async () => {
      await useHarnessStore.getState().mountFolder("/repo/beta");
      await useHarnessStore.getState().setPermissionMode("plan");
      await useHarnessStore.getState().toggleMcpServer("context7", false);
      await useHarnessStore.getState().toggleMcpServer("github", true);
    });
    fireEvent.click(within(rightInspector).getByRole("button", { name: "保存" }));
    fireEvent.change(within(rightInspector).getByLabelText("预设名称"), { target: { value: "Beta Audit" } });
    fireEvent.click(within(rightInspector).getByRole("button", { name: "确认保存预设" }));

    await waitFor(() => {
      expect(within(rightInspector).getByRole("button", { name: "应用预设 Beta Audit" })).toBeTruthy();
    });

    // 4. 模拟页面刷新：重新加载 preset.list 仍可持久化回显
    useHarnessStore.setState({ presets: [], activePresetId: null });
    await act(async () => {
      const loadedPresets = await fakeClient.call("preset.list");
      useHarnessStore.setState({ presets: loadedPresets as EnvironmentPreset[] });
    });
    expect(within(rightInspector).getByRole("button", { name: "应用预设 Alpha Review" })).toBeTruthy();
    expect(within(rightInspector).getByRole("button", { name: "应用预设 Beta Audit" })).toBeTruthy();

    // 5. 一键应用 Alpha Review 应恢复工作区目录、权限模式与连接器开关并高亮激活态
    fireEvent.click(within(rightInspector).getByRole("button", { name: "应用预设 Alpha Review" }));
    await waitFor(() => {
      expect(useHarnessStore.getState().activePresetId).toBe(firstPresetId);
      expect(
        (within(rightInspector).getByRole("button", { name: "应用预设 Beta Audit" }) as HTMLButtonElement)
          .disabled
      ).toBe(false);
    });
    expect(useHarnessStore.getState().environment?.activeRoot).toBe("/repo/alpha");
    expect(useHarnessStore.getState().sessions[0]?.permissionMode).toBe("auto");
    expect(useHarnessStore.getState().settings?.mcpServers.find((s) => s.id === "context7")?.enabled).toBe(true);
    expect(useHarnessStore.getState().settings?.mcpServers.find((s) => s.id === "github")?.enabled).toBe(false);
    expect(within(rightInspector).getByTestId(`env-preset-item-${firstPresetId}`).getAttribute("data-preset-active")).toBe("true");

    // 6. 应用失败（例如目录失效）时应在面板展示明确错误而非静默吞没
    failNextMount = true;
    fireEvent.click(within(rightInspector).getByRole("button", { name: "应用预设 Beta Audit" }));
    await waitFor(() => {
      expect(within(rightInspector).getByTestId("env-preset-error").textContent).toContain("Directory not found");
    });

    // 7. 删除两个预设并验证关闭列表
    fireEvent.click(within(rightInspector).getByRole("button", { name: "删除预设 Beta Audit" }));
    await waitFor(() => {
      expect(within(rightInspector).queryByRole("button", { name: "应用预设 Beta Audit" })).toBeNull();
    });
    fireEvent.click(within(rightInspector).getByRole("button", { name: "删除预设 Alpha Review" }));
    await waitFor(() => {
      expect(within(rightInspector).queryByTestId("environment-presets-list")).toBeNull();
    });
  });
});

describe("packages/ui Artifact 跨回合版本递增与切换回溯 (#75)", () => {
  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      artifacts: [],
      activeArtifactId: null,
      messages: [],
      sessions: [],
      activeSessionId: null
    });
  });

  it("displays distinct v1/v2 badges and switches Preview & Code views between artifact versions (#75)", () => {
    const artV1: ArtifactRecord = {
      artifactId: "art-v1-75",
      title: "Architecture Summary",
      kind: "markdown",
      content: "# System Overview\n\n- Version: first draft content",
      version: 1,
      createdAt: "2026-11-24T01:00:00.000Z"
    };
    const artV2: ArtifactRecord = {
      artifactId: "art-v2-75",
      title: "Architecture Summary",
      kind: "markdown",
      content: "# System Overview\n\n- Version: updated v2 content",
      version: 2,
      createdAt: "2026-11-24T01:05:00.000Z"
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [
        {
          id: "sess-art-75",
          title: "Artifact Versions",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 4,
          createdAt: "2026-11-24T01:00:00.000Z",
          updatedAt: "2026-11-24T01:05:00.000Z"
        }
      ],
      activeSessionId: "sess-art-75",
      messages: [
        {
          id: "ast-1",
          role: "assistant",
          text: "First artifact ready.",
          toolCalls: [],
          diffs: [],
          artifacts: [artV1],
          createdAt: "2026-11-24T01:00:01.000Z"
        },
        {
          id: "ast-2",
          role: "assistant",
          text: "Second artifact ready.",
          toolCalls: [],
          diffs: [],
          artifacts: [artV2],
          createdAt: "2026-11-24T01:05:01.000Z"
        }
      ],
      artifacts: [artV1, artV2],
      activeArtifactId: artV2.artifactId
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 对话流中两条消息徽章分别精确显示 (v1) 与 (v2)
    const pills = screen
      .getAllByRole("button", { name: /Architecture Summary \(v\d+\)/ })
      .map((el) => el.textContent?.trim());
    expect(pills).toEqual(["Architecture Summary (v1)", "Architecture Summary (v2)"]);

    // 2. Artifacts 顶栏下拉框默认选中最新版本 v2，且选项互不重复
    const versionSelect = screen.getByLabelText("产物版本") as HTMLButtonElement;
    const optionTexts = readCustomSelectOptions(versionSelect).map((o) => o.text);
    expect(optionTexts).toEqual(["v1", "v2"]);
    expect(versionSelect.getAttribute("data-value")).toBe("art-v2-75");

    const previewBody = screen.getByTestId("artifacts-preview-body");
    expect(previewBody.textContent).toContain("updated v2 content");

    // 3. 切回 v1 后 Preview 与 Code 视图同步切回第 1 版内容
    selectCustomSelectOption(versionSelect, "art-v1-75");
    expect(versionSelect.getAttribute("data-value")).toBe("art-v1-75");
    expect(previewBody.textContent).toContain("first draft content");

    fireEvent.click(screen.getByRole("button", { name: "代码" }));
    expect(previewBody.textContent).toContain("- Version: first draft content");

    // 切回 v2 的 Code 视图也同步更新
    selectCustomSelectOption(versionSelect, "art-v2-75");
    expect(previewBody.textContent).toContain("- Version: updated v2 content");
  });

  it("disambiguates duplicate version numbers in ArtifactsPane selector if present (#75)", () => {
    const legacyMd: ArtifactRecord = {
      artifactId: "art-dup-1",
      title: "Dual View",
      kind: "markdown",
      content: "# Markdown v1",
      version: 1,
      createdAt: "2026-11-24T01:00:00.000Z"
    };
    const legacyHtml: ArtifactRecord = {
      artifactId: "art-dup-2",
      title: "Dual View",
      kind: "html",
      content: "<div>HTML v1</div>",
      version: 1,
      createdAt: "2026-11-24T01:01:00.000Z"
    };

    useHarnessStore.setState({
      artifacts: [legacyMd, legacyHtml],
      activeArtifactId: legacyHtml.artifactId
    });

    render(<ArtifactsPane />);
    const versionSelect = screen.getByLabelText("产物版本") as HTMLButtonElement;
    const labels = readCustomSelectOptions(versionSelect).map((o) => o.text);
    expect(labels).toEqual(["v1 (markdown)", "v1 (html)"]);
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
    expect(flipped.left).toBe(1160 - 224 - 4);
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
      const textarea = screen.getByPlaceholderText("输入 / 查看快捷命令");

      fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowRight" });

      const sub = screen.getByTestId("composer-plus-submenu-connectors");
      const addItem = within(sub).getByRole("menuitem", { name: "前往设置添加连接器" });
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
      const textarea = screen.getByPlaceholderText("输入 / 查看快捷命令");

      fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowRight" });

      const sub = screen.getByTestId("composer-plus-submenu-connectors");
      const items = within(sub).getAllByRole("menuitem");
      expect(items).toHaveLength(3);
      expect(items[2]!.textContent).toContain("前往设置管理连接器");

      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(items[2]!.getAttribute("data-highlighted")).toBe("true");
      expect(scrollIntoViewMock).toHaveBeenCalled();

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(items[1]!.getAttribute("data-highlighted")).toBe("true");
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(items[2]!.getAttribute("data-highlighted")).toBe("true");

      fireEvent.keyDown(textarea, { key: "Enter" });
      const dialog = await screen.findByRole("dialog", { name: "设置" });
      expect(within(dialog).getByRole("button", { name: "添加连接器" })).toBe(document.activeElement);
      expect(within(dialog).getByTestId("settings-mcp-section")).toBeTruthy();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });
});

describe("packages/ui init() 与 bootstrapControlCenter() 并发竞态防护 (#90)", () => {
  const REAL_INIT = useHarnessStore.getState().init;
  const REAL_CLIENT = useHarnessStore.getState().client;
  const PREFS_KEY = "tracking-harness:ui-prefs";

  const makeSession = (id: string, title = id): SessionSummary => {
    const now = new Date().toISOString();
    return {
      id,
      title,
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
  };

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
    disabledSkillIds: [],
    disabledMemoryPaths: [],
    activeGatewayId: "local-daemon",
    gateways: []
  };

  const baseEnv = {
    hostLabel: "本机",
    mode: "local" as const,
    platform: "win32",
    workspaceRoots: ["/repo"],
    activeRoot: "/repo",
    vncAvailable: false
  };

  afterEach(async () => {
    cleanup();
    localStorage.removeItem(PREFS_KEY);
    vi.spyOn(ControlCenterClient.prototype, "logout").mockResolvedValue(undefined);
    await useHarnessStore.getState().logoutFromControlCenter().catch(() => {});
    vi.restoreAllMocks();
    useHarnessStore.setState({
      init: REAL_INIT,
      client: REAL_CLIENT,
      platformBridge: null,
      authStatus: "checking",
      authError: null,
      connected: false,
      connectionError: null,
      sessions: [],
      sessionGroups: [],
      activeSessionId: null,
      settings: null
    });
  });

  it("init() 延迟返回期间并发调用 createNewSession() 时保持草稿态且不被回退到旧会话", async () => {
    const oldSession = makeSession("sess-old-15e", "Old Session 15c");
    localStorage.setItem(PREFS_KEY, JSON.stringify({ activeSessionId: oldSession.id }));

    let resolveSessionList!: (val: SessionSummary[]) => void;
    const sessionListPromise = new Promise<SessionSummary[]>((resolve) => {
      resolveSessionList = resolve;
    });

    const callSpy = vi
      .spyOn(HarnessRpcClient.prototype, "call")
      .mockImplementation((async (method: string, _params?: { sessionId?: string }) => {
        if (method === "session.list") return sessionListPromise;
        if (method === "session.get") {
          return { session: oldSession, events: [], todos: [], diffs: [], artifacts: [] };
        }
        if (method === "settings.get") return baseSettings;
        if (method === "workspace.env") return baseEnv;
        return [];
      }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    useHarnessStore.setState({ init: REAL_INIT, sessions: [], activeSessionId: null });
    const initPromise = useHarnessStore.getState().init("http://127.0.0.1:19991");
    await Promise.resolve();

    await useHarnessStore.getState().createNewSession();
    expect(useHarnessStore.getState().activeSessionId).toBeNull();
    expect(useHarnessStore.getState().sessions).toHaveLength(0);
    expect(callSpy).not.toHaveBeenCalledWith("session.create", expect.anything());

    resolveSessionList([oldSession]);
    await initPromise;

    expect(useHarnessStore.getState().connected).toBe(true);
    expect(useHarnessStore.getState().sessions.map((s) => s.id)).toEqual([oldSession.id]);
    expect(useHarnessStore.getState().activeSessionId).toBeNull();
    expect(callSpy).not.toHaveBeenCalledWith("session.get", { sessionId: oldSession.id });
  });

  it("init() 返回空会话列表期间并发发送消息时仅创建一条会话且保留于顶部", async () => {
    const createdSession = makeSession("sess-concurrent-empty", "First delayed message");
    let resolveSessionList!: (val: SessionSummary[]) => void;
    const sessionListPromise = new Promise<SessionSummary[]>((resolve) => {
      resolveSessionList = resolve;
    });
    let resolveCreate!: (val: SessionSummary) => void;
    const createPromise = new Promise<SessionSummary>((resolve) => {
      resolveCreate = resolve;
    });
    let listCallCount = 0;
    let createFinished = false;

    const callSpy = vi
      .spyOn(HarnessRpcClient.prototype, "call")
      .mockImplementation((async (method: string) => {
        if (method === "session.list") {
          listCallCount += 1;
          return listCallCount === 1 && !createFinished
            ? sessionListPromise
            : createFinished
              ? [createdSession]
              : [];
        }
        if (method === "session.create") {
          const created = await createPromise;
          createFinished = true;
          return created;
        }
        if (method === "session.send") return { runId: "run-1", accepted: true };
        if (method === "session.get") {
          return { session: createdSession, events: [], todos: [], diffs: [], artifacts: [] };
        }
        if (method === "settings.get") return baseSettings;
        if (method === "workspace.env") return baseEnv;
        return [];
      }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    useHarnessStore.setState({ init: REAL_INIT, sessions: [], activeSessionId: null });
    const initPromise = useHarnessStore.getState().init("http://127.0.0.1:19993");
    await Promise.resolve();

    const sendActionPromise = useHarnessStore.getState().sendMessage("First delayed message");
    resolveSessionList([]);
    await initPromise;

    resolveCreate(createdSession);
    await sendActionPromise;

    expect(callSpy.mock.calls.filter(([m]) => m === "session.create")).toHaveLength(1);
    expect(useHarnessStore.getState().sessions.map((s) => s.id)).toEqual([createdSession.id]);
    expect(useHarnessStore.getState().activeSessionId).toBe(createdSession.id);
  });

  it("init() 延迟返回期间并发调用 selectSession() 时不被本地偏好 lastId 覆写", async () => {
    const sessA = makeSession("sess-init-a", "Session A");
    const sessB = makeSession("sess-init-b", "Session B");
    localStorage.setItem(PREFS_KEY, JSON.stringify({ activeSessionId: sessA.id }));

    let resolveSessionList!: (val: SessionSummary[]) => void;
    const sessionListPromise = new Promise<SessionSummary[]>((resolve) => {
      resolveSessionList = resolve;
    });

    const callSpy = vi
      .spyOn(HarnessRpcClient.prototype, "call")
      .mockImplementation((async (method: string, params?: { sessionId?: string }) => {
        if (method === "session.list") return sessionListPromise;
        if (method === "session.get") {
          const target = params?.sessionId === sessB.id ? sessB : sessA;
          return { session: target, events: [], todos: [], diffs: [], artifacts: [] };
        }
        if (method === "settings.get") return baseSettings;
        if (method === "workspace.env") return baseEnv;
        return [];
      }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    useHarnessStore.setState({ init: REAL_INIT, sessions: [sessA, sessB], activeSessionId: null });
    const initPromise = useHarnessStore.getState().init("http://127.0.0.1:19992");
    await Promise.resolve();

    await useHarnessStore.getState().selectSession(sessB.id, true);
    expect(useHarnessStore.getState().activeSessionId).toBe(sessB.id);

    resolveSessionList([sessA, sessB]);
    await initPromise;

    expect(useHarnessStore.getState().activeSessionId).toBe(sessB.id);
    expect(callSpy).not.toHaveBeenCalledWith("session.get", { sessionId: sessA.id });
  });

  it("bootstrapControlCenter() 在完成 client 切换与 init() 前保持 checking 态，不提前挂载可点击工作台", async () => {
    const daemonSession = makeSession("sess-daemon-1", "Daemon Session");
    let resolveSessionList!: (val: SessionSummary[]) => void;
    const sessionListPromise = new Promise<SessionSummary[]>((resolve) => {
      resolveSessionList = resolve;
    });

    const nowIso = new Date().toISOString();
    vi.spyOn(ControlCenterClient.prototype, "refreshWithToken").mockResolvedValue({
      accessToken: "cc-access-token",
      refreshToken: "cc-refresh-token-next",
      expiresInSec: 900,
      user: {
        id: "u1",
        email: "dev@acme.test",
        displayName: "Dev",
        platformRole: "user",
        status: "active",
        createdAt: nowIso
      },
      activeOrg: {
        id: "org1",
        name: "Acme",
        slug: "acme",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["code", "ask", "plan", "auto"],
        maxSandboxes: 5,
        maxRunningSandboxes: 2,
        maxRunningSessionSpaces: 2,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "tracking-harness/sandbox:latest",
        systemInstructionsPrefix: "",
        createdAt: nowIso,
        updatedAt: nowIso
      },
      orgRole: "org_admin",
      organizations: [
        {
          orgId: "org1",
          orgSlug: "acme",
          orgName: "Acme",
          role: "org_admin"
        }
      ]
    });
    vi.spyOn(ControlCenterClient.prototype, "getAccessToken").mockReturnValue("cc-access-token");
    vi.spyOn(ControlCenterClient.prototype, "getEffectiveCatalog").mockResolvedValue({
      models: [],
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["code", "ask", "plan", "auto"],
        systemInstructionsPrefix: ""
      },
      defaultModelId: ""
    });
    vi.spyOn(ControlCenterClient.prototype, "getMyUsage").mockResolvedValue(null as never);
    vi.spyOn(ControlCenterClient.prototype, "getRuntimeContext").mockResolvedValue({
      managed: true,
      allowLocalCustomProviders: true,
      llmGatewayBaseUrl: "http://127.0.0.1:14491/llm",
      llmToken: "short-lived-token",
      tokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["code", "ask", "plan", "auto"],
        systemInstructionsPrefix: ""
      },
      models: []
    });
    vi.spyOn(ControlCenterClient.prototype, "logout").mockResolvedValue(undefined);
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true })
    } as Response);

    vi.spyOn(HarnessRpcClient.prototype, "call").mockImplementation((async (method: string) => {
      if (method === "session.list") return sessionListPromise;
      if (method === "session.get") {
        return { session: daemonSession, events: [], todos: [], diffs: [], artifacts: [] };
      }
      if (method === "settings.get") return baseSettings;
      if (method === "workspace.env") return baseEnv;
      return [];
    }) as never);
    vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

    const bridge = createBrowserPlatformBridge({
      isDesktop: true,
      platform: "windows",
      runtimeMode: "local-daemon",
      defaultServerUrl: "http://127.0.0.1:14391",
      localDaemonUrl: "http://127.0.0.1:14391",
      defaultControlCenterUrl: "http://127.0.0.1:14491",
      requireControlCenterAuth: true,
      loadAuthSession: async () => ({
        controlCenterUrl: "http://127.0.0.1:14491",
        refreshToken: "cc-refresh-token"
      }),
      saveAuthSession: vi.fn(async () => {})
    });

    useHarnessStore.setState({ init: REAL_INIT, authStatus: "checking" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // init() 尚未完成前，client 已切换为 localDaemonUrl，但仍停留在 checking 态避免误点 + New
    await waitFor(() => {
      expect(useHarnessStore.getState().client.getBaseUrl()).toBe("http://127.0.0.1:14391");
    });
    expect(useHarnessStore.getState().authStatus).toBe("checking");
    expect(screen.queryByRole("button", { name: "New" })).toBeNull();
    expect(screen.getByText("正在校验中控中心登录状态...")).toBeTruthy();

    resolveSessionList([daemonSession]);
    await waitFor(() => {
      expect(useHarnessStore.getState().authStatus).toBe("authenticated");
      expect(useHarnessStore.getState().connected).toBe(true);
      expect(useHarnessStore.getState().activeSessionId).toBe(daemonSession.id);
    });
    expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();
  });
});

describe("模型目录关联填充、动态推理强度与读图拦截", () => {
  const realClient = useHarnessStore.getState().client;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      init: REAL_INIT,
      setActiveModel: REAL_SET_ACTIVE_MODEL,
      connected: false,
      authStatus: "unauthenticated",
      sessions: [],
      activeSessionId: null,
      settings: null,
      pendingAttachments: [],
      modelCatalog: [],
      settingsModalOpen: false
    });
  });

  it("支持关联知名模型自动填充、动态推理强度下拉、以及纯文本模型图片附件拦截与一键切换", async () => {
    const sess: SessionSummary = {
      id: "sess-vision-guard",
      title: "Vision Guard Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const knownCatalog = [
      {
        id: "anthropic/claude-sonnet-4-5",
        vendor: "anthropic",
        vendorName: "Anthropic",
        modelKey: "claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        aliases: [],
        suggestedProviderTypes: ["anthropic" as const, "openai" as const],
        supportsVision: true,
        inputModalities: ["text", "image"],
        contextWindowTokens: 200_000,
        maxOutputTokens: 64_000,
        supportsReasoning: true,
        supportedReasoningEfforts: ["low" as const, "high" as const],
        defaultReasoningEffort: "high" as const,
        inputPricePerMtok: 3,
        outputPricePerMtok: 15,
        source: "builtin" as const,
        updatedAt: new Date().toISOString()
      }
    ];

    const initialSettings: HarnessSettings = {
      activeModelId: "prov-local::text-only",
      providers: [
        {
          id: "prov-local",
          name: "My Proxy",
          type: "openai",
          baseUrl: "https://relay.example.com/v1",
          enabled: true
        }
      ],
      models: [
        {
          id: "prov-local::text-only",
          providerId: "prov-local",
          provider: "openai",
          model: "deepseek-chat",
          label: "Text Only DeepSeek",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 128_000,
          maxOutputTokens: 8_192,
          temperature: 0.2,
          fallbackModels: []
        },
        {
          id: "prov-local::vision-pro",
          providerId: "prov-local",
          provider: "openai",
          model: "gpt-4o",
          label: "GPT-4o Vision",
          enabled: true,
          supportsVision: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "high"],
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
    };

    let currentSettings = structuredClone(initialSettings);
    const callMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "settings.update") {
        currentSettings = {
          ...currentSettings,
          ...(params as Partial<HarnessSettings>)
        };
        return currentSettings;
      }
      if (method === "session.updateMode") {
        return {
          ...sess,
          modelId: (params as { modelId?: string })?.modelId
        };
      }
      if (method === "modelCatalog.list") {
        return {
          items: knownCatalog,
          total: knownCatalog.length,
          vendors: [{ id: "anthropic", name: "Anthropic", count: 1 }],
          syncStatus: {
            lastSyncedAt: null,
            status: "idle" as const,
            totalModels: 1,
            sources: []
          }
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: callMock,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      setActiveModel: REAL_SET_ACTIVE_MODEL,
      connected: true,
      authStatus: "unauthenticated",
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      settings: currentSettings,
      modelCatalog: knownCatalog,
      pendingAttachments: [
        {
          id: "att-img-ui-1",
          kind: "image",
          name: "screenshot.png",
          path: "/.tracking-harness/uploads/screenshot.png",
          mimeType: "image/png",
          sizeBytes: 1024
        }
      ],
      settingsModalOpen: false
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 当前模型不支持读图但待发送附件有图片 -> 展示拦截提示并禁用发送按钮
    const warning = screen.getByTestId("vision-unsupported-warning");
    expect(warning.textContent).toContain("Text Only DeepSeek");
    const sendBtn = screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);

    // 2. 点击「切换为 GPT-4o Vision」后警告消失且恢复可发送
    fireEvent.click(within(warning).getByRole("button", { name: /切换为 GPT-4o Vision/ }));
    await waitFor(() => {
      expect(screen.queryByTestId("vision-unsupported-warning")).toBeNull();
    });
    expect(sendBtn.disabled).toBe(false);

    // 3. 打开设置并切换到「模型与供应商」菜单，验证非推理模型不显示推理强度下拉，支持推理模型仅显示支持的档位
    act(() => {
      useHarnessStore.getState().setModalOpen("settings", true);
    });
    fireEvent.click(screen.getByTestId("settings-nav-providers"));
    expect(screen.queryByLabelText("Reasoning effort for deepseek-chat")).toBeNull();
    const gpt4oEffortSelect = screen.getByLabelText("gpt-4o 推理深度") as HTMLButtonElement;
    const effortOptionValues = readCustomSelectOptions(gpt4oEffortSelect).map((o) => o.value);
    expect(effortOptionValues).toEqual(["low", "high"]);

    // 4. 在新增自定义模型处输入模型 ID 并关联知名模型 + 手动修改上下文后保存
    fireEvent.click(screen.getByRole("button", { name: "关联目录与参数" }));
    fireEvent.change(screen.getByLabelText("为 My Proxy 添加自定义模型"), {
      target: { value: "relay/sonnet-custom" }
    });
    selectCustomSelectOption(
      screen.getByLabelText("为 My Proxy 关联已知模型"),
      "anthropic/claude-sonnet-4-5"
    );
    const ctxInput = screen.getByLabelText("最大上下文 Token 数") as HTMLInputElement;
    expect(ctxInput.value).toBe("200000");
    fireEvent.change(ctxInput, { target: { value: "256000" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));

    await waitFor(() => {
      const saved = useHarnessStore
        .getState()
        .settings?.models.find((m) => m.model === "relay/sonnet-custom");
      expect(saved).toBeDefined();
      expect(saved?.catalogModelId).toBe("anthropic/claude-sonnet-4-5");
      expect(saved?.supportsVision).toBe(true);
      expect(saved?.supportsReasoning).toBe(true);
      expect(saved?.supportedReasoningEfforts).toEqual(["low", "high"]);
      expect(saved?.contextWindowTokens).toBe(256_000);
    });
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
    const composerInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(composerInput, { target: { value: "/" } });
    expect(screen.getByRole("button", { name: /\/compact/i })).toBeTruthy();

    fireEvent.change(composerInput, { target: { value: "/compact Keep TS contracts" } });
    fireEvent.keyDown(composerInput, { key: "Enter", code: "Enter" });
    await waitFor(() => {
      expect(compactMock).toHaveBeenCalledWith({
        sessionId: sess.id,
        focus: "Keep TS contracts"
      });
    });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(composerInput.value).toBe("");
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
});

describe("packages/ui 外观与交互偏好、异步任务通知与 Desktop 防休眠（Issue #97）", () => {
  const PREFS_KEY = "tracking-harness:ui-prefs";
  const realMatchMedia = window.matchMedia;
  const realNotification = window.Notification;
  const realInit = useHarnessStore.getState().init;
  const realSendMessage = useHarnessStore.getState().sendMessage;

  afterEach(() => {
    cleanup();
    localStorage.clear();
    document.documentElement.classList.remove("dark");
    document.documentElement.style.removeProperty("--prose-font-scale");
    delete document.documentElement.dataset.fontScale;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: realMatchMedia
    });
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: realNotification
    });
    useHarnessStore.setState({
      init: realInit,
      sendMessage: realSendMessage,
      platformBridge: null,
      themePreference: "light",
      theme: "light",
      fontSizePreset: "md",
      viewDensity: "normal",
      sendShortcut: "enter",
      notificationsEnabled: true,
      preventSleepEnabled: true,
      preventSleepActive: false,
      activeSessionId: null,
      activeSessionStatus: "idle",
      pendingInterrupt: null,
      sessionError: null,
      sessions: [],
      messages: [],
      settings: null
    });
    vi.restoreAllMocks();
  });

  const baseSettings: HarnessSettings = {
    activeModelId: "m-pref",
    providers: [{ id: "p-pref", name: "Mock", type: "mock", enabled: true }],
    models: [
      {
        id: "m-pref",
        providerId: "p-pref",
        provider: "mock",
        model: "mock-1",
        label: "Mock 1",
        enabled: true,
        reasoningEffort: "medium",
        contextWindowTokens: 128_000,
        maxOutputTokens: 4096,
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

  it("支持 Settings 主题三态（light/dark/system）、正文字号缩放、持久化，并在 Web 端隐藏 Desktop 防休眠开关", async () => {
    let mediaMatches = false;
    const listeners = new Set<(e: MediaQueryListEvent) => void>();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("dark") ? mediaMatches : false,
        media: query,
        onchange: null,
        addEventListener: (_type: string, cb: (e: MediaQueryListEvent) => void) => listeners.add(cb),
        removeEventListener: (_type: string, cb: (e: MediaQueryListEvent) => void) => listeners.delete(cb),
        addListener: (cb: (e: MediaQueryListEvent) => void) => listeners.add(cb),
        removeListener: (cb: (e: MediaQueryListEvent) => void) => listeners.delete(cb),
        dispatchEvent: vi.fn()
      }))
    });

    const ts = new Date().toISOString();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      settings: baseSettings,
      sessions: [
        {
          id: "sess-pref-web",
          title: "Pref Web",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 1,
          createdAt: ts,
          updatedAt: ts
        }
      ],
      activeSessionId: "sess-pref-web",
      messages: [
        {
          id: "ast-pref-1",
          role: "assistant",
          text: "Hello typography scale",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: ts
        }
      ]
    });

    const webBridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={webBridge} />);

    // 打开 Settings：Web 端应隐藏 Desktop 防休眠选项，但显示外观与偏好分区
    fireEvent.click(screen.getByTitle("设置"));
    const appearanceSection = await screen.findByTestId("settings-appearance-section");
    expect(within(appearanceSection).queryByTestId("desktop-prevent-sleep-row")).toBeNull();

    // 切换主题为 system（此时系统为浅色，应保持浅色），随后模拟系统切为深色
    fireEvent.click(within(appearanceSection).getByTestId("theme-option-system"));
    expect(useHarnessStore.getState().themePreference).toBe("system");
    expect(useHarnessStore.getState().theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    mediaMatches = true;
    // 同步重新通过 setThemePreference("system") 触发系统偏好解析，验证 system -> dark 跟随生效
    act(() => {
      useHarnessStore.getState().setThemePreference("system");
    });
    expect(useHarnessStore.getState().theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    // 正文字号默认选中「标准」(14px / 0.875)，切换各档位并校验 CSS 变量与持久化
    const fontSmBtn = within(appearanceSection).getByTestId("font-size-option-sm");
    const fontMdBtn = within(appearanceSection).getByTestId("font-size-option-md");
    const fontLgBtn = within(appearanceSection).getByTestId("font-size-option-lg");
    const fontXlBtn = within(appearanceSection).getByTestId("font-size-option-xl");
    expect(fontSmBtn.textContent).toContain("小");
    expect(fontSmBtn.textContent).toContain("12px");
    expect(fontMdBtn.textContent).toContain("标准");
    expect(fontMdBtn.textContent).toContain("14px");
    expect(fontMdBtn.getAttribute("aria-checked")).toBe("true");
    expect(fontLgBtn.textContent).toContain("大");
    expect(fontLgBtn.textContent).toContain("16px");
    expect(fontXlBtn.textContent).toContain("特大");
    expect(fontXlBtn.textContent).toContain("18px");

    fireEvent.click(fontSmBtn);
    expect(document.documentElement.style.getPropertyValue("--prose-font-scale")).toBe("0.75");
    expect(document.documentElement.dataset.fontScale).toBe("sm");

    fireEvent.click(fontXlBtn);
    expect(document.documentElement.style.getPropertyValue("--prose-font-scale")).toBe("1.125");
    expect(document.documentElement.dataset.fontScale).toBe("xl");

    fireEvent.click(fontLgBtn);
    expect(document.documentElement.style.getPropertyValue("--prose-font-scale")).toBe("1");
    expect(document.documentElement.dataset.fontScale).toBe("lg");

    // 对话视图密度默认选中「标准」，切换为「详细」并校验 store 与持久化
    expect(
      within(appearanceSection).getByTestId("view-density-option-normal").getAttribute("aria-checked")
    ).toBe("true");
    fireEvent.click(within(appearanceSection).getByTestId("view-density-option-verbose"));
    expect(useHarnessStore.getState().viewDensity).toBe("verbose");

    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") as Record<string, unknown>;
    expect(saved.themePreference).toBe("system");
    expect(saved.theme).toBe("dark");
    expect(saved.fontSizePreset).toBe("lg");
    expect(saved.viewDensity).toBe("verbose");

    // 侧栏账户菜单内包含三档主题切换且与设置页双向同步 (#345)
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));
    fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
    expect(screen.getByTestId("sidebar-theme-option-system").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("sidebar-theme-option-light"));
    expect(useHarnessStore.getState().theme).toBe("light");
    expect(useHarnessStore.getState().themePreference).toBe("light");
  });

  it("发送键支持 Enter 与 Ctrl+Enter 切换，并拦截中文 IME 组合态回车误发送", async () => {
    const sentContents: string[] = [];
    const sendSpy = vi.fn(async (content: string) => {
      sentContents.push(content);
      return true;
    });
    const ts = new Date().toISOString();
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      settings: baseSettings,
      sendMessage: sendSpy,
      sessions: [
        {
          id: "sess-ime-97",
          title: "IME Check",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: ts,
          updatedAt: ts
        }
      ],
      activeSessionId: "sess-ime-97",
      activeSessionStatus: "idle"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const textarea = screen.getByTestId("composer-input") as HTMLTextAreaElement;

    // 1. 默认 Enter 模式：IME 组合态回车（isComposing / compositionStart / keyCode=229）不得触发发送
    fireEvent.change(textarea, { target: { value: "nihao" } });
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 });
    expect(sentContents).toEqual([]);

    // 2. 结束组合后按 Enter 正常发送
    fireEvent.compositionEnd(textarea);
    fireEvent.change(textarea, { target: { value: "你好" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(sentContents).toEqual(["你好"]));

    // 3. 在 Settings 切换发送键为 Ctrl+Enter：普通 Enter 不发送，Ctrl+Enter 正常发送（且组词期间仍拦截）
    fireEvent.click(screen.getByTitle("设置"));
    const appearanceSection = await screen.findByTestId("settings-appearance-section");
    fireEvent.click(within(appearanceSection).getByTestId("send-shortcut-option-ctrl_enter"));
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));

    expect(screen.queryByTestId("composer-send-shortcut-hint")).toBeNull();
    expect(screen.getByRole("button", { name: "发送消息" }).getAttribute("title")).toContain("Ctrl+Enter");
    expect(textarea.getAttribute("data-send-shortcut")).toBe("ctrl_enter");

    fireEvent.change(textarea, { target: { value: "Line 1" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sentContents).toEqual(["你好"]);

    // IME 组合态下按 Ctrl+Enter 也不得误发送
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(sentContents).toEqual(["你好"]);
    fireEvent.compositionEnd(textarea);

    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(sentContents).toEqual(["你好", "Line 1"]));
  });

  it("窗口失焦时触发双端异步任务通知（聚焦静默、可开关控制），并验证 Desktop 运行中防休眠启停闭环", async () => {
    const browserNotifications: Array<{ title: string; body?: string; tag?: string }> = [];
    class MockNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = vi.fn(async () => "granted" as NotificationPermission);
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, options?: NotificationOptions) {
        browserNotifications.push({ title, body: options?.body, tag: options?.tag });
      }
    }
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: MockNotification
    });

    const ts = new Date().toISOString();
    const sess: SessionSummary = {
      id: "sess-notify-97",
      title: "Long Build Task",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: ts,
      updatedAt: ts
    };

    // A. Web 端：窗口聚焦时不发通知；失焦时发 Browser Notification；关闭开关后不发
    const webBridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      platformBridge: webBridge,
      settings: baseSettings,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      lastSeenSeq: 0,
      notificationsEnabled: true
    });

    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);

    // 聚焦期间完成任务 -> 不发系统通知
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 1,
        sessionId: sess.id,
        runId: "r1",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 2,
        sessionId: sess.id,
        runId: "r1",
        timestamp: ts,
        event: { type: "session.status", status: "idle" }
      });
    });
    expect(browserNotifications).toHaveLength(0);

    // 窗口失焦期间：进入审批 / 澄清 / 接管 / 完成 / 异常均只发送一次去重通知
    hasFocusSpy.mockReturnValue(false);
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 3,
        sessionId: sess.id,
        runId: "r2",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 4,
        sessionId: sess.id,
        runId: "r2",
        timestamp: ts,
        event: { type: "session.status", status: "awaiting_approval", reason: "Approve bash" }
      });
      // 紧接着的 approval.requested 不应重复弹通知
      useHarnessStore.getState().applyEventEnvelope({
        seq: 5,
        sessionId: sess.id,
        runId: "r2",
        timestamp: ts,
        event: {
          type: "approval.requested",
          interruptId: "int-1",
          toolName: "bash",
          args: {},
          description: "Approve bash",
          allowedDecisions: ["approve", "reject"]
        }
      });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 6,
        sessionId: sess.id,
        runId: "r2",
        timestamp: ts,
        event: { type: "session.status", status: "error", reason: "Quota exceeded" }
      });
    });
    await waitFor(() => expect(browserNotifications).toHaveLength(2));
    expect(browserNotifications[0]!.title).toContain("需要工具审批");
    expect(browserNotifications[1]!.title).toContain("任务执行失败");

    // 关闭通知开关后不再触发
    useHarnessStore.getState().setNotificationsEnabled(false);
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 7,
        sessionId: sess.id,
        runId: "r3",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      });
      useHarnessStore.getState().applyEventEnvelope({
        seq: 8,
        sessionId: sess.id,
        runId: "r3",
        timestamp: ts,
        event: { type: "session.status", status: "idle" }
      });
    });
    expect(browserNotifications).toHaveLength(2);

    // B. Desktop 端：通过 IPlatformBridge 调用原生通知与防休眠（仅 running 激活，结束后释放）
    const desktopNotifySpy = vi.fn(async (_payload: { title: string; body: string; tag?: string }) => {});
    const preventSleepSpy = vi.fn(async (_enabled: boolean, _reason?: string) => {});
    const desktopBridge = createBrowserPlatformBridge({
      isDesktop: true,
      platform: "windows",
      sendNotification: desktopNotifySpy,
      setPreventSleep: preventSleepSpy
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      notificationsEnabled: true,
      preventSleepEnabled: true,
      activeSessionStatus: "idle"
    });
    render(<WorkbenchLayout platformBridge={desktopBridge} />);

    // Settings 弹窗在 Desktop 端显示防休眠开关
    fireEvent.click(screen.getByTitle("设置"));
    expect(await screen.findByTestId("desktop-prevent-sleep-row")).toBeTruthy();

    // 任务启动 -> 激活防休眠
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 9,
        sessionId: sess.id,
        runId: "r4",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      });
    });
    expect(useHarnessStore.getState().preventSleepActive).toBe(true);
    expect(preventSleepSpy).toHaveBeenLastCalledWith(true, "Tracking Harness agent task running");

    // 等待澄清 -> 释放防休眠，并发送 Desktop 原生通知
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 10,
        sessionId: sess.id,
        runId: "r4",
        timestamp: ts,
        event: { type: "session.status", status: "awaiting_clarification", reason: "Pick framework" }
      });
    });
    expect(useHarnessStore.getState().preventSleepActive).toBe(false);
    expect(preventSleepSpy).toHaveBeenLastCalledWith(false, undefined);
    await waitFor(() => expect(desktopNotifySpy).toHaveBeenCalledTimes(1));
    expect(desktopNotifySpy.mock.calls[0]![0]).toMatchObject({
      title: expect.stringContaining("需要你补充信息"),
      body: expect.stringContaining("Pick framework")
    });

    // 恢复运行 -> 重新激活防休眠；中止（paused）-> 释放防休眠
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 11,
        sessionId: sess.id,
        runId: "r4",
        timestamp: ts,
        event: { type: "session.status", status: "running" }
      });
    });
    expect(useHarnessStore.getState().preventSleepActive).toBe(true);

    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 12,
        sessionId: sess.id,
        runId: "r4",
        timestamp: ts,
        event: { type: "session.status", status: "paused", reason: "Aborted by user" }
      });
    });
    expect(useHarnessStore.getState().preventSleepActive).toBe(false);
    expect(preventSleepSpy).toHaveBeenLastCalledWith(false, undefined);
  });
});

describe("Customize Skills & Memory (#98)", () => {
  beforeEach(() => {
    useHarnessStore.setState({ init: vi.fn(async () => {}) });
  });

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      activeSessionId: null,
      sessions: [],
      messages: [],
      settings: null
    });
  });

  it("Customize 按作用域分组展示 Skills/Memory、支持 SKILL.md 预览、Memory 编辑与开关实时同步 Context Monitor (#98)", async () => {
    const initialSkills: SkillSummary[] = [
      {
        id: "proj-alpha",
        name: "proj-alpha",
        description: "Project scoped alpha skill",
        path: "/skills/proj-alpha/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 120
      },
      {
        id: "global-beta",
        name: "global-beta",
        description: "Global user beta skill",
        path: "/skills/global-beta/SKILL.md",
        scope: "global",
        enabled: true,
        tokensEstimate: 80
      }
    ];
    let serverSkills = initialSkills.map((s) => ({ ...s }));
    let serverMemories: MemoryFileSummary[] = [
      {
        path: "/memories/AGENTS.md",
        title: "Project AGENTS.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 150
      },
      {
        path: "/memories/USER_AGENTS.md",
        title: "Global User Memory",
        scope: "global",
        enabled: true,
        tokensEstimate: 50
      }
    ];
    let agentsContent = "# Project Rules\nInitial guidelines.";

    const buildSnapshot = () => {
      const activeSkills = serverSkills.filter((s) => s.enabled);
      const activeMems = serverMemories.filter((m) => m.enabled);
      const skillsTokens = activeSkills.reduce((acc, s) => acc + s.tokensEstimate, 0);
      const memTokens = activeMems.reduce((acc, m) => acc + m.tokensEstimate, 0);
      const usedTokens = 500 + skillsTokens + memTokens;
      return {
        usedTokens,
        totalTokens: 100_000,
        usedPercent: Number(((usedTokens / 100_000) * 100).toFixed(1)),
        reservedTokens: 15_000,
        reservedPercent: 15,
        allocatedTokens: usedTokens + 15_000,
        allocatedPercent: 16,
        freeTokens: 85_000 - usedTokens,
        freePercent: 84,
        categories: [
          { key: "messages", label: "Messages", tokens: 500, percent: 0.5, color: "#C96442" },
          { key: "skills", label: "Skills", tokens: skillsTokens, percent: 0.2, color: "#D19A45" },
          {
            key: "memory_files",
            label: "Memory files",
            tokens: memTokens,
            percent: 0.2,
            color: "#7C8B99"
          }
        ],
        mcpToolsList: [],
        skillsList: activeSkills.map((s) => ({
          id: s.id,
          name: s.name,
          source: s.path,
          tokens: s.tokensEstimate
        })),
        memoryFilesList: activeMems.map((m) => ({
          id: m.path,
          name: m.title,
          source: m.path,
          tokens: m.tokensEstimate
        }))
      };
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "skills.list") return serverSkills;
      if (method === "memories.list") return serverMemories;
      if (method === "skills.read") {
        return {
          id: "proj-alpha",
          path: "/skills/proj-alpha/SKILL.md",
          content: "---\nname: proj-alpha\n---\n# Alpha Skill Guide\nAlways verify before merge."
        };
      }
      if (method === "skills.toggle") {
        const p = params as { id: string; enabled: boolean };
        serverSkills = serverSkills.map((s) => (s.id === p.id ? { ...s, enabled: p.enabled } : s));
        return serverSkills.find((s) => s.id === p.id)!;
      }
      if (method === "memories.read") {
        const p = params as { path: string };
        const meta = serverMemories.find((m) => m.path === p.path)!;
        return {
          ...meta,
          content: p.path === "/memories/AGENTS.md" ? agentsContent : "# Global Preferences\nBe concise."
        };
      }
      if (method === "memories.write") {
        const p = params as { path: string; content: string };
        agentsContent = p.content;
        const nextTokens = Math.max(1, Math.ceil(p.content.length / 4));
        serverMemories = serverMemories.map((m) =>
          m.path === p.path ? { ...m, tokensEstimate: nextTokens } : m
        );
        return serverMemories.find((m) => m.path === p.path)!;
      }
      if (method === "memories.toggle") {
        const p = params as { path: string; enabled: boolean };
        serverMemories = serverMemories.map((m) =>
          m.path === p.path ? { ...m, enabled: p.enabled } : m
        );
        return serverMemories.find((m) => m.path === p.path)!;
      }
      if (method === "session.get") {
        return {
          session: {
            id: "sess-98",
            title: "Session 98",
            status: "idle",
            permissionMode: "auto",
            workspaceRoot: "/ws",
            lastSeq: 0,
            createdAt: "2026-11-25T00:00:00.000Z",
            updatedAt: "2026-11-25T00:00:00.000Z"
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: buildSnapshot()
        };
      }
      return {};
    });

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
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    useHarnessStore.setState({
      client: { call } as never,
      activeSessionId: "sess-98",
      rightInspectorOpen: true,
      customizeModalOpen: true,
      settings: baseSettings,
      skills: serverSkills,
      memories: serverMemories,
      contextSnapshot: buildSnapshot() as never
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(
      <>
        <RightInspector platformBridge={bridge} />
        <CustomizeModal />
      </>
    );

    // 1. 验证按作用域分组展示与初始 Context Monitor Token 数值（上下文板块默认折叠，先展开）
    expect(screen.getByText("项目级作用域（1）")).toBeTruthy();
    expect(screen.getByText("全局作用域（1）")).toBeTruthy();
    fireEvent.click(screen.getByTestId("inspector-context-toggle"));
    const skillsRow = document.querySelector('[data-context-row="skills"]') as HTMLElement;
    const memRow = document.querySelector('[data-context-row="memory_files"]') as HTMLElement;
    expect(skillsRow.textContent).toContain("200");
    expect(memRow.textContent).toContain("200");

    // 2. 预览 SKILL.md 内容
    fireEvent.click(screen.getByRole("button", { name: "预览 proj-alpha 的 SKILL.md" }));
    const previewBox = await screen.findByTestId("skill-preview-proj-alpha");
    expect(previewBox.textContent).toContain("# Alpha Skill Guide");

    // 3. 禁用 proj-alpha 后，右侧 Context Monitor Skills Token 从 200 降至 80
    fireEvent.click(screen.getByRole("switch", { name: "停用 Skill proj-alpha" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("skills.toggle", { id: "proj-alpha", enabled: false });
      expect(skillsRow.textContent).toContain("80");
    });

    // 4. 在线编辑保存 Project AGENTS.md 后，列表与 Context Monitor Memory Token 同步更新
    fireEvent.click(screen.getByRole("button", { name: "编辑 Project AGENTS.md" }));
    const editor = (await screen.findByLabelText("Project AGENTS.md 记忆编辑器")) as HTMLTextAreaElement;
    const nextContent = "# Project Rules\n" + "Detailed architecture directive. ".repeat(16);
    fireEvent.change(editor, { target: { value: nextContent } });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));

    const expectedUpdatedTok = Math.ceil(nextContent.length / 4);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("memories.write", {
        path: "/memories/AGENTS.md",
        content: nextContent
      });
      expect(screen.getByTestId("memory-item-/memories/AGENTS.md").textContent).toContain(
        `${expectedUpdatedTok} Token`
      );
      expect(memRow.textContent).toContain(String(expectedUpdatedTok + 50));
    });

    // 5. 禁用 Project AGENTS.md 后，Context Monitor Memory Token 即时回落至 50
    fireEvent.click(screen.getByRole("switch", { name: "停用记忆文件 Project AGENTS.md" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("memories.toggle", {
        path: "/memories/AGENTS.md",
        enabled: false
      });
      expect(memRow.textContent).toContain("50");
    });
  });

  it("#99 SearchModal 支持 Ctrl+K 呼出、防抖全文检索、范围过滤、分页加载、安全高亮与点击直达定位", async () => {
    const now = "2026-11-25T03:00:00.000Z";
    const sessions: SessionSummary[] = [
      {
        id: "sess-search-1",
        title: "全文搜索会话 Alpha",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 3,
        createdAt: now,
        updatedAt: now
      },
      {
        id: "sess-search-2",
        title: "常规会话 Beta",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 1,
        createdAt: now,
        updatedAt: now
      }
    ];

    const art1: ArtifactRecord = {
      artifactId: "art-search-1",
      title: "FTS5 Design Spec",
      kind: "markdown",
      content: "SQLite FTS5 supports 检索高亮 and snippet matching.",
      version: 1,
      createdAt: now
    };
    const art2: ArtifactRecord = {
      artifactId: "art-search-2",
      title: "Latest Report",
      kind: "markdown",
      content: "Unrelated latest artifact v2",
      version: 1,
      createdAt: now
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "session.list") return sessions;
      if (method === "session.search") {
        const p = params as SessionSearchParams;
        const offset = p.offset ?? 0;
        if (p.scope === "messages") {
          return {
            query: p.query,
            items: [
              {
                sessionId: "sess-search-1",
                sessionTitle: "全文搜索会话 Alpha",
                sessionStatus: "idle",
                isPinned: false,
                isArchived: false,
                updatedAt: now,
                hitKind: "user_message",
                seq: 1,
                messageId: "mu-search-1",
                snippet: "请帮忙设计 <script>alert(1)</script> 检索高亮 方案",
                matchRanges: [[32, 36]],
                matchedAt: now,
                matchCount: 1
              }
            ],
            total: 1,
            limit: p.limit ?? 20,
            offset,
            hasMore: false
          };
        }
        if (offset === 0) {
          return {
            query: p.query,
            items: [
              {
                sessionId: "sess-search-1",
                sessionTitle: "全文搜索会话 Alpha",
                sessionStatus: "idle",
                isPinned: false,
                isArchived: false,
                updatedAt: now,
                hitKind: "artifact",
                seq: 3,
                artifactId: "art-search-1",
                artifactTitle: "FTS5 Design Spec",
                snippet: "SQLite FTS5 supports 检索高亮 and snippet matching.",
                matchRanges: [[21, 25]],
                matchedAt: now,
                matchCount: 2,
                hits: [
                  {
                    hitKind: "artifact",
                    seq: 3,
                    artifactId: "art-search-1",
                    artifactTitle: "FTS5 Design Spec",
                    snippet: "SQLite FTS5 supports 检索高亮 and snippet matching.",
                    matchRanges: [[21, 25]],
                    matchedAt: now
                  },
                  {
                    hitKind: "user_message",
                    seq: 1,
                    messageId: "mu-search-1",
                    snippet: "请帮忙设计 检索高亮 方案",
                    matchRanges: [[6, 10]],
                    matchedAt: now
                  }
                ]
              }
            ],
            total: 2,
            limit: p.limit ?? 20,
            offset: 0,
            hasMore: true
          };
        }
        return {
          query: p.query,
          items: [
            {
              sessionId: "sess-search-2",
              sessionTitle: "常规会话 Beta",
              sessionStatus: "idle",
              isPinned: false,
              isArchived: false,
              updatedAt: now,
              hitKind: "assistant_message",
              seq: 1,
              messageId: "ma-search-2",
              snippet: "这里也提到了 检索高亮",
              matchRanges: [[7, 11]],
              matchedAt: now,
              matchCount: 1
            }
          ],
          total: 2,
          limit: p.limit ?? 20,
          offset: 1,
          hasMore: false
        };
      }
      if (method === "session.get") {
        const p = params as { sessionId: string };
        if (p.sessionId === "sess-search-1") {
          return {
            session: sessions[0],
            events: [
              {
                seq: 1,
                sessionId: "sess-search-1",
                runId: "run-1",
                timestamp: now,
                event: {
                  type: "message.user",
                  messageId: "mu-search-1",
                  content: "请帮忙设计 检索高亮 方案",
                  attachments: []
                }
              },
              {
                seq: 2,
                sessionId: "sess-search-1",
                runId: "run-1",
                timestamp: now,
                event: {
                  type: "message.completed",
                  messageId: "ma-search-1",
                  content: "这是基于 FTS5 的方案。"
                }
              },
              {
                seq: 3,
                sessionId: "sess-search-1",
                runId: "run-1",
                timestamp: now,
                event: { type: "artifact.emitted", artifact: art1 }
              },
              {
                seq: 4,
                sessionId: "sess-search-1",
                runId: "run-2",
                timestamp: now,
                event: { type: "artifact.emitted", artifact: art2 }
              }
            ],
            todos: [],
            diffs: [],
            artifacts: [art1, art2]
          };
        }
        return {
          session: sessions[1],
          events: [
            {
              seq: 1,
              sessionId: "sess-search-2",
              runId: "run-2",
              timestamp: now,
              event: {
                type: "message.completed",
                messageId: "ma-search-2",
                content: "常规会话 Beta 内容"
              }
            }
          ],
          todos: [],
          diffs: [],
          artifacts: []
        };
      }
      return {};
    });

    useHarnessStore.setState({
      authStatus: "authenticated",
      connected: true,
      client: { call, subscribe: () => () => {} } as never,
      sessions,
      activeSessionId: "sess-search-2",
      messages: [
        {
          id: "ma-search-2",
          role: "assistant",
          text: "常规会话 Beta 内容",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now
        }
      ],
      artifacts: [],
      activeArtifactId: null,
      searchModalOpen: false,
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
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. Ctrl+K 打开 SearchModal，空关键词不请求 session.search
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = screen.getByRole("dialog", { name: "搜索对话" });
    expect(dialog).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith("session.search", expect.anything());

    // 2. 输入关键词触发防抖检索，展示命中标题、片段高亮与 Load more 分页
    const input = within(dialog).getByTestId("search-modal-input");
    fireEvent.change(input, { target: { value: "检索高亮" } });

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.search", {
        query: "检索高亮",
        scope: "all",
        includeArchived: true,
        limit: 20,
        offset: 0
      });
    });

    const hitRow1 = await within(dialog).findByTestId("search-result-sess-search-1");
    expect(hitRow1.textContent).toContain("FTS5 Design Spec");
    expect(hitRow1.querySelector("mark")?.textContent).toBe("检索高亮");

    // 点击 Load more 拉取下一页结果
    const loadMoreBtn = within(dialog).getByTestId("search-load-more");
    fireEvent.click(loadMoreBtn);
    await waitFor(() => {
      expect(within(dialog).getByTestId("search-result-sess-search-2")).toBeTruthy();
    });

    // 3. 切换 scope=messages 过滤，并确保 XSS 字符串按纯文本安全转义渲染
    fireEvent.click(within(dialog).getByRole("button", { name: "消息" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "session.search",
        expect.objectContaining({ query: "检索高亮", scope: "messages" })
      );
    });
    await waitFor(() => {
      const msgHit = within(dialog).getByTestId("search-result-sess-search-1");
      expect(msgHit.textContent).toContain("<script>alert(1)</script>");
      expect(msgHit.querySelector("script")).toBeNull();
    });

    // 4. 切回 All，等待 Artifact 命中卡片更新后点击，应关闭弹窗、打开命中的 v1 Artifact 并高亮宿主消息
    fireEvent.click(within(dialog).getByRole("button", { name: "全部" }));
    await within(dialog).findByText("FTS5 Design Spec");
    const artResultCard = within(dialog).getByTestId("search-result-sess-search-1");
    fireEvent.click(artResultCard.querySelector("button")!);

    await waitFor(() => {
      expect(useHarnessStore.getState().searchModalOpen).toBe(false);
      expect(useHarnessStore.getState().activeSessionId).toBe("sess-search-1");
      expect(useHarnessStore.getState().activeArtifactId).toBe("art-search-1");
    });

    await waitFor(() => {
      expect(screen.getByTestId("artifact-header-title").textContent).toBe("FTS5 Design Spec");
      expect(document.querySelector('[data-search-highlighted="true"]')).toBeTruthy();
    });
  });

  it("#101 ChatThread 渲染消息级编辑重发/重新生成/分叉/回退按钮、还原确认弹窗及 session.rewound 事件回放", async () => {
    const now = "2026-11-25T10:00:00.000Z";
    const sessions: SessionSummary[] = [
      {
        id: "sess-rewind-1",
        title: "检查点回退测试会话",
        status: "idle",
        permissionMode: "auto",
        workspaceRoot: "/repo",
        lastSeq: 6,
        createdAt: now,
        updatedAt: now
      }
    ];

    const turn2Diff: FileDiffRecord = {
      diffId: "diff-turn2-1",
      filePath: "/created-in-turn2.ts",
      additions: 12,
      deletions: 0,
      patch: "+export const v = 1;",
      beforeContent: "",
      afterContent: "export const v = 1;\n",
      existedBefore: false,
      timestamp: now
    };

    const cp1: TurnCheckpoint = {
      checkpointId: "cp-turn-1",
      userMessageId: "u1",
      assistantMessageId: "a1",
      seq: 3,
      messageCount: 2,
      timestamp: now
    };
    const cp2: TurnCheckpoint = {
      checkpointId: "cp-turn-2",
      parentCheckpointId: "cp-turn-1",
      userMessageId: "u2",
      assistantMessageId: "a2",
      seq: 6,
      messageCount: 4,
      timestamp: now
    };

    const turn1Detail = {
      session: { ...sessions[0]!, lastSeq: 7 },
      events: [
        {
          seq: 1,
          sessionId: "sess-rewind-1",
          runId: "r1",
          timestamp: now,
          event: { type: "message.user", messageId: "u1", content: "第一回合消息", attachments: [] }
        },
        {
          seq: 2,
          sessionId: "sess-rewind-1",
          runId: "r1",
          timestamp: now,
          event: { type: "message.completed", messageId: "a1", content: "第一回合回复" }
        },
        {
          seq: 3,
          sessionId: "sess-rewind-1",
          runId: "r1",
          timestamp: now,
          event: {
            type: "checkpoint.recorded",
            checkpointId: "cp-turn-1",
            userMessageId: "u1",
            assistantMessageId: "a1",
            messageCount: 2
          }
        }
      ],
      todos: [],
      diffs: [],
      artifacts: [],
      checkpoints: [cp1]
    };

    let subscribedHandler: ((env: HarnessEventEnvelope) => void) | null = null;
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "session.list") return sessions;
      if (method === "session.editAndResend") {
        return {
          runId: "r-edit",
          accepted: true,
          restoredFiles: ["/created-in-turn2.ts"],
          detail: {
            ...turn1Detail,
            events: [
              {
                seq: 1,
                sessionId: "sess-rewind-1",
                runId: "r-edit",
                timestamp: now,
                event: {
                  type: "message.user",
                  messageId: "u1",
                  content: (params as { content: string }).content,
                  attachments: []
                }
              }
            ],
            checkpoints: []
          }
        };
      }
      if (method === "session.regenerate") {
        return {
          runId: "r-regen",
          accepted: true,
          restoredFiles: [],
          detail: {
            ...turn1Detail,
            events: [turn1Detail.events[0]],
            checkpoints: []
          }
        };
      }
      if (method === "session.fork") {
        const forkedSession: SessionSummary = {
          id: "sess-forked-1",
          title: "检查点回退测试会话 (Fork)",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 3,
          createdAt: now,
          updatedAt: now
        };
        return { session: forkedSession, detail: turn1Detail };
      }
      if (method === "session.get") {
        const sid = (params as { sessionId: string }).sessionId;
        if (sid === "sess-forked-1") {
          return { ...turn1Detail, session: { ...sessions[0]!, id: "sess-forked-1", title: "检查点回退测试会话 (Fork)" } };
        }
        return turn1Detail;
      }
      if (method === "session.rewind") {
        return {
          rewound: true,
          toSeq: 3,
          checkpointId: "cp-turn-1",
          restoredFiles: ["/created-in-turn2.ts"],
          failedFiles: [],
          detail: turn1Detail
        };
      }
      return {};
    });

    useHarnessStore.setState({
      authStatus: "authenticated",
      connected: true,
      client: {
        call,
        subscribe: (_sid: string, handler: (env: HarnessEventEnvelope) => void) => {
          subscribedHandler = handler;
          return () => {
            subscribedHandler = null;
          };
        }
      } as never,
      sessions,
      activeSessionId: "sess-rewind-1",
      activeSessionStatus: "idle",
      lastSeenSeq: 6,
      checkpoints: [cp1, cp2],
      messages: [
        {
          id: "u1",
          role: "user",
          text: "第一回合消息",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now,
          seq: 1
        },
        {
          id: "a1",
          role: "assistant",
          text: "第一回合回复",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now,
          seq: 2,
          turnUserMessageId: "u1",
          checkpointId: "cp-turn-1"
        },
        {
          id: "u2",
          role: "user",
          text: "第二回合创建文件",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now,
          seq: 4
        },
        {
          id: "a2",
          role: "assistant",
          text: "第二回合已完成写入",
          toolCalls: [],
          diffs: [turn2Diff],
          artifacts: [],
          createdAt: now,
          seq: 5,
          turnUserMessageId: "u2",
          checkpointId: "cp-turn-2"
        }
      ],
      todos: [],
      diffs: [turn2Diff],
      artifacts: [],
      activeArtifactId: null
    });

    const writeTextSpy = vi.fn(async () => {});
    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextSpy }
    });

    try {
      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      // 1. 核对助手消息带有 data-checkpoint-id；操作栏默认隐藏（仅悬停/聚焦显示），复制按钮排在第一位，移除重新生成/撤销/cp:/Token用量
      const assistantRows = document.querySelectorAll('[data-message-role="assistant"]');
      expect(assistantRows).toHaveLength(2);
      expect(assistantRows[0]?.getAttribute("data-checkpoint-id")).toBe("cp-turn-1");
      expect(assistantRows[1]?.getAttribute("data-checkpoint-id")).toBe("cp-turn-2");

      const firstUserRow = document.querySelector('[data-user-message-id="u1"]') as HTMLElement;
      const userActionsBar = within(firstUserRow).getByTestId("user-message-actions");
      expect(userActionsBar.className).toContain("opacity-0");
      expect(userActionsBar.className).toContain("pointer-events-none");
      expect(userActionsBar.className).toContain("group-hover:opacity-100");
      expect(userActionsBar.className).toContain("group-hover:pointer-events-auto");
      expect(userActionsBar.className).toContain("focus-within:opacity-100");
      expect(userActionsBar.className).toContain("focus-within:pointer-events-auto");

      const userActionOrder = Array.from(userActionsBar.querySelectorAll("button")).map((b) =>
        b.getAttribute("data-testid")
      );
      expect(userActionOrder).toEqual([
        "msg-action-copy",
        "msg-action-edit",
        "msg-action-fork",
        "msg-action-rewind"
      ]);

      const firstAssistantRow = assistantRows[0] as HTMLElement;
      const assistantActionsBar = within(firstAssistantRow).getByTestId("assistant-message-actions");
      expect(assistantActionsBar.className).toContain("opacity-0");
      expect(assistantActionsBar.className).toContain("pointer-events-none");
      expect(assistantActionsBar.className).toContain("group-hover:opacity-100");
      expect(assistantActionsBar.className).toContain("group-hover:pointer-events-auto");
      expect(assistantActionsBar.className).toContain("focus-within:opacity-100");
      expect(assistantActionsBar.className).toContain("focus-within:pointer-events-auto");

      const assistantActionOrder = Array.from(assistantActionsBar.querySelectorAll("button")).map((b) =>
        b.getAttribute("data-testid")
      );
      expect(assistantActionOrder).toEqual(["msg-action-copy", "msg-action-fork"]);
      expect(within(firstAssistantRow).queryByTestId("msg-action-regenerate")).toBeNull();
      expect(within(firstAssistantRow).queryByTestId("msg-action-rewind")).toBeNull();
      expect(within(firstAssistantRow).queryByTestId("msg-checkpoint-badge")).toBeNull();
      expect(within(firstAssistantRow).queryByTestId("message-token-usage")).toBeNull();

      // 1b. 点击用户消息和助手消息的「复制」按钮写入剪贴板并切换为「已复制」
      const userCopyBtn = within(userActionsBar).getByTestId("msg-action-copy");
      fireEvent.click(userCopyBtn);
      await waitFor(() => {
        expect(writeTextSpy).toHaveBeenCalledWith("第一回合消息");
        expect(userCopyBtn.textContent).toContain("已复制");
      });

      const assistantCopyBtn = within(assistantActionsBar).getByTestId("msg-action-copy");
      fireEvent.click(assistantCopyBtn);
      await waitFor(() => {
        expect(writeTextSpy).toHaveBeenCalledWith("第一回合回复");
        expect(assistantCopyBtn.textContent).toContain("已复制");
      });

      // 2. 点击第二条用户消息「回退到此处前」打开二次确认弹窗，校验文件变更清单、选项与非文件副作用警示
      const secondUserRow = document.querySelector('[data-user-message-id="u2"]') as HTMLElement;
      const secondUserRewind = within(secondUserRow).getByTestId("msg-action-rewind");
      expect(secondUserRewind.textContent).toContain("回退到此处前");
      fireEvent.click(secondUserRewind);

      const dialog = screen.getByTestId("message-action-dialog");
      expect(dialog.textContent).toContain("仅回退对话");
      expect(dialog.textContent).toContain("回退对话并还原该回合文件变更");
      expect(dialog.textContent).toContain("/created-in-turn2.ts");
      expect(dialog.textContent).toContain("新建文件（还原将删除）");
      expect(within(dialog).getByTestId("rewind-nonfile-warning").textContent).toContain("无法自动撤回");

      fireEvent.click(within(dialog).getByTestId("rewind-mode-restore-files"));
      fireEvent.click(within(dialog).getByTestId("message-action-confirm-btn"));

      await waitFor(() => {
        expect(call).toHaveBeenCalledWith("session.rewind", {
          sessionId: "sess-rewind-1",
          beforeMessageId: "u2",
          restoreFiles: true
        });
      });

      // 3. 验证行内编辑用户消息重发触发 session.editAndResend
      fireEvent.click(within(firstUserRow).getByTestId("msg-action-edit"));
      const editBox = within(firstUserRow).getByTestId("user-message-edit-input");
      fireEvent.change(editBox, { target: { value: "修改后的第一回合消息" } });
      fireEvent.click(within(firstUserRow).getByTestId("user-message-edit-submit"));

      await waitFor(() => {
        expect(call).toHaveBeenCalledWith("session.editAndResend", {
          sessionId: "sess-rewind-1",
          messageId: "u1",
          content: "修改后的第一回合消息",
          attachments: [],
          restoreFiles: false
        });
      });

      // 4. 模拟通过 applyEventEnvelope 接收 session.rewound（seq=8 > lastSeenSeq）并校验后续事件不被忽略
      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          seq: 8,
          sessionId: "sess-rewind-1",
          runId: "r-rewind",
          timestamp: now,
          event: {
            type: "session.rewound",
            toSeq: 3,
            checkpointId: "cp-turn-1",
            restoredFiles: ["/created-in-turn2.ts"]
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          seq: 9,
          sessionId: "sess-rewind-1",
          runId: "r-after-rewind",
          timestamp: now,
          event: {
            type: "checkpoint.recorded",
            checkpointId: "cp-turn-after-rewind",
            userMessageId: "u1",
            assistantMessageId: "a1",
            messageCount: 2
          }
        });
      });

      expect(useHarnessStore.getState().lastSeenSeq).toBe(9);
      expect(useHarnessStore.getState().checkpoints.some((c) => c.checkpointId === "cp-turn-after-rewind")).toBe(true);
      void subscribedHandler;

      // 5. 验证「从此分叉」调用 session.fork 并切换会话
      fireEvent.click(within(firstUserRow).getByTestId("msg-action-fork"));
      await waitFor(() => {
        expect(call).toHaveBeenCalledWith(
          "session.fork",
          expect.objectContaining({
            sessionId: "sess-rewind-1",
            messageId: "u1"
          })
        );
        expect(useHarnessStore.getState().activeSessionId).toBe("sess-forked-1");
      });
    } finally {
      if (originalClipboardDescriptor) {
        Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }
  });

  it("#103 ComposerDock toggles session reasoningEffort='off' per-session without mutating global settings, and carries pending effort into new session", async () => {
    const now = "2026-11-26T00:00:00.000Z";
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.updateMode") {
        return {
          id: String(params?.sessionId ?? "sess-103-a"),
          title: "Session A",
          status: "idle" as const,
          permissionMode: "auto" as const,
          modelId: "m-reason",
          reasoningEffort: params?.reasoningEffort === null ? undefined : params?.reasoningEffort,
          workspaceRoot: "/workspace",
          lastSeq: 1,
          createdAt: now,
          updatedAt: now
        };
      }
      if (method === "session.create") {
        return {
          id: "sess-103-created",
          title: "New Fast Session",
          status: "idle" as const,
          permissionMode: "auto" as const,
          modelId: "m-reason",
          reasoningEffort: params?.reasoningEffort,
          workspaceRoot: "/workspace",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        };
      }
      if (method === "session.get") {
        const sid = String(params?.sessionId ?? "sess-103-created");
        return {
          session: useHarnessStore.getState().sessions.find((s) => s.id === sid) ?? {
            id: sid,
            title: "New Fast Session",
            status: "idle",
            permissionMode: "auto",
            modelId: "m-reason",
            reasoningEffort: "off",
            workspaceRoot: "/workspace",
            lastSeq: 0,
            createdAt: now,
            updatedAt: now
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: []
        };
      }
      if (method === "session.context") {
        return { categories: [], totalTokens: 128000, usedTokens: 1200, remainingTokens: 126800 };
      }
      return {};
    });

    const reasoningModel = {
      id: "m-reason",
      providerId: "p-mock",
      provider: "mock" as const,
      model: "mock-echo-agent",
      label: "Reasoning Pro",
      enabled: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] as Array<
        "low" | "medium" | "high" | "xhigh"
      >,
      reasoningEffort: "high" as const,
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      temperature: 0.2,
      fallbackModels: []
    };

    useHarnessStore.setState({
      authStatus: "authenticated",
      connected: true,
      client: { call, subscribe: () => () => {} } as never,
      sessions: [
        {
          id: "sess-103-a",
          title: "Session A",
          status: "idle",
          permissionMode: "auto",
          modelId: "m-reason",
          workspaceRoot: "/workspace",
          lastSeq: 1,
          createdAt: now,
          updatedAt: now
        },
        {
          id: "sess-103-b",
          title: "Session B",
          status: "idle",
          permissionMode: "auto",
          modelId: "m-reason",
          workspaceRoot: "/workspace",
          lastSeq: 1,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-103-a",
      activeSessionStatus: "idle",
      pendingSessionReasoningEffort: null,
      settings: {
        activeModelId: "m-reason",
        providers: [{ id: "p-mock", name: "Mock", type: "mock", enabled: true }],
        models: [reasoningModel],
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

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const select = screen.getByTestId("session-reasoning-select");
    expect(select.getAttribute("data-value")).toBe("");

    // 切换当前会话到 off 快速模式：只调用 session.updateMode，不得改动 settings.update
    fireEvent.click(select);
    fireEvent.click(screen.getByRole("option", { name: "关闭（快速）" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.updateMode", {
        sessionId: "sess-103-a",
        reasoningEffort: "off"
      });
    });
    expect(call).not.toHaveBeenCalledWith("settings.update", expect.anything());
    expect(useHarnessStore.getState().settings?.models[0]?.reasoningEffort).toBe("high");
    expect(useHarnessStore.getState().sessions.find((s) => s.id === "sess-103-b")?.reasoningEffort).toBeUndefined();

    // 在欢迎态（activeSessionId = null）预设 off 后新建会话并发送消息，应透传至 session.create
    useHarnessStore.setState({ activeSessionId: null, pendingSessionReasoningEffort: null });
    fireEvent.click(screen.getByTestId("session-reasoning-select"));
    fireEvent.click(screen.getByRole("option", { name: "关闭（快速）" }));
    expect(useHarnessStore.getState().pendingSessionReasoningEffort).toBe("off");
    await useHarnessStore.getState().sendMessage("Fast mode initial prompt");
    expect(call).toHaveBeenCalledWith(
      "session.create",
      expect.objectContaining({
        reasoningEffort: "off"
      })
    );
  });

  it("#103 SettingsModal Permissions section enforces org policy lock & deniedTools display and persists tool rules", async () => {
    const now = "2026-11-26T00:00:00.000Z";
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "settings.update") {
        const prev = useHarnessStore.getState().settings!;
        return {
          ...prev,
          ...params
        };
      }
      return {};
    });

    useHarnessStore.setState({
      authStatus: "authenticated",
      connected: true,
      currentUser: {
        id: "u-1",
        email: "dev@acme.test",
        displayName: "Dev",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      client: { call, subscribe: () => () => {} } as never,
      settingsModalOpen: true,
      settingsFocusSection: "permissions",
      effectiveCatalog: {
        models: [],
        defaultModelId: undefined,
        policy: {
          defaultPermissionMode: "ask",
          allowedPermissionModes: ["ask", "code"],
          deniedTools: ["execute", "mcp__danger_*"],
          systemInstructionsPrefix: ""
        }
      },
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "ask",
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

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const section = screen.getByTestId("settings-permissions-section");
    expect(section).toBeTruthy();

    // 组织禁止 auto / plan，只允许 ask / code
    const defaultSelect = within(section).getByTestId(
      "settings-default-permission-mode"
    ) as HTMLButtonElement;
    const defaultOpts = readCustomSelectOptions(defaultSelect);
    const autoOpt = defaultOpts.find((o) => o.value === "auto");
    const codeOpt = defaultOpts.find((o) => o.value === "code");
    expect(autoOpt?.disabled).toBe(true);
    expect(codeOpt?.disabled).toBe(false);

    // 展示只读组织黑名单
    const orgDeniedBox = within(section).getByTestId("settings-org-denied-tools");
    expect(orgDeniedBox.textContent).toContain("execute");
    expect(orgDeniedBox.textContent).toContain("mcp__danger_*");

    // 添加 Allow / Ask / Deny 工具规则并通过 settings.update 持久化
    fireEvent.change(within(section).getByTestId("tool-rule-input-allow"), {
      target: { value: "write_file" }
    });
    fireEvent.click(within(section).getByTestId("tool-rule-add-allow"));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("settings.update", {
        toolPermissionRules: {
          allow: ["write_file"],
          ask: [],
          deny: []
        }
      });
    });

    fireEvent.change(within(section).getByTestId("tool-rule-input-deny"), {
      target: { value: "delete" }
    });
    fireEvent.click(within(section).getByTestId("tool-rule-add-deny"));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("settings.update", {
        toolPermissionRules: {
          allow: ["write_file"],
          ask: [],
          deny: ["delete"]
        }
      });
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
      executionMode: "cloud",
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
          allowedPermissionModes: ["ask", "auto", "plan"],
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
    expect(screen.getByTestId("mcp-sandbox-policy-banner")).toBeTruthy();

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

    fireEvent.click(screen.getByRole("button", { name: "编辑连接器 Org GitHub MCP" }));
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
    fireEvent.click(within(pluginsSub).getByRole("menuitem", { name: "前往设置管理插件" }));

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
    await waitFor(() => {
      expect(screen.queryByTestId("plugin-item-docs-suite")).toBeNull();
    });
  });
});

describe("Issue #104: Desktop apiKeyEnv 表单、环境预设补强与 Artifact 语言导出/保存", () => {
  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      settings: null,
      presets: [],
      activePresetId: null,
      environment: null,
      sessions: [],
      activeSessionId: null,
      artifacts: [],
      activeArtifactId: null,
      settingsModalOpen: false,
      rightInspectorOpen: false,
      executionMode: "cloud",
      authStatus: "unauthenticated",
      currentUser: null
    });
  });

  it("ControlCenterProvidersSection 与通用本地供应商表单支持 apiKeyEnv 切换且不落盘明文密钥", async () => {
    const upsertProvider = vi.fn(async () => {});
    const fetchAndSyncProviderModels = vi.fn(async () => 1);
    const baseSettings: HarnessSettings = {
      activeModelId: "",
      providers: [
        {
          id: "local_prov_existing",
          name: "Legacy Direct OpenAI",
          type: "openai",
          baseUrl: "https://relay.example.com/v1",
          apiKey: "sk-legacy-plaintext",
          enabled: true,
          scope: "local",
          managed: false
        }
      ],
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

    useHarnessStore.setState({
      executionMode: "local-daemon",
      settings: baseSettings,
      effectiveCatalog: {
        models: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["ask", "plan", "code", "auto"],
          systemInstructionsPrefix: ""
        },
        defaultModelId: ""
      },
      upsertProvider,
      fetchAndSyncProviderModels
    });

    render(<ControlCenterProvidersSection />);
    const section = screen.getByTestId("control-center-providers-section");

    // 1. 新增时切换到 Env Var (apiKeyEnv)，非法变量名应提示错误并拦截保存
    fireEvent.click(within(section).getByRole("button", { name: "添加自定义供应商" }));
    fireEvent.click(within(section).getByRole("radio", { name: /环境变量（apiKeyEnv）/ }));
    fireEvent.change(within(section).getByLabelText("自定义供应商环境变量名"), {
      target: { value: "123-INVALID" }
    });
    fireEvent.click(within(section).getByRole("button", { name: "保存供应商" }));
    expect(within(section).getByText(/不能以数字开头/)).toBeTruthy();
    expect(upsertProvider).not.toHaveBeenCalled();

    // 2. 填写合法环境变量名后保存，提交 apiKey: undefined 与 apiKeyEnv
    fireEvent.change(within(section).getByLabelText("自定义供应商名称"), {
      target: { value: "Env OpenAI" }
    });
    fireEvent.change(within(section).getByLabelText("自定义供应商环境变量名"), {
      target: { value: "OPENAI_LOCAL_KEY" }
    });
    fireEvent.click(within(section).getByRole("button", { name: "保存并获取模型" }));

    await waitFor(() => {
      expect(upsertProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Env OpenAI",
          type: "openai",
          apiKey: undefined,
          apiKeyEnv: "OPENAI_LOCAL_KEY",
          scope: "local",
          managed: false
        })
      );
      expect(fetchAndSyncProviderModels).toHaveBeenCalledTimes(1);
    });

    // 3. 将已有明文 key 供应商切换为 apiKeyEnv 时，必须显式清零旧明文 apiKey
    fireEvent.click(within(section).getByRole("button", { name: "编辑自定义供应商 Legacy Direct OpenAI" }));
    fireEvent.click(within(section).getByRole("radio", { name: /环境变量（apiKeyEnv）/ }));
    fireEvent.change(within(section).getByLabelText("自定义供应商环境变量名"), {
      target: { value: "MIGRATED_ENV_KEY" }
    });
    fireEvent.click(within(section).getByRole("button", { name: "保存供应商" }));

    await waitFor(() => {
      expect(upsertProvider).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: "local_prov_existing",
          apiKey: undefined,
          apiKeyEnv: "MIGRATED_ENV_KEY"
        })
      );
    });

    cleanup();

    // 4. 通用本地供应商表单（非中控认证模式）同样支持 apiKeyEnv 切换与 env 徽章展示
    let savedSettings: HarnessSettings = { ...baseSettings, providers: [] };
    const fakeClient = {
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "settings.update") {
          const patch = params as Partial<HarnessSettings>;
          savedSettings = { ...savedSettings, ...patch };
          return savedSettings;
        }
        if (method === "modelCatalog.list") return { items: [], vendors: [], syncStatus: null };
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
      authStatus: "unauthenticated",
      currentUser: null,
      settingsModalOpen: true,
      settings: savedSettings,
      upsertProvider: async (prov) => {
        savedSettings = {
          ...savedSettings,
          providers: [prov]
        };
        useHarnessStore.setState({ settings: savedSettings });
      }
    });

    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    fireEvent.click(within(dialog).getByTestId("settings-nav-providers"));
    fireEvent.change(within(dialog).getByLabelText("供应商协议类型"), {
      target: { value: "deepseek" }
    });
    fireEvent.change(within(dialog).getByLabelText("供应商名称"), {
      target: { value: "Local DeepSeek Env" }
    });
    fireEvent.click(within(dialog).getByRole("radio", { name: /环境变量（apiKeyEnv）/ }));
    fireEvent.change(within(dialog).getByLabelText("供应商环境变量名"), {
      target: { value: "DEEPSEEK_API_KEY" }
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存供应商" }));

    await waitFor(() => {
      expect(within(dialog).getByText("env:DEEPSEEK_API_KEY")).toBeTruthy();
    });
    expect(savedSettings.providers[0]?.apiKey).toBeUndefined();
    expect(savedSettings.providers[0]?.apiKeyEnv).toBe("DEEPSEEK_API_KEY");
  });

  it("supports renaming/overwriting presets and selecting presets when creating a new session", async () => {
    let currentRoot = "/repo/alpha";
    let serverPresets: EnvironmentPreset[] = [];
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
          id: "context7",
          name: "Context7",
          transport: "stdio",
          command: "npx",
          args: [],
          enabled: true,
          toolCount: 0
        },
        {
          id: "github",
          name: "GitHub",
          transport: "stdio",
          command: "npx",
          args: [],
          enabled: false,
          toolCount: 0
        }
      ],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };
    const sessionsMap = new Map<string, SessionSummary>();
    const initialSession: SessionSummary = {
      id: "sess-p-1",
      title: "Initial Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: currentRoot,
      lastSeq: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    sessionsMap.set(initialSession.id, initialSession);
    let sessionSeq = 2;

    const fakeClient = {
      call: vi.fn(async (method: string, params?: unknown) => {
        if (method === "preset.list") return serverPresets;
        if (method === "preset.save") {
          const p = params as EnvironmentPreset;
          const idx = serverPresets.findIndex((item) => item.id === p.id);
          if (idx >= 0) {
            serverPresets = serverPresets.map((item) => (item.id === p.id ? p : item));
          } else {
            serverPresets = [p, ...serverPresets];
          }
          return p;
        }
        if (method === "session.create") {
          const p = (params ?? {}) as {
            title?: string;
            workspaceRoot?: string;
            permissionMode?: PermissionMode;
          };
          if (p.workspaceRoot) currentRoot = p.workspaceRoot;
          const created: SessionSummary = {
            id: `sess-p-${sessionSeq++}`,
            title: p.title?.trim() || "New conversation",
            status: "idle",
            permissionMode: p.permissionMode ?? "auto",
            workspaceRoot: currentRoot,
            lastSeq: 0,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };
          sessionsMap.set(created.id, created);
          return created;
        }
        if (method === "session.list") {
          return Array.from(sessionsMap.values()).reverse();
        }
        if (method === "session.send") {
          return { runId: "run-preset-1", accepted: true };
        }
        if (method === "session.get") {
          const { sessionId } = params as { sessionId: string };
          const sess = sessionsMap.get(sessionId)!;
          return {
            session: sess,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            environment: {
              hostLabel: "本机",
              mode: "local",
              platform: "win32",
              workspaceRoots: [sess.workspaceRoot],
              activeRoot: sess.workspaceRoot,
              gitBranch: "main",
              gitDirtyCount: 0,
              vncAvailable: false
            },
            context: { usedTokens: 0, totalTokens: 1_000_000, usedPercent: 0, categories: [] }
          };
        }
        if (method === "workspace.mount") {
          const { sessionId, rootPath } = params as { sessionId: string; rootPath: string };
          currentRoot = rootPath;
          const cur = sessionsMap.get(sessionId);
          if (cur) sessionsMap.set(sessionId, { ...cur, workspaceRoot: rootPath });
          return {
            hostLabel: "本机",
            mode: "local",
            platform: "win32",
            workspaceRoots: [currentRoot],
            activeRoot: currentRoot,
            gitBranch: "main",
            gitDirtyCount: 0,
            vncAvailable: false
          };
        }
        if (method === "session.updateMode") {
          const { sessionId, permissionMode } = params as {
            sessionId: string;
            permissionMode?: PermissionMode;
          };
          const cur = sessionsMap.get(sessionId)!;
          const updated = { ...cur, permissionMode: permissionMode ?? cur.permissionMode };
          sessionsMap.set(sessionId, updated);
          return updated;
        }
        if (method === "mcp.toggle") {
          const { id, enabled } = params as { id: string; enabled: boolean };
          serverSettings = {
            ...serverSettings,
            mcpServers: serverSettings.mcpServers.map((s) => (s.id === id ? { ...s, enabled } : s))
          };
          return serverSettings.mcpServers.find((s) => s.id === id);
        }
        if (method === "settings.get") return serverSettings;
        if (method === "workspace.tree" || method === "skills.list" || method === "memories.list") {
          return [];
        }
        if (method === "workspace.env") {
          return {
            hostLabel: "本机",
            mode: "local",
            platform: "win32",
            workspaceRoots: [currentRoot],
            activeRoot: currentRoot,
            gitBranch: "main",
            gitDirtyCount: 0,
            vncAvailable: false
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

    const seededPreset: EnvironmentPreset = {
      id: "preset-alpha-1",
      name: "Alpha Env",
      workspaceRoots: ["/repo/alpha"],
      connectorIds: ["context7"],
      permissionMode: "auto",
      createdAt: "2026-11-25T00:00:00.000Z"
    };
    const secondPreset: EnvironmentPreset = {
      id: "preset-beta-2",
      name: "Beta Env",
      workspaceRoots: ["/repo/beta"],
      connectorIds: ["github"],
      permissionMode: "plan",
      createdAt: "2026-11-25T00:01:00.000Z"
    };
    serverPresets = [seededPreset, secondPreset];

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      sessions: [initialSession],
      activeSessionId: initialSession.id,
      settings: serverSettings,
      presets: serverPresets,
      activePresetId: null,
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32",
        workspaceRoots: [currentRoot],
        activeRoot: currentRoot,
        gitBranch: "main",
        gitDirtyCount: 0,
        vncAvailable: false
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    const rightInspector = screen.getByLabelText("右侧检查器");
    const leftSidebar = screen.getByLabelText("左侧导航栏");

    // 1. 重命名已有预设（含重名校验与成功提交保留原 ID 和环境配置）
    fireEvent.click(within(rightInspector).getByRole("button", { name: "重命名预设 Alpha Env" }));
    const renameInput = within(rightInspector).getByLabelText("重命名预设输入框") as HTMLInputElement;
    expect(renameInput.value).toBe("Alpha Env");
    fireEvent.change(renameInput, { target: { value: "Beta Env" } });
    fireEvent.submit(within(rightInspector).getByTestId("env-preset-rename-form-preset-alpha-1"));
    await waitFor(() => {
      expect(within(rightInspector).getByTestId("env-preset-error").textContent).toContain("已存在同名的环境预设");
    });

    fireEvent.change(renameInput, { target: { value: "Alpha Renamed" } });
    fireEvent.click(within(rightInspector).getByRole("button", { name: "确认重命名预设" }));
    await waitFor(() => {
      expect(within(rightInspector).getByRole("button", { name: "应用预设 Alpha Renamed" })).toBeTruthy();
    });
    expect(serverPresets.find((p) => p.id === "preset-alpha-1")?.name).toBe("Alpha Renamed");

    // 2. 切换环境后覆盖更新 Alpha Renamed，应保留名称与 ID，更新目录/权限/MCP
    await act(async () => {
      await useHarnessStore.getState().mountFolder("/repo/gamma");
      await useHarnessStore.getState().setPermissionMode("code");
      await useHarnessStore.getState().toggleMcpServer("context7", false);
      await useHarnessStore.getState().toggleMcpServer("github", true);
    });
    fireEvent.click(within(rightInspector).getByRole("button", { name: "更新预设 Alpha Renamed" }));
    await waitFor(() => {
      const updated = serverPresets.find((p) => p.id === "preset-alpha-1");
      expect(updated?.workspaceRoots).toEqual(["/repo/gamma"]);
      expect(updated?.permissionMode).toBe("code");
      expect(updated?.connectorIds).toEqual(["github"]);
    });

    // 3. 通过左侧栏 New 下拉入口按预设 Beta Env 进入草稿态（暂不落库创建会话）
    fireEvent.click(within(leftSidebar).getByRole("button", { name: "从环境预设新建对话" }));
    const presetMenu = screen.getByRole("menu", { name: "新建对话预设列表" });
    fireEvent.click(within(presetMenu).getByRole("menuitem", { name: "使用预设 Beta Env 新建对话" }));

    await waitFor(() => {
      const state = useHarnessStore.getState();
      expect(state.activeSessionId).toBeNull();
      expect(state.sessions.length).toBe(1);
      expect(state.activePresetId).toBe("preset-beta-2");
      expect(state.environment?.activeRoot).toBe("/repo/beta");
      expect(state.pendingSessionPermissionMode).toBe("plan");
    });

    // 4. 在新空会话欢迎页直接点击预设芯片切换预设 Alpha Renamed，仍保持草稿态不建会话
    const welcomePresets = screen.getByRole("region", { name: "新会话环境预设" });
    fireEvent.click(within(welcomePresets).getByRole("button", { name: "使用预设 Alpha Renamed" }));
    await waitFor(() => {
      expect(useHarnessStore.getState().activePresetId).toBe("preset-alpha-1");
      expect(useHarnessStore.getState().environment?.activeRoot).toBe("/repo/gamma");
      expect(useHarnessStore.getState().pendingSessionPermissionMode).toBe("code");
    });
    expect(useHarnessStore.getState().sessions.length).toBe(1);

    // 5. 发送第一条消息后，才创建第 2 条会话并继承草稿态预设的权限模式与工作目录
    await act(async () => {
      await useHarnessStore.getState().sendMessage("Run preset task");
    });
    await waitFor(() => {
      const state = useHarnessStore.getState();
      expect(state.sessions.length).toBe(2);
      const active = state.sessions.find((s) => s.id === state.activeSessionId);
      expect(active?.permissionMode).toBe("code");
      expect(active?.workspaceRoot).toBe("/repo/gamma");
    });
  });

  it("exports code/react/chart artifacts with language-matched extensions and saves to workspace file", async () => {
    // 1. 纯函数扩展名与路径推导验证
    expect(resolveArtifactFileExtension({ kind: "code", language: "python" })).toBe("py");
    expect(resolveArtifactFileExtension({ kind: "code", language: "TypeScript" })).toBe("ts");
    expect(resolveArtifactFileExtension({ kind: "code", language: "rust" })).toBe("rs");
    expect(resolveArtifactFileExtension({ kind: "code", language: "bash" })).toBe("sh");
    expect(resolveArtifactFileExtension({ kind: "code", language: "powershell" })).toBe("ps1");
    expect(resolveArtifactFileExtension({ kind: "code", language: "yaml" })).toBe("yaml");
    expect(resolveArtifactFileExtension({ kind: "code" })).toBe("txt");
    expect(resolveArtifactFileExtension({ kind: "react", language: "typescript" })).toBe("tsx");
    expect(resolveArtifactFileExtension({ kind: "react", language: "javascript" })).toBe("jsx");
    expect(resolveArtifactFileExtension({ kind: "chart" })).toBe("json");
    expect(
      buildArtifactExportFileName({ title: "utils.ts", kind: "code", language: "typescript" })
    ).toBe("utils.ts");
    expect(
      resolveArtifactWorkspacePath({
        title: "Traversal Guard",
        kind: "code",
        language: "python",
        filePath: "../outside/evil.py"
      })
    ).toBe("Traversal_Guard.py");
    expect(
      resolveArtifactWorkspacePath({
        title: "Relative Target",
        kind: "code",
        language: "typescript",
        filePath: "/src/helper.ts"
      })
    ).toBe("src/helper.ts");

    // 2. ArtifactsPane 导出按钮下载文件扩展名 + Save to workspace 动作验证
    const pyArtifact: ArtifactRecord = {
      artifactId: "art-py-104",
      title: "Data Pipeline",
      kind: "code",
      language: "python",
      content: "def run():\n    return 42\n",
      version: 1,
      createdAt: new Date().toISOString()
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "workspace.writeFile") {
        const p = params as { path: string };
        return { path: `/${p.path.replace(/^\/+/, "")}` };
      }
      if (method === "workspace.tree") {
        return [{ name: "Data_Pipeline.py", path: "/Data_Pipeline.py", kind: "file", size: 22 }];
      }
      return {};
    });

    useHarnessStore.setState({
      client: { call } as never,
      artifacts: [pyArtifact],
      activeArtifactId: pyArtifact.artifactId,
      workspaceTree: []
    });

    const createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-artifact-104");
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const originalCreateElement = document.createElement.bind(document);
    let capturedDownloadName = "";
    const createElementSpy = vi
      .spyOn(document, "createElement")
      .mockImplementation((tagName: string, options?: ElementCreationOptions) => {
        const el = originalCreateElement(tagName, options);
        if (tagName.toLowerCase() === "a") {
          vi.spyOn(el as HTMLAnchorElement, "click").mockImplementation(() => {
            capturedDownloadName = (el as HTMLAnchorElement).download;
          });
        }
        return el;
      });

    try {
      render(<ArtifactsPane />);
      const pane = screen.getByLabelText("产物预览");

      // Preview 模式语言徽章应展示 python 而非通用 code
      expect(within(pane).getByText("python")).toBeTruthy();

      // 点击 Export artifact 必须生成 .py 扩展名而非 .md
      fireEvent.click(within(pane).getByRole("button", { name: "导出产物" }));
      expect(capturedDownloadName).toBe("Data_Pipeline.py");

      // 点击 Save to workspace 必须调用 workspace.writeFile 并刷新文件树
      fireEvent.click(within(pane).getByRole("button", { name: "保存到工作区" }));
      await waitFor(() => {
        expect(call).toHaveBeenCalledWith("workspace.writeFile", {
          path: "Data_Pipeline.py",
          content: pyArtifact.content
        });
        expect(call).toHaveBeenCalledWith("workspace.tree", { maxDepth: 3 });
      });
      expect(useHarnessStore.getState().workspaceTree.map((n) => n.name)).toContain(
        "Data_Pipeline.py"
      );
      expect(useHarnessStore.getState().toastMessage?.text).toContain("/Data_Pipeline.py");
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      createElementSpy.mockRestore();
    }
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
      expect(toast.textContent).toBe("上下文已压缩：487 → 339 tokens");

      // 定位在顶部 h-11 顶栏下方的安全区（top-14），而非遮挡底部 Composer 的 bottom-5
      expect(toast.className).toContain("fixed");
      expect(toast.className).toContain("top-14");
      expect(toast.className).toContain("left-1/2");
      expect(toast.className).toContain("-translate-x-1/2");
      expect(toast.className).toContain("z-[100]");
      expect(toast.className).toContain("pointer-events-none");
      expect(toast.className).toContain("truncate");
      expect(toast.className).toContain("max-w-[min(25rem,calc(100vw-2rem))]");
      expect(toast.className).not.toContain("bottom-5");
      expect(toast.classList).toContain("bg-elevated");
      expect(toast.classList).toContain("border-strong");
      expect(toast.classList).toContain("text-fg");
      expect(toast.style.backgroundColor).toBe("");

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

describe("工作台账户与个人用量/配额看板 & 会话 Token 统计 (#96)", () => {
  const REAL_CLIENT = useHarnessStore.getState().client;
  const REAL_SYNC_LOCAL = useHarnessStore.getState().syncLocalDaemonRuntimeContext;

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    useHarnessStore.setState({
      client: REAL_CLIENT,
      syncLocalDaemonRuntimeContext: REAL_SYNC_LOCAL,
      platformBridge: null,
      authStatus: "checking",
      authError: null,
      connected: false,
      currentUser: null,
      activeOrg: null,
      orgRole: null,
      organizations: [],
      currentSessionId: null,
      workspaces: [],
      activeWorkspaceId: null,
      executionMode: "cloud",
      effectiveCatalog: null,
      myUsageRange: "30d",
      myUsageDashboard: null,
      myUsageLogs: [],
      myQuotas: [],
      myAuthSessions: [],
      localUsageSummary: null,
      accountUsageLoading: false,
      accountUsageError: null,
      settingsModalOpen: false,
      settingsFocusSection: null,
      sessions: [],
      sessionGroups: [],
      activeSessionId: null,
      messages: [],
      sessionUsage: null,
      settings: null
    });
  });

  it("支持账户信息编辑、多组织切换、个人配额与用量看板、桌面本地用量区分及会话/消息级 Token 展示", async () => {
    const now = new Date().toISOString();
    const makeOrg = (id: string, name: string) => ({
      id,
      slug: id,
      name,
      status: "active" as const,
      defaultPermissionMode: "auto" as const,
      allowedPermissionModes: ["code", "ask", "plan", "auto"] as PermissionMode[],
      maxSandboxes: 5,
      maxRunningSandboxes: 2,
      maxRunningSessionSpaces: 2,
      maxRetainedSessionSpaces: 10,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "img",
      systemInstructionsPrefix: "",
      createdAt: now,
      updatedAt: now
    });
    const orgAlpha = makeOrg("org-1", "Acme Alpha");
    const orgBeta = makeOrg("org-2", "Acme Beta");
    const sess: SessionSummary = {
      id: "sess-usage-96",
      title: "Usage Dashboard Probe",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now
    };
    const settings: HarnessSettings = {
      activeModelId: "org::m1",
      providers: [],
      models: [],
      systemInstructions: "",
      permissionMode: "auto",
      toolPermissionRules: { allow: [], ask: [], deny: [] },
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "cloud",
      gateways: []
    };

    const getMeSpy = vi.spyOn(ControlCenterClient.prototype, "getMe").mockResolvedValue({
      user: {
        id: "u-96",
        email: "usage96@acme.dev",
        displayName: "Usage Tester",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: orgAlpha,
      orgRole: "member",
      organizations: [
        { orgId: "org-1", orgSlug: "org-1", orgName: "Acme Alpha", role: "member" },
        { orgId: "org-2", orgSlug: "org-2", orgName: "Acme Beta", role: "org_admin" }
      ],
      currentSessionId: "auth-sess-current"
    });
    const getUsageSpy = vi
      .spyOn(ControlCenterClient.prototype, "getMyUsage")
      .mockImplementation(async (range) => ({
        dashboard: {
          range: range ?? "30d",
          from: now,
          to: now,
          totals: {
            requests: range === "today" ? 1 : 4,
            inputTokens: range === "today" ? 800 : 3200,
            outputTokens: range === "today" ? 400 : 1800,
            totalTokens: range === "today" ? 1200 : 5000,
            costUsd: range === "today" ? 0.04 : 0.16,
            orgCostUsd: range === "today" ? 0.04 : 0.15,
            personalByokCostUsd: range === "today" ? 0 : 0.01,
            orgTokens: range === "today" ? 1200 : 4800,
            personalByokTokens: range === "today" ? 0 : 200
          },
          byUser: [],
          byModel: [
            {
              key: "openai:gpt-5-org",
              label: "GPT-5 Org",
              requests: 3,
              totalTokens: range === "today" ? 1200 : 4800,
              costUsd: 0.15
            }
          ],
          byWorkspace: [],
          byDay: []
        },
        logs: [
          {
            id: "log-1",
            requestId: "req-1",
            orgId: "org-1",
            userId: "u-96",
            workspaceId: "ws-1",
            providerId: "p-1",
            modelId: "m-1",
            providerType: "openai",
            modelKey: "gpt-5-org",
            billingSource: "org",
            callSource: "interactive",
            inputTokens: 800,
            outputTokens: 400,
            cachedInputTokens: 100,
            reasoningTokens: 0,
            totalTokens: 1200,
            costUsd: 0.04,
            latencyMs: 320,
            httpStatus: 200,
            status: "ok",
            createdAt: now
          }
        ]
      }));
    vi.spyOn(ControlCenterClient.prototype, "getMyQuotas").mockResolvedValue([
      {
        quotaId: "q-monthly",
        targetType: "org",
        targetId: "org-1",
        period: "monthly",
        usedCostUsd: 15,
        maxCostUsd: 100,
        usedTokens: 4800,
        maxTotalTokens: 100_000,
        utilizationRatio: 0.15
      }
    ]);
    vi.spyOn(ControlCenterClient.prototype, "listMySessions").mockResolvedValue([
      {
        id: "auth-sess-current",
        userId: "u-96",
        activeOrgId: "org-1",
        deviceLabel: "Web Workbench",
        ipAddress: "127.0.0.1",
        createdAt: now,
        lastSeenAt: now,
        expiresAt: now
      },
      {
        id: "auth-sess-remote",
        userId: "u-96",
        activeOrgId: "org-1",
        deviceLabel: "Office Laptop",
        ipAddress: "10.0.0.8",
        createdAt: now,
        lastSeenAt: now,
        expiresAt: now
      }
    ]);
    const revokeSpy = vi
      .spyOn(ControlCenterClient.prototype, "revokeMySession")
      .mockResolvedValue({ revoked: true });
    const updateProfileSpy = vi
      .spyOn(ControlCenterClient.prototype, "updateMyProfile")
      .mockResolvedValue({
        id: "u-96",
        email: "usage96@acme.dev",
        displayName: "Renamed Tester",
        platformRole: "user",
        status: "active",
        createdAt: now
      });
    const refreshSpy = vi
      .spyOn(ControlCenterClient.prototype, "refreshWithToken")
      .mockResolvedValue({
        accessToken: "jwt-org-2-hidden",
        refreshToken: "rt-org-2-hidden",
        expiresInSec: 900,
        user: {
          id: "u-96",
          email: "usage96@acme.dev",
          displayName: "Renamed Tester",
          platformRole: "user",
          status: "active",
          createdAt: now
        },
        activeOrg: orgBeta,
        orgRole: "org_admin",
        organizations: [
          { orgId: "org-1", orgSlug: "org-1", orgName: "Acme Alpha", role: "member" },
          { orgId: "org-2", orgSlug: "org-2", orgName: "Acme Beta", role: "org_admin" }
        ]
      });
    vi.spyOn(ControlCenterClient.prototype, "getEffectiveCatalog").mockResolvedValue({
      models: [],
      policy: {
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["code", "ask", "plan", "auto"],
        systemInstructionsPrefix: ""
      }
    });
    vi.spyOn(ControlCenterClient.prototype, "listWorkspaces").mockResolvedValue([
      {
        id: "ws-1",
        orgId: "org-1",
        ownerUserId: "u-96",
        name: "Default",
        status: "active",
        sandboxStatus: "running",
        createdAt: now,
        updatedAt: now
      }
    ]);

    const callMock = vi.fn(async (method: string) => {
      if (method === "usage.localSummary") {
        return {
          range: "30d",
          from: now,
          to: now,
          inputTokens: 600,
          outputTokens: 300,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 900,
          turns: 2,
          bySource: {
            org_gateway: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
            local_direct: { inputTokens: 600, outputTokens: 300, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 900, turns: 2 },
            mock: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
            unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
          },
          byModel: [
            {
              modelKey: "local-llama",
              modelLabel: "Local Llama",
              source: "local_direct" as const,
              providerType: "openai" as const,
              inputTokens: 600,
              outputTokens: 300,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 900,
              turns: 2
            }
          ]
        };
      }
      if (method === "settings.get") return settings;
      return {};
    });

    const ccClient = useHarnessStore.getState().controlCenterClient;
    ccClient.setTokens("jwt-initial-secret", "rt-initial-secret");
    useHarnessStore.setState({
      client: {
        call: callMock,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      syncLocalDaemonRuntimeContext: vi.fn(async () => {}),
      connected: true,
      authStatus: "authenticated",
      executionMode: "local-daemon",
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      currentUser: {
        id: "u-96",
        email: "usage96@acme.dev",
        displayName: "Usage Tester",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: orgAlpha,
      orgRole: "member",
      organizations: [
        { orgId: "org-1", orgSlug: "org-1", orgName: "Acme Alpha", role: "member" },
        { orgId: "org-2", orgSlug: "org-2", orgName: "Acme Beta", role: "org_admin" }
      ],
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      settings,
      effectiveCatalog: {
        models: [
          {
            id: "org::m1",
            providerId: "prov-org",
            providerName: "Acme Gateway",
            providerType: "openai",
            scope: "org",
            modelKey: "gpt-5-org",
            label: "GPT-5 Org",
            enabled: true,
            supportsVision: false,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModelIds: []
          }
        ],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["code", "ask", "plan", "auto"],
          systemInstructionsPrefix: ""
        }
      },
      messages: [
        {
          id: "u-1",
          role: "user",
          text: "Hi",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now
        },
        {
          id: "ast-1",
          role: "assistant",
          text: "Hello!",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now,
          usage: {
            inputTokens: 800,
            outputTokens: 400,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 1200,
            source: "org_gateway",
            modelLabel: "GPT-5 Org"
          }
        }
      ],
      sessionUsage: {
        inputTokens: 800,
        outputTokens: 400,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1200,
        turns: 1,
        bySource: {
          org_gateway: { inputTokens: 800, outputTokens: 400, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 1200, turns: 1 },
          local_direct: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
          mock: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
          unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
        },
        byModel: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 主对话单条消息底部不再展示 Token 消耗行，右侧检查器已移除「会话用量」板块
    expect(screen.queryByTestId("message-token-usage")).toBeNull();
    expect(screen.queryByTestId("session-usage-summary")).toBeNull();
    expect(screen.queryByLabelText("会话 Token 用量")).toBeNull();
    expect(screen.queryByText("会话用量")).toBeNull();

    // 模拟新增一轮 Local Direct usage.recorded 事件，累加到 store 会话汇总
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 2,
        sessionId: sess.id,
        runId: "run-local-2",
        timestamp: now,
        event: {
          type: "usage.recorded",
          usage: {
            inputTokens: 200,
            outputTokens: 100,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 300,
            source: "local_direct",
            modelLabel: "Local Llama"
          }
        }
      });
    });
    expect(useHarnessStore.getState().sessionUsage?.totalTokens).toBe(1500);
    expect(useHarnessStore.getState().sessionUsage?.bySource.local_direct.totalTokens).toBe(300);
    expect(screen.queryByTestId("session-usage-summary")).toBeNull();

    // 2. 通过左侧栏账户菜单进入「账户与安全」面板，再切至「用量与配额」校验 KPI 与明细
    fireEvent.click(screen.getByRole("button", { name: /Usage Tester/i }));
    fireEvent.click(screen.getByTestId("sidebar-account-usage-btn"));

    const dialog = await screen.findByRole("dialog", { name: "设置" });
    expect(within(dialog).getByTestId("account-usage-section")).toBeTruthy();
    await waitFor(() => {
      expect(getMeSpy).toHaveBeenCalled();
    });

    // 2a. 在「账户与安全」菜单下修改显示名称、吊销非当前设备会话与切换组织
    fireEvent.click(within(dialog).getByRole("button", { name: "编辑显示名称" }));
    fireEvent.change(within(dialog).getByLabelText("显示名称"), { target: { value: "Renamed Tester" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存显示名称" }));
    await waitFor(() => {
      expect(updateProfileSpy).toHaveBeenCalledWith({ displayName: "Renamed Tester" });
      expect(within(dialog).getByTestId("account-display-name").textContent).toBe("Renamed Tester");
    });

    expect(within(dialog).queryByRole("button", { name: "Revoke session auth-sess-current" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "吊销会话 auth-sess-remote" }));
    await waitFor(() => {
      expect(revokeSpy).toHaveBeenCalledWith("auth-sess-remote");
      expect(within(dialog).queryByTestId("auth-session-auth-sess-remote")).toBeNull();
    });

    // 2b. 切换到「用量与配额」菜单，验证配额、桌面端 Local Usage 汇总 KPI 与下方明细表一致、无明文令牌泄漏
    fireEvent.click(within(dialog).getByTestId("settings-nav-usage"));
    await waitFor(() => {
      expect(within(dialog).getByTestId("kpi-org-tokens").textContent).toBe("4.8k");
    });
    expect(within(dialog).getByTestId("kpi-local-or-session").textContent).toBe("900");
    expect(within(dialog).getByTestId("kpi-local-or-session-meta").textContent).toContain("2 轮");
    expect(within(dialog).getByTestId("kpi-local-source-split").textContent).toContain("直连 900 · Mock 0");
    expect(within(dialog).getByTestId("quota-card-monthly-org").textContent).toContain("已用 15%");
    expect(within(dialog).getByTestId("local-direct-usage-card").textContent).toContain("Local Llama");
    expect(within(dialog).getByTestId("local-direct-usage-card").textContent).toContain("不计 USD 费用");
    expect(dialog.textContent).not.toContain("jwt-initial-secret");
    expect(dialog.textContent).not.toContain("rt-initial-secret");

    // 3. 切换时间范围到 Today
    fireEvent.click(within(dialog).getByTestId("usage-range-today"));
    await waitFor(() => {
      expect(getUsageSpy).toHaveBeenCalledWith("today");
      expect(within(dialog).getByTestId("kpi-org-tokens").textContent).toBe("1.2k");
    });

    // 4. 切回「账户与安全」切换组织调用 refreshWithToken(..., "org-2")
    fireEvent.click(within(dialog).getByTestId("settings-nav-account"));
    selectCustomSelectOption(within(dialog).getByLabelText("当前组织"), "org-2");
    await waitFor(() => {
      expect(refreshSpy).toHaveBeenCalledWith("rt-initial-secret", "org-2");
    });
    expect(dialog.textContent).not.toContain("rt-org-2-hidden");
  });

  it("Issue #136: Desktop 仅有 Mock 或混合本地用量时顶部 KPI 与下方明细一致，且供应商带 env:* 徽章时操作栏保持右上角固定结构", () => {
    const now = new Date().toISOString();
    useHarnessStore.setState({
      executionMode: "local-daemon",
      currentUser: {
        id: "u-136",
        email: "desktop136@acme.dev",
        displayName: "Desktop Tester",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      activeOrg: {
        id: "org-1",
        slug: "org-1",
        name: "Acme Alpha",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["code", "ask", "plan", "auto"],
        maxSandboxes: 5,
        maxRunningSandboxes: 2,
        maxRunningSessionSpaces: 2,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "img",
        systemInstructionsPrefix: "",
        createdAt: now,
        updatedAt: now
      },
      orgRole: "member",
      organizations: [{ orgId: "org-1", orgSlug: "org-1", orgName: "Acme Alpha", role: "member" }],
      myUsageDashboard: {
        range: "30d",
        from: now,
        to: now,
        totals: {
          requests: 1,
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          costUsd: 0.01,
          orgCostUsd: 0.01,
          personalByokCostUsd: 0,
          orgTokens: 150,
          personalByokTokens: 0
        },
        byUser: [],
        byModel: [],
        byWorkspace: [],
        byDay: []
      },
      localUsageSummary: {
        range: "30d",
        from: now,
        to: now,
        totals: {
          inputTokens: 28_100,
          outputTokens: 12_450,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 40_550,
          turns: 14
        },
        bySource: {
          org_gateway: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 150, turns: 1 },
          local_direct: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
          mock: { inputTokens: 28_000, outputTokens: 12_400, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 40_400, turns: 13 },
          unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
        },
        byModel: [
          {
            modelKey: "gpt-5-org",
            modelLabel: "GPT-5 Org",
            source: "org_gateway",
            providerType: "openai",
            inputTokens: 100,
            outputTokens: 50,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 150,
            turns: 1
          },
          {
            modelKey: "mock-reasoning-103",
            modelLabel: "Mock Reasoning E2E 103",
            source: "mock",
            providerType: "mock",
            inputTokens: 28_000,
            outputTokens: 12_400,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 40_400,
            turns: 13
          }
        ]
      }
    });

    const { rerender } = render(<AccountUsageSection />);
    expect(screen.getByText("本地用量（桌面端）")).toBeTruthy();
    expect(screen.getByTestId("kpi-local-or-session").textContent).toBe("40.4k");
    expect(screen.getByTestId("kpi-local-or-session").className).toContain("tabular-nums");
    expect(screen.getByTestId("kpi-local-or-session-meta").textContent).toBe("13 轮 · 不计 USD");
    expect(screen.getByTestId("kpi-local-source-split").textContent).toBe("直连 0 · Mock 40.4k");
    const breakdownCard = screen.getByTestId("local-direct-usage-card");
    expect(breakdownCard.textContent).toContain("Mock Reasoning E2E 103");
    expect(breakdownCard.textContent).not.toContain("GPT-5 Org");

    // 混合 local_direct + mock 时，顶部 KPI 与明细表应保持累加一致
    act(() => {
      useHarnessStore.setState({
        localUsageSummary: {
          range: "30d",
          from: now,
          to: now,
          totals: {
            inputTokens: 29_000,
            outputTokens: 12_700,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 41_700,
            turns: 15
          },
          bySource: {
            org_gateway: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 },
            local_direct: { inputTokens: 1000, outputTokens: 300, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 1300, turns: 2 },
            mock: { inputTokens: 28_000, outputTokens: 12_400, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 40_400, turns: 13 },
            unknown: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 }
          },
          byModel: [
            {
              modelKey: "mock-reasoning-103",
              modelLabel: "Mock Reasoning E2E 103",
              source: "mock",
              providerType: "mock",
              inputTokens: 28_000,
              outputTokens: 12_400,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 40_400,
              turns: 13
            },
            {
              modelKey: "local-direct-e2e",
              modelLabel: "Local Direct Stub",
              source: "local_direct",
              providerType: "openai",
              inputTokens: 1000,
              outputTokens: 300,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 1300,
              turns: 2
            }
          ]
        }
      });
    });
    rerender(<AccountUsageSection />);
    expect(screen.getByTestId("kpi-local-or-session").textContent).toBe("41.7k");
    expect(screen.getByTestId("kpi-local-or-session-meta").textContent).toBe("15 轮 · 不计 USD");
    expect(screen.getByTestId("kpi-local-source-split").textContent).toBe("直连 1.3k · Mock 40.4k");

    cleanup();

    // 验证 ControlCenterProvidersSection 与非中控 SettingsModal 带 env:* 徽章时的卡片头部操作栏结构
    const envProvider = {
      id: "prov-env-136",
      name: "Local Env Stub",
      type: "openai" as const,
      baseUrl: "http://127.0.0.1:52677/v1",
      apiKeyEnv: "TH_E2E_LOCAL_API_KEY",
      enabled: true,
      scope: "local" as const,
      managed: false
    };
    const settingsPayload: HarnessSettings = {
      activeModelId: "prov-env-136::m1",
      providers: [envProvider],
      models: [
        {
          id: "prov-env-136::m1",
          providerId: "prov-env-136",
          provider: "openai",
          model: "desktop-direct-e2e",
          label: "desktop-direct-e2e",
          enabled: true,
          supportsVision: false,
          supportsReasoning: false,
          supportedReasoningEfforts: [],
          reasoningEffort: "low",
          contextWindowTokens: 64_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      systemInstructions: "",
      permissionMode: "auto",
      toolPermissionRules: { allow: [], ask: [], deny: [] },
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local",
      gateways: []
    };

    useHarnessStore.setState({
      executionMode: "local-daemon",
      authStatus: "authenticated",
      settings: settingsPayload,
      effectiveCatalog: {
        models: [],
        policy: {
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["code", "ask", "plan", "auto"],
          systemInstructionsPrefix: ""
        }
      }
    });

    render(<ControlCenterProvidersSection />);
    const ccCard = screen.getByTestId("local-provider-prov-env-136");
    const ccHeader = within(ccCard).getByTestId("provider-card-header");
    const ccMeta = within(ccCard).getByTestId("provider-card-meta");
    const ccActions = within(ccCard).getByTestId("provider-card-actions");
    expect(ccHeader.className).not.toContain("flex-wrap");
    expect(ccHeader.className).toContain("items-start");
    expect(ccMeta.className).toContain("flex-1");
    expect(ccMeta.className).toContain("flex-wrap");
    expect(ccActions.className).toContain("ml-auto");
    expect(ccActions.className).toContain("shrink-0");
    expect(within(ccCard).getByText("env:TH_E2E_LOCAL_API_KEY")).toBeTruthy();

    cleanup();

    useHarnessStore.setState({
      authStatus: "unauthenticated",
      currentUser: null,
      settingsModalOpen: true,
      settings: settingsPayload
    });
    render(<SettingsModal />);
    const modalDialog = screen.getByRole("dialog", { name: "设置" });
    fireEvent.click(within(modalDialog).getByTestId("settings-nav-providers"));
    const modalHeader = within(modalDialog).getByTestId("provider-card-header");
    const modalMeta = within(modalDialog).getByTestId("provider-card-meta");
    const modalActions = within(modalDialog).getByTestId("provider-card-actions");
    expect(modalHeader.className).not.toContain("flex-wrap");
    expect(modalMeta.className).toContain("flex-1");
    expect(modalMeta.className).toContain("flex-wrap");
    expect(modalActions.className).toContain("ml-auto");
    expect(modalActions.className).toContain("shrink-0");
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
        allowedPermissionModes: ["ask", "auto", "plan", "code"],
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
        allowedPermissionModes: ["ask", "auto", "plan", "code"],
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

      // 1. 无弹窗时显示后台 Toast 位于 top-14 安全区；打开 Settings 弹窗自动清理残留 Toast
      act(() => {
        useHarnessStore.getState().showToast("Mounted folder: /tmp/ws");
      });
      const workbenchToast = await screen.findByTestId("workbench-toast");
      expect(workbenchToast.className).toContain("top-14");
      expect(workbenchToast.getAttribute("data-toast-placement")).toBe("workbench");

      act(() => {
        useHarnessStore.getState().setModalOpen("settings", true);
      });
      expect(screen.getByRole("dialog", { name: "设置" })).toBeTruthy();
      expect(screen.queryByTestId("workbench-toast")).toBeNull();

      // 2. 弹窗打开期间新触发的 Toast 定位在 top-2.5（modal-top）高于弹窗顶边，关闭弹窗后恢复 top-14
      act(() => {
        useHarnessStore.getState().showToast("已复制到剪贴板");
      });
      const modalToast = await screen.findByTestId("workbench-toast");
      expect(modalToast.getAttribute("data-toast-placement")).toBe("modal-top");
      expect(modalToast.className).toContain("top-2.5");
      expect(modalToast.className).not.toContain("top-14");

      act(() => {
        useHarnessStore.getState().setModalOpen("settings", false);
      });
      const restoredToast = await screen.findByTestId("workbench-toast");
      expect(restoredToast.getAttribute("data-toast-placement")).toBe("workbench");
      expect(restoredToast.className).toContain("top-14");

      // 切到常规屏打开 Side Chat 校验完整标题与新关闭图标
      act(() => {
        useHarnessStore.getState().setModalOpen("sideChat", true);
      });
      const desktopSideTitle = screen.getByTestId("side-chat-title");
      expect(desktopSideTitle.textContent).toBe("侧边对话（独立上下文 · Ctrl+;）");
      const desktopSideClose = screen.getByRole("button", { name: "收起侧边对话" });
      expect(desktopSideClose.getAttribute("data-icon")).toBe("panel-right-close");

      // 3. 切到 1024px 紧凑屏：检查 Side Chat 精简标题、完整 tooltip 及左右抽屉遮罩半透明暗化
      act(() => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
        resizeLayout?.();
      });
      await waitFor(() => {
        expect(screen.getByTestId("side-chat-title").textContent).toBe("侧边对话");
      });
      const compactSideTitle = screen.getByTestId("side-chat-title");
      expect(compactSideTitle.parentElement?.getAttribute("title")).toBe("侧边对话（独立上下文 · Ctrl+;）");

      // 关闭 Side Chat，分别打开紧凑左侧栏与右侧检查器验证遮罩暗化类
      fireEvent.click(screen.getByRole("button", { name: "收起侧边对话" }));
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

describe("packages/ui 执行中纠偏输入条无障碍标签与 IME / Shift+Enter 防护 (#44)", () => {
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

  it("running 状态渲染带 aria-label 与 title 的纠偏输入框及发送按钮，拦截 IME 组字与 Shift+Enter 误发送 (#44)", async () => {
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

    // 1. 输入框与发送按钮具备规范可访问名称与 title，空输入时禁用发送按钮
    const steerInput = screen.getByRole("textbox", { name: "向运行中的助手发送补充指令" }) as HTMLInputElement;
    const steerSendBtn = screen.getByRole("button", { name: "发送补充指令" }) as HTMLButtonElement;
    expect(steerInput.getAttribute("aria-label")).toBe("向运行中的助手发送补充指令");
    expect(steerSendBtn.getAttribute("title")).toBe("发送补充指令");
    expect(steerSendBtn.disabled).toBe(true);

    // 2. 输入文本后按钮启用，但 IME 组字态回车（isComposing / compositionStart / keyCode=229）与 Shift+Enter 均不触发发送
    fireEvent.change(steerInput, { target: { value: "zhongwen" } });
    expect(steerSendBtn.disabled).toBe(false);

    fireEvent.keyDown(steerInput, { key: "Enter", isComposing: true });
    expect(steerRun).not.toHaveBeenCalled();
    expect(steerInput.value).toBe("zhongwen");

    fireEvent.compositionStart(steerInput);
    fireEvent.keyDown(steerInput, { key: "Enter" });
    fireEvent.keyDown(steerInput, { key: "Enter", keyCode: 229 });
    expect(steerRun).not.toHaveBeenCalled();
    expect(steerInput.value).toBe("zhongwen");
    fireEvent.compositionEnd(steerInput);

    fireEvent.keyDown(steerInput, { key: "Enter", shiftKey: true });
    expect(steerRun).not.toHaveBeenCalled();
    expect(steerInput.value).toBe("zhongwen");

    // 3. 普通 Enter 提交纠偏并清空输入
    fireEvent.change(steerInput, { target: { value: "Focus on unit tests" } });
    fireEvent.keyDown(steerInput, { key: "Enter" });
    await waitFor(() => {
      expect(steerRun).toHaveBeenCalledTimes(1);
    });
    expect(steerRun).toHaveBeenLastCalledWith("Focus on unit tests");
    expect(steerInput.value).toBe("");

    // 4. 再次输入并点击 Send steer message 按钮也能提交纠偏并清空输入
    fireEvent.change(steerInput, { target: { value: "Skip lint step" } });
    fireEvent.click(steerSendBtn);
    await waitFor(() => {
      expect(steerRun).toHaveBeenCalledTimes(2);
    });
    expect(steerRun).toHaveBeenLastCalledWith("Skip lint step");
    expect(steerInput.value).toBe("");
  });
});

describe("packages/ui 延迟创建会话流（点击 New 不产生 New conversation 占位）", () => {
  const realClient = useHarnessStore.getState().client;
  const realInit = useHarnessStore.getState().init;

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useHarnessStore.setState({
      client: realClient,
      init: realInit,
      connected: false,
      authStatus: "checking",
      sessions: [],
      sessionGroups: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      messages: [],
      pendingAttachments: [],
      inlineComments: [],
      sessionDrafts: {},
      pendingSessionGroupId: null,
      pendingSessionPermissionMode: null,
      pendingSessionWorkspaceRoot: null,
      pendingSessionReasoningEffort: null,
      activePresetId: null,
      settings: null,
      presets: []
    });
  });

  it("连续点击左侧栏 New 仅进入草稿欢迎态而不生成 New conversation 记录，发送首条消息后才创建对话", async () => {
    const now = "2026-11-27T00:00:00.000Z";
    const existingSession: SessionSummary = {
      id: "sess-existing-1",
      title: "Existing Chat",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 2,
      createdAt: now,
      updatedAt: now
    };
    const dbSessions = new Map<string, SessionSummary>([[existingSession.id, existingSession]]);
    let seq = 1;

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.create") {
        const created: SessionSummary = {
          id: `sess-delayed-${seq++}`,
          title: String(params?.title ?? "New conversation"),
          status: "idle",
          permissionMode: (params?.permissionMode as PermissionMode) ?? "auto",
          workspaceRoot: String(params?.workspaceRoot ?? "/repo"),
          lastSeq: 0,
          groupId: typeof params?.groupId === "string" ? params.groupId : undefined,
          createdAt: now,
          updatedAt: now
        };
        dbSessions.set(created.id, created);
        return created;
      }
      if (method === "session.get") {
        const s = dbSessions.get(String(params?.sessionId))!;
        return {
          session: s,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: { usedTokens: 1200, totalTokens: 128000, usedPercent: 1, categories: [] }
        };
      }
      if (method === "session.list") {
        return Array.from(dbSessions.values()).reverse();
      }
      if (method === "session.send") {
        return { runId: "run-delayed-1", accepted: true };
      }
      if (method === "workspace.contextPreview") {
        return { usedTokens: 800, totalTokens: 128000, usedPercent: 1, categories: [] };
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
      leftSidebarOpen: true,
      sessions: [existingSession],
      activeSessionId: existingSession.id,
      messages: [
        {
          id: "m-old-1",
          role: "user",
          text: "Old question",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: now
        }
      ],
      settings: {
        activeModelId: "prov-1::mock-echo",
        providers: [
          { id: "prov-1", name: "Mock", type: "mock", enabled: true }
        ],
        models: [
          {
            id: "prov-1::mock-echo",
            providerId: "prov-1",
            provider: "mock",
            model: "mock-echo",
            label: "Mock Echo",
            enabled: true,
            reasoningEffort: "medium",
            maxOutputTokens: 16384,
            temperature: 0.2,
            fallbackModels: [],
            contextWindowTokens: 128000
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

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const sidebar = screen.getByLabelText("左侧导航栏");
    const newBtn = within(sidebar).getByRole("button", { name: "新建对话" });

    // 连续点击两次 New，均不得调用 session.create，侧边栏不新增 New conversation
    fireEvent.click(newBtn);
    await waitFor(() => {
      expect(useHarnessStore.getState().activeSessionId).toBeNull();
    });
    fireEvent.click(newBtn);
    await waitFor(() => {
      expect(sidebar.querySelectorAll("[data-session-id]")).toHaveLength(1);
    });
    expect(within(sidebar).queryByText("New conversation")).toBeNull();
    expect(call).not.toHaveBeenCalledWith("session.create", expect.anything());

    // 输入首条消息并发送后才创建对话记录，并以消息内容为标题
    const textarea = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "帮我排查登录问题" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(call.mock.calls.filter(([m]) => m === "session.create")).toHaveLength(1);
    });
    expect(call).toHaveBeenCalledWith(
      "session.create",
      expect.objectContaining({ title: "帮我排查登录问题" })
    );
    expect(call).toHaveBeenCalledWith(
      "session.send",
      expect.objectContaining({ sessionId: "sess-delayed-1", content: "帮我排查登录问题" })
    );
    await waitFor(() => {
      expect(sidebar.querySelectorAll("[data-session-id]")).toHaveLength(2);
      expect(within(sidebar).getByText("帮我排查登录问题")).toBeTruthy();
    });
  });

  it("在分组右键「在此分组中新建对话」及草稿态挂载目录/应用预设均不提前创建会话，发送消息时才透传 groupId", async () => {
    const now = "2026-11-27T00:00:00.000Z";
    const group: SessionGroup = { id: "grp-1", name: "研发任务", sortOrder: 0, createdAt: now, updatedAt: now };
    const existingSession: SessionSummary = {
      id: "sess-in-grp",
      title: "Grouped Chat",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 0,
      groupId: group.id,
      createdAt: now,
      updatedAt: now
    };
    const preset: EnvironmentPreset = {
      id: "preset-draft-1",
      name: "Plan Mode Env",
      workspaceRoots: ["/repo/sub"],
      connectorIds: [],
      permissionMode: "plan",
      createdAt: now
    };
    const createdBySend: SessionSummary = {
      id: "sess-grp-delayed",
      title: "Start grouped task",
      status: "idle",
      permissionMode: "plan",
      workspaceRoot: "/repo/custom",
      lastSeq: 0,
      groupId: group.id,
      createdAt: now,
      updatedAt: now
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.mount") {
        const rootPath = String(params?.rootPath ?? "/repo");
        return {
          hostLabel: "This computer",
          mode: "local",
          platform: "win32",
          workspaceRoots: [rootPath],
          activeRoot: rootPath,
          vncAvailable: false
        };
      }
      if (method === "workspace.tree" || method === "skills.list" || method === "memories.list") {
        return [];
      }
      if (method === "workspace.contextPreview") {
        return { usedTokens: 400, totalTokens: 128000, usedPercent: 0, categories: [] };
      }
      if (method === "session.create") return createdBySend;
      if (method === "session.get") {
        return { session: createdBySend, events: [], todos: [], diffs: [], artifacts: [] };
      }
      if (method === "session.send") return { runId: "run-grp-1", accepted: true };
      if (method === "session.list") return [createdBySend, existingSession];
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
      leftSidebarOpen: true,
      sessions: [existingSession],
      sessionGroups: [group],
      presets: [preset],
      activeSessionId: existingSession.id,
      environment: {
        hostLabel: "This computer",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["/repo"],
        activeRoot: "/repo",
        vncAvailable: false
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const sidebar = screen.getByLabelText("左侧导航栏");
    fireEvent.contextMenu(within(sidebar).getByText("研发任务"), { clientX: 80, clientY: 160 });
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("在此分组中新建对话"));

    await waitFor(() => {
      expect(useHarnessStore.getState().activeSessionId).toBeNull();
      expect(screen.getByTestId("draft-session-group-hint").textContent).toContain("研发任务");
    });

    // 在草稿态应用预设并挂载自定义目录，均不触发 session.create
    await act(async () => {
      await useHarnessStore.getState().applyPreset(preset.id);
      await useHarnessStore.getState().mountFolder("/repo/custom");
    });
    expect(call).not.toHaveBeenCalledWith("session.create", expect.anything());
    expect(useHarnessStore.getState().pendingSessionPermissionMode).toBe("plan");
    expect(useHarnessStore.getState().pendingSessionWorkspaceRoot).toBe("/repo/custom");

    await act(async () => {
      await useHarnessStore.getState().sendMessage("Start grouped task");
    });
    expect(call).toHaveBeenCalledWith(
      "session.create",
      expect.objectContaining({
        title: "Start grouped task",
        groupId: group.id,
        permissionMode: "plan",
        workspaceRoot: "/repo/custom"
      })
    );
  });

  it("shows Git Worktree entry controls in any Git repo without mode switching and handles settings prefix & cleanup dialog (#105)", async () => {
    const worktreeSession: SessionSummary = {
      id: "sess-wt-ui",
      title: "Worktree Feature Task",
      status: "idle",
      permissionMode: "code",
      workspaceRoot: "/worktrees/sess-wt-ui",
      worktree: {
        path: "/worktrees/sess-wt-ui",
        branch: "feat/worktree-feature",
        repoRoot: "/repo",
        baseBranch: "main"
      },
      lastSeq: 0,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z"
    };

    const sessionList: SessionSummary[] = [worktreeSession];
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "settings.update") {
        const cur = useHarnessStore.getState().settings!;
        const nextWorktreePrefs = (
          params as { worktreePreferences?: HarnessSettings["worktreePreferences"] }
        )?.worktreePreferences;
        return {
          ...cur,
          worktreePreferences: {
            worktreeBranchPrefix:
              nextWorktreePrefs?.worktreeBranchPrefix ??
              cur.worktreePreferences?.worktreeBranchPrefix ??
              DEFAULT_WORKTREE_BRANCH_PREFIX,
            defaultUseWorktree:
              nextWorktreePrefs?.defaultUseWorktree ??
              cur.worktreePreferences?.defaultUseWorktree ??
              false
          }
        };
      }
      if (method === "session.list") {
        return [...sessionList];
      }
      if (method === "session.create") {
        const created: SessionSummary = {
          ...worktreeSession,
          id: "sess-wt-created",
          title: String(params?.title ?? "新对话")
        };
        sessionList.unshift(created);
        return created;
      }
      if (method === "session.get") {
        return {
          session: worktreeSession,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          environment: {
            hostLabel: "This computer",
            mode: "local",
            platform: "win32",
            workspaceRoots: [worktreeSession.worktree!.path],
            activeRoot: worktreeSession.worktree!.path,
            isGitRepo: true,
            gitRepoRoot: "/repo",
            gitBranch: worktreeSession.worktree!.branch,
            gitDirtyCount: 2,
            vncAvailable: false
          }
        };
      }
      if (method === "session.send") return { runId: "run-wt-1", accepted: true };
      if (method === "session.worktreeStatus") {
        return {
          bound: true,
          path: worktreeSession.worktree!.path,
          branch: worktreeSession.worktree!.branch,
          repoRoot: "/repo",
          baseBranch: "main",
          existsOnDisk: true,
          registeredInGit: true,
          dirty: true,
          dirtyCount: 2,
          unmergedCommits: 1,
          mergeCommand: "git checkout main && git merge --no-ff feat/worktree-feature"
        };
      }
      if (method === "session.delete") {
        return { deleted: true, worktreeRemoved: true };
      }
      if (method === "workspace.env") {
        return useHarnessStore.getState().environment;
      }
      if (method === "workspace.tree" || method === "skills.list" || method === "memories.list") {
        return [];
      }
      if (method === "workspace.contextPreview") {
        return { usedTokens: 200, totalTokens: 128000, usedPercent: 0, categories: [] };
      }
      return {};
    });

    const baseSettings: HarnessSettings = {
      activeModelId: "prov-mock::mock-echo-agent",
      providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "prov-mock::mock-echo-agent",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock",
          enabled: true,
          reasoningEffort: "medium",
          contextWindowTokens: 128000,
          maxOutputTokens: 4096,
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
      gateways: [],
      worktreePreferences: {
        worktreeBranchPrefix: DEFAULT_WORKTREE_BRANCH_PREFIX,
        defaultUseWorktree: false,
        defaultAllowRemoteControl: true
      }
    };

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      activeSessionId: null,
      pendingSessionUseWorktree: false,
      sessions: [worktreeSession],
      settings: baseSettings,
      environment: {
        hostLabel: "This computer",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["/tmp/non-git"],
        activeRoot: "/tmp/non-git",
        isGitRepo: false,
        vncAvailable: false
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 融合工作台不再渲染模式切换器，草稿态顶栏展示「新对话」
    expect(screen.queryByRole("tablist", { name: "工作模式" })).toBeNull();
    expect(screen.getByTestId("workbench-header-title").textContent).toBe("新对话");

    // 1. 非 Git 目录时隐藏独立 Git Worktree 入口（欢迎页不再渲染重复卡片）
    expect(screen.queryByTestId("new-session-worktree-toggle-bar")).toBeNull();
    expect(screen.queryByTestId("composer-worktree-toggle")).toBeNull();
    expect(screen.queryByTestId("sidebar-new-worktree-session-btn")).toBeNull();

    // 2. 挂载 Git 仓库后无需切换模式即自动在底栏展示 Worktree 开关
    await act(async () => {
      useHarnessStore.setState({
        environment: {
          hostLabel: "This computer",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["/repo"],
          activeRoot: "/repo",
          isGitRepo: true,
          gitRepoRoot: "/repo",
          gitBranch: "main",
          vncAvailable: false
        }
      });
    });
    expect(screen.queryByTestId("new-session-worktree-toggle-bar")).toBeNull();
    expect(screen.getByTestId("composer-worktree-toggle")).toBeTruthy();
    expect(screen.getByTestId("sidebar-new-worktree-session-btn")).toBeTruthy();

    // 3. 在底栏开启 Worktree 开关并发送首条消息，传递 useWorktree: true
    fireEvent.click(screen.getByTestId("composer-worktree-toggle"));
    expect(screen.getByTestId("composer-worktree-toggle").getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      await useHarnessStore.getState().sendMessage("Start parallel code task");
    });
    expect(call).toHaveBeenCalledWith(
      "session.create",
      expect.objectContaining({
        useWorktree: true
      })
    );

    // 4. 在设置「Git Worktree 隔离偏好」中校验非法前缀拦截并保存合法自定义前缀
    await act(async () => {
      useHarnessStore.getState().openSettings("worktree");
    });
    const prefixInput = screen.getByTestId("worktree-prefix-input");
    fireEvent.change(prefixInput, { target: { value: "../bad" } });
    expect(screen.getByTestId("worktree-prefix-error")).toBeTruthy();
    expect(
      (screen.getByTestId("save-worktree-preferences-btn") as HTMLButtonElement).disabled
    ).toBe(true);

    fireEvent.change(prefixInput, { target: { value: "feat" } });
    fireEvent.click(screen.getByTestId("default-worktree-toggle"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("save-worktree-preferences-btn"));
    });
    expect(call).toHaveBeenCalledWith("settings.update", {
      worktreePreferences: {
        worktreeBranchPrefix: "feat/",
        defaultUseWorktree: true,
        defaultAllowRemoteControl: true
      }
    });
    // 关闭设置弹窗并选中 Worktree 会话，校验顶栏标题更新及右侧栏 Worktree 卡片、删除确认安全守卫
    await act(async () => {
      useHarnessStore.getState().setModalOpen("settings", false);
      await useHarnessStore.getState().selectSession(worktreeSession.id, true);
    });
    expect(screen.getByTestId("workbench-header-title").textContent).toBe("Worktree Feature Task");
    expect(screen.getByTestId("environment-worktree-card")).toBeTruthy();
    expect(screen.getByTestId("environment-worktree-branch").textContent).toBe("feat/worktree-feature");
    expect(screen.getByTestId("environment-worktree-path").textContent).toBe("/worktrees/sess-wt-ui");
    expect(screen.getByTestId("composer-worktree-toggle").getAttribute("aria-checked")).toBe("true");
    expect((screen.getByTestId("composer-worktree-toggle") as HTMLButtonElement).disabled).toBe(true);

    // 触发删除 Worktree 会话 -> 弹窗显示 dirty 告警与合并命令并强制要求勾选风险确认
    const sidebar = screen.getByLabelText("左侧导航栏");
    fireEvent.click(within(sidebar).getByRole("button", { name: "对话操作：Worktree Feature Task" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("删除"));

    await waitFor(() => {
      expect(screen.getByTestId("worktree-cleanup-dialog")).toBeTruthy();
      expect(screen.getByTestId("worktree-dirty-warning")).toBeTruthy();
      expect(screen.getByTestId("worktree-unmerged-warning")).toBeTruthy();
      expect(screen.getByTestId("worktree-merge-guide")).toBeTruthy();
    });

    // 响应式断点切换（1440 -> 1024 -> 1440）不得卸载或销毁打开中的 WorktreeCleanupDialog
    const prevWidthDesc = Object.getOwnPropertyDescriptor(window, "innerWidth");
    const prevInnerWidth = window.innerWidth;
    try {
      await act(async () => {
        Object.defineProperty(window, "innerWidth", {
          configurable: true,
          writable: true,
          value: 1024
        });
        fireEvent(window, new Event("resize"));
      });
      expect(screen.getByTestId("worktree-cleanup-dialog")).toBeTruthy();
    } finally {
      await act(async () => {
        if (prevWidthDesc) {
          Object.defineProperty(window, "innerWidth", prevWidthDesc);
        } else {
          Object.defineProperty(window, "innerWidth", {
            configurable: true,
            writable: true,
            value: prevInnerWidth
          });
        }
        fireEvent(window, new Event("resize"));
      });
    }
    expect(screen.getByTestId("worktree-cleanup-dialog")).toBeTruthy();

    const confirmBtn = screen.getByTestId("worktree-cleanup-confirm-btn") as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId("worktree-delete-branch-checkbox"));
    fireEvent.click(screen.getByTestId("worktree-force-cleanup-checkbox"));
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(confirmBtn);
    });
    expect(call).toHaveBeenCalledWith("session.delete", {
      sessionId: worktreeSession.id,
      removeWorktree: true,
      forceRemoveWorktree: true,
      deleteWorktreeBranch: true
    });
  });
});

describe("packages/ui 多面板 Diff 宽度协调与 1024px 空会话欢迎页防裁切 (#145)", () => {
  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      init: REAL_INIT,
      activeSessionId: null,
      sessions: [],
      messages: [],
      diffs: [],
      artifacts: [],
      openPanels: [],
      activeArtifactId: null,
      activeDiffId: null,
      sideChatOpen: false,
      leftSidebarOpen: true,
      rightInspectorOpen: true
    });
    vi.restoreAllMocks();
  });

  it("resolveWorkspacePaneLayout 在多面板并发宽度不足时按优先级收敛左侧栏与 FileTreePane (#145)", () => {
    // 1440px 下 Left(264) + Right(308) + Files(288) + Main(420) + Diff(>=260) 需 1540px：
    // 优先收敛左侧导航栏（保留顶栏展开入口），可用主宽升至 1132px >= 968px，保全 Files + Main + Diff 共存
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1440,
        compactWorkspace: false,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        showFiles: true,
        hasRightSplit: true
      })
    ).toEqual({
      renderLeftSidebarInline: false,
      renderRightInspectorInline: true,
      renderFilesPane: true,
      availableMainWidthPx: 1132
    });

    // 1440px 下切换 SideChat(360) 替代 RightInspector(308) 时，收敛左侧栏后剩 1080px >= 968px，仍保全 Files + Main + Diff + SideChat
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1440,
        compactWorkspace: false,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: true,
        showFiles: true,
        hasRightSplit: true
      })
    ).toEqual({
      renderLeftSidebarInline: false,
      renderRightInspectorInline: false,
      renderFilesPane: true,
      availableMainWidthPx: 1080
    });

    // 1440px 下关闭 Diff（无右侧分屏）时，Left + SideChat + Files(288) + Main(420) 共需 1332px <= 1440px，全部内联共存
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1440,
        compactWorkspace: false,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: true,
        showFiles: true,
        hasRightSplit: false
      })
    ).toEqual({
      renderLeftSidebarInline: true,
      renderRightInspectorInline: false,
      renderFilesPane: true,
      availableMainWidthPx: 816
    });

    // 1440px 下仅开 Left + RightInspector + Diff（无 Files）时，剩 868px >= 680px，无需收敛左侧栏
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1440,
        compactWorkspace: false,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        showFiles: false,
        hasRightSplit: true
      })
    ).toEqual({
      renderLeftSidebarInline: true,
      renderRightInspectorInline: true,
      renderFilesPane: false,
      availableMainWidthPx: 868
    });

    // 1280px 窄桌面同时开启 Left + SideChat + Files + Diff 时，左侧栏与文件树均自动收敛以保全 Main(420) + Diff(260)
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1280,
        compactWorkspace: false,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: true,
        showFiles: true,
        hasRightSplit: true
      })
    ).toEqual({
      renderLeftSidebarInline: false,
      renderRightInspectorInline: false,
      renderFilesPane: false,
      availableMainWidthPx: 920
    });

    // 1024px 紧凑屏：无 SideChat 时可用主宽 1024px >= 968px，允许 Files + Main + Diff 共存；打开 SideChat(280) 后收敛 Files
    expect(
      resolveWorkspacePaneLayout({
        viewportWidth: 1024,
        compactWorkspace: true,
        leftSidebarOpen: false,
        rightInspectorOpen: false,
        sideChatOpen: false,
        showFiles: true,
        hasRightSplit: true
      })
    ).toEqual({
      renderLeftSidebarInline: false,
      renderRightInspectorInline: false,
      renderFilesPane: true,
      availableMainWidthPx: 1024
    });

      expect(
        resolveWorkspacePaneLayout({
          viewportWidth: 1024,
          compactWorkspace: true,
          leftSidebarOpen: false,
          rightInspectorOpen: false,
          sideChatOpen: true,
          showFiles: true,
          hasRightSplit: true
        })
      ).toEqual({
        renderLeftSidebarInline: false,
        renderRightInspectorInline: false,
        renderFilesPane: false,
        availableMainWidthPx: 744
      });

      // 1280px 下同时打开 ThreadPanel(340) 与右侧栏(308) 时：自动收敛左侧栏，主列 632px >= 420px 与双侧栏并存 (#330)
      expect(
        resolveWorkspacePaneLayout({
          viewportWidth: 1280,
          compactWorkspace: false,
          leftSidebarOpen: true,
          rightInspectorOpen: true,
          sideChatOpen: false,
          threadOpen: true,
          showFiles: false,
          hasRightSplit: false
        })
      ).toEqual({
        renderLeftSidebarInline: false,
        renderRightInspectorInline: true,
        renderFilesPane: false,
        availableMainWidthPx: 632
      });
    });

  it("1440px 与 1280px Code 模式多面板下 Diff 顶栏保持单行不折字、自动按优先级收敛面板且可按需呼出 (#145)", async () => {
    const originalWidth = window.innerWidth;
    const fakeClient = {
      call: vi.fn(async (method: string) => (method === "workspace.tree" ? [] : {})),
      subscribe: vi.fn(() => () => {})
    };
    const now = new Date().toISOString();

    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
      useHarnessStore.setState({
        client: fakeClient as never,
        init: vi.fn(async () => {}),
        connected: true,
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        openPanels: ["files", "terminal", "diff"],
        activeArtifactId: null,
        activeDiffId: "diff-145",
        diffs: [
          {
            diffId: "diff-145",
            filePath: "packages/ui/src/components/DiffReviewerPane.tsx",
            additions: 2,
            deletions: 1,
            patch: "@@ -1 +1 @@\n-old\n+new",
            timestamp: now
          }
        ]
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      const diffPane = screen.getByLabelText("Diff 审查");
      expect(diffPane.className).toContain("min-w-0");
      expect(diffPane.className).not.toContain("min-w-[340px]");
      // 1440px 同时开 Files + Diff + RightInspector 时优先收敛左侧栏，保全 FileTreePane 与 Diff 共存
      expect(screen.queryByLabelText("左侧导航栏")).toBeNull();
      expect(screen.getByLabelText("文件浏览")).toBeTruthy();

      const filesToggle = screen.getByTitle("打开/关闭文件浏览");
      expect(filesToggle.getAttribute("aria-pressed")).toBe("true");

      // 顶栏仍可按需展开悬浮左侧导航栏并关闭
      fireEvent.click(screen.getByRole("button", { name: "展开左侧导航栏" }));
      expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "关闭紧凑导航栏" }));
      expect(screen.queryByLabelText("左侧导航栏")).toBeNull();

      const titleEl = within(diffPane).getByTestId("diff-pane-title");
      expect(titleEl.textContent).toBe("Diff 审查");
      expect(titleEl.className).toContain("shrink-0");
      expect(titleEl.className).toContain("whitespace-nowrap");

      const modeGroup = within(diffPane).getByRole("group", { name: "Diff 视图模式" });
      expect(modeGroup.className).toContain("shrink-0");
      expect(modeGroup.className).toContain("whitespace-nowrap");

      const inlineBtn = within(diffPane).getByRole("button", { name: "内联" });
      const splitBtn = within(diffPane).getByRole("button", { name: "并排" });
      expect(inlineBtn.className).toContain("shrink-0");
      expect(inlineBtn.className).toContain("whitespace-nowrap");
      expect(splitBtn.className).toContain("shrink-0");
      expect(splitBtn.className).toContain("whitespace-nowrap");

      // 打开侧边对话抽屉时保持 Diff 审查与单行顶栏，不重现被压窄消失
      fireEvent.click(screen.getByTitle("打开侧边对话 (Ctrl+;)"));
      expect(screen.getByLabelText("侧边对话抽屉")).toBeTruthy();
      expect(screen.getByLabelText("Diff 审查")).toBeTruthy();
      expect(within(screen.getByLabelText("Diff 审查")).getByTestId("diff-pane-title")).toBeTruthy();

      // 关闭侧边对话与文件浏览后，左侧导航栏自动恢复内联展示
      fireEvent.click(screen.getByRole("button", { name: "收起侧边对话" }));
      fireEvent.click(screen.getByTitle("打开/关闭文件浏览"));
      expect(screen.queryByLabelText("文件浏览")).toBeNull();
      expect(screen.getByLabelText("左侧导航栏")).toBeTruthy();
      expect(screen.getByLabelText("Diff 审查")).toBeTruthy();

      // 验证更窄视口下当 FileTreePane 被自动收敛时，RightInspector 单击文件按钮一次即可让出 Diff 并恢复文件浏览
      cleanup();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1250 });
      useHarnessStore.setState({
        leftSidebarOpen: true,
        rightInspectorOpen: true,
        sideChatOpen: false,
        openPanels: ["files", "diff"]
      });
      render(<WorkbenchLayout platformBridge={bridge} />);
      expect(screen.queryByLabelText("文件浏览")).toBeNull();
      expect(screen.getByLabelText("Diff 审查")).toBeTruthy();

      const narrowFilesToggle = screen.getByTitle("打开/关闭文件浏览");
      expect(narrowFilesToggle.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(narrowFilesToggle);
      expect(screen.queryByLabelText("Diff 审查")).toBeNull();
      expect(screen.getByLabelText("文件浏览")).toBeTruthy();
      expect(screen.getByTitle("打开/关闭文件浏览").getAttribute("aria-pressed")).toBe("true");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });

  it("空会话欢迎页采用防裁切 my-auto 容器且切回空会话时强制重置 scrollTop 为 0 (#145)", async () => {
    const now = new Date().toISOString();
    const fakeClient = {
      call: vi.fn(async (method: string) => (method === "workspace.tree" ? [] : {})),
      subscribe: vi.fn(() => () => {})
    };
    const prevSession: SessionSummary = {
      id: "sess-prev-145",
      title: "Previous Session",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 2,
      createdAt: now,
      updatedAt: now
    };

    useHarnessStore.setState({
      client: fakeClient as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [prevSession],
      activeSessionId: prevSession.id,
      messages: [
        {
          id: "m1-u",
          role: "user",
          text: "Previous prompt",
          toolCalls: [],
          artifacts: [],
          diffs: [],
          createdAt: now
        },
        {
          id: "m1-a",
          role: "assistant",
          text: "Previous response",
          reasoning: "",
          toolCalls: [],
          artifacts: [],
          diffs: [],
          createdAt: now
        }
      ]
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    const mainCol = screen.getByTestId("main-conversation-column");
    const scrollViewport = mainCol.querySelector(".overflow-y-auto") as HTMLElement;
    expect(scrollViewport).toBeTruthy();
    scrollViewport.scrollTop = 240;
    expect(scrollViewport.scrollTop).toBe(240);

    // 切换至新建空会话后，欢迎页应使用 my-auto 防裁切布局且 viewport scrollTop 自动归零
    await act(async () => {
      await useHarnessStore.getState().createNewSession();
    });

    await waitFor(() => {
      expect(screen.getByTestId("empty-session-welcome")).toBeTruthy();
    });

    const welcomeWrapper = screen.getByTestId("empty-session-welcome-wrapper");
    const welcomeRoot = screen.getByTestId("empty-session-welcome");
    expect(welcomeWrapper.className).toContain("my-auto");
    expect(welcomeWrapper.className).not.toContain("justify-center");
    expect(welcomeRoot.className).not.toContain("justify-center");
    expect(welcomeRoot.className).not.toContain("min-h-full");
    expect(screen.getByTestId("empty-session-welcome-icon")).toBeTruthy();
    expect(within(welcomeRoot).getByRole("heading", { name: "今天想一起完成什么？" })).toBeTruthy();
    expect(scrollViewport.scrollTop).toBe(0);
    expect(container.querySelector('[data-draft-new-session="true"]')).toBeTruthy();
  });

  it("configures SessionGroup project instructions and references via sidebar modal and displays group references in RightInspector (#106)", async () => {
    const group: SessionGroup = {
      id: "grp-proj-1",
      name: "架构研究",
      description: "核心协议调研",
      systemInstructions: "先给结论再附依据。",
      references: [{ id: "ref-1", path: "README.md", label: "README.md" }],
      sortOrder: 0,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z"
    };
    const groupedSession: SessionSummary = {
      id: "sess-grp-proj",
      title: "协议梳理",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      groupId: group.id,
      lastSeq: 1,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z"
    };
    const snapshotWithRefs: ContextSnapshot = {
      usedTokens: 1200,
      totalTokens: 128000,
      usedPercent: 1,
      reservedTokens: 19200,
      reservedPercent: 15,
      allocatedTokens: 20400,
      allocatedPercent: 16,
      freeTokens: 107600,
      freePercent: 84,
      categories: [
        { key: "messages", label: "对话消息", tokens: 400, percent: 0.3, color: "#C96442" },
        { key: "memory_files", label: "记忆文件", tokens: 300, percent: 0.2, color: "#7C8B99" },
        { key: "system_prompt", label: "系统提示词", tokens: 500, percent: 0.4, color: "#8E7CC3" }
      ],
      mcpToolsList: [],
      memoryFilesList: [],
      skillsList: [],
      groupReferencesList: [
        { id: "ref-1", name: "README.md", source: "README.md", tokens: 120 }
      ]
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "sessionGroup.update") {
        const p = params as {
          groupId: string;
          name?: string;
          description?: string;
          systemInstructions?: string;
          references?: SessionGroup["references"];
        };
        return {
          ...group,
          ...(p.name !== undefined ? { name: p.name } : {}),
          ...(p.description !== undefined ? { description: p.description } : {}),
          ...(p.systemInstructions !== undefined ? { systemInstructions: p.systemInstructions } : {}),
          ...(p.references !== undefined ? { references: p.references } : {}),
          updatedAt: "2026-11-27T01:00:00.000Z"
        };
      }
      if (method === "session.get") {
        return {
          session: groupedSession,
          events: [],
          todos: [],
          diffs: [],
          artifacts: [],
          context: snapshotWithRefs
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
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      sessions: [groupedSession],
      sessionGroups: [group],
      activeSessionId: groupedSession.id,
      contextSnapshot: snapshotWithRefs,
      workspaceTree: [
        { name: "README.md", path: "/README.md", kind: "file" },
        {
          name: "docs",
          path: "/docs",
          kind: "directory",
          children: [{ name: "spec.md", path: "/docs/spec.md", kind: "file" }]
        }
      ]
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 右侧检查器展开上下文板块后展示分组参考资料清单
    expect(screen.getByTestId("group-project-badge-grp-proj-1")).toBeTruthy();
    const rightInspector = screen.getByRole("complementary", { name: "右侧检查器" });
    fireEvent.click(within(rightInspector).getByTestId("inspector-context-toggle"));
    expect(screen.getByText("分组参考资料")).toBeTruthy();
    expect(within(rightInspector).getByText("README.md")).toBeTruthy();

    // 右键分组打开「分组设置（指令与参考资料）」弹窗并修改提交
    const sidebar = screen.getByLabelText("左侧导航栏");
    fireEvent.contextMenu(within(sidebar).getByText("架构研究"), { clientX: 80, clientY: 160 });
    fireEvent.click(
      within(screen.getByRole("menu", { name: "上下文菜单" })).getByText("分组设置（指令与参考资料）")
    );

    const dialogForm = await screen.findByTestId("session-group-dialog-form");
    fireEvent.change(within(dialogForm).getByLabelText("分组专属指令"), {
      target: { value: "必须标注代码文件路径与行号。" }
    });
    selectCustomSelectOption(within(dialogForm).getByLabelText("从工作区选择参考资料"), "docs/spec.md");
    fireEvent.click(within(dialogForm).getByRole("button", { name: "保存配置" }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "sessionGroup.update",
        expect.objectContaining({
          groupId: "grp-proj-1",
          systemInstructions: "必须标注代码文件路径与行号。",
          references: expect.arrayContaining([
            expect.objectContaining({ path: "README.md" }),
            expect.objectContaining({ path: "docs/spec.md" })
          ])
        })
      );
    });
  });

  it("renders OrgShareModal & OrgSharePreviewModal for creating, previewing, revoking and rejecting unauthorized org shares", async () => {
    const now = new Date().toISOString();
    const shareDetail = {
      id: "shr-ui-1",
      orgId: "org-1",
      creatorUserId: "u-1",
      creatorEmail: "alice@acme.test",
      creatorDisplayName: "Alice",
      kind: "session" as const,
      title: "会话快照 A",
      sourceWorkspaceId: "ws-1",
      sourceSessionId: "sess-share-1",
      sourceArtifactId: null,
      status: "active" as const,
      expiresAt: null,
      revokedAt: null,
      viewCount: 2,
      lastViewedAt: now,
      isExpired: false,
      createdAt: now,
      updatedAt: now,
      snapshot: {
        kind: "session" as const,
        sessionTitle: "会话快照 A",
        messages: [
          { id: "m1", role: "user" as const, text: "帮我检查部署脚本", createdAt: now },
          { id: "m2", role: "assistant" as const, text: "已完成检查，状态正常。", createdAt: now }
        ],
        artifacts: []
      }
    };

    const mockCc = {
      getAccessToken: () => "tok-1",
      createOrgShare: vi.fn(async () => shareDetail),
      listOrgShares: vi.fn(async () => [shareDetail]),
      getOrgShare: vi.fn(async (shareId: string) => {
        if (shareId === "shr-denied") {
          throw new Error("仅同组织成员可访问此只读分享。");
        }
        return shareDetail;
      }),
      revokeOrgShare: vi.fn(async () => ({ ...shareDetail, status: "revoked" as const, revokedAt: now }))
    };

    useHarnessStore.setState({
      controlCenterClient: mockCc as never,
      authStatus: "authenticated",
      activeOrg: {
        id: "org-1",
        slug: "acme",
        name: "Acme",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["ask", "auto"],
        maxSandboxes: 10,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "tracking-harness-sandbox:latest",
        systemInstructionsPrefix: "",
        createdAt: now,
        updatedAt: now
      },
      activeWorkspaceId: "ws-1",
      sessions: [
        {
          id: "sess-share-1",
          title: "部署排查",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/workspace",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-share-1",
      messages: [
        {
          id: "m1",
          role: "user",
          text: "帮我检查部署脚本",
          toolCalls: [],
          artifacts: [],
          diffs: [],
          createdAt: now
        }
      ],
      artifacts: [],
      shareModalOpen: true,
      shareModalKind: "session"
    });

    render(
      <>
        <OrgShareModal />
        <OrgSharePreviewModal />
      </>
    );

    await waitFor(() => {
      expect(mockCc.listOrgShares).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId("create-org-share-btn"));
    await waitFor(() => {
      expect(mockCc.createOrgShare).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("created-org-share-banner")).toBeTruthy();
    });

    // 预览只读快照
    await act(async () => {
      await useHarnessStore.getState().openSharedPreview("shr-ui-1");
    });
    await waitFor(() => {
      expect(screen.getByTestId("org-share-preview-content")).toBeTruthy();
      expect(screen.getByText("已完成检查，状态正常。")).toBeTruthy();
    });

    // 跨组织拒绝错误提示渲染
    await act(async () => {
      await useHarnessStore.getState().openSharedPreview("shr-denied");
    });
    await waitFor(() => {
      expect(screen.getByTestId("org-share-preview-error")).toBeTruthy();
      expect(screen.getByText("仅同组织成员可访问此只读分享。")).toBeTruthy();
    });
  });

  it("configures remote MCP OAuth 2.0 metadata without leaking clientSecret locally and executes authorize/refresh/revoke", async () => {
    const now = new Date().toISOString();
    const upsertSpy = vi.fn(async (_server: unknown) => {});
    const mockCc = {
      getAccessToken: () => "tok-oauth",
      listMcpOAuthConnections: vi.fn(async () => []),
      startMcpOAuth: vi.fn(async () => ({
        state: "state_pkce_ui_1234",
        authorizeUrl: "https://auth.example.com/oauth/authorize?state=state_pkce_ui_1234",
        expiresAt: now,
        connection: {
          id: "mcpoa-1",
          orgId: "org-1",
          userId: "u-1",
          mcpServerId: "mcp-notion",
          serverName: "Notion MCP",
          serverUrl: "https://mcp.example.com/mcp",
          authorizationUrl: "https://auth.example.com/oauth/authorize",
          tokenUrl: "https://auth.example.com/oauth/token",
          clientId: "notion-client",
          hasClientSecret: true,
          scopes: ["read"],
          tokenType: "Bearer",
          tokenMasked: null,
          hasAccessToken: false,
          hasRefreshToken: false,
          expiresAt: null,
          status: "pending" as const,
          lastError: null,
          createdAt: now,
          updatedAt: now
        }
      })),
      completeMcpOAuthCallback: vi.fn(async () => ({
        id: "mcpoa-1",
        orgId: "org-1",
        userId: "u-1",
        mcpServerId: "mcp-notion",
        serverName: "Notion MCP",
        serverUrl: "https://mcp.example.com/mcp",
        authorizationUrl: "https://auth.example.com/oauth/authorize",
        tokenUrl: "https://auth.example.com/oauth/token",
        clientId: "notion-client",
        hasClientSecret: true,
        scopes: ["read"],
        tokenType: "Bearer",
        tokenMasked: "mcp_****abcd",
        hasAccessToken: true,
        hasRefreshToken: true,
        expiresAt: now,
        status: "connected" as const,
        lastError: null,
        createdAt: now,
        updatedAt: now
      })),
      refreshMcpOAuthConnection: vi.fn(async () => ({
        id: "mcpoa-1",
        orgId: "org-1",
        userId: "u-1",
        mcpServerId: "mcp-notion",
        serverName: "Notion MCP",
        serverUrl: "https://mcp.example.com/mcp",
        authorizationUrl: "https://auth.example.com/oauth/authorize",
        tokenUrl: "https://auth.example.com/oauth/token",
        clientId: "notion-client",
        hasClientSecret: true,
        scopes: ["read"],
        tokenType: "Bearer",
        tokenMasked: "mcp_****wxyz",
        hasAccessToken: true,
        hasRefreshToken: true,
        expiresAt: now,
        status: "connected" as const,
        lastError: null,
        createdAt: now,
        updatedAt: now
      })),
      revokeMcpOAuthConnection: vi.fn(async () => ({ revoked: true }))
    };

    const existingServer = {
      id: "mcp-notion",
      name: "Notion MCP",
      transport: "streamable_http" as const,
      url: "https://mcp.example.com/mcp",
      enabled: true,
      toolCount: 3,
      oauth: {
        enabled: true,
        authorizationUrl: "https://auth.example.com/oauth/authorize",
        tokenUrl: "https://auth.example.com/oauth/token",
        clientId: "notion-client",
        scopes: ["read"]
      }
    };

    useHarnessStore.setState({
      authStatus: "authenticated",
      controlCenterUrl: "http://127.0.0.1:17721",
      controlCenterClient: mockCc as never,
      upsertMcpServer: upsertSpy as never,
      settings: {
        mcpServers: [existingServer]
      } as unknown as HarnessSettings
    });

    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    try {
      render(<SettingsMcpSection modalOpen={true} />);

      // 发起 OAuth 2.0 授权并显示备用授权码录入框
      fireEvent.click(screen.getByTestId("mcp-oauth-authorize-mcp-notion"));
      await waitFor(() => {
        expect(mockCc.startMcpOAuth).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId("mcp-oauth-manual-code-mcp-notion")).toBeTruthy();
      });

      // 提交备用授权码完成回调绑定
      fireEvent.change(screen.getByTestId("mcp-oauth-manual-code-mcp-notion"), {
        target: { value: "cb_code_777" }
      });
      fireEvent.click(screen.getByTestId("mcp-oauth-manual-submit-mcp-notion"));
      await waitFor(() => {
        expect(mockCc.completeMcpOAuthCallback).toHaveBeenCalledWith({
          state: "state_pkce_ui_1234",
          code: "cb_code_777"
        });
        expect(screen.getByTestId("mcp-oauth-status-mcp-notion").textContent).toContain("已授权");
      });

      // 刷新与撤销
      fireEvent.click(screen.getByTestId("mcp-oauth-refresh-mcp-notion"));
      await waitFor(() => {
        expect(mockCc.refreshMcpOAuthConnection).toHaveBeenCalledWith("mcp-notion");
      });

      fireEvent.click(screen.getByTestId("mcp-oauth-revoke-mcp-notion"));
      await waitFor(() => {
        expect(mockCc.revokeMcpOAuthConnection).toHaveBeenCalledWith("mcp-notion");
        expect(screen.getByTestId("mcp-oauth-status-mcp-notion").textContent).toContain("已撤销");
      });

      // 表单新增远程 MCP + OAuth：填写 Client Secret 时，save payload 中严禁携带 clientSecret
      fireEvent.click(screen.getByRole("button", { name: "添加连接器" }));
      fireEvent.change(screen.getByLabelText("MCP 连接器名称"), {
        target: { value: "Linear Remote" }
      });
      selectCustomSelectOption(screen.getByLabelText("MCP 传输方式"), "streamable_http");
      fireEvent.change(screen.getByLabelText("MCP 服务器 URL"), {
        target: { value: "https://mcp.linear.app/mcp" }
      });
      fireEvent.click(screen.getByTestId("mcp-oauth-enabled-toggle"));
      fireEvent.change(screen.getByTestId("mcp-oauth-auth-url"), {
        target: { value: "https://linear.app/oauth/authorize" }
      });
      fireEvent.change(screen.getByTestId("mcp-oauth-token-url"), {
        target: { value: "https://api.linear.app/oauth/token" }
      });
      fireEvent.change(screen.getByTestId("mcp-oauth-client-id"), {
        target: { value: "linear-client-1" }
      });
      fireEvent.change(screen.getByTestId("mcp-oauth-client-secret"), {
        target: { value: "linear_secret_must_not_persist_locally" }
      });
      fireEvent.click(screen.getByRole("button", { name: "保存连接器" }));

      await waitFor(() => {
        expect(upsertSpy).toHaveBeenCalledTimes(1);
      });
      const savedArg = upsertSpy.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
      expect(JSON.stringify(savedArg)).not.toContain("linear_secret_must_not_persist_locally");
    } finally {
      openSpy.mockRestore();
    }
  });

  it("keeps 30d Org usage badge single-line, aligns Context Compaction header actions, and shows denied notification recovery hint (#117)", () => {
    useHarnessStore.setState({
      authStatus: "authenticated",
      controlCenterUrl: "http://127.0.0.1:17721",
      myUsageDashboard: {
        range: "30d",
        from: "2026-10-29",
        to: "2026-11-28",
        totals: {
          requests: 3,
          inputTokens: 1200,
          outputTokens: 300,
          totalTokens: 1500,
          costUsd: 0.12,
          orgTokens: 1500,
          orgCostUsd: 0.12,
          personalByokTokens: 0,
          personalByokCostUsd: 0
        },
        byUser: [],
        byModel: [],
        byWorkspace: [],
        byDay: []
      }
    });

    const { unmount } = render(<ControlCenterProvidersSection />);
    const usagePill = screen.getByTestId("providers-org-usage-pill");
    expect(usagePill.className).toContain("shrink-0");
    expect(usagePill.className).toContain("whitespace-nowrap");
    const headerRow = usagePill.parentElement as HTMLElement;
    expect(headerRow.className).toContain("gap-3");
    const leftBlock = headerRow.firstElementChild as HTMLElement;
    expect(leftBlock.className).toContain("min-w-0");
    expect(leftBlock.className).toContain("flex-1");
    unmount();

    useHarnessStore.setState({
      settingsModalOpen: true,
      settings: {
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: []
      } as unknown as HarnessSettings
    });
    const settingsView = render(<SettingsModal />);
    fireEvent.click(screen.getByTestId("settings-nav-session"));
    const compactionSection = screen.getByTestId("settings-compaction-section");
    const compactionHeader = compactionSection.firstElementChild as HTMLElement;
    expect(compactionHeader.firstElementChild?.className).toContain("min-w-0");
    expect(compactionHeader.firstElementChild?.className).toContain("flex-1");
    expect(compactionHeader.lastElementChild?.className).toContain("shrink-0");
    settingsView.unmount();

    const originalNotification = (globalThis as { Notification?: unknown }).Notification;
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      value: { permission: "denied", requestPermission: vi.fn(async () => "denied") }
    });
    try {
      useHarnessStore.setState({
        platformBridge: createBrowserPlatformBridge(),
        notificationsEnabled: true
      });
      render(<AppearancePreferencesSection />);

      const badge = screen.getByTestId("browser-notification-permission-badge");
      expect(badge.getAttribute("data-permission-state")).toBe("denied");
      expect(badge.classList).toContain("bg-status-warn-bg");
      expect(badge.classList).toContain("text-status-warn-fg");
      expect(badge.style.backgroundColor).toBe("");

      const toggle = screen.getByTestId("setting-notifications-toggle");
      expect(toggle.classList).toContain("bg-warn");
      expect(toggle.style.backgroundColor).toBe("");

      const hint = screen.getByTestId("browser-notification-denied-hint");
      expect(hint.textContent).toContain("站点权限");
      expect(hint.textContent).toContain("允许");

      fireEvent.click(toggle);
      expect(screen.queryByTestId("browser-notification-denied-hint")).toBeNull();
    } finally {
      window.localStorage.removeItem("tracking-harness.notifications.enabled");
      if (originalNotification === undefined) {
        delete (globalThis as { Notification?: unknown }).Notification;
      } else {
        Object.defineProperty(globalThis, "Notification", {
          configurable: true,
          value: originalNotification
        });
      }
    }
  });

  it("defines every CSS custom property referenced across packages/ui/src/components in tokens.css (#155)", () => {
    const tokensPath = path.resolve(__dirname, "../styles/tokens.css");
    const componentsDir = path.resolve(__dirname, "../components");
    const tokensCss = fs.readFileSync(tokensPath, "utf8");
    const definedVars = new Set(
      [...tokensCss.matchAll(/--[a-z0-9-]+(?=\s*:)/gi)].map((match) => match[0])
    );

    const collectFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectFiles(fullPath));
        } else if (/\.(tsx?|css)$/.test(entry.name)) {
          files.push(fullPath);
        }
      }
      return files;
    };

    const missingRefs: string[] = [];
    for (const file of collectFiles(componentsDir)) {
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        for (const match of line.matchAll(/var\((--[a-z0-9-]+)/gi)) {
          const varName = match[1];
          if (varName && !definedVars.has(varName)) {
            missingRefs.push(`${path.relative(componentsDir, file)}:${idx + 1}:${varName}`);
          }
        }
      });
    }

    expect(missingRefs).toEqual([]);
  });

  it("renders ArtifactsPane header as single-row h-11 without wrapping and renders high-contrast OrgShareModal controls (#155)", async () => {
    const now = new Date().toISOString();
    const mockCc = {
      getAccessToken: () => "tok-155",
      listOrgShares: vi.fn(async () => []),
      createOrgShare: vi.fn(),
      getOrgShare: vi.fn(),
      revokeOrgShare: vi.fn()
    };
    const sampleArtifact: ArtifactRecord = {
      artifactId: "art-155",
      title: "Architecture Summary",
      kind: "markdown",
      content: "# System Overview\n\nUsing `harness-core`.",
      version: 1,
      createdAt: now
    };

    useHarnessStore.setState({
      authStatus: "authenticated",
      controlCenterClient: mockCc as never,
      artifacts: [sampleArtifact],
      activeArtifactId: "art-155",
      sessions: [
        {
          id: "sess-155",
          title: "架构评审",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/workspace",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-155",
      shareModalOpen: true,
      shareModalKind: "artifact",
      shareTargetArtifactId: "art-155"
    });

    render(
      <>
        <ArtifactsPane />
        <OrgShareModal />
      </>
    );

    const artifactPane = screen.getByLabelText("产物预览");
    expect(artifactPane.className).toContain("@container");

    const artifactHeader = screen.getByTestId("artifact-pane-header");
    expect(artifactHeader.className).toContain("h-11");
    expect(artifactHeader.className).toContain("flex-nowrap");
    expect(artifactHeader.className).not.toContain("flex-wrap");

    const titleEl = screen.getByTestId("artifact-header-title");
    expect(titleEl.parentElement?.className).toContain("min-w-0");
    expect(titleEl.parentElement?.className).toContain("flex-1");
    expect(titleEl.parentElement?.className).not.toContain("min-w-[min(100%,220px)]");
    expect(titleEl.className).toContain("min-w-0");
    expect(titleEl.className).toContain("flex-1");
    expect(titleEl.className).toContain("truncate");
    expect(screen.getByTestId("artifact-share-btn")).toBeTruthy();

    await waitFor(() => {
      expect(mockCc.listOrgShares).toHaveBeenCalledTimes(1);
    });

    const titleInput = screen.getByTestId("org-share-title-input") as HTMLInputElement;
    const expirySelect = screen.getByLabelText("分享有效期") as HTMLSelectElement;
    const createBtn = screen.getByTestId("create-org-share-btn") as HTMLButtonElement;

    expect(titleInput.classList).toContain("border-strong");
    expect(titleInput.style.borderColor).toBe("");
    expect(expirySelect.classList).toContain("border-strong");
    expect(expirySelect.style.borderColor).toBe("");
    expect(createBtn.classList).toContain("bg-accent");
    expect(createBtn.classList).toContain("text-on-solid");
    expect(createBtn.style.color).toBe("");
  });

  it("configures auto-archive policy with validation and reset defaults (#107)", async () => {
    let currentSettings: HarnessSettings = {
      activeModelId: "",
      providers: [],
      models: [],
      mcpServers: [],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      permissionMode: "auto",
      toolPermissionRules: { allow: [], ask: [], deny: [] },
      systemInstructions: "",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      gateways: [
        {
          id: "local",
          label: "本机",
          type: "local-daemon",
          accountName: "forev",
          url: "http://127.0.0.1:14310"
        }
      ],
      activeGatewayId: "local",
      autoArchivePolicy: { enabled: false, inactiveDays: 30, skipPinned: true }
    };
    const mockClient = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "settings.update") {
          currentSettings = {
            ...currentSettings,
            autoArchivePolicy: {
              ...currentSettings.autoArchivePolicy!,
              ...((params?.autoArchivePolicy as Record<string, unknown>) ?? {})
            }
          };
          return currentSettings;
        }
        if (method === "session.list") return [];
        if (method === "workspace.env") {
          return { activeRoot: "/workspace", roots: ["/workspace"], platform: "linux", shell: "sh", isGitRepo: false };
        }
        if (method === "context.snapshot") return null;
        return {};
      })
    };

    useHarnessStore.setState({
      client: mockClient as never,
      settings: currentSettings,
      settingsModalOpen: true,
      settingsFocusSection: null
    });

    render(<SettingsModal />);
    fireEvent.click(screen.getByTestId("settings-nav-session"));

    const daysInput = screen.getByTestId("auto-archive-days-input") as HTMLInputElement;
    const enabledToggle = screen.getByTestId("auto-archive-enabled-toggle") as HTMLInputElement;
    const skipPinnedCheckbox = screen.getByTestId("auto-archive-skip-pinned-checkbox") as HTMLInputElement;
    const saveBtn = screen.getByTestId("save-auto-archive-btn") as HTMLButtonElement;
    const resetBtn = screen.getByTestId("reset-auto-archive-btn") as HTMLButtonElement;

    expect(resetBtn.textContent).toBe("恢复默认归档");

    fireEvent.change(daysInput, { target: { value: "0" } });
    expect(screen.getByTestId("auto-archive-days-error")).toBeTruthy();
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(daysInput, { target: { value: "14" } });
    expect(screen.queryByTestId("auto-archive-days-error")).toBeNull();
    fireEvent.click(enabledToggle);
    fireEvent.click(skipPinnedCheckbox);
    expect(saveBtn.disabled).toBe(false);

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(mockClient.call).toHaveBeenCalledWith("settings.update", {
        autoArchivePolicy: { enabled: true, inactiveDays: 14, skipPinned: false }
      });
    });
    expect(screen.getByTestId("auto-archive-feedback").textContent).toContain("14 天");

    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(mockClient.call).toHaveBeenCalledWith("settings.update", {
        autoArchivePolicy: { enabled: false, inactiveDays: 30, skipPinned: true }
      });
    });
  });

  it("exports sessions in Markdown/JSON and enforces ephemeral session compliance isolation (#107)", async () => {
    const now = new Date().toISOString();
    const regSession: SessionSummary = {
      id: "sess-reg-107",
      title: "普通持久化会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const ephSession: SessionSummary = {
      id: "sess-eph-107",
      title: "机密临时会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      isEphemeral: true,
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };

    const origInit = useHarnessStore.getState().init;
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-export");
    URL.revokeObjectURL = vi.fn();

    const mockClient = {
      getBaseUrl: () => "http://127.0.0.1:14310",
      subscribe: () => () => {},
      sendKeepaliveRpc: vi.fn(),
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "session.create") return ephSession;
        if (method === "session.get") {
          return {
            session: params?.sessionId === ephSession.id ? ephSession : regSession,
            events: [],
            artifacts: [],
            diffs: [],
            todos: []
          };
        }
        if (method === "session.export") {
          const fmt = params?.format === "json" ? "json" : "markdown";
          return {
            format: fmt,
            fileName: fmt === "json" ? "export.json" : "export.md",
            mimeType: fmt === "json" ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8",
            content: fmt === "json" ? '{"schemaVersion":1}' : "# 中文导出",
            exportedAt: now
          };
        }
        if (method === "session.delete") return { deleted: true, wasEphemeral: true };
        if (method === "session.send") return { runId: "run-eph" };
        if (method === "session.list") return [regSession];
        if (method === "workspace.env") {
          return { activeRoot: "/workspace", roots: ["/workspace"], platform: "linux", shell: "sh", isGitRepo: false };
        }
        if (method === "context.snapshot") return null;
        return {};
      })
    };

    try {
      useHarnessStore.setState({
        client: mockClient as never,
        init: vi.fn(async () => {}),
        connected: true,
        authStatus: "authenticated",
        sessions: [regSession],
        activeSessionId: regSession.id,
        activeEphemeralSession: null,
        pendingSessionIsEphemeral: false
      });

      await useHarnessStore.getState().createNewSession({ isEphemeral: true });
      expect(useHarnessStore.getState().pendingSessionIsEphemeral).toBe(true);

      useHarnessStore.getState().openShareModal("session");
      expect(useHarnessStore.getState().shareModalOpen).toBe(false);
      expect(useHarnessStore.getState().toastMessage?.text).toContain("临时会话禁止组织内分享");

      await useHarnessStore.getState().sendMessage("机密查询内容");
      expect(useHarnessStore.getState().activeSessionId).toBe(ephSession.id);
      expect(useHarnessStore.getState().activeEphemeralSession?.id).toBe(ephSession.id);
      expect(useHarnessStore.getState().sessions.some((s) => s.id === ephSession.id)).toBe(false);

      const storedPrefsRaw = globalThis.localStorage?.getItem("tracking-harness:ui-prefs") ?? "{}";
      expect(storedPrefsRaw).not.toContain(ephSession.id);

      const jsonRes = await useHarnessStore.getState().exportSession(ephSession.id, "json");
      expect(jsonRes?.format).toBe("json");

      const bridge = createBrowserPlatformBridge();
      render(
        <ContextMenuProvider>
          <WorkbenchLayout platformBridge={{ ...bridge, requireControlCenterAuth: false }} />
        </ContextMenuProvider>
      );

      expect(screen.getByTestId("ephemeral-session-badge")).toBeTruthy();
      expect(screen.queryByTestId("header-share-session-btn")).toBeNull();
      expect(document.querySelectorAll(`[data-session-id="${ephSession.id}"]`)).toHaveLength(0);

      fireEvent.click(screen.getByTestId("workbench-export-btn"));
      expect(screen.getByTestId("workbench-export-menu")).toBeTruthy();
      fireEvent.click(screen.getByTestId("export-session-markdown-btn"));
      await waitFor(() => {
        expect(mockClient.call).toHaveBeenCalledWith("session.export", {
          sessionId: ephSession.id,
          format: "markdown"
        });
      });

      fireEvent.click(screen.getByTestId("close-ephemeral-session-btn"));
      await waitFor(() => {
        expect(mockClient.call).toHaveBeenCalledWith("session.delete", {
          sessionId: ephSession.id
        });
      });
    } finally {
      useHarnessStore.setState({ init: origInit });
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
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
    const regularSession: SessionSummary = {
      id: "sess-reg-footer",
      title: "普通已有会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "D:/work/tracking_harness",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.mount") {
        return params?.rootPath === "D:/work/chatd-v13" ? otherEnv : repoEnv;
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
      pendingSessionUseWorktree: false,
      pendingSessionIsEphemeral: false,
      sessions: [regularSession],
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

    // 1. 底栏不再展示 Enter ↵ 文案，而是展示当前工作目录按钮与 Worktree 开关
    expect(screen.queryByTestId("composer-send-shortcut-hint")).toBeNull();
    const wsBtn = screen.getByTestId("composer-workspace-btn");
    expect(wsBtn.textContent).toContain("tracking_harness");
    expect(wsBtn.getAttribute("title")).toContain("D:/work/tracking_harness");
    expect(screen.getByTestId("composer-worktree-toggle")).toBeTruthy();

    // 2. 点击工作目录按钮弹出菜单：支持搜索最近文件夹并切换目录
    fireEvent.click(wsBtn);
    const popover = await screen.findByTestId("composer-workspace-popover");
    expect(within(popover).getAllByTestId("workspace-recent-folder-item").length).toBeGreaterThanOrEqual(2);

    const searchInput = within(popover).getByTestId("workspace-folder-search-input");
    fireEvent.change(searchInput, { target: { value: "chatd" } });
    const filteredItems = within(popover).getAllByTestId("workspace-recent-folder-item");
    expect(filteredItems).toHaveLength(1);
    expect(filteredItems[0]!.textContent).toContain("chatd-v13");

    // 3. Git 分支级联菜单：先清空搜索后打开分支子菜单并切换分支
    fireEvent.change(searchInput, { target: { value: "" } });
    const branchTrigger = within(popover).getByTestId("workspace-branch-trigger");
    expect(branchTrigger.textContent).toContain("main");
    fireEvent.click(branchTrigger);

    const branchSubMenu = await screen.findByTestId("composer-branch-submenu");
    await waitFor(() => {
      expect(within(branchSubMenu).getAllByTestId("workspace-branch-option")).toHaveLength(2);
    });
    const featOption = within(branchSubMenu)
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

    // 4. 切换至非 Git 目录后，隐藏分支菜单项与 Worktree 开关，并持久化最近目录
    fireEvent.click(screen.getByTestId("composer-workspace-btn"));
    const popover2 = await screen.findByTestId("composer-workspace-popover");
    const chatdItem = within(popover2)
      .getAllByTestId("workspace-recent-folder-item")
      .find((el) => el.getAttribute("data-folder-path") === "D:/work/chatd-v13");
    await act(async () => {
      fireEvent.click(chatdItem!);
    });
    expect(call).toHaveBeenCalledWith("workspace.mount", { rootPath: "D:/work/chatd-v13" });
    expect(screen.getByTestId("composer-workspace-btn").textContent).toContain("chatd-v13");
    expect(screen.queryByTestId("composer-worktree-toggle")).toBeNull();
    const persistedPrefs = JSON.parse(localStorage.getItem("tracking-harness:ui-prefs") ?? "{}") as {
      recentWorkspaceRoots?: string[];
    };
    expect(persistedPrefs.recentWorkspaceRoots?.[0]).toBe("D:/work/chatd-v13");

    // 点击「打开文件夹...」调用 platformBridge.pickFolder
    fireEvent.click(screen.getByTestId("composer-workspace-btn"));
    const popover3 = await screen.findByTestId("composer-workspace-popover");
    expect(within(popover3).queryByTestId("workspace-branch-trigger")).toBeNull();
    await act(async () => {
      fireEvent.click(within(popover3).getByTestId("workspace-open-folder-btn"));
    });
    expect(pickFolderMock).toHaveBeenCalledTimes(1);

    // 5. 选中已有普通会话后隐藏 Worktree 开关
    await act(async () => {
      await useHarnessStore.getState().selectSession(regularSession.id, true);
    });
    expect(screen.queryByTestId("composer-worktree-toggle")).toBeNull();
  });

  it("本地对话模式下带 Worktree 会话切目录后同步更新会话根目录与底栏显示，且次要刷新异常不误报挂载失败", async () => {
    const now = "2026-11-30T08:00:00.000Z";
    const wtSession: SessionSummary = {
      id: "sess-local-wt",
      title: "本地 Worktree 会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "D:/work/worktrees/wt-1",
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
      if (method === "workspace.mount") {
        expect(params).toEqual({ sessionId: wtSession.id, rootPath: "D:/work/picked-folder" });
        return nextEnv;
      }
      if (method === "workspace.tree") {
        throw new Error("Tree load timeout");
      }
      if (method === "skills.list") {
        throw new Error("Skills list unavailable");
      }
      if (method === "memories.list") return [];
      if (method === "workspace.contextPreview") return null;
      if (method === "session.get") {
        return {
          session: { ...wtSession, workspaceRoot: "D:/work/picked-folder", worktree: undefined },
          events: [],
          artifacts: [],
          diffs: [],
          todos: [],
          environment: nextEnv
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
      connected: false,
      executionMode: "local-daemon",
      sessions: [wtSession],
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

    const pickFolderMock = vi.fn(async () => "D:/work/picked-folder");
    const bridge = createBrowserPlatformBridge({
      isDesktop: true,
      runtimeMode: "local-daemon",
      platform: "windows"
    });
    render(<WorkbenchLayout platformBridge={{ ...bridge, pickFolder: pickFolderMock }} />);

    // 初始展示原 Worktree 主仓库名
    expect(screen.getByTestId("composer-workspace-btn").textContent).toContain("repo-alpha");

    // 点击工作目录 -> 打开文件夹...
    fireEvent.click(screen.getByTestId("composer-workspace-btn"));
    const popover = await screen.findByTestId("composer-workspace-popover");
    await act(async () => {
      fireEvent.click(within(popover).getByTestId("workspace-open-folder-btn"));
    });

    await waitFor(() => {
      expect(screen.getByTestId("composer-workspace-btn").textContent).toContain("picked-folder");
    });
    const updatedSession = useHarnessStore
      .getState()
      .sessions.find((s) => s.id === wtSession.id);
    expect(updatedSession?.workspaceRoot).toBe("D:/work/picked-folder");
    expect(updatedSession?.worktree).toBeUndefined();
    expect(useHarnessStore.getState().connected).toBe(true);
    expect(useHarnessStore.getState().toastMessage?.text).toContain("已挂载文件夹");
    expect(call).toHaveBeenCalledWith("workspace.tree", {
      sessionId: wtSession.id,
      maxDepth: 3
    });
  });

  it("任务运行中点击打开文件夹不触发 pickFolder 并给出中文提示", async () => {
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
    fireEvent.click(within(popover).getByTestId("workspace-open-folder-btn"));

    expect(pickFolderMock).not.toHaveBeenCalled();
    expect(useHarnessStore.getState().toastMessage?.text).toContain("任务运行中暂不支持切换工作目录");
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

    // 3. 工具启动首帧空参数 -> tool.updated 增量补全文件路径：仍在同一行动态刷新目标文件名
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
    expect(screen.getByTestId("agent-activity-step-count").textContent).toBe("0/1 步");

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

    // 4. 工具完成 + 过渡正文 + 第二段工具执行 + 最终正文：呈现交错时间线且每段过程仅占单行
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
    expect(within(barsDuringStep2[0]!).getByTestId("agent-activity-label").textContent).toContain(
      "已思考 2.0s · 调用了 1 个工具"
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

    // 整轮对话仍然只有 1 条助手消息气泡，内部包含 2 条单行过程栏 + 2 段正文
    expect(container.querySelectorAll('[data-message-role="assistant"]')).toHaveLength(1);
    expect(screen.getByText("所有测试均已通过。")).toBeTruthy();

    // 5. 点击第一条单行过程栏展开有界滚动抽屉（max-h-72 + slim-scroll），查看完整思考与工具胶囊
    const firstToggle = screen.getAllByTestId("agent-activity-toggle")[0]!;
    fireEvent.click(firstToggle);
    const drawer = screen.getByTestId("agent-activity-drawer");
    expect(drawer.className).toContain("max-h-72");
    expect(drawer.className).toContain("slim-scroll");
    expect(screen.getByTestId("agent-reasoning-content").textContent).toContain(
      "第一步：检查协议层事件定义"
    );
    expect(container.querySelector('[data-tool-call-id="tc-edit-1"]')).toBeTruthy();

    // 6. 切换至摘要（summary）密度隐藏常规过程栏但保留正文；切换至详细（verbose）密度自动展开全部抽屉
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

      // 紧凑态顶栏仅直显 5 个按钮（预览/代码/复制/更多/关闭），分享等收纳进菜单
      expect(header.querySelectorAll("button")).toHaveLength(5);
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

      // 恢复宽态（>= 360px）后收回菜单并恢复直显全部图标按钮
      act(() => {
        resizeCallback?.(
          [{ target: observedTarget!, contentRect: { width: 384 } } as ResizeObserverEntry],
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
          permissionMode: "code",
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

    const summary = screen.getByTestId("environment-git-summary");
    expect(summary.className).toContain("flex");
    expect(summary.className).toContain("min-w-0");

    const branchEl = screen.getByTestId("environment-git-branch");
    expect(branchEl.textContent).toBe(`git:${longBranch}`);
    expect(branchEl.getAttribute("title")).toBe(`git:${longBranch}`);
    expect(branchEl.className).toContain("min-w-0");
    expect(branchEl.className).toContain("truncate");

    const dirtyEl = screen.getByTestId("environment-git-dirty-count");
    expect(dirtyEl.textContent).toBe("(1 项变更)");
    expect(dirtyEl.className).toContain("shrink-0");
    expect(dirtyEl.className).toContain("whitespace-nowrap");

    const wtBranchEl = screen.getByTestId("environment-worktree-branch");
    expect(wtBranchEl.className).toContain("min-w-0");
    expect(wtBranchEl.className).toContain("truncate");
    const wtPathEl = screen.getByTestId("environment-worktree-path");
    expect(wtPathEl.className).toContain("min-w-0");
    expect(wtPathEl.className).toContain("truncate");
  });
});

describe("沙箱人工接管自动展示、无 VNC 退路、桌面接手与交还/取消流程 (#166)", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    globalThis.ResizeObserver = class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    useHarnessStore.setState({
      pendingInterrupt: null,
      activeSessionId: null,
      activeSessionStatus: "idle",
      activeEvents: [],
      messages: [],
      lastSeenSeq: 0,
      interruptSubmitting: false,
      interruptError: null,
      openPanels: [],
      activeArtifactId: null,
      artifacts: [],
      environment: null,
      browserPaneMode: "preview",
      takeoverSurface: "browser",
      browserAutoOpenedForTakeover: false,
      desktopVncUrl: null,
      desktopVncConnecting: false,
      desktopVncError: null
    });
  });

  it("收到 takeover.requested 时即使浏览器面板关闭且正在预览产物，也会自动弹出接管画面并收起重开交还后自动收起", async () => {
    const call = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
      if (method === "session.resumeTakeover") {
        return { resumed: true };
      }
      return {};
    });

    const now = new Date().toISOString();
    const baseSession: SessionSummary = {
      id: "sess-takeover-auto",
      title: "Takeover Session",
      status: "running",
      permissionMode: "auto",
      workspaceRoot: "/tmp/ws-takeover",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      sessions: [baseSession],
      activeSessionId: baseSession.id,
      activeSessionStatus: "running",
      activeEvents: [],
      messages: [],
      lastSeenSeq: 0,
      openPanels: [],
      artifacts: [
        {
          artifactId: "art-takeover-1",
          title: "Prev Artifact",
          kind: "markdown",
          version: 1,
          content: "# Demo",
          createdAt: new Date().toISOString()
        }
      ],
      activeArtifactId: "art-takeover-1"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 初始展示产物面板，未打开内置浏览器
    expect(screen.getByLabelText("产物预览")).toBeTruthy();
    expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();

    // 推送实时 takeover.requested 事件：自动关闭互斥产物槽位并展开接管画面
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: baseSession.id,
        runId: "run-takeover-1",
        seq: 1,
        timestamp: new Date().toISOString(),
        event: {
          type: "session.status",
          status: "awaiting_takeover",
          reason: "Captcha detected"
        }
      });
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: baseSession.id,
        runId: "run-takeover-1",
        seq: 2,
        timestamp: new Date().toISOString(),
        event: {
          type: "takeover.requested",
          interruptId: "int-takeover-auto-1",
          reason: "captcha",
          target: "browser",
          url: "https://portal.example.com/verify",
          message: "请完成验证码校验后交还 Agent。"
        }
      });
    });

    const pane = await screen.findByTestId("browser-takeover-pane");
    expect(pane.getAttribute("data-takeover-active")).toBe("true");
    expect(screen.getByTestId("takeover-reason-badge").textContent).toBe("验证码");
    expect(screen.getByTestId("takeover-target-url").textContent).toBe(
      "https://portal.example.com/verify"
    );
    expect(screen.getByTestId("takeover-message").textContent).toContain("请完成验证码校验");
    expect(screen.getByTestId("takeover-cancel-btn").textContent).toContain("取消接管");
    expect(screen.getByTestId("takeover-complete-btn").textContent).toContain("我已完成，交还 Agent");
    expect(screen.queryByText("完成操作后请交还控制权；关闭面板不会结束当前接管。")).toBeNull();

    // 仅点击右上角收起面板，绝不能触发 session.resumeTakeover，且不弹收起旁白
    fireEvent.click(screen.getByTestId("takeover-close-pane-btn"));
    expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
    expect(screen.queryByText("接管画面已收起，会话仍在等待人工接管")).toBeNull();
    expect(useHarnessStore.getState().toastMessage?.text ?? "").not.toContain("接管画面已收起");
    expect(call).not.toHaveBeenCalledWith("session.resumeTakeover", expect.anything());
    expect(useHarnessStore.getState().pendingInterrupt?.kind).toBe("takeover");
    expect(useHarnessStore.getState().browserAutoOpenedForTakeover).toBe(true);

    // 通过 Composer 引导条上的快捷入口重新打开接管画面
    fireEvent.click(screen.getByTestId("composer-reopen-takeover-btn"));
    expect(screen.getByTestId("browser-takeover-pane")).toBeTruthy();
    expect(useHarnessStore.getState().browserAutoOpenedForTakeover).toBe(true);

    // 点击「我已完成，交还 Agent」发出 resumed，并自动收起面板
    fireEvent.click(screen.getByTestId("takeover-complete-btn"));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.resumeTakeover", {
        sessionId: baseSession.id,
        interruptId: "int-takeover-auto-1",
        resolution: "resumed"
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
    });
    expect(useHarnessStore.getState().browserAutoOpenedForTakeover).toBe(false);
  });

  it("无 vncUrl 时展示截图与中文下一步说明且不回退空态，并支持桌面接手入口与取消接管", async () => {
    const renderTakeoverViewport = vi.fn(({ vncUrl }: { vncUrl: string }) => (
      <div data-testid="mock-desktop-vnc">{vncUrl}</div>
    ));
    const createWsTicket = vi.fn(async () => ({ ticket: "vnc-ticket-166" }));
    const call = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
      if (method === "session.resumeTakeover") {
        return { resumed: true };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as never,
      controlCenterClient: {
        getAccessToken: () => "cc-access-token",
        createWsTicket
      } as never,
      authStatus: "authenticated",
      activeWorkspaceId: "ws-sandbox-166",
      controlCenterUrl: "http://127.0.0.1:17721",
      activeSessionId: "sess-takeover-fallback",
      activeSessionStatus: "awaiting_takeover",
      openPanels: ["browser"],
      environment: {
        hostLabel: "Cloud Sandbox",
        mode: "sandbox",
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: true
      },
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-takeover-fallback",
        reason: "mfa",
        target: "browser",
        url: "https://sso.example.com/mfa",
        message: "请输入动态口令完成二次验证。",
        screenshotBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
      }
    });

    const bridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      renderTakeoverViewport
    });

    render(<BuiltInBrowserPane platformBridge={bridge} />);

    // 无 vncUrl 时不回退为普通预览空态，必须展示截图与简短原因（不包含教学式按钮重复文案）
    expect(screen.queryByTestId("browser-empty-state")).toBeNull();
    expect(screen.getByTestId("takeover-reason-badge").textContent).toBe("二次验证");
    expect(screen.getByTestId("takeover-fallback-view")).toBeTruthy();
    const guidanceText = screen.getByTestId("takeover-fallback-guidance").textContent ?? "";
    expect(guidanceText).toContain("二次验证");
    expect(guidanceText).not.toContain("请按以下步骤接管");
    expect(guidanceText).not.toContain("我已完成，交还 Agent");
    expect(guidanceText).not.toContain("取消接管");
    const shotImg = screen.getByTestId("takeover-screenshot") as HTMLImageElement;
    expect(shotImg.getAttribute("src")).toContain("data:image/png;base64,");

    // 切换到沙箱桌面选项卡并主动连接沙箱桌面 noVNC
    fireEvent.click(screen.getByTestId("takeover-surface-desktop"));
    expect(
      screen.getByTestId("browser-viewport-container").getAttribute("data-takeover-surface")
    ).toBe("desktop");
    fireEvent.click(screen.getByTestId("takeover-connect-desktop-btn"));
    await waitFor(() => {
      expect(createWsTicket).toHaveBeenCalledWith("vnc", undefined, "sess-takeover-fallback");
    });
    expect(await screen.findByTestId("mock-desktop-vnc")).toBeTruthy();
    expect(screen.getByTestId("mock-desktop-vnc").textContent).toContain("ticket=vnc-ticket-166");

    // 点击「取消接管」发出 aborted
    fireEvent.click(screen.getByTestId("takeover-cancel-btn"));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.resumeTakeover", {
        sessionId: "sess-takeover-fallback",
        interruptId: "int-takeover-fallback",
        resolution: "aborted"
      });
    });
  });

  it("非接管态下 RightInspector 不常驻接手沙箱桌面按钮，可从 BuiltInBrowserPane 沙箱桌面视图连接 noVNC (#206)", async () => {
    const createWsTicket = vi.fn(async () => ({ ticket: "desktop-only-ticket" }));
    const renderTakeoverViewport = vi.fn(({ vncUrl }: { vncUrl: string }) => (
      <div data-testid="desktop-mode-viewport">{vncUrl}</div>
    ));

    useHarnessStore.setState({
      authStatus: "authenticated",
      activeWorkspaceId: null,
      activeSessionId: "sess-desktop-entry",
      controlCenterUrl: "http://127.0.0.1:17721",
      controlCenterClient: {
        getAccessToken: () => "cc-token",
        createWsTicket
      } as never,
      openPanels: ["browser"],
      browserPaneMode: "preview",
      environment: {
        hostLabel: "Cloud Sandbox",
        mode: "sandbox",
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: true
      }
    });

    const bridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      renderTakeoverViewport
    });

    render(
      <div className="flex h-screen">
        <BuiltInBrowserPane platformBridge={bridge} />
        <RightInspector platformBridge={bridge} />
      </div>
    );

    // 非接管态下 RightInspector 不再常驻「接手沙箱桌面」或重复接管卡片
    expect(screen.queryByTestId("inspector-desktop-takeover-btn")).toBeNull();
    expect(screen.queryByTestId("inspector-takeover-alert")).toBeNull();
    expect(screen.queryByTestId("inspector-reopen-takeover-btn")).toBeNull();

    // 通过 BuiltInBrowserPane 顶部切换到沙箱桌面视图并连接 noVNC，空态不再渲染原理说明段
    fireEvent.click(screen.getByTestId("browser-mode-desktop-tab"));
    expect(useHarnessStore.getState().browserPaneMode).toBe("desktop");
    const desktopPanel = screen.getByTestId("sandbox-desktop-panel");
    expect(desktopPanel).toBeTruthy();
    expect(desktopPanel.textContent).not.toContain("需要人工操作沙箱内图形界面");

    fireEvent.click(screen.getByTestId("connect-sandbox-desktop-btn"));
    await waitFor(() => {
      expect(createWsTicket).toHaveBeenCalledWith("vnc", undefined, "sess-desktop-entry");
    });
    expect(screen.getByTestId("desktop-mode-viewport").textContent).toContain(
      "ticket=desktop-only-ticket"
    );
  });
});

describe("云端会话跨设备续用、深链与 Desktop 云端入口 (#169)", () => {
  const realClient = useHarnessStore.getState().client;
  const realControlCenterClient = useHarnessStore.getState().controlCenterClient;
  const realInit = useHarnessStore.getState().init;
  const realBootstrapControlCenter = useHarnessStore.getState().bootstrapControlCenter;
  const realSelectSession = useHarnessStore.getState().selectSession;
  const realRefreshControlCenterData = useHarnessStore.getState().refreshControlCenterData;
  const realSyncLocalDaemonRuntimeContext =
    useHarnessStore.getState().syncLocalDaemonRuntimeContext;

  const setTestBrowserUrl = (nextUrl: string) => {
    const win = window as unknown as { happyDOM?: { setURL?: (url: string) => void } };
    if (typeof win.happyDOM?.setURL === "function") {
      win.happyDOM.setURL(nextUrl);
      return;
    }
    window.history.replaceState({}, "", nextUrl);
  };

  const resetCloudTestState = () => {
    cleanup();
    window.localStorage.clear();
    setTestBrowserUrl("http://127.0.0.1:17723/");
    globalThis.fetch = REAL_FETCH;
    window.fetch = REAL_FETCH;
    useHarnessStore.setState({
      client: realClient,
      controlCenterClient: realControlCenterClient,
      platformBridge: null,
      authStatus: "checking",
      authError: null,
      executionMode: "cloud",
      switchingExecutionMode: false,
      deepLinkError: null,
      currentUser: null,
      activeOrg: null,
      orgRole: null,
      organizations: [],
      workspaces: [],
      activeWorkspaceId: null,
      sessions: [],
      activeSessionId: null,
      activeSessionStatus: "idle",
      messages: [],
      artifacts: [],
      todos: [],
      diffs: [],
      pendingInterrupt: null,
      connected: false,
      connectionError: null,
      environment: null,
      init: realInit,
      bootstrapControlCenter: realBootstrapControlCenter,
      selectSession: realSelectSession,
      refreshControlCenterData: realRefreshControlCenterData,
      syncLocalDaemonRuntimeContext: realSyncLocalDaemonRuntimeContext
    });
  };

  beforeEach(() => {
    resetCloudTestState();
  });

  afterEach(() => {
    resetCloudTestState();
    vi.restoreAllMocks();
  });

  function createSessionSummary(overrides: Partial<SessionSummary>): SessionSummary {
    const now = new Date().toISOString();
    return {
      id: "sess-default",
      title: "会话",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now,
      ...overrides
    };
  }

  function installCloudFetchRouter(params: {
    cloudUrl: string;
    localUrl?: string;
    workspaces: Array<{
      id: string;
      name: string;
      lastActiveSessionId?: string | null;
      sessions: SessionSummary[];
      details: Record<string, { detail: unknown }>;
    }>;
    deniedWorkspaceIds?: string[];
    deniedSessionIds?: string[];
    localSessions?: SessionSummary[];
    localDetails?: Record<string, { detail: unknown }>;
    onPreferencePatch?: (workspaceId: string, lastActiveSessionId: string | null) => void;
  }) {
    const localSessions = params.localSessions ?? [];
    const localDetails = params.localDetails ?? {};

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;

      if (url.startsWith(`${params.cloudUrl}/api/me/workspaces`) && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify(
            params.workspaces.map((ws) => ({
              id: ws.id,
              orgId: "org-1",
              ownerUserId: "user-1",
              name: ws.name,
              status: "active",
              sandboxStatus: "running",
              lastActiveSessionId: ws.lastActiveSessionId ?? null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }))
          ),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const prefMatch = url.match(/\/api\/me\/workspaces\/([^/]+)\/preferences$/);
      if (prefMatch && init?.method === "PATCH") {
        const wsId = decodeURIComponent(prefMatch[1]!);
        const body = JSON.parse(String(init.body || "{}")) as { lastActiveSessionId: string | null };
        const ws = params.workspaces.find((item) => item.id === wsId);
        if (!ws) {
          return new Response(JSON.stringify({ error: "工作区不存在" }), { status: 404 });
        }
        ws.lastActiveSessionId = body.lastActiveSessionId;
        params.onPreferencePatch?.(wsId, body.lastActiveSessionId);
        return new Response(
          JSON.stringify({
            id: ws.id,
            orgId: "org-1",
            ownerUserId: "user-1",
            name: ws.name,
            status: "active",
            sandboxStatus: "running",
            lastActiveSessionId: ws.lastActiveSessionId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.endsWith("/api/me/cloud-preferences")) {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body || "{}")) as { lastActiveSessionId: string | null };
          const targetWs = params.workspaces[0];
          if (targetWs) {
            targetWs.lastActiveSessionId = body.lastActiveSessionId;
          }
          params.onPreferencePatch?.(targetWs?.id ?? "cloud", body.lastActiveSessionId);
          return new Response(
            JSON.stringify({
              lastActiveSessionId: body.lastActiveSessionId,
              updatedAt: new Date().toISOString()
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        const activeId =
          params.workspaces.find((w) => w.lastActiveSessionId)?.lastActiveSessionId ?? null;
        return new Response(
          JSON.stringify({
            lastActiveSessionId: activeId,
            updatedAt: new Date().toISOString()
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.includes("/api/me/cloud-sessions/resolve")) {
        const parsedUrl = new URL(url);
        const targetSid = parsedUrl.searchParams.get("sessionId") ?? "";
        const targetWsId = parsedUrl.searchParams.get("workspaceId");
        if ((targetWsId && params.deniedWorkspaceIds?.includes(targetWsId)) || params.deniedSessionIds?.includes(targetSid)) {
          return new Response(JSON.stringify({ error: "会话不存在或当前账号无权访问。" }), {
            status: 403,
            headers: { "Content-Type": "application/json" }
          });
        }
        const candidates = targetWsId
          ? params.workspaces.filter((w) => w.id === targetWsId)
          : params.workspaces;
        for (const ws of candidates) {
          const hit = ws.sessions.find((s) => s.id === targetSid);
          if (hit) {
            return new Response(
              JSON.stringify({
                workspaceId: ws.id,
                workspaceName: ws.name,
                sessionId: hit.id,
                title: hit.title,
                status: hit.status
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        }
        return new Response(JSON.stringify({ error: "会话不存在或当前账号无权访问。" }), {
          status: 404,
          headers: { "Content-Type": "application/json" }
        });
      }

      if (url.startsWith(`${params.cloudUrl}/api/me/catalog`)) {
        return new Response(
          JSON.stringify({
            models: [],
            policy: {
              defaultPermissionMode: "auto",
              allowedPermissionModes: ["ask", "plan", "code", "auto"],
              systemInstructionsPrefix: ""
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${params.cloudUrl}/api/me/runtime-context`)) {
        return new Response(
          JSON.stringify({
            managed: true,
            allowLocalCustomProviders: true,
            llmGatewayBaseUrl: `${params.cloudUrl}/llm`,
            llmToken: "llm-tok",
            models: [],
            policy: {
              defaultPermissionMode: "auto",
              allowedPermissionModes: ["ask", "plan", "code", "auto"],
              systemInstructionsPrefix: ""
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${params.cloudUrl}/api/auth/me`)) {
        return new Response(
          JSON.stringify({
            user: {
              id: "user-1",
              email: "alice@example.com",
              displayName: "Alice",
              platformRole: "user",
              status: "active",
              createdAt: new Date().toISOString()
            },
            activeOrg: {
              id: "org-1",
              slug: "acme",
              name: "Acme",
              status: "active",
              defaultPermissionMode: "auto",
              allowedPermissionModes: ["ask", "plan", "code", "auto"],
              maxSandboxes: 5,
              maxRunningSandboxes: 5,
              sandboxImage: "img",
              systemInstructionsPrefix: "",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            },
            orgRole: "member",
            organizations: [],
            currentSessionId: "auth-sess-169"
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${params.cloudUrl}/api/auth/ws-ticket`)) {
        return new Response(
          JSON.stringify({ ticket: "vnc-ticket-169", expiresAt: new Date().toISOString() }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${params.cloudUrl}/api/`)) {
        return new Response(JSON.stringify({}), { status: 200 });
      }

      if (params.localUrl && url.startsWith(`${params.localUrl}/internal/runtime-context`)) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      if (url.endsWith("/rpc")) {
        const body = JSON.parse(String(init?.body || "{}")) as {
          id: unknown;
          method: string;
          params?: Record<string, unknown>;
        };
        const isLocal = Boolean(params.localUrl && url.startsWith(params.localUrl));
        const hdrs = new Headers(init?.headers);
        const wsId = hdrs.get("x-workspace-id") ?? params.workspaces[0]?.id;
        const ws = params.workspaces.find((w) => w.id === wsId) ?? params.workspaces[0]!;
        const allowedCloudWorkspaces = params.workspaces.filter(
          (item) => !params.deniedWorkspaceIds?.includes(item.id)
        );
        const cloudSessions = hdrs.get("x-workspace-id")
          ? ws.sessions
          : allowedCloudWorkspaces.flatMap((item) => item.sessions);
        const cloudDetails = hdrs.get("x-workspace-id")
          ? ws.details
          : Object.assign({}, ...allowedCloudWorkspaces.map((item) => item.details));
        const sessions = isLocal ? localSessions : cloudSessions;
        const details = isLocal ? localDetails : cloudDetails;

        let result: unknown = {};
        switch (body.method) {
          case "session.list":
            result = sessions;
            break;
          case "session.get": {
            const sid = String(body.params?.sessionId ?? "");
            const found = details[sid];
            if (!found) {
              return new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: body.id,
                  error: { code: -32000, message: `Session not found: ${sid}` }
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
            result = found.detail;
            break;
          }
          case "sessionGroup.list":
          case "skills.list":
          case "memories.list":
          case "preset.list":
          case "routine.list":
          case "workspace.tree":
            result = [];
            break;
          case "settings.get":
            result = {
              providers: [],
              models: [],
              mcpServers: [],
              plugins: [],
              gateways: [],
              permissionMode: "auto"
            };
            break;
          case "workspace.env":
            result = isLocal
              ? {
                  hostLabel: "This computer",
                  mode: "local",
                  platform: "win32",
                  workspaceRoots: ["D:/local-repo"],
                  activeRoot: "D:/local-repo"
                }
              : {
                  hostLabel: "Cloud Sandbox",
                  mode: "sandbox",
                  platform: "linux",
                  sandboxId: "sb-169",
                  workspaceRoots: ["/workspace"],
                  activeRoot: "/workspace"
                };
            break;
          case "workspace.contextPreview":
            result = null;
            break;
          default:
            result = {};
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;
    window.fetch = globalThis.fetch;
  }

  it("新设备空 localStorage 登录依据服务端 lastActiveSessionId 恢复会话并同步运行/挂起态", async () => {
    window.localStorage.clear();
    const cloudUrl = "http://127.0.0.1:17721";
    const sFirst = createSessionSummary({ id: "sess-first", title: "列表中首条会话" });
    const sTarget = createSessionSummary({
      id: "sess-takeover",
      title: "跨设备接管会话",
      status: "awaiting_takeover"
    });
    const patched: Array<{ wsId: string; sessionId: string | null }> = [];

    installCloudFetchRouter({
      cloudUrl,
      workspaces: [
        {
          id: "ws-cloud-1",
          name: "研发云工作区",
          lastActiveSessionId: sTarget.id,
          sessions: [sFirst, sTarget],
          details: {
            [sFirst.id]: {
              detail: {
                session: sFirst,
                events: [],
                todos: [],
                diffs: [],
                artifacts: []
              }
            },
            [sTarget.id]: {
              detail: {
                session: sTarget,
                events: [
                  {
                    seq: 1,
                    sessionId: sTarget.id,
                    runId: "run-1",
                    timestamp: new Date().toISOString(),
                    event: { type: "message.user", messageId: "u1", content: "登录校验门户" }
                  },
                  {
                    seq: 2,
                    sessionId: sTarget.id,
                    runId: "run-1",
                    timestamp: new Date().toISOString(),
                    event: {
                      type: "session.status",
                      status: "awaiting_takeover",
                      reason: "需要登录"
                    }
                  },
                  {
                    seq: 3,
                    sessionId: sTarget.id,
                    runId: "run-1",
                    timestamp: new Date().toISOString(),
                    event: {
                      type: "takeover.requested",
                      interruptId: "int-takeover-169",
                      reason: "login",
                      url: "https://portal.example.com/login",
                      vncUrl: "ws://127.0.0.1:17721/vnc/ws-cloud-1",
                      message: "请完成页面登录"
                    }
                  }
                ],
                todos: [],
                diffs: [],
                artifacts: [
                  {
                    artifactId: "art-169",
                    title: "Handoff Note",
                    kind: "markdown",
                    content: "# Handoff"
                  }
                ]
              }
            }
          }
        }
      ],
      onPreferencePatch: (wsId, sessionId) => patched.push({ wsId, sessionId })
    });

    const ccClient = new ControlCenterClient(cloudUrl);
    ccClient.setTokens("access-169", "refresh-169");
    vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
      accessToken: "access-169",
      refreshToken: "refresh-169",
      expiresInSec: 900,
      user: {
        id: "user-1",
        email: "alice@example.com",
        displayName: "Alice",
        platformRole: "user",
        status: "active",
        createdAt: new Date().toISOString()
      },
      activeOrg: {
        id: "org-1",
        slug: "acme",
        name: "Acme",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["ask", "plan", "code", "auto"],
        maxSandboxes: 5,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "img",
        systemInstructionsPrefix: "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      orgRole: "member",
      organizations: []
    });

    useHarnessStore.setState({ controlCenterClient: ccClient });

    const bridge = createBrowserPlatformBridge({
      platform: "web",
      isDesktop: false,
      runtimeMode: "cloud",
      defaultServerUrl: cloudUrl,
      defaultControlCenterUrl: cloudUrl,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: cloudUrl, refreshToken: "refresh-169" });

    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    const st = useHarnessStore.getState();
    expect(st.authStatus).toBe("authenticated");
    expect(st.activeSessionId).toBe(sTarget.id);
    expect(st.activeSessionStatus).toBe("awaiting_takeover");
    expect(st.pendingInterrupt?.kind).toBe("takeover");
    expect(st.artifacts).toHaveLength(1);
    await waitFor(() => {
      const latest = useHarnessStore.getState();
      expect(
        latest.pendingInterrupt?.kind === "takeover" ? latest.pendingInterrupt.vncUrl : ""
      ).toContain("ticket=vnc-ticket-169");
    });

    // 切换到另一会话时主动回写服务端偏好
    await useHarnessStore.getState().selectSession(sFirst.id, true);
    expect(patched.some((p) => p.wsId === "ws-cloud-1" && p.sessionId === sFirst.id)).toBe(true);
  });

  it("支持 ?session= 深链直达云端运行/挂起态，并在越权或无效 ID 时展示中文错误横幅", async () => {
    const cloudUrl = "http://127.0.0.1:17721";
    const sRunning = createSessionSummary({
      id: "sess-running-169",
      title: "运行中深链会话",
      status: "running"
    });
    const sClarify = createSessionSummary({
      id: "sess-clarify-169",
      title: "澄清深链会话",
      status: "awaiting_clarification"
    });

    installCloudFetchRouter({
      cloudUrl,
      workspaces: [
        {
          id: "ws-default",
          name: "默认工作区",
          lastActiveSessionId: null,
          sessions: [],
          details: {}
        },
        {
          id: "ws-target",
          name: "专项工作区",
          lastActiveSessionId: null,
          sessions: [sRunning, sClarify],
          details: {
            [sRunning.id]: {
              detail: {
                session: sRunning,
                events: [
                  {
                    seq: 1,
                    sessionId: sRunning.id,
                    runId: "run-r",
                    timestamp: new Date().toISOString(),
                    event: { type: "message.user", messageId: "u1", content: "Run task" }
                  },
                  {
                    seq: 2,
                    sessionId: sRunning.id,
                    runId: "run-r",
                    timestamp: new Date().toISOString(),
                    event: { type: "session.status", status: "running" }
                  }
                ],
                todos: [],
                diffs: [],
                artifacts: []
              }
            },
            [sClarify.id]: {
              detail: {
                session: sClarify,
                events: [
                  {
                    seq: 1,
                    sessionId: sClarify.id,
                    runId: "run-c",
                    timestamp: new Date().toISOString(),
                    event: { type: "message.user", messageId: "u1", content: "Clarify me" }
                  },
                  {
                    seq: 2,
                    sessionId: sClarify.id,
                    runId: "run-c",
                    timestamp: new Date().toISOString(),
                    event: {
                      type: "session.status",
                      status: "awaiting_clarification",
                      reason: "Clarify scope"
                    }
                  },
                  {
                    seq: 3,
                    sessionId: sClarify.id,
                    runId: "run-c",
                    timestamp: new Date().toISOString(),
                    event: {
                      type: "clarification.requested",
                      interruptId: "int-clarify-169",
                      title: "Clarify task scope",
                      questions: [
                        { id: "q1", label: "Target", options: ["Web", "Desktop"], allowCustom: false }
                      ]
                    }
                  }
                ],
                todos: [],
                diffs: [],
                artifacts: []
              }
            }
          }
        }
      ]
    });

    const ccClient = new ControlCenterClient(cloudUrl);
    ccClient.setTokens("access-169", "refresh-169");
    vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
      accessToken: "access-169",
      refreshToken: "refresh-169",
      expiresInSec: 900,
      user: {
        id: "user-1",
        email: "alice@example.com",
        displayName: "Alice",
        platformRole: "user",
        status: "active",
        createdAt: new Date().toISOString()
      },
      activeOrg: {
        id: "org-1",
        slug: "acme",
        name: "Acme",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["ask", "plan", "code", "auto"],
        maxSandboxes: 5,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "img",
        systemInstructionsPrefix: "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      orgRole: "member",
      organizations: []
    });

    useHarnessStore.setState({ controlCenterClient: ccClient });
    const bridge = createBrowserPlatformBridge({
      platform: "web",
      isDesktop: false,
      runtimeMode: "cloud",
      defaultServerUrl: cloudUrl,
      defaultControlCenterUrl: cloudUrl,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: cloudUrl, refreshToken: "refresh-169" });

    setTestBrowserUrl(`http://127.0.0.1:17723/?session=${sClarify.id}`);
    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    let st = useHarnessStore.getState();
    expect(st.activeWorkspaceId).toBeNull();
    expect(st.activeSessionId).toBe(sClarify.id);
    expect(st.activeSessionStatus).toBe("awaiting_clarification");
    expect(st.pendingInterrupt?.kind).toBe("clarification");

    // 深链切至 running 会话
    const okRunning = await useHarnessStore
      .getState()
      .openCloudSessionDeepLink(sRunning.id, "ws-target");
    expect(okRunning).toBe(true);
    st = useHarnessStore.getState();
    expect(st.activeSessionId).toBe(sRunning.id);
    expect(st.activeSessionStatus).toBe("running");

    // 无效深链触发中文错误横幅而不崩溃
    const okInvalid = await useHarnessStore
      .getState()
      .openCloudSessionDeepLink("missing-session-169");
    expect(okInvalid).toBe(false);

    render(<WorkbenchLayout platformBridge={bridge} />);
    const banner = await screen.findByTestId("session-deeplink-error");
    expect(banner.textContent).toContain("会话不存在或当前账号无权访问");
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    expect(screen.queryByTestId("session-deeplink-error")).toBeNull();
  });

  it("Desktop 端展示「本机 | 云端」会话来源切换器，切换后列表与身份严格隔离互不覆盖", async () => {
    window.localStorage.clear();
    const cloudUrl = "http://127.0.0.1:17721";
    const localUrl = "http://127.0.0.1:14310";
    const localS1 = createSessionSummary({
      id: "local-s1",
      title: "本机代码调试",
      workspaceRoot: "D:/local-repo"
    });
    const cloudS1 = createSessionSummary({
      id: "cloud-s1",
      title: "云端同步会话",
      workspaceRoot: "/workspace"
    });

    installCloudFetchRouter({
      cloudUrl,
      localUrl,
      localSessions: [localS1],
      localDetails: {
        [localS1.id]: {
          detail: {
            session: localS1,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            environment: {
              hostLabel: "This computer",
              mode: "local",
              platform: "win32",
              workspaceRoots: ["D:/local-repo"],
              activeRoot: "D:/local-repo"
            }
          }
        }
      },
      workspaces: [
        {
          id: "ws-desktop-cloud",
          name: "云端开发沙箱",
          lastActiveSessionId: cloudS1.id,
          sessions: [cloudS1],
          details: {
            [cloudS1.id]: {
              detail: {
                session: cloudS1,
                events: [],
                todos: [],
                diffs: [],
                artifacts: [],
                environment: {
                  hostLabel: "Cloud Sandbox",
                  mode: "sandbox",
                  platform: "linux",
                  sandboxId: "sb-169",
                  workspaceRoots: ["/workspace"],
                  activeRoot: "/workspace"
                }
              }
            }
          }
        }
      ]
    });

    const ccClient = new ControlCenterClient(cloudUrl);
    ccClient.setTokens("access-desk", "refresh-desk");
    vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
      accessToken: "access-desk",
      refreshToken: "refresh-desk",
      expiresInSec: 900,
      user: {
        id: "user-1",
        email: "alice@example.com",
        displayName: "Alice",
        platformRole: "user",
        status: "active",
        createdAt: new Date().toISOString()
      },
      activeOrg: {
        id: "org-1",
        slug: "acme",
        name: "Acme",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["ask", "plan", "code", "auto"],
        maxSandboxes: 5,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "img",
        systemInstructionsPrefix: "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      orgRole: "member",
      organizations: []
    });

    useHarnessStore.setState({ controlCenterClient: ccClient });
    const bridge = createBrowserPlatformBridge({
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudSessions: true,
      defaultServerUrl: localUrl,
      localDaemonUrl: localUrl,
      defaultControlCenterUrl: cloudUrl,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: cloudUrl, refreshToken: "refresh-desk" });

    await useHarnessStore.getState().bootstrapControlCenter(bridge);
    expect(useHarnessStore.getState().executionMode).toBe("local-daemon");
    expect(useHarnessStore.getState().activeSessionId).toBe(localS1.id);

    render(<WorkbenchLayout platformBridge={bridge} />);

    // 初始展示「本机 | 云端」切换器且处于「本机」
    const leftSidebar = screen.getByLabelText("左侧导航栏");
    const sourceSwitch = within(leftSidebar).getByTestId("desktop-session-source-switch");
    expect(sourceSwitch).toBeTruthy();
    expect(
      within(leftSidebar).getByTestId("session-source-local-btn").getAttribute("aria-selected")
    ).toBe("true");
    expect(screen.getByTestId("environment-host-label").textContent).toBe("本机");
    expect(within(leftSidebar).getByText("本机代码调试")).toBeTruthy();
    expect(within(leftSidebar).queryByText("云端同步会话")).toBeNull();

    // 点击「云端」切入云端工作区会话列表，本机会话不得混入
    fireEvent.click(within(leftSidebar).getByTestId("session-source-cloud-btn"));
    await waitFor(() => {
      expect(useHarnessStore.getState().executionMode).toBe("cloud");
      expect(useHarnessStore.getState().activeSessionId).toBe(cloudS1.id);
    });
    expect(
      within(leftSidebar).getByTestId("session-source-cloud-btn").getAttribute("aria-selected")
    ).toBe("true");
    expect(within(leftSidebar).queryByTestId("desktop-cloud-workspace-bar")).toBeNull();
    expect(screen.getByTestId("environment-host-label").textContent).toBe("云端沙箱");
    expect(within(leftSidebar).getByText("云端同步会话")).toBeTruthy();
    expect(within(leftSidebar).queryByText("本机代码调试")).toBeNull();

    // 切回「本机」恢复 localS1，云端会话不得混入本机列表
    fireEvent.click(within(leftSidebar).getByTestId("session-source-local-btn"));
    await waitFor(() => {
      expect(useHarnessStore.getState().executionMode).toBe("local-daemon");
      expect(useHarnessStore.getState().activeSessionId).toBe(localS1.id);
    });
    expect(screen.getByTestId("environment-host-label").textContent).toBe("本机");
    expect(within(leftSidebar).queryByTestId("desktop-cloud-workspace-bar")).toBeNull();
    expect(within(leftSidebar).getByText("本机代码调试")).toBeTruthy();
    expect(within(leftSidebar).queryByText("云端同步会话")).toBeNull();
  });

  describe("#172 云端会话跨设备续用、深链越权与桌面列表隔离回归", () => {
    it("空 localStorage 登录后仅通过侧栏会话列表点击打开历史、运行与各类挂起会话并完整还原状态", async () => {
      window.localStorage.clear();
      const cloudUrl = "http://127.0.0.1:17721";
      const sLatest = createSessionSummary({ id: "sess-172-latest", title: "设备A最新会话" });
      const sHistory = createSessionSummary({ id: "sess-172-history", title: "历史含产物会话" });
      const sApproval = createSessionSummary({
        id: "sess-172-approval",
        title: "审批挂起会话",
        status: "awaiting_approval"
      });
      const sClarify = createSessionSummary({
        id: "sess-172-clarify",
        title: "澄清挂起会话",
        status: "awaiting_clarification"
      });
      const sTakeover = createSessionSummary({
        id: "sess-172-takeover",
        title: "接管挂起会话",
        status: "awaiting_takeover"
      });
      const sRunning = createSessionSummary({
        id: "sess-172-running",
        title: "运行中远控会话",
        status: "running",
        control: {
          controllerClientId: "device-a-172",
          controllerDeviceLabel: "设备 A",
          controlledAt: new Date().toISOString(),
          controlEpoch: 1,
          allowRemoteControl: true
        }
      });

      const now = new Date().toISOString();
      installCloudFetchRouter({
        cloudUrl,
        workspaces: [
          {
            id: "ws-172-main",
            name: "研发主工作区",
            lastActiveSessionId: sLatest.id,
            sessions: [sLatest, sHistory, sApproval, sClarify, sTakeover, sRunning],
            details: {
              [sLatest.id]: {
                detail: { session: sLatest, events: [], todos: [], diffs: [], artifacts: [] }
              },
              [sHistory.id]: {
                detail: {
                  session: sHistory,
                  events: [
                    {
                      seq: 1,
                      sessionId: sHistory.id,
                      runId: "run-h",
                      timestamp: now,
                      event: { type: "message.user", messageId: "u-h", content: "CrossDeviceHistory172" }
                    },
                    {
                      seq: 2,
                      sessionId: sHistory.id,
                      runId: "run-h",
                      timestamp: now,
                      event: {
                        type: "message.completed",
                        messageId: "a-h",
                        content: "CrossDeviceAssistantDone172"
                      }
                    }
                  ],
                  todos: [],
                  diffs: [],
                  artifacts: [
                    {
                      artifactId: "art-172",
                      title: "HandoffArtifact172",
                      kind: "markdown",
                      content: "# 172"
                    }
                  ]
                }
              },
              [sApproval.id]: {
                detail: {
                  session: sApproval,
                  events: [
                    {
                      seq: 1,
                      sessionId: sApproval.id,
                      runId: "run-a",
                      timestamp: now,
                      event: { type: "message.user", messageId: "u-a", content: "Run write" }
                    },
                    {
                      seq: 2,
                      sessionId: sApproval.id,
                      runId: "run-a",
                      timestamp: now,
                      event: {
                        type: "session.status",
                        status: "awaiting_approval",
                        reason: "Approval required"
                      }
                    },
                    {
                      seq: 3,
                      sessionId: sApproval.id,
                      runId: "run-a",
                      timestamp: now,
                      event: {
                        type: "approval.requested",
                        interruptId: "int-app-172",
                        toolName: "write_file",
                        args: { file_path: "/guarded.txt" },
                        description: "需要审批写文件",
                        allowedDecisions: ["approve", "edit", "reject"]
                      }
                    }
                  ],
                  todos: [],
                  diffs: [],
                  artifacts: []
                }
              },
              [sClarify.id]: {
                detail: {
                  session: sClarify,
                  events: [
                    {
                      seq: 1,
                      sessionId: sClarify.id,
                      runId: "run-c",
                      timestamp: now,
                      event: { type: "message.user", messageId: "u-c", content: "Need clarify" }
                    },
                    {
                      seq: 2,
                      sessionId: sClarify.id,
                      runId: "run-c",
                      timestamp: now,
                      event: {
                        type: "session.status",
                        status: "awaiting_clarification",
                        reason: "Clarify scope"
                      }
                    },
                    {
                      seq: 3,
                      sessionId: sClarify.id,
                      runId: "run-c",
                      timestamp: now,
                      event: {
                        type: "clarification.requested",
                        interruptId: "int-cla-172",
                        title: "Clarify172Title",
                        questions: [
                          {
                            id: "q1",
                            question: "Mode",
                            multiSelect: false,
                            allowFreeText: false,
                            options: [{ id: "fast", label: "Fast" }]
                          }
                        ]
                      }
                    }
                  ],
                  todos: [],
                  diffs: [],
                  artifacts: []
                }
              },
              [sTakeover.id]: {
                detail: {
                  session: sTakeover,
                  events: [
                    {
                      seq: 1,
                      sessionId: sTakeover.id,
                      runId: "run-t",
                      timestamp: now,
                      event: { type: "message.user", messageId: "u-t", content: "Login portal" }
                    },
                    {
                      seq: 2,
                      sessionId: sTakeover.id,
                      runId: "run-t",
                      timestamp: now,
                      event: {
                        type: "session.status",
                        status: "awaiting_takeover",
                        reason: "需要登录"
                      }
                    },
                    {
                      seq: 3,
                      sessionId: sTakeover.id,
                      runId: "run-t",
                      timestamp: now,
                      event: {
                        type: "takeover.requested",
                        interruptId: "int-tak-172",
                        reason: "login",
                        url: "https://example.com/login",
                        vncUrl: "ws://127.0.0.1:17721/vnc/ws-172-main",
                        message: "请完成页面登录"
                      }
                    }
                  ],
                  todos: [],
                  diffs: [],
                  artifacts: []
                }
              },
              [sRunning.id]: {
                detail: {
                  session: sRunning,
                  events: [
                    {
                      seq: 1,
                      sessionId: sRunning.id,
                      runId: "run-r",
                      timestamp: now,
                      event: { type: "message.user", messageId: "u-r", content: "Running172Task" }
                    },
                    {
                      seq: 2,
                      sessionId: sRunning.id,
                      runId: "run-r",
                      timestamp: now,
                      event: { type: "session.status", status: "running" }
                    }
                  ],
                  todos: [],
                  diffs: [],
                  artifacts: []
                }
              }
            }
          }
        ]
      });

      const ccClient = new ControlCenterClient(cloudUrl);
      ccClient.setTokens("access-172", "refresh-172");
      vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
        accessToken: "access-172",
        refreshToken: "refresh-172",
        expiresInSec: 900,
        user: {
          id: "user-1",
          email: "alice@example.com",
          displayName: "Alice",
          platformRole: "user",
          status: "active",
          createdAt: now
        },
        activeOrg: {
          id: "org-1",
          slug: "acme",
          name: "Acme",
          status: "active",
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["ask", "plan", "code", "auto"],
          maxSandboxes: 5,
          maxRunningSandboxes: 5,
          maxRunningSessionSpaces: 5,
          maxRetainedSessionSpaces: 10,
          sessionSpaceRetentionDays: 30,
          sandboxImage: "img",
          systemInstructionsPrefix: "",
          createdAt: now,
          updatedAt: now
        },
        orgRole: "member",
        organizations: []
      });

      useHarnessStore.setState({ controlCenterClient: ccClient, leftSidebarOpen: true });
      const bridge = createBrowserPlatformBridge({
        platform: "web",
        isDesktop: false,
        runtimeMode: "cloud",
        defaultServerUrl: cloudUrl,
        defaultControlCenterUrl: cloudUrl,
        requireControlCenterAuth: true
      });
      await bridge.saveAuthSession?.({ controlCenterUrl: cloudUrl, refreshToken: "refresh-172" });
      await useHarnessStore.getState().bootstrapControlCenter(bridge);

      render(<WorkbenchLayout platformBridge={bridge} />);
      const sidebar = screen.getByLabelText("左侧导航栏");

      // 1) 从侧栏打开 idle 历史会话，验证消息与产物一致
      fireEvent.click(within(sidebar).getByRole("button", { name: "历史含产物会话" }));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sHistory.id);
      });
      expect(useHarnessStore.getState().activeSessionStatus).toBe("idle");
      expect(screen.getByTestId("main-conversation-column").textContent).toContain(
        "CrossDeviceHistory172"
      );
      expect(screen.getByTestId("main-conversation-column").textContent).toContain(
        "CrossDeviceAssistantDone172"
      );
      expect(useHarnessStore.getState().artifacts[0]?.title).toBe("HandoffArtifact172");

      // 2) 从侧栏打开 awaiting_approval，不得退化为 idle
      fireEvent.click(within(sidebar).getByRole("button", { name: "审批挂起会话" }));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sApproval.id);
      });
      expect(useHarnessStore.getState().activeSessionStatus).toBe("awaiting_approval");
      expect(screen.getByText("需要工具审批：write_file")).toBeTruthy();
      expect(screen.getByTestId("composer-interrupt-guard")).toBeTruthy();

      // 3) 从侧栏打开 awaiting_clarification，不得退化为 idle
      fireEvent.click(within(sidebar).getByRole("button", { name: "澄清挂起会话" }));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sClarify.id);
      });
      expect(useHarnessStore.getState().activeSessionStatus).toBe("awaiting_clarification");
      expect(screen.getByText("Clarify172Title")).toBeTruthy();

      // 4) 从侧栏打开 awaiting_takeover，不得退化为 idle
      fireEvent.click(within(sidebar).getByRole("button", { name: "接管挂起会话" }));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sTakeover.id);
      });
      expect(useHarnessStore.getState().activeSessionStatus).toBe("awaiting_takeover");
      expect(screen.getByTestId("browser-takeover-pane")).toBeTruthy();

      // 5) 从侧栏打开 running 远控会话，保持 running 观察者态
      fireEvent.click(within(sidebar).getByTestId(`sidebar-running-item-${sRunning.id}`));
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sRunning.id);
      });
      expect(useHarnessStore.getState().activeSessionStatus).toBe("running");
      expect(screen.getByTestId("remote-control-observer-banner")).toBeTruthy();
    });

    it("越权与无效 ?session= 深链展示简体中文错误且不泄露其他工作区数据", async () => {
      const cloudUrl = "http://127.0.0.1:17721";
      const mySession = createSessionSummary({ id: "sess-own-172", title: "我的正常会话" });
      const foreignSession = createSessionSummary({
        id: "sess-foreign-172",
        title: "他人绝密内容-172"
      });
      const now = new Date().toISOString();

      installCloudFetchRouter({
        cloudUrl,
        deniedWorkspaceIds: ["ws-foreign-172"],
        deniedSessionIds: [foreignSession.id],
        workspaces: [
          {
            id: "ws-own-172",
            name: "我的工作区",
            lastActiveSessionId: mySession.id,
            sessions: [mySession],
            details: {
              [mySession.id]: {
                detail: { session: mySession, events: [], todos: [], diffs: [], artifacts: [] }
              }
            }
          },
          {
            id: "ws-foreign-172",
            name: "机密跨用户工作区-172",
            lastActiveSessionId: foreignSession.id,
            sessions: [foreignSession],
            details: {
              [foreignSession.id]: {
                detail: { session: foreignSession, events: [], todos: [], diffs: [], artifacts: [] }
              }
            }
          }
        ]
      });

      const ccClient = new ControlCenterClient(cloudUrl);
      ccClient.setTokens("access-172-unauth", "refresh-172-unauth");
      vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
        accessToken: "access-172-unauth",
        refreshToken: "refresh-172-unauth",
        expiresInSec: 900,
        user: {
          id: "user-2",
          email: "bob@example.com",
          displayName: "Bob",
          platformRole: "user",
          status: "active",
          createdAt: now
        },
        activeOrg: {
          id: "org-1",
          slug: "acme",
          name: "Acme",
          status: "active",
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["ask", "plan", "code", "auto"],
          maxSandboxes: 5,
          maxRunningSandboxes: 5,
          maxRunningSessionSpaces: 5,
          maxRetainedSessionSpaces: 10,
          sessionSpaceRetentionDays: 30,
          sandboxImage: "img",
          systemInstructionsPrefix: "",
          createdAt: now,
          updatedAt: now
        },
        orgRole: "member",
        organizations: []
      });

      useHarnessStore.setState({ controlCenterClient: ccClient });
      const bridge = createBrowserPlatformBridge({
        platform: "web",
        isDesktop: false,
        runtimeMode: "cloud",
        defaultServerUrl: cloudUrl,
        defaultControlCenterUrl: cloudUrl,
        requireControlCenterAuth: true
      });
      await bridge.saveAuthSession?.({
        controlCenterUrl: cloudUrl,
        refreshToken: "refresh-172-unauth"
      });

      setTestBrowserUrl(
        `http://127.0.0.1:17723/?session=${foreignSession.id}&workspace=ws-foreign-172`
      );
      await useHarnessStore.getState().bootstrapControlCenter(bridge);

      render(<WorkbenchLayout platformBridge={bridge} />);
      const banner = await screen.findByTestId("session-deeplink-error");
      expect(banner.textContent).toContain("会话不存在或当前账号无权访问");
      expect(document.body.textContent).not.toContain("机密跨用户工作区-172");
      expect(document.body.textContent).not.toContain("他人绝密内容-172");
    });

    it("readScopedActiveSessionId 严格隔离本机与云端会话偏好，防止无本机会话时串读云端 activeSessionId", () => {
      expect(
        readScopedActiveSessionId("local-daemon", null, {
          localActiveSessionId: null,
          activeSessionId: "cloud-sess-999",
          cloudActiveSessionByWorkspace: { "ws-1": "cloud-sess-999" }
        })
      ).toBeNull();

      expect(
        readScopedActiveSessionId("local-daemon", null, {
          localActiveSessionId: "local-sess-1",
          activeSessionId: "cloud-sess-999",
          cloudActiveSessionByWorkspace: { "ws-1": "cloud-sess-999" }
        })
      ).toBe("local-sess-1");

      // 向下兼容无 localActiveSessionId 字段的旧版缓存
      expect(
        readScopedActiveSessionId("local-daemon", null, {
          activeSessionId: "legacy-local-1"
        })
      ).toBe("legacy-local-1");

      expect(
        readScopedActiveSessionId("cloud", "ws-1", {
          localActiveSessionId: "local-sess-1",
          cloudActiveSessionByWorkspace: { "ws-1": "cloud-sess-999" }
        })
      ).toBe("cloud-sess-999");
    });
  });

  it("云端模式打开即查：正常态不展示同步文案、悬停保留来源、冲突/离线只读不可在本机继续、断线重试恢复 (#167 / #222)", async () => {
    window.localStorage.clear();
    const longCloudTitle =
      "跨设备云端持久化长期追踪任务超长会话标题用于校验完整提示与单行截断效果";
    const sLatest = createSessionSummary({
      id: "sess-cloud-latest",
      title: longCloudTitle
    });
    const sConflict = createSessionSummary({
      id: "sess-cloud-conflict",
      title: "多端同时编辑中的云端任务"
    });
    const calledGetIds: string[] = [];

    const mockClient = {
      getBaseUrl: () => "http://127.0.0.1:17721",
      subscribe: vi.fn(() => () => {}),
      call: vi.fn(async (method: string, params?: { sessionId?: string }) => {
        if (method === "session.list") {
          return [sLatest, sConflict];
        }
        if (method === "session.get") {
          if (params?.sessionId) calledGetIds.push(params.sessionId);
          return {
            session: params?.sessionId === sConflict.id ? sConflict : sLatest,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            context: null,
            usage: null
          };
        }
        return {};
      })
    };

    const bridge = createBrowserPlatformBridge({
      platform: "web",
      isDesktop: false,
      runtimeMode: "cloud",
      defaultServerUrl: "http://127.0.0.1:17721",
      requireControlCenterAuth: false
    });
    const origInit = useHarnessStore.getState().init;
    try {
      useHarnessStore.setState({
        ...useHarnessStore.getState(),
        init: async () => {},
        platformBridge: bridge,
        authStatus: "authenticated",
        executionMode: "cloud",
        activeWorkspaceId: null,
        leftSidebarOpen: true,
        connected: true,
        client: mockClient as unknown as ReturnType<typeof useHarnessStore.getState>["client"],
        sessions: [sLatest, sConflict],
        activeSessionId: null,
        settings: {
          providers: [],
          models: [
            {
              id: "mock-model",
              providerId: "mock",
              modelId: "mock-model",
              label: "Mock Model",
              enabled: true,
              capabilities: []
            }
          ],
          activeModelId: "mock-model",
          mcpServers: [],
          plugins: [],
          permissionMode: "auto",
          gateways: []
        } as unknown as HarnessSettings,
        cloudSyncStatus: "synced",
        cloudSyncError: null,
        lastCloudSyncedAt: new Date().toISOString(),
        sessionSyncById: {},
        sessionSyncConflict: {
          sessionId: sConflict.id,
          deviceLabel: "MacBook Pro"
        },
        dismissedSyncBannerSessionId: null
      });

      const { rerender } = render(<WorkbenchLayout platformBridge={bridge} />);
      const sidebar = screen.getByLabelText("左侧导航栏");

      // #195 + #222：云端查询正常态下，侧栏不常驻提示条，悬停 title 仅保留来源且不得含「已同步/同步中/同步：」
      expect(within(sidebar).queryByTestId("sidebar-cloud-sync-bar")).toBeNull();
      expect(sidebar.textContent).not.toContain("已同步");
      expect(sidebar.textContent).not.toContain("同步中");
      expect(sidebar.textContent).not.toContain("云端同步");

      const latestRowBtn = within(sidebar).getByRole("button", {
        name: formatSessionTitleForDisplay(longCloudTitle)
      });
      const latestTooltip = latestRowBtn.getAttribute("title") ?? "";
      expect(latestTooltip).toContain(longCloudTitle);
      expect(latestTooltip).toContain("来源：云端");
      expect(latestTooltip).not.toContain("已同步");
      expect(latestTooltip).not.toContain("同步中");
      expect(latestTooltip).not.toContain("同步：");
      expect(within(sidebar).queryByText("云端 · 已同步")).toBeNull();
      expect(within(sidebar).getByText("其他设备 · 存在冲突")).toBeTruthy();

      // #196：空会话首屏不再渲染「最近云端会话」或「尚无可恢复的云端会话」引导卡片
      expect(screen.queryByTestId("cloud-resume-guidance-card")).toBeNull();
      expect(screen.queryByTestId("cloud-resume-empty-card")).toBeNull();
      fireEvent.click(latestRowBtn);
      await waitFor(() => {
        expect(useHarnessStore.getState().activeSessionId).toBe(sLatest.id);
      });

      // 多设备冲突横幅 -> 不再出现「在本机继续」或「重新同步」 -> 稍后查看
      await useHarnessStore.getState().selectSession(sConflict.id, true);
      rerender(<WorkbenchLayout platformBridge={bridge} />);
      const conflictBanner = screen.getByTestId("session-sync-banner");
      expect(conflictBanner.getAttribute("data-sync-kind")).toBe("conflict");
      expect(conflictBanner.textContent).toContain("MacBook Pro");
      expect(conflictBanner.textContent).not.toContain("重新同步");
      expect(screen.queryByTestId("sync-banner-continue-local-btn")).toBeNull();
      fireEvent.click(screen.getByTestId("sync-banner-defer-btn"));
      await waitFor(() => {
        expect(screen.queryByTestId("session-sync-banner")).toBeNull();
      });

      // 切换回无冲突会话后测试离线只读：无「在本机继续」入口，稍后查看仅收起横幅，输入框维持只读直至恢复在线
      await useHarnessStore.getState().selectSession(sLatest.id, true);
      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      const offlineBanner = await screen.findByTestId("session-sync-banner");
      expect(offlineBanner.getAttribute("data-sync-kind")).toBe("offline");
      expect(offlineBanner.textContent).not.toContain("已同步");
      expect(offlineBanner.textContent).not.toContain("在本机继续");
      expect(screen.queryByTestId("sync-banner-continue-local-btn")).toBeNull();

      const offlineSyncBar = within(sidebar).getByTestId("sidebar-cloud-sync-bar");
      expect(offlineSyncBar.getAttribute("data-sync-status")).toBe("offline");
      expect(within(offlineSyncBar).getByTestId("sidebar-cloud-sync-refresh-btn")).toBeTruthy();
      const offlineGuard = screen.getByTestId("composer-offline-readonly-guard");
      expect(offlineGuard.textContent).not.toContain("在本机继续");
      expect(screen.getByTestId("composer-offline-retry-btn")).toBeTruthy();

      const sendBlocked = await useHarnessStore.getState().sendMessage("offline blocked");
      expect(sendBlocked).toBe(false);

      // 点击「稍后查看」仅收起横幅，不得解锁离线只读
      fireEvent.click(screen.getByTestId("sync-banner-defer-btn"));
      await waitFor(() => {
        expect(screen.queryByTestId("session-sync-banner")).toBeNull();
      });
      expect(screen.getByTestId("composer-offline-readonly-guard")).toBeTruthy();
      expect(await useHarnessStore.getState().sendMessage("still blocked while offline")).toBe(false);

      // 恢复在线自动重新查询云端并解除离线只读
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => {
        expect(useHarnessStore.getState().cloudSyncStatus).toBe("synced");
        expect(screen.queryByTestId("composer-offline-readonly-guard")).toBeNull();
        expect(within(sidebar).queryByTestId("sidebar-cloud-sync-bar")).toBeNull();
      });

      // activeSessionId === null 时连接失败提示条不含「同步失败 / 云端同步」，点击重试恢复后隐藏且不请求 __workspace__
      act(() => {
        useHarnessStore.setState({
          activeSessionId: null,
          cloudSyncStatus: "error",
          cloudSyncError: "网关超时 (503)",
          sessionSyncConflict: null,
          dismissedSyncBannerSessionId: null
        });
      });
      const errBanner = await screen.findByTestId("session-sync-banner");
      expect(errBanner.getAttribute("data-sync-kind")).toBe("error");
      expect(errBanner.textContent).not.toContain("同步失败");
      expect(errBanner.textContent).not.toContain("重试同步");
      const errSyncBar = within(sidebar).getByTestId("sidebar-cloud-sync-bar");
      expect(errSyncBar.getAttribute("data-sync-status")).toBe("error");
      expect(errSyncBar.textContent).not.toContain("同步失败");
      expect(errSyncBar.getAttribute("title") ?? "").not.toContain("云端同步");
      fireEvent.click(within(errSyncBar).getByTestId("sidebar-cloud-sync-refresh-btn"));
      await waitFor(() => {
        expect(useHarnessStore.getState().cloudSyncStatus).toBe("synced");
      });
      expect(within(sidebar).queryByTestId("sidebar-cloud-sync-bar")).toBeNull();
      expect(calledGetIds).not.toContain("__workspace__");

      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      const offlineAfterRetry = await screen.findByTestId("session-sync-banner");
      expect(offlineAfterRetry.getAttribute("data-sync-kind")).toBe("offline");

      // #282：恢复在线且无云端会话时，常驻「Bot」「群聊」「聊天」三段标题且不渲染空态文案
      act(() => {
        useHarnessStore.setState({
          sessions: [],
          activeSessionId: null,
          cloudSyncStatus: "synced",
          cloudSyncError: null,
          sessionSyncConflict: null,
          dismissedSyncBannerSessionId: null
        });
      });
      expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();
      expect(within(sidebar).queryByText("暂无对话")).toBeNull();
      expect(within(sidebar).getByTestId("sidebar-cloud-bots-section")).toBeTruthy();
      expect(within(sidebar).getByTestId("sidebar-cloud-groups-section")).toBeTruthy();
      expect(within(sidebar).getByTestId("sidebar-cloud-chats-section")).toBeTruthy();
      expect(within(sidebar).queryByTestId("sidebar-cloud-empty-hint")).toBeNull();
      expect(screen.queryByTestId("cloud-resume-empty-card")).toBeNull();
    } finally {
      useHarnessStore.setState({ init: origInit });
    }
  });

  it("cloud-session-sync 纯函数在正常态不输出同步文案且绝不将云端会话改为 local (#222)", () => {
    expect(formatSessionSyncStatusLabel("synced")).toBe("");
    expect(formatSessionSyncStatusLabel("syncing")).toBe("加载中");
    expect(formatSessionSyncStatusLabel("error")).toBe("连接失败");
    expect(formatSessionSyncStatusLabel("offline")).toBe("已离线");

    const now = "2026-12-01T00:00:00.000Z";
    const metaSynced = resolveSessionSyncMeta(
      { id: "s1", updatedAt: now },
      {
        executionMode: "cloud",
        cloudSyncStatus: "synced",
        cloudSyncError: null,
        lastCloudSyncedAt: now,
        sessionSyncById: {},
        sessionSyncConflict: null
      }
    );
    expect(metaSynced.origin).toBe("cloud");
    const tooltipSynced = buildSessionRowTooltip("正常云端会话", metaSynced);
    expect(tooltipSynced).toBe("正常云端会话\n来源：云端");
    expect(tooltipSynced).not.toContain("已同步");
    expect(tooltipSynced).not.toContain("同步：");

    const metaError = resolveSessionSyncMeta(
      { id: "s1", updatedAt: now },
      {
        executionMode: "cloud",
        cloudSyncStatus: "error",
        cloudSyncError: "网关超时",
        lastCloudSyncedAt: now,
        sessionSyncById: {},
        sessionSyncConflict: null
      }
    );
    const tooltipError = buildSessionRowTooltip("异常云端会话", metaError);
    expect(tooltipError).toContain("来源：云端 · 状态：连接失败");
    expect(tooltipError).toContain("网关超时");
    expect(tooltipError).not.toContain("同步失败");
  });

  it("云端离线/异常切回本机守护进程清空异常态与离线锁并严格隔离，离线上传与选会话失败不提示同步失败 (#222)", async () => {
    const cloudSess = createSessionSummary({ id: "sess-cloud-isolated", title: "云端会话" });
    const localSess = createSessionSummary({ id: "sess-local-isolated", title: "本机会话" });
    const localCalls: Array<{ method: string; params: unknown }> = [];

    const localClient = {
      getBaseUrl: () => "http://127.0.0.1:14310",
      subscribe: vi.fn(() => () => {}),
      call: vi.fn(async (method: string, params?: unknown) => {
        localCalls.push({ method, params });
        if (method === "session.list") return [localSess];
        if (method === "sessionGroup.list") return [];
        if (method === "settings.get") return { providers: [], models: [], gateways: [] };
        if (method === "skills.list") return [];
        if (method === "memories.list") return [];
        if (method === "presets.list") return [];
        if (method === "routines.list") return [];
        if (method === "workspace.tree") return { root: "/local", entries: [] };
        if (method === "workspace.env") return { activeRoot: "/local" };
        if (method === "session.get") {
          return {
            session: localSess,
            events: [],
            todos: [],
            diffs: [],
            artifacts: [],
            context: null,
            usage: null
          };
        }
        return {};
      })
    };
    const cloudFailingClient = {
      getBaseUrl: () => "http://127.0.0.1:17721",
      subscribe: vi.fn(() => () => {}),
      call: vi.fn(async (method: string) => {
        if (method === "session.get") {
          throw new Error("请求超时");
        }
        return [];
      })
    };

    const bridge = createBrowserPlatformBridge({
      platform: "macos",
      isDesktop: true,
      runtimeMode: "cloud",
      localDaemonUrl: "http://127.0.0.1:14310",
      defaultControlCenterUrl: "http://127.0.0.1:17721",
      requireControlCenterAuth: false
    });

    const origInit = useHarnessStore.getState().init;
    const origBootstrap = useHarnessStore.getState().bootstrapControlCenter;
    const origSyncCtx = useHarnessStore.getState().syncLocalDaemonRuntimeContext;
    const origRefreshActive = useHarnessStore.getState().refreshActiveCloudSessions;
    try {
      const initMock = vi.fn(async (url: string) => {
        if (url === "http://127.0.0.1:14310") {
          useHarnessStore.setState({
            connected: true,
            client: localClient as never,
            sessions: [localSess],
            activeSessionId: localSess.id
          });
        }
      });
      useHarnessStore.setState({
        ...useHarnessStore.getState(),
        init: initMock,
        bootstrapControlCenter: vi.fn(async () => {}),
        syncLocalDaemonRuntimeContext: vi.fn(async () => {}),
        refreshActiveCloudSessions: vi.fn(async () => {}),
        platformBridge: bridge,
        authStatus: "authenticated",
        executionMode: "cloud",
        activeWorkspaceId: "ws-cloud-1",
        connected: true,
        client: cloudFailingClient as never,
        sessions: [cloudSess],
        activeSessionId: cloudSess.id,
        cloudSyncStatus: "synced",
        cloudSyncError: null,
        sessionSyncById: {}
      });

      // 1. 云端 selectSession 失败提示不得含「同步失败」
      await useHarnessStore.getState().selectSession(cloudSess.id, false);
      expect(useHarnessStore.getState().cloudSyncStatus).toBe("error");
      expect(useHarnessStore.getState().toastMessage?.text).toBe("无法加载云端会话：请求超时");
      expect(useHarnessStore.getState().toastMessage?.text).not.toContain("同步失败");

      // 2. 云端离线时上传附件应被拦截且不含「在本机继续」
      act(() => {
        useHarnessStore.getState().setCloudSyncOffline(true);
      });
      expect(useHarnessStore.getState().cloudSyncError).not.toContain("只读状态");
      render(<WorkbenchLayout platformBridge={bridge} />);
      const fileInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement | null;
      if (fileInput) {
        const sampleFile = new File(["hello"], "note.txt", { type: "text/plain" });
        fireEvent.change(fileInput, { target: { files: [sampleFile] } });
        await waitFor(() => {
          expect(screen.getByText(/当前网络已离线，恢复连接后再上传附件/)).toBeTruthy();
        });
      }

      // 3. 切回本机守护进程：云端异常状态与离线锁被完全清除，不向本地守护进程请求云端会话 ID
      await act(async () => {
        await useHarnessStore.getState().switchToLocalDaemon();
      });
      const afterLocal = useHarnessStore.getState();
      expect(initMock).toHaveBeenCalledWith("http://127.0.0.1:14310");
      expect(afterLocal.executionMode).toBe("local-daemon");
      expect(afterLocal.cloudSyncStatus).toBe("synced");
      expect(afterLocal.cloudSyncError).toBeNull();
      expect(afterLocal.sessionSyncById).toEqual({});
      expect(afterLocal.sessionSyncConflict).toBeNull();
      expect(screen.queryByTestId("composer-offline-readonly-guard")).toBeNull();
      expect(screen.queryByTestId("sidebar-cloud-sync-bar")).toBeNull();
      expect(
        localCalls.some((c) => JSON.stringify(c.params ?? {}).includes(cloudSess.id))
      ).toBe(false);
    } finally {
      useHarnessStore.setState({
        init: origInit,
        bootstrapControlCenter: origBootstrap,
        syncLocalDaemonRuntimeContext: origSyncCtx,
        refreshActiveCloudSessions: origRefreshActive
      });
    }
  });

  describe("Desktop 本地守护进程就绪探测、切回重连与中文断线提示", () => {
    afterEach(() => {
      cleanup();
    });

    it("桌面端启动与从云端切回本机时先调用 ensureLocalDaemon 再同步上下文并初始化 RPC", async () => {
      const cloudUrl = "http://127.0.0.1:17721";
      const localUrl = "http://127.0.0.1:14310";
      const localS1 = createSessionSummary({
        id: "local-daemon-s1",
        title: "本地守护会话",
        workspaceRoot: "D:/local-repo"
      });
      const cloudS1 = createSessionSummary({
        id: "cloud-daemon-s1",
        title: "云端会话",
        workspaceRoot: "/workspace"
      });

      const callOrder: string[] = [];

      installCloudFetchRouter({
        cloudUrl,
        localUrl,
        localSessions: [localS1],
        localDetails: {
          [localS1.id]: {
            detail: {
              session: localS1,
              events: [],
              todos: [],
              diffs: [],
              artifacts: [],
              environment: {
                hostLabel: "This computer",
                mode: "local",
                platform: "win32",
                workspaceRoots: ["D:/local-repo"],
                activeRoot: "D:/local-repo"
              }
            }
          }
        },
        workspaces: [
          {
            id: "ws-desktop-switch",
            name: "云端沙箱",
            lastActiveSessionId: cloudS1.id,
            sessions: [cloudS1],
            details: {
              [cloudS1.id]: {
                detail: {
                  session: cloudS1,
                  events: [],
                  todos: [],
                  diffs: [],
                  artifacts: [],
                  environment: {
                    hostLabel: "Cloud Sandbox",
                    mode: "sandbox",
                    platform: "linux",
                    sandboxId: "sb-switch",
                    workspaceRoots: ["/workspace"],
                    activeRoot: "/workspace"
                  }
                }
              }
            }
          }
        ]
      });

      // 在 installCloudFetchRouter 之后再包一层记录顺序，确保能同时拦截两者
      const routedFetch = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(`${localUrl}/internal/runtime-context`)) {
          callOrder.push("sync-runtime-context");
        } else if (url.startsWith(`${localUrl}/rpc`)) {
          const body = init?.body ? (JSON.parse(String(init.body)) as { method?: string }) : {};
          callOrder.push(`local-rpc:${body.method ?? ""}`);
        }
        return routedFetch(input, init);
      });

      const ccClient = new ControlCenterClient(cloudUrl);
      ccClient.setTokens("access-daemon-ok", "refresh-daemon-ok");
      vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
        accessToken: "access-daemon-ok",
        refreshToken: "refresh-daemon-ok",
        expiresInSec: 900,
        user: {
          id: "user-1",
          email: "alice@example.com",
          displayName: "Alice",
          platformRole: "user",
          status: "active",
          createdAt: new Date().toISOString()
        },
        activeOrg: {
          id: "org-1",
          slug: "acme",
          name: "Acme",
          status: "active",
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["ask", "plan", "code", "auto"],
          maxSandboxes: 5,
          maxRunningSandboxes: 5,
          maxRunningSessionSpaces: 5,
          maxRetainedSessionSpaces: 10,
          sessionSpaceRetentionDays: 30,
          sandboxImage: "img",
          systemInstructionsPrefix: "",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        },
        orgRole: "member",
        organizations: []
      });

      const ensureLocalDaemon = vi.fn(async () => {
        callOrder.push("ensure-local-daemon");
        return { ok: true, url: localUrl };
      });

      useHarnessStore.setState({ controlCenterClient: ccClient });
      const bridge = createBrowserPlatformBridge({
        platform: "windows",
        isDesktop: true,
        runtimeMode: "local-daemon",
        supportsCloudSessions: true,
        defaultServerUrl: localUrl,
        localDaemonUrl: localUrl,
        defaultControlCenterUrl: cloudUrl,
        requireControlCenterAuth: true,
        ensureLocalDaemon
      });
      await bridge.saveAuthSession?.({
        controlCenterUrl: cloudUrl,
        refreshToken: "refresh-daemon-ok"
      });

      await useHarnessStore.getState().bootstrapControlCenter(bridge);
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(1);
      expect(callOrder[0]).toBe("ensure-local-daemon");
      const firstSyncIdx = callOrder.indexOf("sync-runtime-context");
      const firstRpcIdx = callOrder.findIndex((item) => item.startsWith("local-rpc:"));
      expect(firstSyncIdx).toBeGreaterThan(0);
      expect(firstRpcIdx).toBeGreaterThan(firstSyncIdx);
      expect(useHarnessStore.getState().connected).toBe(true);

      // 切到云端不触发 ensureLocalDaemon，再切回本机时再次触发且成功建连
      callOrder.length = 0;
      await useHarnessStore.getState().switchExecutionMode("cloud");
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(1);
      expect(useHarnessStore.getState().executionMode).toBe("cloud");

      await useHarnessStore.getState().switchExecutionMode("local-daemon");
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(2);
      expect(callOrder[0]).toBe("ensure-local-daemon");
      expect(callOrder.indexOf("sync-runtime-context")).toBeGreaterThan(0);
      expect(useHarnessStore.getState().executionMode).toBe("local-daemon");
      expect(useHarnessStore.getState().connected).toBe(true);
      expect(useHarnessStore.getState().connectionError).toBeNull();
    });

    it("ensureLocalDaemon 首次失败后展示中文错误，点击顶栏重试后拉起守护进程并恢复连接", async () => {
      const cloudUrl = "http://127.0.0.1:17721";
      const localUrl = "http://127.0.0.1:14310";
      const localS1 = createSessionSummary({
        id: "local-retry-s1",
        title: "重试恢复会话",
        workspaceRoot: "D:/local-repo"
      });
      const cloudS1 = createSessionSummary({
        id: "cloud-retry-s1",
        title: "云端初始会话",
        workspaceRoot: "/workspace"
      });

      installCloudFetchRouter({
        cloudUrl,
        localUrl,
        localSessions: [localS1],
        localDetails: {
          [localS1.id]: {
            detail: {
              session: localS1,
              events: [],
              todos: [],
              diffs: [],
              artifacts: [],
              environment: {
                hostLabel: "This computer",
                mode: "local",
                platform: "win32",
                workspaceRoots: ["D:/local-repo"],
                activeRoot: "D:/local-repo"
              }
            }
          }
        },
        workspaces: [
          {
            id: "ws-retry",
            name: "云端沙箱",
            lastActiveSessionId: cloudS1.id,
            sessions: [cloudS1],
            details: {
              [cloudS1.id]: {
                detail: {
                  session: cloudS1,
                  events: [],
                  todos: [],
                  diffs: [],
                  artifacts: [],
                  environment: {
                    hostLabel: "Cloud Sandbox",
                    mode: "sandbox",
                    platform: "linux",
                    sandboxId: "sb-retry",
                    workspaceRoots: ["/workspace"],
                    activeRoot: "/workspace"
                  }
                }
              }
            }
          }
        ]
      });

      const routedFetch = globalThis.fetch;
      let runtimeSyncCount = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(`${localUrl}/internal/runtime-context`)) {
          runtimeSyncCount += 1;
        }
        return routedFetch(input, init);
      });

      const ccClient = new ControlCenterClient(cloudUrl);
      ccClient.setTokens("access-retry", "refresh-retry");
      vi.spyOn(ccClient, "refreshWithToken").mockResolvedValue({
        accessToken: "access-retry",
        refreshToken: "refresh-retry",
        expiresInSec: 900,
        user: {
          id: "user-1",
          email: "alice@example.com",
          displayName: "Alice",
          platformRole: "user",
          status: "active",
          createdAt: new Date().toISOString()
        },
        activeOrg: {
          id: "org-1",
          slug: "acme",
          name: "Acme",
          status: "active",
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["ask", "plan", "code", "auto"],
          maxSandboxes: 5,
          maxRunningSandboxes: 5,
          maxRunningSessionSpaces: 5,
          maxRetainedSessionSpaces: 10,
          sessionSpaceRetentionDays: 30,
          sandboxImage: "img",
          systemInstructionsPrefix: "",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        },
        orgRole: "member",
        organizations: []
      });

      const ensureLocalDaemon = vi
        .fn<() => Promise<{ ok: boolean; url?: string; error?: string }>>()
        .mockResolvedValueOnce({ ok: true, url: localUrl })
        .mockResolvedValueOnce({
          ok: false,
          url: localUrl,
          error: "未找到本地守护进程入口，请先执行 pnpm build"
        })
        .mockResolvedValueOnce({ ok: true, url: localUrl });

      useHarnessStore.setState({ controlCenterClient: ccClient });
      const bridge = createBrowserPlatformBridge({
        platform: "windows",
        isDesktop: true,
        runtimeMode: "local-daemon",
        supportsCloudSessions: true,
        defaultServerUrl: localUrl,
        localDaemonUrl: localUrl,
        defaultControlCenterUrl: cloudUrl,
        requireControlCenterAuth: true,
        ensureLocalDaemon
      });
      await bridge.saveAuthSession?.({ controlCenterUrl: cloudUrl, refreshToken: "refresh-retry" });

      await useHarnessStore.getState().bootstrapControlCenter(bridge);
      render(<WorkbenchLayout platformBridge={bridge} />);

      // 先切到云端，再模拟切回本地时守护进程启动失败
      await act(async () => {
        await useHarnessStore.getState().switchExecutionMode("cloud");
      });
      useHarnessStore.setState({ managedTokenExpiresAt: null });
      runtimeSyncCount = 0;

      await act(async () => {
        await useHarnessStore.getState().switchExecutionMode("local-daemon");
      });

      expect(useHarnessStore.getState().connected).toBe(false);
      expect(useHarnessStore.getState().connectionError).toBe(
        "未找到本地守护进程入口，请先执行 pnpm build"
      );
      expect(screen.getByText("已断开（未找到本地守护进程入口，请先执行 pnpm build）")).toBeTruthy();
      expect(runtimeSyncCount).toBe(0);
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(2);

      // 点击顶栏「重试」，再次触发 ensureLocalDaemon 并补做上下文同步后恢复连接
      fireEvent.click(screen.getByText("重试"));
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(3);
      await waitFor(() => {
        expect(useHarnessStore.getState().connectionError).toBeNull();
        expect(useHarnessStore.getState().connected).toBe(true);
      });
      expect(ensureLocalDaemon).toHaveBeenCalledTimes(3);
      expect(runtimeSyncCount).toBe(1);
      expect(useHarnessStore.getState().connectionError).toBeNull();
    });

    it("无 ensureLocalDaemon 的本地模式遇到 Failed to fetch 时映射为中文断线提示", async () => {
      const localUrl = "http://127.0.0.1:14310";
      vi.spyOn(HarnessRpcClient.prototype, "call").mockRejectedValue(
        new TypeError("Failed to fetch")
      );

      const bridge = createBrowserPlatformBridge({
        platform: "windows",
        isDesktop: true,
        runtimeMode: "local-daemon",
        defaultServerUrl: localUrl,
        localDaemonUrl: localUrl
      });

      useHarnessStore.setState({
        platformBridge: bridge,
        executionMode: "local-daemon",
        authStatus: "authenticated"
      });

      await useHarnessStore.getState().init(localUrl);
      expect(useHarnessStore.getState().connected).toBe(false);
      expect(useHarnessStore.getState().connectionError).toBe(
        `无法连接本地守护进程（${localUrl}），请确认本地服务已启动`
      );
    });
  });
});

describe("#170 远程接管正在运行的云端 Agent：跨端同步、互斥夺权与 Desktop 云端切换", () => {
  const initialStoreSnapshot = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    useHarnessStore.setState(initialStoreSnapshot, true);
  });

  it("resolveSessionControlRole 准确识别 controller / observer / taken_over 三种状态", () => {
    const baseControl = {
      controllerClientId: "client-a",
      controllerDeviceLabel: "设备 A",
      controlledAt: "2026-11-29T00:00:00.000Z",
      controlEpoch: 1,
      allowRemoteControl: true
    };
    expect(
      resolveSessionControlRole({
        clientId: "client-a",
        activeSessionStatus: "running",
        activeSessionControl: baseControl,
        sessionControlTakenOverBy: null
      })
    ).toBe("controller");
    expect(
      resolveSessionControlRole({
        clientId: "client-b",
        activeSessionStatus: "running",
        activeSessionControl: baseControl,
        sessionControlTakenOverBy: null
      })
    ).toBe("observer");
    expect(
      resolveSessionControlRole({
        clientId: "client-a",
        activeSessionStatus: "running",
        activeSessionControl: { ...baseControl, controllerClientId: "client-b", controlEpoch: 2 },
        sessionControlTakenOverBy: {
          clientId: "client-b",
          deviceLabel: "设备 B",
          takenOverAt: "2026-11-29T00:00:01.000Z"
        }
      })
    ).toBe("taken_over");
    expect(
      resolveSessionControlRole({
        clientId: "client-a",
        activeSessionStatus: "running",
        activeSessionControl: null,
        sessionControlTakenOverBy: null
      })
    ).toBe("controller");
  });

  it("观察者确认接管控制权、接收 control.transferred 进入只读接管态，且禁用中断卡片提交按钮", async () => {
    const now = "2026-11-29T00:00:00.000Z";
    const remoteSession: SessionSummary = {
      id: "sess-remote-1",
      title: "Cloud Long Task",
      status: "running",
      permissionMode: "auto",
      modelId: "m-mock",
      workspaceRoot: "/workspace",
      lastSeq: 3,
      createdAt: now,
      updatedAt: now,
      control: {
        controllerClientId: "client-other",
        controllerDeviceLabel: "设备 A · Safari",
        controlledAt: now,
        controlEpoch: 1,
        allowRemoteControl: true
      }
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.takeoverControl") {
        return {
          sessionId: String(params?.sessionId ?? "sess-remote-1"),
          takenOver: true,
          control: {
            controllerClientId: "client-self",
            controllerDeviceLabel: "设备 B · Chrome",
            controlledAt: now,
            controlEpoch: 2
          },
          previousController: remoteSession.control,
          session: {
            ...remoteSession,
            control: {
              controllerClientId: "client-self",
              controllerDeviceLabel: "设备 B · Chrome",
              controlledAt: now,
              controlEpoch: 2
            }
          }
        };
      }
      if (method === "session.context") {
        return { categories: [], totalTokens: 128000, usedTokens: 1200, remainingTokens: 126800 };
      }
      return {};
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      leftSidebarOpen: true,
      authStatus: "authenticated",
      connected: true,
      clientId: "client-self",
      deviceLabel: "设备 B · Chrome",
      client: { call, subscribe: () => () => {} } as never,
      sessions: [remoteSession],
      sessionGroups: [],
      activeSessionId: "sess-remote-1",
      activeSessionStatus: "running",
      activeSessionControl: remoteSession.control,
      sessionControlTakenOverBy: null,
      takingOverControl: false,
      settings: {
        activeModelId: "m-mock",
        providers: [{ id: "p-mock", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "m-mock",
            providerId: "p-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        permissionMode: "auto",
        toolPermissionRules: { allow: [], ask: [], deny: [] },
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "cloud",
        gateways: []
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 侧边栏「运行中」置顶区显示「运行中 · 可接管」
    expect(screen.getByTestId("sidebar-running-sessions")).toBeTruthy();
    expect(screen.getByTestId("session-status-badge-sess-remote-1").textContent).toContain("运行中 · 可接管");

    // 观察者横幅可见，未确认前不弹出危险控制按钮
    expect(screen.getByTestId("remote-control-observer-banner")).toBeTruthy();
    fireEvent.click(screen.getByTestId("remote-control-takeover-btn"));
    expect(screen.getByTestId("remote-control-confirm-bar")).toBeTruthy();

    fireEvent.click(screen.getByTestId("remote-control-confirm-btn"));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.takeoverControl", {
        sessionId: "sess-remote-1",
        clientId: "client-self",
        deviceLabel: "Web 工作台"
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("remote-control-observer-banner")).toBeNull();
    });

    // 收到另一设备的 control.transferred 事件后立即切回只读「已在其他设备被接管」态
    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: "sess-remote-1",
        runId: "run-remote-1",
        seq: 4,
        timestamp: now,
        event: {
          type: "control.transferred",
          controllerClientId: "client-c",
          controllerDeviceLabel: "设备 C · Edge",
          previousControllerClientId: "client-self",
          previousControllerDeviceLabel: "设备 B · Chrome",
          controlEpoch: 3,
          reason: "remote_takeover"
        }
      });
    });

    expect(screen.getByTestId("remote-control-taken-over-banner").textContent).toContain("设备 C · Edge");
    expect(screen.getByTestId("remote-control-reclaim-btn")).toBeTruthy();

    // 当处于只读被接管态时，PendingInterruptCard 也必须禁用所有决策提交按钮
    cleanup();
    useHarnessStore.setState({
      activeSessionId: "sess-remote-1",
      activeSessionStatus: "awaiting_clarification",
      pendingInterrupt: {
        kind: "clarification",
        interruptId: "int-remote-1",
        title: "Need format",
        questions: [
          {
            id: "fmt",
            question: "选择输出格式",
            multiSelect: false,
            allowFreeText: false,
            options: [{ id: "md", label: "Markdown" }]
          }
        ]
      }
    });
    render(<PendingInterruptCard platformBridge={bridge} />);
    expect(screen.getByTestId("interrupt-remote-readonly-notice")).toBeTruthy();
    expect((screen.getByRole("button", { name: "继续" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("非控制端拦截 steerRun/abortRun 并禁用 ApprovalCard 审批按钮；接管控制权后解锁并可提交审批 (#173)", async () => {
    const now = "2026-11-30T00:00:00.000Z";
    const remoteControl = {
      controllerClientId: "client-device-a",
      controllerDeviceLabel: "设备 A · Safari",
      controlledAt: now,
      controlEpoch: 1,
      allowRemoteControl: true
    };
    const approvalSession: SessionSummary = {
      id: "sess-173-approval",
      title: "Approval Handoff",
      status: "awaiting_approval",
      permissionMode: "ask",
      workspaceRoot: "/workspace",
      lastSeq: 4,
      createdAt: now,
      updatedAt: now,
      control: remoteControl
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.takeoverControl") {
        return {
          sessionId: String(params?.sessionId ?? approvalSession.id),
          takenOver: true,
          control: {
            controllerClientId: "client-self",
            controllerDeviceLabel: "设备 B · Chrome",
            controlledAt: now,
            controlEpoch: 2,
            allowRemoteControl: true
          },
          previousController: remoteControl,
          session: {
            ...approvalSession,
            control: {
              controllerClientId: "client-self",
              controllerDeviceLabel: "设备 B · Chrome",
              controlledAt: now,
              controlEpoch: 2,
              allowRemoteControl: true
            }
          }
        };
      }
      if (method === "session.resumeApproval") {
        return { resumed: true };
      }
      if (method === "session.steer") {
        return { steerId: "steer-1", queued: true };
      }
      if (method === "session.abort") {
        return { aborted: true };
      }
      return {};
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      authStatus: "authenticated",
      connected: true,
      clientId: "client-self",
      deviceLabel: "设备 B · Chrome",
      client: { call, subscribe: () => () => {} } as never,
      sessions: [approvalSession],
      activeSessionId: approvalSession.id,
      activeSessionStatus: "awaiting_approval",
      activeSessionControl: remoteControl,
      sessionControlTakenOverBy: null,
      takingOverControl: false,
      pendingInterrupt: {
        kind: "approval",
        interruptId: "int-appr-173",
        toolName: "write_file",
        args: { file_path: "/demo-173.md", content: "hi" },
        description: "Approve writing /demo-173.md"
      }
    });

    // 非控制端调用 steerRun / abortRun 必须被门店守卫拦截
    await act(async () => {
      await useHarnessStore.getState().steerRun("未接管不应发出的纠偏");
      await useHarnessStore.getState().abortRun();
    });
    expect(call).not.toHaveBeenCalledWith("session.steer", expect.anything());
    expect(call).not.toHaveBeenCalledWith("session.abort", expect.anything());
    expect(useHarnessStore.getState().toastMessage?.text).toContain("当前会话正由其他设备控制");

    // 非控制端渲染 ApprovalCard 必须展示只读提示并禁用「批准执行」「拒绝」
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<PendingInterruptCard platformBridge={bridge} />);
    expect(screen.getByTestId("interrupt-remote-readonly-notice")).toBeTruthy();
    expect((screen.getByRole("button", { name: "批准执行" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "拒绝" }) as HTMLButtonElement).disabled).toBe(true);

    // 接管控制权后解锁审批卡片并成功提交 session.resumeApproval
    await act(async () => {
      const ok = await useHarnessStore.getState().takeoverSessionControl(approvalSession.id);
      expect(ok).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("interrupt-remote-readonly-notice")).toBeNull();
    });
    const approveBtn = screen.getByRole("button", { name: "批准执行" }) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(false);
    fireEvent.click(approveBtn);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.resumeApproval", {
        sessionId: approvalSession.id,
        interruptId: "int-appr-173",
        decision: "approve"
      });
    });

    // 成为控制端后允许在运行态调用 steerRun 与 abortRun
    act(() => {
      useHarnessStore.setState({ activeSessionStatus: "running", pendingInterrupt: null });
    });
    await act(async () => {
      await useHarnessStore.getState().steerRun("接管后合法纠偏");
      await useHarnessStore.getState().abortRun();
    });
    expect(call).toHaveBeenCalledWith("session.steer", {
      sessionId: approvalSession.id,
      content: "接管后合法纠偏"
    });
    expect(call).toHaveBeenCalledWith("session.abort", {
      sessionId: approvalSession.id
    });
  });

  it("Desktop 支持从 LeftSidebar 发现运行中云端会话并一键切回 Local Daemon", () => {
    const now = "2026-11-29T00:00:00.000Z";
    const switchExecutionMode = vi.fn(async () => {});
    const switchToLocalDaemon = vi.fn(async () => {});

    useHarnessStore.setState({
      leftSidebarOpen: true,
      platformBridge: createBrowserPlatformBridge({
        isDesktop: true,
        runtimeMode: "local-daemon",
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        localDaemonUrl: "http://127.0.0.1:14310",
        requireControlCenterAuth: true
      }),
      executionMode: "local-daemon",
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
        name: "Acme",
        slug: "acme",
        status: "active",
        defaultPermissionMode: "auto",
        allowedPermissionModes: ["ask", "auto"],
        maxSandboxes: 10,
        maxRunningSandboxes: 5,
        maxRunningSessionSpaces: 5,
        maxRetainedSessionSpaces: 10,
        sessionSpaceRetentionDays: 30,
        sandboxImage: "tracking-harness-sandbox:latest",
        systemInstructionsPrefix: "",
        createdAt: now,
        updatedAt: now
      },
      workspaces: [],
      activeCloudSessions: [
        {
          workspaceId: "",
          workspaceName: "",
          session: {
            id: "sess-cloud-run-1",
            title: "云端后台分析任务",
            status: "running",
            permissionMode: "auto",
            modelId: "m-mock",
            workspaceRoot: "/workspace",
            lastSeq: 5,
            createdAt: now,
            updatedAt: now,
            control: {
              controllerClientId: "web-tab-1",
              controllerDeviceLabel: "Web 浏览器",
              controlledAt: now,
              controlEpoch: 1,
              allowRemoteControl: true
            }
          }
        }
      ],
      sessions: [],
      sessionGroups: [],
      switchExecutionMode,
      switchToLocalDaemon
    });

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );

    const cloudRunningItem = screen.getByTestId("sidebar-running-cloud-sess-cloud-run-1");
    expect(cloudRunningItem.textContent).toContain("云端");
    fireEvent.click(cloudRunningItem);
    expect(switchExecutionMode).toHaveBeenCalledWith("cloud", { sessionId: "sess-cloud-run-1" });

    // 账户菜单不包含云端工作区列表
    fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
    expect(screen.queryByTestId("sidebar-desktop-cloud-workspaces")).toBeNull();

    // 切换进入云端模式后展示「切回本地守护进程」按钮
    cleanup();
    useHarnessStore.setState({ executionMode: "cloud" });
    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
    fireEvent.click(screen.getByTestId("sidebar-switch-local-daemon-btn"));
    expect(switchToLocalDaemon).toHaveBeenCalledTimes(1);
  });

  it("会话 allowRemoteControl 为 false 时展示未开放接管态，隐藏接管按钮并拒绝接管与纠偏/中止 (#210)", async () => {
    const now = "2026-12-01T00:00:00.000Z";
    const closedControl = {
      controllerClientId: "client-device-a",
      controllerDeviceLabel: "设备 A · Safari",
      controlledAt: now,
      controlEpoch: 1,
      allowRemoteControl: false
    };
    const closedSession: SessionSummary = {
      id: "sess-remote-closed-210",
      title: "Closed Remote Control Task",
      status: "running",
      permissionMode: "auto",
      modelId: "m-mock",
      workspaceRoot: "/workspace",
      lastSeq: 3,
      createdAt: now,
      updatedAt: now,
      control: closedControl
    };

    const call = vi.fn(async (method: string) => {
      if (method === "session.takeoverControl") {
        throw new Error("该会话未开启远程接管，无法从其他窗口接手。");
      }
      if (method === "session.context") {
        return { categories: [], totalTokens: 128000, usedTokens: 1200, remainingTokens: 126800 };
      }
      return {};
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      leftSidebarOpen: true,
      authStatus: "authenticated",
      connected: true,
      clientId: "client-self",
      deviceLabel: "设备 B · Chrome",
      client: { call, subscribe: () => () => {} } as never,
      sessions: [closedSession],
      sessionGroups: [],
      activeSessionId: closedSession.id,
      activeSessionStatus: "running",
      activeSessionControl: closedControl,
      sessionControlTakenOverBy: null,
      takingOverControl: false,
      settings: {
        activeModelId: "m-mock",
        providers: [{ id: "p-mock", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "m-mock",
            providerId: "p-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        permissionMode: "auto",
        toolPermissionRules: { allow: [], ask: [], deny: [] },
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "cloud",
        gateways: [],
        worktreePreferences: {
          worktreeBranchPrefix: "th/",
          defaultUseWorktree: false,
          defaultAllowRemoteControl: false
        }
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const runningItem = screen.getByTestId(`sidebar-running-item-${closedSession.id}`);
    const statusBadge = screen.getByTestId(`session-status-badge-${closedSession.id}`);
    expect(runningItem.textContent).toContain("运行中 · 未开放接管");
    expect(runningItem.textContent).not.toContain("可接管");
    expect(statusBadge.textContent).toContain("运行中 · 未开放接管");
    expect(statusBadge.textContent).not.toContain("可接管");

    const observerBanner = screen.getByTestId("remote-control-observer-banner");
    expect(observerBanner.textContent).toContain("未开放远程接管");
    expect(screen.queryByTestId("remote-control-takeover-btn")).toBeNull();
    expect(screen.queryByTestId("remote-control-confirm-bar")).toBeNull();
    expect(screen.queryByLabelText("向运行中的助手发送补充指令")).toBeNull();
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();

    const composerInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    expect(composerInput.getAttribute("placeholder")).toBe("正在其他设备运行，未开放远程接管");
    fireEvent.change(composerInput, { target: { value: "禁止跨端发送" } });
    expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).disabled).toBe(true);

    let ok = true;
    await act(async () => {
      ok = await useHarnessStore.getState().takeoverSessionControl(closedSession.id);
    });
    expect(ok).toBe(false);
    expect(useHarnessStore.getState().takingOverControl).toBe(false);
    expect(useHarnessStore.getState().toastMessage?.text).toContain(
      "该会话未开启远程接管，无法从其他窗口接手。"
    );
    expect(useHarnessStore.getState().activeSessionControl).toEqual(closedControl);

    await act(async () => {
      await useHarnessStore.getState().steerRun("被拒绝的纠偏");
    });
    expect(useHarnessStore.getState().toastMessage?.text).toBe(
      "该会话未开启远程接管，无法从其他窗口接手。"
    );
    await act(async () => {
      await useHarnessStore.getState().abortRun();
    });
    expect(useHarnessStore.getState().toastMessage?.text).toBe(
      "该会话未开启远程接管，无法从其他窗口接手。"
    );
    expect(call).not.toHaveBeenCalledWith("session.steer", expect.anything());
    expect(call).not.toHaveBeenCalledWith("session.abort", expect.anything());
  });

  it("被接管后原设备点击收回恢复唯一控制权并同步使原接管端退回只读跟随；拦截失权端 sendMessage 与乱序旧 epoch 回滚 (#212)", async () => {
    const now = "2026-12-01T00:00:00.000Z";
    const takenOverControl = {
      controllerClientId: "client-b",
      controllerDeviceLabel: "设备 B · Chrome",
      controlledAt: now,
      controlEpoch: 2,
      allowRemoteControl: true
    };
    const runningSession: SessionSummary = {
      id: "sess-reclaim-212",
      title: "Reclaim Control Task",
      status: "running",
      permissionMode: "auto",
      modelId: "m-mock",
      workspaceRoot: "/workspace",
      lastSeq: 5,
      createdAt: now,
      updatedAt: now,
      control: takenOverControl
    };

    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.takeoverControl") {
        return {
          sessionId: String(params?.sessionId ?? runningSession.id),
          takenOver: true,
          control: {
            controllerClientId: "client-a",
            controllerDeviceLabel: "Web 工作台",
            controlledAt: now,
            controlEpoch: 3,
            allowRemoteControl: true
          },
          previousController: takenOverControl,
          session: {
            ...runningSession,
            control: {
              controllerClientId: "client-a",
              controllerDeviceLabel: "Web 工作台",
              controlledAt: now,
              controlEpoch: 3,
              allowRemoteControl: true
            }
          }
        };
      }
      if (method === "session.list") {
        // 模拟窗口聚焦迟到的旧 epoch=2 列表响应
        return [{ ...runningSession, control: takenOverControl }];
      }
      if (method === "session.context") {
        return { categories: [], totalTokens: 128000, usedTokens: 1200, remainingTokens: 126800 };
      }
      return {};
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      leftSidebarOpen: true,
      authStatus: "authenticated",
      connected: true,
      clientId: "client-a",
      deviceLabel: "设备 A · Safari",
      client: { call, subscribe: () => () => {} } as never,
      sessions: [runningSession],
      sessionGroups: [],
      activeSessionId: runningSession.id,
      activeSessionStatus: "running",
      activeSessionControl: takenOverControl,
      sessionControlTakenOverBy: {
        clientId: "client-b",
        deviceLabel: "设备 B · Chrome",
        takenOverAt: now
      },
      takingOverControl: false,
      settings: {
        activeModelId: "m-mock",
        providers: [{ id: "p-mock", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "m-mock",
            providerId: "p-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock",
            enabled: true,
            reasoningEffort: "medium",
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_384,
            temperature: 0.2,
            fallbackModels: []
          }
        ],
        systemInstructions: "",
        permissionMode: "auto",
        toolPermissionRules: { allow: [], ask: [], deny: [] },
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "cloud",
        gateways: [],
        worktreePreferences: {
          worktreeBranchPrefix: "th/",
          defaultUseWorktree: false,
          defaultAllowRemoteControl: true
        }
      }
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 原设备 A 处于被接管态：点「重新接管此会话」->「取消」不发 RPC -> 确认收回
    expect(screen.getByTestId("remote-control-taken-over-banner")).toBeTruthy();
    fireEvent.click(screen.getByTestId("remote-control-reclaim-btn"));
    expect(screen.getByTestId("remote-control-confirm-bar")).toBeTruthy();
    fireEvent.click(screen.getByTestId("remote-control-cancel-btn"));
    expect(call).not.toHaveBeenCalledWith("session.takeoverControl", expect.anything());
    expect(screen.getByTestId("remote-control-taken-over-banner")).toBeTruthy();

    fireEvent.click(screen.getByTestId("remote-control-reclaim-btn"));
    fireEvent.click(screen.getByTestId("remote-control-confirm-btn"));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.takeoverControl", {
        sessionId: runningSession.id,
        clientId: "client-a",
        deviceLabel: "Web 工作台"
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("remote-control-taken-over-banner")).toBeNull();
    });
    expect(useHarnessStore.getState().activeSessionControl?.controllerClientId).toBe("client-a");
    expect(useHarnessStore.getState().activeSessionControl?.controlEpoch).toBe(3);
    expect(useHarnessStore.getState().sessionControlTakenOverBy).toBeNull();
    expect(screen.getByLabelText("向运行中的助手发送补充指令")).toBeTruthy();
    expect(screen.getByRole("button", { name: "停止" })).toBeTruthy();

    // 2. 乱序旧 epoch=2 的 refreshSessions 与 control.transferred 不得回滚 epoch=3 控制权
    await act(async () => {
      await useHarnessStore.getState().refreshSessions();
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: runningSession.id,
        runId: "run-stale-212",
        seq: 6,
        timestamp: now,
        event: {
          type: "control.transferred",
          controllerClientId: "client-b",
          controllerDeviceLabel: "设备 B · Chrome",
          previousControllerClientId: "client-a",
          previousControllerDeviceLabel: "设备 A · Safari",
          controlEpoch: 2,
          reason: "remote_takeover"
        }
      });
    });
    expect(useHarnessStore.getState().activeSessionControl?.controllerClientId).toBe("client-a");
    expect(useHarnessStore.getState().activeSessionControl?.controlEpoch).toBe(3);
    expect(useHarnessStore.getState().sessionControlTakenOverBy).toBeNull();
    expect(screen.queryByTestId("remote-control-taken-over-banner")).toBeNull();

    // 3. 切换为设备 B 视角接收 epoch=3 收回广播：实时切回只读被接管态并拦截 steerRun/abortRun/sendMessage
    cleanup();
    useHarnessStore.setState({
      clientId: "client-b",
      deviceLabel: "设备 B · Chrome",
      sessions: [runningSession],
      activeSessionId: runningSession.id,
      activeSessionStatus: "running",
      activeSessionControl: takenOverControl,
      sessionControlTakenOverBy: null,
      client: { call, subscribe: () => () => {} } as never
    });
    render(<WorkbenchLayout platformBridge={bridge} />);

    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: runningSession.id,
        runId: "run-reclaim-212",
        seq: 7,
        timestamp: now,
        event: {
          type: "control.transferred",
          controllerClientId: "client-a",
          controllerDeviceLabel: "Web 工作台",
          previousControllerClientId: "client-b",
          previousControllerDeviceLabel: "设备 B · Chrome",
          controlEpoch: 3,
          reason: "remote_takeover"
        }
      });
    });

    expect(screen.getByTestId("remote-control-taken-over-banner").textContent).toContain("Web 工作台");
    expect(screen.getByTestId("remote-control-reclaim-btn")).toBeTruthy();
    expect(screen.queryByLabelText("向运行中的助手发送补充指令")).toBeNull();
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();

    await act(async () => {
      await useHarnessStore.getState().steerRun("被收回后非法纠偏");
      await useHarnessStore.getState().abortRun();
    });
    expect(call).not.toHaveBeenCalledWith("session.steer", expect.anything());
    expect(call).not.toHaveBeenCalledWith("session.abort", expect.anything());

    // 即使会话回落 idle 但仍处于 taken_over 只读态，sendMessage 也必须被控制权守卫拦截
    act(() => {
      useHarnessStore.setState({ activeSessionStatus: "idle" });
    });
    let sentWhileTakenOver = true;
    await act(async () => {
      sentWhileTakenOver = await useHarnessStore.getState().sendMessage("被接管只读态非法发送");
    });
    expect(sentWhileTakenOver).toBe(false);
    expect(useHarnessStore.getState().toastMessage?.text).toBe("当前会话正由其他设备控制，请先接管此会话。");
    expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());
  });
});

describe("#171 跨设备云端沙箱 Human Takeover、VNC 票据重签与 Desktop 复用视窗", () => {
  const initialStoreSnapshot = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    useHarnessStore.setState(initialStoreSnapshot, true);
  });

  it("设备 B 打开设备 A 控制的 awaiting_takeover 云端会话时自动申请 VNC 票据；收起重开自动重签；断连清除旧票据并支持重连；交还/取消直接生效", async () => {
    const issuedTickets: string[] = [];
    let ticketCounter = 0;
    const createWsTicket = vi.fn(async () => {
      ticketCounter += 1;
      const ticket = `vnc-ticket-171-${ticketCounter}`;
      issuedTickets.push(ticket);
      return { ticket, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    });
    const call = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
      if (method === "session.resumeTakeover") {
        return { resumed: true };
      }
      return {};
    });

    const viewportPropsLog: Array<{
      vncUrl: string;
      hasReconnect: boolean;
      onDisconnected?: () => void;
    }> = [];
    const renderTakeoverViewport = vi.fn(
      (props: {
        vncUrl: string;
        onConnected?: () => void;
        onDisconnected?: () => void;
        onRequestReconnect?: () => void;
        reconnecting?: boolean;
      }) => {
        viewportPropsLog.push({
          vncUrl: props.vncUrl,
          hasReconnect: typeof props.onRequestReconnect === "function",
          onDisconnected: props.onDisconnected
        });
        return (
          <div data-testid="shared-vnc-viewport">
            <span data-testid="shared-vnc-url">{props.vncUrl}</span>
            {props.onDisconnected && (
              <button
                type="button"
                data-testid="simulate-vnc-disconnect-btn"
                onClick={() => props.onDisconnected?.()}
              >
                模拟断开
              </button>
            )}
          </div>
        );
      }
    );

    const now = "2026-11-29T10:00:00.000Z";
    const remoteTakeoverSession: SessionSummary = {
      id: "sess-171-cross",
      title: "Cross-Device Takeover",
      status: "awaiting_takeover",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 3,
      createdAt: now,
      updatedAt: now,
      control: {
        controllerClientId: "client-device-a",
        controllerDeviceLabel: "设备 A",
        controlledAt: now,
        controlEpoch: 1,
        allowRemoteControl: true
      }
    };

    const takeoverDetail = {
      session: remoteTakeoverSession,
      events: [
        {
          sessionId: remoteTakeoverSession.id,
          runId: "run-171",
          seq: 1,
          timestamp: now,
          event: { type: "session.status", status: "awaiting_takeover", reason: "CAPTCHA" }
        },
        {
          sessionId: remoteTakeoverSession.id,
          runId: "run-171",
          seq: 2,
          timestamp: now,
          event: {
            type: "takeover.requested",
            interruptId: "int-171-cross",
            reason: "captcha",
            target: "browser",
            url: "https://portal.example.com/captcha",
            vncUrl: "ws://127.0.0.1:17721/vnc/ws-cloud-171",
            message: "请完成人机验证后交还 Agent。"
          }
        }
      ],
      todos: [],
      diffs: [],
      artifacts: [],
      environment: {
        hostLabel: "Cloud Sandbox",
        mode: "sandbox" as const,
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: true
      }
    };

    const fullCall = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") return takeoverDetail;
      return call(method, params as never);
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      authStatus: "authenticated",
      executionMode: "cloud",
      activeWorkspaceId: "ws-cloud-171",
      controlCenterUrl: "http://127.0.0.1:17721",
      clientId: "client-device-b",
      deviceLabel: "设备 B",
      connected: true,
      sessions: [remoteTakeoverSession],
      client: {
        call: fullCall,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as never,
      controlCenterClient: {
        getAccessToken: () => "cc-access-token-b",
        createWsTicket,
        patchWorkspacePreferences: vi.fn(async () => ({}))
      } as never
    });

    const bridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      renderTakeoverViewport
    });
    render(<WorkbenchLayout platformBridge={bridge} />);

    await act(async () => {
      await useHarnessStore.getState().selectSession(remoteTakeoverSession.id, true);
    });

    await waitFor(() => {
      expect(createWsTicket).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("shared-vnc-url").textContent).toBe(
        "ws://127.0.0.1:17721/vnc/ws-cloud-171?ticket=vnc-ticket-171-1"
      );
    });
    expect(viewportPropsLog[0]?.hasReconnect).toBe(true);

    // 仅收起面板：不发送 session.resumeTakeover，且立即清理已消费的一次性 ticket（不留可复用链接）
    fireEvent.click(screen.getByTestId("takeover-close-pane-btn"));
    expect(call).not.toHaveBeenCalledWith("session.resumeTakeover", expect.anything());
    const afterCollapse = useHarnessStore.getState();
    expect(afterCollapse.pendingInterrupt?.kind).toBe("takeover");
    if (afterCollapse.pendingInterrupt?.kind === "takeover") {
      expect(afterCollapse.pendingInterrupt.vncUrl).toBeUndefined();
    }
    expect(afterCollapse.takeoverVncBaseUrl).toBe("ws://127.0.0.1:17721/vnc/ws-cloud-171");

    // 重新展开面板：自动向中控申请全新一次性票据
    fireEvent.click(screen.getByTestId("composer-reopen-takeover-btn"));
    await waitFor(() => {
      expect(createWsTicket).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("shared-vnc-url").textContent).toBe(
        "ws://127.0.0.1:17721/vnc/ws-cloud-171?ticket=vnc-ticket-171-2"
      );
    });

    // 模拟 VNC 断连/票据失效：立刻清理旧票据 URL，渲染重连引导；点击「重新申请票据并连接」拿到第 3 张票据
    fireEvent.click(screen.getByTestId("simulate-vnc-disconnect-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("takeover-vnc-disconnected")).toBeTruthy();
    });
    const afterDisconnect = useHarnessStore.getState();
    if (afterDisconnect.pendingInterrupt?.kind === "takeover") {
      expect(afterDisconnect.pendingInterrupt.vncUrl).toBeUndefined();
    }

    fireEvent.click(screen.getByTestId("takeover-reconnect-vnc-btn"));
    await waitFor(() => {
      expect(createWsTicket).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId("shared-vnc-url").textContent).toBe(
        "ws://127.0.0.1:17721/vnc/ws-cloud-171?ticket=vnc-ticket-171-3"
      );
    });

    // 设备 B（虽非初始 controllerClientId）可直接点击「我已完成，交还 Agent」完成接管
    const completeBtn = screen.getByTestId("takeover-complete-btn") as HTMLButtonElement;
    expect(completeBtn.disabled).toBe(false);
    fireEvent.click(completeBtn);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.resumeTakeover", {
        sessionId: remoteTakeoverSession.id,
        interruptId: "int-171-cross",
        resolution: "resumed"
      });
    });

    // 状态清理：退出接管后面板收起、takeoverVncBaseUrl 清零
    await waitFor(() => {
      expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
    });
    expect(useHarnessStore.getState().takeoverVncBaseUrl).toBeNull();
  });

  it("设备 A 收到另一设备发来的 takeover.resolved 广播后自动收起接管界面与票据状态", async () => {
    const now = "2026-11-29T10:05:00.000Z";
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      authStatus: "authenticated",
      executionMode: "cloud",
      activeWorkspaceId: "ws-cloud-171",
      clientId: "client-device-a",
      activeSessionId: "sess-171-sync-a",
      activeSessionStatus: "awaiting_takeover",
      openPanels: ["browser"],
      browserAutoOpenedForTakeover: true,
      takeoverVncBaseUrl: "ws://127.0.0.1:17721/vnc/ws-cloud-171",
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-171-sync",
        reason: "login",
        url: "https://example.com/signin",
        vncUrl: "ws://127.0.0.1:17721/vnc/ws-cloud-171?ticket=old-ticket",
        message: "请完成登录"
      }
    });

    const bridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      renderTakeoverViewport: ({ vncUrl }) => <div data-testid="device-a-vnc">{vncUrl}</div>
    });
    render(<WorkbenchLayout platformBridge={bridge} />);
    expect(screen.getByTestId("device-a-vnc")).toBeTruthy();

    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: "sess-171-sync-a",
        runId: "run-171-sync",
        seq: 10,
        timestamp: now,
        event: {
          type: "control.transferred",
          controllerClientId: "client-device-b",
          controllerDeviceLabel: "设备 B",
          previousControllerClientId: "client-device-a",
          controlEpoch: 2,
          reason: "remote_takeover"
        }
      });
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: "sess-171-sync-a",
        runId: "run-171-sync",
        seq: 11,
        timestamp: now,
        event: {
          type: "takeover.resolved",
          interruptId: "int-171-sync",
          resolution: "resumed"
        }
      });
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: "sess-171-sync-a",
        runId: "run-171-sync",
        seq: 12,
        timestamp: now,
        event: {
          type: "session.status",
          status: "running",
          reason: "Takeover resolved"
        }
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
    });
    expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    expect(useHarnessStore.getState().takeoverVncBaseUrl).toBeNull();
  });

  it("Desktop 经云端会话入口切入 awaiting_takeover 会话时能注入 renderTakeoverViewport 并完成取消接管", async () => {
    const createWsTicket = vi.fn(async () => ({
      ticket: "desktop-cloud-takeover-ticket",
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    }));
    const call = vi.fn(async (method: string) => {
      if (method === "session.resumeTakeover") return { resumed: true };
      return {};
    });

    const renderTakeoverViewport = vi.fn(({ vncUrl }: { vncUrl: string }) => (
      <div data-testid="desktop-cloud-vnc-viewport">{vncUrl}</div>
    ));

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      authStatus: "authenticated",
      executionMode: "cloud",
      activeWorkspaceId: "ws-desktop-cloud-171",
      controlCenterUrl: "http://127.0.0.1:17721",
      clientId: "desktop-client-b",
      activeSessionId: "sess-desktop-cloud-takeover",
      activeSessionStatus: "awaiting_takeover",
      openPanels: ["browser"],
      browserAutoOpenedForTakeover: true,
      environment: {
        hostLabel: "云端沙箱",
        mode: "sandbox",
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: true
      },
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-desktop-cloud-171",
        reason: "login",
        url: "https://sso.example.com/login",
        vncUrl: "ws://127.0.0.1:17721/vnc/ws-desktop-cloud-171?ticket=desktop-cloud-takeover-ticket",
        message: "请在桌面端窗口内完成登录"
      },
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as never,
      controlCenterClient: {
        getAccessToken: () => "desktop-cc-token",
        createWsTicket
      } as never
    });

    const desktopBridge = createBrowserPlatformBridge({
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudWorkspaces: true,
      supportsCloudSessions: true,
      platform: "windows",
      localDaemonUrl: "http://127.0.0.1:14310",
      renderTakeoverViewport
    });

    render(<WorkbenchLayout platformBridge={desktopBridge} />);

    expect(await screen.findByTestId("desktop-cloud-vnc-viewport")).toBeTruthy();
    expect(screen.getByTestId("desktop-cloud-vnc-viewport").textContent).toContain(
      "ticket=desktop-cloud-takeover-ticket"
    );

    // 取消接管 -> 走 resolution: "aborted"
    fireEvent.click(screen.getByTestId("takeover-cancel-btn"));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.resumeTakeover", {
        sessionId: "sess-desktop-cloud-takeover",
        interruptId: "int-desktop-cloud-171",
        resolution: "aborted"
      });
    });
  });

  it("云端模式下 connectSandboxDesktopVnc 缺少中控凭证时严禁回退 /health 裸端点", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ vncEndpoint: "ws://127.0.0.1:6080" })));
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as typeof fetch;
    try {
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        executionMode: "cloud",
        activeWorkspaceId: "ws-cloud-171",
        client: {
          call: vi.fn(),
          subscribe: vi.fn(() => () => {}),
          uploadFile: vi.fn(),
          getBaseUrl: () => "http://127.0.0.1:17721"
        } as never,
        controlCenterClient: {
          getAccessToken: () => null,
          createWsTicket: vi.fn()
        } as never
      });

      const res = await useHarnessStore.getState().connectSandboxDesktopVnc();
      expect(res).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(useHarnessStore.getState().desktopVncError).toContain("票据");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("同会话同中断重刷新在途中收起接管面板后，selectSession 完成时不得强行重新展开", async () => {
    const sess = {
      id: "sess-171-race",
      title: "Takeover Race",
      status: "awaiting_takeover" as const,
      createdAt: "2026-11-29T10:00:00.000Z",
      updatedAt: "2026-11-29T10:00:00.000Z"
    };
    const takeoverEvents = [
      {
        sessionId: sess.id,
        seq: 1,
        timestamp: "2026-11-29T10:00:00.000Z",
        event: {
          type: "takeover.requested" as const,
          interruptId: "int-171-race",
          reason: "captcha" as const,
          target: "browser" as const,
          url: "https://example.com/verify",
          vncUrl: "ws://127.0.0.1:17721/vnc/ws-171",
          message: "完成验证码"
        }
      }
    ];
    let resolveDetail!: (value: unknown) => void;
    const call = vi.fn(async (method: string) => {
      if (method === "session.get") {
        return new Promise((resolve) => {
          resolveDetail = resolve;
        });
      }
      if (method === "session.events") {
        return { events: takeoverEvents };
      }
      if (method === "workspace.tree") return [];
      return {};
    });

    useHarnessStore.setState({
      authStatus: "authenticated",
      executionMode: "cloud",
      activeWorkspaceId: "ws-171",
      activeSessionId: sess.id,
      activeSessionStatus: "awaiting_takeover",
      openPanels: ["browser"],
      browserAutoOpenedForTakeover: true,
      takeoverVncBaseUrl: "ws://127.0.0.1:17721/vnc/ws-171",
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-171-race",
        reason: "captcha",
        target: "browser",
        url: "https://example.com/verify",
        message: "完成验证码"
      },
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as never,
      controlCenterClient: {
        getAccessToken: () => "cc-tok",
        createWsTicket: vi.fn(async () => ({ ticket: "t-race", expiresAt: "2026-11-29T12:00:00.000Z" }))
      } as never
    });

    const pendingSelect = useHarnessStore.getState().selectSession(sess.id, false);
    // 模拟 selectSession 异步请求在途时用户点击收起接管面板
    useHarnessStore.getState().togglePanel("browser");
    expect(useHarnessStore.getState().openPanels).not.toContain("browser");

    await act(async () => {
      resolveDetail({
        session: sess,
        events: takeoverEvents,
        todos: [],
        diffs: [],
        artifacts: []
      });
      await pendingSelect;
    });

    expect(useHarnessStore.getState().openPanels).not.toContain("browser");
    const pi = useHarnessStore.getState().pendingInterrupt;
    expect(pi?.kind).toBe("takeover");
    if (pi?.kind === "takeover") {
      expect(pi.vncUrl).toBeUndefined();
    }
  });

  it("allowRemoteControl 为 false 时设备 B 仍可在 awaiting_takeover 下交还/取消且关闭面板不误提交，设备 A 同步收起 (#211)", async () => {
    const createWsTicket = vi.fn(async () => ({
      ticket: "vnc-ticket-211-1",
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    }));
    const call = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
      if (method === "session.resumeTakeover") {
        return { resumed: true };
      }
      return {};
    });

    const now = "2026-12-01T10:00:00.000Z";
    const remoteClosedTakeoverSession: SessionSummary = {
      id: "sess-211-closed-takeover",
      title: "Closed Remote Control Takeover",
      status: "awaiting_takeover",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 3,
      createdAt: now,
      updatedAt: now,
      control: {
        controllerClientId: "client-device-a",
        controllerDeviceLabel: "设备 A",
        controlledAt: now,
        controlEpoch: 1,
        allowRemoteControl: false
      }
    };

    const takeoverDetail = {
      session: remoteClosedTakeoverSession,
      events: [
        {
          sessionId: remoteClosedTakeoverSession.id,
          runId: "run-211",
          seq: 1,
          timestamp: now,
          event: { type: "session.status", status: "awaiting_takeover", reason: "CAPTCHA" }
        },
        {
          sessionId: remoteClosedTakeoverSession.id,
          runId: "run-211",
          seq: 2,
          timestamp: now,
          event: {
            type: "takeover.requested",
            interruptId: "int-211-resumed",
            reason: "captcha",
            target: "browser",
            url: "https://portal.example.com/captcha",
            vncUrl: "ws://127.0.0.1:17721/vnc/ws-cloud-211",
            message: "请完成人机验证后交还 Agent。"
          }
        }
      ],
      todos: [],
      diffs: [],
      artifacts: [],
      environment: {
        hostLabel: "Cloud Sandbox",
        mode: "sandbox" as const,
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: true
      }
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      leftSidebarOpen: true,
      authStatus: "authenticated",
      executionMode: "cloud",
      activeWorkspaceId: "ws-cloud-211",
      controlCenterUrl: "http://127.0.0.1:17721",
      clientId: "client-device-b",
      deviceLabel: "设备 B",
      connected: true,
      sessions: [remoteClosedTakeoverSession],
      sessionGroups: [],
      client: {
        call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          if (method === "session.get") return takeoverDetail;
          return call(method, params);
        }),
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as never,
      controlCenterClient: {
        getAccessToken: () => "cc-access-token-b",
        createWsTicket,
        patchWorkspacePreferences: vi.fn(async () => ({}))
      } as never
    });

    const bridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      renderTakeoverViewport: ({ vncUrl }) => <div data-testid="shared-vnc-viewport-211">{vncUrl}</div>
    });
    render(<WorkbenchLayout platformBridge={bridge} />);

    await act(async () => {
      await useHarnessStore.getState().selectSession(remoteClosedTakeoverSession.id, true);
    });

    // 1. 侧边栏显示「待接管」（不出现「未开放接管」），隐藏观察者拦截条，输入区呈等待人工处理引导态
    const runningItem = screen.getByTestId(`sidebar-running-item-${remoteClosedTakeoverSession.id}`);
    const statusBadge = screen.getByTestId(`session-status-badge-${remoteClosedTakeoverSession.id}`);
    expect(runningItem.textContent).toContain("待接管");
    expect(runningItem.textContent).not.toContain("未开放接管");
    expect(statusBadge.textContent).toContain("待接管");
    expect(statusBadge.textContent).not.toContain("未开放接管");
    expect(screen.queryByTestId("remote-control-observer-banner")).toBeNull();
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).placeholder).toBe(
      "请先处理上方的待确认提示..."
    );

    // 2. 仅收起接管面板不得提交 resumeTakeover，重新展开后仍可点击「我已完成，交还 Agent」
    await waitFor(() => {
      expect(screen.getByTestId("browser-takeover-pane")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("takeover-close-pane-btn"));
    expect(call).not.toHaveBeenCalledWith("session.resumeTakeover", expect.anything());
    expect(useHarnessStore.getState().pendingInterrupt?.kind).toBe("takeover");

    fireEvent.click(screen.getByTestId("composer-reopen-takeover-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("browser-takeover-pane")).toBeTruthy();
    });

    const completeBtn = screen.getByTestId("takeover-complete-btn") as HTMLButtonElement;
    const cancelBtn = screen.getByTestId("takeover-cancel-btn") as HTMLButtonElement;
    expect(completeBtn.textContent).toContain("我已完成，交还 Agent");
    expect(cancelBtn.textContent).toContain("取消接管");
    expect(completeBtn.disabled).toBe(false);
    expect(cancelBtn.disabled).toBe(false);

    fireEvent.click(completeBtn);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.resumeTakeover", {
        sessionId: remoteClosedTakeoverSession.id,
        interruptId: "int-211-resumed",
        resolution: "resumed"
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
    });

    // 3. 另一中断下直接点击「取消接管」(aborted) 同样提交成功并收起面板
    act(() => {
      useHarnessStore.setState({
        activeSessionStatus: "awaiting_takeover",
        openPanels: ["browser"],
        browserAutoOpenedForTakeover: true,
        takeoverVncBaseUrl: "ws://127.0.0.1:17721/vnc/ws-cloud-211",
        pendingInterrupt: {
          kind: "takeover",
          interruptId: "int-211-aborted",
          reason: "login",
          target: "browser",
          url: "https://portal.example.com/login",
          vncUrl: "ws://127.0.0.1:17721/vnc/ws-cloud-211?ticket=t-211-abort",
          message: "请完成登录后交还 Agent。"
        }
      });
    });
    const cancelBtn2 = screen.getByTestId("takeover-cancel-btn") as HTMLButtonElement;
    fireEvent.click(cancelBtn2);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.resumeTakeover", {
        sessionId: remoteClosedTakeoverSession.id,
        interruptId: "int-211-aborted",
        resolution: "aborted"
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
    });

    // 4. 设备 A（allowRemoteControl=false 原控制器）收到 takeover.resolved 广播后同步收起面板并保持原控制权
    cleanup();
    useHarnessStore.setState(initialStoreSnapshot, true);
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      authStatus: "authenticated",
      executionMode: "cloud",
      activeWorkspaceId: "ws-cloud-211",
      clientId: "client-device-a",
      deviceLabel: "设备 A",
      activeSessionId: remoteClosedTakeoverSession.id,
      activeSessionStatus: "awaiting_takeover",
      activeSessionControl: remoteClosedTakeoverSession.control!,
      sessionControlTakenOverBy: null,
      openPanels: ["browser"],
      browserAutoOpenedForTakeover: true,
      takeoverVncBaseUrl: "ws://127.0.0.1:17721/vnc/ws-cloud-211",
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-211-resumed",
        reason: "captcha",
        target: "browser",
        url: "https://portal.example.com/captcha",
        vncUrl: "ws://127.0.0.1:17721/vnc/ws-cloud-211?ticket=old-211",
        message: "请完成人机验证后交还 Agent。"
      }
    });
    render(<WorkbenchLayout platformBridge={bridge} />);
    expect(screen.getByTestId("browser-takeover-pane")).toBeTruthy();

    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: remoteClosedTakeoverSession.id,
        runId: "run-211",
        seq: 10,
        timestamp: now,
        event: {
          type: "takeover.resolved",
          interruptId: "int-211-resumed",
          resolution: "resumed"
        }
      });
      useHarnessStore.getState().applyEventEnvelope({
        sessionId: remoteClosedTakeoverSession.id,
        runId: "run-211",
        seq: 11,
        timestamp: now,
        event: {
          type: "session.status",
          status: "running",
          reason: "Takeover resolved"
        }
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
    });
    expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
    expect(useHarnessStore.getState().takeoverVncBaseUrl).toBeNull();
    expect(useHarnessStore.getState().activeSessionControl?.controllerClientId).toBe("client-device-a");
    expect(useHarnessStore.getState().activeSessionControl?.controlEpoch).toBe(1);
    expect(useHarnessStore.getState().sessionControlTakenOverBy).toBeNull();
  });
});

describe("Issue #185: 精简工作台常驻控件 tooltip 与重复 Toast", () => {
  it("uses short concise tooltips without explanatory prose and omits worktree draft toast", async () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      init: prev.init,
      createNewSession: prev.createNewSession,
      showToast: prev.showToast
    };
    const createNewSessionSpy = vi.fn(async () => {});
    const showToastSpy = vi.fn();
    const now = new Date().toISOString();

    const wtSession: SessionSummary = {
      id: "sess-wt-185",
      title: "Worktree 会话",
      status: "idle",
      permissionMode: "auto",
      modelId: "m-185",
      workspaceRoot: "/tmp/wt-185",
      worktree: {
        path: "/tmp/wt-185",
        branch: "th/fix-185",
        repoRoot: "/repo"
      },
      lastSeq: 1,
      createdAt: now,
      updatedAt: now
    };

    try {
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        createNewSession: createNewSessionSpy,
        showToast: showToastSpy,
        authStatus: "authenticated",
        connected: true,
        leftSidebarOpen: true,
        rightInspectorOpen: false,
        activeSessionId: null,
        activeEphemeralSession: null,
        pendingSessionUseWorktree: false,
        sessions: [wtSession],
        settings: {
          activeModelId: "m-185",
          permissionMode: "auto",
          providers: [
            {
              id: "p-185",
              name: "OpenAI",
              type: "openai",
              enabled: true
            }
          ],
          models: [
            {
              id: "m-185",
              providerId: "p-185",
              provider: "openai",
              model: "gpt-4o",
              label: "GPT-4o",
              enabled: true,
              supportsReasoning: true,
              reasoningEffort: "medium",
              contextWindowTokens: 128_000,
              maxOutputTokens: 16_384,
              temperature: 0.2,
              fallbackModels: []
            }
          ],
          systemInstructions: "",
          autocompactThresholdRatio: 0.82,
          autocompactBufferRatio: 0.15,
          mcpServers: [],
          plugins: [],
          disabledSkillIds: [],
          disabledMemoryPaths: [],
          activeGatewayId: "local-daemon",
          gateways: []
        },
        environment: {
          hostLabel: "This computer",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["/repo"],
          activeRoot: "/repo",
          isGitRepo: true,
          gitRepoRoot: "/repo",
          gitBranch: "main",
          vncAvailable: false
        }
      });

      const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
      render(<WorkbenchLayout platformBridge={bridge} />);

      const ephemeralBtn = screen.getByTestId("sidebar-new-ephemeral-session-btn");
      expect(ephemeralBtn.getAttribute("aria-label")).toBe("新建临时会话");
      expect(ephemeralBtn.getAttribute("title")).toBe("新建临时会话");

      const worktreeNewBtn = screen.getByTestId("sidebar-new-worktree-session-btn");
      expect(worktreeNewBtn.getAttribute("aria-label")).toBe("新建 Worktree 对话");
      expect(worktreeNewBtn.getAttribute("title")).toBe("新建 Worktree 对话");
      fireEvent.click(worktreeNewBtn);
      expect(createNewSessionSpy).toHaveBeenCalledWith({ useWorktree: true });
      expect(showToastSpy).not.toHaveBeenCalledWith("已开启独立 Git Worktree 草稿会话");

      const draftWorktreeToggle = screen.getByTestId("composer-worktree-toggle");
      expect(draftWorktreeToggle.getAttribute("title")).toBeNull();

      const reasoningSelect = screen.getByTestId("session-reasoning-select");
      expect(reasoningSelect.getAttribute("aria-label")).toBe("会话推理深度");
      expect(reasoningSelect.getAttribute("title")).toBeNull();

      // 切换到已有 Worktree 会话：title 仅展示分支名，不展示路径与教学句；分享按钮 title 为「分享」
      await act(async () => {
        useHarnessStore.setState({ activeSessionId: wtSession.id });
      });
      const activeWorktreeToggle = screen.getByTestId("composer-worktree-toggle");
      expect(activeWorktreeToggle.getAttribute("title")).toBe("th/fix-185");
      expect(screen.getByTestId("header-share-session-btn").getAttribute("title")).toBe("分享");
      expect(screen.getByTestId("workbench-export-btn").getAttribute("title")).toBe("导出");

      // 切换到临时会话：结束按钮 title 为「结束临时会话」
      await act(async () => {
        useHarnessStore.setState({
          activeSessionId: null,
          activeEphemeralSession: {
            id: "ephem-185",
            title: "临时会话",
            status: "idle",
            permissionMode: "auto",
            modelId: "m-185",
            workspaceRoot: "/repo",
            lastSeq: 1,
            createdAt: now,
            updatedAt: now,
            isEphemeral: true
          }
        });
      });
      expect(screen.getByTestId("close-ephemeral-session-btn").getAttribute("title")).toBe("结束临时会话");
    } finally {
      useHarnessStore.setState(realActions);
    }
  });
});

describe("Issue #186: 精简空会话欢迎区、临时会话横幅与设置说明文案", () => {
  it("keeps empty welcome concise without @/+ tutorial, trims ephemeral banner, and omits settings mechanism prose", async () => {
    const prev = useHarnessStore.getState();
    const realInit = prev.init;
    const now = new Date().toISOString();

    try {
      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        authStatus: "authenticated",
        connected: true,
        leftSidebarOpen: false,
        rightInspectorOpen: false,
        activeSessionId: null,
        activeEphemeralSession: null,
        pendingSessionIsEphemeral: false,
        settings: {
          activeModelId: "m-186",
          permissionMode: "auto",
          providers: [
            {
              id: "p-186",
              name: "OpenAI",
              type: "openai",
              enabled: true
            }
          ],
          models: [
            {
              id: "m-186",
              providerId: "p-186",
              provider: "openai",
              model: "gpt-4o",
              label: "GPT-4o",
              enabled: true,
              supportsReasoning: true,
              reasoningEffort: "medium",
              contextWindowTokens: 128_000,
              maxOutputTokens: 16_384,
              temperature: 0.2,
              fallbackModels: []
            }
          ],
          systemInstructions: "",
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
      render(<WorkbenchLayout platformBridge={bridge} />);

      const welcome = screen.getByTestId("empty-session-welcome");
      expect(within(welcome).getByRole("heading", { name: "今天想一起完成什么？" })).toBeTruthy();
      expect(welcome.textContent).not.toContain("可以直接提出问题");
      expect(welcome.textContent).not.toContain("输入 @");

      // 切换为临时会话草稿态
      await act(async () => {
        useHarnessStore.setState({
          pendingSessionIsEphemeral: true,
          activeEphemeralSession: {
            id: "ephem-186",
            title: "临时会话",
            status: "idle",
            permissionMode: "auto",
            modelId: "m-186",
            workspaceRoot: "/repo",
            lastSeq: 0,
            createdAt: now,
            updatedAt: now,
            isEphemeral: true
          }
        });
      });

      const banner = screen.getByTestId("ephemeral-session-welcome-banner");
      expect(banner.textContent).toContain("临时会话");
      expect(within(banner).getByTestId("switch-to-normal-session-btn").textContent).toBe("切回普通对话");
      expect(banner.textContent).not.toContain("不会写入历史记录");
      expect(banner.textContent).not.toContain("全文索引");
      expect(banner.textContent).not.toContain("配额与审计管控");

      cleanup();
      render(<InstructionsAndMemoryPanel modalOpen={true} />);
      const instrPanel = screen.getByTestId("settings-instructions-panel");
      expect(instrPanel.textContent).toContain("自定义系统指令");
      expect(instrPanel.textContent).not.toContain("将在新对话与助手执行时持续生效");
    } finally {
      useHarnessStore.setState({ init: realInit });
    }
  });
});

describe("Issue #174: Human Takeover 一次性 VNC 票据失效重签、仅关闭面板不结束与 Desktop 云端接管视窗回归", () => {
  const initialStoreSnapshot174 = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useHarnessStore.setState(initialStoreSnapshot174, true);
  });

  function installFakeVncWebSocket() {
    const openedSocketUrls: string[] = [];
    const createdSockets: Array<{
      url: string;
      triggerClose: (code?: number, reason?: string) => void;
    }> = [];

    class FakeWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      url: string;
      protocol = "";
      binaryType: BinaryType = "arraybuffer";
      readyState = FakeWebSocket.CONNECTING;
      onopen: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: unknown) => void) | null = null;
      private listeners = new Map<string, Set<(ev: unknown) => void>>();

      constructor(url: string | URL) {
        this.url = String(url);
        openedSocketUrls.push(this.url);
        createdSockets.push({
          url: this.url,
          triggerClose: (code = 1006, reason = "ticket consumed") => {
            if (this.readyState === FakeWebSocket.CLOSED) return;
            this.readyState = FakeWebSocket.CLOSED;
            const ev = { type: "close", code, reason, wasClean: false };
            this.onclose?.(ev);
            for (const fn of this.listeners.get("close") ?? []) {
              fn(ev);
            }
          }
        });
      }

      addEventListener(type: string, fn: (ev: unknown) => void) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(fn);
      }

      removeEventListener(type: string, fn: (ev: unknown) => void) {
        this.listeners.get(type)?.delete(fn);
      }

      send(_data: unknown) {}

      close() {
        this.readyState = FakeWebSocket.CLOSED;
      }
    }

    vi.stubGlobal("WebSocket", FakeWebSocket);
    return { openedSocketUrls, createdSockets };
  }

  it("Desktop 云端会话注入真实 VncTakeoverViewport 后支持关闭/切面板/断连重签/重挂载不误结束，并由「我已完成，交还 Agent」恢复 running", async () => {
    const { openedSocketUrls, createdSockets } = installFakeVncWebSocket();
    let ticketSeq = 0;
    const createWsTicket = vi.fn(
      async (purpose: string, workspaceId?: string, sessionId?: string) => {
        ticketSeq += 1;
        const target = sessionId || workspaceId || "unknown";
        return {
          ticket: `desktop-ticket-${purpose}-${target}-${ticketSeq}`,
          expiresAt: new Date(Date.now() + 60_000).toISOString()
        };
      }
    );
    const call = vi.fn(async (method: string) => {
      if (method === "session.resumeTakeover") return { resumed: true };
      if (method === "workspace.tree") return [];
      return {};
    });

    const now = "2026-11-30T10:00:00.000Z";
    const cloudSess: SessionSummary = {
      id: "sess-desktop-174",
      title: "Desktop Cloud Takeover 174",
      status: "awaiting_takeover",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 2,
      createdAt: now,
      updatedAt: now,
      control: {
        controllerClientId: "web-device-a",
        controllerDeviceLabel: "Web 设备 A",
        controlledAt: now,
        controlEpoch: 1,
        allowRemoteControl: true
      }
    };
    const takeoverDetail = {
      session: cloudSess,
      events: [
        {
          sessionId: cloudSess.id,
          runId: "run-174",
          seq: 1,
          timestamp: now,
          event: { type: "session.status", status: "awaiting_takeover", reason: "CAPTCHA" }
        },
        {
          sessionId: cloudSess.id,
          runId: "run-174",
          seq: 2,
          timestamp: now,
          event: {
            type: "takeover.requested",
            interruptId: "int-desktop-174",
            reason: "captcha",
            target: "browser",
            url: "https://portal.example.com/captcha-174",
            vncUrl: "ws://127.0.0.1:17721/vnc/ws-desktop-174",
            message: "请在 Desktop 接管视窗内完成人机验证"
          }
        }
      ],
      todos: [],
      diffs: [
        {
          diffId: "diff-174",
          path: "README.md",
          diffText: "--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n",
          beforeText: "old\n",
          afterText: "new\n",
          createdAt: now
        }
      ],
      artifacts: [],
      environment: {
        hostLabel: "Cloud Sandbox",
        mode: "sandbox" as const,
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: true
      }
    };

    const fullCall = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.get") return takeoverDetail;
      return call(method);
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      refreshActiveCloudSessions: vi.fn(async () => {}),
      refreshSessions: vi.fn(async () => {}),
      authStatus: "authenticated",
      executionMode: "cloud",
      activeWorkspaceId: "ws-desktop-174",
      controlCenterUrl: "http://127.0.0.1:17721",
      clientId: "desktop-client-174",
      deviceLabel: "桌面端",
      connected: true,
      sessions: [cloudSess],
      client: {
        call: fullCall,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as never,
      controlCenterClient: {
        getAccessToken: () => "cc-desktop-token-174",
        createWsTicket,
        patchWorkspacePreferences: vi.fn(async () => ({})),
        updateWorkspacePreferences: vi.fn(async () => ({}))
      } as never
    });

    const desktopBridge = createBrowserPlatformBridge({
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudWorkspaces: true,
      supportsCloudSessions: true,
      platform: "windows",
      localDaemonUrl: "http://127.0.0.1:14310",
      renderTakeoverViewport: ({
        vncUrl,
        onConnected,
        onDisconnected,
        onRequestReconnect,
        reconnecting
      }) => (
        <VncTakeoverViewport
          vncUrl={vncUrl}
          onConnected={onConnected}
          onDisconnected={onDisconnected}
          onRequestReconnect={onRequestReconnect}
          reconnecting={reconnecting}
        />
      )
    });

    const view = render(<WorkbenchLayout platformBridge={desktopBridge} />);

    await act(async () => {
      await useHarnessStore.getState().selectSession(cloudSess.id, true);
    });

    expect(await screen.findByTestId("novnc-viewport-root")).toBeTruthy();
    expect(openedSocketUrls).toEqual([
      "ws://127.0.0.1:17721/vnc/ws-desktop-174?ticket=desktop-ticket-vnc-sess-desktop-174-1"
    ]);

    // 校验 #166 按钮文案：只允许「我已完成，交还 Agent」与「取消接管」
    const footer = screen.getByTestId("takeover-action-footer");
    expect(within(footer).getByTestId("takeover-complete-btn").textContent).toContain(
      "我已完成，交还 Agent"
    );
    expect(within(footer).getByTestId("takeover-cancel-btn").textContent).toContain("取消接管");
    expect(within(footer).queryByRole("button", { name: "继续" })).toBeNull();
    expect(within(footer).queryByRole("button", { name: "中止" })).toBeNull();

    // 1) 仅关闭接管面板 -> 不触发 session.resumeTakeover，清理已消费 ticket，重开签发第 2 张票据
    fireEvent.click(screen.getByTestId("takeover-close-pane-btn"));
    expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
    expect(call).not.toHaveBeenCalledWith("session.resumeTakeover", expect.anything());
    expect(useHarnessStore.getState().activeSessionStatus).toBe("awaiting_takeover");
    expect(useHarnessStore.getState().pendingInterrupt?.kind).toBe("takeover");

    fireEvent.click(screen.getByTestId("composer-reopen-takeover-btn"));
    expect(await screen.findByTestId("novnc-viewport-root")).toBeTruthy();
    expect(openedSocketUrls).toHaveLength(2);
    expect(openedSocketUrls[1]).toBe(
      "ws://127.0.0.1:17721/vnc/ws-desktop-174?ticket=desktop-ticket-vnc-sess-desktop-174-2"
    );

    // 2) 切换到 Diff 面板隐藏接管视窗 -> 同样不得触发 session.resumeTakeover，切回后重新签发第 3 张票据
    act(() => {
      useHarnessStore.getState().togglePanel("diff");
    });
    expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
    expect(call).not.toHaveBeenCalledWith("session.resumeTakeover", expect.anything());
    expect(useHarnessStore.getState().activeSessionStatus).toBe("awaiting_takeover");
    const afterSwitchDiff = useHarnessStore.getState().pendingInterrupt;
    expect(afterSwitchDiff?.kind).toBe("takeover");
    if (afterSwitchDiff?.kind === "takeover") {
      expect(afterSwitchDiff.vncUrl).toBeUndefined();
    }

    fireEvent.click(screen.getByTestId("composer-reopen-takeover-btn"));
    expect(await screen.findByTestId("novnc-viewport-root")).toBeTruthy();
    expect(openedSocketUrls).toHaveLength(3);
    expect(openedSocketUrls[2]).toBe(
      "ws://127.0.0.1:17721/vnc/ws-desktop-174?ticket=desktop-ticket-vnc-sess-desktop-174-3"
    );

    // 3) VNC 断连/票据失效 -> 展示断连重连界面，点击重新申请拿到第 4 张票据
    await act(async () => {
      createdSockets[2]?.triggerClose(4001, "ticket expired");
    });
    expect(await screen.findByTestId("takeover-vnc-disconnected")).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith("session.resumeTakeover", expect.anything());
    fireEvent.click(screen.getByTestId("takeover-reconnect-vnc-btn"));
    expect(await screen.findByTestId("novnc-viewport-root")).toBeTruthy();
    expect(openedSocketUrls).toHaveLength(4);
    expect(openedSocketUrls[3]).toBe(
      "ws://127.0.0.1:17721/vnc/ws-desktop-174?ticket=desktop-ticket-vnc-sess-desktop-174-4"
    );

    // 4) 卸载并重新渲染工作台（模拟退出视窗 / 页面刷新）-> 仍不发送 session.resumeTakeover 且保持 awaiting_takeover
    view.unmount();
    expect(call).not.toHaveBeenCalledWith("session.resumeTakeover", expect.anything());
    expect(useHarnessStore.getState().activeSessionStatus).toBe("awaiting_takeover");
    expect(useHarnessStore.getState().pendingInterrupt?.kind).toBe("takeover");

    render(<WorkbenchLayout platformBridge={desktopBridge} />);
    expect(screen.getByTestId("browser-takeover-pane")).toBeTruthy();

    // 5) 最终点击「我已完成，交还 Agent」-> resolution: "resumed"，状态切为 running 且清理票据
    fireEvent.click(screen.getByTestId("takeover-complete-btn"));
    await waitFor(() => {
      expect(fullCall).toHaveBeenCalledWith(
        "session.resumeTakeover",
        expect.objectContaining({
          sessionId: cloudSess.id,
          interruptId: "int-desktop-174",
          resolution: "resumed"
        })
      );
    });
    await waitFor(() => {
      expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
    });
    expect(useHarnessStore.getState().activeSessionStatus).toBe("running");
    expect(useHarnessStore.getState().takeoverVncBaseUrl).toBeNull();
  });

  it("Desktop 云端接管严禁向 VncTakeoverViewport 传入原始 6080 内网地址，并支持「取消接管」(aborted) (#174)", async () => {
    const { openedSocketUrls } = installFakeVncWebSocket();
    const createWsTicket = vi.fn(async () => ({
      ticket: "desktop-raw-guard-ticket-1",
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    }));
    const call = vi.fn(async (method: string) => {
      if (method === "session.resumeTakeover") return { resumed: true };
      return {};
    });

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      authStatus: "authenticated",
      executionMode: "cloud",
      activeWorkspaceId: "ws-raw-guard-174",
      controlCenterUrl: "http://127.0.0.1:17721",
      clientId: "desktop-raw-guard",
      connected: true,
      activeSessionId: "sess-raw-guard-174",
      activeSessionStatus: "awaiting_takeover",
      openPanels: ["browser"],
      browserAutoOpenedForTakeover: true,
      environment: {
        hostLabel: "Cloud Sandbox",
        mode: "sandbox",
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: true
      },
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-raw-guard-174",
        reason: "login",
        target: "browser",
        url: "https://sso.example.com/login",
        // 故意注入裸内网 6080 地址，验证前端拦截并改走中控一次性票据
        vncUrl: "ws://127.0.0.1:6080/websockify",
        message: "请完成登录后取消或交还"
      },
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:17721"
      } as never,
      controlCenterClient: {
        getAccessToken: () => "cc-raw-guard-token",
        createWsTicket
      } as never
    });

    const desktopBridge = createBrowserPlatformBridge({
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudWorkspaces: true,
      supportsCloudSessions: true,
      platform: "windows",
      localDaemonUrl: "http://127.0.0.1:14310",
      renderTakeoverViewport: ({
        vncUrl,
        onConnected,
        onDisconnected,
        onRequestReconnect,
        reconnecting
      }) => (
        <VncTakeoverViewport
          vncUrl={vncUrl}
          onConnected={onConnected}
          onDisconnected={onDisconnected}
          onRequestReconnect={onRequestReconnect}
          reconnecting={reconnecting}
        />
      )
    });

    render(<WorkbenchLayout platformBridge={desktopBridge} />);

    // 裸内网地址应立即被拦截，直到点击重连或走票据替换后才建连，且绝不能连向 :6080
    expect(screen.queryByTestId("novnc-viewport-root")).toBeNull();
    expect(openedSocketUrls).toEqual([]);

    await act(async () => {
      await useHarnessStore.getState().refreshTakeoverVncTicket();
    });

    expect(await screen.findByTestId("novnc-viewport-root")).toBeTruthy();
    expect(createWsTicket).toHaveBeenCalledWith("vnc", undefined, "sess-raw-guard-174");
    expect(openedSocketUrls).toEqual([
      "ws://127.0.0.1:17721/vnc/sess-raw-guard-174?ticket=desktop-raw-guard-ticket-1"
    ]);
    expect(openedSocketUrls.some((u) => u.includes("6080"))).toBe(false);

    // 点击「取消接管」走 resolution: "aborted" 并收起接管态
    fireEvent.click(screen.getByTestId("takeover-cancel-btn"));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.resumeTakeover", {
        sessionId: "sess-raw-guard-174",
        interruptId: "int-raw-guard-174",
        resolution: "aborted"
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
    });
    expect(useHarnessStore.getState().activeSessionStatus).toBe("running");
    expect(useHarnessStore.getState().takeoverVncBaseUrl).toBeNull();
  });

  it("设备 A 收到对端发送的 takeover.resolved(resumed 与 aborted) 后均立即收起接管态与票据状态 (#174)", async () => {
    const bridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      renderTakeoverViewport: ({ vncUrl }) => <div data-testid="sync-vnc-viewport">{vncUrl}</div>
    });

    for (const resolution of ["resumed", "aborted"] as const) {
      useHarnessStore.setState(initialStoreSnapshot174, true);
      const now = "2026-11-30T10:15:00.000Z";
      const sessionId = `sess-sync-174-${resolution}`;
      const interruptId = `int-sync-174-${resolution}`;

      useHarnessStore.setState({
        init: vi.fn(async () => {}),
        bootstrapControlCenter: vi.fn(async () => {}),
        authStatus: "authenticated",
        executionMode: "cloud",
        activeWorkspaceId: "ws-sync-174",
        clientId: "client-a-174",
        activeSessionId: sessionId,
        activeSessionStatus: "awaiting_takeover",
        activeEvents: [],
        lastSeenSeq: 0,
        openPanels: ["browser"],
        browserAutoOpenedForTakeover: true,
        takeoverVncBaseUrl: "ws://127.0.0.1:17721/vnc/ws-sync-174",
        pendingInterrupt: {
          kind: "takeover",
          interruptId,
          reason: resolution === "resumed" ? "captcha" : "login",
          target: "browser",
          url: "https://example.com/auth",
          vncUrl: "ws://127.0.0.1:17721/vnc/ws-sync-174?ticket=old-ticket-174",
          message: "等待接管完成"
        }
      });

      const rendered = render(<WorkbenchLayout platformBridge={bridge} />);
      expect(screen.getByTestId("browser-takeover-pane")).toBeTruthy();

      act(() => {
        useHarnessStore.getState().applyEventEnvelope({
          sessionId,
          runId: `run-${resolution}`,
          seq: 20,
          timestamp: now,
          event: {
            type: "takeover.resolved",
            interruptId,
            resolution
          }
        });
        useHarnessStore.getState().applyEventEnvelope({
          sessionId,
          runId: `run-${resolution}`,
          seq: 21,
          timestamp: now,
          event: {
            type: "session.status",
            status: "running",
            reason: "Takeover resolved"
          }
        });
      });

      await waitFor(() => {
        expect(screen.queryByTestId("browser-takeover-pane")).toBeNull();
      });
      expect(useHarnessStore.getState().pendingInterrupt).toBeNull();
      expect(useHarnessStore.getState().takeoverVncBaseUrl).toBeNull();
      expect(useHarnessStore.getState().activeSessionStatus).toBe("running");

      rendered.unmount();
    }
  });

  it("HarnessRpcClient.uploadFile 与 ComposerDock 在激活会话上传时透传 sessionId，草稿态省略且切会话不串号 (#175)", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "att-wt-1",
            kind: "file",
            name: "spec.pdf",
            path: "/.tracking-harness/uploads/1_spec.pdf",
            mimeType: "application/pdf",
            sizeBytes: 8
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "att-draft-2",
            kind: "file",
            name: "draft.md",
            path: "/.tracking-harness/uploads/2_draft.md",
            mimeType: "text/markdown",
            sizeBytes: 5
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const rpcClient = new HarnessRpcClient("http://127.0.0.1:14310");
    await rpcClient.uploadFile({
      name: "spec.pdf",
      contentBase64: "JVBERi0x",
      mimeType: "application/pdf",
      sessionId: "sess-wt-175"
    });
    await rpcClient.uploadFile({
      name: "draft.md",
      contentBase64: "IyBoaQ==",
      mimeType: "text/markdown"
    });

    const firstBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    const secondBody = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body));
    expect(firstBody.sessionId).toBe("sess-wt-175");
    expect("sessionId" in secondBody).toBe(false);
    fetchSpy.mockRestore();

    // 验证 ComposerDock 浏览器文件选择与桌面 pickFiles 均绑定触发时刻的 activeSessionId
    let resolveSlowUpload!: (ref: {
      id: string;
      kind: "file";
      name: string;
      path: string;
      mimeType?: string;
    }) => void;
    const uploadFile = vi.fn(
      (input: { name: string; contentBase64: string; mimeType?: string; sessionId?: string }) =>
        input.name === "slow-wt.pdf"
          ? new Promise<{
              id: string;
              kind: "file";
              name: string;
              path: string;
              mimeType?: string;
            }>((resolve) => {
              resolveSlowUpload = resolve;
            })
          : Promise.resolve({
              id: `att-${input.name}`,
              kind: "file" as const,
              name: input.name,
              path: `/.tracking-harness/uploads/${input.name}`,
              mimeType: input.mimeType
            })
    );

    const now = new Date().toISOString();
    useHarnessStore.setState({
      client: {
        call: vi.fn(async (method: string) => {
          if (method === "session.get") {
            return {
              session: {
                id: "sess-other-175",
                title: "Other Session",
                status: "idle",
                permissionMode: "auto",
                workspaceRoot: "/repo",
                lastSeq: 0,
                createdAt: now,
                updatedAt: now
              },
              events: [],
              todos: [],
              diffs: [],
              artifacts: [],
              context: null
            };
          }
          return {};
        }),
        subscribe: vi.fn(() => () => {}),
        uploadFile,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessionDrafts: {},
      sessions: [
        {
          id: "sess-wt-175",
          title: "Worktree 175",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo/.worktrees/wt-175",
          worktree: {
            path: "/repo/.worktrees/wt-175",
            branch: "feat/175",
            repoRoot: "/repo",
            baseBranch: "main",
            createdAt: now
          },
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        },
        {
          id: "sess-other-175",
          title: "Other Session",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-wt-175"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1) 激活 Worktree 会话上传：携带 sessionId = "sess-wt-175"，且中途切换到其他会话后仍保持原 sessionId
    const fileInput = screen.getByLabelText("上传文件或图片") as HTMLInputElement;
    const pdfRaw = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const pdfFile = new File([pdfRaw], "slow-wt.pdf", { type: "application/pdf" });
    Object.defineProperty(pdfFile, "arrayBuffer", { value: async () => pdfRaw.buffer });
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });

    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
    });
    expect(uploadFile.mock.calls[0]?.[0]).toEqual({
      name: "slow-wt.pdf",
      contentBase64: Buffer.from(pdfRaw).toString("base64"),
      mimeType: "application/pdf",
      sessionId: "sess-wt-175"
    });

    await act(async () => {
      await useHarnessStore.getState().selectSession("sess-other-175", true);
    });
    await act(async () => {
      resolveSlowUpload({
        id: "att-slow-wt",
        kind: "file",
        name: "slow-wt.pdf",
        path: "/.tracking-harness/uploads/slow-wt.pdf",
        mimeType: "application/pdf"
      });
    });

    // 2) 草稿空会话上传不传 sessionId 字段
    await act(async () => {
      useHarnessStore.setState({ activeSessionId: null, pendingAttachments: [] });
    });
    const mdRaw = new Uint8Array([0x23, 0x20, 0x68, 0x69]);
    const mdFile = new File([mdRaw], "draft-note.md", { type: "text/markdown" });
    Object.defineProperty(mdFile, "arrayBuffer", { value: async () => mdRaw.buffer });
    fireEvent.change(fileInput, { target: { files: [mdFile] } });

    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(2);
    });
    expect(uploadFile.mock.calls[1]?.[0]).toEqual({
      name: "draft-note.md",
      contentBase64: Buffer.from(mdRaw).toString("base64"),
      mimeType: "text/markdown"
    });
    expect("sessionId" in (uploadFile.mock.calls[1]?.[0] ?? {})).toBe(false);
  });
});

describe("P1 UX 文案克制与状态精简回归 (#195 #196 #201 #202 #203 #204 #206)", () => {
  const initialStoreSnapshotUx = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    useHarnessStore.setState(initialStoreSnapshotUx, true);
  });

  it("getTakeoverNextStepHint 仅返回简短原因，不重复按钮教学文案 (#201)", () => {
    for (const reason of ["captcha", "login", "mfa", "manual"] as const) {
      const hint = getTakeoverNextStepHint(reason, "browser");
      expect(hint.length).toBeGreaterThan(0);
      expect(hint).not.toContain("我已完成，交还 Agent");
      expect(hint).not.toContain("取消接管");
    }
    const desktopHint = getTakeoverNextStepHint("manual", "desktop");
    expect(desktopHint).toContain("未连接沙箱桌面实时画面");
    expect(desktopHint).not.toContain("我已完成，交还 Agent");
  });

  it("接管面板打开时 RightInspector 不渲染重复提示；收起后仅提供单个重开入口 (#206)", () => {
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    useHarnessStore.setState({
      activeSessionId: "sess-ux-206",
      activeSessionStatus: "awaiting_takeover",
      rightInspectorOpen: true,
      openPanels: ["browser"],
      environment: {
        hostLabel: "Cloud Sandbox",
        mode: "sandbox",
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: true
      },
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-ux-206",
        reason: "captcha",
        target: "browser",
        url: "https://example.com/verify",
        message: "需要完成验证码"
      }
    });

    const { rerender } = render(<RightInspector platformBridge={bridge} />);
    expect(screen.queryByTestId("inspector-takeover-alert")).toBeNull();
    expect(screen.queryByTestId("inspector-reopen-takeover-btn")).toBeNull();
    expect(screen.queryByTestId("inspector-browser-takeover-btn")).toBeNull();
    expect(screen.queryByTestId("inspector-desktop-takeover-btn")).toBeNull();

    // 收起接管面板后，仅显示单个「打开接管画面」入口
    act(() => {
      useHarnessStore.setState({ openPanels: [] });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    expect(screen.queryByTestId("inspector-takeover-alert")).toBeNull();
    const reopenBtn = screen.getByTestId("inspector-reopen-takeover-btn");
    expect(reopenBtn.textContent).toBe("打开接管画面");
    expect(screen.queryByTestId("inspector-browser-takeover-btn")).toBeNull();
    expect(screen.queryByTestId("inspector-desktop-takeover-btn")).toBeNull();

    fireEvent.click(reopenBtn);
    expect(useHarnessStore.getState().openPanels).toContain("browser");
  });

  it("RightInspector 在云端默认隐藏重复执行位置与保存预设，异常态保留设备状态；本机模式保留保存与预设 (#204/#344)", () => {
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const baseControl = {
      controllerClientId: "client-self-204",
      controllerDeviceLabel: "当前设备",
      controlledAt: "2026-11-30T00:00:00.000Z",
      controlEpoch: 1,
      allowRemoteControl: true
    };

    useHarnessStore.setState({
      clientId: "client-self-204",
      executionMode: "cloud",
      authStatus: "authenticated",
      activeSessionId: "sess-ux-204",
      activeSessionStatus: "idle",
      rightInspectorOpen: true,
      presets: [
        {
          id: "preset-cloud-should-hide",
          name: "旧预设",
          workspaceRoots: ["/workspace"],
          permissionMode: "auto",
          connectorIds: [],
          createdAt: "2026-12-04T00:00:00.000Z"
        }
      ],
      environment: {
        hostLabel: "云端 Super-agent",
        mode: "sandbox",
        platform: "linux-container",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        vncAvailable: true
      }
    });

    const { rerender } = render(<RightInspector platformBridge={bridge} />);
    expect(screen.getByTestId("environment-host-label").textContent).toBe("云端沙箱");
    expect(document.body.textContent).not.toContain("Super-agent");
    // 云端默认态去掉保存入口、预设列表与重复的执行位置卡片 (#344)
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    expect(screen.queryByText("环境预设")).toBeNull();
    expect(screen.queryByTestId("environment-execution-location")).toBeNull();
    expect(screen.queryByTestId("environment-control-holder")).toBeNull();

    // 本设备运行中：仍属于健康态，不出现「本窗口控制中」和策略旁白
    act(() => {
      useHarnessStore.setState({
        activeSessionStatus: "running",
        activeSessionControl: baseControl
      });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    expect(screen.queryByTestId("environment-control-holder")).toBeNull();
    expect(screen.queryByTestId("environment-execution-location")).toBeNull();

    // 观察者态：展示「正在其他设备运行」，不含「窗口」和重复「云端沙箱」
    act(() => {
      useHarnessStore.setState({
        activeSessionControl: {
          ...baseControl,
          controllerClientId: "client-other",
          controllerDeviceLabel: "MacBook Pro"
        }
      });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    const observerHolder = screen.getByTestId("environment-control-holder");
    expect(observerHolder.textContent).toBe("正在其他设备运行");
    expect(observerHolder.getAttribute("title")).toContain("MacBook Pro");
    expect(screen.getByTestId("environment-execution-location").textContent).not.toContain("窗口");
    expect(screen.getByTestId("environment-execution-location").textContent).not.toContain("云端沙箱");

    // 被接管态：展示「已在其他设备被接管」，不含「窗口」
    act(() => {
      useHarnessStore.setState({
        sessionControlTakenOverBy: {
          clientId: "client-other",
          deviceLabel: "iPad Safari",
          takenOverAt: "2026-11-30T00:00:01.000Z"
        }
      });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    const takenOverHolder = screen.getByTestId("environment-control-holder");
    expect(takenOverHolder.textContent).toBe("已在其他设备被接管");
    expect(takenOverHolder.getAttribute("title")).toContain("iPad Safari");
    expect(screen.getByTestId("environment-execution-location").textContent).not.toContain("窗口");

    // 切回本机模式：保留「保存」、环境预设列表与执行位置卡片
    act(() => {
      useHarnessStore.setState({
        executionMode: "local-daemon",
        authStatus: "unauthenticated",
        sessionControlTakenOverBy: null,
        activeSessionControl: null,
        environment: {
          hostLabel: "本机",
          mode: "local",
          platform: "win32",
          workspaceRoots: ["/repo/app"],
          activeRoot: "/repo/app",
          vncAvailable: false
        }
      });
    });
    rerender(<RightInspector platformBridge={bridge} />);
    expect(screen.getByTestId("environment-host-label").textContent).toBe("本机");
    expect(screen.getByRole("button", { name: "保存" })).toBeTruthy();
    expect(screen.getByText("环境预设")).toBeTruthy();
    expect(screen.getByTestId("environment-execution-location").textContent).toContain("本地守护进程");
  });

  it("设置与分组表单精简已能从控件看出的说明文案 (#203)", () => {
    useHarnessStore.setState({
      settingsModalOpen: true,
      leftSidebarOpen: true,
      themePreference: "system",
      theme: "light",
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        toolPermissionRules: { allow: [], ask: [], deny: [] },
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [],
        plugins: [],
        disabledSkillIds: [],
        disabledMemoryPaths: [],
        activeGatewayId: "local",
        gateways: []
      } as HarnessSettings,
      sessionGroups: [
        {
          id: "grp-ux-203",
          name: "架构设计",
          sortOrder: 0,
          createdAt: "2026-11-30T00:00:00.000Z",
          updatedAt: "2026-11-30T00:00:00.000Z"
        }
      ]
    });

    const { container: appearanceContainer } = render(<AppearancePreferencesSection embedded />);
    expect(appearanceContainer.textContent).not.toContain(
      "跟随系统会在操作系统切换浅色/深色模式时自动同步界面主题"
    );
    expect(appearanceContainer.textContent).not.toContain("同步缩放助手正文");
    expect(screen.getByTestId("theme-system-resolved").textContent).toContain("当前：");
    cleanup();

    const { container: worktreeContainer } = render(<WorktreePreferencesSection embedded />);
    expect(worktreeContainer.textContent).not.toContain(
      "配置在 Git 仓库下新建对话时的独立分支前缀"
    );
    expect(worktreeContainer.textContent).not.toContain(
      "开启后，运行中的会话可从其他设备或窗口查看状态并确认接管"
    );
    cleanup();

    const { container: keySourceContainer } = render(
      <ProviderKeySourceField
        providerType="openai"
        keySource="env"
        onKeySourceChange={vi.fn()}
        apiKey=""
        onApiKeyChange={vi.fn()}
        showApiKey={false}
        onToggleShowApiKey={vi.fn()}
        apiKeyEnv=""
        onApiKeyEnvChange={vi.fn()}
        apiKeyAriaLabel="API Key"
        apiKeyEnvAriaLabel="环境变量名"
      />
    );
    expect(keySourceContainer.textContent).not.toContain("不会将明文密钥写入本地 SQLite");
    expect(keySourceContainer.textContent).not.toContain("process.env.");
    expect(
      (screen.getByLabelText("环境变量名") as HTMLInputElement).getAttribute("placeholder")
    ).toBe("OPENAI_API_KEY");
    cleanup();

    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "分组设置：架构设计" }));
    const groupForm = screen.getByTestId("session-group-dialog-form");
    expect(groupForm.textContent).not.toContain("系统提示词注入顺序");
    expect(
      within(groupForm).getByLabelText("分组专属指令").getAttribute("placeholder")
    ).toBe("可选，仅对该分组会话生效");
  });

  it("displays skill allowedTools in Customize and allows selecting enabled skills via / palette (#207)", async () => {
    const skillsFixture: SkillSummary[] = [
      {
        id: "safe-audit",
        name: "safe-audit",
        description: "仅允许读取与检索代码的只读审查技能",
        path: "/skills/safe-audit/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 42,
        allowedTools: ["read_file", "grep"]
      },
      {
        id: "open-helper",
        name: "open-helper",
        description: "未限制工具集的通用技能",
        path: "/skills/open-helper/SKILL.md",
        scope: "global",
        enabled: true,
        tokensEstimate: 28
      },
      {
        id: "disabled-skill",
        name: "disabled-skill",
        description: "已停用技能不应出现在斜杠菜单",
        path: "/skills/disabled-skill/SKILL.md",
        scope: "project",
        enabled: false,
        tokensEstimate: 15,
        allowedTools: ["ls"]
      }
    ];

    const call = vi.fn(async (method: string) => {
      if (method === "skills.list") return skillsFixture;
      if (method === "skills.read") {
        return {
          id: "safe-audit",
          path: "/skills/safe-audit/SKILL.md",
          content: "---\nname: safe-audit\nallowed-tools:\n  - read_file\n  - grep\n---\n# Safe Audit",
          allowedTools: ["read_file", "grep"]
        };
      }
      if (method === "session.send") return { runId: "run-207", accepted: true };
      if (method === "session.list") return useHarnessStore.getState().sessions;
      return {};
    });

    const settings: HarnessSettings = {
      activeModelId: "p1::mock-echo-agent",
      providers: [{ id: "p1", name: "Mock", type: "mock", enabled: true }],
      models: [
        {
          id: "p1::mock-echo-agent",
          providerId: "p1",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Agent",
          enabled: true,
          reasoningEffort: "off",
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
      disabledSkillIds: ["disabled-skill"],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        setBaseUrl: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310",
        getTerminalWsUrl: () => "ws://127.0.0.1:14310/ws/terminal/s207"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      settings,
      skills: skillsFixture,
      memories: [],
      customizeModalOpen: true,
      settingsModalOpen: false,
      sessions: [
        {
          id: "sess-207",
          title: "Skill 207",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/ws",
          lastSeq: 0,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z"
        }
      ],
      activeSessionId: "sess-207",
      activeSessionStatus: "idle",
      pendingAttachments: []
    });

    // 1. Customize 详情区克制展示 allowedTools，未声明技能不渲染该区块
    render(<CustomizeModal />);
    const allowedBox = screen.getByTestId("skill-allowed-tools-safe-audit");
    expect(allowedBox.textContent).toContain("read_file");
    expect(allowedBox.textContent).toContain("grep");
    expect(screen.queryByTestId("skill-allowed-tools-open-helper")).toBeNull();
    cleanup();

    // 2. 工作台默认无「请选择技能」常驻引导；输入 / 后展示已启用技能，选中并发送时携带 skillId
    useHarnessStore.setState({ customizeModalOpen: false });
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    expect(document.body.textContent).not.toContain("请选择技能");

    const composerInput = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(composerInput, { target: { value: "/" } });
    const slashPalette = await screen.findByTestId("composer-slash-palette");
    expect(within(slashPalette).getByTestId("slash-skill-item-safe-audit")).toBeTruthy();
    expect(within(slashPalette).getByTestId("slash-skill-item-open-helper")).toBeTruthy();
    expect(within(slashPalette).queryByTestId("slash-skill-item-disabled-skill")).toBeNull();

    // 选中 /safe-audit 后填入前缀并关闭面板，续写正文发送
    fireEvent.click(within(slashPalette).getByTestId("slash-skill-item-safe-audit"));
    expect(composerInput.value).toBe("/safe-audit ");
    expect(screen.queryByTestId("composer-slash-palette")).toBeNull();

    fireEvent.change(composerInput, { target: { value: "/safe-audit 检查代码" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.send", {
        sessionId: "sess-207",
        content: "/safe-audit 检查代码",
        attachments: [],
        skillId: "safe-audit"
      });
    });

    // 3. 普通发送不携带 skillId 字段
    call.mockClear();
    fireEvent.change(composerInput, { target: { value: "普通消息不选用技能" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("session.send", {
        sessionId: "sess-207",
        content: "普通消息不选用技能",
        attachments: []
      });
    });
  });
});

describe("工作台粘贴与拖放附件上传 (#178)", () => {
  const initialStoreSnapshot178 = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    useHarnessStore.setState(initialStoreSnapshot178, true);
  });

  it("附件提取与校验工具函数正确处理命名、混合剪贴板、文件夹与体积超限", async () => {
    expect(hasDraggableFiles({ types: ["Files"], items: [], files: [] } as unknown as DataTransfer)).toBe(true);
    expect(hasDraggableFiles({ types: ["text/plain"], items: [], files: [] } as unknown as DataTransfer)).toBe(false);
    expect(
      hasDraggableFiles({
        types: [],
        items: [{ kind: "file" }],
        files: []
      } as unknown as DataTransfer)
    ).toBe(true);

    expect(resolveBrowserUploadFileName({ name: "clipboard.png", type: "image/png" })).toBe("clipboard.png");
    expect(resolveBrowserUploadFileName({ name: "README", type: "text/plain" })).toBe("README");
    expect(
      resolveBrowserUploadFileName({ name: "", type: "image/png" }, { now: 1700000000000, index: 0 })
    ).toBe("pasted-image-1700000000000.png");
    expect(
      resolveBrowserUploadFileName({ name: "blob", type: "image/webp" }, { now: 1700000000000, index: 2 })
    ).toBe("pasted-image-1700000000000-2.webp");
    expect(
      resolveBrowserUploadFileName({ name: "screenshot", type: "image/jpeg" }, { now: 1700000000000 })
    ).toBe("screenshot.jpg");

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const clipFile = new File([pngBytes], "clip.png", { type: "image/png" });
    const clipBatch = extractFilesFromClipboardData({
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => clipFile
        },
        {
          kind: "string",
          type: "text/plain",
          getAsFile: () => null
        }
      ],
      files: [clipFile],
      getData: () => ""
    } as unknown as DataTransfer);
    expect(clipBatch.files).toHaveLength(1);
    expect(clipBatch.failures).toEqual([]);
    expect(clipBatch.hasAttachmentPayload).toBe(true);

    // 粘贴纯图片或 Finder 文件名时阻止默认行为；含独立正文时放行正文并同步上传图片
    expect(
      shouldPreventPasteDefault({ getData: () => "" } as unknown as DataTransfer, clipBatch, true)
    ).toBe(true);
    expect(
      shouldPreventPasteDefault({ getData: () => "clip.png" } as unknown as DataTransfer, clipBatch, true)
    ).toBe(true);
    expect(
      shouldPreventPasteDefault({ getData: () => "请帮我看下这张图" } as unknown as DataTransfer, clipBatch, true)
    ).toBe(false);
    expect(
      shouldPreventPasteDefault({ getData: () => "请帮我看下这张图" } as unknown as DataTransfer, clipBatch, false)
    ).toBe(true);

    const dropFile = new File([new Uint8Array([1, 2, 3])], "note.txt", { type: "text/plain" });
    const dropBatch = extractFilesFromDataTransfer({
      items: [
        {
          kind: "file",
          type: "",
          webkitGetAsEntry: () => ({ isDirectory: true, name: "src-dir" }),
          getAsFile: () => null
        },
        {
          kind: "file",
          type: "text/plain",
          webkitGetAsEntry: () => ({ isDirectory: false, name: "note.txt" }),
          getAsFile: () => dropFile
        }
      ],
      files: [dropFile]
    } as unknown as DataTransfer);
    expect(dropBatch.files).toHaveLength(1);
    expect(dropBatch.files[0]?.name).toBe("note.txt");
    expect(dropBatch.failures).toHaveLength(1);
    expect(dropBatch.failures[0]).toContain("src-dir");
    expect(dropBatch.failures[0]).toContain("暂不支持拖放文件夹作为附件");

    // 体积超限在不调用 arrayBuffer 的情况下快速拦截
    const oversizedFile = new File([new Uint8Array([1])], "huge.bin", { type: "application/octet-stream" });
    Object.defineProperty(oversizedFile, "size", { value: MAX_ATTACHMENT_UPLOAD_BYTES + 1 });
    const readSpy = vi.fn(async () => new ArrayBuffer(1));
    Object.defineProperty(oversizedFile, "arrayBuffer", { value: readSpy });
    await expect(prepareBrowserFileForUpload(oversizedFile)).rejects.toThrow("文件体积超过 10 MB 上限");
    expect(readSpy).not.toHaveBeenCalled();

    // NotReadableError 转换为中文提示，普通异常消息保留
    const notReadable = new File([new Uint8Array([1])], "locked.png", { type: "image/png" });
    Object.defineProperty(notReadable, "arrayBuffer", {
      value: async () => {
        const err = new Error("permission denied");
        err.name = "NotReadableError";
        throw err;
      }
    });
    await expect(prepareBrowserFileForUpload(notReadable)).rejects.toThrow(
      "无法读取文件内容（permission denied）"
    );

    expect(formatUploadFailureReason(new TypeError("Failed to fetch"))).toBe("网络异常，无法连接上传服务");
    expect(formatUploadFailureReason(new Error("Payload Too Large"))).toBe("Payload Too Large");
  });

  it("在 Composer 粘贴剪贴板图片走统一上传流水线并支持仅附件发送，不误拦截纯文本与其他输入框", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const uploadFile = vi.fn(
      async (input: { name: string; contentBase64: string; mimeType?: string; sessionId?: string }) => ({
        id: "att-paste-1",
        kind: "image" as const,
        name: input.name,
        path: `/.tracking-harness/uploads/${input.name}`,
        mimeType: input.mimeType ?? "image/png",
        sizeBytes: pngBytes.byteLength
      })
    );
    const call = vi.fn(async (method: string) => {
      if (method === "session.send") {
        return { runId: "run-paste-1" };
      }
      return {};
    });

    const now = new Date().toISOString();
    useHarnessStore.setState({
      client: {
        call,
        subscribe: vi.fn(() => () => {}),
        uploadFile,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessionDrafts: {},
      settings: {
        permissionMode: "auto",
        activeModelId: "m-vision",
        providers: [{ id: "p1", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "m-vision",
            providerId: "p1",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Vision Model",
            enabled: true,
            supportsVision: true,
            supportsReasoning: false,
            supportedReasoningEfforts: [],
            reasoningEffort: "low",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          }
        ]
      } as unknown as HarnessSettings,
      sessions: [
        {
          id: "sess-paste-1",
          title: "Paste Session",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-paste-1"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;

    // 1) 纯文本粘贴不触发上传且不 preventDefault
    const textOnlyEventNotPrevented = fireEvent.paste(input, {
      clipboardData: {
        types: ["text/plain"],
        items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        files: [],
        getData: (t: string) => (t === "text/plain" ? "纯文本内容" : "")
      }
    });
    expect(textOnlyEventNotPrevented).toBe(true);
    expect(uploadFile).not.toHaveBeenCalled();

    // 2) 粘贴无名剪贴板图片：preventDefault 触发上传并透传 sessionId
    const unnamedImg = new File([pngBytes], "", { type: "image/png" });
    Object.defineProperty(unnamedImg, "arrayBuffer", { value: async () => pngBytes.buffer });
    const imgPasteNotPrevented = fireEvent.paste(input, {
      clipboardData: {
        types: ["Files"],
        items: [{ kind: "file", type: "image/png", getAsFile: () => unnamedImg }],
        files: [unnamedImg],
        getData: () => ""
      }
    });
    expect(imgPasteNotPrevented).toBe(false);

    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
    });
    expect(uploadFile.mock.calls[0]?.[0]).toMatchObject({
      contentBase64: Buffer.from(pngBytes).toString("base64"),
      mimeType: "image/png",
      sessionId: "sess-paste-1"
    });
    expect(uploadFile.mock.calls[0]?.[0]?.name).toMatch(/^pasted-image-\d+\.png$/);

    const attachBar = await screen.findByTestId("composer-attachments-bar");
    expect(attachBar.textContent).toContain(uploadFile.mock.calls[0]![0]!.name);

    // 3) 仅附件发送可成功提交 session.send
    const sendBtn = screen.getByRole("button", { name: "发送消息" });
    expect((sendBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "session.send",
        expect.objectContaining({
          sessionId: "sess-paste-1",
          content: "",
          attachments: [expect.objectContaining({ id: "att-paste-1", kind: "image" })]
        })
      );
    });

    // 4) 目录挂载输入框内的图片粘贴不被工作台拦截
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件夹" }));
    const folderInput = await screen.findByLabelText("工作区目录路径");
    const folderPasteNotPrevented = fireEvent.paste(folderInput, {
      clipboardData: {
        types: ["Files"],
        items: [{ kind: "file", type: "image/png", getAsFile: () => unnamedImg }],
        files: [unnamedImg],
        getData: () => ""
      }
    });
    expect(folderPasteNotPrevented).toBe(true);
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });

  it("拖放文件展示目标态浮层并在释放后按会话或草稿态上传，非文件拖拽不触发", async () => {
    const mdRaw = new Uint8Array([0x23, 0x20, 0x64, 0x72, 0x6f, 0x70]);
    const uploadFile = vi.fn(
      async (input: { name: string; contentBase64: string; mimeType?: string; sessionId?: string }) => ({
        id: `att-drop-${input.name}`,
        kind: "file" as const,
        name: input.name,
        path: `/.tracking-harness/uploads/${input.name}`,
        mimeType: input.mimeType
      })
    );

    const now = new Date().toISOString();
    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessionDrafts: {},
      sessions: [
        {
          id: "sess-drop-1",
          title: "Drop Session",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-drop-1"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const column = screen.getByTestId("main-conversation-column");
    const composerRoot = screen.getByTestId("composer-capsule").querySelector("form")!;

    // 1) 非文件拖拽不展示投放浮层
    fireEvent.dragEnter(column, {
      dataTransfer: { types: ["text/plain"], items: [], files: [], dropEffect: "none" }
    });
    expect(screen.queryByTestId("conversation-drop-overlay")).toBeNull();
    expect(column.getAttribute("data-drag-active")).toBe("false");

    // 2) 文件 dragEnter / dragOver 展示目标态浮层与高亮边框，dragLeave 离开后关闭
    fireEvent.dragEnter(column, {
      dataTransfer: { types: ["Files"], items: [{ kind: "file" }], files: [], dropEffect: "none" }
    });
    const overlay = await screen.findByTestId("conversation-drop-overlay");
    expect(overlay.textContent).toContain("释放以添加附件");
    expect(column.getAttribute("data-drag-active")).toBe("true");
    expect(composerRoot.getAttribute("data-drag-active")).toBe("true");

    fireEvent.dragLeave(column, { relatedTarget: null });
    expect(screen.queryByTestId("conversation-drop-overlay")).toBeNull();
    expect(column.getAttribute("data-drag-active")).toBe("false");
    expect(composerRoot.getAttribute("data-drag-active")).toBe("false");

    // 3) 激活会话拖放文件上传（携带 sessionId）
    const mdFile = new File([mdRaw], "dropped.md", { type: "text/markdown" });
    Object.defineProperty(mdFile, "arrayBuffer", { value: async () => mdRaw.buffer });
    fireEvent.dragOver(column, {
      dataTransfer: { types: ["Files"], items: [{ kind: "file" }], files: [mdFile], dropEffect: "none" }
    });
    expect(screen.getByTestId("conversation-drop-overlay")).toBeTruthy();

    fireEvent.drop(column, {
      dataTransfer: {
        types: ["Files"],
        items: [{ kind: "file", type: "text/markdown", getAsFile: () => mdFile }],
        files: [mdFile]
      }
    });
    expect(screen.queryByTestId("conversation-drop-overlay")).toBeNull();

    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
    });
    expect(uploadFile.mock.calls[0]?.[0]).toEqual({
      name: "dropped.md",
      contentBase64: Buffer.from(mdRaw).toString("base64"),
      mimeType: "text/markdown",
      sessionId: "sess-drop-1"
    });
    expect((await screen.findByTestId("composer-attachments-bar")).textContent).toContain("dropped.md");

    // 4) 草稿会话拖放文件省略 sessionId
    await act(async () => {
      useHarnessStore.setState({ activeSessionId: null, pendingAttachments: [] });
    });
    const draftFile = new File([mdRaw], "draft-drop.md", { type: "text/markdown" });
    Object.defineProperty(draftFile, "arrayBuffer", { value: async () => mdRaw.buffer });
    fireEvent.drop(column, {
      dataTransfer: {
        types: ["Files"],
        items: [{ kind: "file", type: "text/markdown", getAsFile: () => draftFile }],
        files: [draftFile]
      }
    });
    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(2);
    });
    expect("sessionId" in (uploadFile.mock.calls[1]?.[0] ?? {})).toBe(false);
  });

  it("混合批量拖放部分失败时保留成功项并展示中文原因，切会话立即清理拖放态与报错", async () => {
    let resolveSlowDrop!: (ref: {
      id: string;
      kind: "file";
      name: string;
      path: string;
      mimeType?: string;
    }) => void;
    const uploadFile = vi.fn(
      (input: { name: string; contentBase64: string; mimeType?: string; sessionId?: string }) => {
        if (input.name === "server-fail.png") {
          return Promise.reject(new Error("文件上传失败 (413)：Payload Too Large"));
        }
        if (input.name === "slow-drop.txt") {
          return new Promise<{
            id: string;
            kind: "file";
            name: string;
            path: string;
            mimeType?: string;
          }>((resolve) => {
            resolveSlowDrop = resolve;
          });
        }
        return Promise.resolve({
          id: `att-${input.name}`,
          kind: "file" as const,
          name: input.name,
          path: `/.tracking-harness/uploads/${input.name}`,
          mimeType: input.mimeType
        });
      }
    );

    const now = new Date().toISOString();
    useHarnessStore.setState({
      client: {
        call: vi.fn(async (method: string) => {
          if (method === "session.get") {
            return {
              session: {
                id: "sess-b-178",
                title: "Session B",
                status: "idle",
                permissionMode: "auto",
                workspaceRoot: "/repo",
                lastSeq: 0,
                createdAt: now,
                updatedAt: now
              },
              events: [],
              todos: [],
              diffs: [],
              artifacts: [],
              context: null
            };
          }
          return {};
        }),
        subscribe: vi.fn(() => () => {}),
        uploadFile,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      pendingAttachments: [],
      sessionDrafts: {},
      sessions: [
        {
          id: "sess-a-178",
          title: "Session A",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        },
        {
          id: "sess-b-178",
          title: "Session B",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      activeSessionId: "sess-a-178"
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    const column = screen.getByTestId("main-conversation-column");
    const hugeFile = new File([new Uint8Array([1])], "huge-video.bin", {
      type: "application/octet-stream"
    });
    Object.defineProperty(hugeFile, "size", { value: MAX_ATTACHMENT_UPLOAD_BYTES + 10 });

    const serverFailBytes = new Uint8Array([1, 2, 3]);
    const serverFailFile = new File([serverFailBytes], "server-fail.png", { type: "image/png" });
    Object.defineProperty(serverFailFile, "arrayBuffer", {
      value: async () => serverFailBytes.buffer
    });

    const okBytes = new Uint8Array([104, 105]);
    const okFile = new File([okBytes], "ok-note.txt", { type: "text/plain" });
    Object.defineProperty(okFile, "arrayBuffer", { value: async () => okBytes.buffer });

    // 1) 单次混合拖放：文件夹 + 超限文件 + 服务端报错文件 + 正常文件
    fireEvent.drop(column, {
      dataTransfer: {
        types: ["Files"],
        items: [
          {
            kind: "file",
            type: "",
            webkitGetAsEntry: () => ({ isDirectory: true, name: "docs-folder" }),
            getAsFile: () => null
          },
          { kind: "file", type: "application/octet-stream", getAsFile: () => hugeFile },
          { kind: "file", type: "image/png", getAsFile: () => serverFailFile },
          { kind: "file", type: "text/plain", getAsFile: () => okFile }
        ],
        files: [hugeFile, serverFailFile, okFile]
      }
    });

    const errAlert = await screen.findByTestId("composer-upload-error");
    expect(errAlert.getAttribute("role")).toBe("alert");
    expect(errAlert.textContent).toContain("docs-folder");
    expect(errAlert.textContent).toContain("暂不支持拖放文件夹作为附件");
    expect(errAlert.textContent).toContain("huge-video.bin");
    expect(errAlert.textContent).toContain("文件体积超过 10 MB 上限");
    expect(errAlert.textContent).toContain("server-fail.png");
    expect(errAlert.textContent).toContain("Payload Too Large");

    await waitFor(() => {
      expect(useHarnessStore.getState().pendingAttachments).toHaveLength(1);
    });
    expect(useHarnessStore.getState().pendingAttachments[0]?.name).toBe("ok-note.txt");

    // 2) 在拖拽高亮 + 报错同时可见时切换到另一个会话，状态均立即清空
    fireEvent.dragEnter(column, {
      dataTransfer: { types: ["Files"], items: [{ kind: "file" }], files: [], dropEffect: "none" }
    });
    expect(screen.getByTestId("conversation-drop-overlay")).toBeTruthy();

    await act(async () => {
      await useHarnessStore.getState().selectSession("sess-b-178", true);
    });
    expect(screen.queryByTestId("conversation-drop-overlay")).toBeNull();
    expect(screen.queryByTestId("composer-upload-error")).toBeNull();
    expect(useHarnessStore.getState().pendingAttachments).toHaveLength(0);

    // 3) 异步上传中途切回 Session A 并在上传完成前再切回 Session B，附件留在 Session B 草稿而不串号
    const slowBytes = new Uint8Array([97, 98]);
    const slowFile = new File([slowBytes], "slow-drop.txt", { type: "text/plain" });
    Object.defineProperty(slowFile, "arrayBuffer", { value: async () => slowBytes.buffer });
    fireEvent.drop(column, {
      dataTransfer: {
        types: ["Files"],
        items: [{ kind: "file", type: "text/plain", getAsFile: () => slowFile }],
        files: [slowFile]
      }
    });
    await waitFor(() => {
      expect(uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({ name: "slow-drop.txt", sessionId: "sess-b-178" })
      );
    });
    await act(async () => {
      await useHarnessStore.getState().selectSession("sess-a-178", true);
    });
    await act(async () => {
      resolveSlowDrop({
        id: "att-slow-drop",
        kind: "file",
        name: "slow-drop.txt",
        path: "/.tracking-harness/uploads/slow-drop.txt",
        mimeType: "text/plain"
      });
    });
    expect(useHarnessStore.getState().pendingAttachments.map((a) => a.name)).toEqual(["ok-note.txt"]);
    expect(
      useHarnessStore.getState().sessionDrafts["sess-b-178"]?.pendingAttachments.map((a) => a.name)
    ).toEqual(["slow-drop.txt"]);
  });
});

describe("对话图片缩略图与附件及文件树点击预览 (#179)", () => {
  const initialStoreSnapshot179 = useHarnessStore.getState();

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useHarnessStore.setState(initialStoreSnapshot179, true);
  });

  it("用户消息渲染图片缩略图并支持点击放大、Markdown 切换源码、PDF 不支持提示及 Composer 点击预览", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const now = "2026-12-01T00:00:00.000Z";
    const sess: SessionSummary = {
      id: "sess-179-chat",
      title: "Preview Chat 179",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };
    const imgAtt = {
      id: "att-179-img",
      kind: "image" as const,
      name: "mockup.png",
      path: "/.tracking-harness/uploads/mockup.png",
      mimeType: "image/png",
      sizeBytes: 68
    };
    const brokenImgAtt = {
      id: "att-179-broken-img",
      kind: "image" as const,
      name: "missing.png",
      path: "/.tracking-harness/uploads/missing.png",
      mimeType: "image/png",
      sizeBytes: 120
    };
    const mdAtt = {
      id: "att-179-md",
      kind: "file" as const,
      name: "spec.md",
      path: "/.tracking-harness/uploads/spec.md",
      mimeType: "text/markdown",
      sizeBytes: 256
    };
    const pdfAtt = {
      id: "att-179-pdf",
      kind: "file" as const,
      name: "manual.pdf",
      path: "/.tracking-harness/uploads/manual.pdf",
      mimeType: "application/pdf",
      sizeBytes: 4096
    };
    const pendingAtt = {
      id: "att-179-pending",
      kind: "file" as const,
      name: "draft-notes.txt",
      path: "/.tracking-harness/uploads/draft-notes.txt",
      mimeType: "text/plain",
      sizeBytes: 64
    };

    const previewCallSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.previewFile") {
        const targetPath = String(params?.path ?? "");
        if (targetPath === imgAtt.path) {
          return {
            path: imgAtt.path,
            name: "mockup.png",
            kind: "image",
            mimeType: "image/png",
            sizeBytes: 68,
            contentBase64: pngBase64
          };
        }
        if (targetPath === brokenImgAtt.path) {
          throw new Error("文件不存在或已被移除，无法预览。");
        }
        if (targetPath === mdAtt.path) {
          return {
            path: mdAtt.path,
            name: "spec.md",
            kind: "text",
            mimeType: "text/markdown",
            sizeBytes: 256,
            textContent: "# 设计说明\n\n这里是 **Markdown** 预览正文。",
            truncated: false
          };
        }
        if (targetPath === pdfAtt.path) {
          return {
            path: pdfAtt.path,
            name: "manual.pdf",
            kind: "unsupported",
            mimeType: "application/pdf",
            sizeBytes: 4096,
            reason: "暂不支持预览此文件类型。"
          };
        }
        if (targetPath === pendingAtt.path) {
          return {
            path: pendingAtt.path,
            name: "draft-notes.txt",
            kind: "text",
            mimeType: "text/plain",
            sizeBytes: 64,
            textContent: "待发送附件正文内容",
            truncated: false
          };
        }
      }
      if (method === "session.get") {
        return { session: sess, events: [], todos: [], diffs: [], artifacts: [], context: null };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: previewCallSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      pendingAttachments: [pendingAtt],
      messages: [],
      settings: {
        activeModelId: "prov-mock::mock-echo-agent",
        providers: [{ id: "prov-mock", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "prov-mock::mock-echo-agent",
            providerId: "prov-mock",
            provider: "mock",
            model: "mock-echo-agent",
            label: "Mock Echo",
            enabled: true,
            supportsVision: true,
            reasoningEffort: "low",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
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

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    const { container } = render(<WorkbenchLayout platformBridge={bridge} />);

    act(() => {
      useHarnessStore.getState().applyEventEnvelope({
        seq: 1,
        sessionId: sess.id,
        runId: "run-179-1",
        timestamp: now,
        event: {
          type: "message.user",
          messageId: "u-179-1",
          content: "请查看截图与附件",
          attachments: [imgAtt, brokenImgAtt, mdAtt, pdfAtt]
        }
      });
    });

    // 1. 对话图片附件渲染真实缩略图，缺失图片降级为图标占位不崩溃
    const thumbImg = await waitFor(() => {
      const el = container.querySelector('[data-testid="chat-image-thumbnail"]') as HTMLImageElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(thumbImg.getAttribute("src")).toBe(`data:image/png;base64,${pngBase64}`);
    expect(thumbImg.getAttribute("alt")).toBe("mockup.png");

    await waitFor(() => {
      const brokenCard = container.querySelector(
        `[data-attachment-id="${brokenImgAtt.id}"] [data-testid="chat-image-fallback"]`
      );
      expect(brokenCard).toBeTruthy();
    });

    // 2. 点击缩略图打开大图预览弹窗，复用缓存不重复发 RPC
    const callsBeforeModal = previewCallSpy.mock.calls.filter(
      (c) => c[0] === "workspace.previewFile" && (c[1] as { path?: string })?.path === imgAtt.path
    ).length;
    fireEvent.click(container.querySelector(`[data-attachment-id="${imgAtt.id}"]`)!);
    const modal = await screen.findByTestId("file-preview-modal");
    const previewImage = within(modal).getByTestId("file-preview-image") as HTMLImageElement;
    expect(previewImage.getAttribute("src")).toBe(`data:image/png;base64,${pngBase64}`);
    const callsAfterModal = previewCallSpy.mock.calls.filter(
      (c) => c[0] === "workspace.previewFile" && (c[1] as { path?: string })?.path === imgAtt.path
    ).length;
    expect(callsAfterModal).toBe(callsBeforeModal);
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));

    // 3. 点击 Markdown 附件打开预览并支持切换源码
    fireEvent.click(container.querySelector(`[data-attachment-id="${mdAtt.id}"]`)!);
    await screen.findByTestId("file-preview-markdown");
    expect(screen.getByTestId("file-preview-markdown").textContent).toContain("Markdown");
    fireEvent.click(screen.getByTestId("file-preview-mode-source"));
    expect(screen.getByTestId("file-preview-text").textContent).toContain("# 设计说明");
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));

    // 4. 点击 PDF 附件显示「暂不支持预览」而非乱码
    fireEvent.click(container.querySelector(`[data-attachment-id="${pdfAtt.id}"]`)!);
    const unsupportedBox = await screen.findByTestId("file-preview-unsupported");
    expect(unsupportedBox.textContent).toContain("暂不支持预览");
    expect(screen.queryByTestId("file-preview-text")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));

    // 5. Composer 待发送附件栏点击文件名也可弹出预览
    fireEvent.click(screen.getByTestId("composer-attachment-preview-btn"));
    const pendingPreview = await screen.findByTestId("file-preview-text");
    expect(pendingPreview.textContent).toContain("待发送附件正文内容");
  });

  it("FileTreePane 点击图片显示图片预览、点击文本显示正文、点击 PDF 显示暂不支持预览并支持放大弹窗 (#179)", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const treeNodes = [
      { name: "preview.png", path: "/preview.png", kind: "file" as const, size: 68 },
      { name: "app.ts", path: "/app.ts", kind: "file" as const, size: 32 },
      { name: "doc.pdf", path: "/doc.pdf", kind: "file" as const, size: 512 }
    ];

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.tree") return treeNodes;
      if (method === "workspace.previewFile") {
        const targetPath = String(params?.path ?? "");
        if (targetPath === "/preview.png") {
          return {
            path: "/preview.png",
            name: "preview.png",
            kind: "image",
            mimeType: "image/png",
            sizeBytes: 68,
            contentBase64: pngBase64
          };
        }
        if (targetPath === "/app.ts") {
          return {
            path: "/app.ts",
            name: "app.ts",
            kind: "text",
            mimeType: "text/plain",
            sizeBytes: 32,
            textContent: "export const ready = true;",
            truncated: false
          };
        }
        if (targetPath === "/doc.pdf") {
          return {
            path: "/doc.pdf",
            name: "doc.pdf",
            kind: "unsupported",
            mimeType: "application/pdf",
            sizeBytes: 512,
            reason: "暂不支持预览此文件类型。"
          };
        }
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      workspaceTree: treeNodes,
      activeSessionId: "sess-ft-179",
      filePreviewTarget: null
    });

    render(
      <ContextMenuProvider>
        <FileTreePane />
        <FilePreviewModal />
      </ContextMenuProvider>
    );

    // 1. 点击图片 -> 渲染 <img> 而非 <pre> 或 [base64:]
    fireEvent.click(screen.getByText("preview.png"));
    const treeImg = (await screen.findByTestId("file-tree-preview-image")) as HTMLImageElement;
    expect(treeImg.getAttribute("src")).toBe(`data:image/png;base64,${pngBase64}`);
    expect(screen.queryByTestId("file-tree-preview-text")).toBeNull();

    // 点击放大按钮 -> 打开大图预览弹窗
    fireEvent.click(screen.getByTestId("file-tree-preview-expand-btn"));
    expect((await screen.findByTestId("file-preview-image")).getAttribute("src")).toBe(
      `data:image/png;base64,${pngBase64}`
    );
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));

    // 2. 点击 .ts 文本 -> 显示可读正文
    fireEvent.click(screen.getByText("app.ts"));
    const treeText = await screen.findByTestId("file-tree-preview-text");
    expect(treeText.textContent).toContain("export const ready = true;");

    // 3. 点击 .pdf -> 显示「暂不支持预览」
    fireEvent.click(screen.getByText("doc.pdf"));
    const treeUnsupported = await screen.findByTestId("file-tree-preview-unsupported");
    expect(treeUnsupported.textContent).toContain("暂不支持预览");
    expect(screen.queryByTestId("file-tree-preview-text")).toBeNull();
  });

  it("HarnessRpcClient.readWorkspaceFileBinary 与 uploadWorkspaceFile 读取原始字节并上传到会话 (#209)", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              path: "/assets/diagram.png",
              content: "",
              encoding: "base64",
              contentBase64: pngBase64,
              mimeType: "image/png",
              sizeBytes: 68
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "att-ws-209",
            kind: "image",
            name: "diagram.png",
            path: "/.tracking-harness/uploads/1_diagram.png",
            mimeType: "image/png",
            sizeBytes: 68
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    try {
      const rpcClient = new HarnessRpcClient("http://127.0.0.1:14310");
      const att = await rpcClient.uploadWorkspaceFile({
        path: "/assets/diagram.png",
        sessionId: "sess-209-client"
      });
      expect(att.kind).toBe("image");
      expect(att.mimeType).toBe("image/png");
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      const rpcPayload = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
      expect(rpcPayload.method).toBe("workspace.readFile");
      expect(rpcPayload.params).toEqual({
        path: "/assets/diagram.png",
        sessionId: "sess-209-client",
        encoding: "base64"
      });

      const uploadPayload = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body));
      expect(uploadPayload).toEqual({
        name: "diagram.png",
        contentBase64: pngBase64,
        mimeType: "image/png",
        sessionId: "sess-209-client"
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("FileTreePane 支持将工作区普通文件与图片「添加为附件」至待发送附件，目录不显示该入口，失败显示中文提示 (#209)", async () => {
    const now = "2026-12-01T00:00:00.000Z";
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const webpBase64 = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20
    ]).toString("base64");
    const mdBase64 = Buffer.from("# 架构说明\n\n从文件树添加附件\n", "utf8").toString("base64");

    const treeNodes = [
      {
        name: "docs",
        path: "/docs",
        kind: "directory" as const,
        children: [{ name: "spec.md", path: "/docs/spec.md", kind: "file" as const, size: 32 }]
      },
      {
        name: "assets",
        path: "/assets",
        kind: "directory" as const,
        children: [
          { name: "shot.png", path: "/assets/shot.png", kind: "file" as const, size: 68 },
          { name: "banner.webp", path: "/assets/banner.webp", kind: "file" as const, size: 16 }
        ]
      },
      { name: "gone.txt", path: "/gone.txt", kind: "file" as const, size: 10 }
    ];

    const sess: SessionSummary = {
      id: "sess-ft-attach-209",
      title: "FileTree Attach 209",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now
    };

    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.tree") return treeNodes;
      if (method === "workspace.readFile" && params?.encoding === "base64") {
        const targetPath = String(params.path ?? "");
        if (targetPath === "/docs/spec.md") {
          return {
            path: "/docs/spec.md",
            content: "",
            encoding: "base64",
            contentBase64: mdBase64,
            mimeType: "text/markdown",
            sizeBytes: 32
          };
        }
        if (targetPath === "/assets/shot.png") {
          return {
            path: "/assets/shot.png",
            content: "",
            encoding: "base64",
            contentBase64: pngBase64,
            mimeType: "image/png",
            sizeBytes: 68
          };
        }
        if (targetPath === "/assets/banner.webp") {
          return {
            path: "/assets/banner.webp",
            content: "",
            encoding: "base64",
            contentBase64: webpBase64,
            mimeType: "image/webp",
            sizeBytes: 16
          };
        }
        if (targetPath === "/gone.txt") {
          throw new Error("文件不存在或已被移除，无法读取。");
        }
      }
      if (method === "workspace.previewFile") {
        const targetPath = String(params?.path ?? "");
        if (targetPath === "/assets/banner.webp") {
          return {
            path: "/assets/banner.webp",
            name: "banner.webp",
            kind: "image",
            mimeType: "image/webp",
            sizeBytes: 16,
            contentBase64: webpBase64
          };
        }
      }
      if (method === "session.get") {
        return { session: sess, events: [], todos: [], diffs: [], artifacts: [], context: null };
      }
      return {};
    });

    const uploadFileSpy = vi.fn(
      async (input: { name: string; contentBase64: string; mimeType?: string; sessionId?: string }) => ({
        id: `att-${input.name}`,
        kind: (input.mimeType?.startsWith("image/") ? "image" : "file") as "image" | "file",
        name: input.name,
        path: `/.tracking-harness/uploads/${input.name}`,
        mimeType: input.mimeType,
        sizeBytes: Buffer.from(input.contentBase64, "base64").byteLength
      })
    );

    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: uploadFileSpy,
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      activeSessionStatus: "idle",
      workspaceTree: treeNodes,
      openPanels: ["files"],
      pendingAttachments: [],
      sessionDrafts: {},
      toastMessage: null,
      settings: {
        activeModelId: "prov-m::text-only",
        providers: [{ id: "prov-m", name: "Mock", type: "mock", enabled: true }],
        models: [
          {
            id: "prov-m::text-only",
            providerId: "prov-m",
            provider: "mock",
            model: "mock-echo-agent",
            label: "纯文本模型",
            enabled: true,
            supportsVision: false,
            reasoningEffort: "low",
            contextWindowTokens: 32000,
            maxOutputTokens: 4096,
            temperature: 0.2,
            fallbackModels: []
          },
          {
            id: "prov-m::vision",
            providerId: "prov-m",
            provider: "mock",
            model: "mock-echo-agent",
            label: "视觉模型",
            enabled: true,
            supportsVision: true,
            reasoningEffort: "low",
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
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

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // 1. 目录节点右键菜单不应出现「添加为附件」
    const docsDirBtn = screen.getByRole("button", { name: "docs" });
    fireEvent.contextMenu(docsDirBtn);
    expect(screen.getByText("在对话中引用 (@路径)")).toBeTruthy();
    expect(screen.queryByText("添加为附件")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });

    // 2. 普通文件右键点击「添加为附件」-> 经 base64 读取并上传到待发送附件，不插入 @路径，不产生多余状态条
    const filesPane = screen.getByLabelText("文件浏览");
    const specFileBtn = within(filesPane).getByText("spec.md");
    fireEvent.contextMenu(specFileBtn);
    fireEvent.click(screen.getByText("添加为附件"));

    await waitFor(() => {
      expect(uploadFileSpy).toHaveBeenCalledTimes(1);
    });
    expect(callSpy).toHaveBeenCalledWith("workspace.readFile", {
      path: "/docs/spec.md",
      sessionId: sess.id,
      encoding: "base64"
    });
    expect(uploadFileSpy.mock.calls[0]?.[0]).toEqual({
      name: "spec.md",
      contentBase64: mdBase64,
      mimeType: "text/markdown",
      sessionId: sess.id
    });

    const attachBar = await screen.findByTestId("composer-attachments-bar");
    expect(within(attachBar).getByText("spec.md")).toBeTruthy();
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByTestId("workbench-toast")).toBeNull();
    expect(screen.queryByText(/已添加附件/)).toBeNull();

    // 3. 图片文件右键「添加为附件」与预览头按钮添加图片 -> kind=image 且保留准确 mimeType，触发视觉不支持提示
    fireEvent.contextMenu(within(filesPane).getByText("shot.png"));
    fireEvent.click(screen.getByText("添加为附件"));
    await waitFor(() => {
      expect(uploadFileSpy).toHaveBeenCalledTimes(2);
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "shot.png",
          kind: "image",
          mimeType: "image/png"
        })
      ])
    );
    expect(await screen.findByTestId("vision-unsupported-warning")).toBeTruthy();

    // 点击文件选中预览再点击头部回形针按钮添加 .webp 图片
    fireEvent.click(within(filesPane).getByText("banner.webp"));
    const previewAttachBtn = await screen.findByTestId("file-tree-preview-attach-btn");
    fireEvent.click(previewAttachBtn);
    await waitFor(() => {
      expect(uploadFileSpy).toHaveBeenCalledTimes(3);
    });
    expect(useHarnessStore.getState().pendingAttachments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "banner.webp",
          kind: "image",
          mimeType: "image/webp"
        })
      ])
    );

    // 4. 读取失败时展示简短简体中文错误提示且不增添无效附件
    const countBeforeError = useHarnessStore.getState().pendingAttachments.length;
    fireEvent.contextMenu(within(filesPane).getByText("gone.txt"));
    fireEvent.click(screen.getByText("添加为附件"));
    const errAlert = await screen.findByTestId("composer-upload-error");
    expect(errAlert.textContent).toContain("gone.txt");
    expect(errAlert.textContent).toContain("文件不存在或已被移除");
    expect(useHarnessStore.getState().pendingAttachments.length).toBe(countBeforeError);
  });
});

describe("#223 会话列表与点开对话过渡骨架加载态（云端与本机）", () => {
  const initialStoreSnapshot = useHarnessStore.getState();

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    cleanup();
    useHarnessStore.setState(initialStoreSnapshot, true);
  });

  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeSessionSummary(overrides: Partial<SessionSummary> & { id: string; title: string }): SessionSummary {
    const now = "2026-12-01T00:00:00.000Z";
    return {
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 0,
      createdAt: now,
      updatedAt: now,
      ...overrides
    };
  }

  for (const mode of ["local-daemon", "cloud"] as const) {
    it(`${mode} 模式下 session.list 在 150ms 内返回不闪骨架且不闪「暂无对话记录」，超时后展示列表骨架并在返回空态/列表后切换`, async () => {
      vi.useFakeTimers();
      const firstList = createDeferred<SessionSummary[]>();
      const secondList = createDeferred<SessionSummary[]>();
      let listCallCount = 0;

      const callSpy = vi
        .spyOn(HarnessRpcClient.prototype, "call")
        .mockImplementation((async (method: string) => {
          if (method === "session.list") {
            listCallCount += 1;
            return listCallCount === 1 ? firstList.promise : secondList.promise;
          }
          if (method === "sessionGroup.list") return [];
          if (method === "settings.get") {
            return { providers: [], models: [], gateways: [] };
          }
          if (method === "skills.list") return [];
          if (method === "memories.list") return [];
          if (method === "preset.list") return [];
          if (method === "routine.list") return [];
          if (method === "workspace.tree") return [];
          if (method === "workspace.env") return { activeRoot: "/workspace" };
          if (method === "session.context") {
            return { categories: [], totalTokens: 128000, usedTokens: 0, remainingTokens: 128000 };
          }
          return {};
        }) as never);
      vi.spyOn(HarnessRpcClient.prototype, "subscribe").mockReturnValue(() => {});

      useHarnessStore.setState({
        ...initialStoreSnapshot,
        executionMode: mode,
        leftSidebarOpen: true,
        authStatus: "authenticated",
        sessions: [],
        sessionsLoading: false
      });

      render(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );

      // 1. 快速返回（<150ms）：发起 init 并只推进 80ms -> 不出现骨架也不闪「暂无对话记录」
      const fastInit = useHarnessStore.getState().init(
        mode === "cloud" ? "http://127.0.0.1:17721" : "http://127.0.0.1:14310",
        { skipEnsureLocalDaemon: true }
      );
      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      expect(useHarnessStore.getState().sessionsLoading).toBe(true);
      expect(screen.queryByTestId("sidebar-sessions-skeleton")).toBeNull();
      expect(screen.getByTestId("sidebar-sessions-loading-pending").getAttribute("aria-busy")).toBe(
        "true"
      );
      expect(screen.queryByTestId("sidebar-cloud-bots-section")).toBeNull();
      expect(screen.queryByTestId("sidebar-cloud-groups-section")).toBeNull();
      expect(screen.queryByTestId("sidebar-cloud-chats-section")).toBeNull();
      expect(screen.queryByText("暂无对话记录")).toBeNull();
      expect(screen.queryByText(/同步中/)).toBeNull();

      await act(async () => {
        firstList.resolve([]);
        await fastInit;
      });
      expect(useHarnessStore.getState().sessionsLoading).toBe(false);
      expect(screen.queryByTestId("sidebar-sessions-skeleton")).toBeNull();
      if (mode === "cloud") {
        expect(screen.queryByText("暂无对话记录")).toBeNull();
        expect(screen.queryByText("暂无对话")).toBeNull();
        expect(screen.getByTestId("sidebar-cloud-bots-section")).toBeTruthy();
        expect(screen.getByTestId("sidebar-cloud-groups-section")).toBeTruthy();
        expect(screen.getByTestId("sidebar-cloud-chats-section")).toBeTruthy();
      } else {
        expect(screen.getByText("暂无对话记录")).toBeTruthy();
      }

      // 2. 慢查询（>=150ms）：切入重新查询，超过 150ms 后展示列表骨架且无 data-session-id / 同步中
      await act(async () => {
        useHarnessStore.setState({
          sessions: [],
          sessionsLoading: true
        });
      });
      await act(async () => {
        vi.advanceTimersByTime(SKELETON_SHOW_DELAY_MS + 10);
      });
      const skeleton = screen.getByTestId("sidebar-sessions-skeleton");
      expect(skeleton.getAttribute("aria-busy")).toBe("true");
      expect(skeleton.querySelectorAll("[data-session-id]").length).toBe(0);
      expect(screen.queryByTestId("sidebar-cloud-bots-section")).toBeNull();
      expect(screen.queryByTestId("sidebar-cloud-groups-section")).toBeNull();
      expect(screen.queryByTestId("sidebar-cloud-chats-section")).toBeNull();
      expect(screen.queryByText("暂无对话记录")).toBeNull();
      expect(screen.queryByText(/正在加载会话/)).toBeNull();

      const item = makeSessionSummary({ id: `sess-${mode}-loaded`, title: "已加载会话" });
      await act(async () => {
        useHarnessStore.setState({ sessions: [item], sessionsLoading: false });
      });
      expect(screen.queryByTestId("sidebar-sessions-skeleton")).toBeNull();
      expect(screen.getByText("已加载会话")).toBeTruthy();

      // 3. refreshSessions() 后台轮询不得触发骨架屏
      const slowPoll = createDeferred<SessionSummary[]>();
      callSpy.mockImplementation((async (method: string) => {
        if (method === "session.list") return slowPoll.promise;
        return {};
      }) as never);
      const pollPromise = useHarnessStore.getState().refreshSessions();
      await act(async () => {
        vi.advanceTimersByTime(SKELETON_SHOW_DELAY_MS + 50);
      });
      expect(useHarnessStore.getState().sessionsLoading).toBe(false);
      expect(screen.queryByTestId("sidebar-sessions-skeleton")).toBeNull();
      expect(screen.getByText("已加载会话")).toBeTruthy();
      await act(async () => {
        slowPoll.resolve([item]);
        await pollPromise;
      });
    });

    it(`${mode} 模式下点击会话立即高亮选中、隐藏旧消息并走 <150ms 防闪烁 / >=150ms 对话骨架、并发切换与失败重试`, async () => {
      vi.useFakeTimers();
      const s1 = makeSessionSummary({ id: `sess-${mode}-1`, title: "会话一" });
      const s2 = makeSessionSummary({ id: `sess-${mode}-2`, title: "会话二" });
      const s3 = makeSessionSummary({ id: `sess-${mode}-3`, title: "会话三" });

      const get2Deferred = createDeferred<{
        session: SessionSummary;
        events: HarnessEventEnvelope[];
        todos: [];
        diffs: [];
        artifacts: [];
        context: null;
        usage: null;
      }>();
      const get3Deferred = createDeferred<{
        session: SessionSummary;
        events: HarnessEventEnvelope[];
        todos: [];
        diffs: [];
        artifacts: [];
        context: null;
        usage: null;
      }>();
      let failS2Once = false;

      const mockClient = {
        getBaseUrl: () =>
          mode === "cloud" ? "http://127.0.0.1:17721" : "http://127.0.0.1:14310",
        subscribe: vi.fn(() => () => {}),
        call: vi.fn(async (method: string, params?: { sessionId?: string }): Promise<unknown> => {
          if (method === "session.get") {
            if (params?.sessionId === s2.id) {
              if (failS2Once) {
                throw new Error("连接超时 (504)");
              }
              return get2Deferred.promise;
            }
            if (params?.sessionId === s3.id) {
              return get3Deferred.promise;
            }
          }
          if (method === "session.context") {
            return { categories: [], totalTokens: 128000, usedTokens: 0, remainingTokens: 128000 };
          }
          return {};
        })
      };

      const bridge = createBrowserPlatformBridge({
        platform: "web",
        isDesktop: mode === "local-daemon",
        runtimeMode: mode,
        requireControlCenterAuth: false
      });

      useHarnessStore.setState({
        ...initialStoreSnapshot,
        init: vi.fn(async () => {}),
        bootstrapControlCenter: vi.fn(async () => {}),
        platformBridge: bridge,
        executionMode: mode,
        authStatus: "authenticated",
        leftSidebarOpen: true,
        connected: true,
        client: mockClient as never,
        sessions: [s1, s2, s3],
        activeSessionId: s1.id,
        messages: [
          {
            id: "msg-old-1",
            role: "assistant",
            text: "旧会话一的历史回答",
            toolCalls: [],
            diffs: [],
            artifacts: [],
            createdAt: "2026-12-01T00:00:00.000Z"
          }
        ]
      });

      render(<WorkbenchLayout platformBridge={bridge} />);
      expect(screen.getByText("旧会话一的历史回答")).toBeTruthy();

      // 1. 点击会话二：立即高亮会话二、顶栏切为会话二标题、隐藏旧消息与欢迎区；150ms 前不闪骨架
      const row2Btn = screen.getByRole("button", { name: "会话二" });
      fireEvent.click(row2Btn);
      expect(useHarnessStore.getState().loadingSessionId).toBe(s2.id);
      expect(screen.queryByText("旧会话一的历史回答")).toBeNull();
      expect(screen.queryByTestId("empty-session-welcome-wrapper")).toBeNull();
      expect(screen.queryByTestId("chat-thread-skeleton")).toBeNull();
      expect(screen.getByTestId("chat-thread-loading-pending").getAttribute("aria-busy")).toBe(
        "true"
      );
      expect(document.querySelector(`[data-session-id="${s2.id}"]`)?.className).toContain(
        "bg-active"
      );

      // 2. 超过 150ms 后展现对话骨架屏
      await act(async () => {
        vi.advanceTimersByTime(SKELETON_SHOW_DELAY_MS + 10);
      });
      const chatSkeleton = screen.getByTestId("chat-thread-skeleton");
      expect(chatSkeleton.getAttribute("aria-busy")).toBe("true");
      expect(screen.queryByText(/思考中/)).toBeNull();

      // 3. 在途期间快速点击会话三（并发竞态）：立即切到会话三加载态，迟到的会话二响应被丢弃
      fireEvent.click(screen.getByRole("button", { name: "会话三" }));
      expect(useHarnessStore.getState().loadingSessionId).toBe(s3.id);

      await act(async () => {
        get2Deferred.resolve({
          session: s2,
          events: [
            {
              sessionId: s2.id,
              runId: "r2",
              seq: 1,
              timestamp: "2026-12-01T00:01:00.000Z",
              event: {
                type: "message.completed",
                messageId: "m2",
                content: "会话二的延迟内容"
              }
            }
          ],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null,
          usage: null
        });
        await Promise.resolve();
      });
      expect(useHarnessStore.getState().activeSessionId).toBe(s1.id);
      expect(useHarnessStore.getState().loadingSessionId).toBe(s3.id);
      expect(screen.queryByText("会话二的延迟内容")).toBeNull();

      await act(async () => {
        get3Deferred.resolve({
          session: s3,
          events: [
            {
              sessionId: s3.id,
              runId: "r3",
              seq: 1,
              timestamp: "2026-12-01T00:02:00.000Z",
              event: {
                type: "message.completed",
                messageId: "m3",
                content: "会话三的正文内容"
              }
            }
          ],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null,
          usage: null
        });
        await Promise.resolve();
      });
      expect(useHarnessStore.getState().activeSessionId).toBe(s3.id);
      expect(useHarnessStore.getState().loadingSessionId).toBeNull();
      expect(screen.queryByTestId("chat-thread-skeleton")).toBeNull();
      expect(screen.getByText("会话三的正文内容")).toBeTruthy();

      // 4. 同会话静默刷新（已有消息）不得清空为骨架屏
      const sameRefresh = createDeferred<{
        session: SessionSummary;
        events: HarnessEventEnvelope[];
        todos: [];
        diffs: [];
        artifacts: [];
        context: null;
        usage: null;
      }>();
      mockClient.call.mockImplementationOnce(async () => sameRefresh.promise);
      const sameRefreshPromise = useHarnessStore.getState().selectSession(s3.id, false);
      await act(async () => {
        vi.advanceTimersByTime(SKELETON_SHOW_DELAY_MS + 10);
      });
      expect(screen.queryByTestId("chat-thread-skeleton")).toBeNull();
      expect(screen.getByText("会话三的正文内容")).toBeTruthy();
      await act(async () => {
        sameRefresh.resolve({
          session: s3,
          events: [
            {
              sessionId: s3.id,
              runId: "r3",
              seq: 1,
              timestamp: "2026-12-01T00:02:00.000Z",
              event: {
                type: "message.completed",
                messageId: "m3",
                content: "会话三的正文内容"
              }
            }
          ],
          todos: [],
          diffs: [],
          artifacts: [],
          context: null,
          usage: null
        });
        await sameRefreshPromise;
      });

      // 5. 请求失败展示克制中文错误卡片与重试（不含「同步失败」），点击重试恢复成功
      failS2Once = true;
      await act(async () => {
        await useHarnessStore.getState().selectSession(s2.id, true);
      });
      const loadErrorCard = screen.getByTestId("chat-session-load-error");
      expect(loadErrorCard.textContent).toContain("无法加载该会话");
      expect(loadErrorCard.textContent).toContain("连接超时 (504)");
      expect(loadErrorCard.textContent).not.toContain("同步失败");
      expect(useHarnessStore.getState().toastMessage?.text).not.toContain("同步失败");

      failS2Once = false;
      mockClient.call.mockImplementation(async (method: string, params?: { sessionId?: string }) => {
        if (method === "session.get" && params?.sessionId === s2.id) {
          return {
            session: s2,
            events: [
              {
                sessionId: s2.id,
                runId: "r2-ok",
                seq: 1,
                timestamp: "2026-12-01T00:03:00.000Z",
                event: {
                  type: "message.completed",
                  messageId: "m2-ok",
                  content: "重试后加载的会话二内容"
                }
              }
            ],
            todos: [],
            diffs: [],
            artifacts: [],
            context: null,
            usage: null
          };
        }
        return {};
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId("chat-session-load-retry-btn"));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.queryByTestId("chat-session-load-error")).toBeNull();
      expect(screen.getByText("重试后加载的会话二内容")).toBeTruthy();
    });
  }
});

describe("#227 本机/云端切换会话列表与当前对话内存缓存与后台刷新", () => {
  const initialStoreSnapshot = useHarnessStore.getState();
  const CLOUD_URL = "http://127.0.0.1:17721";
  const LOCAL_URL = "http://127.0.0.1:14310";

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    cleanup();
    clearAllSessionBuckets();
    setSessionBucketCacheTtlMs(DEFAULT_SESSION_BUCKET_CACHE_TTL_MS);
    window.localStorage.clear();
    useHarnessStore.setState(initialStoreSnapshot, true);
  });

  function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeSummary(overrides: Partial<SessionSummary> & { id: string; title: string }): SessionSummary {
    const now = "2026-12-01T00:00:00.000Z";
    return {
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/workspace",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now,
      ...overrides
    };
  }

  function makeMessageEvent(
    sessionId: string,
    msgId: string,
    content: string,
    seq = 1
  ): HarnessEventEnvelope {
    return {
      sessionId,
      runId: `run-${msgId}`,
      seq,
      timestamp: "2026-12-01T00:00:00.000Z",
      event: {
        type: "message.completed",
        messageId: msgId,
        content
      }
    };
  }

  interface MockBucketState {
    id: string;
    name: string;
    lastActiveSessionId: string | null;
    sessions: SessionSummary[];
    groups: SessionGroup[];
    details: Record<
      string,
      {
        session: SessionSummary;
        events: HarnessEventEnvelope[];
      }
    >;
  }

  function setupMultiModeRouter(config: {
    localSessions: SessionSummary[];
    localGroups?: SessionGroup[];
    localDetails: Record<string, { session: SessionSummary; events: HarnessEventEnvelope[] }>;
    workspacesByOrg?: Record<string, MockBucketState[]>;
  }) {
    let currentOrgId = "org-1";
    const orgNames: Record<string, string> = {
      "org-1": "Acme Org",
      "org-2": "Beta Org"
    };
    const workspacesByOrg: Record<string, MockBucketState[]> = config.workspacesByOrg ?? {};
    const localSessions = [...config.localSessions];
    const localGroups = [...(config.localGroups ?? [])];
    const localDetails = { ...config.localDetails };
    const localRpcLog: Array<{ method: string; params?: unknown }> = [];
    const cloudRpcLog: Array<{ workspaceId: string; method: string; params?: unknown }> = [];
    let localGate: Promise<void> | null = null;
    let cloudGate: Promise<void> | null = null;
    let localFailMethod: { method: string; message: string } | null = null;
    let cloudFailMethod: { method: string; message: string } | null = null;
    let createdSeq = 0;

    const makeOrg = (id: string) => ({
      id,
      slug: id,
      name: orgNames[id] ?? id,
      status: "active" as const,
      defaultPermissionMode: "auto" as const,
      allowedPermissionModes: ["ask", "plan", "code", "auto"] as PermissionMode[],
      maxSandboxes: 5,
      maxRunningSandboxes: 5,
      maxRunningSessionSpaces: 5,
      maxRetainedSessionSpaces: 10,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "img",
      systemInstructionsPrefix: "",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z"
    });

    const getOrgWorkspaces = () => workspacesByOrg[currentOrgId] ?? [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;

      if (url.startsWith(`${CLOUD_URL}/api/me/workspaces`) && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify(
            getOrgWorkspaces().map((ws) => ({
              id: ws.id,
              orgId: currentOrgId,
              ownerUserId: "user-1",
              name: ws.name,
              status: "active",
              sandboxStatus: "running",
              lastActiveSessionId: ws.lastActiveSessionId,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z"
            }))
          ),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const prefMatch = url.match(/\/api\/me\/workspaces\/([^/]+)\/preferences$/);
      if (prefMatch && init?.method === "PATCH") {
        const wsId = decodeURIComponent(prefMatch[1]!);
        const body = JSON.parse(String(init.body || "{}")) as { lastActiveSessionId: string | null };
        const ws = getOrgWorkspaces().find((item) => item.id === wsId);
        if (ws) {
          ws.lastActiveSessionId = body.lastActiveSessionId;
          return new Response(
            JSON.stringify({
              id: ws.id,
              orgId: currentOrgId,
              ownerUserId: "user-1",
              name: ws.name,
              status: "active",
              sandboxStatus: "running",
              lastActiveSessionId: ws.lastActiveSessionId,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z"
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
      }

      if (url.endsWith("/api/me/cloud-preferences")) {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body || "{}")) as { lastActiveSessionId: string | null };
          const ws = getOrgWorkspaces()[0];
          if (ws) {
            ws.lastActiveSessionId = body.lastActiveSessionId;
          }
          return new Response(
            JSON.stringify({
              lastActiveSessionId: body.lastActiveSessionId,
              updatedAt: "2026-12-01T00:00:00.000Z"
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            lastActiveSessionId: getOrgWorkspaces()[0]?.lastActiveSessionId ?? null,
            updatedAt: "2026-12-01T00:00:00.000Z"
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${CLOUD_URL}/api/me/catalog`)) {
        return new Response(
          JSON.stringify({
            models: [],
            policy: {
              defaultPermissionMode: "auto",
              allowedPermissionModes: ["ask", "plan", "code", "auto"],
              systemInstructionsPrefix: ""
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${CLOUD_URL}/api/me/runtime-context`)) {
        return new Response(
          JSON.stringify({
            managed: true,
            allowLocalCustomProviders: true,
            llmGatewayBaseUrl: `${CLOUD_URL}/llm`,
            llmToken: "llm-tok",
            models: [],
            policy: {
              defaultPermissionMode: "auto",
              allowedPermissionModes: ["ask", "plan", "code", "auto"],
              systemInstructionsPrefix: ""
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${CLOUD_URL}/api/auth/me`)) {
        return new Response(
          JSON.stringify({
            user: {
              id: "user-1",
              email: "alice@example.com",
              displayName: "Alice",
              platformRole: "user",
              status: "active",
              createdAt: "2026-12-01T00:00:00.000Z"
            },
            activeOrg: makeOrg(currentOrgId),
            orgRole: "member",
            organizations: [],
            currentSessionId: "auth-sess-227"
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith(`${CLOUD_URL}/api/`)) {
        return new Response(JSON.stringify({}), { status: 200 });
      }

      if (url.startsWith(`${LOCAL_URL}/internal/runtime-context`)) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      if (url.endsWith("/rpc")) {
        const body = JSON.parse(String(init?.body || "{}")) as {
          id: unknown;
          method: string;
          params?: Record<string, unknown>;
        };
        const isLocal = url.startsWith(LOCAL_URL);
        if (isLocal) {
          localRpcLog.push({ method: body.method, params: body.params });
          if (localGate && (body.method === "session.list" || body.method === "session.get")) {
            await localGate;
          }
          if (localFailMethod && body.method === localFailMethod.method) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                error: { code: -32000, message: localFailMethod.message }
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        } else {
          const hdrs = new Headers(init?.headers);
          const reqWsId = hdrs.get("x-workspace-id") ?? getOrgWorkspaces()[0]?.id ?? "";
          cloudRpcLog.push({ workspaceId: reqWsId, method: body.method, params: body.params });
          if (cloudGate && (body.method === "session.list" || body.method === "session.get")) {
            await cloudGate;
          }
          if (cloudFailMethod && body.method === cloudFailMethod.method) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                error: { code: -32000, message: cloudFailMethod.message }
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        }

        const hdrs = new Headers(init?.headers);
        const wsId = hdrs.get("x-workspace-id") ?? getOrgWorkspaces()[0]?.id;
        const ws = getOrgWorkspaces().find((w) => w.id === wsId) ?? getOrgWorkspaces()[0];
        const sessions = isLocal ? localSessions : (ws?.sessions ?? []);
        const groups = isLocal ? localGroups : (ws?.groups ?? []);
        const details = isLocal ? localDetails : (ws?.details ?? {});

        let result: unknown = {};
        switch (body.method) {
          case "session.list":
            result = [...sessions];
            break;
          case "sessionGroup.list":
            result = [...groups];
            break;
          case "session.get": {
            const sid = String(body.params?.sessionId ?? "");
            const found = details[sid];
            if (!found) {
              return new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: body.id,
                  error: { code: -32000, message: `Session not found: ${sid}` }
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
            result = {
              session: found.session,
              events: found.events,
              todos: [],
              diffs: [],
              artifacts: [],
              environment: isLocal
                ? {
                    hostLabel: "This computer",
                    mode: "local",
                    platform: "win32",
                    workspaceRoots: ["D:/local-repo"],
                    activeRoot: "D:/local-repo"
                  }
                : {
                    hostLabel: "Cloud Sandbox",
                    mode: "sandbox",
                    platform: "linux",
                    sandboxId: `sb-${ws?.id ?? "default"}`,
                    workspaceRoots: ["/workspace"],
                    activeRoot: "/workspace"
                  }
            };
            break;
          }
          case "session.update": {
            const sid = String(body.params?.sessionId ?? "");
            const idx = sessions.findIndex((s) => s.id === sid);
            if (idx >= 0) {
              const prev = sessions[idx]!;
              const next: SessionSummary = {
                ...prev,
                ...(typeof body.params?.title === "string" ? { title: body.params.title } : {}),
                ...(typeof body.params?.isPinned === "boolean"
                  ? { isPinned: body.params.isPinned }
                  : {}),
                ...(typeof body.params?.isArchived === "boolean"
                  ? { isArchived: body.params.isArchived }
                  : {}),
                ...(typeof body.params?.isUnread === "boolean"
                  ? { isUnread: body.params.isUnread }
                  : {}),
                ...(body.params && Object.prototype.hasOwnProperty.call(body.params, "groupId")
                  ? { groupId: (body.params.groupId as string | null) ?? undefined }
                  : {}),
                updatedAt: "2026-12-01T01:00:00.000Z"
              };
              sessions[idx] = next;
              if (details[sid]) {
                details[sid] = { ...details[sid]!, session: next };
              }
              result = next;
            }
            break;
          }
          case "session.delete": {
            const sid = String(body.params?.sessionId ?? "");
            const idx = sessions.findIndex((s) => s.id === sid);
            if (idx >= 0) sessions.splice(idx, 1);
            delete details[sid];
            result = { deleted: true };
            break;
          }
          case "sessionGroup.create": {
            createdSeq += 1;
            const grp: SessionGroup = {
              id: `grp-created-${createdSeq}`,
              name: String(body.params?.name ?? "分组"),
              sortOrder: createdSeq,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z"
            };
            groups.push(grp);
            result = grp;
            break;
          }
          case "sessionGroup.delete": {
            const gid = String(body.params?.groupId ?? "");
            const idx = groups.findIndex((g) => g.id === gid);
            if (idx >= 0) groups.splice(idx, 1);
            result = { deleted: true };
            break;
          }
          case "skills.list":
          case "memories.list":
          case "preset.list":
          case "routine.list":
          case "workspace.tree":
            result = [];
            break;
          case "settings.get":
            result = {
              providers: [],
              models: [],
              mcpServers: [],
              plugins: [],
              gateways: [],
              permissionMode: "auto"
            };
            break;
          case "workspace.env":
            result = isLocal
              ? {
                  hostLabel: "This computer",
                  mode: "local",
                  platform: "win32",
                  workspaceRoots: ["D:/local-repo"],
                  activeRoot: "D:/local-repo"
                }
              : {
                  hostLabel: "Cloud Sandbox",
                  mode: "sandbox",
                  platform: "linux",
                  sandboxId: `sb-${ws?.id ?? "default"}`,
                  workspaceRoots: ["/workspace"],
                  activeRoot: "/workspace"
                };
            break;
          case "workspace.contextPreview":
            result = null;
            break;
          default:
            result = {};
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    globalThis.fetch = fetchMock;
    window.fetch = fetchMock;

    const ccClient = new ControlCenterClient(CLOUD_URL);
    ccClient.setTokens("access-227", "refresh-227");
    vi.spyOn(ccClient, "refreshWithToken").mockImplementation(async (_rt, orgId) => {
      if (orgId) {
        currentOrgId = orgId;
      }
      return {
        accessToken: `access-${currentOrgId}`,
        refreshToken: `refresh-${currentOrgId}`,
        expiresInSec: 900,
        user: {
          id: "user-1",
          email: "alice@example.com",
          displayName: "Alice",
          platformRole: "user",
          status: "active",
          createdAt: "2026-12-01T00:00:00.000Z"
        },
        activeOrg: makeOrg(currentOrgId),
        orgRole: "member",
        organizations: []
      };
    });
    useHarnessStore.setState({ controlCenterClient: ccClient });

    return {
      localSessions,
      localGroups,
      localDetails,
      localRpcLog,
      cloudRpcLog,
      setLocalGate: (p: Promise<void> | null) => {
        localGate = p;
      },
      setCloudGate: (p: Promise<void> | null) => {
        cloudGate = p;
      },
      setLocalFailure: (method: string | null, message = "本机查询异常") => {
        localFailMethod = method ? { method, message } : null;
      },
      setCloudFailure: (method: string | null, message = "云端网关连接失败") => {
        cloudFailMethod = method ? { method, message } : null;
      },
      setOrg: (orgId: string) => {
        currentOrgId = orgId;
      }
    };
  }

  it("内存分桶工具函数支持按模式与组织账号分桶、过滤临时会话、TTL 失效及组织/登出隔离，且绝不写入 localStorage", () => {
    window.localStorage.clear();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const localS = makeSummary({ id: "l-1", title: "本机缓存会话" });
    const ephemeralS = makeSummary({ id: "eph-1", title: "临时会话", isEphemeral: true });
    const cloudS = makeSummary({ id: "c-1", title: "云端缓存会话" });
    const scopeA = { orgId: "org-1", userId: "user-1" };
    const scopeB = { orgId: "org-2", userId: "user-1" };

    expect(resolveSessionBucketKey("local-daemon")).toBe("local-daemon");
    expect(resolveSessionBucketKey("cloud", scopeA)).toBe("cloud:org-1:user-1");
    expect(resolveSessionBucketKey("cloud", null)).toBeNull();

    upsertSessionBucketList(
      "local-daemon",
      {
        scope: "local-daemon",
        workspaceId: null,
        orgId: scopeA.orgId,
        userId: scopeA.userId,
        sessions: [localS, ephemeralS],
        sessionGroups: []
      },
      1_000
    );
    upsertSessionBucketActiveSession(
      "local-daemon",
      {
        sessionId: localS.id,
        session: localS,
        status: "idle",
        events: [makeMessageEvent(localS.id, "m-l1", "本机消息内容")],
        messages: [],
        checkpoints: [],
        todos: [],
        diffs: [],
        artifacts: [],
        contextSnapshot: null,
        compactions: [],
        sessionUsage: null,
        environment: null,
        pendingInterrupt: null,
        sessionError: null,
        mcpWarnings: [],
        activeSessionControl: null,
        lastSeenSeq: 1,
        activeArtifactId: null,
        cachedAt: 1_000
      },
      scopeA,
      undefined,
      1_000
    );

    upsertSessionBucketList(
      "cloud:org-1:user-1",
      {
        scope: "cloud",
        workspaceId: null,
        orgId: scopeA.orgId,
        userId: scopeA.userId,
        sessions: [cloudS],
        sessionGroups: []
      },
      1_000
    );

    const localHit = getValidSessionBucketCache("local-daemon", scopeA, 2_000);
    expect(localHit?.sessions.map((s) => s.id)).toEqual(["l-1"]);
    expect(localHit?.activeSession?.sessionId).toBe("l-1");
    expect(getValidSessionBucketCache("cloud:org-1:user-1", scopeA, 2_000)?.sessions.map((s) => s.id)).toEqual(["c-1"]);

    // 切组织（scopeB）读取云端桶应失效隔离，清理云端桶时保留本机桶
    expect(getValidSessionBucketCache("cloud:org-1:user-1", scopeB, 2_000)).toBeNull();
    clearCloudSessionBuckets();
    expect(getValidSessionBucketCache("cloud:org-1:user-1", scopeA, 2_000)).toBeNull();
    expect(getValidSessionBucketCache("local-daemon", scopeA, 2_000)?.sessions.length).toBe(1);

    // TTL 过期立即失效
    setSessionBucketCacheTtlMs(500);
    expect(getValidSessionBucketCache("local-daemon", scopeA, 1_600)).toBeNull();

    expect(setItemSpy).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
  });

  it("Desktop 本机 ⇄ 云端往返切换时命中内存缓存先立即展示列表与对话，再后台无闪刷新并保持身份隔离", async () => {
    window.localStorage.clear();
    const localS1 = makeSummary({
      id: "local-cache-s1",
      title: "本机缓存任务一",
      groupId: "grp-local-1",
      workspaceRoot: "D:/local-repo"
    });
    const localS2 = makeSummary({
      id: "local-server-s2",
      title: "本机后台新增任务二",
      workspaceRoot: "D:/local-repo"
    });
    const localGroup: SessionGroup = {
      id: "grp-local-1",
      name: "本地调试分组",
      sortOrder: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z"
    };
    const cloudS1 = makeSummary({
      id: "cloud-cache-s1",
      title: "云端缓存任务一",
      workspaceRoot: "/workspace"
    });
    const cloudS2 = makeSummary({
      id: "cloud-server-s2",
      title: "云端后台新增任务二",
      workspaceRoot: "/workspace"
    });

    const cloudWs1: MockBucketState = {
      id: "ws-cloud-1",
      name: "云端工作区一",
      lastActiveSessionId: cloudS1.id,
      sessions: [cloudS1],
      groups: [],
      details: {
        [cloudS1.id]: {
          session: cloudS1,
          events: [makeMessageEvent(cloudS1.id, "m-c1", "云端消息正文 v1", 1)]
        }
      }
    };

    const router = setupMultiModeRouter({
      localSessions: [localS1],
      localGroups: [localGroup],
      localDetails: {
        [localS1.id]: {
          session: localS1,
          events: [makeMessageEvent(localS1.id, "m-l1", "本机消息正文 v1", 1)]
        }
      },
      workspacesByOrg: {
        "org-1": [cloudWs1]
      }
    });

    const bridge = createBrowserPlatformBridge({
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudSessions: true,
      defaultServerUrl: LOCAL_URL,
      localDaemonUrl: LOCAL_URL,
      defaultControlCenterUrl: CLOUD_URL,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: CLOUD_URL, refreshToken: "refresh-227" });
    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("左侧导航栏");
    await waitFor(() => {
      expect(screen.getByText("本机消息正文 v1")).toBeTruthy();
    });

    // 1. 首次切云端（未命中缓存 + 慢查询）：走 #223 骨架加载态，不闪空态或欢迎页
    const firstCloudGate = createDeferred<void>();
    router.setCloudGate(firstCloudGate.promise);
    const firstCloudSwitch = useHarnessStore.getState().switchExecutionMode("cloud");
    await waitFor(() => {
      expect(within(sidebar).getByTestId("sidebar-sessions-skeleton")).toBeTruthy();
      expect(screen.getByTestId("chat-thread-skeleton")).toBeTruthy();
    });
    expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();
    expect(screen.queryByTestId("empty-session-welcome-wrapper")).toBeNull();

    await act(async () => {
      firstCloudGate.resolve();
      await firstCloudSwitch;
    });
    await waitFor(() => {
      expect(screen.getByText("云端消息正文 v1")).toBeTruthy();
    });

    // 云端期间服务端本机列表和正文发生变化
    router.localSessions.unshift(localS2);
    router.localDetails[localS1.id] = {
      session: localS1,
      events: [
        makeMessageEvent(localS1.id, "m-l1", "本机消息正文 v1", 1),
        makeMessageEvent(localS1.id, "m-l2", "本机消息正文 v2（后台更新）", 2)
      ]
    };

    // 2. 切回本机（命中缓存，阻塞后台 RPC）：0ms 立即展示本机列表、分组与缓存对话，绝不闪骨架/空态/同步文案
    const localSlowGate = createDeferred<void>();
    router.setLocalGate(localSlowGate.promise);
    router.localRpcLog.length = 0;

    let switchBackLocalPromise!: Promise<void>;
    act(() => {
      switchBackLocalPromise = useHarnessStore.getState().switchExecutionMode("local-daemon");
    });

    expect(useHarnessStore.getState().executionMode).toBe("local-daemon");
    expect(useHarnessStore.getState().sessionsLoading).toBe(false);
    expect(within(sidebar).queryByTestId("sidebar-sessions-skeleton")).toBeNull();
    expect(screen.queryByTestId("chat-thread-skeleton")).toBeNull();
    expect(screen.queryByTestId("empty-session-welcome-wrapper")).toBeNull();
    expect(within(sidebar).queryByText("暂无对话记录")).toBeNull();
    expect(within(sidebar).getByText("本地调试分组")).toBeTruthy();
    expect(within(sidebar).getByText("本机缓存任务一")).toBeTruthy();
    expect(screen.getByText("本机消息正文 v1")).toBeTruthy();
    expect(within(sidebar).queryByText("云端缓存任务一")).toBeNull();
    expect(document.body.textContent).not.toContain("同步中");
    expect(document.body.textContent).not.toContain("已同步");

    // 释放后台 RPC，验证无闪刷新出本机新增会话与最新消息，且本机 RPC 绝未携带云端会话 ID
    await act(async () => {
      localSlowGate.resolve();
      await switchBackLocalPromise;
    });
    await waitFor(() => {
      expect(within(sidebar).getByText("本机后台新增任务二")).toBeTruthy();
      expect(screen.getByText("本机消息正文 v2（后台更新）")).toBeTruthy();
    });
    expect(
      router.localRpcLog.some((entry) => JSON.stringify(entry.params ?? {}).includes(cloudS1.id))
    ).toBe(false);

    // 3. 在本机期间服务端云端发生变化，切回云端（命中缓存 + 慢查询）先展示缓存再后台刷新
    const cloudSlowGate = createDeferred<void>();
    router.setCloudGate(cloudSlowGate.promise);
    cloudWs1.sessions.unshift(cloudS2);
    cloudWs1.details[cloudS1.id] = {
      session: cloudS1,
      events: [
        makeMessageEvent(cloudS1.id, "m-c1", "云端消息正文 v1", 1),
        makeMessageEvent(cloudS1.id, "m-c2", "云端消息正文 v2（后台更新）", 2)
      ]
    };
    router.cloudRpcLog.length = 0;

    let switchBackCloudPromise!: Promise<void>;
    act(() => {
      switchBackCloudPromise = useHarnessStore.getState().switchExecutionMode("cloud");
    });

    expect(useHarnessStore.getState().executionMode).toBe("cloud");
    expect(within(sidebar).queryByTestId("sidebar-sessions-skeleton")).toBeNull();
    expect(screen.queryByTestId("chat-thread-skeleton")).toBeNull();
    expect(within(sidebar).getByText("云端缓存任务一")).toBeTruthy();
    expect(screen.getByText("云端消息正文 v1")).toBeTruthy();
    expect(within(sidebar).queryByText("本机缓存任务一")).toBeNull();

    await act(async () => {
      cloudSlowGate.resolve();
      await switchBackCloudPromise;
    });
    await waitFor(() => {
      expect(within(sidebar).getByText("云端后台新增任务二")).toBeTruthy();
      expect(screen.getByText("云端消息正文 v2（后台更新）")).toBeTruthy();
    });
    expect(
      router.cloudRpcLog.some((entry) => JSON.stringify(entry.params ?? {}).includes(localS1.id))
    ).toBe(false);

    // 验证 localStorage 仅保存会话 ID 等偏好，不包含消息正文或会话标题列表
    const rawPrefs = window.localStorage.getItem("tracking-harness:ui-prefs") ?? "";
    expect(rawPrefs).not.toContain("本机消息正文");
    expect(rawPrefs).not.toContain("云端消息正文");
    expect(rawPrefs).not.toContain("本机缓存任务一");
    expect(rawPrefs).not.toContain("云端缓存任务一");
  });

  it("云端按组织与账号独立分桶缓存并在跨组织切换时隔离清理 (#246)", async () => {
    window.localStorage.clear();
    const sA = makeSummary({ id: "org1-s1", title: "组织一云端会话" });
    const sB = makeSummary({ id: "org2-s1", title: "组织二云端会话" });

    const router = setupMultiModeRouter({
      localSessions: [],
      localDetails: {},
      workspacesByOrg: {
        "org-1": [
          {
            id: "space-org1",
            name: "组织一空间",
            lastActiveSessionId: sA.id,
            sessions: [sA],
            groups: [],
            details: {
              [sA.id]: { session: sA, events: [makeMessageEvent(sA.id, "ma", "组织一会话内容", 1)] }
            }
          }
        ],
        "org-2": [
          {
            id: "space-org2",
            name: "组织二空间",
            lastActiveSessionId: sB.id,
            sessions: [sB],
            groups: [],
            details: {
              [sB.id]: { session: sB, events: [makeMessageEvent(sB.id, "mb", "组织二会话内容", 1)] }
            }
          }
        ]
      }
    });

    const bridge = createBrowserPlatformBridge({
      platform: "web",
      isDesktop: false,
      runtimeMode: "cloud",
      defaultServerUrl: CLOUD_URL,
      defaultControlCenterUrl: CLOUD_URL,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: CLOUD_URL, refreshToken: "refresh-227" });
    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("左侧导航栏");
    await waitFor(() => {
      expect(screen.getByText("组织一会话内容")).toBeTruthy();
    });
    expect(useHarnessStore.getState().activeWorkspaceId).toBeNull();
    expect(useHarnessStore.getState().workspaces).toEqual([]);
    expect(
      getValidSessionBucketCache("cloud:org-1:user-1", { orgId: "org-1", userId: "user-1" })
        ?.sessions.map((s) => s.id)
    ).toEqual(["org1-s1"]);

    // 切换组织至 org-2：走骨架并隔离清理 org-1 分桶
    const org2Gate = createDeferred<void>();
    router.setCloudGate(org2Gate.promise);
    const switchP = useHarnessStore.getState().switchOrganization("org-2");
    await waitFor(() => {
      expect(within(sidebar).getByTestId("sidebar-sessions-skeleton")).toBeTruthy();
      expect(screen.getByTestId("chat-thread-skeleton")).toBeTruthy();
    });

    await act(async () => {
      org2Gate.resolve();
      await switchP;
    });
    await waitFor(() => {
      expect(screen.getByText("组织二会话内容")).toBeTruthy();
    });
    expect(
      getValidSessionBucketCache("cloud:org-1:user-1", { orgId: "org-1", userId: "user-1" })
    ).toBeNull();
    expect(
      getValidSessionBucketCache("cloud:org-2:user-1", { orgId: "org-2", userId: "user-1" })
        ?.sessions.map((s) => s.id)
    ).toEqual(["org2-s1"]);
  });

  it("本地写操作同步刷新内存缓存；切换组织、登出与 TTL 过期均安全清理旧缓存", async () => {
    window.localStorage.clear();
    const localS1 = makeSummary({ id: "mut-l1", title: "原本地标题" });
    const localS2 = makeSummary({ id: "mut-l2", title: "待删除本地会话" });
    const org1CloudS = makeSummary({ id: "org1-c1", title: "组织一绝密会话" });
    const org2CloudS = makeSummary({ id: "org2-c1", title: "组织二专属会话" });

    const router = setupMultiModeRouter({
      localSessions: [localS1, localS2],
      localDetails: {
        [localS1.id]: { session: localS1, events: [makeMessageEvent(localS1.id, "ml1", "本地一正文", 1)] },
        [localS2.id]: { session: localS2, events: [makeMessageEvent(localS2.id, "ml2", "待删正文", 1)] }
      },
      workspacesByOrg: {
        "org-1": [
          {
            id: "ws-org1",
            name: "组织一工作区",
            lastActiveSessionId: org1CloudS.id,
            sessions: [org1CloudS],
            groups: [],
            details: {
              [org1CloudS.id]: {
                session: org1CloudS,
                events: [makeMessageEvent(org1CloudS.id, "mc1", "组织一机密正文", 1)]
              }
            }
          }
        ],
        "org-2": [
          {
            id: "ws-org2",
            name: "组织二工作区",
            lastActiveSessionId: org2CloudS.id,
            sessions: [org2CloudS],
            groups: [],
            details: {
              [org2CloudS.id]: {
                session: org2CloudS,
                events: [makeMessageEvent(org2CloudS.id, "mc2", "组织二全新正文", 1)]
              }
            }
          }
        ]
      }
    });

    const bridge = createBrowserPlatformBridge({
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudSessions: true,
      defaultServerUrl: LOCAL_URL,
      localDaemonUrl: LOCAL_URL,
      defaultControlCenterUrl: CLOUD_URL,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: CLOUD_URL, refreshToken: "refresh-227" });
    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("左侧导航栏");
    await waitFor(() => {
      expect(screen.getByText("本地一正文")).toBeTruthy();
    });

    // 重命名、置顶、删除会话后，切去云端再慢速切回本机：缓存立即反映写操作结果
    await act(async () => {
      await useHarnessStore.getState().renameSession(localS1.id, "已重命名本地标题");
      await useHarnessStore.getState().toggleSessionPin(localS1.id);
      await useHarnessStore.getState().deleteSession(localS2.id);
    });

    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("cloud");
    });
    await waitFor(() => {
      expect(screen.getByText("组织一机密正文")).toBeTruthy();
    });

    const slowLocalBack = createDeferred<void>();
    router.setLocalGate(slowLocalBack.promise);
    let localBackP!: Promise<void>;
    act(() => {
      localBackP = useHarnessStore.getState().switchExecutionMode("local-daemon");
    });
    expect(within(sidebar).getByText("已重命名本地标题")).toBeTruthy();
    expect(within(sidebar).queryByText("原本地标题")).toBeNull();
    expect(within(sidebar).queryByText("待删除本地会话")).toBeNull();
    await act(async () => {
      slowLocalBack.resolve();
      await localBackP;
    });

    // 切到云端并切换组织至 org-2：必须彻底清理 org-1 云端缓存且不闪现组织一会话
    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("cloud");
    });
    const org2Gate = createDeferred<void>();
    router.setCloudGate(org2Gate.promise);
    const switchOrgP = useHarnessStore.getState().switchOrganization("org-2");
    await waitFor(() => {
      expect(within(sidebar).queryByText("组织一绝密会话")).toBeNull();
      expect(screen.queryByText("组织一机密正文")).toBeNull();
      expect(within(sidebar).getByTestId("sidebar-sessions-skeleton")).toBeTruthy();
    });
    await act(async () => {
      org2Gate.resolve();
      await switchOrgP;
    });
    await waitFor(() => {
      expect(screen.getByText("组织二全新正文")).toBeTruthy();
    });

    // TTL 过期后（在切走前设为 0ms），切回本机走骨架而非过期缓存
    setSessionBucketCacheTtlMs(0);
    const expiredLocalGate = createDeferred<void>();
    router.setLocalGate(expiredLocalGate.promise);
    const expiredP = useHarnessStore.getState().switchExecutionMode("local-daemon");
    await waitFor(() => {
      expect(within(sidebar).getByTestId("sidebar-sessions-skeleton")).toBeTruthy();
    });
    await act(async () => {
      expiredLocalGate.resolve();
      await expiredP;
    });

    // 登出后清空所有内存分桶缓存
    setSessionBucketCacheTtlMs(DEFAULT_SESSION_BUCKET_CACHE_TTL_MS);
    await act(async () => {
      await useHarnessStore.getState().logoutFromControlCenter();
    });
    expect(
      getValidSessionBucketCache("local-daemon", { orgId: "org-2", userId: "user-1" })
    ).toBeNull();
    expect(
      getValidSessionBucketCache("cloud:org-2:user-1", { orgId: "org-2", userId: "user-1" })
    ).toBeNull();
  });

  it("后台刷新失败时保留已展示缓存并提供克制中文提示与重试（云端与本机），重试后无缝恢复最新内容", async () => {
    window.localStorage.clear();
    const localS = makeSummary({ id: "err-l1", title: "本机缓存会话" });
    const cloudS = makeSummary({ id: "err-c1", title: "云端缓存会话" });

    const cloudErrWs: MockBucketState = {
      id: "ws-err",
      name: "测试工作区",
      lastActiveSessionId: cloudS.id,
      sessions: [cloudS],
      groups: [],
      details: {
        [cloudS.id]: {
          session: cloudS,
          events: [makeMessageEvent(cloudS.id, "emc1", "云端缓存旧消息", 1)]
        }
      }
    };

    const router = setupMultiModeRouter({
      localSessions: [localS],
      localDetails: {
        [localS.id]: { session: localS, events: [makeMessageEvent(localS.id, "eml1", "本机缓存旧消息", 1)] }
      },
      workspacesByOrg: {
        "org-1": [cloudErrWs]
      }
    });

    const bridge = createBrowserPlatformBridge({
      platform: "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudSessions: true,
      defaultServerUrl: LOCAL_URL,
      localDaemonUrl: LOCAL_URL,
      defaultControlCenterUrl: CLOUD_URL,
      requireControlCenterAuth: true
    });
    await bridge.saveAuthSession?.({ controlCenterUrl: CLOUD_URL, refreshToken: "refresh-227" });
    await useHarnessStore.getState().bootstrapControlCenter(bridge);

    render(<WorkbenchLayout platformBridge={bridge} />);
    const sidebar = screen.getByLabelText("左侧导航栏");
    await waitFor(() => {
      expect(screen.getByText("本机缓存旧消息")).toBeTruthy();
    });

    // 先加载云端以填入云端缓存，再切回本机
    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("cloud");
    });
    await waitFor(() => {
      expect(screen.getByText("云端缓存旧消息")).toBeTruthy();
    });
    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("local-daemon");
    });

    // 1. 云端后台 session.get 失败：保留缓存列表与缓存对话，显示克制错误条（不含「同步失败」），重试后更新
    cloudErrWs.details[cloudS.id] = {
      session: cloudS,
      events: [
        makeMessageEvent(cloudS.id, "emc1", "云端缓存旧消息", 1),
        makeMessageEvent(cloudS.id, "emc2", "云端重试后最新消息", 2)
      ]
    };
    router.setCloudFailure("session.get", "网关连接超时 (504)");
    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("cloud");
    });
    expect(within(sidebar).getByText("云端缓存会话")).toBeTruthy();
    expect(screen.getByText("云端缓存旧消息")).toBeTruthy();
    expect(screen.queryByTestId("chat-session-load-error")).toBeNull();
    const syncBanner = screen.getByTestId("session-sync-banner");
    expect(syncBanner.textContent).not.toContain("同步失败");

    router.setCloudFailure(null);
    await act(async () => {
      fireEvent.click(screen.getByTestId("sync-banner-retry-btn"));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("session-sync-banner")).toBeNull();
      expect(screen.getByText("云端重试后最新消息")).toBeTruthy();
    });

    // 2. 本机后台 session.get 失败：保留缓存列表与对话，展示 cached-refresh-error-banner，点击重试刷新出最新内容
    router.localDetails[localS.id] = {
      session: localS,
      events: [
        makeMessageEvent(localS.id, "eml1", "本机缓存旧消息", 1),
        makeMessageEvent(localS.id, "eml2", "本机重试后最新消息", 2)
      ]
    };
    router.setLocalFailure("session.get", "守护进程查询超时");
    await act(async () => {
      await useHarnessStore.getState().switchExecutionMode("local-daemon");
    });
    expect(within(sidebar).getByText("本机缓存会话")).toBeTruthy();
    expect(screen.getByText("本机缓存旧消息")).toBeTruthy();
    expect(screen.queryByTestId("chat-session-load-error")).toBeNull();
    const cachedErrBanner = screen.getByTestId("cached-refresh-error-banner");
    expect(cachedErrBanner.textContent).toContain("未能获取最新对话，当前展示缓存内容");
    expect(cachedErrBanner.textContent).not.toContain("同步失败");

    router.setLocalFailure(null);
    await act(async () => {
      fireEvent.click(screen.getByTestId("cached-refresh-retry-btn"));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("cached-refresh-error-banner")).toBeNull();
      expect(screen.getByText("本机重试后最新消息")).toBeTruthy();
    });
  });

  it("#181 CustomizeSkillsSection 支持新建、编辑已有技能、目录导入及非法输入中文拦截", async () => {
    let serverSkills: SkillSummary[] = [
      {
        id: "existing-helper",
        name: "existing-helper",
        description: "Existing project skill",
        path: "/skills/existing-helper/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 30
      }
    ];
    const skillContents = new Map<string, string>([
      ["existing-helper", "---\nname: existing-helper\ndescription: Existing project skill\n---\n\n# Existing V1"]
    ]);

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "skills.list") return serverSkills;
      if (method === "skills.read") {
        const p = params as { id?: string };
        const id = p.id ?? "existing-helper";
        return {
          id,
          path: `/skills/${id}/SKILL.md`,
          content: skillContents.get(id) ?? ""
        };
      }
      if (method === "skills.write") {
        const p = params as { id: string; scope: "project" | "global"; content: string; mode?: "create" | "edit" };
        skillContents.set(p.id, p.content);
        const next: SkillSummary = {
          id: p.id,
          name: p.id,
          description: p.mode === "edit" ? "Updated helper desc" : "Created skill desc",
          path: `/skills/${p.id}/SKILL.md`,
          scope: p.scope,
          enabled: true,
          tokensEstimate: Math.ceil(p.content.length / 4)
        };
        serverSkills = serverSkills.some((s) => s.id === p.id)
          ? serverSkills.map((s) => (s.id === p.id ? next : s))
          : [...serverSkills, next];
        return next;
      }
      if (method === "skills.import") {
        const p = params as {
          id: string;
          scope: "project" | "global";
          files: Array<{ relativePath: string; content: string }>;
        };
        const manifest = p.files.find((f) => f.relativePath === "SKILL.md");
        if (!manifest) throw new Error("导入的技能目录缺少顶层 SKILL.md 文件。");
        skillContents.set(p.id, manifest.content);
        const imported: SkillSummary = {
          id: p.id,
          name: p.id,
          description: "Imported folder skill",
          path: `/skills/${p.id}/SKILL.md`,
          scope: p.scope,
          enabled: true,
          tokensEstimate: Math.ceil(manifest.content.length / 4)
        };
        serverSkills = [...serverSkills, imported];
        return imported;
      }
      if (method === "session.get") {
        return {
          context: {
            modelId: "gpt-4.1",
            contextWindow: 128_000,
            totalTokens: 1000,
            usedPercent: 1,
            autocompactTriggerPercent: 85,
            autocompactAtTokens: 108_800,
            categories: [],
            skillsList: serverSkills.map((s) => ({
              id: s.id,
              name: s.name,
              source: s.path,
              tokens: s.tokensEstimate
            }))
          }
        };
      }
      return undefined;
    });

    useHarnessStore.setState({
      client: { call } as never,
      activeSessionId: "sess-181",
      customizeModalOpen: true,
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
      skills: serverSkills,
      memories: []
    });

    render(<CustomizeModal />);

    // 1. 新建技能：先测试非法标识直接前端报错不发 RPC，再正常创建全局技能
    fireEvent.click(screen.getByRole("button", { name: "新建技能" }));
    const idInput = screen.getByLabelText("技能标识");
    fireEvent.change(idInput, { target: { value: "../bad-id" } });
    fireEvent.click(screen.getByRole("button", { name: "创建技能" }));
    expect((await screen.findByRole("alert")).textContent).toContain("路径穿越");
    expect(call).not.toHaveBeenCalledWith("skills.write", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: "全局" }));
    fireEvent.change(idInput, { target: { value: "ui-global-skill" } });
    fireEvent.change(screen.getByLabelText("新建技能 SKILL.md 编辑器"), {
      target: { value: "---\nname: ui-global-skill\ndescription: UI Created Global\n---\n\n# Global UI" }
    });
    fireEvent.click(screen.getByRole("button", { name: "创建技能" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("skills.write", {
        id: "ui-global-skill",
        scope: "global",
        content: "---\nname: ui-global-skill\ndescription: UI Created Global\n---\n\n# Global UI",
        mode: "create"
      });
      expect(screen.getByTestId("skill-item-ui-global-skill")).toBeTruthy();
      expect(screen.getByRole("status").textContent).toContain("已创建技能「ui-global-skill」");
    });

    // 2. 编辑已有技能并保存，随后在预览中确认内容已更新
    fireEvent.click(screen.getByRole("button", { name: "编辑 existing-helper 的 SKILL.md" }));
    const editTextarea = (await screen.findByLabelText("编辑 existing-helper 的 SKILL.md 内容")) as HTMLTextAreaElement;
    fireEvent.change(editTextarea, {
      target: { value: "---\nname: existing-helper\ndescription: Updated helper desc\n---\n\n# Existing V2 Updated" }
    });
    fireEvent.click(screen.getByRole("button", { name: "保存技能" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("skills.write", {
        id: "existing-helper",
        scope: "project",
        content: "---\nname: existing-helper\ndescription: Updated helper desc\n---\n\n# Existing V2 Updated",
        mode: "edit"
      });
      expect(screen.getByRole("status").textContent).toContain("已保存技能「existing-helper」");
    });

    // 3. 本地目录导入：缺 SKILL.md 时中文提示拦截，含 SKILL.md 时成功导入
    fireEvent.click(screen.getByRole("button", { name: "导入技能" }));
    const fileInput = screen.getByLabelText("选择要导入的技能目录") as HTMLInputElement;
    const makeFakeDirFile = (relPath: string, textBody: string) =>
      ({
        name: relPath.split("/").pop() || "file",
        webkitRelativePath: relPath,
        text: async () => textBody
      }) as unknown as File;

    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [makeFakeDirFile("bad-folder/README.md", "missing manifest")] }
      });
    });
    expect((await screen.findByRole("alert")).textContent).toContain("缺少顶层 SKILL.md");

    await act(async () => {
      fireEvent.change(fileInput, {
        target: {
          files: [
            makeFakeDirFile("imported-ui-skill/SKILL.md", "---\ndescription: UI Imported\n---\n\n# Imported"),
            makeFakeDirFile("imported-ui-skill/notes/extra.md", "extra")
          ]
        }
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "确认导入" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("skills.import", {
        id: "imported-ui-skill",
        scope: "project",
        files: [
          { relativePath: "SKILL.md", content: "---\ndescription: UI Imported\n---\n\n# Imported" },
          { relativePath: "notes/extra.md", content: "extra" }
        ],
        overwrite: false
      });
      expect(screen.getByTestId("skill-item-imported-ui-skill")).toBeTruthy();
      expect(screen.getByRole("status").textContent).toContain("已导入技能「imported-ui-skill」");
    });
  });
});

describe("#182 技能列表与详情使用 frontmatter name 作为显示名", () => {
  it("#182 CustomizeSkillsSection 与 RightInspector 展示 frontmatter name 且启停按目录 id 调用 skills.toggle", async () => {
    const initialSkills: SkillSummary[] = [
      {
        id: "example-skill",
        name: "示例技能",
        description: "用于展示 frontmatter name 的示例技能",
        path: "/skills/example-skill/SKILL.md",
        scope: "project",
        enabled: true,
        tokensEstimate: 35
      }
    ];
    let currentSkills = [...initialSkills];
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "skills.list") return currentSkills;
      if (method === "skills.toggle") {
        const p = params as { id: string; enabled: boolean };
        currentSkills = currentSkills.map((s) => (s.id === p.id ? { ...s, enabled: p.enabled } : s));
        return currentSkills.find((s) => s.id === p.id)!;
      }
      if (method === "workspace.contextPreview") {
        const active = currentSkills.filter((s) => s.enabled !== false);
        return {
          usedTokens: 100,
          totalTokens: 100_000,
          usedPercent: 0.1,
          reservedTokens: 15_000,
          reservedPercent: 15,
          allocatedTokens: 15_100,
          allocatedPercent: 15.1,
          freeTokens: 84_900,
          freePercent: 84.9,
          categories: [
            { key: "skills", label: "Skills", tokens: active.reduce((a, s) => a + s.tokensEstimate, 0), percent: 0.1, color: "#D19A45" }
          ],
          mcpToolsList: [],
          skillsList: active.map((s) => ({
            id: s.id,
            name: s.name,
            source: s.path,
            tokens: s.tokensEstimate
          })),
          memoryFilesList: []
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: { call } as never,
      activeSessionId: null,
      rightInspectorOpen: true,
      customizeModalOpen: true,
      skills: currentSkills,
      memories: [],
      contextSnapshot: {
        usedTokens: 100,
        totalTokens: 100_000,
        usedPercent: 0.1,
        reservedTokens: 15_000,
        reservedPercent: 15,
        allocatedTokens: 15_100,
        allocatedPercent: 15.1,
        freeTokens: 84_900,
        freePercent: 84.9,
        categories: [{ key: "skills", label: "Skills", tokens: 35, percent: 0.1, color: "#D19A45" }],
        mcpToolsList: [],
        skillsList: [
          { id: "example-skill", name: "示例技能", source: "/skills/example-skill/SKILL.md", tokens: 35 }
        ],
        memoryFilesList: []
      } as never
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(
      <>
        <RightInspector platformBridge={bridge} />
        <CustomizeModal />
      </>
    );

    const skillCard = screen.getByTestId("skill-item-example-skill");
    expect(skillCard.textContent).toContain("示例技能");

    // 右侧检查器上下文资产清单也展示 frontmatter name
    fireEvent.click(screen.getByTestId("inspector-context-toggle"));
    const inspectorSkillsBtn = document.querySelector(
      'button[aria-controls="context-assets-skills"]'
    ) as HTMLButtonElement;
    expect(inspectorSkillsBtn).toBeTruthy();
    fireEvent.click(inspectorSkillsBtn);
    const inspectorSkillsList = document.getElementById("context-assets-skills");
    expect(inspectorSkillsList?.textContent).toContain("示例技能");

    // 切换开关使用目录 id "example-skill"
    fireEvent.click(screen.getByRole("switch", { name: "停用 Skill 示例技能" }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith("skills.toggle", { id: "example-skill", enabled: false });
    });
  });

  it("#183 SettingsMcpSection 展示发现的 Resources 与 Prompts、支持资源预览与 Prompt 应用及局部错误隔离", async () => {
    let serverSettings: HarnessSettings = {
      activeModelId: "prov-mock::mock-echo-agent",
      providers: [
        {
          id: "prov-mock",
          name: "Mock Provider",
          type: "mock",
          enabled: true
        }
      ],
      models: [
        {
          id: "prov-mock::mock-echo-agent",
          providerId: "prov-mock",
          provider: "mock",
          model: "mock-echo-agent",
          label: "Mock Agent",
          enabled: true,
          reasoningEffort: "off",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          temperature: 0.2,
          fallbackModels: []
        }
      ],
      systemInstructions: "",
      permissionMode: "auto",
      autocompactThresholdRatio: 0.82,
      autocompactBufferRatio: 0.15,
      mcpServers: [
        {
          id: "rich-srv",
          name: "Rich MCP",
          transport: "streamable_http",
          url: "http://127.0.0.1:4100/mcp",
          enabled: true,
          toolCount: 1
        },
        {
          id: "tools-srv",
          name: "Tools Only MCP",
          transport: "streamable_http",
          url: "http://127.0.0.1:4101/mcp",
          enabled: true,
          toolCount: 1
        },
        {
          id: "partial-srv",
          name: "Partial Err MCP",
          transport: "streamable_http",
          url: "http://127.0.0.1:4102/mcp",
          enabled: true,
          toolCount: 2
        }
      ],
      plugins: [],
      disabledSkillIds: [],
      disabledMemoryPaths: [],
      activeGatewayId: "local-daemon",
      gateways: []
    };

    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "settings.get") return serverSettings;
      if (method === "mcp.test") {
        const p = params as { id?: string };
        if (p.id === "rich-srv") {
          serverSettings = {
            ...serverSettings,
            mcpServers: serverSettings.mcpServers.map((s) =>
              s.id === "rich-srv"
                ? { ...s, toolCount: 1, resourceCount: 1, promptCount: 2, lastTestStatus: "ok" }
                : s
            )
          };
          return {
            ok: true,
            latencyMs: 14,
            toolCount: 1,
            tools: [{ name: "doc_ping", description: "Ping" }],
            resourceCount: 1,
            resources: [
              {
                uri: "docs://release-notes",
                name: "release-notes",
                title: "发布说明",
                description: "最新版本摘要"
              }
            ],
            promptCount: 2,
            prompts: [
              {
                name: "summarize_release",
                title: "总结发布说明",
                description: "一键生成更新汇总",
                arguments: []
              },
              {
                name: "review_topic",
                title: "核查指定主题",
                description: "按参数生成核查指令",
                arguments: [{ name: "topic", description: "检查主题", required: true }]
              }
            ],
            testedAt: "2026-12-01T10:00:00.000Z"
          };
        }
      }
      if (method === "mcp.listCapabilities") {
        const p = (params ?? {}) as { serverId?: string };
        if (p.serverId === "tools-srv") {
          return [
            {
              serverId: "tools-srv",
              serverName: "Tools Only MCP",
              enabled: true,
              resources: [],
              prompts: [],
              discoveredAt: "2026-12-01T10:00:00.000Z"
            }
          ];
        }
        if (p.serverId === "partial-srv") {
          return [
            {
              serverId: "partial-srv",
              serverName: "Partial Err MCP",
              enabled: true,
              resources: [],
              resourcesError: "资源接口不可达（已脱敏）",
              prompts: [
                {
                  name: "review_topic",
                  title: "核查指定主题",
                  description: "按参数生成核查指令",
                  arguments: [{ name: "topic", description: "检查主题", required: true }]
                }
              ],
              discoveredAt: "2026-12-01T10:00:00.000Z"
            }
          ];
        }
        return [];
      }
      if (method === "mcp.readResource") {
        return {
          serverId: "rich-srv",
          serverName: "Rich MCP",
          uri: "docs://release-notes",
          contents: [
            { uri: "docs://release-notes", mimeType: "text/markdown", text: "RESOURCE-PREVIEW-183" }
          ]
        };
      }
      if (method === "mcp.getPrompt") {
        const p = params as { serverId: string; name: string; arguments?: Record<string, string> };
        const text =
          p.name === "review_topic"
            ? `核查主题：${p.arguments?.topic ?? ""}`
            : "总结最近一次发布的全部亮点";
        return {
          serverId: p.serverId,
          serverName: "Rich MCP",
          name: p.name,
          messages: [{ role: "user", text }],
          renderedText: text
        };
      }
      if (method === "session.create") {
        return {
          id: "sess-183-ui",
          title: "新会话",
          status: "idle",
          workspaceRoot: "/repo",
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: "2026-12-01T10:00:00.000Z",
          lastSeq: 0
        };
      }
      if (method === "session.get") {
        return {
          session: {
            id: "sess-183-ui",
            title: "新会话",
            status: "idle",
            workspaceRoot: "/repo",
            createdAt: "2026-12-01T10:00:00.000Z",
            updatedAt: "2026-12-01T10:00:00.000Z",
            lastSeq: 0
          },
          events: [],
          todos: [],
          diffs: [],
          artifacts: []
        };
      }
      if (method === "session.list") {
        return [];
      }
      if (method === "session.send") {
        return { runId: "run-183", accepted: true };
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
      } as never,
      connected: true,
      executionMode: "local-daemon",
      settings: serverSettings,
      settingsModalOpen: true,
      activeSessionId: null,
      activeSessionStatus: "idle",
      pendingComposerInsertion: null,
      toastMessage: null,
      mcpCapabilitiesByServer: {},
      mcpCapabilitiesLoadingByServer: {}
    });

    render(<SettingsMcpSection modalOpen />);

    // 1. 仅提供 Tools 的连接器：展开后无报错，空态克制
    fireEvent.click(screen.getByTestId("mcp-capabilities-toggle-tools-srv"));
    await waitFor(() => {
      const toolsCaps = screen.getByTestId("mcp-capabilities-tools-srv");
      expect(toolsCaps.textContent).toContain("暂无可用资源或提示词");
      expect(within(toolsCaps).queryByRole("alert")).toBeNull();
    });

    // 2. 富能力连接器：点击快捷测试后自动展示 Resources & Prompts 与资源内容预览
    fireEvent.click(screen.getByRole("button", { name: "测试连接器 Rich MCP" }));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-resource-count-rich-srv").textContent).toContain("1 个资源");
      expect(screen.getByTestId("mcp-prompt-count-rich-srv").textContent).toContain("2 个提示词");
      expect(screen.getByTestId("mcp-capabilities-rich-srv").textContent).toContain("发布说明");
    });

    fireEvent.click(screen.getByRole("button", { name: "预览资源 发布说明" }));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-resource-preview-rich-srv").textContent).toContain(
        "RESOURCE-PREVIEW-183"
      );
    });

    // 3. 一键应用无参 Prompt 到输入框
    fireEvent.click(screen.getByTestId("mcp-prompt-fill-rich-srv-summarize_release"));
    await waitFor(() => {
      expect(useHarnessStore.getState().settingsModalOpen).toBe(false);
      expect(useHarnessStore.getState().pendingComposerInsertion?.text).toBe(
        "总结最近一次发布的全部亮点"
      );
      expect(useHarnessStore.getState().toastMessage?.text).toContain("总结发布说明");
    });

    // 4. 局部异常连接器：展示脱敏错误的同时保留已发现 Prompt，支持填参校验并发送
    fireEvent.click(screen.getByTestId("mcp-capabilities-toggle-partial-srv"));
    await waitFor(() => {
      expect(screen.getByTestId("mcp-resources-error-partial-srv").textContent).toContain(
        "资源接口不可达（已脱敏）"
      );
    });

    const partialCap = screen.getByTestId("mcp-capabilities-partial-srv");
    fireEvent.click(within(partialCap).getByRole("button", { name: "配置并应用提示词 review_topic" }));
    fireEvent.click(within(partialCap).getByTestId("mcp-prompt-send-partial-srv-review_topic"));
    expect(partialCap.textContent).toContain("请填写必填参数：topic");

    fireEvent.change(within(partialCap).getByLabelText("提示词 review_topic 参数 topic"), {
      target: { value: "沙箱策略" }
    });
    fireEvent.click(within(partialCap).getByTestId("mcp-prompt-send-partial-srv-review_topic"));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "session.send",
        expect.objectContaining({
          content: "核查主题：沙箱策略"
        })
      );
    });
  });

  it("#183 RightInspector 支持展开连接器资源与提示词并应用到输入框", async () => {
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "mcp.listCapabilities") {
        return [
          {
            serverId: "insp-mcp",
            serverName: "Inspector Docs",
            enabled: true,
            resources: [
              { uri: "docs://api", name: "api-ref", title: "API 参考", description: "接口文档" }
            ],
            prompts: [
              { name: "explain_api", title: "解释接口", description: "说明参数含义", arguments: [] }
            ],
            discoveredAt: "2026-12-01T10:00:00.000Z"
          }
        ];
      }
      if (method === "mcp.getPrompt") {
        const p = params as { serverId: string; name: string };
        return {
          serverId: p.serverId,
          serverName: "Inspector Docs",
          name: p.name,
          messages: [{ role: "user", text: "请详细解释 docs://api 接口用法" }],
          renderedText: "请详细解释 docs://api 接口用法"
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
      } as never,
      rightInspectorOpen: true,
      activeSessionId: null,
      pendingComposerInsertion: null,
      toastMessage: null,
      mcpCapabilitiesByServer: {},
      mcpCapabilitiesLoadingByServer: {},
      settings: {
        activeModelId: "",
        providers: [],
        models: [],
        systemInstructions: "",
        permissionMode: "auto",
        autocompactThresholdRatio: 0.82,
        autocompactBufferRatio: 0.15,
        mcpServers: [
          {
            id: "insp-mcp",
            name: "Inspector Docs",
            transport: "streamable_http",
            url: "http://127.0.0.1:4200/mcp",
            enabled: true,
            toolCount: 1
          }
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

    fireEvent.click(screen.getByTestId("inspector-mcp-toggle"));
    fireEvent.click(screen.getByTestId("inspector-mcp-cap-toggle-insp-mcp"));

    await waitFor(() => {
      const capPanel = screen.getByTestId("inspector-mcp-capabilities-insp-mcp");
      expect(capPanel.textContent).toContain("API 参考");
      expect(capPanel.textContent).toContain("解释接口");
    });

    fireEvent.click(screen.getByTestId("mcp-prompt-fill-insp-mcp-explain_api"));
    await waitFor(() => {
      expect(useHarnessStore.getState().pendingComposerInsertion?.text).toBe(
        "请详细解释 docs://api 接口用法"
      );
      expect(useHarnessStore.getState().toastMessage?.text).toContain("解释接口");
    });
  });

  it("云端模式隐藏目录选择器/+添加文件夹/Worktree/工作区UI，本机模式保留目录选择，且 mountFolder 云端报错 (#246)", async () => {
    const now = "2026-12-01T00:00:00.000Z";
    const orgMock = {
      id: "org-246",
      slug: "org-246",
      name: "Org 246",
      status: "active" as const,
      defaultPermissionMode: "auto" as const,
      allowedPermissionModes: ["ask", "plan", "code", "auto"] as PermissionMode[],
      maxSandboxes: 10,
      maxRunningSandboxes: 5,
      maxRunningSessionSpaces: 5,
      maxRetainedSessionSpaces: 10,
      sessionSpaceRetentionDays: 30,
      sandboxImage: "tracking-harness-sandbox:latest",
      systemInstructionsPrefix: "",
      createdAt: now,
      updatedAt: now
    };
    const userMock = {
      id: "u-246",
      email: "u246@example.com",
      displayName: "Cloud User",
      platformRole: "user" as const,
      status: "active" as const,
      createdAt: now
    };

    // 1. 云端模式：隐藏目录挂载触发器、+ 菜单中“添加文件夹”、Worktree 开关，且 mountFolder 拒绝执行
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      bootstrapControlCenter: vi.fn(async () => {}),
      authStatus: "authenticated",
      executionMode: "cloud",
      currentUser: userMock,
      activeOrg: orgMock,
      connected: true,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      activeSessionId: null,
      sessions: [],
      workspaces: [],
      activeWorkspaceId: null,
      environment: {
        hostLabel: "云端沙箱",
        mode: "sandbox",
        platform: "linux",
        workspaceRoots: ["/workspace"],
        activeRoot: "/workspace",
        gitRepoRoot: "/workspace",
        gitBranch: "main",
        vncAvailable: false
      }
    });

    const cloudBridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      runtimeMode: "cloud",
      requireControlCenterAuth: true
    });
    const view = render(<WorkbenchLayout platformBridge={cloudBridge} />);

    expect(screen.queryByTestId("composer-workspace-btn")).toBeNull();
    expect(screen.queryByTestId("composer-worktree-toggle")).toBeNull();
    expect(screen.queryByTestId("desktop-cloud-workspace-bar")).toBeNull();
    expect(screen.queryByTestId("environment-workspace-label")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    const plusMenu = screen.getByTestId("composer-plus-menu");
    expect(within(plusMenu).queryByText("添加文件夹")).toBeNull();
    expect(within(plusMenu).getByText("添加文件或图片")).toBeTruthy();
    expect(within(plusMenu).getByText("斜杠命令")).toBeTruthy();

    await expect(useHarnessStore.getState().mountFolder("/tmp/forbidden")).rejects.toThrow(
      "云端会话不支持切换工作目录"
    );

    view.unmount();
    cleanup();

    // 2. 本机模式：保留目录选择器与 + 菜单中的“添加文件夹”
    useHarnessStore.setState({
      executionMode: "local-daemon",
      authStatus: "authenticated",
      currentUser: {
        id: "u-246",
        email: "u246@example.com",
        displayName: "U246",
        platformRole: "user",
        status: "active",
        createdAt: now
      },
      environment: {
        hostLabel: "本机",
        mode: "local",
        platform: "win32",
        workspaceRoots: ["D:/repo"],
        activeRoot: "D:/repo",
        gitRepoRoot: "D:/repo",
        gitBranch: "main",
        vncAvailable: false
      }
    });
    const localBridge = createBrowserPlatformBridge({
      isDesktop: true,
      platform: "windows",
      runtimeMode: "local-daemon",
      localDaemonUrl: "http://127.0.0.1:14310",
      requireControlCenterAuth: true
    });
    render(<WorkbenchLayout platformBridge={localBridge} />);

    expect(screen.getByTestId("composer-workspace-btn")).toBeTruthy();
    expect(screen.getByTestId("environment-workspace-label").textContent).toBe("D: · repo");
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    const localPlusMenu = screen.getByTestId("composer-plus-menu");
    expect(within(localPlusMenu).getByText("添加文件夹")).toBeTruthy();
  });

  it("#242 CustomizeSkillsSection 空态去除路径说明书且新建技能模板不包含教学占位句", () => {
    useHarnessStore.setState({
      customizeModalOpen: true,
      skills: [],
      memories: []
    });

    render(<CustomizeModal />);

    expect(screen.getByText("还没有技能")).toBeTruthy();
    expect(screen.getByRole("button", { name: "新建技能" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "导入技能" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("请将包含");
    expect(document.body.textContent).not.toContain(".tracking-harness/skills/");
    expect(document.body.textContent).not.toContain(".agents/skills/");
    expect(document.body.textContent).not.toContain("~/.agents/skills/");

    fireEvent.click(screen.getByRole("button", { name: "新建技能" }));
    const editor = screen.getByLabelText("新建技能 SKILL.md 编辑器") as HTMLTextAreaElement;
    expect(editor.value).toContain("---");
    expect(editor.value).toContain("name:");
    expect(editor.value).toContain("description:");
    expect(editor.value).toContain("# ");
    expect(editor.value).not.toContain("描述该技能的适用场景与核心能力。");
    expect(editor.value).not.toContain("在此编写技能执行步骤与约束。");
  });

  it("#244 Customize 记忆空态与技能分组标题不展示目录路径教学", () => {
    useHarnessStore.setState({
      customizeModalOpen: true,
      memories: [],
      skills: [
        {
          id: "proj-skill",
          name: "proj-skill",
          description: "项目技能",
          path: "/skills/proj-skill/SKILL.md",
          scope: "project",
          enabled: true,
          tokensEstimate: 20
        },
        {
          id: "global-skill",
          name: "global-skill",
          description: "全局技能",
          path: "/global-skills/global-skill/SKILL.md",
          scope: "global",
          enabled: true,
          tokensEstimate: 25
        }
      ]
    });

    render(<CustomizeModal />);

    expect(screen.getByText("还没有记忆文件")).toBeTruthy();
    expect(screen.getByRole("button", { name: "创建 AGENTS.md" })).toBeTruthy();
    expect(screen.getByText("项目级作用域（1）")).toBeTruthy();
    expect(screen.getByText("全局作用域（1）")).toBeTruthy();
    expect(document.body.textContent).not.toContain("在工作区根目录创建");
    expect(document.body.textContent).not.toContain(".tracking-harness/skills · .agents/skills");
    expect(document.body.textContent).not.toContain("~/.tracking-harness/skills · ~/.agents/skills");
  });

  it("#345 LeftSidebar 账户菜单内置浅色/深色/跟随系统三档主题且移除底栏两态切换按钮", () => {
    const originalMatchMedia = window.matchMedia;
    let darkMatches = true;
    const listeners: Array<() => void> = [];
    window.matchMedia = vi.fn(() => ({
      matches: darkMatches,
      media: "(prefers-color-scheme: dark)",
      onchange: null,
      addEventListener: (_ev: string, fn: () => void) => {
        listeners.push(fn);
      },
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    })) as unknown as typeof window.matchMedia;

    try {
      useHarnessStore.setState({
        leftSidebarOpen: true,
        themePreference: "light",
        theme: "light",
        currentUser: {
          id: "u-345",
          email: "ux345@example.com",
          displayName: "韩大哥",
          platformRole: "user",
          status: "active",
          createdAt: "2026-12-04T00:00:00.000Z"
        },
        activeOrg: {
          id: "org-345",
          name: "研发效能",
          slug: "rd-eff",
          status: "active",
          defaultPermissionMode: "auto",
          allowedPermissionModes: ["ask", "auto", "plan", "code"],
          maxSandboxes: 5,
          maxRunningSandboxes: 3,
          maxRunningSessionSpaces: 3,
          maxRetainedSessionSpaces: 5,
          sessionSpaceRetentionDays: 14,
          sandboxImage: "tracking-harness/sandbox:latest",
          systemInstructionsPrefix: "",
          createdAt: "2026-12-04T00:00:00.000Z",
          updatedAt: "2026-12-04T00:00:00.000Z"
        }
      });

      render(
        <ContextMenuProvider>
          <LeftSidebar />
          <SettingsModal />
        </ContextMenuProvider>
      );

      // 底栏不再出现两态太阳/月亮按钮
      expect(screen.queryByTitle("切换到深色主题")).toBeNull();
      expect(screen.queryByTitle("切换到浅色主题")).toBeNull();

      // 打开左下角账户菜单并选「跟随系统」
      fireEvent.click(screen.getByTestId("sidebar-account-trigger"));
      const systemBtn = screen.getByTestId("sidebar-theme-option-system");
      expect(systemBtn.textContent).toBe("跟随系统");
      fireEvent.click(systemBtn);

      expect(useHarnessStore.getState().themePreference).toBe("system");
      expect(useHarnessStore.getState().theme).toBe("dark");
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(systemBtn.getAttribute("aria-pressed")).toBe("true");

      // 关闭菜单后切回浅色系统偏好，仍保持跟随系统
      fireEvent.keyDown(window, { key: "Escape" });
      darkMatches = false;
      act(() => {
        useHarnessStore.getState().setThemePreference("system");
      });
      expect(useHarnessStore.getState().themePreference).toBe("system");
      expect(useHarnessStore.getState().theme).toBe("light");
      expect(document.documentElement.classList.contains("dark")).toBe(false);

      // 与设置页双向同步
      fireEvent.click(screen.getByTitle("设置"));
      const appearanceSection = screen.getByTestId("settings-appearance-section");
      expect(
        within(appearanceSection).getByRole("radio", { name: "跟随系统" }).getAttribute("aria-checked")
      ).toBe("true");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("#347 SidebarListRow 统一封装侧栏整行悬停/选中背景并将右侧操作收入同一容器内", () => {
    const onMainClick = vi.fn();
    const onActionClick = vi.fn();
    const { rerender } = render(
      <SidebarListRow
        data-testid="unit-sidebar-row"
        onClick={onMainClick}
        actions={
          <SidebarRowActionButton
            revealOnHover
            aria-label="行操作"
            onClick={onActionClick}
          >
            <span>操作</span>
          </SidebarRowActionButton>
        }
      >
        <span>行标题</span>
      </SidebarListRow>
    );

    const row = screen.getByTestId("unit-sidebar-row");
    const mainBtn = screen.getByRole("button", { name: "行标题" });
    const actionBtn = screen.getByRole("button", { name: "行操作" });
    expect(row.className).toContain("rounded-lg");
    expect(row.className).toContain("hover:bg-hover");
    expect(row.contains(mainBtn)).toBe(true);
    expect(row.contains(actionBtn)).toBe(true);
    expect(mainBtn.className).not.toContain("hover:bg-hover");
    expect(actionBtn.className).not.toContain("hover:bg-hover");
    expect(actionBtn.className).toContain("hover:bg-status-neutral-bg");
    expect(actionBtn.className).toContain("group-hover/row:opacity-100");

    fireEvent.click(mainBtn);
    fireEvent.click(actionBtn);
    expect(onMainClick).toHaveBeenCalledTimes(1);
    expect(onActionClick).toHaveBeenCalledTimes(1);

    rerender(
      <SidebarListRow
        data-testid="unit-sidebar-row"
        active
        onClick={onMainClick}
      >
        <span>行标题</span>
      </SidebarListRow>
    );
    expect(screen.getByTestId("unit-sidebar-row").className).toContain("bg-active");
    expect(screen.getByRole("button", { name: "行标题" }).className).not.toContain("hover:bg-hover");
  });

  it("#347 LeftSidebar 新建对话、Bot、群聊、普通对话（含置顶/归档）及分组/分段标题共用统一行容器且保留全部操作", async () => {
    const now = "2026-12-04T12:00:00.000Z";
    const realCreateNewSession = useHarnessStore.getState().createNewSession;
    const createNewSessionSpy = vi.fn(async () => undefined);

    const botSession: SessionSummary = {
      id: "sess-bot-347",
      title: "巡检 Bot",
      kind: "bot_dm",
      botId: "bot-347",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      isUnread: false,
      isPinned: false,
      isArchived: false,
      createdAt: now,
      updatedAt: now
    };
    const groupSession: SessionSummary = {
      id: "sess-grp-347",
      title: "研发协同群",
      kind: "group",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      isUnread: false,
      isPinned: false,
      isArchived: false,
      participants: [{ type: "bot", id: "bot-347", name: "巡检 Bot" }],
      createdAt: now,
      updatedAt: now
    };
    const pinnedSession: SessionSummary = {
      id: "sess-pin-347",
      title: "置顶任务347",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      isUnread: false,
      isPinned: true,
      isArchived: false,
      createdAt: now,
      updatedAt: now
    };
    const chatSession: SessionSummary = {
      id: "sess-chat-347",
      title: "普通对话347",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      isUnread: false,
      isPinned: false,
      isArchived: false,
      createdAt: now,
      updatedAt: now
    };
    const archivedSession: SessionSummary = {
      id: "sess-arch-347",
      title: "已归档对话347",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 1,
      isUnread: false,
      isPinned: false,
      isArchived: true,
      createdAt: now,
      updatedAt: now
    };
    const customGroup: SessionGroup = {
      id: "sgrp-347",
      name: "架构研究347",
      sortOrder: 0,
      createdAt: now,
      updatedAt: now
    };
    const preset347: EnvironmentPreset = {
      id: "preset-347",
      name: "测试预设347",
      workspaceRoots: ["/repo"],
      connectorIds: [],
      permissionMode: "auto",
      createdAt: now
    };

    try {
      useHarnessStore.setState({
        leftSidebarOpen: true,
        executionMode: "cloud",
        sessionsLoading: false,
        activeSessionId: chatSession.id,
        loadingSessionId: null,
        sessions: [botSession, groupSession, pinnedSession, chatSession, archivedSession],
        sessionGroups: [customGroup],
        presets: [preset347],
        bots: [
          {
            id: "bot-347",
            name: "巡检 Bot",
            instructions: "",
            shareScope: "private",
            sharedUserIds: [],
            dmSessionId: botSession.id,
            isOwner: true,
            createdAt: now,
            updatedAt: now
          }
        ],
        environment: {
          hostLabel: "云端沙箱",
          mode: "sandbox",
          platform: "linux",
          workspaceRoots: ["/repo"],
          activeRoot: "/repo",
          isGitRepo: true,
          gitRepoRoot: "/repo",
          gitBranch: "main",
          vncAvailable: false
        },
        createNewSession: createNewSessionSpy as never
      });

      render(
        <ContextMenuProvider>
          <LeftSidebar />
        </ContextMenuProvider>
      );

      const sidebar = screen.getByLabelText("左侧导航栏");

      // 1) 顶部「新建对话」行：主按钮与新建临时会话、预设下拉、新建 Worktree 按钮共处同一圆角容器
      const newChatBtn = within(sidebar).getByRole("button", { name: /^新建对话$/ });
      const newChatRow = newChatBtn.closest(".group\\/row") as HTMLElement;
      expect(newChatRow).toBeTruthy();
      expect(newChatRow.className).toContain("rounded-lg");
      expect(newChatRow.className).toContain("hover:bg-hover");

      const ephemeralBtn = within(sidebar).getByTestId("sidebar-new-ephemeral-session-btn");
      const presetBtn = within(sidebar).getByRole("button", { name: "从环境预设新建对话" });
      const worktreeBtn = within(sidebar).getByTestId("sidebar-new-worktree-session-btn");
      for (const btn of [newChatBtn, ephemeralBtn, presetBtn, worktreeBtn]) {
        expect(newChatRow.contains(btn)).toBe(true);
        expect(btn.className).not.toContain("hover:bg-hover");
      }

      // 打开预设下拉时整行保持高亮，子按钮使用 rowAction 轻反馈而非 bg-hover
      fireEvent.click(presetBtn);
      expect(newChatRow.className).toContain("bg-hover");
      expect(presetBtn.className).toContain("bg-status-neutral-bg");
      expect(presetBtn.className).not.toContain("bg-hover");
      fireEvent.keyDown(window, { key: "Escape" });

      fireEvent.click(newChatBtn);
      fireEvent.click(ephemeralBtn);
      fireEvent.click(worktreeBtn);
      expect(createNewSessionSpy).toHaveBeenCalledTimes(3);

      // 2) Bot、群聊、置顶、普通对话、已归档全部走统一 SidebarListRow
      fireEvent.click(within(sidebar).getByText("已归档"));
      for (const [sid, title, isActive] of [
        [botSession.id, "巡检 Bot", false],
        [groupSession.id, "研发协同群", false],
        [pinnedSession.id, "置顶任务347", false],
        [chatSession.id, "普通对话347", true],
        [archivedSession.id, "已归档对话347", false]
      ] as const) {
        const row = sidebar.querySelector(`[data-session-id="${sid}"]`) as HTMLElement;
        expect(row).toBeTruthy();
        expect(row.className).toContain("rounded-lg");
        if (isActive) {
          expect(row.className).toContain("bg-active");
        } else {
          expect(row.className).toContain("hover:bg-hover");
        }
        const mainBtn = within(row).getByRole("button", { name: title });
        const moreBtn = within(row).getByRole("button", { name: `对话操作：${title}` });
        expect(mainBtn.className).not.toContain("hover:bg-hover");
        expect(moreBtn.className).not.toContain("hover:bg-hover");
        expect(moreBtn.className).not.toContain("mr-1");
        expect(moreBtn.className).toContain("hover:bg-status-neutral-bg");
      }

      // 3) Bot / 群聊分段标题与会话分组标题：标题与右侧 + / 设置按钮同属一个圆角悬停容器
      const botsSection = within(sidebar).getByTestId("sidebar-cloud-bots-section");
      const botAddBtn = within(botsSection).getByTestId("sidebar-bots-section-add-btn");
      const botHeaderRow = botAddBtn.closest(".group\\/row") as HTMLElement;
      const botTitleBtn = within(botHeaderRow).getByRole("button", { name: "Bot" });
      expect(botHeaderRow.className).toContain("rounded-lg");
      expect(botHeaderRow.className).toContain("hover:bg-hover");
      expect(botTitleBtn.className).not.toContain("hover:bg-hover");
      expect(botAddBtn.className).not.toContain("hover:bg-hover");
      expect(botAddBtn.className).not.toContain("opacity-0");

      const groupsSection = within(sidebar).getByTestId("sidebar-cloud-groups-section");
      const groupAddBtn = within(groupsSection).getByTestId("sidebar-group-chats-section-add-btn");
      const groupHeaderRow = groupAddBtn.closest(".group\\/row") as HTMLElement;
      const groupTitleBtn = within(groupHeaderRow).getByRole("button", { name: "群聊" });
      expect(groupHeaderRow.className).toContain("rounded-lg");
      expect(groupHeaderRow.className).toContain("hover:bg-hover");
      expect(groupTitleBtn.className).not.toContain("hover:bg-hover");
      expect(groupAddBtn.className).not.toContain("hover:bg-hover");

      const sessionGroupWrap = within(sidebar).getByTestId(`sidebar-session-group-${customGroup.id}`);
      const grpSettingsBtn = within(sessionGroupWrap).getByRole("button", { name: "分组设置：架构研究347" });
      const grpHeaderRow = grpSettingsBtn.closest(".group\\/row") as HTMLElement;
      const grpToggleBtn = within(grpHeaderRow).getByRole("button", { name: "架构研究347" });
      expect(grpHeaderRow.className).toContain("rounded-lg");
      expect(grpHeaderRow.className).toContain("hover:bg-hover");
      expect(grpToggleBtn.className).not.toContain("hover:bg-hover");
      expect(grpSettingsBtn.className).not.toContain("hover:bg-hover");
      expect(grpSettingsBtn.className).toContain("hover:bg-status-neutral-bg");
    } finally {
      useHarnessStore.setState({ createNewSession: realCreateNewSession });
    }
  });
});
