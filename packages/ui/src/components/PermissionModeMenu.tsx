import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ShieldAlert } from "lucide-react";
import {
  normalizePermissionMode,
  PERMISSION_MODE_METADATA,
  type PermissionMode,
  type PermissionModeMeta
} from "@tracking-harness/protocol";
import {
  FLOATING_MENU_SURFACE_CLASS,
  FloatingMenuPortal,
  getFloatingOptionItemClass
} from "../primitives/FloatingMenu.js";
import { formatPermissionModeBilingualLabel } from "../utils/labels.js";

export interface PermissionModeMenuProps {
  value: PermissionMode | string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onValueChange: (mode: PermissionMode) => void;
  allowedModes?: readonly PermissionMode[] | null;
  disabled?: boolean;
}

function isEditableFocusTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  ) {
    return true;
  }
  return Boolean(target.closest('[contenteditable="true"], [role="textbox"]'));
}

function findNextEnabledIndex(
  items: readonly PermissionModeMeta[],
  isLocked: (mode: PermissionMode) => boolean,
  start: number,
  step: 1 | -1
): number {
  if (items.length === 0) return -1;
  for (let offset = 1; offset <= items.length; offset += 1) {
    const idx = (start + step * offset + items.length) % items.length;
    const item = items[idx];
    if (item && !isLocked(item.value)) {
      return idx;
    }
  }
  return -1;
}

/**
 * 五档执行权限模式选择器，保留键盘快选与组织策略限制。
 *
 * @author ding.shichen
 */
