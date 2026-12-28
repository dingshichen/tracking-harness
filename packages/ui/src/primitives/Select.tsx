import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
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
  FLOATING_MENU_SURFACE_BASE_CLASS,
  FLOATING_MENU_SURFACE_CLASS,
  FloatingMenuPortal,
  getFloatingOptionItemClass,
  type FloatingPlacement
} from "./FloatingMenu.js";
import {
  computeAdaptiveSelectLayout,
  computeSelectAvailableSpace,
  findAdjacentColumnOptionIndex,
  type AdaptiveSelectGroupSegment
} from "./select-layout.js";

export interface SelectOption {
  value: string;
  label: React.ReactNode;
  triggerLabel?: React.ReactNode;
  textLabel?: string;
  searchKeywords?: string;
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

export type SelectMenuLayout = "scroll" | "adaptive";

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
  menuLayout?: SelectMenuLayout;
  hideChevron?: boolean;
  renderTriggerLabel?: (selectedOption: SelectOption | undefined) => React.ReactNode;
  searchable?: boolean;
  searchPlaceholder?: string;
  searchEmptyText?: string;
  searchAriaLabel?: string;
  filterOption?: (option: SelectOption, query: string) => boolean;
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
      menuLayout = "scroll",
      hideChevron = false,
      renderTriggerLabel,
      searchable = false,
      searchPlaceholder = "搜索...",
      searchEmptyText = "无匹配选项",
      searchAriaLabel = "搜索选项",
      filterOption,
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

    const [searchQuery, setSearchQuery] = useState("");
    const searchInputRef = useRef<HTMLInputElement | null>(null);

    const visibleGroups = useMemo<SelectOptionGroup[]>(() => {
      if (!searchable) return normalizedGroups;
      const trimmed = searchQuery.trim();
      if (!trimmed) return normalizedGroups;
      const kw = trimmed.toLowerCase();
      return normalizedGroups
        .map((group) => ({
          ...group,
          options: group.options.filter((opt) => {
            if (filterOption) return filterOption(opt, trimmed);
            const text = opt.textLabel ?? extractTextContent(opt.label);
            const haystack = `${text} ${opt.value} ${opt.searchKeywords ?? ""}`.toLowerCase();
            return haystack.includes(kw);
          })
        }))
        .filter((group) => group.options.length > 0);
    }, [searchable, normalizedGroups, searchQuery, filterOption]);

    const visibleFlatOptions = useMemo(
      () => visibleGroups.flatMap((g) => g.options),
      [visibleGroups]
    );

    const visibleStructureKey = useMemo(
      () =>
        visibleGroups
          .map((g) => `${g.label ?? ""}:${g.options.map((o) => o.value).join("\u001f")}`)
          .join("\u001e"),
      [visibleGroups]
    );

    const isAdaptive = menuLayout === "adaptive";
    const [viewportTick, setViewportTick] = useState(0);
    const [extraColumns, setExtraColumns] = useState(0);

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
    const prevQueryRef = useRef(searchQuery);
    const listboxId = useId();
    const listboxElRef = useRef<HTMLDivElement | null>(null);
    const getOptionId = useCallback(
      (index: number) => `${listboxId}-opt-${index}`,
      [listboxId]
    );
    const activeDescendantId =
      open && highlightedIndex >= 0 && highlightedIndex < visibleFlatOptions.length
        ? getOptionId(highlightedIndex)
        : undefined;

    useEffect(() => {
      if (disabled && open) {
        setOpen(false);
      }
    }, [disabled, open, setOpen]);

    // 仅在菜单关闭时清理高亮与本地搜索词，避免关闭态下因父组件重建选项数组引发无意义的被动状态调度
    useEffect(() => {
      if (!open) {
        if (highlightedIndexRef.current !== -1) {
          setHighlightedIndex(-1);
        }
        if (searchQuery) {
          setSearchQuery("");
        }
      }
    }, [open, searchQuery]);

