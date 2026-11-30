import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import {
  BASE_CONTROL_CLASSES,
  CONTROL_SIZE_CLASSES,
  SURFACE_CLASSES,
  type ControlSize,
  type ControlSurface
} from "./Input.js";
import {
  FLOATING_MENU_DIVIDER_CLASS,
  FLOATING_MENU_GROUP_LABEL_CLASS,
  FLOATING_MENU_SURFACE_CLASS,
  FloatingMenuPortal,
  getFloatingOptionItemClass,
  type FloatingPlacement
} from "./FloatingMenu.js";

export interface SelectOption {
  value: string;
  label: React.ReactNode;
  textLabel?: string;
  disabled?: boolean;
}

export interface SelectOptionGroup {
  label?: string;
  options: SelectOption[];
}

export interface SelectChangeEvent {
  target: {
    value: string;
    name?: string;
    id?: string;
  };
}

export type SelectVariant = "field" | "ghost" | "soft" | "subtle";

export interface SelectProps {
  id?: string;
  name?: string;
  value?: string;
  defaultValue?: string;
  options?: SelectOption[];
  groups?: SelectOptionGroup[];
  children?: React.ReactNode;
  placeholder?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onValueChange?: (value: string) => void;
  onChange?: (event: SelectChangeEvent) => void;
  surface?: ControlSurface;
  controlSize?: ControlSize;
  variant?: SelectVariant;
  fullWidth?: boolean;
  disabled?: boolean;
  placement?: FloatingPlacement;
  alignWidth?: "trigger" | "content";
  hideChevron?: boolean;
  renderTriggerLabel?: (selectedOption: SelectOption | undefined) => React.ReactNode;
  menuAriaLabel?: string;
  menuTestId?: string;
  menuClassName?: string;
  className?: string;
  title?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "data-testid"?: string;
  style?: React.CSSProperties;
}

function extractTextContent(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractTextContent).join("");
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractTextContent(node.props.children);
  }
  return "";
}

function parseChildrenToGroups(children: React.ReactNode): SelectOptionGroup[] {
  const ungrouped: SelectOption[] = [];
  const groups: SelectOptionGroup[] = [];

  const flushUngrouped = () => {
    if (ungrouped.length > 0) {
      groups.push({ options: [...ungrouped] });
      ungrouped.length = 0;
    }
  };

  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    if (child.type === React.Fragment) {
      const fragmentProps = child.props as { children?: React.ReactNode };
      const nested = parseChildrenToGroups(fragmentProps.children);
      for (const g of nested) {
        if (g.label) {
          flushUngrouped();
          groups.push(g);
        } else {
          ungrouped.push(...g.options);
        }
      }
      return;
    }
    if (child.type === "optgroup") {
      const optGroupProps = child.props as React.OptgroupHTMLAttributes<HTMLOptGroupElement> & {
        children?: React.ReactNode;
      };
      flushUngrouped();
      const opts: SelectOption[] = [];
      React.Children.forEach(optGroupProps.children, (optChild) => {
        if (React.isValidElement(optChild) && optChild.type === "option") {
          const optProps = optChild.props as React.OptionHTMLAttributes<HTMLOptionElement>;
          const text = extractTextContent(optProps.children);
          opts.push({
            value: String(optProps.value ?? text),
            label: optProps.children,
            textLabel: text,
            disabled: Boolean(optProps.disabled || optGroupProps.disabled)
          });
        }
      });
      groups.push({ label: optGroupProps.label, options: opts });
      return;
    }
    if (child.type === "option") {
      const optProps = child.props as React.OptionHTMLAttributes<HTMLOptionElement>;
      const text = extractTextContent(optProps.children);
      ungrouped.push({
        value: String(optProps.value ?? text),
        label: optProps.children,
        textLabel: text,
        disabled: Boolean(optProps.disabled)
      });
    }
  });

  flushUngrouped();
  return groups;
}

function findNextEnabledOptionIndex(options: SelectOption[], start: number, step: 1 | -1): number {
  if (options.length === 0) return -1;
  for (let offset = 1; offset <= options.length; offset++) {
    const idx = (start + step * offset + options.length) % options.length;
    if (!options[idx]?.disabled) return idx;
  }
  return -1;
}

/**
 * 通用下拉选择器原语组件：
 * 以统一主题的浮层列表（rounded-2xl + border-strong + bg-elevated + shadow-popover）替代原生 select 弹出层，
 * 支持 options / groups 与 JSX <option> / <optgroup> 声明式写法、键盘导航与受控/非受控模式。
 * @author ding.shichen
 */