export const PermissionModeMenu: React.FC<PermissionModeMenuProps> = ({
  value,
  open,
  onOpenChange,
  onValueChange,
  allowedModes,
  disabled = false
}) => {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listboxElRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();
  const normalizedValue = normalizePermissionMode(value);
  const getOptionId = useCallback((idx: number) => `${listboxId}-opt-${idx}`, [listboxId]);

  const isLocked = useCallback(
    (mode: PermissionMode): boolean =>
      Boolean(allowedModes && allowedModes.length > 0 && !allowedModes.includes(mode)),
    [allowedModes]
  );

  const [highlightedIndex, setHighlightedIndex] = useState(-1);

  const closeMenu = useCallback(
    (restoreFocus = false) => {
      onOpenChange(false);
      if (restoreFocus) {
        requestAnimationFrame(() => triggerRef.current?.focus());
      }
    },
    [onOpenChange]
  );

  const commitMode = useCallback(
    (mode: PermissionMode) => {
      if (isLocked(mode)) return;
      onValueChange(mode);
      closeMenu(true);
    },
    [isLocked, onValueChange, closeMenu]
  );

  useEffect(() => {
    if (!open) {
      setHighlightedIndex(-1);
      return;
    }
    const selectedIdx = PERMISSION_MODE_METADATA.findIndex(
      (item) => item.value === normalizedValue && !isLocked(item.value)
    );
    const fallbackIdx = PERMISSION_MODE_METADATA.findIndex((item) => !isLocked(item.value));
    setHighlightedIndex(selectedIdx >= 0 ? selectedIdx : fallbackIdx);
  }, [open, normalizedValue, isLocked]);

  // 菜单打开时支持直接按数字键 1~5 快捷选择对应执行模式（焦点处于输入框或可编辑区时不劫持）
  useEffect(() => {
    if (!open) return;
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableFocusTarget(e.target) || isEditableFocusTarget(document.activeElement)) {
        return;
      }
      if (e.key >= "1" && e.key <= String(PERMISSION_MODE_METADATA.length)) {
        const target = PERMISSION_MODE_METADATA[Number(e.key) - 1];
        if (target && !isLocked(target.value)) {
          e.preventDefault();
          e.stopPropagation();
          commitMode(target.value);
        }
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown, true);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown, true);
  }, [open, isLocked, commitMode]);

  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    const optionEl = listboxElRef.current?.querySelector<HTMLElement>(
      `[data-option-index="${highlightedIndex}"]`
    );
    optionEl?.scrollIntoView?.({ block: "nearest" });
  }, [open, highlightedIndex]);

  const activeDescendantId =
    open && highlightedIndex >= 0 && highlightedIndex < PERMISSION_MODE_METADATA.length
      ? getOptionId(highlightedIndex)
      : undefined;

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        onOpenChange(true);
      }
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlightedIndex((cur) =>
        findNextEnabledIndex(PERMISSION_MODE_METADATA, isLocked, cur, 1)
      );
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlightedIndex((cur) =>
        findNextEnabledIndex(PERMISSION_MODE_METADATA, isLocked, cur < 0 ? 0 : cur, -1)
      );
    } else if (e.key === "Home") {
      e.preventDefault();
      setHighlightedIndex(PERMISSION_MODE_METADATA.findIndex((item) => !isLocked(item.value)));
    } else if (e.key === "End") {
      e.preventDefault();
      for (let i = PERMISSION_MODE_METADATA.length - 1; i >= 0; i -= 1) {
        if (!isLocked(PERMISSION_MODE_METADATA[i]!.value)) {
          setHighlightedIndex(i);
          break;
        }
      }
    } else if (e.key === "Enter" || e.key === " ") {
      const target =
        highlightedIndex >= 0 ? PERMISSION_MODE_METADATA[highlightedIndex] : undefined;
      if (target && !isLocked(target.value)) {
        e.preventDefault();
        commitMode(target.value);
      }
    }
  };

  const currentLocked = isLocked(normalizedValue);
  const triggerLabel = `${formatPermissionModeBilingualLabel(normalizedValue)}${
    currentLocked ? "（策略已锁定）" : ""
  }`;

  const triggerToneClass = useMemo(() => {
    if (normalizedValue === "bypass_permissions") {
      return "bg-status-danger-bg text-danger border border-danger/25 hover:opacity-90";
    }
    if (normalizedValue === "plan") {
      return "bg-accent-soft text-accent hover:opacity-90";
    }
    return "bg-sidebar text-fg-secondary hover:text-fg";
  }, [normalizedValue]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label="执行权限模式"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeDescendantId}
        data-testid="composer-permission-mode-trigger"
        data-select-trigger="true"
        data-value={normalizedValue}
        title="权限模式（Shift+Tab）"
        onClick={(e) => {
          e.stopPropagation();
          if (disabled) return;
          onOpenChange(!open);
        }}
        onKeyDown={handleTriggerKeyDown}
        className={`inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-normal transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-canvas disabled:cursor-not-allowed disabled:opacity-60 ${triggerToneClass}`}
      >
        {normalizedValue === "bypass_permissions" && (
          <ShieldAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
        )}
        <span className="truncate">{triggerLabel}</span>
      </button>

      <FloatingMenuPortal
        open={open}
        anchorRef={triggerRef}
        onClose={closeMenu}
        placement="top-start"
        deps={[normalizedValue, allowedModes]}
      >
        {({ menuRef, style: menuStyle }) => (
          <div
            ref={(node) => {
              (menuRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
              listboxElRef.current = node;
            }}
            id={listboxId}
            role="listbox"
            tabIndex={-1}
            aria-activedescendant={activeDescendantId}
            data-testid="permission-mode-menu"
            aria-label="执行权限模式列表"
            style={menuStyle}
            onClick={(e) => e.stopPropagation()}
            className={`${FLOATING_MENU_SURFACE_CLASS} w-max min-w-52 max-w-[min(320px,calc(100vw-24px))] space-y-0.5 outline-none`}
          >
            {PERMISSION_MODE_METADATA.map((meta, idx) => {
              const locked = isLocked(meta.value);
              const selected = meta.value === normalizedValue;
              const highlighted = idx === highlightedIndex;

              return (
                <button
                  key={meta.value}
                  id={getOptionId(idx)}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-option-index={idx}
                  data-value={meta.value}
                  data-testid={`permission-mode-option-${meta.value}`}
                  data-highlighted={highlighted ? "true" : "false"}
                  disabled={locked}
                  onMouseEnter={() => {
                    if (!locked) setHighlightedIndex(idx);
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    commitMode(meta.value);
                  }}
                  className={`${getFloatingOptionItemClass({
                    disabled: locked,
                    highlighted,
                    selected,
                    tone: meta.dangerous ? "danger" : "default"
                  })} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">
                      {formatPermissionModeBilingualLabel(meta.value)}
                      {locked ? "（策略已锁定）" : ""}
                    </span>
                    <span className="mt-0.5 block truncate text-[10.5px] font-normal text-fg-muted">
                      {meta.description}
                    </span>
                  </span>
                  {selected && !locked && (
                    <Check
                      className={`h-3.5 w-3.5 shrink-0 ${meta.dangerous ? "text-danger" : "text-accent"}`}
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </div>
        )}
      </FloatingMenuPortal>
    </>
  );
};
