import React, { useEffect, useRef, useState } from "react";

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
  <section
    data-testid={dataTestId}
    className={`rounded-2xl p-4 ${className}`}
    style={{
      backgroundColor: "var(--bg-elevated)",
      border: "1px solid var(--border-subtle)"
    }}
  >
    {(title || actions) && (
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          {title && <h2 className="text-sm font-semibold">{title}</h2>}
          {subtitle && (
            <p className="mt-0.5 text-xs" style={{ color: "var(--text-secondary)" }}>
              {subtitle}
            </p>
          )}
        </div>
        {actions && <div className="flex items-center gap-2">{actions}</div>}
      </div>
    )}
    {children}
  </section>
);

export const StatCard: React.FC<{
  label: string;
  value: string | number;
  hint?: string;
  tone?: "default" | "accent" | "success" | "warn" | "danger";
}> = ({ label, value, hint, tone = "default" }) => {
  const colorMap: Record<NonNullable<typeof tone>, string> = {
    default: "var(--text-primary)",
    accent: "var(--status-accent-fg)",
    success: "var(--status-success-fg)",
    warn: "var(--status-warn-fg)",
    danger: "var(--status-danger-fg)"
  };

  return (
    <div
      className="rounded-2xl p-4"
      style={{
        backgroundColor: "var(--bg-elevated)",
        border: "1px solid var(--border-subtle)"
      }}
    >
      <div className="text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
        {label}
      </div>
      <div
        className="font-code mt-1.5 text-2xl font-semibold tracking-tight"
        style={{ color: colorMap[tone] }}
      >
        {value}
      </div>
      {hint && (
        <div className="mt-1 text-[11px]" style={{ color: "var(--text-muted)" }}>
          {hint}
        </div>
      )}
    </div>
  );
};

export const StatusBadge: React.FC<{
  tone: "neutral" | "success" | "warn" | "danger" | "accent";
  label: string;
}> = ({ tone, label }) => {
  const styles: Record<typeof tone, { bg: string; fg: string }> = {
    neutral: { bg: "var(--status-neutral-bg)", fg: "var(--status-neutral-fg)" },
    success: { bg: "var(--status-success-bg)", fg: "var(--status-success-fg)" },
    warn: { bg: "var(--status-warn-bg)", fg: "var(--status-warn-fg)" },
    danger: { bg: "var(--status-danger-bg)", fg: "var(--status-danger-fg)" },
    accent: { bg: "var(--status-accent-bg)", fg: "var(--status-accent-fg)" }
  };
  return (
    <span
      data-status-tone={tone}
      className="font-code inline-flex shrink-0 items-center whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] font-medium"
      style={{ backgroundColor: styles[tone].bg, color: styles[tone].fg }}
    >
      {label}
    </span>
  );
};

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
  triggerStyle?: React.CSSProperties;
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
  triggerStyle,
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
        <button
          type="button"
          disabled={busy}
          aria-label={confirmAriaLabel}
          onClick={onConfirm}
          className="flex items-center gap-1 whitespace-nowrap rounded-lg bg-red-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-red-700 disabled:opacity-50"
        >
          {confirmIcon}
          <span>{confirmLabel}</span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="whitespace-nowrap rounded-lg px-2 py-1 text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          style={{
            backgroundColor: "var(--bg-elevated)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          取消
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      disabled={busy}
      aria-label={triggerAriaLabel}
      onClick={onRequestConfirm}
      className={
        triggerClassName ??
        "flex items-center gap-1 whitespace-nowrap rounded-lg bg-red-500/10 px-2 py-1 text-[11px] text-red-500 hover:bg-red-500/20 disabled:opacity-50"
      }
      style={triggerStyle}
    >
      {triggerIcon}
      {triggerLabel && <span>{triggerLabel}</span>}
    </button>
  );
};
