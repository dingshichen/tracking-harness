// @vitest-environment happy-dom
import React, { useRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotTicketAttention } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { BotBrowserTakeoverModal } from "../components/BotBrowserTakeoverModal.js";
import { ConfigScopeSwitch } from "../components/ConfigScopeSwitch.js";
import { ContextMenuProvider, useContextMenu } from "../components/ContextMenu.js";
import { ForwardArtifactPopover } from "../components/ForwardArtifactPopover.js";
import { ModalBackdrop } from "../components/Modals.js";
import { PermissionModeMenu } from "../components/PermissionModeMenu.js";
import { VncTakeoverViewport } from "../components/VncTakeoverViewport.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ContextRingGauge } from "../components/composer/ContextRingGauge.js";
import { DropdownButton, Select } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { buildArtifactExportFileName } from "../utils/artifact-export.js";
import {
  REAL_INIT,
  REAL_SHOW_TOAST,
  registerUiWorkbenchHooks
} from "./helpers/ui-test-helpers.js";

const mockRfbInstances: Array<{
  scaleViewport: boolean;
  resizeSession: boolean;
  clipViewport: boolean;
  clipboardPasteFrom: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  emit: (type: string, event?: unknown) => void;
}> = [];

vi.mock("@novnc/novnc", () => {
  return {
    default: class MockRFB {
      scaleViewport = false;
      resizeSession = false;
      clipViewport = false;
      private listeners = new Map<string, Set<(ev?: unknown) => void>>();
      clipboardPasteFrom = vi.fn();
      focus = vi.fn();
      disconnect = vi.fn();
      constructor() {
        mockRfbInstances.push(this);
      }
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        let bucket = this.listeners.get(type);
        if (!bucket) {
          bucket = new Set();
          this.listeners.set(type, bucket);
        }
        bucket.add(fn);
      }
      removeEventListener(type: string, fn: (ev?: unknown) => void) {
        this.listeners.get(type)?.delete(fn);
      }
      emit(type: string, event?: unknown) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn(event);
        }
      }
    }
  };
});

registerUiWorkbenchHooks();

