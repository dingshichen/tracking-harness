import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Button, type ButtonSize, type ButtonVariant } from "./Button.js";
import {
  FLOATING_MENU_DIVIDER_CLASS,
  FLOATING_MENU_GROUP_LABEL_CLASS,
  FLOATING_MENU_SURFACE_CLASS,
  FloatingMenuPortal,
  getFloatingOptionItemClass,
  type FloatingPlacement
} from "./FloatingMenu.js";

export interface DropdownMenuItem {
  id: string;
  label: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  shortcut?: string;
  disabled?: boolean;
  selected?: boolean;
  tone?: "default" | "danger";
  testId?: string;
  ariaLabel?: string;
  onSelect: () => void;
}

export interface DropdownMenuGroup {
  id?: string;
  label?: React.ReactNode;
  items: DropdownMenuItem[];
}

export interface DropdownButtonProps {
  label?: React.ReactNode;
  icon?: React.ReactNode;
  children?: React.ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
  pill?: boolean;
  active?: boolean;
  fullWidth?: boolean;
  disabled?: boolean;
  hideChevron?: boolean;
  chevronClassName?: string;
  items?: DropdownMenuItem[];
  groups?: DropdownMenuGroup[];
  renderMenu?: (ctx: { close: () => void }) => React.ReactNode;
  closeOnSelect?: boolean;
  placement?: FloatingPlacement;
  matchTriggerWidth?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerClassName?: string;
  menuClassName?: string;
  menuAriaLabel?: string;
  menuTestId?: string;
  "aria-label"?: string;
  "data-testid"?: string;
  title?: string;
  id?: string;
}

function findNextEnabledIndex(items: DropdownMenuItem[], start: number, step: 1 | -1): number {
  if (items.length === 0) return -1;
  for (let offset = 1; offset <= items.length; offset++) {
    const idx = (start + step * offset + items.length) % items.length;
    if (!items[idx]?.disabled) return idx;
  }
  return -1;
}

/**
 * 通用下拉按钮原语组件：组合 Button 触发器与统一主题的弹出操作菜单。
 * 支持声明式分组菜单、多选不关闭（closeOnSelect=false）及自定义浮层内容。
 * @author ding.shichen
 */
