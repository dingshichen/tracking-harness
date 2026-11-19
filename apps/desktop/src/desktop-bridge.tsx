import React, { useEffect, useRef } from "react";
import RFB from "@novnc/novnc";
import { createBrowserPlatformBridge, type IPlatformBridge, type PlatformKind } from "@tracking-harness/ui";

const DesktopVncViewport: React.FC<{ vncUrl: string }> = ({ vncUrl }) => {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ref.current || !vncUrl) return;
    const rfb = new RFB(ref.current, vncUrl, { shared: true });
    rfb.scaleViewport = true;
    return () => rfb.disconnect();
  }, [vncUrl]);
  return <div ref={ref} className="h-full w-full bg-[#121110]" />;
};

function detectPlatformKind(): PlatformKind {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent.toLowerCase() : "";
  if (ua.includes("mac")) return "macos";
  if (ua.includes("linux")) return "linux";
  return "windows";
}

export async function resolveDesktopPlatformBridge(): Promise<IPlatformBridge> {
  const renderTakeoverViewport = ({ vncUrl }: { vncUrl: string }) => (
    <DesktopVncViewport vncUrl={vncUrl} />
  );

  // 1. Tauri v2 runtime (Windows & macOS)
  if (typeof window !== "undefined" && window.__TAURI_INTERNALS__) {
    const [{ getCurrentWindow }, { invoke }, { open }] = await Promise.all([
      import("@tauri-apps/api/window"),
      import("@tauri-apps/api/core"),
      import("@tauri-apps/plugin-dialog")
    ]);
    const win = getCurrentWindow();
    const daemonUrl = await invoke<string>("get_daemon_url").catch(() => "http://127.0.0.1:14310");

    return {
      platform: detectPlatformKind(),
      isDesktop: true,
      defaultServerUrl: daemonUrl,
      minimizeWindow: () => win.minimize(),
      toggleMaximizeWindow: () => win.toggleMaximize(),
      closeWindow: () => win.close(),
      pickFolder: async () => {
        const selected = await open({ directory: true, multiple: false });
        return typeof selected === "string" ? selected : null;
      },
      pickFiles: async () => {
        const selected = await open({ directory: false, multiple: true });
        const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
        const results = [];
        for (const p of paths) {
          const b64 = await invoke<string>("read_file_base64", { path: p });
          const name = p.split(/[\\/]/).pop() ?? "file";
          results.push({ name, path: p, contentBase64: b64 });
        }
        return results;
      },
      renderTakeoverViewport
    };
  }

  // 2. Electron runtime (Linux)
  if (typeof window !== "undefined" && window.electronAPI) {
    const api = window.electronAPI;
    const daemonUrl = await api.getDaemonUrl().catch(() => "http://127.0.0.1:14310");
    return {
      platform: api.platform === "linux" ? "linux" : api.platform === "darwin" ? "macos" : "windows",
      isDesktop: true,
      defaultServerUrl: daemonUrl,
      minimizeWindow: api.minimizeWindow,
      toggleMaximizeWindow: api.toggleMaximizeWindow,
      closeWindow: api.closeWindow,
      pickFolder: api.pickFolder,
      pickFiles: api.pickFiles,
      openExternalUrl: api.openExternalUrl,
      renderTakeoverViewport
    };
  }

  // 3. Browser dev fallback
  return createBrowserPlatformBridge({
    isDesktop: false,
    defaultServerUrl: import.meta.env.VITE_HARNESS_URL,
    renderTakeoverViewport
  });
}
