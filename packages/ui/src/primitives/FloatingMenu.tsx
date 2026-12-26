import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type FloatingPlacement = "bottom-start" | "bottom-end" | "top-start" | "top-end";

export interface FloatingRectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface FloatingPosition {
  left: number;
  top: number;
  maxHeight?: number;
  minWidth?: number;
}

export const FLOATING_MENU_SURFACE_BASE_CLASS =
  "rounded-2xl border border-strong bg-elevated p-1.5 text-xs text-fg shadow-popover";

export const FLOATING_MENU_SURFACE_CLASS =
  `slim-scroll overflow-y-auto ${FLOATING_MENU_SURFACE_BASE_CLASS}`;

export const FLOATING_MENU_GROUP_LABEL_CLASS =
  "px-2.5 py-1 text-[10.5px] font-medium text-fg-muted";

export const FLOATING_MENU_DIVIDER_CLASS = "my-1 border-t border-subtle";

/**
 * 统一浮层菜单项样式生成函数。
 * @author ding.shichen
 */
export function getFloatingOptionItemClass({
  disabled = false,
  highlighted = false,
  selected = false,
  tone = "default"
}: {
  disabled?: boolean;
  highlighted?: boolean;
  selected?: boolean;
  tone?: "default" | "danger";
} = {}): string {
  if (disabled) {
    return "flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition cursor-not-allowed text-fg-muted opacity-60";
  }
  const toneClass =
    tone === "danger" ? "text-danger hover:bg-danger/10" : "text-fg hover:bg-hover";
  const activeBg =
    highlighted || selected ? (tone === "danger" ? "bg-danger/10" : "bg-hover") : "";
  return `flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition cursor-pointer ${toneClass} ${activeBg}`.trim();
}

/**
 * 计算浮层菜单相对于触发锚点的视口安全坐标，支持上下自动翻转与左右夹紧。
 * @author ding.shichen
 */
export function computeFloatingMenuPosition(
  anchorRect: FloatingRectLike,
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
  options: {
    placement?: FloatingPlacement;
    margin?: number;
    gap?: number;
    maxHeightLimit?: number;
    unboundedHeight?: boolean;
    matchTriggerWidth?: boolean;
    minWidthFloor?: number;
  } = {}
): FloatingPosition {
  const {
    placement = "bottom-start",
    margin = 8,
    gap = 6,
    maxHeightLimit = 256,
    unboundedHeight = false,
    matchTriggerWidth = false,
    minWidthFloor = 144
  } = options;

  const vpW = viewport.width > 0 ? viewport.width : 1024;
  const vpH = viewport.height > 0 ? viewport.height : 768;

  const minWidth = matchTriggerWidth
    ? Math.max(anchorRect.width, minWidthFloor)
    : undefined;
  const width = Math.max(menuSize.width > 0 ? menuSize.width : 180, minWidth ?? 0);
  const rawHeight = menuSize.height > 0 ? menuSize.height : 180;

  const spaceBelow = Math.max(0, vpH - anchorRect.bottom - gap - margin);
  const spaceAbove = Math.max(0, anchorRect.top - gap - margin);
  const preferTop = placement.startsWith("top");
  const verticalCheckHeight = unboundedHeight ? rawHeight : Math.min(rawHeight, maxHeightLimit);

  let openAbove = preferTop;
  if (preferTop) {
    if (spaceAbove < verticalCheckHeight && spaceBelow > spaceAbove) {
      openAbove = false;
    }
  } else if (spaceBelow < verticalCheckHeight && spaceAbove > spaceBelow) {
    openAbove = true;
  }

  const availableVertical = openAbove ? spaceAbove : spaceBelow;
  const maxHeight = unboundedHeight
    ? undefined
    : Math.max(96, Math.min(maxHeightLimit, Math.floor(availableVertical || maxHeightLimit)));
  const effectiveHeight = maxHeight !== undefined ? Math.min(rawHeight, maxHeight) : rawHeight;

  let top = openAbove
    ? anchorRect.top - gap - effectiveHeight
    : anchorRect.bottom + gap;
  top = Math.max(margin, Math.min(top, Math.max(margin, vpH - effectiveHeight - margin)));

  const alignEnd = placement.endsWith("-end");
  const rawLeft = alignEnd ? anchorRect.right - width : anchorRect.left;
  const maxLeft = Math.max(margin, vpW - width - margin);
  const left = Math.min(Math.max(margin, rawLeft), maxLeft);

  return { left, top, maxHeight, minWidth };
}

