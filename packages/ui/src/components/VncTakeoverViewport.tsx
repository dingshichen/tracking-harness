/// <reference path="../types/novnc.d.ts" />
import React, { useEffect, useRef, useState } from "react";
import RFB, { type RfbClipboardEvent } from "@novnc/novnc";
import {
  ClipboardPaste,
  Copy,
  Loader2,
  Maximize2,
  Minimize2,
  RefreshCw,
  Send,
  X
} from "lucide-react";
import { Button } from "../primitives/index.js";

export interface VncTakeoverViewportProps {
  vncUrl: string;
  password?: string;
  onConnected?: () => void;
  onDisconnected?: () => void;
  onRequestReconnect?: () => void;
  reconnecting?: boolean;
}

/**
 * Web 与 Desktop 共用的 noVNC 远程接管视口组件：
 * 稳定持有回调引用以避免父组件重渲染触发重建并误复用一次性票据，
 * 并在顶部提供剪贴板双向同步（支持中文与复杂密码粘贴）与适应窗口 / 1:1 原尺寸缩放切换。
 * @author ding.shichen
 */
export const VncTakeoverViewport: React.FC<VncTakeoverViewportProps> = ({
  vncUrl,
  password,
  onConnected,
  onDisconnected,
  onRequestReconnect,
  reconnecting = false
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const clipboardInputRef = useRef<HTMLTextAreaElement>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const onConnectedRef = useRef(onConnected);
  const onDisconnectedRef = useRef(onDisconnected);

  const [status, setStatus] = useState<"connecting" | "connected" | "disconnected">("connecting");
  const [scaleMode, setScaleMode] = useState<"fit" | "actual">("fit");
  const scaleModeRef = useRef(scaleMode);
  scaleModeRef.current = scaleMode;

  const [clipboardOpen, setClipboardOpen] = useState(false);
  const [clipboardDraft, setClipboardDraft] = useState("");
  const [remoteClipboardText, setRemoteClipboardText] = useState("");
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);

  const showTransientNotice = (text: string) => {
    setClipboardNotice(text);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setClipboardNotice(null);
    }, 2600);
  };

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);

  useEffect(() => {
    onDisconnectedRef.current = onDisconnected;
  }, [onDisconnected]);

  useEffect(() => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    const isFit = scaleMode === "fit";
    rfb.scaleViewport = isFit;
    rfb.resizeSession = isFit;
    rfb.clipViewport = !isFit;
  }, [scaleMode]);

  useEffect(() => {
    if (clipboardOpen) {
      requestAnimationFrame(() => clipboardInputRef.current?.focus());
    }
  }, [clipboardOpen]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !vncUrl) return;

    setStatus("connecting");
    let disposed = false;
    let rfb: RFB | null = null;
    try {
      rfb = new RFB(el, vncUrl, {
        shared: true,
        credentials: password ? { password } : undefined
      });
      rfbRef.current = rfb;
      const isFit = scaleModeRef.current === "fit";
      rfb.scaleViewport = isFit;
      rfb.resizeSession = isFit;
      rfb.clipViewport = !isFit;

      const handleConnect = () => {
        if (disposed) return;
        setStatus("connected");
        onConnectedRef.current?.();
      };
      const handleDisconnect = () => {
        if (disposed) return;
        setStatus("disconnected");
        onDisconnectedRef.current?.();
      };
      const handleClipboard = (event: RfbClipboardEvent) => {
        if (disposed) return;
        const text = typeof event?.detail?.text === "string" ? event.detail.text : "";
        if (!text) return;
        setRemoteClipboardText(text);
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(text).catch(() => {});
        }
      };

      rfb.addEventListener("connect", handleConnect);
      rfb.addEventListener("disconnect", handleDisconnect);
      rfb.addEventListener("clipboard", handleClipboard);

      return () => {
        disposed = true;
        if (rfbRef.current === rfb) {
          rfbRef.current = null;
        }
        rfb?.removeEventListener("connect", handleConnect);
        rfb?.removeEventListener("disconnect", handleDisconnect);
        rfb?.removeEventListener("clipboard", handleClipboard);
        try {
          rfb?.disconnect();
        } catch {
          // 忽略已关闭 RFB 的清理异常
        }
      };
    } catch {
      if (!disposed) {
        setStatus("disconnected");
        onDisconnectedRef.current?.();
      }
      return undefined;
    }
  }, [vncUrl, password]);

  const handleSendClipboardText = () => {
    const text = clipboardDraft;
    if (!text) return;
    const rfb = rfbRef.current;
    if (!rfb || typeof rfb.clipboardPasteFrom !== "function") {
      showTransientNotice("当前远程桌面尚未就绪");
      return;
    }
    try {
      rfb.clipboardPasteFrom(text);
      setClipboardDraft("");
      showTransientNotice("已写入远程剪贴板，可在远程页面按 Ctrl+V 粘贴");
      if (typeof rfb.focus === "function") {
        rfb.focus();
      }
    } catch {
      showTransientNotice("写入远程剪贴板失败");
    }
  };

  const handleCopyRemoteClipboard = async () => {
    if (!remoteClipboardText) return;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(remoteClipboardText);
        showTransientNotice("已复制远程剪贴板内容");
      }
    } catch {
      showTransientNotice("复制失败，请手动选中复制");
    }
  };

  const statusLabel =
    status === "connected" ? "已连接" : status === "disconnected" ? "已断开" : "连接中";
  const isFitMode = scaleMode === "fit";

  return (
    <div
      data-testid="novnc-viewport-root"
      data-scale-mode={scaleMode}
      className="relative h-full w-full overflow-hidden bg-terminal"
    >
      {/* 顶部轻量控制条：状态指示 + 发送粘贴文本 + 适应窗口 / 1:1 原尺寸切换 */}
      <div
        data-testid="novnc-toolbar"
        className="pointer-events-none absolute inset-x-2.5 top-2 z-10 flex flex-wrap items-center justify-between gap-1.5"
      >
        <div
          data-testid="novnc-connection-status"
          className="font-code pointer-events-auto rounded-full border border-subtle bg-elevated/90 px-2.5 py-0.5 text-[10px] text-fg shadow-popover"
        >
          noVNC · {statusLabel}
        </div>
        <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-subtle bg-elevated/90 p-0.5 text-[11px] text-fg shadow-popover">
          <button
            type="button"
            data-testid="novnc-clipboard-toggle-btn"
            aria-expanded={clipboardOpen}
            aria-label="发送文本到远程剪贴板"
            title="发送/粘贴文本到远程"
            disabled={status !== "connected"}
            onClick={() => setClipboardOpen((prev) => !prev)}
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50 ${
              clipboardOpen ? "bg-accent-soft text-accent" : "text-fg-secondary hover:bg-hover hover:text-fg"
            }`}
          >
            <ClipboardPaste className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>粘贴文本</span>
          </button>
          <span className="h-3 w-px bg-subtle" aria-hidden="true" />
          <button
            type="button"
            data-testid="novnc-scale-toggle-btn"
            aria-pressed={!isFitMode}
            aria-label={isFitMode ? "切换为 1:1 原尺寸" : "切换为适应窗口"}
            title={isFitMode ? "切换为 1:1 原尺寸" : "切换为适应窗口"}
            onClick={() => setScaleMode((prev) => (prev === "fit" ? "actual" : "fit"))}
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-fg-secondary transition hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {isFitMode ? (
              <Maximize2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            ) : (
              <Minimize2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            <span>{isFitMode ? "适应窗口" : "1:1 原尺寸"}</span>
          </button>
        </div>
      </div>

      {/* 发送/同步远程剪贴板浮层（支持中文输入与复杂密码/验证码粘贴） */}
      {clipboardOpen && status === "connected" && (
        <div
          data-testid="novnc-clipboard-panel"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (typeof e.nativeEvent.stopImmediatePropagation === "function") {
                e.nativeEvent.stopImmediatePropagation();
              }
              setClipboardOpen(false);
            }
          }}
          className="absolute right-2.5 top-10 z-20 w-72 max-w-[calc(100%-20px)] rounded-xl border border-strong bg-elevated p-2.5 text-xs text-fg shadow-popover"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="font-medium text-fg">发送文本到远程</span>
            <button
              type="button"
              aria-label="关闭剪贴板面板"
              onClick={() => setClipboardOpen(false)}
              className="rounded p-0.5 text-fg-muted transition hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
          <textarea
            ref={clipboardInputRef}
            rows={2}
            value={clipboardDraft}
            onChange={(e) => setClipboardDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey || !e.shiftKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleSendClipboardText();
              }
            }}
            data-testid="novnc-clipboard-input"
            aria-label="要发送到远程剪贴板的文本"
            placeholder="输入中文、密码或验证码，写入远程剪贴板…"
            className="w-full resize-none rounded-lg border border-subtle bg-composer px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-muted focus:border-strong focus:outline-none"
          />
          <div className="mt-1.5 flex items-center justify-end gap-1.5">
            <Button
              variant="primary"
              size="xs"
              data-testid="novnc-clipboard-send-btn"
              disabled={!clipboardDraft}
              onClick={handleSendClipboardText}
            >
              <Send className="h-3 w-3" aria-hidden="true" />
              <span>发送到远程</span>
            </Button>
          </div>
          {remoteClipboardText && (
            <div
              data-testid="novnc-remote-clipboard-box"
              className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-subtle bg-sidebar px-2 py-1 text-[11px]"
            >
              <span className="min-w-0 flex-1 truncate text-fg-secondary">
                远程剪贴板：{remoteClipboardText}
              </span>
              <button
                type="button"
                data-testid="novnc-remote-clipboard-copy-btn"
                aria-label="复制远程剪贴板内容"
                onClick={() => void handleCopyRemoteClipboard()}
                className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-accent transition hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Copy className="h-3 w-3" aria-hidden="true" />
                <span>复制</span>
              </button>
            </div>
          )}
        </div>
      )}

      {clipboardNotice && (
        <div
          role="status"
          data-testid="novnc-clipboard-notice"
          className="pointer-events-none absolute bottom-3 left-1/2 z-20 -translate-x-1/2 rounded-full border border-strong bg-elevated/95 px-3 py-1 text-[11px] text-fg shadow-popover"
        >
          {clipboardNotice}
        </div>
      )}

      <div
        ref={containerRef}
        data-testid="novnc-canvas-container"
        className={`h-full w-full ${isFitMode ? "overflow-hidden" : "slim-scroll overflow-auto"}`}
      />

      {status === "disconnected" && onRequestReconnect && (
        <div
          data-testid="vnc-disconnected-overlay"
          className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2.5 bg-canvas/90 p-4 text-center"
        >
          <p className="text-xs font-medium text-fg">远程桌面连接已断开或票据已失效</p>
          <Button
            variant="primary"
            size="sm"
            data-testid="takeover-reconnect-vnc-btn"
            disabled={reconnecting}
            loading={reconnecting}
            onClick={onRequestReconnect}
          >
            {reconnecting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>重新申请票据并连接</span>
          </Button>
        </div>
      )}
    </div>
  );
};