export const DropdownButton = React.forwardRef<HTMLButtonElement, DropdownButtonProps>(
  (
    {
      label,
      icon,
      children,
      variant = "secondary",
      size = "sm",
      pill = false,
      active = false,
      fullWidth = false,
      disabled = false,
      hideChevron = false,
      chevronClassName = "",
      items,
      groups,
      renderMenu,
      closeOnSelect = true,
      placement = "bottom-start",
      matchTriggerWidth = false,
      open: controlledOpen,
      onOpenChange,
      triggerClassName = "",
      menuClassName = "",
      menuAriaLabel,
      menuTestId,
      "aria-label": ariaLabel,
      "data-testid": dataTestId,
      title,
      id
    },
    ref
  ) => {
    const internalTriggerRef = useRef<HTMLButtonElement | null>(null);
    const setTriggerRef = useCallback(
      (node: HTMLButtonElement | null) => {
        internalTriggerRef.current = node;
        if (typeof ref === "function") {
          ref(node);
        } else if (ref) {
          ref.current = node;
        }
      },
      [ref]
    );

    const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
    const isControlled = controlledOpen !== undefined;
    const isOpen = isControlled ? controlledOpen : uncontrolledOpen;
    const menuId = useId();

    const setOpen = useCallback(
      (next: boolean) => {
        if (!isControlled) {
          setUncontrolledOpen(next);
        }
        onOpenChange?.(next);
      },
      [isControlled, onOpenChange]
    );

    const closeMenu = useCallback(
      (restoreFocus = false) => {
        setOpen(false);
        if (restoreFocus) {
          requestAnimationFrame(() => internalTriggerRef.current?.focus());
        }
      },
      [setOpen]
    );

    useEffect(() => {
      if (disabled && isOpen) {
        setOpen(false);
      }
    }, [disabled, isOpen, setOpen]);

    const resolvedGroups = useMemo<DropdownMenuGroup[]>(() => {
      if (groups && groups.length > 0) return groups;
      if (items && items.length > 0) return [{ items }];
      return [];
    }, [groups, items]);

    const flatItems = useMemo(
      () => resolvedGroups.flatMap((group) => group.items),
      [resolvedGroups]
    );

    const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
    const highlightedIndexRef = useRef<number>(highlightedIndex);
    highlightedIndexRef.current = highlightedIndex;
    const wasOpenRef = useRef<boolean>(false);
    const menuElRef = useRef<HTMLDivElement | null>(null);
    const getItemId = useCallback((index: number) => `${menuId}-item-${index}`, [menuId]);
    const activeDescendantId =
      isOpen && !renderMenu && highlightedIndex >= 0 && highlightedIndex < flatItems.length
        ? getItemId(highlightedIndex)
        : undefined;

    // 仅在菜单关闭时清理高亮，避免关闭态下因父组件重建 items 数组反复调度 setState
    useEffect(() => {
      if (!isOpen && highlightedIndexRef.current !== -1) {
        setHighlightedIndex(-1);
      }
    }, [isOpen]);

    useEffect(() => {
      if (!isOpen) {
        wasOpenRef.current = false;
        return;
      }
      const justOpened = !wasOpenRef.current;
      wasOpenRef.current = true;
      const currentIdx = highlightedIndexRef.current;
      const isCurrentValid =
        currentIdx >= 0 && currentIdx < flatItems.length && !flatItems[currentIdx]?.disabled;
      if (!justOpened && isCurrentValid) {
        return;
      }

      const selectedIdx = flatItems.findIndex((it) => it.selected && !it.disabled);
      const nextIdx =
        selectedIdx >= 0 ? selectedIdx : flatItems.findIndex((it) => !it.disabled);
      if (currentIdx !== nextIdx) {
        setHighlightedIndex(nextIdx);
      }
    }, [isOpen, flatItems]);

    useEffect(() => {
      if (!isOpen || renderMenu || highlightedIndex < 0) return;
      const itemEl = menuElRef.current?.querySelector<HTMLElement>(
        `[data-menu-index="${highlightedIndex}"]`
      );
      itemEl?.scrollIntoView?.({ block: "nearest" });
    }, [isOpen, highlightedIndex, renderMenu, flatItems.length]);

    const handleMenuNavigationKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightedIndex((cur) => findNextEnabledIndex(flatItems, cur, 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightedIndex((cur) =>
          findNextEnabledIndex(flatItems, cur < 0 ? 0 : cur, -1)
        );
      } else if (e.key === "Home") {
        e.preventDefault();
        setHighlightedIndex(flatItems.findIndex((it) => !it.disabled));
      } else if (e.key === "End") {
        e.preventDefault();
        for (let i = flatItems.length - 1; i >= 0; i--) {
          if (!flatItems[i]?.disabled) {
            setHighlightedIndex(i);
            break;
          }
        }
      } else if (e.key === "Enter" || e.key === " ") {
        const target = highlightedIndex >= 0 ? flatItems[highlightedIndex] : undefined;
        if (target && !target.disabled) {
          e.preventDefault();
          target.onSelect();
          if (closeOnSelect) {
            closeMenu(true);
          }
        }
      }
    };

    const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (disabled) return;
      if (renderMenu) {
        if (e.key === "ArrowDown" && !isOpen) {
          e.preventDefault();
          setOpen(true);
        }
        return;
      }
      if (!isOpen) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          setOpen(true);
        }
        return;
      }

      handleMenuNavigationKeyDown(e);
    };

    const handleMenuContainerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (disabled || !isOpen || renderMenu) return;
      handleMenuNavigationKeyDown(e);
    };

    const triggerBody = children ?? label;

    return (
      <>
        <Button
          ref={setTriggerRef}
          id={id}
          variant={variant}
          size={size}
          pill={pill}
          active={active || isOpen}
          fullWidth={fullWidth}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-haspopup="menu"
          aria-expanded={isOpen}
          aria-controls={isOpen ? menuId : undefined}
          aria-activedescendant={activeDescendantId}
          data-testid={dataTestId}
          title={title}
          onClick={(e) => {
            e.stopPropagation();
            if (disabled) return;
            setOpen(!isOpen);
          }}
          onKeyDown={handleTriggerKeyDown}
          className={triggerClassName}
        >
          {icon}
          {triggerBody}
          {!hideChevron && (
            <ChevronDown
              aria-hidden="true"
              className={`h-3.5 w-3.5 shrink-0 opacity-70 transition-transform ${
                isOpen ? "rotate-180" : ""
              } ${chevronClassName}`.trim()}
            />
          )}
        </Button>

        <FloatingMenuPortal
          open={isOpen}
          anchorRef={internalTriggerRef}
          onClose={closeMenu}
          placement={placement}
          matchTriggerWidth={matchTriggerWidth}
          deps={[resolvedGroups, menuClassName]}
        >
          {({ menuRef, style }) => (
            <div
              ref={(node) => {
                (menuRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
                menuElRef.current = node;
              }}
              id={menuId}
              role="menu"
              tabIndex={-1}
              aria-activedescendant={activeDescendantId}
              data-testid={menuTestId}
              aria-label={menuAriaLabel ?? ariaLabel ?? "操作菜单"}
              style={style}
              onKeyDown={handleMenuContainerKeyDown}
              onClick={(e) => e.stopPropagation()}
              className={`${FLOATING_MENU_SURFACE_CLASS} min-w-[164px] outline-none ${menuClassName}`.trim()}
            >
              {renderMenu ? (
                renderMenu({ close: () => closeMenu(false) })
              ) : (
                resolvedGroups.map((group, gi) => {
                  const groupOffset = resolvedGroups
                    .slice(0, gi)
                    .reduce((sum, g) => sum + g.items.length, 0);
                  return (
                    <div key={group.id ?? `group-${gi}`}>
                      {gi > 0 && <div className={FLOATING_MENU_DIVIDER_CLASS} />}
                      {group.label && (
                        <div className={FLOATING_MENU_GROUP_LABEL_CLASS}>{group.label}</div>
                      )}
                      <div className="space-y-0.5">
                        {group.items.map((item, ii) => {
                          const flatIdx = groupOffset + ii;
                          const isHighlighted = flatIdx === highlightedIndex;
                          return (
                            <button
                              key={item.id}
                              id={getItemId(flatIdx)}
                              type="button"
                              role={closeOnSelect ? "menuitem" : "menuitemcheckbox"}
                              aria-checked={closeOnSelect ? undefined : Boolean(item.selected)}
                              aria-label={item.ariaLabel}
                              data-menu-index={flatIdx}
                              data-testid={item.testId}
                              data-highlighted={isHighlighted ? "true" : "false"}
                              disabled={item.disabled}
                              onMouseEnter={() => {
                                if (!item.disabled) setHighlightedIndex(flatIdx);
                              }}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (item.disabled) return;
                                item.onSelect();
                                if (closeOnSelect) {
                                  closeMenu(false);
                                }
                              }}
                              className={getFloatingOptionItemClass({
                                disabled: item.disabled,
                                highlighted: isHighlighted,
                                selected: item.selected,
                                tone: item.tone
                              })}
                            >
                              <span className="flex min-w-0 flex-1 items-start gap-2">
                                {item.icon && (
                                  <span className="mt-0.5 shrink-0">{item.icon}</span>
                                )}
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate">{item.label}</span>
                                  {item.description && (
                                    <span className="font-code mt-0.5 block truncate text-[10.5px] text-fg-muted">
                                      {item.description}
                                    </span>
                                  )}
                                </span>
                              </span>
                              <span className="flex shrink-0 items-center gap-1.5">
                                {item.shortcut && (
                                  <span className="font-code text-[10.5px] text-fg-muted">
                                    {item.shortcut}
                                  </span>
                                )}
                                {item.selected && !item.disabled && (
                                  <Check className="h-3.5 w-3.5 shrink-0 text-accent" />
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </FloatingMenuPortal>
      </>
    );
  }
);

DropdownButton.displayName = "DropdownButton";
