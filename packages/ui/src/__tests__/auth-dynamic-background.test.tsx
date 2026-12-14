// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearAuthBackgroundPointer,
  createAuthBackgroundState,
  parseCssColorToRgb,
  renderAuthBackground,
  resizeAuthBackgroundState,
  resolveAuthBackgroundPalette,
  setAuthBackgroundPointer,
  stepAuthBackground,
  triggerAuthBackgroundPulse
} from "../primitives/auth-background-engine.js";
import { createBrowserPlatformBridge } from "../bridge/platform-bridge.js";
import { LoginView } from "../components/LoginView.js";
import { AuthDynamicBackground } from "../primitives/AuthDynamicBackground.js";
import { AuthThemeSwitcher } from "../primitives/AuthThemeSwitcher.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

function createMockCanvasContext(): {
  ctx: CanvasRenderingContext2D;
  fillText: ReturnType<typeof vi.fn>;
  strokeText: ReturnType<typeof vi.fn>;
  arc: ReturnType<typeof vi.fn>;
  clearRect: ReturnType<typeof vi.fn>;
} {
  const fillText = vi.fn();
  const strokeText = vi.fn();
  const arc = vi.fn();
  const clearRect = vi.fn();
  const grad = { addColorStop: vi.fn() };

  const ctx = {
    clearRect,
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    arc,
    rect: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    setLineDash: vi.fn(),
    setTransform: vi.fn(),
    createRadialGradient: vi.fn(() => grad),
    createLinearGradient: vi.fn(() => grad),
    fillText,
    strokeText,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt"
  } as unknown as CanvasRenderingContext2D;

  return { ctx, fillText, strokeText, arc, clearRect };
}

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove("dark");
  document.documentElement.removeAttribute("style");
  vi.restoreAllMocks();
});

