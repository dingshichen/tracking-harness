import React, { useEffect, useRef } from "react";
import RFB from "@novnc/novnc";
import {
  createBrowserPlatformBridge,
  type IPlatformBridge,
  type PersistedAuthSession,
  type PlatformKind
} from "@tracking-harness/ui";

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

function resolveDefaultControlCenterUrl(): string {
  const fromWindow =
    typeof window !== "undefined" ? window.__CONTROL_CENTER_URL__?.trim() : undefined;
  if (fromWindow) return fromWindow;
  const fromEnv = import.meta.env.VITE_CONTROL_CENTER_URL?.trim();
  if (fromEnv) return fromEnv;
  const fromStartupDefine =
    typeof __STARTUP_CONTROL_CENTER_URL__ === "string"
      ? __STARTUP_CONTROL_CENTER_URL__.trim()
      : "";
  if (fromStartupDefine) return fromStartupDefine;
  if (typeof window !== "undefined" && window.location?.protocol?.startsWith("http")) {
    return `${window.location.protocol}//${window.location.hostname}:14400`;
  }
  return "http://127.0.0.1:14400";
}

export async function resolveDesktopPlatformBridge(): Promise<IPlatformBridge> {
  const renderTakeoverViewport = ({ vncUrl }: { vncUrl: string }) => (
    <DesktopVncViewport vncUrl={vncUrl} />
  );
  const defaultControlCenterUrl = resolveDefaultControlCenterUrl();

  // 1. Tauri v2 运行时（Windows 和 macOS）
  if (typeof window !== "undefined" && window.__TAURI_INTERNALS__) {
    const [{ getCurrentWindow }, { invoke }, { open }] = await Promise.all([
      import("@tauri-apps/api/window"),
      import("@tauri-apps/api/core"),
      import("@tauri-apps/plugin-dialog")
    ]);
    const win = getCurrentWindow();
    const [daemonUrl, configuredCcUrl] = await Promise.all([
      invoke<string>("get_daemon_url").catch(() => "http://127.0.0.1:14310"),
      invoke<string | null>("get_control_center_url").catch(() => null)
    ]);

    return {
      platform: detectPlatformKind(),
      isDesktop: true,
      defaultServerUrl: daemonUrl,
      localDaemonUrl: daemonUrl,
      defaultControlCenterUrl: configuredCcUrl?.trim() || defaultControlCenterUrl,
      requireControlCenterAuth: true,
      loadAuthSession: async () =>
        invoke<PersistedAuthSession | null>("load_auth_session").catch(() => null),
      saveAuthSession: async (session) => {
        await invoke("save_auth_session", { session });
      },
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

  // 2. Electron 运行时（Linux）
  if (typeof window !== "undefined" && window.electronAPI) {
    const api = window.electronAPI;
    const [daemonUrl, configuredCcUrl] = await Promise.all([
      api.getDaemonUrl().catch(() => "http://127.0.0.1:14310"),
      api.getControlCenterUrl?.().catch(() => null) ?? Promise.resolve(null)
    ]);
    return {
      platform: api.platform === "linux" ? "linux" : api.platform === "darwin" ? "macos" : "windows",
      isDesktop: true,
      defaultServerUrl: daemonUrl,
      localDaemonUrl: daemonUrl,
      defaultControlCenterUrl: configuredCcUrl?.trim() || defaultControlCenterUrl,
      requireControlCenterAuth: true,
      loadAuthSession: api.loadAuthSession,
      saveAuthSession: api.saveAuthSession,
      minimizeWindow: api.minimizeWindow,
      toggleMaximizeWindow: api.toggleMaximizeWindow,
      closeWindow: api.closeWindow,
      pickFolder: api.pickFolder,
      pickFiles: api.pickFiles,
      openExternalUrl: api.openExternalUrl,
      renderTakeoverViewport
    };
  }

  // 3. 浏览器开发回退方案
  const localUrl = import.meta.env.VITE_HARNESS_URL || "http://127.0.0.1:14310";
  return createBrowserPlatformBridge({
    isDesktop: false,
    defaultServerUrl: localUrl,
    localDaemonUrl: localUrl,
    defaultControlCenterUrl,
    requireControlCenterAuth: true,
    renderTakeoverViewport
  });
}
