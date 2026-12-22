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
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import type { SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { WorkbenchLayout } from "../components/WorkbenchLayout.js";
import { ArtifactsPane } from "../components/ArtifactsPane.js";
import { BuiltInBrowserPane } from "../components/BuiltInBrowserPane.js";
import { VncTakeoverViewport } from "../components/VncTakeoverViewport.js";
import { RightInspector } from "../components/RightInspector.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { HarnessRpcClient } from "../client/harness-client.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

registerUiWorkbenchHooks();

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
    expect(screen.getByRole("button", { name: "交还继续" })).toBeTruthy();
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
    expect(screen.getByTestId("takeover-complete-btn").textContent).toContain("交还继续");
    expect(screen.getByTestId("takeover-complete-btn").textContent).not.toContain("Agent");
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
    expect(guidanceText).not.toContain("交还继续");
    expect(guidanceText).not.toContain("Agent");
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

    // #657：设备 B 在未接管控制权前调用 submitTakeover 会被远端只读守卫拦截；取得控制权后可正常交还
    const completeBtn = screen.getByTestId("takeover-complete-btn") as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(completeBtn);
    });
    expect(call).not.toHaveBeenCalledWith("session.resumeTakeover", expect.anything());
    expect(useHarnessStore.getState().toastMessage?.text).toContain("当前会话正由其他设备控制");

    act(() => {
      useHarnessStore.setState({
        activeSessionControl: {
          controllerClientId: "client-device-b",
          controllerDeviceLabel: "设备 B",
          controlledAt: now,
          controlEpoch: 2,
          allowRemoteControl: true
        }
      });
    });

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

    // 1. 侧边栏显示「待接管」（不出现「未开放接管」），隐藏观察者拦截条；#537 右栏已展开时隐藏底部重复说明条与占位符教学文案
    const statusBadge = screen.getByTestId(`session-status-badge-${remoteClosedTakeoverSession.id}`);
    expect(statusBadge.textContent).toContain("待接管");
    expect(statusBadge.textContent).not.toContain("未开放接管");
    expect(screen.queryByTestId("remote-control-observer-banner")).toBeNull();
    expect(screen.getByTestId("composer-input").getAttribute("data-placeholder") ?? "").toBe(
      "请先在右侧完成人工接管操作后继续..."
    );

    // 2. 仅收起接管面板不得提交 resumeTakeover，重新展开后仍可点击「交还继续」；#537 全屏仅右栏存在唯一「交还继续」
    await waitFor(() => {
      expect(screen.getByTestId("browser-takeover-pane")).toBeTruthy();
    });
    expect(screen.getByTestId("composer-interrupt-guard").textContent).toContain("等待人工接管");
    expect(screen.getAllByRole("button", { name: "交还继续" })).toHaveLength(1);
    expect(screen.queryByTestId("takeover-card-open-pane-btn")).toBeNull();
    fireEvent.click(screen.getByTestId("takeover-close-pane-btn"));
    expect(call).not.toHaveBeenCalledWith("session.resumeTakeover", expect.anything());
    expect(useHarnessStore.getState().pendingInterrupt?.kind).toBe("takeover");
    expect(screen.getByTestId("composer-interrupt-guard").textContent).toContain("等待人工接管");

    fireEvent.click(screen.getByTestId("composer-reopen-takeover-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("browser-takeover-pane")).toBeTruthy();
    });

    // #657：allowRemoteControl=false 时非控制端设备 B 不得绕过控制权提交 resumeTakeover，应由控制端提交
    const completeBtn = screen.getByTestId("takeover-complete-btn") as HTMLButtonElement;
    const cancelBtn = screen.getByTestId("takeover-cancel-btn") as HTMLButtonElement;
    expect(completeBtn.textContent).toContain("交还继续");
    expect(completeBtn.textContent).not.toContain("Agent");
    expect(cancelBtn.textContent).toContain("取消接管");

    await act(async () => {
      fireEvent.click(completeBtn);
    });
    expect(call).not.toHaveBeenCalledWith("session.resumeTakeover", expect.anything());
    expect(useHarnessStore.getState().toastMessage?.text).toBe(
      "该会话未开启远程接管，无法从其他窗口接手。"
    );

    // 切换为控制端（设备 A）后可正常点击「交还继续」提交 resumed
    act(() => {
      useHarnessStore.setState({ clientId: "client-device-a", deviceLabel: "设备 A" });
    });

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

    // 3. 另一中断下控制端点击「取消接管」(aborted) 同样提交成功并收起面板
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
    expect(within(footer).getByTestId("takeover-complete-btn").textContent).toContain("交还继续");
    expect(within(footer).getByTestId("takeover-complete-btn").textContent).not.toContain("Agent");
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

    // 5) 最终取得控制权后点击「交还继续」-> resolution: "resumed"，状态切为 running 且清理票据
    act(() => {
      useHarnessStore.setState({
        activeSessionControl: {
          controllerClientId: "desktop-client-174",
          controllerDeviceLabel: "桌面端",
          controlledAt: now,
          controlEpoch: 2,
          allowRemoteControl: true
        }
      });
    });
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
