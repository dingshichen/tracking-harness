import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Loader2, MonitorPlay, RotateCw, X } from "lucide-react";
import type { BotTicketAttention } from "@tracking-harness/protocol";
import { Button } from "../primitives/index.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { formatTakeoverReasonLabel } from "../utils/labels.js";
import { VncTakeoverViewport } from "./VncTakeoverViewport.js";

export interface BotBrowserTakeoverModalProps {
  attention: BotTicketAttention;
  onClose: () => void;
  onResolved: (resolution: "resumed" | "aborted") => Promise<boolean | void>;
}

/**
 * Super-agent Bot 浏览器原地人工接管弹窗（扫码登录 / 验证码 / MFA）：
 * 签发一次性短时票据接入独立 Browser Pool 槽位 noVNC 画面，操作完成后保存登录态并唤醒挂起的 Worker。
 * @author ding.shichen
 */
export const BotBrowserTakeoverModal: React.FC<BotBrowserTakeoverModalProps> = ({
  attention,
  onClose,
  onResolved
}) => {
  const requestBrowserLeaseVncTicket = useHarnessStore((s) => s.requestBrowserLeaseVncTicket);
  const [vncUrl, setVncUrl] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(true);
  const [disconnected, setDisconnected] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<"resumed" | "aborted" | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [connectNonce, setConnectNonce] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const leaseId = attention.takeover?.leaseId ?? "";
  const reasonLabel = formatTakeoverReasonLabel(attention.takeover?.reason ?? "manual");

  useEffect(() => {
    dialogRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (submitting === null) {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, submitting]);

  useEffect(() => {
    let cancelled = false;
    if (!leaseId) {
      setConnecting(false);
      setErrorMsg("缺少浏览器接管租约标识。");
      return;
    }
    setConnecting(true);
    setDisconnected(false);
    setErrorMsg(null);
    setVncUrl(null);
    void requestBrowserLeaseVncTicket(leaseId).then((res) => {
      if (cancelled) return;
      if (!res?.vncUrl) {
        setConnecting(false);
        setErrorMsg("无法获取浏览器接管连接，请重试或确认任务仍在等待接管。");
        return;
      }
      setVncUrl(res.vncUrl);
      setConnecting(false);
    });
    return () => {
      cancelled = true;
    };
  }, [leaseId, connectNonce, requestBrowserLeaseVncTicket]);

  const handleFinish = async (resolution: "resumed" | "aborted") => {
    if (submitting) return;
    setSubmitting(resolution);
    setSubmitError(null);
    try {
      const ok = await onResolved(resolution);
      if (ok !== false) {
        onClose();
      } else {
        setSubmitError("提交接管结果失败，请重试。");
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "提交接管结果失败，请重试。");
    } finally {
      setSubmitting(null);
    }
  };

  const modalContent = (
    <div
      data-testid="bot-browser-takeover-modal"
      data-modal-backdrop="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-4"
      role="dialog"
      aria-modal="true"
      aria-label="远程浏览器接管"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="flex h-[84vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-strong bg-elevated shadow-popover outline-none"
      >
        <div className="flex items-center justify-between gap-3 border-b border-subtle px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <MonitorPlay className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
              <span className="truncate text-sm font-semibold text-fg">
                {attention.botName} · {attention.ticketTitle}
              </span>
              <span className="inline-flex items-center rounded-full bg-status-warn-bg px-2 py-0.5 text-[11px] font-medium text-status-warn-fg">
                {reasonLabel}
              </span>
            </div>
            {attention.takeover?.url && (
              <div className="mt-0.5 truncate text-xs text-fg-muted">{attention.takeover.url}</div>
            )}
          </div>
          <button
            type="button"
            aria-label="关闭窗口"
            disabled={submitting !== null}
            onClick={() => {
              if (submitting === null) onClose();
            }}
            className="rounded-lg p-1.5 text-fg-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="relative min-h-0 flex-1 bg-terminal">
          {connecting && (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-fg-secondary">
              <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
              <span>正在连接远程浏览器…</span>
            </div>
          )}
          {!connecting && vncUrl && !disconnected && (
            <VncTakeoverViewport
              vncUrl={vncUrl}
              onDisconnected={() => {
                setDisconnected(true);
                setVncUrl(null);
                setErrorMsg("远程浏览器连接已断开");
              }}
              onRequestReconnect={() => setConnectNonce((n) => n + 1)}
            />
          )}
          {!connecting && (errorMsg || disconnected || !vncUrl) && (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-xs text-fg-secondary">
              <div>{errorMsg || "远程浏览器连接已断开"}</div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setConnectNonce((n) => n + 1)}
              >
                <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>重新连接</span>
              </Button>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-subtle px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs text-fg-muted">{attention.question}</div>
            {submitError && (
              <div role="alert" className="mt-1 text-xs text-danger">
                {submitError}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={submitting !== null}
              onClick={() => setConnectNonce((n) => n + 1)}
            >
              <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>刷新画面</span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="bot-takeover-abort-btn"
              disabled={submitting !== null}
              onClick={() => void handleFinish("aborted")}
            >
              放弃接管
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="bot-takeover-resume-btn"
              disabled={submitting !== null}
              onClick={() => void handleFinish("resumed")}
            >
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{submitting === "resumed" ? "正在保存登录态…" : "已完成，继续任务"}</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modalContent, document.body) : modalContent;
};
