import React, { useEffect, useRef, useState } from "react";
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
