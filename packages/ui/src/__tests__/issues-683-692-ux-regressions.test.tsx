// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "@tracking-harness/protocol";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { DesktopWindowControls } from "../components/DesktopWindowControls.js";
import { ExpandedPaneChromeProvider, ExpandedPaneWindowControls } from "../components/PaneExpandControls.js";
import { SideChatDrawer } from "../components/SideChatDrawer.js";
import { SidebarListRow } from "../components/SidebarListRow.js";
import { SessionErrorCard } from "../components/chat-thread/ThreadStatusBanners.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { LeftSidebar } from "../components/LeftSidebar.js";
import { WorkbenchLayout, resolveWorkspacePaneLayout } from "../components/WorkbenchLayout.js";
import {
  Button,
  ChatThreadSkeleton,
  DropdownButton,
  Input,
  Select,
  SessionListSkeleton,
  Switch
} from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { formatSessionErrorDisplay } from "../utils/session-error.js";
import {
  formatToastMessageWithFilename,
  inferWorkbenchToastTone,
  middleTruncateFilename
} from "../utils/toast-format.js";

const tokensCssPath = fs.existsSync(
  path.resolve(process.cwd(), "packages/ui/src/styles/tokens.css")
)
  ? path.resolve(process.cwd(), "packages/ui/src/styles/tokens.css")
  : path.resolve(process.cwd(), "src/styles/tokens.css");
const tokensCss = fs.readFileSync(tokensCssPath, "utf8");

function parseHexToRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const toLinear = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(parseHexToRgb(hexA));
  const l2 = relativeLuminance(parseHexToRgb(hexB));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCssVarInBlock(css: string, blockSelector: string, varName: string): string {
  const blockStart = css.indexOf(`${blockSelector} {`);
  expect(blockStart).toBeGreaterThanOrEqual(0);
  const blockEnd = css.indexOf("\n}", blockStart);
  const block = css.slice(blockStart, blockEnd);
  const match = new RegExp(`${varName}\\s*:\\s*([^;]+);`).exec(block);
  expect(match, `missing ${varName} in ${blockSelector}`).toBeTruthy();
  return match![1]!.trim();
}

const initialStoreSnapshot = useHarnessStore.getState();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useHarnessStore.setState(initialStoreSnapshot, true);
});

