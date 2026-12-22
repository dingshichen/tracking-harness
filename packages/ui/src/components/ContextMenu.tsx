/**
 * 全局 Claude 风格中文右键上下文菜单系统，提供级联子菜单、视口边界防溢出、
 * 快捷键单键响应，以及可编辑输入框与划词选区的中文菜单构建工具。
 *
 * @author ding.shichen
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight } from "lucide-react";

export interface ContextMenuItem {
  id: string;
  type?: "item" | "divider" | "label";
  label?: string;
  shortcut?: string;
  /** 右键菜单打开时支持直接按下的单键快捷键（如 u / p / r / a / d） */
  shortcutKey?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  onSelect?: () => void;
  children?: ContextMenuItem[];
}

interface ScrollSnapshot {
  top: number;
  left: number;
}

interface MenuPosition {
  x: number;
  y: number;
  items: ContextMenuItem[];
  anchorEl?: Element | null;
  scrollSnapshots?: Map<EventTarget, ScrollSnapshot>;
}

function captureAnchorScrollPositions(anchorEl: Element | null): Map<EventTarget, ScrollSnapshot> {
  const snapshots = new Map<EventTarget, ScrollSnapshot>();
  if (typeof window !== "undefined") {
    snapshots.set(window, { top: window.scrollY, left: window.scrollX });
  }
  if (typeof document !== "undefined") {
    snapshots.set(document, {
      top: document.documentElement?.scrollTop ?? window.scrollY ?? 0,
      left: document.documentElement?.scrollLeft ?? window.scrollX ?? 0
    });
  }
  let cur: Element | null = anchorEl;
  while (cur) {
    snapshots.set(cur, { top: cur.scrollTop, left: cur.scrollLeft });
    cur = cur.parentElement;
  }
  return snapshots;
}

function readTargetScrollPosition(target: EventTarget | null): ScrollSnapshot | null {
  if (!target) return null;
  if (typeof window !== "undefined" && target === window) {
    return { top: window.scrollY, left: window.scrollX };
  }
  if (typeof document !== "undefined" && target === document) {
    return {
      top: document.documentElement?.scrollTop ?? window.scrollY ?? 0,
      left: document.documentElement?.scrollLeft ?? window.scrollX ?? 0
    };
  }
  if (target instanceof Element) {
    return { top: target.scrollTop, left: target.scrollLeft };
  }
  return null;
}

interface ContextMenuContextValue {
  isOpen: boolean;
  openContextMenu: (
    event: {
      clientX: number;
      clientY: number;
      target?: EventTarget | null;
      currentTarget?: EventTarget | null;
      preventDefault?: () => void;
      stopPropagation?: () => void;
    },
    items: ContextMenuItem[]
  ) => void;
  openContextMenuAt: (
    x: number,
    y: number,
    items: ContextMenuItem[],
    anchorEl?: Element | null
  ) => void;
  closeContextMenu: () => void;
}

const ContextMenuContext = createContext<ContextMenuContextValue | null>(null);

export function useOptionalContextMenu(): ContextMenuContextValue | null {
  return useContext(ContextMenuContext);
}

export function useContextMenu(): ContextMenuContextValue {
  const ctx = useContext(ContextMenuContext);
  if (!ctx) {
    throw new Error("useContextMenu must be used inside ContextMenuProvider");
  }
  return ctx;
}

const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "tel", "email", "password", "number"]);

export function isTextEditableElement(
  target: EventTarget | null
): HTMLInputElement | HTMLTextAreaElement | null {
  if (!(target instanceof HTMLElement)) return null;
  if (target instanceof HTMLTextAreaElement) return target;
  if (target instanceof HTMLInputElement) {
    const type = (target.type || "text").toLowerCase();
    return TEXT_INPUT_TYPES.has(type) ? target : null;
  }
  return null;
}

export async function copyTextToClipboard(
  text: string,
  onToast?: (message: string) => void,
  successMessage = "已复制到剪贴板"
): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      onToast?.(successMessage);
      return true;
    }
  } catch {
    // 某些受限上下文下回退至 textarea 复制命令
  }

  try {
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.style.position = "fixed";
    helper.style.opacity = "0";
    helper.style.pointerEvents = "none";
    document.body.appendChild(helper);
    helper.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(helper);
    if (ok) onToast?.(successMessage);
    return ok;
  } catch {
    return false;
  }
}