describe("AuthDynamicBackground engine & component", () => {
  it("parses hex and rgb/rgba CSS color strings and falls back safely", () => {
    const fb = [10, 20, 30] as const;
    expect(parseCssColorToRgb("#c96442", fb)).toEqual([201, 100, 66]);
    expect(parseCssColorToRgb("#abc", fb)).toEqual([170, 187, 204]);
    expect(parseCssColorToRgb("rgb(217, 119, 87)", fb)).toEqual([217, 119, 87]);
    expect(parseCssColorToRgb("rgba(26, 163, 122, 0.5)", fb)).toEqual([26, 163, 122]);
    expect(parseCssColorToRgb("rgb(59 120 231 / 80%)", fb)).toEqual([59, 120, 231]);
    expect(parseCssColorToRgb("invalid-token", fb)).toEqual(fb);
    expect(parseCssColorToRgb("", fb)).toEqual(fb);
  });

  it("resolves light and dark palettes from document root semantic tokens", () => {
    document.documentElement.style.setProperty("--accent", "#c96442");
    document.documentElement.style.setProperty("--ctx-skills", "#1aa37a");

    const light = resolveAuthBackgroundPalette(document.documentElement);
    expect(light.isDark).toBe(false);
    expect(light.accent).toEqual([201, 100, 66]);
    expect(light.skills).toEqual([26, 163, 122]);

    document.documentElement.classList.add("dark");
    document.documentElement.style.setProperty("--accent", "#d97757");

    const dark = resolveAuthBackgroundPalette(document.documentElement);
    expect(dark.isDark).toBe(true);
    expect(dark.accent).toEqual([217, 119, 87]);
  });

  it("renders pure geometric animation with zero text calls and responds to pointer & click pulses", () => {
    const state = createAuthBackgroundState(1280, 800);
    const palette = resolveAuthBackgroundPalette(document.documentElement);
    const { ctx, fillText, strokeText, arc, clearRect } = createMockCanvasContext();

    // 初始已预置信号脉冲且包含追踪点阵与智能体节点
    expect(state.lattice.length).toBeGreaterThan(50);
    expect(state.nodes.length).toBeGreaterThanOrEqual(26);
    expect(state.packets.length).toBeGreaterThan(0);

    // 模拟鼠标移动互动
    setAuthBackgroundPointer(state, 360, 280);
    for (let i = 0; i < 12; i++) {
      setAuthBackgroundPointer(state, 360 + i * 18, 280 + i * 6);
      stepAuthBackground(state, 1 / 60);
    }
    expect(state.pointer.presence).toBeGreaterThan(0.5);
    expect(state.pointer.trail.length).toBeGreaterThan(2);
    expect(state.lattice.some((pt) => pt.glow > 0.25)).toBe(true);

    // 模拟点击共振波
    const prevPackets = state.packets.length;
    triggerAuthBackgroundPulse(state, 460, 320);
    expect(state.waves).toHaveLength(1);
    expect(state.packets.length).toBeGreaterThanOrEqual(prevPackets);

    stepAuthBackground(state, 1 / 60);
    renderAuthBackground(ctx, state, palette);

    expect(clearRect).toHaveBeenCalledWith(0, 0, 1280, 800);
    expect(arc).toHaveBeenCalled();
    expect(fillText).not.toHaveBeenCalled();
    expect(strokeText).not.toHaveBeenCalled();

    // 视口缩放与指针移出淡出
    resizeAuthBackgroundState(state, 1440, 900);
    expect(state.width).toBe(1440);
    expect(state.height).toBe(900);

    clearAuthBackgroundPointer(state);
    for (let i = 0; i < 40; i++) {
      stepAuthBackground(state, 1 / 30);
    }
    expect(state.pointer.presence).toBeLessThan(0.05);
  });

  it("mounts non-interactive decorative canvas with zero text, reacts to pointer & theme, and cleans up", () => {
    const { ctx, clearRect, fillText, strokeText } = createMockCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation(() => 42);
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => {});

    const { unmount } = render(
      <div className="relative h-screen w-screen">
        <AuthDynamicBackground />
        <button type="button">登录</button>
      </div>
    );

    const bg = screen.getByTestId("auth-dynamic-background");
    expect(bg.getAttribute("aria-hidden")).toBe("true");
    expect(bg.textContent).toBe("");
    expect(bg.className).toContain("pointer-events-none");
    expect(clearRect).toHaveBeenCalled();
    expect(rafSpy).toHaveBeenCalled();

    // 交互事件正常响应且不会抛错
    fireEvent.pointerMove(window, { clientX: 240, clientY: 180 });
    fireEvent.pointerDown(bg, { clientX: 240, clientY: 180 });
    fireEvent.pointerDown(screen.getByRole("button", { name: "登录" }), {
      clientX: 400,
      clientY: 300
    });
    expect(fillText).not.toHaveBeenCalled();
    expect(strokeText).not.toHaveBeenCalled();

    unmount();
    expect(cancelSpy).toHaveBeenCalledWith(42);
  });

  it("renders a static composition without running an animation loop under prefers-reduced-motion", () => {
    const { ctx, clearRect } = createMockCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("prefers-reduced-motion"),
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn()
        }) as unknown as MediaQueryList
    );
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation(() => 99);

    render(<AuthDynamicBackground />);

    expect(clearRect).toHaveBeenCalledTimes(1);
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it("LoginView exposes light / dark / system theme switcher and syncs document dark class", () => {
    const prev = useHarnessStore.getState();
    const realActions = {
      themePreference: prev.themePreference,
      theme: prev.theme,
      authStatus: prev.authStatus,
      ssoFlowState: prev.ssoFlowState,
      setControlCenterUrl: prev.setControlCenterUrl,
      checkControlCenterStatus: prev.checkControlCenterStatus
    };

    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("prefers-color-scheme: dark"),
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn()
        }) as unknown as MediaQueryList
    );

    try {
      useHarnessStore.setState({
        authStatus: "unauthenticated",
        ssoFlowState: "idle",
        themePreference: "light",
        theme: "light",
        setControlCenterUrl: vi.fn(),
        checkControlCenterStatus: vi.fn(async () => ({
          initialized: true,
          oidcEnabled: false,
          registrationAllowed: false
        }))
      });

      const bridge = createBrowserPlatformBridge({
        isDesktop: false,
        platform: "web",
        defaultControlCenterUrl: "http://127.0.0.1:17721",
        requireControlCenterAuth: true
      });

      render(<LoginView platformBridge={bridge} />);
      expect(screen.getByTestId("auth-theme-switcher")).toBeTruthy();

      fireEvent.click(screen.getByTestId("auth-theme-option-dark"));
      expect(useHarnessStore.getState().themePreference).toBe("dark");
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(screen.getByTestId("auth-theme-option-dark").getAttribute("aria-pressed")).toBe("true");

      fireEvent.click(screen.getByTestId("auth-theme-option-light"));
      expect(useHarnessStore.getState().themePreference).toBe("light");
      expect(document.documentElement.classList.contains("dark")).toBe(false);

      // 切换至「跟随系统」（auto）：当前 mock 系统为 dark，应自动切为深色
      fireEvent.click(screen.getByTestId("auth-theme-option-system"));
      expect(useHarnessStore.getState().themePreference).toBe("system");
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(screen.getByTestId("auth-theme-option-system").getAttribute("aria-pressed")).toBe(
        "true"
      );

      // 独立组件冒烟校验
      const onChange = vi.fn();
      render(<AuthThemeSwitcher value="light" onChange={onChange} compact />);
      fireEvent.click(screen.getAllByTestId("auth-theme-option-dark")[1]!);
      expect(onChange).toHaveBeenCalledWith("dark");
    } finally {
      matchMediaSpy.mockRestore();
      useHarnessStore.setState(realActions);
    }
  });
});