describe("Issues #683-#692 视觉与交互专项回归", () => {
  it("#683 & #684 & #689 & #690: 验证深浅双主题语义令牌对比度、凹陷层次、卡片内防黑坑与骨架可见度", () => {
    const darkElevated = extractCssVarInBlock(tokensCss, ".dark", "--bg-elevated");
    const darkComposer = extractCssVarInBlock(tokensCss, ".dark", "--bg-composer");
    const darkTextMuted = extractCssVarInBlock(tokensCss, ".dark", "--text-muted");
    const darkSwitchOff = extractCssVarInBlock(tokensCss, ".dark", "--switch-track-off");
    const lightSwitchOff = extractCssVarInBlock(tokensCss, ":root", "--switch-track-off");
    const lightHover = extractCssVarInBlock(tokensCss, ":root", "--bg-hover");
    const lightActive = extractCssVarInBlock(tokensCss, ":root", "--bg-active");
    const darkHover = extractCssVarInBlock(tokensCss, ".dark", "--bg-hover");
    const darkActive = extractCssVarInBlock(tokensCss, ".dark", "--bg-active");
    const lightSkeleton = extractCssVarInBlock(tokensCss, ":root", "--skeleton-base");

    // #683: 深色 --bg-composer 明显凹陷于 --bg-elevated，且卡片内嵌套 bg-sidebar 有抬升覆盖
    expect(relativeLuminance(parseHexToRgb(darkComposer))).toBeLessThan(
      relativeLuminance(parseHexToRgb(darkElevated))
    );
    expect(tokensCss).toContain(".dark .bg-elevated {");
    expect(tokensCss).toContain("--bg-sidebar: #1e1d1a;");

    // #684: 深色 --text-muted 在卡片底达 WCAG AA (>= 4.5:1)，Switch 关闭态轨道双主题均 >= 3.0:1
    expect(contrastRatio(darkTextMuted, darkElevated)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkSwitchOff, darkElevated)).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(darkSwitchOff, "#ffffff")).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(lightSwitchOff, "#ffffff")).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(lightSwitchOff, "#faf9f5")).toBeGreaterThanOrEqual(3.0);

    // #689: 悬停态与选中态拉开明确色阶差
    const lightHoverRgb = parseHexToRgb(lightHover);
    const lightActiveRgb = parseHexToRgb(lightActive);
    expect(lightHoverRgb[0] - lightActiveRgb[0]).toBeGreaterThanOrEqual(12);
    const darkHoverRgb = parseHexToRgb(darkHover);
    const darkActiveRgb = parseHexToRgb(darkActive);
    expect(darkActiveRgb[0] - darkHoverRgb[0]).toBeGreaterThanOrEqual(12);

    // #690: 浅色骨架底色在 #faf9f5 画布上具备清晰温和层次（对比度 >= 1.30:1）
    expect(contrastRatio(lightSkeleton, "#faf9f5")).toBeGreaterThanOrEqual(1.3);

    // Input / Select / Switch 原语样式验证
    render(
      <div>
        <Input aria-label="测试输入框" surface="composer" />
        <Select aria-label="测试下拉" surface="composer" options={[{ value: "a", label: "选项 A" }]} />
        <Switch checked={false} onCheckedChange={() => {}} aria-label="测试开关" />
      </div>
    );
    expect(screen.getByLabelText("测试输入框").className).toContain("border-strong");
    expect(screen.getByLabelText("测试下拉").className).toContain("border-strong");
    const sw = screen.getByRole("switch", { name: "测试开关" });
    expect(sw.className).toContain("bg-switch-off");
    expect(sw.className).toContain("ring-1");
    expect(sw.className).toContain("ring-inset");
  });

  it("#685: Button 补齐语义化 focus-visible 焦点环，DropdownButton 鼠标点选不强行回焦触发器而键盘操作回焦", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    try {
      const onSelect = vi.fn();
      render(
        <div>
          <Button>语义按钮</Button>
          <DropdownButton
            label="账户菜单"
            items={[{ id: "a", label: "个人资料", onSelect }]}
          />
        </div>
      );

      const semanticBtn = screen.getByRole("button", { name: "语义按钮" });
      expect(semanticBtn.className).toContain("focus-visible:outline-none");
      expect(semanticBtn.className).toContain("focus-visible:ring-2");
      expect(semanticBtn.className).toContain("focus-visible:ring-accent/70");

      const trigger = screen.getByRole("button", { name: "账户菜单" });
      const focusSpy = vi.spyOn(trigger, "focus");

      // 鼠标点击菜单项关闭：不应强行回焦触发器
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("menuitem", { name: "个人资料" }));
      while (rafQueue.length > 0) rafQueue.shift()!(0);
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(focusSpy).not.toHaveBeenCalled();

      // 键盘 Esc 关闭：应回焦触发器保障无障碍
      fireEvent.click(trigger);
      fireEvent.keyDown(window, { key: "Escape" });
      while (rafQueue.length > 0) rafQueue.shift()!(0);
      expect(focusSpy).toHaveBeenCalledTimes(1);
    } finally {
      rafSpy.mockRestore();
    }
  });

  it("#686: DesktopWindowControls 改用 Square 图标、展开面板与侧边对话提供可见分隔与 <X /> 关闭键", () => {
    const bridge = createBrowserPlatformBridge({ isDesktop: true, platform: "windows" });
    useHarnessStore.setState({ sideChatOpen: true, expandedWorkbenchPane: "diff" });

    render(
      <ExpandedPaneChromeProvider
        value={{
          activeExpandedPane: "diff",
          platformBridge: bridge,
          showLeftSidebarExpandButton: false,
          onOpenLeftSidebar: null
        }}
      >
        <div>
          <ExpandedPaneWindowControls pane="diff" />
          <SideChatDrawer platformBridge={bridge} />
        </div>
      </ExpandedPaneChromeProvider>
    );

    const groups = screen.getAllByTestId("desktop-window-controls");
    expect(groups).toHaveLength(2);
    for (const grp of groups) {
      expect(grp.className).toContain("border-l");
      expect(grp.className).toContain("border-strong");
      expect(grp.className).toContain("ml-2");
      expect(grp.className).toContain("pl-2");
      const maxBtn = within(grp).getByRole("button", { name: "最大化" });
      expect(maxBtn.querySelector("svg")?.getAttribute("class")).toContain("lucide-square");
    }

    const sideCloseBtn = screen.getByRole("button", { name: "收起侧边对话" });
    expect(sideCloseBtn.getAttribute("data-icon")).toBe("close");
    expect(sideCloseBtn.querySelector("svg")?.getAttribute("class")).toContain("lucide-x");
  });

  it("#687: Toast 迁移至右下角安全区、支持显式关闭、悬停暂停倒计时、语义图标与长文件名中间省略保扩展名", () => {
    vi.useFakeTimers();

    expect(middleTruncateFilename("session-export-2026-12-21-architecture-review.json", 28)).toMatch(
      /^.{3,}….*\.json$/
    );
    const formatted = formatToastMessageWithFilename(
      "已导出会话：/tmp/exports/session-export-2026-12-21-architecture-review.json"
    );
    expect(formatted).toContain(".json");
    expect(formatted).not.toContain(".js...");
    expect(inferWorkbenchToastTone("已导出会话文件")).toBe("success");
    expect(inferWorkbenchToastTone("导出会话失败")).toBe("error");
    expect(inferWorkbenchToastTone("请先停止当前任务")).toBe("warn");

    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      authStatus: "authenticated",
      connected: true,
      leftSidebarOpen: false,
      rightInspectorOpen: false,
      activeSessionId: null
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    act(() => {
      useHarnessStore
        .getState()
        .showToast("已导出会话：session-export-2026-12-21-architecture-review.json");
    });

    const toast = screen.getByTestId("workbench-toast");
    expect(toast.getAttribute("data-toast-tone")).toBe("success");
    expect(toast.className).toContain("right-4");
    expect(toast.className).toContain("bottom-24");
    expect(toast.className).not.toContain("top-14");
    expect(toast.textContent).toContain(".json");

    // 悬停暂停倒计时：超过 4000ms 仍不消失
    fireEvent.mouseEnter(toast);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByTestId("workbench-toast")).toBeTruthy();

    // 移开鼠标恢复倒计时
    fireEvent.mouseLeave(toast);
    act(() => {
      vi.advanceTimersByTime(4500);
    });
    expect(screen.queryByTestId("workbench-toast")).toBeNull();

    // 显式点击 × 关闭
    act(() => {
      useHarnessStore.getState().showToast("保存失败：网络异常");
    });
    const errToast = screen.getByTestId("workbench-toast");
    expect(errToast.getAttribute("role")).toBe("alert");
    expect(errToast.getAttribute("data-toast-tone")).toBe("error");
    fireEvent.click(within(errToast).getByTestId("workbench-toast-close"));
    expect(screen.queryByTestId("workbench-toast")).toBeNull();
  });

  it("#688: 1024px 紧凑视口互斥文件树与右分屏，且侧边对话开启时自动避让底层右分屏", () => {
    const withDiffAndFiles = resolveWorkspacePaneLayout({
      viewportWidth: 1024,
      compactWorkspace: true,
      leftSidebarOpen: false,
      rightInspectorOpen: false,
      sideChatOpen: false,
      showFiles: true,
      hasRightSplit: true
    });
    expect(withDiffAndFiles.renderRightSplit).toBe(true);
    expect(withDiffAndFiles.renderFilesPane).toBe(false);

    const withSideChatOverlay = resolveWorkspacePaneLayout({
      viewportWidth: 1024,
      compactWorkspace: true,
      leftSidebarOpen: false,
      rightInspectorOpen: false,
      sideChatOpen: true,
      showFiles: true,
      hasRightSplit: true
    });
    expect(withSideChatOverlay.renderRightSplit).toBe(false);
    expect(withSideChatOverlay.renderFilesPane).toBe(false);
  });

  it("#689: 侧栏激活行具备强调锚点与字重，且左顶栏检查器图标改用 PanelRight 系列不与自定义撞车", () => {
    const { container } = render(
      <SidebarListRow active tone="secondary" ariaLabel="激活会话">
        <span>激活会话</span>
      </SidebarListRow>
    );
    expect(screen.getByTestId("sidebar-row-active-indicator")).toBeTruthy();
    const rowBtn = container.querySelector("button")!;
    expect(rowBtn.className).toContain("font-medium");
    expect(rowBtn.className).toContain("text-fg");

    cleanup();
    useHarnessStore.setState({
      leftSidebarOpen: true,
      rightInspectorOpen: false
    });
    render(
      <ContextMenuProvider>
        <LeftSidebar />
      </ContextMenuProvider>
    );
    const inspectorBtn = screen.getByRole("button", { name: "打开/关闭右侧检查器" });
    expect(inspectorBtn.getAttribute("data-icon")).toBe("panel-right-open");
    expect(inspectorBtn.querySelector("svg")?.getAttribute("class")).not.toContain(
      "lucide-sliders-horizontal"
    );
  });

  it("#690: 云端侧栏骨架保留分组头结构、冷启动不画 3 轮巨型气泡、切换会话加载期顶栏同步目标标题并禁用导出/分享", () => {
    render(
      <div>
        <SessionListSkeleton sections={["Bots", "群聊", "聊天"]} />
        <ChatThreadSkeleton variant="cold" />
      </div>
    );
    const headers = screen.getAllByTestId("sidebar-skeleton-section-header");
    expect(headers.map((el) => el.textContent)).toEqual(["Bots", "群聊", "聊天"]);
    const coldSkeleton = screen.getByTestId("chat-thread-skeleton");
    expect(coldSkeleton.getAttribute("data-skeleton-variant")).toBe("cold");
    expect(coldSkeleton.querySelectorAll(".skeleton-block-composer")).toHaveLength(0);

    cleanup();
    const now = new Date().toISOString();
    const sA: SessionSummary = {
      id: "sess-a",
      title: "会话 A",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 2,
      createdAt: now,
      updatedAt: now
    };
    const sB: SessionSummary = {
      id: "sess-b",
      title: "会话 B",
      status: "idle",
      permissionMode: "auto",
      workspaceRoot: "/repo",
      lastSeq: 2,
      createdAt: now,
      updatedAt: now
    };
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      authStatus: "authenticated",
      connected: true,
      sessions: [sA, sB],
      activeSessionId: sA.id,
      loadingSessionId: sB.id,
      leftSidebarOpen: false,
      rightInspectorOpen: false
    });
    const bridge = createBrowserPlatformBridge({ isDesktop: false, platform: "web" });
    render(<WorkbenchLayout platformBridge={bridge} />);

    expect(screen.getByTestId("workbench-header-title").textContent).toBe("会话 B");
    expect((screen.getByTestId("workbench-export-btn") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("header-share-session-btn") as HTMLButtonElement).disabled).toBe(true);
  });

  it("#691: 临时会话顶栏去重、前后文案统一为「退出临时会话」、图标改用 Ghost 且 Web 云端入口可见", () => {
    useHarnessStore.setState({
      init: vi.fn(async () => {}),
      authStatus: "authenticated",
      connected: true,
      executionMode: "cloud",
      leftSidebarOpen: true,
      rightInspectorOpen: false,
      pendingSessionIsEphemeral: true,
      activeSessionId: null,
      activeEphemeralSession: null
    });
    const bridge = createBrowserPlatformBridge({
      isDesktop: false,
      platform: "web",
      runtimeMode: "cloud"
    });
    render(<WorkbenchLayout platformBridge={bridge} />);

    // Web 云端侧栏可见新建临时会话按钮且使用 Ghost 图标
    const newEphemeralBtn = screen.getByTestId("sidebar-new-ephemeral-session-btn");
    expect(newEphemeralBtn.querySelector("svg")?.getAttribute("class")).toContain("lucide-ghost");

    // 欢迎态无重复大横幅，顶栏保留唯一标识与一致退出文案
    expect(screen.queryByTestId("ephemeral-session-welcome-banner")).toBeNull();
    expect(screen.queryByTestId("workbench-header-title")).toBeNull();
    const badge = screen.getByTestId("ephemeral-session-badge");
    expect(badge.textContent).toBe("临时会话");
    expect(badge.querySelector("svg")?.getAttribute("class")).toContain("lucide-ghost");
    expect(screen.getByTestId("close-ephemeral-session-btn").textContent).toBe("退出临时会话");
  });

  it("#692: 主画布错误卡纵向分行、设置图标改为 Settings，并按错误类别精准分流重试/压缩上下文/打开设置", async () => {
    expect(
      formatSessionErrorDisplay({ code: "ENGINE_EXECUTION_ERROR", message: "429 Too Many Requests" })
        .primaryAction
    ).toBe("retry");
    expect(
      formatSessionErrorDisplay({ code: "CONTEXT_LENGTH_EXCEEDED", message: "maximum context length" })
        .primaryAction
    ).toBe("compact");
    expect(
      formatSessionErrorDisplay({ code: "MISSING_UPSTREAM_KEY", message: "missing api key" })
        .primaryAction
    ).toBe("settings");

    const editAndResendSpy = vi.fn(async () => true);
    const compactSpy = vi.fn(async () => true);
    const openSettingsSpy = vi.fn();

    // 1) 限流/超时类错误 -> 主操作「重试」+ 次操作「打开设置」（Settings 图标）
    useHarnessStore.setState({
      activeSessionId: "sess-err",
      messages: [
        {
          id: "u-1",
          role: "user",
          text: "帮我检查部署日志",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          createdAt: new Date().toISOString()
        }
      ],
      sessionError: {
        code: "RATE_LIMIT_EXCEEDED",
        message: "429 Too Many Requests",
        recoverable: true
      },
      editAndResendMessage: editAndResendSpy as never,
      compactSession: compactSpy as never,
      openSettings: openSettingsSpy as never
    });

    const { rerender } = render(<SessionErrorCard />);
    const card = screen.getByTestId("session-error-card");
    expect(card.getAttribute("data-primary-action")).toBe("retry");
    const guidanceEl = within(card).getByTestId("session-error-guidance");
    const actionsRow = within(card).getByTestId("session-error-actions");
    expect(actionsRow.contains(guidanceEl)).toBe(false);

    const retryBtn = within(actionsRow).getByTestId("session-error-retry-btn");
    expect(retryBtn.textContent).toBe("重试");
    expect(retryBtn.className).not.toContain("bg-elevated");
    const settingsBtn = within(actionsRow).getByTestId("session-error-settings-btn");
    expect(settingsBtn.querySelector("svg")?.getAttribute("class")).toContain("lucide-settings");

    await act(async () => {
      fireEvent.click(retryBtn);
    });
    expect(editAndResendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "u-1", content: "帮我检查部署日志" })
    );

    // 2) 上下文超限 -> 主操作「压缩上下文」
    act(() => {
      useHarnessStore.setState({
        sessionError: {
          code: "CONTEXT_LENGTH_EXCEEDED",
          message: "prompt is too long",
          recoverable: true
        }
      });
    });
    rerender(<SessionErrorCard />);
    const compactBtn = screen.getByTestId("session-error-compact-btn");
    expect(compactBtn.textContent).toBe("压缩上下文");
    await act(async () => {
      fireEvent.click(compactBtn);
    });
    expect(compactSpy).toHaveBeenCalledTimes(1);

    // 3) 密钥缺失 -> 主操作「打开设置」
    act(() => {
      useHarnessStore.setState({
        sessionError: {
          code: "MISSING_UPSTREAM_KEY",
          message: "missing api key",
          recoverable: true
        }
      });
    });
    rerender(<SessionErrorCard />);
    expect(screen.queryByTestId("session-error-retry-btn")).toBeNull();
    expect(screen.queryByTestId("session-error-compact-btn")).toBeNull();
    fireEvent.click(screen.getByTestId("session-error-settings-btn"));
    expect(openSettingsSpy).toHaveBeenCalledWith("providers");
  });
});
