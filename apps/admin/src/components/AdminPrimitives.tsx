import React, { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Badge, Button, Card } from "@tracking-harness/ui/primitives";

/**
 * 中控管理后台通用展示原语与格式化工具函数。
 * @author ding.shichen
 */
export const PanelCard: React.FC<{
  title?: string;
  subtitle?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  "data-testid"?: string;
}> = ({ title, subtitle, actions, children, className = "", "data-testid": dataTestId }) => (
  <Card as="section" variant="elevated" padding="md" data-testid={dataTestId} className={className}>
    {(title || actions) && (
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          {title && <h2 className="text-sm font-semibold">{title}</h2>}
          {subtitle && (
            <p className="mt-0.5 text-xs text-fg-secondary">
              {subtitle}
            </p>
          )}
        </div>
        {actions && <div className="flex items-center gap-2">{actions}</div>}
      </div>
    )}
    {children}
  </Card>
);

export const StatCard: React.FC<{
  label: string;
  value: string | number;
  hint?: string;
  tone?: "default" | "accent" | "success" | "warn" | "danger";
}> = ({ label, value, hint, tone = "default" }) => {
  const colorMap: Record<NonNullable<typeof tone>, string> = {
    default: "text-fg",
    accent: "text-status-accent-fg",
    success: "text-status-success-fg",
    warn: "text-status-warn-fg",
    danger: "text-danger"
  };

  return (
    <Card variant="elevated" padding="md">
      <div className="text-xs font-medium text-fg-secondary">
        {label}
      </div>
      <div
        className={`font-code mt-1.5 text-2xl font-semibold tracking-tight ${colorMap[tone]}`}
      >
        {value}
      </div>
      {hint && (
        <div className="mt-1 text-[11px] text-fg-muted">
          {hint}
        </div>
      )}
    </Card>
  );
};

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

export function formatUsd(n: number | null | undefined): string {
  if (n === null || n === undefined) return "$0.0000";
  return `$${n.toFixed(4)}`;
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
  return { isBusy, run };
}

/**
 * 高危操作行内两步确认控件：点击初始按钮后展开确认与取消按钮，统一处理 aria-label、busy 禁用与视觉样式。
 * @author ding.shichen
 */
export const InlineConfirmAction: React.FC<{
  confirming: boolean;
  busy?: boolean;
  triggerLabel?: string;
  triggerAriaLabel: string;
  triggerIcon?: React.ReactNode;
  triggerClassName?: string;
  confirmLabel: string;
  confirmAriaLabel: string;
  confirmIcon?: React.ReactNode;
  testId?: string;
  onRequestConfirm: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({
  confirming,
  busy = false,
  triggerLabel,
  triggerAriaLabel,
  triggerIcon,
  triggerClassName,
  confirmLabel,
  confirmAriaLabel,
  confirmIcon,
  testId,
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
      variant="danger"
      size="xs"
      disabled={busy}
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
 * 格式化服务端分页列表标题：有命中总数时展示「共 N 条」，未知总数时不将本页条数写入标题。
 * @author ding.shichen
 */
export function formatPaginatedTitle(baseTitle: string, total: number | null | undefined): string {
  if (typeof total === "number" && Number.isFinite(total)) {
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
 * 服务端分页列表统一空结果提示。
 * @author ding.shichen
 */
export const TableEmptyState: React.FC<{ testId?: string }> = ({ testId }) => (
  <div data-testid={testId} className="py-6 text-center text-xs text-fg-muted">
    没有匹配的结果
  </div>
);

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