    useEffect(() => {
      if (!open || !searchable) return;
      const rafId = requestAnimationFrame(() => {
        searchInputRef.current?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(rafId);
    }, [open, searchable]);

    useEffect(() => {
      if (!open) {
        wasOpenRef.current = false;
        prevValueRef.current = currentValue;
        prevQueryRef.current = searchQuery;
        return;
      }
      const justOpened = !wasOpenRef.current;
      const valueChanged = prevValueRef.current !== currentValue;
      const queryChanged = prevQueryRef.current !== searchQuery;
      wasOpenRef.current = true;
      prevValueRef.current = currentValue;
      prevQueryRef.current = searchQuery;

      const currentIdx = highlightedIndexRef.current;
      const isCurrentValid =
        currentIdx >= 0 &&
        currentIdx < visibleFlatOptions.length &&
        !visibleFlatOptions[currentIdx]?.disabled;
      if (!justOpened && !valueChanged && !queryChanged && isCurrentValid) {
        return;
      }

      const selectedIdx = visibleFlatOptions.findIndex(
        (opt) => opt.value === currentValue && !opt.disabled
      );
      const nextIdx =
        selectedIdx >= 0 ? selectedIdx : visibleFlatOptions.findIndex((opt) => !opt.disabled);
      if (currentIdx !== nextIdx) {
        setHighlightedIndex(nextIdx);
      }
    }, [open, visibleFlatOptions, currentValue, searchQuery]);

    useEffect(() => {
      if (!open || !isAdaptive) return;
      const onResize = () => setViewportTick((t) => t + 1);
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    }, [open, isAdaptive]);

    useEffect(() => {
      if (!isAdaptive) return;
      setExtraColumns((cur) => (cur === 0 ? cur : 0));
    }, [isAdaptive, open, visibleStructureKey, viewportTick]);

    const availableSpace = useMemo(() => {
      if (!isAdaptive || !open) {
        return { availableHeight: 720, availableWidth: 1024 };
      }
      const anchorRect = internalTriggerRef.current?.getBoundingClientRect() ?? null;
      const vpWidth = typeof window !== "undefined" ? window.innerWidth : 1024;
      const vpHeight = typeof window !== "undefined" ? window.innerHeight : 768;
      return computeSelectAvailableSpace(
        anchorRect,
        { width: vpWidth, height: vpHeight },
        {
          placement,
          reservedVerticalPx: searchable ? 44 : 0
        }
      );
      // viewportTick 与 visibleStructureKey 用于在窗口缩放或列表变动时重算可用空间
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isAdaptive, open, placement, searchable, viewportTick, visibleStructureKey]);

    const adaptiveLayout = useMemo(() => {
      if (!isAdaptive) return null;
      return computeAdaptiveSelectLayout(
        visibleGroups,
        availableSpace.availableHeight,
        availableSpace.availableWidth,
        extraColumns
      );
    }, [
      isAdaptive,
      visibleGroups,
      availableSpace.availableHeight,
      availableSpace.availableWidth,
      extraColumns
    ]);

    const adaptiveColumnCount = adaptiveLayout?.columnCount ?? 1;

    useLayoutEffect(() => {
      if (!open || !isAdaptive || !adaptiveLayout) return;
      if (adaptiveLayout.columnCount >= adaptiveLayout.maxColumns) return;
      const el = listboxElRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.height > 0 && rect.height > availableSpace.availableHeight + 2) {
        setExtraColumns((cur) => cur + 1);
      }
    }, [open, isAdaptive, adaptiveLayout, availableSpace.availableHeight]);

    useEffect(() => {
      if (!open || highlightedIndex < 0 || isAdaptive) return;
      const optionEl = listboxElRef.current?.querySelector<HTMLElement>(
        `[data-option-index="${highlightedIndex}"]`
      );
      optionEl?.scrollIntoView?.({ block: "nearest" });
    }, [open, highlightedIndex, visibleFlatOptions.length, isAdaptive]);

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
      (opt: SelectOption, restoreFocus = false) => {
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
        closeMenu(restoreFocus);
      },
      [isControlled, onValueChange, onChange, name, id, closeMenu]
    );

