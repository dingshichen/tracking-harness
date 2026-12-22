import React from "react";
import { inferMimeTypeFromFilename } from "@tracking-harness/protocol";
import {
  createBrowserPlatformBridge,
  VncTakeoverViewport,
  type DesktopUpdateCheckResult,
  type DesktopUpdateDownloadResult,
  type DesktopUpdateProgressEvent,
  type EnsureLocalDaemonResult,
  type IPlatformBridge,
  type PersistedAuthSession,
  type PlatformKind
} from "@tracking-harness/ui";

function detectPlatformKind(): PlatformKind {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent.toLowerCase() : "";
  if (ua.includes("mac")) return "macos";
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
    const [{ getCurrentWindow }, { invoke }, { listen }, { open }] = await Promise.all([
      import("@tauri-apps/api/window"),
      import("@tauri-apps/api/core"),
      import("@tauri-apps/api/event"),
      import("@tauri-apps/plugin-dialog")
    ]);
    const win = getCurrentWindow();
    const [daemonUrl, initialDaemonToken, configuredCcUrl, configuredPortalUrl, appVersion] = await Promise.all([
      invoke<string>("get_daemon_url").catch(() => "http://127.0.0.1:14310"),
      invoke<string | null>("get_daemon_token").catch(() => null),
      invoke<string | null>("get_control_center_url").catch(() => null),
      invoke<string | null>("get_control_center_portal_url").catch(() => null),
      invoke<string>("get_app_version").catch(() => undefined)
    ]);
    let cachedDaemonUrl: string = daemonUrl.trim().replace(/\/+$/, "") || "http://127.0.0.1:14310";
    let cachedDaemonToken: string | null = initialDaemonToken?.trim() || null;

    return {
      platform: detectPlatformKind(),
      isDesktop: true,
      runtimeMode: "local-daemon",
      supportsCloudWorkspaces: true,
      supportsCloudSessions: true,
      deviceLabel: "桌面端",
      get defaultServerUrl() {
        return cachedDaemonUrl;
      },
      get localDaemonUrl() {
        return cachedDaemonUrl;
      },
      get localDaemonToken() {
        return cachedDaemonToken ?? undefined;
      },
      getLocalDaemonToken: () => cachedDaemonToken,
      defaultControlCenterUrl: configuredCcUrl?.trim() || defaultControlCenterUrl,
      defaultControlCenterPortalUrl: configuredPortalUrl?.trim() || defaultControlCenterPortalUrl,
      requireControlCenterAuth: true,
      appVersion,
      getAppVersion: async () => invoke<string>("get_app_version"),
      checkForAppUpdate: async (controlCenterUrl: string) =>
        invoke<DesktopUpdateCheckResult>("check_app_update", { controlCenterUrl }),
      downloadAppUpdate: async (onProgress) => {
        const unlisten = onProgress
          ? await listen<DesktopUpdateProgressEvent>("desktop-update-progress", (event) => {
              onProgress(event.payload);
            })
          : null;
        try {
          return await invoke<DesktopUpdateDownloadResult>("download_app_update");
        } finally {
          unlisten?.();
        }
      },
      installAppUpdate: async () => {
        await invoke("install_app_update");
      },
      ensureLocalDaemon: async () => {
        const result = await invoke<EnsureLocalDaemonResult>("ensure_local_daemon").catch((err) => ({
          ok: false,
          url: cachedDaemonUrl,
          token: cachedDaemonToken,
          error: err instanceof Error ? err.message : String(err)
        }));
        if (result.url?.trim()) {
          cachedDaemonUrl = result.url.trim().replace(/\/+$/, "");
        }
        if (result.token?.trim()) {
          cachedDaemonToken = result.token.trim();
        }
        return result;
      },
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
        const picked = await invoke<
          Array<{ name: string; path: string; contentBase64: string }>
        >("pick_and_read_files");
        return picked.map((item) => ({
          name: item.name,
          path: item.path,
          mimeType: inferMimeTypeFromFilename(item.name),
          contentBase64: item.contentBase64
        }));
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

  // 2. 仅开发环境：供浏览器 E2E 注入桌面外壳模拟。
  if (import.meta.env.DEV && typeof window !== "undefined" && window.__DESKTOP_TEST_BRIDGE__) {
    const api = window.__DESKTOP_TEST_BRIDGE__;
    const [daemonUrl, configuredCcUrl, configuredPortalUrl, appVersion] = await Promise.all([
      api.getDaemonUrl().catch(() => "http://127.0.0.1:14310"),
      api.getControlCenterUrl?.().catch(() => null) ?? Promise.resolve(null),
      api.getControlCenterPortalUrl?.().catch(() => null) ?? Promise.resolve(null),
      api.getAppVersion?.().catch(() => undefined) ?? Promise.resolve(undefined)
    ]);
    return {
      platform: api.platform === "darwin" ? "macos" : "windows",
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
      appVersion,
      getAppVersion: api.getAppVersion,
      checkForAppUpdate: api.checkForAppUpdate,
      downloadAppUpdate: api.downloadAppUpdate,
      installAppUpdate: api.installAppUpdate,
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
