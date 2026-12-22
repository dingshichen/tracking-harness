import React from "react";
import { Minus, Square, X } from "lucide-react";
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
      aria-label="窗口控制"
      className={`flex shrink-0 items-center gap-0.5 ${className}`.trim()}
    >
      <button
        type="button"
        aria-label="最小化"
        title="最小化"
        onClick={() => void platformBridge.minimizeWindow?.()}
        className="flex h-6 w-6 items-center justify-center rounded text-fg-secondary outline-none transition hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
      >
        <Minus className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label="最大化"
        title="最大化"
        onClick={() => void platformBridge.toggleMaximizeWindow?.()}
        className="flex h-6 w-6 items-center justify-center rounded text-fg-secondary outline-none transition hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
      >
        <Square className="h-3 w-3" aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label="关闭窗口"
        title="关闭窗口"
        onClick={() => void platformBridge.closeWindow?.()}
        className="flex h-6 w-6 items-center justify-center rounded text-fg-secondary outline-none transition hover:bg-danger/20 hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
};
