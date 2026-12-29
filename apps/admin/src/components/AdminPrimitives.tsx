import React, { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, ChevronLeft, ChevronRight, X } from "lucide-react";
import { formatContextWindowTokens, formatUsdAmount } from "@tracking-harness/protocol";
import { Badge, Button, Card } from "@tracking-harness/ui/primitives";

/**
 * 中控管理后台通用展示原语与格式化工具函数。
 * @author ding.shichen
 */
export const PanelCard: React.FC<{
  title?: string;
  subtitle?: string;
  header?: React.ReactNode;
  headerNoMargin?: boolean;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  "data-testid"?: string;
}> = ({
  title,
  subtitle,
  header,
  headerNoMargin = false,
  actions,
  children,
  className = "",
  "data-testid": dataTestId
}) => (
  <Card as="section" variant="elevated" padding="md" data-testid={dataTestId} className={className}>
    {(title || header || actions) && (
      <div
        className={`${
          headerNoMargin ? "" : "mb-3 "
        }flex flex-wrap items-center justify-between gap-2`.trim()}
      >
        <div className="min-w-0 flex-1">
          {header ?? (
            <>
              {title && <h2 className="text-sm font-semibold">{title}</h2>}
              {subtitle && (
                <p className="mt-0.5 text-xs text-fg-secondary">
                  {subtitle}
                </p>
              )}
            </>
          )}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
    )}
    {children}
  </Card>
);

/**
 * 中控台通用浮动模态框容器：支持 Esc（冒泡阶段，与下拉浮层隔离）、遮罩点击关闭与独立垂直滚动主体。
 * @author ding.shichen
 */