describe("Issue #679: 浮层、右键菜单、转发弹层与权限/作用域切换键盘与视口闭环", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("Select 与 DropdownButton 在高亮切换时调用 scrollIntoView、绑定 aria-activedescendant、容器可承接键盘且 FloatingMenuPortal 跳过内部滚动并在锚点滚出可视区时关闭", () => {
    const scrollSpy = vi.fn();
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    try {
      const onSelectChange = vi.fn();
      const onDropdownSelect = vi.fn();
      const manyOptions = Array.from({ length: 12 }, (_, idx) => ({
        value: `opt-${idx}`,
        label: `选项 ${idx + 1}`
      }));

      render(
        <div data-testid="scroll-host" style={{ overflowY: "auto", height: 200 }}>
          <Select
            aria-label="长列表选择"
            value="opt-0"
            options={manyOptions}
            onValueChange={onSelectChange}
          />
          <DropdownButton
            label="长操作菜单"
            menuAriaLabel="长操作菜单列表"
            items={manyOptions.map((o) => ({
              id: o.value,
              label: o.label,
              onSelect: () => onDropdownSelect(o.value)
            }))}
          />
        </div>
      );

      // 1. Select：展开后检查 id、aria-activedescendant、scrollIntoView 与 listbox 焦点键盘承接
      const selectTrigger = screen.getByRole("button", { name: "长列表选择" });
      let anchorRect = new DOMRect(20, 40, 140, 32);
      vi.spyOn(selectTrigger, "getBoundingClientRect").mockImplementation(() => anchorRect);

      fireEvent.click(selectTrigger);
      const listbox = screen.getByRole("listbox", { name: "长列表选择列表" });
      const firstOpt = within(listbox).getByRole("option", { name: "选项 1" });
      expect(firstOpt.id).toBeTruthy();
      expect(selectTrigger.getAttribute("aria-activedescendant")).toBe(firstOpt.id);
      expect(listbox.getAttribute("aria-activedescendant")).toBe(firstOpt.id);
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });

      // 模拟点击滚动条使 listbox 获焦，仍可用键盘导航并回车确认
      listbox.focus();
      scrollSpy.mockClear();
      fireEvent.keyDown(listbox, { key: "End" });
      const lastOpt = within(listbox).getByRole("option", { name: "选项 12" });
      expect(listbox.getAttribute("aria-activedescendant")).toBe(lastOpt.id);
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });

      // 浮层内部自身滚动不应关闭浮层
      fireEvent.scroll(listbox);
      expect(screen.getByRole("listbox", { name: "长列表选择列表" })).toBeTruthy();

      // 外层滚动将锚点滚出可视区时自动关闭浮层
      anchorRect = new DOMRect(20, -60, 140, 32);
      fireEvent.scroll(screen.getByTestId("scroll-host"));
      expect(screen.queryByRole("listbox", { name: "长列表选择列表" })).toBeNull();

      // 重新打开并通过 listbox 回车确认选中
      anchorRect = new DOMRect(20, 40, 140, 32);
      fireEvent.click(selectTrigger);
      const reopenedListbox = screen.getByRole("listbox", { name: "长列表选择列表" });
      fireEvent.keyDown(reopenedListbox, { key: "ArrowDown" });
      fireEvent.keyDown(reopenedListbox, { key: "Enter" });
      expect(onSelectChange).toHaveBeenCalledWith("opt-1");

      // 2. DropdownButton：同样具备 id、aria-activedescendant、scrollIntoView 与菜单容器键盘承接
      const dropdownTrigger = screen.getByRole("button", { name: "长操作菜单" });
      fireEvent.click(dropdownTrigger);
      const menu = screen.getByRole("menu", { name: "长操作菜单列表" });
      const firstMenuItem = within(menu).getByRole("menuitem", { name: "选项 1" });
      expect(firstMenuItem.id).toBeTruthy();
      expect(dropdownTrigger.getAttribute("aria-activedescendant")).toBe(firstMenuItem.id);
      scrollSpy.mockClear();
      fireEvent.keyDown(menu, { key: "End" });
      const lastMenuItem = within(menu).getByRole("menuitem", { name: "选项 12" });
      expect(menu.getAttribute("aria-activedescendant")).toBe(lastMenuItem.id);
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });
      fireEvent.keyDown(menu, { key: "Enter" });
      expect(onDropdownSelect).toHaveBeenCalledWith("opt-11");
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("ContextMenu 限制最大高度可滚动、Escape 不穿透底层弹窗，且二级子菜单具备斜滑宽限延迟", () => {
    vi.useFakeTimers();
    const onCloseModal = vi.fn();

    const Trigger: React.FC = () => {
      const { openContextMenuAt } = useContextMenu();
      return (
        <button
          type="button"
          data-testid="open-ctx-btn"
          onClick={() =>
            openContextMenuAt(100, 100, [
              {
                id: "parent-sub",
                label: "更多操作",
                children: [
                  { id: "sub-1", label: "子项一", onSelect: vi.fn() },
                  { id: "sub-2", label: "子项二", onSelect: vi.fn() }
                ]
              },
              { id: "plain-1", label: "普通项", onSelect: vi.fn() }
            ])
          }
        >
          打开菜单
        </button>
      );
    };

    render(
      <ContextMenuProvider>
        <ModalBackdrop title="底层弹窗" onClose={onCloseModal}>
          <Trigger />
        </ModalBackdrop>
      </ContextMenuProvider>
    );

    fireEvent.click(screen.getByTestId("open-ctx-btn"));
    const mainMenu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(mainMenu.style.maxHeight).toBe("calc(100vh - 16px)");
    expect(mainMenu.className).toContain("overflow-y-auto");

    // 悬停到带子菜单项展开子菜单
    const subParent = within(mainMenu).getByRole("menuitem", { name: "更多操作" });
    fireEvent.mouseEnter(subParent);
    const subMenu = screen.getByRole("menu", { name: "子菜单" });
    expect(subMenu).toBeTruthy();

    // 斜滑掠过相邻普通项时 100ms 内不会立即秒关，移入子菜单可取消关闭
    const plainItem = within(mainMenu).getByRole("menuitem", { name: "普通项" });
    fireEvent.mouseEnter(plainItem);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.getByRole("menu", { name: "子菜单" })).toBeTruthy();

    fireEvent.mouseEnter(subMenu);
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(screen.getByRole("menu", { name: "子菜单" })).toBeTruthy();

    // 再次移到普通项且停满宽限时间后关闭子菜单
    fireEvent.mouseEnter(plainItem);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByRole("menu", { name: "子菜单" })).toBeNull();

    // 按 Escape 仅关闭右键菜单，不得穿透关闭底层 ModalBackdrop
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "上下文菜单" })).toBeNull();
    expect(onCloseModal).not.toHaveBeenCalled();

    // 再按一次 Escape 才关闭底层弹窗
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseModal).toHaveBeenCalledTimes(1);
  });

  it("ForwardArtifactPopover 带 data-floating-portal、Esc 不穿透弹窗、实测尺寸定位并展示搜索 0 命中空态", () => {
    const onCloseModal = vi.fn();
    const onClosePopover = vi.fn();

    useHarnessStore.setState({
      executionMode: "local-daemon",
      bots: [],
      sessions: [],
      orgMembers: []
    });

    const Harness: React.FC = () => {
      const anchorRef = useRef<HTMLButtonElement>(null);
      return (
        <ModalBackdrop title="预览弹窗" onClose={onCloseModal}>
          <button ref={anchorRef} type="button">
            转发按钮
          </button>
          <ForwardArtifactPopover
            open
            anchorRef={anchorRef}
            source={{
              kind: "artifact",
              artifact: {
                artifactId: "a1",
                title: "测试文档",
                kind: "markdown",
                content: "# Hello",
                version: 1,
                createdAt: "2026-12-20T10:00:00.000Z"
              }
            }}
            onClose={onClosePopover}
          />
        </ModalBackdrop>
      );
    };

    render(<Harness />);
    const popover = screen.getByTestId("forward-artifact-popover");
    expect(popover.getAttribute("data-floating-portal")).toBe("true");

    const searchInput = screen.getByTestId("forward-search-input");
    fireEvent.change(searchInput, { target: { value: "不存在的目标XYZ" } });
    expect(screen.getByTestId("forward-empty-state").textContent).toBe("未找到匹配目标");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClosePopover).toHaveBeenCalledTimes(1);
    expect(onCloseModal).not.toHaveBeenCalled();
  });

  it("PermissionModeMenu 在焦点位于输入框时不劫持数字键 1~5，且 ConfigScopeSwitch 支持 roving tabIndex 与左右键/Home/End 导航", () => {
    const onModeChange = vi.fn();
    const onOpenChange = vi.fn();
    const onScopeChange = vi.fn();
    const setConfigTargetMode = vi.fn(async (mode: "local-daemon" | "cloud") => {
      useHarnessStore.setState({ configTargetMode: mode });
    });

    useHarnessStore.setState({
      platformBridge: createBrowserPlatformBridge({
        isDesktop: true,
        platform: "windows",
        supportsCloudSessions: true
      }),
      authStatus: "authenticated",
      currentUser: {
        id: "u1",
        email: "dev@test.local",
        displayName: "Dev",
        platformRole: "user",
        status: "active",
        createdAt: "2026-12-20T00:00:00.000Z"
      },
      configTargetMode: "local-daemon",
      setConfigTargetMode
    });

    render(
      <div>
        <input data-testid="other-text-input" type="text" />
        <PermissionModeMenu
          value="auto"
          open={true}
          onOpenChange={onOpenChange}
          onValueChange={onModeChange}
        />
        <ConfigScopeSwitch onChange={onScopeChange} />
      </div>
    );

    // 焦点位于普通输入框时按数字键 2 不得劫持切换权限模式
    const otherInput = screen.getByTestId("other-text-input");
    otherInput.focus();
    fireEvent.keyDown(otherInput, { key: "2" });
    expect(onModeChange).not.toHaveBeenCalled();

    // ConfigScopeSwitch roving tabIndex + focus-visible + ArrowRight / ArrowLeft / Home / End
    const localTab = screen.getByTestId("config-scope-local-btn");
    const cloudTab = screen.getByTestId("config-scope-cloud-btn");
    expect(localTab.tabIndex).toBe(0);
    expect(cloudTab.tabIndex).toBe(-1);
    expect(localTab.className).toContain("focus-visible:ring-2");

    localTab.focus();
    fireEvent.keyDown(localTab, { key: "ArrowRight" });
    expect(setConfigTargetMode).toHaveBeenCalledWith("cloud");
    expect(onScopeChange).toHaveBeenCalledWith("cloud");
    expect(document.activeElement).toBe(cloudTab);
    expect(cloudTab.tabIndex).toBe(0);
    expect(localTab.tabIndex).toBe(-1);

    fireEvent.keyDown(cloudTab, { key: "Home" });
    expect(setConfigTargetMode).toHaveBeenLastCalledWith("local-daemon");
    expect(document.activeElement).toBe(localTab);

    fireEvent.keyDown(localTab, { key: "End" });
    expect(setConfigTargetMode).toHaveBeenLastCalledWith("cloud");
    expect(document.activeElement).toBe(cloudTab);
  });
});

