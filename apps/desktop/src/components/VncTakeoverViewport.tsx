import React, { useEffect, useRef, useState } from "react";
import RFB from "@novnc/novnc";

export interface VncTakeoverViewportProps {
  vncUrl: string;
  password?: string;
  onConnected?: () => void;
  onDisconnected?: () => void;
}

/**
 * 桌面端渲染器内置 noVNC 远程接管视口组件，保持与 Web 端对等的交互式远程桌面/浏览器接管体验。
 * @author ding.shichen
 */
export const VncTakeoverViewport: React.FC<VncTakeoverViewportProps> = ({
  vncUrl,
  password,
  onConnected,
  onDisconnected
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"connecting" | "connected" | "disconnected">("connecting");

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !vncUrl) return;

    let rfb: RFB | null = null;
    try {
      rfb = new RFB(el, vncUrl, {
        shared: true,
        credentials: password ? { password } : undefined
      });
      rfb.scaleViewport = true;
      rfb.resizeSession = true;

      const handleConnect = () => {
        setStatus("connected");
        onConnected?.();
      };
      const handleDisconnect = () => {
        setStatus("disconnected");
        onDisconnected?.();
      };

      rfb.addEventListener("connect", handleConnect);
      rfb.addEventListener("disconnect", handleDisconnect);

      return () => {
        rfb?.removeEventListener("connect", handleConnect);
        rfb?.removeEventListener("disconnect", handleDisconnect);
        rfb?.disconnect();
      };
    } catch {
      setStatus("disconnected");
      return undefined;
    }
  }, [vncUrl, password, onConnected, onDisconnected]);

  const statusLabel =
    status === "connected" ? "已连接" : status === "disconnected" ? "已断开" : "连接中";

  return (
    <div className="relative h-full w-full bg-[#121110]">
      <div className="font-code absolute left-2.5 top-2 z-10 rounded-full bg-black/65 px-2.5 py-0.5 text-[10px] text-on-solid">
        noVNC · {statusLabel}
      </div>
      <div ref={containerRef} className="h-full w-full" />
    </div>
  );
};
