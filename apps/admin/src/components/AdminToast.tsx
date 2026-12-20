import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";

export type AdminToastTone = "success" | "info" | "warn" | "error";

export interface AdminToastInput {
  message: string;
  tone?: AdminToastTone;
  durationMs?: number;
}

interface AdminToastItem {
  id: number;
  message: string;
  tone: AdminToastTone;
  durationMs: number;
}

export interface AdminToastContextValue {
  notify: (input: AdminToastInput | string) => number;
  success: (message: string, durationMs?: number) => number;
  info: (message: string, durationMs?: number) => number;
  warn: (message: string, durationMs?: number) => number;
  error: (message: string, durationMs?: number) => number;
  dismiss: (id: number) => void;
  clearAll: () => void;
}

const DEFAULT_DURATION_BY_TONE: Record<AdminToastTone, number> = {
  success: 4000,
  info: 4000,
  warn: 6000,
  error: 6000
};

const MAX_TOAST_COUNT = 5;

const NOOP_TOAST_CONTEXT: AdminToastContextValue = {
  notify: () => 0,
  success: () => 0,
  info: () => 0,
  warn: () => 0,
  error: () => 0,
  dismiss: () => {},
  clearAll: () => {}
};

const AdminToastContext = createContext<AdminToastContextValue>(NOOP_TOAST_CONTEXT);

interface TimerEntry {
  timerId: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAtMs: number;
  paused: boolean;
}

const TONE_STYLES: Record<
  AdminToastTone,
  { borderClass: string; iconClass: string; Icon: React.ComponentType<{ className?: string }> }
> = {
  success: {
    borderClass: "border-subtle",
    iconClass: "text-status-success-fg",
    Icon: CheckCircle2
  },
  info: {
    borderClass: "border-subtle",
    iconClass: "text-accent",
    Icon: Info
  },
  warn: {
    borderClass: "border-strong",
    iconClass: "text-status-warn-fg",
    Icon: AlertTriangle
  },
  error: {
    borderClass: "border-danger/40",
    iconClass: "text-danger",
    Icon: AlertCircle
  }
};

/**
 * 中控台全局右下角自动消失通知容器与状态管理 Provider。
 * 遵循右下角堆叠（避免遮挡页头右上角主操作栏）、显式关闭按钮、自动消失及悬停/聚焦暂停倒计时规范。
 * @author ding.shichen
 */