/**
 * 通过原生 prototype setter 更新受控输入框并派发 input 事件，确保 React 状态同步。
 * @author ding.shichen
 */
export function applyEditableInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  nextValue: string,
  caretStart: number,
  caretEnd = caretStart
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) {
    setter.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.focus({ preventScroll: true });
  try {
    el.setSelectionRange(caretStart, caretEnd);
  } catch {
    // 部分 input 类型不支持 setSelectionRange
  }
}

/**
 * 为输入框 / 文本域构建中文编辑右键菜单（剪切、复制、粘贴、全选）。
 * @author ding.shichen
 */
export function buildEditableContextMenuItems(
  target: HTMLInputElement | HTMLTextAreaElement,
  options?: {
    onToast?: (message: string) => void;
    extraItems?: ContextMenuItem[];
  }
): ContextMenuItem[] {
  const rawValue = target.value ?? "";
  const start = target.selectionStart ?? 0;
  const end = target.selectionEnd ?? 0;
  const selectedText = rawValue.slice(start, end);
  const hasSelection = selectedText.length > 0 && end > start;
  const isEditable = !target.readOnly && !target.disabled;
  const onToast = options?.onToast;

  const items: ContextMenuItem[] = [
    {
      id: "edit-cut",
      label: "剪切",
      shortcut: "Ctrl+X",
      disabled: !hasSelection || !isEditable,
      onSelect: () => {
        void copyTextToClipboard(selectedText, onToast, "已剪切到剪贴板");
        const nextVal = rawValue.slice(0, start) + rawValue.slice(end);
        applyEditableInputValue(target, nextVal, start);
      }
    },
    {
      id: "edit-copy",
      label: "复制",
      shortcut: "Ctrl+C",
      disabled: !hasSelection,
      onSelect: () => {
        void copyTextToClipboard(selectedText, onToast);
      }
    },
    {
      id: "edit-paste",
      label: "粘贴",
      shortcut: "Ctrl+V",
      disabled: !isEditable,
      onSelect: () => {
        void (async () => {
          try {
            if (!navigator.clipboard?.readText) {
              onToast?.("请使用 Ctrl+V 粘贴（当前环境不支持直接读取剪贴板）");
              return;
            }
            const clipText = await navigator.clipboard.readText();
            const currentVal = target.value ?? "";
            const curStart = Math.min(start, currentVal.length);
            const curEnd = Math.min(end, currentVal.length);
            const nextVal =
              currentVal.slice(0, curStart) + clipText + currentVal.slice(curEnd);
            applyEditableInputValue(target, nextVal, curStart + clipText.length);
          } catch {
            onToast?.("请使用 Ctrl+V 粘贴（浏览器未授予剪贴板读取权限）");
          }
        })();
      }
    },
    { id: "edit-div-1", type: "divider" },
    {
      id: "edit-select-all",
      label: "全选",
      shortcut: "Ctrl+A",
      disabled: rawValue.length === 0,
      onSelect: () => {
        target.focus({ preventScroll: true });
        try {
          target.setSelectionRange(0, rawValue.length);
        } catch {
          target.select();
        }
      }
    }
  ];

  if (options?.extraItems && options.extraItems.length > 0) {
    items.push({ id: "edit-div-extra", type: "divider" }, ...options.extraItems);
  }

  return items;
}

export interface RichEditableContextAdapter {
  getValue: () => string;
  getSelectionRange: () => { start: number; end: number };
  replaceRange: (start: number, end: number, replacement: string) => void;
  selectAll: () => void;
  disabled?: boolean;
}

/**
 * 为内联芯片富文本输入框构建中文编辑右键菜单（剪切、复制纯文本、粘贴、全选）。
 * @author ding.shichen
 */