    const handleListNavigationKeyDown = (
      e: React.KeyboardEvent<HTMLElement>,
      allowSpaceSelect: boolean
    ) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightedIndex((cur) => findNextEnabledOptionIndex(visibleFlatOptions, cur, 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightedIndex((cur) =>
          findNextEnabledOptionIndex(visibleFlatOptions, cur < 0 ? 0 : cur, -1)
        );
      } else if (
        isAdaptive &&
        adaptiveLayout &&
        adaptiveLayout.columnCount > 1 &&
        (e.key === "ArrowRight" || e.key === "ArrowLeft")
      ) {
        e.preventDefault();
        const dir = e.key === "ArrowRight" ? 1 : -1;
        setHighlightedIndex((cur) =>
          findAdjacentColumnOptionIndex(
            adaptiveLayout.columns,
            cur,
            dir,
            (opt) => Boolean(opt.disabled)
          )
        );
      } else if (e.key === "Home") {
        e.preventDefault();
        setHighlightedIndex(visibleFlatOptions.findIndex((opt) => !opt.disabled));
      } else if (e.key === "End") {
        e.preventDefault();
        for (let i = visibleFlatOptions.length - 1; i >= 0; i--) {
          if (!visibleFlatOptions[i]?.disabled) {
            setHighlightedIndex(i);
            break;
          }
        }
      } else if (e.key === "Enter" || (allowSpaceSelect && e.key === " ")) {
        const target = highlightedIndex >= 0 ? visibleFlatOptions[highlightedIndex] : undefined;
        if (target && !target.disabled) {
          e.preventDefault();
          commitSelection(target, true);
        }
      }
    };

