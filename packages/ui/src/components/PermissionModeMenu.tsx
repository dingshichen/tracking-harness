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
  FloatingMenuPortal
} from "../primitives/FloatingMenu.js";
import { formatPermissionModeLabel } from "../utils/labels.js";

export interface PermissionModeMenuProps {
  value: PermissionMode | string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onValueChange: (mode: PermissionMode) => void;
  allowedModes?: readonly PermissionMode[] | null;
  disabled?: boolean;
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
 * 对齐 Claude Desktop 的五档执行权限模式富下拉选择器：
 * 展示分组标题「模式」、各模式简体中文名与副标题说明、「推荐」徽标、选中对勾以及右侧 1~5 数字快选提示。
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
  const listboxId = useId();
  const normalizedValue = normalizePermissionMode(value);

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

  // 菜单打开时支持直接按数字键 1~5 快捷选择对应执行模式
  useEffect(() => {
    if (!open) return;
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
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
  const triggerLabel = `${formatPermissionModeLabel(normalizedValue)}${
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
        data-testid="composer-permission-mode-trigger"
        data-select-trigger="true"
        data-value={normalizedValue}
        title="切换执行模式（Shift+Tab）"
        onClick={(e) => {
          e.stopPropagation();
          if (disabled) return;
          onOpenChange(!open);
        }}
        onKeyDown={handleTriggerKeyDown}
        className={`inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-normal outline-none transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 ${triggerToneClass}`}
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
        matchTriggerWidth={false}
        minWidthFloor={276}
        deps={[normalizedValue, allowedModes]}
      >
        {({ menuRef, style: menuStyle }) => (
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            data-testid="permission-mode-menu"
            aria-label="执行权限模式列表"
            style={menuStyle}
            onClick={(e) => e.stopPropagation()}
            className={`${FLOATING_MENU_SURFACE_CLASS} w-[288px] max-w-[calc(100vw-24px)] p-1.5`}
          >
            <div className="px-2.5 pb-1.5 pt-1 text-[11px] font-medium text-fg-muted">
              模式
            </div>
            <div className="space-y-0.5">
              {PERMISSION_MODE_METADATA.map((meta, idx) => {
                const locked = isLocked(meta.value);
                const selected = meta.value === normalizedValue;
                const highlighted = idx === highlightedIndex;
                const itemLabel = `${meta.label}${locked ? "（策略已锁定）" : ""}`;

                return (
                  <button
                    key={meta.value}
                    type="button"
                    role="option"
                    aria-selected={selected}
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
                    className={`flex w-full items-center justify-between gap-3 rounded-xl px-2.5 py-2 text-left transition ${
                      locked
                        ? "cursor-not-allowed opacity-45 text-fg-muted"
                        : highlighted
                          ? "bg-hover text-fg cursor-pointer"
                          : selected
                            ? "bg-hover/70 text-fg cursor-pointer"
                            : "text-fg hover:bg-hover cursor-pointer"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`text-[13px] font-medium leading-tight ${
                            meta.dangerous && !locked ? "text-danger" : ""
                          }`}
                        >
                          {itemLabel}
                        </span>
                        {meta.recommended && !locked && (
                          <span
                            data-testid="permission-mode-recommended-badge"
                            className="rounded-full bg-sidebar border border-subtle px-1.5 py-0.5 text-[10px] font-medium leading-none text-fg-secondary"
                          >
                            推荐
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] leading-snug text-fg-muted">
                        {meta.description}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2 self-center">
                      {selected && !locked && (
                        <Check
                          className={`h-3.5 w-3.5 shrink-0 ${
                            meta.dangerous ? "text-danger" : "text-accent"
                          }`}
                          aria-hidden="true"
                        />
                      )}
                      <span
                        aria-hidden="true"
                        className="w-3 text-right text-[11px] tabular-nums text-fg-muted"
                      >
                        {meta.shortcutKey}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </FloatingMenuPortal>
    </>
  );
};
