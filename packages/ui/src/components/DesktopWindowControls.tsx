import React from "react";
import { Maximize2, Minus, X } from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";

/**
 * 桌面端无边框窗口原生控制按钮组（最小化 / 最大化 / 关闭）。
 * 仅在 `platformBridge.isDesktop` 为 true 时渲染，并确保在最右侧顶栏、主工作区顶栏及 Side Chat 抽屉顶栏间无缝复用到唯一位置。
 *
 * @author ding.shichen
 */
export const DesktopWindowControls: React.FC<{
  platformBridge: IPlatformBridge;
  className?: string;
}> = ({ platformBridge, className = "" }) => {
  if (!platformBridge.isDesktop) return null;

  return (
    <div
      data-testid="desktop-window-controls"
      aria-label="Window controls"
      className={`flex shrink-0 items-center gap-0.5 ${className}`.trim()}
    >
      <button
        type="button"
        aria-label="Minimize"
        title="Minimize"
        onClick={() => void platformBridge.minimizeWindow?.()}
        className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <Minus className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        aria-label="Maximize"
        title="Maximize"
        onClick={() => void platformBridge.toggleMaximizeWindow?.()}
        className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <Maximize2 className="h-3 w-3" />
      </button>
      <button
        type="button"
        aria-label="Close"
        title="Close"
        onClick={() => void platformBridge.closeWindow?.()}
        className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-red-500/20 hover:text-red-500"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};