    const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (disabled) return;
      if (!open) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          setOpen(true);
        }
        return;
      }

      handleListNavigationKeyDown(e, true);
    };

    const handleListboxKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (disabled || !open) return;
      if (searchInputRef.current && e.target === searchInputRef.current) return;
      handleListNavigationKeyDown(e, true);
    };

    const handleSearchInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightedIndex((cur) => findNextEnabledOptionIndex(visibleFlatOptions, cur, 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightedIndex((cur) =>
          findNextEnabledOptionIndex(visibleFlatOptions, cur < 0 ? 0 : cur, -1)
        );
      } else if (e.key === "Enter") {
        const target = highlightedIndex >= 0 ? visibleFlatOptions[highlightedIndex] : undefined;
        if (target && !target.disabled) {
          e.preventDefault();
          commitSelection(target, true);
        }
      }
    };

    const resolvedAlignWidth =
      alignWidth ?? (variant === "field" ? "trigger" : "content");

    const triggerDisplay = renderTriggerLabel
      ? renderTriggerLabel(selectedOption)
      : selectedOption
        ? selectedOption.triggerLabel ?? selectedOption.label
        : placeholder ?? "";

    const isPlaceholderVisible = !renderTriggerLabel && !selectedOption && Boolean(placeholder);

    const variantClasses =
      variant === "field"
        ? `${BASE_CONTROL_CLASSES} ${SURFACE_CLASSES[surface]} ${CONTROL_SIZE_CLASSES[controlSize]} hover:bg-hover/60`
        : variant === "soft"
          ? "rounded-md bg-accent-soft px-1.5 py-0.5 text-accent outline-none transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
          : variant === "subtle"
            ? "rounded-md bg-sidebar px-1.5 py-0.5 text-fg-secondary outline-none transition hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
            : "rounded-md bg-transparent px-1.5 py-0.5 text-fg-secondary outline-none transition hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70";

    const surfaceClass = isAdaptive
      ? `${FLOATING_MENU_SURFACE_BASE_CLASS} overflow-visible`
      : FLOATING_MENU_SURFACE_CLASS;
    const contentWidthClass =
      resolvedAlignWidth === "content"
        ? isAdaptive && adaptiveColumnCount > 1
          ? "w-max"
          : "w-max min-w-44 max-w-72"
        : "";

    const renderOptionButton = (opt: SelectOption, flatIdx: number, keyPrefix: string) => {
      const selected = opt.value === currentValue;
      const highlighted = flatIdx === highlightedIndex;
      const textTitle =
        opt.textLabel ?? (typeof opt.label === "string" ? opt.label : undefined);
      return (
        <button
          key={`${keyPrefix}-${opt.value}`}
          id={getOptionId(flatIdx)}
          type="button"
          role="option"
          aria-selected={selected}
          data-option-index={flatIdx}
          data-value={opt.value}
          data-highlighted={highlighted ? "true" : "false"}
          disabled={opt.disabled}
          title={textTitle}
          onMouseEnter={() => {
            if (!opt.disabled) setHighlightedIndex(flatIdx);
          }}
          onClick={(e) => {
            e.stopPropagation();
            commitSelection(opt, false);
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
    };

    const renderAdaptiveSegments = (
      segments: readonly AdaptiveSelectGroupSegment<SelectOption>[],
      prefix: string
    ) =>
      segments.map((segment, si) => (
        <div key={`${prefix}-${segment.key}`}>
          {si > 0 && <div className={FLOATING_MENU_DIVIDER_CLASS} />}
          {segment.label && (
            <div className={FLOATING_MENU_GROUP_LABEL_CLASS}>
              {segment.isContinuation ? `${segment.label}（续）` : segment.label}
            </div>
          )}
          <div className="space-y-0.5">
            {segment.items.map(({ option, flatIndex }) =>
              renderOptionButton(option, flatIndex, `${prefix}-${si}`)
            )}
          </div>
        </div>
      ));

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
          aria-activedescendant={activeDescendantId}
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
          unboundedHeight={isAdaptive}
          deps={[visibleGroups, searchQuery, menuClassName, adaptiveColumnCount]}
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
              data-testid={menuTestId}
              data-menu-layout={menuLayout}
              data-menu-columns={isAdaptive ? String(adaptiveColumnCount) : undefined}
              aria-label={menuAriaLabel ?? (ariaLabel ? `${ariaLabel}列表` : "选项列表")}
              style={menuStyle}
              onKeyDown={handleListboxKeyDown}
              onClick={(e) => e.stopPropagation()}
              className={`${surfaceClass} outline-none ${contentWidthClass} ${menuClassName}`.trim()}
            >
              {searchable && (
                <div className="sticky top-0 z-10 mb-1 border-b border-subtle bg-elevated px-1 pb-1.5 pt-0.5">
                  <div className="flex items-center gap-1.5 rounded-xl border border-strong bg-composer px-2.5 py-1.5">
                    <Search className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
                    <input
                      ref={searchInputRef}
                      type="text"
                      aria-label={searchAriaLabel}
                      aria-activedescendant={activeDescendantId}
                      placeholder={searchPlaceholder}
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onKeyDown={handleSearchInputKeyDown}
                      onClick={(e) => e.stopPropagation()}
                      className="min-w-0 flex-1 bg-transparent text-xs text-fg outline-none placeholder:text-fg-muted"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        aria-label="清空搜索"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSearchQuery("");
                          searchInputRef.current?.focus();
                        }}
                        className="rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {visibleFlatOptions.length === 0 ? (
                <div className="px-2.5 py-2 text-[11px] text-fg-muted">
                  {searchable && searchQuery.trim() ? searchEmptyText : "暂无可选项"}
                </div>
              ) : isAdaptive && adaptiveLayout ? (
                adaptiveLayout.columnCount > 1 ? (
                  <div className="flex items-start gap-1.5">
                    {adaptiveLayout.columns.map((columnSegments, colIdx) => (
                      <div
                        key={`col-${colIdx}`}
                        data-menu-column={colIdx}
                        className={`min-w-44 max-w-60 flex-1 ${
                          colIdx > 0 ? "border-l border-subtle pl-1.5" : ""
                        }`.trim()}
                      >
                        {renderAdaptiveSegments(columnSegments, `col-${colIdx}`)}
                      </div>
                    ))}
                  </div>
                ) : (
                  renderAdaptiveSegments(adaptiveLayout.columns[0] ?? [], "single")
                )
              ) : (
                visibleGroups.map((group, gi) => {
                  const groupOffset = visibleGroups
                    .slice(0, gi)
                    .reduce((sum, g) => sum + g.options.length, 0);
                  return (
                    <div key={group.label ?? `group-${gi}`}>
                      {gi > 0 && <div className={FLOATING_MENU_DIVIDER_CLASS} />}
                      {group.label && (
                        <div className={FLOATING_MENU_GROUP_LABEL_CLASS}>{group.label}</div>
                      )}
                      <div className="space-y-0.5">
                        {group.options.map((opt, oi) =>
                          renderOptionButton(opt, groupOffset + oi, String(gi))
                        )}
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
