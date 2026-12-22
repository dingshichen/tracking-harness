import React, { memo, useEffect, useRef } from "react";
import {
  clearAuthBackgroundPointer,
  createAuthBackgroundState,
  renderAuthBackground,
  resizeAuthBackgroundState,
  resolveAuthBackgroundPalette,
  setAuthBackgroundPointer,
  stepAuthBackground,
  triggerAuthBackgroundPulse,
  type AuthBackgroundPalette,
  type AuthBackgroundState
} from "./auth-background-engine.js";

const INTERACTIVE_CONTROL_SELECTOR =
  'button, a, input, textarea, select, label, [role="button"], [role="option"], [role="menuitem"], [role="switch"]';

function readReducedMotionPreference(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

export interface AuthDynamicBackgroundProps {
  className?: string;
}

/**
 * Tracking Harness 认证与登录页交互式动态背景画布。
 * 纯几何光流动画（不含任何文字），实时响应浅色/深色语义主题与鼠标移动、悬停聚焦及点击共振交互。
 * @author ding.shichen
 */
export const AuthDynamicBackground: React.FC<AuthDynamicBackgroundProps> = memo(
  ({ className = "" }) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);

    useEffect(() => {
      const container = containerRef.current;
      const canvas = canvasRef.current;
      if (!container || !canvas) return;

      let ctx: CanvasRenderingContext2D | null = null;
      try {
        ctx = canvas.getContext("2d");
      } catch {
        ctx = null;
      }
      if (!ctx) return;

      const context2d = ctx;
      let width = Math.max(container.clientWidth || window.innerWidth || 1280, 320);
      let height = Math.max(container.clientHeight || window.innerHeight || 720, 240);
      let dpr = Math.min(window.devicePixelRatio || 1, 2);

      const syncCanvasMetrics = (nextW: number, nextH: number) => {
        width = Math.max(nextW, 320);
        height = Math.max(nextH, 240);
        dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        context2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      };

      syncCanvasMetrics(width, height);
      const state: AuthBackgroundState = createAuthBackgroundState(width, height);
      let palette: AuthBackgroundPalette = resolveAuthBackgroundPalette();
      let reducedMotion = readReducedMotionPreference();
      let rafId: number | null = null;
      let lastTs = 0;

      const drawOnce = () => {
        context2d.setTransform(dpr, 0, 0, dpr, 0, 0);
        renderAuthBackground(context2d, state, palette);
      };

      const stopLoop = () => {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
      };

      const tick = (now: number) => {
        if (document.hidden || reducedMotion) {
          rafId = null;
          return;
        }
        const dt = lastTs === 0 ? 1 / 60 : (now - lastTs) / 1000;
        lastTs = now;
        stepAuthBackground(state, dt);
        drawOnce();
        rafId = window.requestAnimationFrame(tick);
      };

      const startLoop = () => {
        if (reducedMotion || document.hidden || rafId !== null) return;
        lastTs = 0;
        rafId = window.requestAnimationFrame(tick);
      };

      // 首帧立即绘制，避免首屏闪烁
      drawOnce();
      startLoop();

      const handleResize = () => {
        const rect = container.getBoundingClientRect();
        const nextW = rect.width || window.innerWidth || width;
        const nextH = rect.height || window.innerHeight || height;
        syncCanvasMetrics(nextW, nextH);
        resizeAuthBackgroundState(state, width, height);
        drawOnce();
      };

      let resizeObserver: ResizeObserver | null = null;
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(() => {
          handleResize();
        });
        resizeObserver.observe(container);
      }
      window.addEventListener("resize", handleResize, { passive: true });

      const mapClientToCanvas = (clientX: number, clientY: number) => {
        const rect = container.getBoundingClientRect();
        return {
          x: clientX - rect.left,
          y: clientY - rect.top
        };
      };

      const handlePointerMove = (event: PointerEvent) => {
        if (reducedMotion) return;
        const { x, y } = mapClientToCanvas(event.clientX, event.clientY);
        if (x >= -80 && x <= width + 80 && y >= -80 && y <= height + 80) {
          setAuthBackgroundPointer(state, x, y);
        } else {
          clearAuthBackgroundPointer(state);
        }
      };

      const handlePointerDown = (event: PointerEvent) => {
        if (reducedMotion) return;
        const target = event.target as Element | null;
        if (target && typeof target.closest === "function" && target.closest(INTERACTIVE_CONTROL_SELECTOR)) {
          return;
        }
        const { x, y } = mapClientToCanvas(event.clientX, event.clientY);
        if (x >= 0 && x <= width && y >= 0 && y <= height) {
          setAuthBackgroundPointer(state, x, y);
          triggerAuthBackgroundPulse(state, x, y);
        }
      };

      const handlePointerLeave = () => {
        clearAuthBackgroundPointer(state);
      };

      window.addEventListener("pointermove", handlePointerMove, { passive: true });
      window.addEventListener("pointerdown", handlePointerDown, { passive: true });
      document.documentElement.addEventListener("pointerleave", handlePointerLeave, { passive: true });
      window.addEventListener("blur", handlePointerLeave, { passive: true });

      const handleVisibilityChange = () => {
        if (document.hidden) {
          stopLoop();
        } else {
          drawOnce();
          startLoop();
        }
      };
      document.addEventListener("visibilitychange", handleVisibilityChange);

      // 实时监听 html.dark 切换与系统主题变化，零延迟同步画布语义色
      const refreshPalette = () => {
        palette = resolveAuthBackgroundPalette();
        drawOnce();
      };

      let themeObserver: MutationObserver | null = null;
      if (typeof MutationObserver !== "undefined") {
        themeObserver = new MutationObserver(() => {
          refreshPalette();
        });
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["class", "style"]
        });
      }

      let motionQuery: MediaQueryList | null = null;
      const handleMotionChange = () => {
        reducedMotion = readReducedMotionPreference();
        if (reducedMotion) {
          stopLoop();
          clearAuthBackgroundPointer(state);
          drawOnce();
        } else {
          startLoop();
        }
      };

      let colorSchemeQuery: MediaQueryList | null = null;
      if (typeof window.matchMedia === "function") {
        try {
          motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
          motionQuery.addEventListener?.("change", handleMotionChange);
        } catch {
          motionQuery = null;
        }
        try {
          colorSchemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
          colorSchemeQuery.addEventListener?.("change", refreshPalette);
        } catch {
          colorSchemeQuery = null;
        }
      }

      return () => {
        stopLoop();
        resizeObserver?.disconnect();
        themeObserver?.disconnect();
        motionQuery?.removeEventListener?.("change", handleMotionChange);
        colorSchemeQuery?.removeEventListener?.("change", refreshPalette);
        window.removeEventListener("resize", handleResize);
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerdown", handlePointerDown);
        document.documentElement.removeEventListener("pointerleave", handlePointerLeave);
        window.removeEventListener("blur", handlePointerLeave);
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      };
    }, []);

    return (
      <div
        ref={containerRef}
        aria-hidden="true"
        data-testid="auth-dynamic-background"
        className={`auth-background-shell pointer-events-none absolute inset-0 z-0 overflow-hidden select-none ${className}`.trim()}
      >
        <canvas ref={canvasRef} className="block h-full w-full" />
      </div>
    );
  }
);

AuthDynamicBackground.displayName = "AuthDynamicBackground";