export const Select = React.forwardRef<HTMLButtonElement, SelectProps>(
  (
    {
      id,
      name,
      value: controlledValue,
      defaultValue,
      options,
      groups,
      children,
      placeholder,
      open: controlledOpen,
      onOpenChange,
      onValueChange,
      onChange,
      surface = "elevated",
      controlSize = "sm",
      variant = "field",
      fullWidth = false,
      disabled = false,
      placement = "bottom-start",
      alignWidth,
      hideChevron = false,
      renderTriggerLabel,
      menuAriaLabel,
      menuTestId,
      menuClassName = "",
      className = "",
      title,
      "aria-label": ariaLabel,
      "aria-labelledby": ariaLabelledBy,
      "aria-describedby": ariaDescribedBy,
      "data-testid": dataTestId,
      style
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

    const normalizedGroups = useMemo<SelectOptionGroup[]>(() => {
      if (groups && groups.length > 0) return groups;
      if (options && options.length > 0) return [{ options }];
      if (children) return parseChildrenToGroups(children);
      return [];
    }, [groups, options, children]);

    const flatOptions = useMemo(
      () => normalizedGroups.flatMap((g) => g.options),
      [normalizedGroups]
    );

    const isControlled = controlledValue !== undefined;
    const [uncontrolledValue, setUncontrolledValue] = useState<string>(
      () => defaultValue ?? (placeholder ? "" : flatOptions[0]?.value ?? "")
    );
    const currentValue = isControlled ? controlledValue : uncontrolledValue;

    const selectedOption = useMemo(
      () => flatOptions.find((opt) => opt.value === currentValue),
      [flatOptions, currentValue]
    );

    const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
    const isOpenControlled = controlledOpen !== undefined;
    const open = isOpenControlled ? controlledOpen : uncontrolledOpen;
    const setOpen = useCallback(
      (next: boolean | ((prev: boolean) => boolean)) => {
        const resolved = typeof next === "function" ? next(open) : next;
        if (!isOpenControlled) {
          setUncontrolledOpen(resolved);
        }
        onOpenChange?.(resolved);
      },
      [isOpenControlled, open, onOpenChange]
    );
    const [highlightedIndex, setHighlightedIndex] = useState(-1);
    const highlightedIndexRef = useRef(highlightedIndex);
    highlightedIndexRef.current = highlightedIndex;
    const wasOpenRef = useRef(false);
    const prevValueRef = useRef(currentValue);
    const listboxId = useId();

    useEffect(() => {
      if (disabled && open) {
        setOpen(false);
      }
    }, [disabled, open, setOpen]);

    // 仅在菜单关闭时清理高亮，避免关闭态下因父组件重建选项数组引发无意义的被动状态调度
    useEffect(() => {
      if (!open && highlightedIndexRef.current !== -1) {
        setHighlightedIndex(-1);
      }
    }, [open]);

    useEffect(() => {
      if (!open) {
        wasOpenRef.current = false;
        prevValueRef.current = currentValue;
        return;
      }
      const justOpened = !wasOpenRef.current;
      const valueChanged = prevValueRef.current !== currentValue;
      wasOpenRef.current = true;
      prevValueRef.current = currentValue;

      const currentIdx = highlightedIndexRef.current;
      const isCurrentValid =
        currentIdx >= 0 && currentIdx < flatOptions.length && !flatOptions[currentIdx]?.disabled;
      if (!justOpened && !valueChanged && isCurrentValid) {
        return;
      }

      const selectedIdx = flatOptions.findIndex(
        (opt) => opt.value === currentValue && !opt.disabled
      );
      const nextIdx =
        selectedIdx >= 0 ? selectedIdx : flatOptions.findIndex((opt) => !opt.disabled);
      if (currentIdx !== nextIdx) {
        setHighlightedIndex(nextIdx);
      }
    }, [open, flatOptions, currentValue]);

    const closeMenu = useCallback(
      (restoreFocus = false) => {
        setOpen(false);
        if (restoreFocus) {
          requestAnimationFrame(() => internalTriggerRef.current?.focus());
        }
      },
      [setOpen]
    );

    const commitSelection = useCallback(
      (opt: SelectOption) => {
        if (opt.disabled) return;
        if (!isControlled) {
          setUncontrolledValue(opt.value);
        }
        onValueChange?.(opt.value);
        onChange?.({
          target: {
            value: opt.value,
            name,
            id
          }
        });
        closeMenu(true);
      },
      [isControlled, onValueChange, onChange, name, id, closeMenu]
    );

    const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (disabled) return;
      if (!open) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          setOpen(true);
        }
        return;
      }

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightedIndex((cur) => findNextEnabledOptionIndex(flatOptions, cur, 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightedIndex((cur) =>
          findNextEnabledOptionIndex(flatOptions, cur < 0 ? 0 : cur, -1)
        );
      } else if (e.key === "Home") {
        e.preventDefault();
        setHighlightedIndex(flatOptions.findIndex((opt) => !opt.disabled));
      } else if (e.key === "End") {
        e.preventDefault();
        for (let i = flatOptions.length - 1; i >= 0; i--) {
          if (!flatOptions[i]?.disabled) {
            setHighlightedIndex(i);
            break;
          }
        }
      } else if (e.key === "Enter" || e.key === " ") {
        const target = highlightedIndex >= 0 ? flatOptions[highlightedIndex] : undefined;
        if (target && !target.disabled) {
          e.preventDefault();
          commitSelection(target);
        }
      }
    };

    const resolvedAlignWidth =
      alignWidth ?? (variant === "field" ? "trigger" : "content");

    const triggerDisplay = renderTriggerLabel
      ? renderTriggerLabel(selectedOption)
      : selectedOption
        ? selectedOption.label
        : placeholder ?? "";

    const isPlaceholderVisible = !renderTriggerLabel && !selectedOption && Boolean(placeholder);

    const variantClasses =
      variant === "field"
        ? `${BASE_CONTROL_CLASSES} ${SURFACE_CLASSES[surface]} ${CONTROL_SIZE_CLASSES[controlSize]} hover:bg-hover/60`
        : variant === "soft"
          ? "rounded-md bg-accent-soft px-1.5 py-0.5 text-accent outline-none transition hover:opacity-90"
          : variant === "subtle"
            ? "rounded-md bg-sidebar px-1.5 py-0.5 text-fg-secondary outline-none transition hover:text-fg"
            : "rounded-md bg-transparent px-1.5 py-0.5 text-fg-secondary outline-none transition hover:bg-hover hover:text-fg";

    return (
      <>
        {name && <input type="hidden" name={name} value={currentValue} />}
        <button
          ref={setTriggerRef}
          id={id}
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={ariaDescribedBy}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          data-testid={dataTestId}
          data-select-trigger="true"
          data-value={currentValue}
          title={title}
          style={style}
          onClick={(e) => {
            e.stopPropagation();
            if (disabled) return;
            setOpen((prev) => !prev);
          }}
          onKeyDown={handleTriggerKeyDown}
          className={`${fullWidth ? "w-full " : ""}inline-flex min-w-0 items-center justify-between gap-1.5 cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 ${variantClasses} ${className}`.trim()}
        >
          <span
            className={`min-w-0 flex-1 truncate text-left ${
              isPlaceholderVisible ? "text-fg-muted" : ""
            }`.trim()}
          >
            {triggerDisplay}
          </span>
          {!hideChevron && (
            <ChevronDown
              aria-hidden="true"
              className={`h-3.5 w-3.5 shrink-0 text-fg-muted transition-transform ${
                open ? "rotate-180" : ""
              }`}
            />
          )}
        </button>

        <FloatingMenuPortal
          open={open}
          anchorRef={internalTriggerRef}
          onClose={closeMenu}
          placement={placement}
          matchTriggerWidth={resolvedAlignWidth === "trigger"}
          minWidthFloor={144}
          deps={[normalizedGroups, menuClassName]}
        >
          {({ menuRef, style: menuStyle }) => (
            <div
              ref={menuRef}
              id={listboxId}
              role="listbox"
              data-testid={menuTestId}
              aria-label={menuAriaLabel ?? (ariaLabel ? `${ariaLabel}列表` : "选项列表")}
              style={menuStyle}
              onClick={(e) => e.stopPropagation()}
              className={`${FLOATING_MENU_SURFACE_CLASS} ${
                resolvedAlignWidth === "content" ? "w-max min-w-44 max-w-72" : ""
              } ${menuClassName}`.trim()}
            >
              {flatOptions.length === 0 ? (
                <div className="px-2.5 py-2 text-[11px] text-fg-muted">暂无可选项</div>
              ) : (
                normalizedGroups.map((group, gi) => {
                  const groupOffset = normalizedGroups
                    .slice(0, gi)
                    .reduce((sum, g) => sum + g.options.length, 0);
                  return (
                    <div key={group.label ?? `group-${gi}`}>
                      {gi > 0 && <div className={FLOATING_MENU_DIVIDER_CLASS} />}
                      {group.label && (
                        <div className={FLOATING_MENU_GROUP_LABEL_CLASS}>{group.label}</div>
                      )}
                      <div className="space-y-0.5">
                        {group.options.map((opt, oi) => {
                          const flatIdx = groupOffset + oi;
                          const selected = opt.value === currentValue;
                          const highlighted = flatIdx === highlightedIndex;
                          const textTitle =
                            opt.textLabel ??
                            (typeof opt.label === "string" ? opt.label : undefined);
                          return (
                            <button
                              key={`${gi}-${opt.value}`}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              data-value={opt.value}
                              data-highlighted={highlighted ? "true" : "false"}
                              disabled={opt.disabled}
                              title={textTitle}
                              onMouseEnter={() => {
                                if (!opt.disabled) setHighlightedIndex(flatIdx);
                              }}
                              onClick={(e) => {
                                e.stopPropagation();
                                commitSelection(opt);
                              }}
                              className={getFloatingOptionItemClass({
                                disabled: opt.disabled,
                                highlighted,
                                selected
                              })}
                            >
                              <span className="min-w-0 truncate">{opt.label}</span>
                              {selected && !opt.disabled && (
                                <Check className="h-3.5 w-3.5 shrink-0 text-accent" />
                              )}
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

Select.displayName = "Select";