export const AdminToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = useState<AdminToastItem[]>([]);
  const seqRef = useRef(0);
  const timersRef = useRef<Map<number, TimerEntry>>(new Map());

  const clearTimer = useCallback((id: number) => {
    const entry = timersRef.current.get(id);
    if (entry?.timerId != null) {
      clearTimeout(entry.timerId);
    }
    timersRef.current.delete(id);
  }, []);

  const dismiss = useCallback(
    (id: number) => {
      clearTimer(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    },
    [clearTimer]
  );

  const scheduleAutoDismiss = useCallback(
    (id: number, delayMs: number) => {
      if (delayMs <= 0) return;
      const existing = timersRef.current.get(id);
      if (existing?.timerId != null) {
        clearTimeout(existing.timerId);
      }
      const timerId = setTimeout(() => {
        dismiss(id);
      }, delayMs);
      timersRef.current.set(id, {
        timerId,
        remainingMs: delayMs,
        startedAtMs: Date.now(),
        paused: false
      });
    },
    [dismiss]
  );

  const pauseTimer = useCallback((id: number) => {
    const entry = timersRef.current.get(id);
    if (!entry || entry.paused) return;
    if (entry.timerId != null) {
      clearTimeout(entry.timerId);
    }
    const elapsed = Math.max(0, Date.now() - entry.startedAtMs);
    const remainingMs = Math.max(400, entry.remainingMs - elapsed);
    timersRef.current.set(id, {
      timerId: null,
      remainingMs,
      startedAtMs: entry.startedAtMs,
      paused: true
    });
  }, []);

  const resumeTimer = useCallback(
    (id: number) => {
      const entry = timersRef.current.get(id);
      if (!entry || !entry.paused) return;
      scheduleAutoDismiss(id, entry.remainingMs);
    },
    [scheduleAutoDismiss]
  );

  const clearAll = useCallback(() => {
    for (const id of Array.from(timersRef.current.keys())) {
      clearTimer(id);
    }
    setToasts([]);
  }, [clearTimer]);

  useEffect(() => {
    return () => {
      for (const id of Array.from(timersRef.current.keys())) {
        clearTimer(id);
      }
    };
  }, [clearTimer]);

  const notify = useCallback(
    (input: AdminToastInput | string): number => {
      const normalized: AdminToastInput = typeof input === "string" ? { message: input } : input;
      const cleanMessage = normalized.message.trim();
      if (!cleanMessage) return 0;

      const tone: AdminToastTone = normalized.tone ?? "info";
      const durationMs = normalized.durationMs ?? DEFAULT_DURATION_BY_TONE[tone];
      const id = ++seqRef.current;

      setToasts((prev) => {
        const next = [...prev, { id, message: cleanMessage, tone, durationMs }];
        if (next.length <= MAX_TOAST_COUNT) return next;
        const dropped = next.slice(0, next.length - MAX_TOAST_COUNT);
        for (const item of dropped) {
          clearTimer(item.id);
        }
        return next.slice(next.length - MAX_TOAST_COUNT);
      });

      if (durationMs > 0) {
        scheduleAutoDismiss(id, durationMs);
      }
      return id;
    },
    [clearTimer, scheduleAutoDismiss]
  );

  const value = useMemo<AdminToastContextValue>(
    () => ({
      notify,
      success: (message, durationMs) => notify({ message, tone: "success", durationMs }),
      info: (message, durationMs) => notify({ message, tone: "info", durationMs }),
      warn: (message, durationMs) => notify({ message, tone: "warn", durationMs }),
      error: (message, durationMs) => notify({ message, tone: "error", durationMs }),
      dismiss,
      clearAll
    }),
    [notify, dismiss, clearAll]
  );

  const viewport =
    toasts.length > 0 ? (
      <div
        data-testid="admin-toast-viewport"
        data-floating-portal="true"
        aria-label="操作通知"
        className="pointer-events-none fixed bottom-4 right-4 z-[110] flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2"
      >
        {toasts.map((item) => {
          const { borderClass, iconClass, Icon } = TONE_STYLES[item.tone];
          const isError = item.tone === "error";
          return (
            <div
              key={item.id}
              data-testid="admin-toast-item"
              data-toast-tone={item.tone}
              role={isError ? "alert" : "status"}
              aria-live={isError ? "assertive" : "polite"}
              onMouseEnter={() => pauseTimer(item.id)}
              onMouseLeave={() => resumeTimer(item.id)}
              onFocus={() => pauseTimer(item.id)}
              onBlur={() => resumeTimer(item.id)}
              className={`pointer-events-auto flex items-start gap-2.5 rounded-2xl border bg-elevated px-3.5 py-2.5 text-xs text-fg shadow-popover ${borderClass}`}
            >
              <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconClass}`} aria-hidden="true" />
              <div className="min-w-0 flex-1 leading-relaxed break-words">{item.message}</div>
              <button
                type="button"
                aria-label="关闭通知"
                onClick={() => dismiss(item.id)}
                className="shrink-0 rounded-lg p-0.5 text-fg-muted transition hover:bg-hover hover:text-fg"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    ) : null;

  return (
    <AdminToastContext.Provider value={value}>
      {children}
      {viewport && typeof document !== "undefined" ? createPortal(viewport, document.body) : viewport}
    </AdminToastContext.Provider>
  );
};

/**
 * 获取中控台全局通知调度方法。
 * @author ding.shichen
 */
export function useAdminToast(): AdminToastContextValue {
  return useContext(AdminToastContext);
}
