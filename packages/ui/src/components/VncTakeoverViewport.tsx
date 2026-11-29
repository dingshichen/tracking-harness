/// <reference path="../types/novnc.d.ts" />
import React, { useEffect, useRef, useState } from "react";
import RFB from "@novnc/novnc";
import { Loader2, RefreshCw } from "lucide-react";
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
 * 稳定持有回调引用以避免父组件重渲染触发重建并误复用一次性票据，并在断开连接时提供中文重签重连操作。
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
  const onConnectedRef = useRef(onConnected);
  const onDisconnectedRef = useRef(onDisconnected);
  const [status, setStatus] = useState<"connecting" | "connected" | "disconnected">("connecting");

  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);

  useEffect(() => {
    onDisconnectedRef.current = onDisconnected;
  }, [onDisconnected]);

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
      rfb.scaleViewport = true;
      rfb.resizeSession = true;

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

      rfb.addEventListener("connect", handleConnect);
      rfb.addEventListener("disconnect", handleDisconnect);

      return () => {
        disposed = true;
        rfb?.removeEventListener("connect", handleConnect);
        rfb?.removeEventListener("disconnect", handleDisconnect);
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

  const statusLabel =
    status === "connected" ? "已连接" : status === "disconnected" ? "已断开" : "连接中";

  return (
    <div data-testid="novnc-viewport-root" className="relative h-full w-full bg-terminal">
      <div
        data-testid="novnc-connection-status"
        className="font-code absolute left-2.5 top-2 z-10 rounded-full border border-subtle bg-elevated/90 px-2.5 py-0.5 text-[10px] text-fg shadow-popover"
      >
        noVNC · {statusLabel}
      </div>
      <div ref={containerRef} className="h-full w-full" />
      {status === "disconnected" && onRequestReconnect && (
        <div
          data-testid="vnc-disconnected-overlay"
          className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2.5 bg-canvas/90 p-4 text-center"
        >
          <p className="text-xs font-medium text-fg">远程桌面连接已断开或票据已失效</p>
          <p className="max-w-[260px] text-[11px] text-fg-secondary">
            一次性连接票据已失效，请重新申请票据建立安全连接。
          </p>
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