export function buildRichEditableContextMenuItems(
  adapter: RichEditableContextAdapter,
  options?: {
    onToast?: (message: string) => void;
    extraItems?: ContextMenuItem[];
  }
): ContextMenuItem[] {
  const rawValue = adapter.getValue();
  const { start, end } = adapter.getSelectionRange();
  const selectedText = rawValue.slice(start, end);
  const hasSelection = selectedText.length > 0 && end > start;
  const isEditable = !adapter.disabled;
  const onToast = options?.onToast;

  const items: ContextMenuItem[] = [
    {
      id: "edit-cut",
      label: "剪切",
      shortcut: "Ctrl+X",
      disabled: !hasSelection || !isEditable,
      onSelect: () => {
        void copyTextToClipboard(selectedText, onToast, "已剪切到剪贴板");
        adapter.replaceRange(start, end, "");
      }
    },
    {
      id: "edit-copy",
      label: "复制",
      shortcut: "Ctrl+C",
      disabled: !hasSelection,
      onSelect: () => {
        void copyTextToClipboard(selectedText, onToast);
      }
    },
    {
      id: "edit-paste",
      label: "粘贴",
      shortcut: "Ctrl+V",
      disabled: !isEditable,
      onSelect: () => {
        void (async () => {
          try {
            if (!navigator.clipboard?.readText) {
              onToast?.("请使用 Ctrl+V 粘贴（当前环境不支持直接读取剪贴板）");
              return;
            }
            const clipText = (await navigator.clipboard.readText()).replace(/\r\n?/g, "\n");
            adapter.replaceRange(start, end, clipText);
          } catch {
            onToast?.("请使用 Ctrl+V 粘贴（浏览器未授予剪贴板读取权限）");
          }
        })();
      }
    },
    { id: "edit-div-1", type: "divider" },
    {
      id: "edit-select-all",
      label: "全选",
      shortcut: "Ctrl+A",
      disabled: rawValue.length === 0,
      onSelect: () => {
        adapter.selectAll();
      }
    }
  ];

  if (options?.extraItems && options.extraItems.length > 0) {
    items.push({ id: "edit-div-extra", type: "divider" }, ...options.extraItems);
  }

  return items;
}

function getEnabledIndices(items: ContextMenuItem[]): number[] {
  const out: number[] = [];
  items.forEach((item, idx) => {
    if ((item.type ?? "item") === "item" && !item.disabled) {
      out.push(idx);
    }
  });
  return out;
}

interface MenuSurfaceProps {
  items: ContextMenuItem[];
  anchorX: number;
  anchorY: number;
  parentRect?: DOMRect;
  isSubmenu?: boolean;
  highlightedIdx: number;
  openSubmenuIdx: number | null;
  onHighlight: (idx: number) => void;
  onHoverSubmenu: (idx: number | null, rect?: DOMRect) => void;
  onMouseEnterSurface?: () => void;
  onActivate: (item: ContextMenuItem, idx: number, rect?: DOMRect) => void;
  menuRef?: React.RefObject<HTMLDivElement | null>;
}

const SUBMENU_CLOSE_GRACE_MS = 150;