export interface FloatingMenuPortalProps {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose: (restoreFocus?: boolean) => void;
  placement?: FloatingPlacement;
  matchTriggerWidth?: boolean;
  minWidthFloor?: number;
  maxHeightLimit?: number;
  unboundedHeight?: boolean;
  deps?: unknown[];
  children: (ctx: {
    menuRef: React.RefObject<HTMLDivElement | null>;
    style: React.CSSProperties;
  }) => React.ReactNode;
}

/**
 * 通用浮层 Portal 容器：统一处理视口碰撞定位、外部点击关闭、Esc 关闭与焦点恢复。
 * 标记 data-floating-portal="true" 以配合 ModalBackdrop 避免弹窗内下拉菜单被 inert 拦截。
 * @author ding.shichen
 */
export const FloatingMenuPortal: React.FC<FloatingMenuPortalProps> = ({
  open,
  anchorRef,
  onClose,
  placement = "bottom-start",
  matchTriggerWidth = false,
  minWidthFloor = 144,
  maxHeightLimit = 256,
  unboundedHeight = false,
  deps = [],
  children
}) => {
  const portalRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<FloatingPosition>({
    left: 8,
    top: 8,
    maxHeight: unboundedHeight ? undefined : maxHeightLimit,
    minWidth: matchTriggerWidth ? minWidthFloor : undefined
  });

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    const menu = menuRef.current;
    if (!anchor || !menu) return;
    const anchorRect = anchor.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const next = computeFloatingMenuPosition(
      anchorRect,
      { width: menuRect.width, height: menuRect.height },
      { width: window.innerWidth, height: window.innerHeight },
      {
        placement,
        matchTriggerWidth,
        minWidthFloor,
        maxHeightLimit,
        unboundedHeight
      }
    );
    setPos((prev) =>
      prev.left === next.left &&
      prev.top === next.top &&
      prev.maxHeight === next.maxHeight &&
      prev.minWidth === next.minWidth
        ? prev
        : next
    );
  }, [anchorRef, placement, matchTriggerWidth, minWidthFloor, maxHeightLimit, unboundedHeight]);

  useLayoutEffect(() => {
    if (open) {
      updatePosition();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, updatePosition, ...deps]);

  useEffect(() => {
    if (!open) return;

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (anchorRef.current?.contains(target) || portalRef.current?.contains(target))
      ) {
        return;
      }
      onCloseRef.current(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === "function") {
          e.stopImmediatePropagation();
        }
        onCloseRef.current(true);
      } else if (e.key === "Tab") {
        onCloseRef.current(false);
      }
    };

    const isRectOutsideBounds = (
      rect: FloatingRectLike,
      bounds: { left: number; right: number; top: number; bottom: number }
    ): boolean =>
      rect.bottom <= bounds.top ||
      rect.top >= bounds.bottom ||
      rect.right <= bounds.left ||
      rect.left >= bounds.right;

    const hasMeasuredRect = (rect: FloatingRectLike): boolean =>
      rect.width > 0 ||
      rect.height > 0 ||
      rect.top !== 0 ||
      rect.bottom !== 0 ||
      rect.left !== 0 ||
      rect.right !== 0;

    const onResize = () => updatePosition();
    const onScroll = (e: Event) => {
      const target = e.target;
      // 跳过来自浮层自身内部的滚动，避免列表内部滚动触发无意义的重新定位或误关
      if (target instanceof Node && portalRef.current?.contains(target)) {
        return;
      }
      const anchor = anchorRef.current;
      if (!anchor || !anchor.isConnected) {
        onCloseRef.current(false);
        return;
      }
      const anchorRect = anchor.getBoundingClientRect();
      if (hasMeasuredRect(anchorRect)) {
        const viewportBounds = {
          left: 0,
          right: window.innerWidth,
          top: 0,
          bottom: window.innerHeight
        };
        if (isRectOutsideBounds(anchorRect, viewportBounds)) {
          onCloseRef.current(false);
          return;
        }
        if (target instanceof Element && target.contains(anchor)) {
          const containerRect = target.getBoundingClientRect();
          if (hasMeasuredRect(containerRect) && isRectOutsideBounds(anchorRect, containerRect)) {
            onCloseRef.current(false);
            return;
          }
        }
      }
      updatePosition();
    };

    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, anchorRef, updatePosition]);

  if (!open) return null;

  const style: React.CSSProperties = {
    position: "fixed",
    left: pos.left,
    top: pos.top,
    zIndex: 60,
    maxWidth: "calc(100vw - 16px)",
    ...(pos.maxHeight !== undefined ? { maxHeight: pos.maxHeight } : {}),
    ...(pos.minWidth !== undefined ? { minWidth: pos.minWidth } : {})
  };

  const node = (
    <div ref={portalRef} data-floating-portal="true">
      {children({ menuRef, style })}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(node, document.body) : node;
};