describe("Issue #680: VNC 远程接管剪贴板、1:1 缩放切换与快捷键防劫持", () => {
  afterEach(() => {
    cleanup();
    mockRfbInstances.length = 0;
    vi.restoreAllMocks();
    useHarnessStore.setState({
      init: REAL_INIT,
      showToast: REAL_SHOW_TOAST,
      searchModalOpen: false,
      sideChatOpen: false,
      openPanels: []
    });
  });

  it("VncTakeoverViewport 支持中文/密码发送到远程剪贴板、接收远程 clipboard 同步与适应窗口 / 1:1 原尺寸切换", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText }
    });

    render(<VncTakeoverViewport vncUrl="ws://127.0.0.1:6080/websockify" />);
    expect(mockRfbInstances).toHaveLength(1);
    const rfb = mockRfbInstances[0]!;

    // 默认适应窗口模式
    expect(rfb.scaleViewport).toBe(true);
    expect(rfb.resizeSession).toBe(true);
    expect(screen.getByTestId("novnc-canvas-container").className).toContain("overflow-hidden");

    // 切换 1:1 原尺寸模式
    const scaleBtn = screen.getByTestId("novnc-scale-toggle-btn");
    fireEvent.click(scaleBtn);
    expect(rfb.scaleViewport).toBe(false);
    expect(rfb.resizeSession).toBe(false);
    expect(rfb.clipViewport).toBe(true);
    expect(scaleBtn.textContent).toContain("1:1 原尺寸");
    expect(screen.getByTestId("novnc-canvas-container").className).toContain("overflow-auto");

    // 连接建立后启用粘贴文本面板并发送中文与复杂密码
    act(() => {
      rfb.emit("connect");
    });
    const clipboardToggle = screen.getByTestId("novnc-clipboard-toggle-btn") as HTMLButtonElement;
    expect(clipboardToggle.disabled).toBe(false);
    fireEvent.click(clipboardToggle);

    const textarea = screen.getByTestId("novnc-clipboard-input");
    fireEvent.change(textarea, { target: { value: "中文验证码#P@ssw0rd!" } });
    fireEvent.click(screen.getByTestId("novnc-clipboard-send-btn"));
    expect(rfb.clipboardPasteFrom).toHaveBeenCalledWith("中文验证码#P@ssw0rd!");
    expect(rfb.focus).toHaveBeenCalled();

    // 远程触发 clipboard 事件应同步至本地剪贴板并展示回显
    act(() => {
      rfb.emit("clipboard", { detail: { text: "MFA-884291" } });
    });
    expect(writeText).toHaveBeenCalledWith("MFA-884291");
    expect(screen.getByTestId("novnc-remote-clipboard-box").textContent).toContain("MFA-884291");
  });

  it("BotBrowserTakeoverModal 根节点带 data-modal-backdrop，且工作台全局快捷键与 Ctrl+U 在 noVNC 视口内不劫持", () => {
    const attention: BotTicketAttention = {
      id: "att_vnc_1",
      ticketId: "t_1",
      ticketTitle: "登录企业 SSO",
      botId: "bot_1",
      botName: "助手Bot",
      sessionId: "sess_bot_1",
      kind: "browser_takeover",
      question: "请完成 SSO 登录",
      createdAt: "2026-12-20T10:00:00.000Z",
      takeover: {
        leaseId: "lease_1",
        reason: "login",
        url: "https://sso.example.com"
      }
    };
    const requestBrowserLeaseVncTicket = vi.fn(async () => null);
    useHarnessStore.setState({ requestBrowserLeaseVncTicket });

    const { unmount } = render(
      <BotBrowserTakeoverModal
        attention={attention}
        onClose={vi.fn()}
        onResolved={vi.fn(async () => true)}
      />
    );
    expect(
      screen.getByTestId("bot-browser-takeover-modal").getAttribute("data-modal-backdrop")
    ).toBe("true");
    unmount();

    // 工作台打开内嵌 noVNC 接管视图时，在 novnc-viewport-root 内按 Ctrl+K/O/;/`/U 均不得触发工作台快捷键
    const pickFiles = vi.fn(async () => []);
    const bridge = {
      ...createBrowserPlatformBridge({ isDesktop: false, platform: "web" }),
      pickFiles,
      renderTakeoverViewport: ({ vncUrl }: { vncUrl: string }) => (
        <VncTakeoverViewport vncUrl={vncUrl} />
      )
    };
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      openPanels: ["browser"],
      searchModalOpen: false,
      sideChatOpen: false,
      viewDensity: "normal",
      pendingInterrupt: {
        kind: "takeover",
        interruptId: "int-680",
        reason: "login",
        url: "https://sso.example.com",
        vncUrl: "ws://127.0.0.1:6080/websockify",
        message: "请登录"
      }
    });

    render(<WorkbenchLayout platformBridge={bridge} />);
    const vncRoot = screen.getByTestId("novnc-viewport-root");
    const canvasHost = screen.getByTestId("novnc-canvas-container");
    canvasHost.tabIndex = 0;
    canvasHost.focus();

    fireEvent.keyDown(canvasHost, { key: "k", ctrlKey: true });
    fireEvent.keyDown(canvasHost, { key: "o", ctrlKey: true });
    fireEvent.keyDown(canvasHost, { key: ";", ctrlKey: true });
    fireEvent.keyDown(canvasHost, { key: "`", ctrlKey: true });
    fireEvent.keyDown(canvasHost, { key: "u", ctrlKey: true });

    expect(vncRoot).toBeTruthy();
    expect(useHarnessStore.getState().searchModalOpen).toBe(false);
    expect(useHarnessStore.getState().viewDensity).toBe("normal");
    expect(useHarnessStore.getState().sideChatOpen).toBe(false);
    expect(useHarnessStore.getState().openPanels).not.toContain("terminal");
    expect(pickFiles).not.toHaveBeenCalled();
  });
});