const MenuSurface: React.FC<MenuSurfaceProps> = ({
  items,
  anchorX,
  anchorY,
  parentRect,
  isSubmenu = false,
  highlightedIdx,
  openSubmenuIdx,
  onHighlight,
  onHoverSubmenu,
  onMouseEnterSurface,
  onActivate,
  menuRef
}) => {
  const localRef = useRef<HTMLDivElement>(null);
  const resolvedRef = menuRef ?? localRef;
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: anchorX,
    top: anchorY
  });

  useLayoutEffect(() => {
    const el = resolvedRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const margin = 8;

    let left = anchorX;
    let top = anchorY;

    if (isSubmenu && parentRect) {
      left = parentRect.right + 4;
      top = parentRect.top - 6;
      if (left + rect.width + margin > vw) {
        left = Math.max(margin, parentRect.left - rect.width - 4);
      }
      if (top + rect.height + margin > vh) {
        top = Math.max(margin, vh - rect.height - margin);
      }
    } else {
      if (left + rect.width + margin > vw) {
        left = Math.max(margin, left - rect.width);
      }
      if (top + rect.height + margin > vh) {
        top = Math.max(margin, vh - rect.height - margin);
      }
    }

    setCoords({ left: Math.max(margin, left), top: Math.max(margin, top) });
  }, [anchorX, anchorY, isSubmenu, parentRect, items, resolvedRef]);

  return (
    <div
      ref={resolvedRef}
      role="menu"
      aria-label={isSubmenu ? "子菜单" : "上下文菜单"}
      onMouseEnter={onMouseEnterSurface}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      style={{
        position: "fixed",
        left: coords.left,
        top: coords.top,
        zIndex: isSubmenu ? 91 : 90,
        minWidth: isSubmenu ? 176 : 196,
        maxWidth: 280,
        maxHeight: "calc(100vh - 16px)"
      }}
      className="slim-scroll overflow-y-auto rounded-[14px] p-1.5 text-[13px] select-none bg-elevated border border-strong shadow-popover"
    >
      {items.map((item, idx) => {
        const kind = item.type ?? "item";
        if (kind === "divider") {
          return (
            <div
              key={item.id}
              role="separator"
              className="my-1 border-t border-subtle"
            />
          );
        }
        if (kind === "label") {
          return (
            <div
              key={item.id}
              className="px-2.5 py-1 text-[11px] font-medium text-fg-muted"
            >
              {item.label}
            </div>
          );
        }

        const hasSubmenu = Boolean(item.children && item.children.length > 0);
        const isHighlighted = highlightedIdx === idx || openSubmenuIdx === idx;
        const textColorClass = item.disabled
          ? "text-fg-muted"
          : item.danger
            ? "text-diff-del-fg"
            : "text-fg";

        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            aria-haspopup={hasSubmenu ? "menu" : undefined}
            aria-expanded={hasSubmenu ? openSubmenuIdx === idx : undefined}
            disabled={item.disabled}
            onMouseDown={(e) => {
              // 阻止点击菜单项时导致文本框失焦或页面文字选区被清空
              e.preventDefault();
            }}
            onMouseEnter={(e) => {
              if (item.disabled) return;
              onHighlight(idx);
              if (hasSubmenu) {
                onHoverSubmenu(idx, e.currentTarget.getBoundingClientRect());
              } else {
                onHoverSubmenu(null);
              }
            }}
            onClick={(e) => {
              e.stopPropagation();
              if (item.disabled) return;
              onActivate(item, idx, e.currentTarget.getBoundingClientRect());
            }}
            className={`flex w-full items-center justify-between gap-4 rounded-lg px-2.5 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${textColorClass} ${isHighlighted && !item.disabled ? "bg-hover" : "bg-transparent"}`}
          >
            <span className="flex min-w-0 items-center gap-2">
              {item.checked !== undefined && (
                <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                  {item.checked && (
                    <Check className="h-3.5 w-3.5 text-accent" />
                  )}
                </span>
              )}
              <span className="truncate">{item.label}</span>
            </span>

            {hasSubmenu ? (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fg-muted" />
            ) : item.shortcut ? (
              <span
                className={`font-ui shrink-0 text-[11px] ${item.danger ? "text-diff-del-fg" : "text-fg-muted"}`}
              >
                {item.shortcut}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
};

export const ContextMenuProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [menu, setMenu] = useState<MenuPosition | null>(null);
  const [highlightedIdx, setHighlightedIdx] = useState(-1);
  const [submenuState, setSubmenuState] = useState<{
    parentIdx: number;
    rect: DOMRect;
    highlightedIdx: number;
  } | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const mainMenuRef = useRef<HTMLDivElement>(null);
  const subMenuRef = useRef<HTMLDivElement>(null);
  const submenuCloseTimerRef = useRef<number | null>(null);

  const clearSubmenuCloseTimer = useCallback(() => {
    if (submenuCloseTimerRef.current !== null) {
      window.clearTimeout(submenuCloseTimerRef.current);
      submenuCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearSubmenuCloseTimer, [clearSubmenuCloseTimer]);

  const closeContextMenu = useCallback(() => {
    clearSubmenuCloseTimer();
    setMenu(null);
    setHighlightedIdx(-1);
    setSubmenuState(null);
  }, [clearSubmenuCloseTimer]);

  const openContextMenuAt = useCallback(
    (x: number, y: number, items: ContextMenuItem[], anchorEl?: Element | null) => {
      if (items.length === 0) {
        closeContextMenu();
        return;
      }
      setMenu({
        x,
        y,
        items,
        anchorEl: anchorEl ?? null,
        scrollSnapshots: captureAnchorScrollPositions(anchorEl ?? null)
      });
      setHighlightedIdx(-1);
      setSubmenuState(null);
    },
    [closeContextMenu]
  );

  const openContextMenu = useCallback(
    (
      event: {
        clientX: number;
        clientY: number;
        target?: EventTarget | null;
        currentTarget?: EventTarget | null;
        preventDefault?: () => void;
        stopPropagation?: () => void;
      },
      items: ContextMenuItem[]
    ) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      const rawAnchor = event.target ?? event.currentTarget;
      const anchorEl =
        rawAnchor instanceof Element
          ? rawAnchor
          : rawAnchor instanceof Node
            ? rawAnchor.parentElement
            : null;
      openContextMenuAt(event.clientX, event.clientY, items, anchorEl);
    },
    [openContextMenuAt]
  );

  // 点击菜单外部、滚动触发元素所在容器、窗口失焦或尺寸变化时自动收起菜单
  useEffect(() => {
    if (!menu) return;

    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (mainMenuRef.current?.contains(target) || subMenuRef.current?.contains(target)) {
        return;
      }
      closeContextMenu();
    };
    const onBlur = () => closeContextMenu();
    const onScroll = (e: Event) => {
      const target = e.target;
      if (
        target instanceof Node &&
        (mainMenuRef.current?.contains(target) || subMenuRef.current?.contains(target))
      ) {
        return;
      }
      const anchor = menu.anchorEl;
      if (anchor) {
        // 仅当滚动影响菜单锚点（文档/窗口或锚点祖先容器滚动）时才关闭，
        // 避免无关面板（如聊天主区域流式输出、切换会话重置 scrollTop）误关当前右键菜单。
        const affectsAnchor =
          target === window ||
          target === document ||
          (target instanceof Node && target.contains(anchor));
        if (!affectsAnchor) {
          return;
        }
      }
      // 浏览器在执行 scrollIntoView / 聚焦滚动后，原生 scroll 事件会在下一帧延迟派发；
      // 若滚动位置与打开菜单瞬间完全一致（未产生新位移），视为打开前的延迟回声而非菜单开启后的新滚动。
      if (e.isTrusted && target && menu.scrollSnapshots) {
        const saved = menu.scrollSnapshots.get(target);
        const cur = readTargetScrollPosition(target);
        if (saved && cur && cur.top === saved.top && cur.left === saved.left) {
          return;
        }
      }
      closeContextMenu();
    };

    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onBlur);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onBlur);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [menu, closeContextMenu]);

  // 菜单打开期间支持方向键导航、Esc 收起以及 U/P/R/A/D 等单键快捷键
  useEffect(() => {
    if (!menu) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === "function") {
          e.stopImmediatePropagation();
        }
        clearSubmenuCloseTimer();
        if (submenuState) {
          setSubmenuState(null);
        } else {
          closeContextMenu();
        }
        return;
      }

      // 单键快捷键（无修饰键）
      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
        const keyLower = e.key.toLowerCase();
        const activeSubItems = submenuState
          ? menu.items[submenuState.parentIdx]?.children ?? []
          : [];
        const searchPool = [...activeSubItems, ...menu.items];
        const matched = searchPool.find(
          (item) =>
            (item.type ?? "item") === "item" &&
            !item.disabled &&
            item.shortcutKey?.toLowerCase() === keyLower &&
            item.onSelect
        );
        if (matched?.onSelect) {
          e.preventDefault();
          e.stopPropagation();
          closeContextMenu();
          matched.onSelect();
          return;
        }
      }

      if (submenuState) {
        const subItems = menu.items[submenuState.parentIdx]?.children ?? [];
        const enabled = getEnabledIndices(subItems);
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          e.stopPropagation();
          setSubmenuState(null);
          return;
        }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          if (enabled.length === 0) return;
          const pos = enabled.indexOf(submenuState.highlightedIdx);
          const nextPos =
            e.key === "ArrowDown"
              ? (pos + 1) % enabled.length
              : (pos - 1 + enabled.length) % enabled.length;
          setSubmenuState({ ...submenuState, highlightedIdx: enabled[nextPos]! });
          return;
        }
        if (e.key === "Enter" || e.key === " ") {
          const target = subItems[submenuState.highlightedIdx];
          if (target && !target.disabled && target.onSelect) {
            e.preventDefault();
            e.stopPropagation();
            closeContextMenu();
            target.onSelect();
          }
          return;
        }
      }

      const mainEnabled = getEnabledIndices(menu.items);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        if (mainEnabled.length === 0) return;
        const pos = mainEnabled.indexOf(highlightedIdx);
        const nextPos =
          e.key === "ArrowDown"
            ? (pos + 1) % mainEnabled.length
            : (pos - 1 + mainEnabled.length) % mainEnabled.length;
        setHighlightedIdx(mainEnabled[nextPos]!);
        return;
      }

      if (e.key === "ArrowRight") {
        const cur = menu.items[highlightedIdx];
        if (cur?.children && cur.children.length > 0 && !cur.disabled) {
          e.preventDefault();
          e.stopPropagation();
          const buttons = mainMenuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
          // 计算当前菜单项对应的按钮 DOM 位置
          let itemOrdinal = 0;
          for (let i = 0; i < highlightedIdx; i++) {
            if ((menu.items[i]?.type ?? "item") === "item") itemOrdinal += 1;
          }
          const btnRect = buttons?.[itemOrdinal]?.getBoundingClientRect();
          if (btnRect) {
            const subEnabled = getEnabledIndices(cur.children);
            setSubmenuState({
              parentIdx: highlightedIdx,
              rect: btnRect,
              highlightedIdx: subEnabled[0] ?? -1
            });
          }
        }
        return;
      }

      if (e.key === "Enter" || e.key === " ") {
        const cur = menu.items[highlightedIdx];
        if (!cur || cur.disabled) return;
        e.preventDefault();
        e.stopPropagation();
        if (cur.children && cur.children.length > 0) {
          let itemOrdinal = 0;
          for (let i = 0; i < highlightedIdx; i++) {
            if ((menu.items[i]?.type ?? "item") === "item") itemOrdinal += 1;
          }
          const btnRect =
            mainMenuRef.current
              ?.querySelectorAll<HTMLElement>('[role="menuitem"]')
              ?.[itemOrdinal]?.getBoundingClientRect() ??
            new DOMRect(menu.x, menu.y, 180, 32);
          const subEnabled = getEnabledIndices(cur.children);
          setSubmenuState({
            parentIdx: highlightedIdx,
            rect: btnRect,
            highlightedIdx: subEnabled[0] ?? -1
          });
        } else if (cur.onSelect) {
          closeContextMenu();
          cur.onSelect();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [menu, highlightedIdx, submenuState, closeContextMenu, clearSubmenuCloseTimer]);

  const activeSubItems = submenuState
    ? menu?.items[submenuState.parentIdx]?.children ?? []
    : [];

  const menuPortal = menu && (
    <div data-context-menu-portal="true">
      <MenuSurface
        menuRef={mainMenuRef}
        items={menu.items}
        anchorX={menu.x}
        anchorY={menu.y}
        highlightedIdx={highlightedIdx}
        openSubmenuIdx={submenuState?.parentIdx ?? null}
        onHighlight={setHighlightedIdx}
        onHoverSubmenu={(idx, rect) => {
          if (idx === null || !rect) {
            if (submenuState && submenuCloseTimerRef.current === null) {
              submenuCloseTimerRef.current = window.setTimeout(() => {
                submenuCloseTimerRef.current = null;
                setSubmenuState(null);
              }, SUBMENU_CLOSE_GRACE_MS);
            }
          } else {
            clearSubmenuCloseTimer();
            setSubmenuState((prev) =>
              prev && prev.parentIdx === idx
                ? { ...prev, rect }
                : { parentIdx: idx, rect, highlightedIdx: -1 }
            );
          }
        }}
        onActivate={(item, idx, rect) => {
          if (item.children && item.children.length > 0) {
            if (rect) {
              setSubmenuState({ parentIdx: idx, rect, highlightedIdx: -1 });
            }
            return;
          }
          closeContextMenu();
          item.onSelect?.();
        }}
      />

      {submenuState && activeSubItems.length > 0 && (
        <MenuSurface
          menuRef={subMenuRef}
          isSubmenu
          items={activeSubItems}
          anchorX={submenuState.rect.right + 4}
          anchorY={submenuState.rect.top}
          parentRect={submenuState.rect}
          highlightedIdx={submenuState.highlightedIdx}
          openSubmenuIdx={null}
          onHighlight={(idx) =>
            setSubmenuState((prev) => (prev ? { ...prev, highlightedIdx: idx } : null))
          }
          onHoverSubmenu={() => {}}
          onMouseEnterSurface={clearSubmenuCloseTimer}
          onActivate={(item) => {
            closeContextMenu();
            item.onSelect?.();
          }}
        />
      )}
    </div>
  );

  return (
    <ContextMenuContext.Provider
      value={{
        isOpen: Boolean(menu),
        openContextMenu,
        openContextMenuAt,
        closeContextMenu
      }}
    >
      <div ref={rootRef} className="contents">
        {children}
      </div>

      {menuPortal && (typeof document !== "undefined" ? createPortal(menuPortal, document.body) : menuPortal)}
    </ContextMenuContext.Provider>
  );
};
