import type React from "react";

export type PlatformKind = "web" | "windows" | "macos" | "linux";

export interface PickedLocalFile {
  name: string;
  path?: string;
  mimeType?: string;
  contentBase64: string;
}

export interface PersistedAuthSession {
  controlCenterUrl: string;
  refreshToken: string;
}

export interface EnsureLocalDaemonResult {
  ok: boolean;
  url?: string;
  token?: string | null;
  error?: string;
}

export type BridgeRuntimeMode = "cloud" | "local-daemon";

export interface SsoLoopbackStartResult {
  port: number;
  redirectUri: string;
}

export interface SsoLoopbackCallbackPayload {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

export interface PlatformNotificationPayload {
  title: string;
  body: string;
  tag?: string;
}

export interface DesktopUpdateCheckResult {
  available: boolean;
  currentVersion: string;
  version?: string | null;
  notes?: string | null;
  pubDate?: string | null;
  alreadyDownloaded?: boolean;
}

export interface DesktopUpdateProgressEvent {
  version: string;
  downloadedBytes: number;
  totalBytes?: number | null;
  percent?: number | null;
  finished: boolean;
}

export interface DesktopUpdateDownloadResult {
  version: string;
  totalBytes: number;
}

export interface IPlatformBridge {
  readonly platform: PlatformKind;
  readonly isDesktop: boolean;
  readonly runtimeMode?: BridgeRuntimeMode;
  readonly supportsCloudWorkspaces?: boolean;
  readonly supportsCloudSessions?: boolean;
  readonly deviceLabel?: string;
  readonly defaultServerUrl: string;
  readonly defaultControlCenterUrl?: string;
  readonly defaultControlCenterPortalUrl?: string;
  readonly localDaemonUrl?: string;
  readonly localDaemonToken?: string;
  readonly getLocalDaemonToken?: () => string | null | undefined;
  readonly requireControlCenterAuth?: boolean;
  readonly appVersion?: string;
  ensureLocalDaemon?: () => Promise<EnsureLocalDaemonResult>;
  getAppVersion?: () => Promise<string>;
  checkForAppUpdate?: (controlCenterUrl: string) => Promise<DesktopUpdateCheckResult>;
  downloadAppUpdate?: (
    onProgress?: (progress: DesktopUpdateProgressEvent) => void
  ) => Promise<DesktopUpdateDownloadResult>;
  installAppUpdate?: () => Promise<void>;
  minimizeWindow?: () => Promise<void>;
  toggleMaximizeWindow?: () => Promise<void>;
  closeWindow?: () => Promise<void>;
  pickFolder?: () => Promise<string | null>;
  pickFiles?: () => Promise<PickedLocalFile[]>;
  openExternalUrl?: (url: string) => Promise<void>;
  sendNotification?: (payload: PlatformNotificationPayload) => Promise<void>;
  setPreventSleep?: (active: boolean, reason?: string) => Promise<void>;
  startSsoLoopback?: () => Promise<SsoLoopbackStartResult>;
  awaitSsoLoopback?: (expectedState: string, timeoutMs?: number) => Promise<SsoLoopbackCallbackPayload>;
  cancelSsoLoopback?: () => Promise<void>;
  saveAuthSession?: (session: PersistedAuthSession | null) => Promise<void>;
  loadAuthSession?: () => Promise<PersistedAuthSession | null>;
  renderTakeoverViewport?: (props: {
    vncUrl: string;
    onConnected?: () => void;
    onDisconnected?: () => void;
    onRequestReconnect?: () => void;
    reconnecting?: boolean;
  }) => React.ReactNode;
}

/**
 * 解析当前端运行模式：Desktop 初始使用 local-daemon，Web 默认使用 cloud。
 * @author ding.shichen
 */
export function resolveBridgeRuntimeMode(bridge?: IPlatformBridge | null): BridgeRuntimeMode {
  if (bridge?.runtimeMode) {
    return bridge.runtimeMode;
  }
  if (bridge?.isDesktop || bridge?.localDaemonUrl) {
    return "local-daemon";
  }
  return "cloud";
}

/**
 * 判断当前桌面端是否支持在「本机」与「云端沙箱」间切换会话来源。
 * @author ding.shichen
 */
export function canSwitchCloudExecutionMode(bridge?: IPlatformBridge | null): boolean {
  return Boolean(bridge?.isDesktop && bridge?.supportsCloudSessions);
}

export const WEB_AUTH_STORAGE_KEY = "tracking-harness:cc-auth-session";

export function createBrowserPlatformBridge(
  overrides: Partial<IPlatformBridge> = {}
): IPlatformBridge {
  const defaultServerUrl =
    overrides.defaultServerUrl?.trim() ||
    (typeof window !== "undefined"
      ? (window as unknown as { __HARNESS_URL__?: string }).__HARNESS_URL__?.trim()
      : undefined) ||
    "http://127.0.0.1:14310";

  return {
    platform: "web",
    isDesktop: false,
    openExternalUrl: async (url: string) => {
      if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    },
    sendNotification: async ({ title, body, tag }) => {
      if (typeof window === "undefined" || typeof Notification === "undefined") return;
      if (Notification.permission !== "granted") return;
      const notification = new Notification(title, { body, tag });
      notification.onclick = () => {
        try {
          window.focus();
        } catch {
          // 忽略受限环境聚焦异常
        }
        notification.close();
      };
    },
    saveAuthSession: async (session) => {
      if (typeof window === "undefined") return;
      try {
        if (!session) {
          window.localStorage.removeItem(WEB_AUTH_STORAGE_KEY);
        } else {
          window.localStorage.setItem(WEB_AUTH_STORAGE_KEY, JSON.stringify(session));
        }
      } catch {
        // 忽略受限存储异常
      }
    },
    loadAuthSession: async () => {
      if (typeof window === "undefined") return null;
      try {
        const raw = window.localStorage.getItem(WEB_AUTH_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<PersistedAuthSession>;
        if (typeof parsed.controlCenterUrl === "string" && typeof parsed.refreshToken === "string") {
          return {
            controlCenterUrl: parsed.controlCenterUrl,
            refreshToken: parsed.refreshToken
          };
        }
        return null;
      } catch {
        return null;
      }
    },
    ...overrides,
    defaultServerUrl
  };
}