describe("Issue #681: 附件上传取消/去重/实时客户端/弹窗拦截、上下文圆环语义变量与产物安全文件名", () => {
  const realClient = useHarnessStore.getState().client;

  afterEach(() => {
    cleanup();
    useHarnessStore.setState({
      client: realClient,
      localClient: null,
      cloudClient: null,
      init: REAL_INIT,
      showToast: REAL_SHOW_TOAST,
      pendingAttachments: [],
      sessionDrafts: {},
      sessions: [],
      localSessions: [],
      cloudSessions: [],
      activeSessionId: null,
      toastMessage: null,
      searchModalOpen: false,
      cloudSyncStatus: "synced",
      executionMode: "local-daemon"
    });
    vi.restoreAllMocks();
  });

  it("Ctrl+U 在模态弹窗内被拦截，云端离线态点击上传前置走 canStartAttachmentUpload 不拉起文件选择框", async () => {
    const pickFiles = vi.fn(async () => []);
    const bridge = {
      ...createBrowserPlatformBridge({ isDesktop: true, platform: "windows" }),
      pickFiles
    };

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      connected: true,
      searchModalOpen: true,
      sessions: [
        {
          id: "sess-modal-681",
          title: "测试",
          status: "idle",
          permissionMode: "auto",
          workspaceRoot: "/repo",
          lastSeq: 0,
          createdAt: "2026-12-20T10:00:00.000Z",
          updatedAt: "2026-12-20T10:00:00.000Z"
        }
      ],
      activeSessionId: "sess-modal-681"
    });

    render(<WorkbenchLayout platformBridge={bridge} />);
    fireEvent.keyDown(window, { key: "u", ctrlKey: true });
    expect(pickFiles).not.toHaveBeenCalled();

    // 关闭弹窗并切为云端离线态：按 Ctrl+U 应前置拦截并展示离线提示，不拉起 pickFiles
    act(() => {
      useHarnessStore.setState({
        searchModalOpen: false,
        executionMode: "cloud",
        cloudSyncStatus: "offline"
      });
    });
    fireEvent.keyDown(window, { key: "u", ctrlKey: true });
    expect(pickFiles).not.toHaveBeenCalled();
    const err = await screen.findByTestId("composer-upload-error");
    expect(err.textContent).toContain("当前网络已离线");
  });

  it("多文件上传支持取消按钮中止、删会话自动中止、实时解析最新 client 与同文件去重提示", async () => {
    let resolveFirst!: (att: {
      id: string;
      kind: "file";
      name: string;
      path: string;
      sizeBytes: number;
    }) => void;
    const uploadFirstClient = vi.fn(
      (input: { name: string }) =>
        new Promise<{ id: string; kind: "file"; name: string; path: string; sizeBytes: number }>(
          (resolve) => {
            if (input.name === "first.txt") {
              resolveFirst = resolve;
            } else {
              resolve({
                id: `att-${input.name}`,
                kind: "file",
                name: input.name,
                path: `/uploads/${input.name}`,
                sizeBytes: 3
              });
            }
          }
        )
    );
    const uploadSecondClient = vi.fn(async (input: { name: string }) => ({
      id: `att-new-${input.name}`,
      kind: "file" as const,
      name: input.name,
      path: `/uploads/${input.name}`,
      sizeBytes: 3
    }));

    const sess = {
      id: "sess-cancel-681",
      title: "上传闭环",
      status: "idle" as const,
      permissionMode: "auto" as const,
      workspaceRoot: "/repo",
      lastSeq: 0,
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:00:00.000Z"
    };

    useHarnessStore.setState({
      client: {
        call: vi.fn(async () => ({})),
        subscribe: vi.fn(() => () => {}),
        uploadFile: uploadFirstClient
      } as never,
      init: vi.fn(async () => {}),
      connected: true,
      sessions: [sess],
      activeSessionId: sess.id,
      pendingAttachments: []
    });

    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);
    const fileInput = screen.getByLabelText("上传文件或图片") as HTMLInputElement;

    const bytesA = new Uint8Array([1, 2, 3]);
    const file1 = new File([bytesA], "first.txt", { type: "text/plain" });
    Object.defineProperty(file1, "arrayBuffer", { value: async () => bytesA.buffer });
    const file2 = new File([bytesA], "second.txt", { type: "text/plain" });
    Object.defineProperty(file2, "arrayBuffer", { value: async () => bytesA.buffer });

    // 1. 第一文件上传期间切到新 client，第二个文件应使用实时最新 client
    fireEvent.change(fileInput, { target: { files: [file1, file2] } });
    await screen.findByTestId("composer-upload-loading");
    await waitFor(() => expect(uploadFirstClient).toHaveBeenCalledTimes(1));

    act(() => {
      useHarnessStore.setState({
        client: {
          call: vi.fn(async () => ({})),
          subscribe: vi.fn(() => () => {}),
          uploadFile: uploadSecondClient
        } as never
      });
    });

    await act(async () => {
      resolveFirst({
        id: "att-first",
        kind: "file",
        name: "first.txt",
        path: "/uploads/first.txt",
        sizeBytes: 3
      });
    });

    await waitFor(() => expect(uploadSecondClient).toHaveBeenCalledTimes(1));
    expect(uploadSecondClient.mock.calls[0]?.[0]?.name).toBe("second.txt");

    // 2. 再次拖入/选择同名同大小文件 first.txt 应去重并提示
    fireEvent.change(fileInput, { target: { files: [file1] } });
    expect(uploadSecondClient).toHaveBeenCalledTimes(1);
    expect(useHarnessStore.getState().toastMessage?.text).toContain("已忽略重复附件：first.txt");

    // 3. 点击取消上传按钮立即中止后续上传且不产生报错
    const slowUpload = vi.fn(() => new Promise<never>(() => {}));
    act(() => {
      useHarnessStore.setState({
        client: {
          call: vi.fn(async () => ({})),
          subscribe: vi.fn(() => () => {}),
          uploadFile: slowUpload
        } as never
      });
    });
    const file3 = new File([bytesA], "third.txt", { type: "text/plain" });
    Object.defineProperty(file3, "arrayBuffer", { value: async () => bytesA.buffer });
    const file4 = new File([bytesA], "fourth.txt", { type: "text/plain" });
    Object.defineProperty(file4, "arrayBuffer", { value: async () => bytesA.buffer });

    fireEvent.change(fileInput, { target: { files: [file3, file4] } });
    const cancelBtn = await screen.findByTestId("composer-upload-cancel-btn");
    fireEvent.click(cancelBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("composer-upload-loading")).toBeNull();
    });
    expect(slowUpload).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("composer-upload-error")).toBeNull();

    // 4. 删除目标会话自动中止后台上传
    const slowUpload2 = vi.fn(() => new Promise<never>(() => {}));
    act(() => {
      useHarnessStore.setState({
        client: {
          call: vi.fn(async () => ({})),
          subscribe: vi.fn(() => () => {}),
          uploadFile: slowUpload2
        } as never
      });
    });
    const file5 = new File([bytesA], "fifth.txt", { type: "text/plain" });
    Object.defineProperty(file5, "arrayBuffer", { value: async () => bytesA.buffer });
    fireEvent.change(fileInput, { target: { files: [file5] } });
    await screen.findByTestId("composer-upload-loading");

    act(() => {
      useHarnessStore.setState({ sessions: [], activeSessionId: null });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("composer-upload-loading")).toBeNull();
    });
  });

  it("ContextRingGauge 移除硬编码 #A89F91 与冗余 title，并保留 aria-label 与自定义 tooltip", () => {
    render(
      <ContextRingGauge
        snapshot={{
          usedTokens: 12_000,
          totalTokens: 100_000,
          usedPercent: 12,
          reservedTokens: 15_000,
          reservedPercent: 15,
          allocatedTokens: 27_000,
          allocatedPercent: 27,
          freeTokens: 73_000,
          freePercent: 73,
          categories: [],
          mcpToolsList: [],
          memoryFilesList: [],
          skillsList: []
        }}
      />
    );

    const btn = screen.getByTestId("context-ring-gauge");
    expect(btn.getAttribute("title")).toBeNull();
    expect(btn.getAttribute("aria-label")).toContain("上下文");
    expect(within(btn).getByRole("tooltip")).toBeTruthy();

    const circles = Array.from(btn.querySelectorAll("circle"));
    expect(circles.some((c) => c.getAttribute("stroke") === "#A89F91")).toBe(false);
    expect(circles.some((c) => c.getAttribute("stroke") === "var(--text-muted)")).toBe(true);
  });

  it("buildArtifactExportFileName 截断超长中文标题并转义 Windows 保留设备名", () => {
    const longTitle = "关于多租户中控架构与前端状态机稳定性治理的深度评审报告完整版".repeat(5);
    const exported = buildArtifactExportFileName({ title: longTitle, kind: "markdown" });
    expect(exported.endsWith(".md")).toBe(true);
    expect(exported.length).toBeLessThanOrEqual(83);

    for (const reserved of ["CON", "PRN", "AUX", "NUL", "COM1", "LPT9", "con.ts"]) {
      const name = buildArtifactExportFileName({
        title: reserved,
        kind: "code",
        language: "typescript"
      });
      expect(name.startsWith("_")).toBe(true);
      expect(name.endsWith(".ts")).toBe(true);
    }
  });
});
