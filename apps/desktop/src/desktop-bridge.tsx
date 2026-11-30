import React from "react";
import { inferMimeTypeFromFilename } from "@tracking-harness/protocol";
import {
  createBrowserPlatformBridge,
  VncTakeoverViewport,
  type EnsureLocalDaemonResult,
  type IPlatformBridge,
  type PersistedAuthSession,
  type PlatformKind
} from "@tracking-harness/ui";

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
    return `${window.location.protocol}//${window.location.hostname}:17721`;
  }
  return "http://127.0.0.1:17721";
}

function resolveDefaultControlCenterPortalUrl(): string | undefined {
  const fromWindow =
    typeof window !== "undefined" ? window.__CONTROL_CENTER_PORTAL_URL__?.trim() : undefined;
  if (fromWindow) return fromWindow.replace(/\/+$/, "");
  const fromEnv = import.meta.env.VITE_CONTROL_CENTER_PORTAL_URL?.trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  const fromStartupDefine =
    typeof __STARTUP_CONTROL_CENTER_PORTAL_URL__ === "string"
      ? __STARTUP_CONTROL_CENTER_PORTAL_URL__.trim()
      : "";
  if (fromStartupDefine) return fromStartupDefine.replace(/\/+$/, "");
  return undefined;
}

export async function resolveDesktopPlatformBridge(): Promise<IPlatformBridge> {
  const defaultControlCenterUrl = resolveDefaultControlCenterUrl();
  const defaultControlCenterPortalUrl = resolveDefaultControlCenterPortalUrl();

  // 1. Tauri v2 运行时（Windows 和 macOS）— 永远使用 Local Daemon
  if (typeof window !== "undefined" && window.__TAURI_INTERNALS__) {
    const [{ getCurrentWindow }, { invoke }, { open }] = await Promise.all([
      import("@tauri-apps/api/window"),
      import("@tauri-apps/api/core"),
      import("@tauri-apps/plugin-dialog")
    ]);
    const win = getCurrentWindow();
    const [daemonUrl, configuredCcUrl, configuredPortalUrl] = await Promise.all([
      invoke<string>("get_daemon_url").catch(() => "http://127.0.0.1:14310"),
      invoke<string | null>("get_control_center_url").catch(() => null),
      invoke<string | null>("get_control_center_portal_url").catch(() => null)
    ]);

    return {
      platform: detectPlatformKind(),
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudWorkspaces: true,
      supportsCloudSessions: true,
      deviceLabel: "桌面端",
      defaultServerUrl: daemonUrl,
      localDaemonUrl: daemonUrl,
      defaultControlCenterUrl: configuredCcUrl?.trim() || defaultControlCenterUrl,
      defaultControlCenterPortalUrl: configuredPortalUrl?.trim() || defaultControlCenterPortalUrl,
      requireControlCenterAuth: true,
      ensureLocalDaemon: async () =>
        invoke<EnsureLocalDaemonResult>("ensure_local_daemon").catch((err) => ({
          ok: false,
          url: daemonUrl,
          error: err instanceof Error ? err.message : String(err)
        })),
      openExternalUrl: async (url: string) => {
        await invoke("open_external_url", { url });
      },
      sendNotification: async (payload) => {
        await invoke("send_notification", { title: payload.title, body: payload.body });
      },
      setPreventSleep: async (active, reason) => {
        await invoke("set_prevent_sleep", { active, reason });
      },
      startSsoLoopback: async () => invoke<{ port: number; redirectUri: string }>("start_sso_loopback"),
      awaitSsoLoopback: async (expectedState: string, timeoutMs?: number) =>
        invoke<{ code?: string; state?: string; error?: string; errorDescription?: string }>(
          "await_sso_loopback",
          { expectedState, timeoutMs }
        ),
      cancelSsoLoopback: async () => {
        await invoke("cancel_sso_loopback").catch(() => {});
      },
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
        const raw = Array.isArray(selected) ? selected[0] : selected;
        const trimmed = typeof raw === "string" ? raw.trim() : "";
        return trimmed || null;
      },
      pickFiles: async () => {
        const selected = await open({ directory: false, multiple: true });
        const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
        const results = [];
        for (const p of paths) {
          const b64 = await invoke<string>("read_file_base64", { path: p });
          const name = p.split(/[\\/]/).pop() ?? "file";
          results.push({
            name,
            path: p,
            mimeType: inferMimeTypeFromFilename(name),
            contentBase64: b64
          });
        }
        return results;
      },
      renderTakeoverViewport: ({
        vncUrl,
        onConnected,
        onDisconnected,
        onRequestReconnect,
        reconnecting
      }) => (
        <VncTakeoverViewport
          vncUrl={vncUrl}
          onConnected={onConnected}
          onDisconnected={onDisconnected}
          onRequestReconnect={onRequestReconnect}
          reconnecting={reconnecting}
        />
      )
    };
  }

  // 2. Electron 运行时（Linux）— 永远使用 Local Daemon
  if (typeof window !== "undefined" && window.electronAPI) {
    const api = window.electronAPI;
    const [daemonUrl, configuredCcUrl, configuredPortalUrl] = await Promise.all([
      api.getDaemonUrl().catch(() => "http://127.0.0.1:14310"),
      api.getControlCenterUrl?.().catch(() => null) ?? Promise.resolve(null),
      api.getControlCenterPortalUrl?.().catch(() => null) ?? Promise.resolve(null)
    ]);
    return {
      platform: api.platform === "linux" ? "linux" : api.platform === "darwin" ? "macos" : "windows",
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudWorkspaces: true,
      supportsCloudSessions: true,
      deviceLabel: "桌面端",
      defaultServerUrl: daemonUrl,
      localDaemonUrl: daemonUrl,
      defaultControlCenterUrl: configuredCcUrl?.trim() || defaultControlCenterUrl,
      defaultControlCenterPortalUrl: configuredPortalUrl?.trim() || defaultControlCenterPortalUrl,
      requireControlCenterAuth: true,
      ensureLocalDaemon: api.ensureLocalDaemon
        ? async () =>
            api.ensureLocalDaemon!().catch((err) => ({
              ok: false,
              url: daemonUrl,
              error: err instanceof Error ? err.message : String(err)
            }))
        : undefined,
      loadAuthSession: api.loadAuthSession,
      saveAuthSession: api.saveAuthSession,
      minimizeWindow: api.minimizeWindow,
      toggleMaximizeWindow: api.toggleMaximizeWindow,
      closeWindow: api.closeWindow,
      pickFolder: api.pickFolder,
      pickFiles: async () => {
        const items = await api.pickFiles();
        return items.map((item) => ({
          ...item,
          mimeType: item.mimeType?.trim() || inferMimeTypeFromFilename(item.name)
        }));
      },
      openExternalUrl: api.openExternalUrl,
      sendNotification: api.sendNotification,
      setPreventSleep: api.setPreventSleep,
      startSsoLoopback: api.startSsoLoopback,
      awaitSsoLoopback: api.awaitSsoLoopback,
      cancelSsoLoopback: api.cancelSsoLoopback,
      renderTakeoverViewport: ({
        vncUrl,
        onConnected,
        onDisconnected,
        onRequestReconnect,
        reconnecting
      }) => (
        <VncTakeoverViewport
          vncUrl={vncUrl}
          onConnected={onConnected}
          onDisconnected={onDisconnected}
          onRequestReconnect={onRequestReconnect}
          reconnecting={reconnecting}
        />
      )
    };
  }

  // 3. Desktop 渲染器开发回退方案 — 默认使用 Local Daemon，并开放云端会话切换入口
  const localUrl = import.meta.env.VITE_HARNESS_URL || "http://127.0.0.1:14310";
  return createBrowserPlatformBridge({
    isDesktop: true,
    runtimeMode: "local-daemon",
    supportsCloudWorkspaces: true,
    supportsCloudSessions: true,
    deviceLabel: "桌面端",
    defaultServerUrl: localUrl,
    localDaemonUrl: localUrl,
    defaultControlCenterUrl,
    defaultControlCenterPortalUrl,
    requireControlCenterAuth: true,
    renderTakeoverViewport: ({
      vncUrl,
      onConnected,
      onDisconnected,
      onRequestReconnect,
      reconnecting
    }) => (
      <VncTakeoverViewport
        vncUrl={vncUrl}
        onConnected={onConnected}
        onDisconnected={onDisconnected}
        onRequestReconnect={onRequestReconnect}
        reconnecting={reconnecting}
      />
    )
  });
}