export const AdminModal: React.FC<{
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
  maxWidthClass?: string;
  "data-testid"?: string;
}> = ({
  open,
  title,
  subtitle,
  onClose,
  children,
  maxWidthClass = "max-w-xl",
  "data-testid": dataTestId
}) => {
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  if (!open) return null;

  const dialog = (
    <div
      data-modal-backdrop="true"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={dataTestId}
        className={`flex max-h-[85vh] w-full ${maxWidthClass} flex-col overflow-hidden rounded-2xl border border-strong bg-elevated text-fg shadow-popover`}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-subtle px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-sm font-semibold">
              {title}
            </h2>
            {subtitle && (
              <p className="mt-0.5 text-[11px] text-fg-secondary">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            aria-label="关闭弹窗"
            onClick={onClose}
            className="shrink-0 rounded-lg p-1 text-fg-muted transition hover:bg-hover hover:text-fg"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="slim-scroll flex-1 overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
};

export const StatCard: React.FC<{
  label: string;
  value: string | number;
  hint?: string;
  tone?: "default" | "accent" | "success" | "warn" | "danger";
  className?: string;
  onClick?: () => void;
  testId?: string;
  "data-testid"?: string;
}> = ({
  label,
  value,
  hint,
  tone = "default",
  className = "",
  onClick,
  testId,
  "data-testid": dataTestId
}) => {
  const resolvedTestId = dataTestId ?? testId;
  const colorMap: Record<NonNullable<typeof tone>, string> = {
    default: "text-fg",
    accent: "text-status-accent-fg",
    success: "text-status-success-fg",
    warn: "text-status-warn-fg",
    danger: "text-danger"
  };

  if (onClick) {
    return (
      <button
        type="button"
        data-testid={resolvedTestId}
        onClick={onClick}
        className={`group flex h-full w-full flex-col justify-between rounded-2xl border border-subtle bg-elevated p-4 text-left transition hover:border-border-strong hover:bg-hover/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 cursor-pointer ${className}`}
      >
        <div className="w-full">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-fg-secondary">
            <span className="truncate">{label}</span>
            <ArrowUpRight
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-fg-muted transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-accent"
            />
          </div>
          <div
            className={`font-ui mt-1.5 text-2xl font-semibold tracking-tight tabular-nums ${colorMap[tone]}`}
          >
            {value}
          </div>
        </div>
        {hint ? (
          <div className="mt-1 truncate text-[11px] leading-4 text-fg-muted" title={hint}>
            {hint}
          </div>
        ) : (
          <div className="mt-1 h-4" aria-hidden="true" />
        )}
      </button>
    );
  }

  return (
    <Card
      variant="elevated"
      padding="md"
      className={`flex h-full flex-col justify-between ${className}`}
      data-testid={resolvedTestId}
    >
      <div>
        <div className="text-xs font-medium text-fg-secondary">
          {label}
        </div>
        <div
          className={`font-ui mt-1.5 text-2xl font-semibold tracking-tight tabular-nums ${colorMap[tone]}`}
        >
          {value}
        </div>
      </div>
      {hint ? (
        <div className="mt-1 truncate text-[11px] leading-4 text-fg-muted" title={hint}>
          {hint}
        </div>
      ) : (
        <div className="mt-1 h-4" aria-hidden="true" />
      )}
    </Card>
  );
};

export interface SegmentedControlOption<T extends string> {
  value: T;
  label: React.ReactNode;
  testId?: string;
  disabled?: boolean;
}

/**
 * 中控台统一分段控制器：用于时间区间切换、视角切换等单选分组。
 * @author ding.shichen
 */
export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  size = "sm",
  ariaLabel,
  className = "",
  testId
}: {
  value: T;
  options: Array<SegmentedControlOption<T>>;
  onChange: (next: T) => void;
  size?: "xs" | "sm";
  ariaLabel?: string;
  className?: string;
  testId?: string;
}) {
  const sizeClass = size === "xs" ? "px-2.5 py-1 text-[11px]" : "px-3 py-1 text-xs";
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-testid={testId}
      className={`inline-flex items-center rounded-xl border border-subtle bg-sidebar p-0.5 ${className}`.trim()}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            disabled={opt.disabled}
            aria-pressed={active}
            data-testid={opt.testId}
            data-active={active ? "true" : "false"}
            onClick={() => {
              if (!opt.disabled && !active) {
                onChange(opt.value);
              }
            }}
            className={`inline-flex items-center justify-center gap-1 rounded-[10px] whitespace-nowrap transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ${sizeClass} ${
              active
                ? "bg-elevated font-medium text-fg shadow-sm"
                : "text-fg-secondary hover:text-fg"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export const StatusBadge: React.FC<{
  tone: "neutral" | "success" | "warn" | "danger" | "accent";
  label: string;
}> = ({ tone, label }) => (
  <Badge data-status-tone={tone} tone={tone} size="sm" mono>
    {label}
  </Badge>
);

export function formatTokens(n: number | null | undefined): string {
  if (n === null || n === undefined) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/**
 * 格式化模型上下文窗口或最大输出 Token（>= 1,000,000 显示 1M / 1.5M，>= 1,000 显示 200K）。
 * @author ding.shichen
 */
export function formatContextWindow(tokens: number | null | undefined): string {
  return formatContextWindowTokens(tokens);
}

export function formatUsd(n: number | null | undefined): string {
  return formatUsdAmount(n);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleString("zh-CN");
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 行级并发操作防重锁 Hook：同步 ref 防重入守卫配合 React 渲染禁用态，避免双击触发重复请求。
 * @author ding.shichen
 */
export function useBusyGuard() {
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());
  const activeRef = useRef<Set<string>>(new Set());

  const run = async <T,>(key: string, task: () => Promise<T>): Promise<T | undefined> => {
    if (activeRef.current.has(key)) return undefined;
    activeRef.current.add(key);
    setBusyKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    try {
      return await task();
    } finally {
      activeRef.current.delete(key);
      setBusyKeys((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const isBusy = (key: string) => busyKeys.has(key);
  const isKeyBusyLive = (key: string) => activeRef.current.has(key);
  const hasAnyBusyLive = () => activeRef.current.size > 0;
  return { isBusy, isKeyBusyLive, hasAnyBusyLive, run };
}

/**
 * 高危操作行内两步确认控件：点击初始按钮后展开确认与取消按钮，统一处理 aria-label、busy 禁用与视觉样式。
 * @author ding.shichen
 */
export const InlineConfirmAction: React.FC<{
  confirming: boolean;
  busy?: boolean;
  disabled?: boolean;
  triggerVariant?: "danger" | "secondary";
  triggerLabel?: string;
  triggerAriaLabel: string;
  triggerIcon?: React.ReactNode;
  triggerClassName?: string;
  confirmLabel: string;
  confirmAriaLabel: string;
  confirmIcon?: React.ReactNode;
  testId?: string;
  triggerTestId?: string;
  onRequestConfirm: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({
  confirming,
  busy = false,
  disabled = false,
  triggerVariant = "danger",
  triggerLabel,
  triggerAriaLabel,
  triggerIcon,
  triggerClassName,
  confirmLabel,
  confirmAriaLabel,
  confirmIcon,
  testId,
  triggerTestId,
  onRequestConfirm,
  onConfirm,
  onCancel
}) => {
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    if (!confirming || busy) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCancelRef.current();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [confirming, busy]);

  if (confirming) {
    return (
      <div className="flex items-center gap-1 whitespace-nowrap" data-testid={testId}>
        <Button
          variant="dangerSolid"
          size="xs"
          disabled={busy}
          aria-label={confirmAriaLabel}
          onClick={onConfirm}
          className="gap-1 whitespace-nowrap"
        >
          {confirmIcon}
          <span>{confirmLabel}</span>
        </Button>
        <Button
          variant="secondary"
          size="xs"
          disabled={busy}
          onClick={onCancel}
          className="whitespace-nowrap font-normal"
        >
          取消
        </Button>
      </div>
    );
  }

  return (
    <Button
      variant={triggerVariant}
      size="xs"
      disabled={busy || disabled}
      data-testid={triggerTestId}
      aria-label={triggerAriaLabel}
      onClick={onRequestConfirm}
      className={
        triggerClassName ??
        "gap-1 whitespace-nowrap font-normal"
      }
    >
      {triggerIcon}
      {triggerLabel && <span>{triggerLabel}</span>}
    </Button>
  );
};

/**
 * 格式化服务端分页列表标题：有命中总数且大于 0 时展示「共 N 条」，0 条或未知总数时不将数量写入标题。
 * @author ding.shichen
 */
export function formatPaginatedTitle(baseTitle: string, total: number | null | undefined): string {
  if (typeof total === "number" && Number.isFinite(total) && total > 0) {
    return `${baseTitle} · 共 ${total} 条`;
  }
  return baseTitle;
}

/**
 * 统一解析服务端分页响应（同时兼容单测中直接返回数组或未提供 total 的存量 Mock）。
 * @author ding.shichen
 */
export function normalizePaginatedResult<T>(
  res: { items?: T[]; total?: number } | T[] | null | undefined
): { items: T[]; total: number | null } {
  if (Array.isArray(res)) {
    return { items: res, total: null };
  }
  const items = Array.isArray(res?.items) ? res.items : [];
  const total =
    typeof res?.total === "number" && Number.isFinite(res.total) ? res.total : null;
  return { items, total };
}

/**
 * 服务端分页列表统一空结果提示：区分「初始零数据」与「筛选无命中（支持一键重置筛选）」。
 * @author ding.shichen
 */
export const TableEmptyState: React.FC<{
  testId?: string;
  isFiltered?: boolean;
  emptyMessage?: string;
  filteredMessage?: string;
  onResetFilters?: () => void;
  resetLabel?: string;
}> = ({
  testId,
  isFiltered,
  emptyMessage,
  filteredMessage = "没有匹配的结果",
  onResetFilters,
  resetLabel = "重置筛选"
}) => {
  const showFiltered = isFiltered ?? !emptyMessage;
  const message = showFiltered ? filteredMessage : (emptyMessage ?? "暂无数据");
  return (
    <div
      data-testid={testId}
      data-empty-state={showFiltered ? "filtered" : "initial"}
      className="flex flex-col items-center justify-center gap-2 py-8 text-center text-xs text-fg-muted"
    >
      <div>{message}</div>
      {showFiltered && onResetFilters && (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          data-testid={testId ? `${testId}-reset` : "table-empty-reset-btn"}
          onClick={onResetFilters}
          className="font-normal"
        >
          {resetLabel}
        </Button>
      )}
    </div>
  );
};

/**
 * 精简底部分页器：仅保留上一页 / 页码 / 下一页，不堆叠冗余数量说明文案。
 * @author ding.shichen
 */
export const TablePagination: React.FC<{
  page: number;
  pageSize: number;
  total: number | null;
  itemCount: number;
  loading?: boolean;
  onPageChange: (nextPage: number) => void;
  testId?: string;
}> = ({
  page,
  pageSize,
  total,
  itemCount,
  loading = false,
  onPageChange,
  testId
}) => {
  const hasKnownTotal = typeof total === "number" && Number.isFinite(total);
  if (hasKnownTotal && total <= 0) {
    return null;
  }
  if (!hasKnownTotal && itemCount === 0 && page <= 1) {
    return null;
  }

  const totalPages = hasKnownTotal ? Math.max(1, Math.ceil(total / pageSize)) : null;
  if (totalPages !== null && totalPages <= 1 && page <= 1) {
    return null;
  }
  if (!hasKnownTotal && page <= 1 && itemCount < pageSize) {
    return null;
  }
  const disablePrev = loading || page <= 1;
  const disableNext =
    loading || (totalPages !== null ? page >= totalPages : itemCount < pageSize);

  return (
    <div
      data-testid={testId}
      className="mt-3 flex items-center justify-end gap-2 border-t border-subtle pt-3 text-xs"
    >
      <Button
        type="button"
        variant="secondary"
        size="xs"
        disabled={disablePrev}
        onClick={() => onPageChange(Math.max(1, page - 1))}
        className="gap-1 px-2.5 font-normal"
      >
        <ChevronLeft className="h-3.5 w-3.5" />
        <span>上一页</span>
      </Button>
      <span className="font-code px-2 text-[11px] tabular-nums text-fg-secondary">
        {totalPages !== null ? `${page} / ${totalPages}` : `第 ${page} 页`}
      </span>
      <Button
        type="button"
        variant="secondary"
        size="xs"
        disabled={disableNext}
        onClick={() => onPageChange(page + 1)}
        className="gap-1 px-2.5 font-normal"
      >
        <span>下一页</span>
        <ChevronRight className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
};
