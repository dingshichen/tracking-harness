declare const __STARTUP_CONTROL_CENTER_URL__: string | undefined;
declare const __STARTUP_CONTROL_CENTER_PORTAL_URL__: string | undefined;

interface DesktopTestBridge {
  platform: "win32" | "darwin";
  minimizeWindow: () => Promise<void>;
  toggleMaximizeWindow: () => Promise<void>;
  closeWindow: () => Promise<void>;
  pickFolder: () => Promise<string | null>;
  pickFiles: () => Promise<Array<{ name: string; path: string; mimeType?: string; contentBase64: string }>>;
  getDaemonUrl: () => Promise<string>;
  ensureLocalDaemon?: () => Promise<{ ok: boolean; url?: string; error?: string }>;
  getControlCenterUrl?: () => Promise<string | null>;
  getControlCenterPortalUrl?: () => Promise<string | null>;
  openExternalUrl: (url: string) => Promise<void>;
  sendNotification?: (payload: { title: string; body: string; tag?: string }) => Promise<void>;
  setPreventSleep?: (active: boolean, reason?: string) => Promise<void>;
  startSsoLoopback?: () => Promise<{ port: number; redirectUri: string }>;
  awaitSsoLoopback?: (
    expectedState: string,
    timeoutMs?: number
  ) => Promise<{ code?: string; state?: string; error?: string; errorDescription?: string }>;
  cancelSsoLoopback?: () => Promise<void>;
  loadAuthSession?: () => Promise<{ controlCenterUrl: string; refreshToken: string } | null>;
  saveAuthSession?: (
    session: { controlCenterUrl: string; refreshToken: string } | null
  ) => Promise<void>;
  getAppVersion?: () => Promise<string>;
  checkForAppUpdate?: (controlCenterUrl: string) => Promise<{
    available: boolean;
    currentVersion: string;
    version?: string | null;
    notes?: string | null;
    pubDate?: string | null;
    alreadyDownloaded?: boolean;
  }>;
  downloadAppUpdate?: (
    onProgress?: (progress: {
      version: string;
      downloadedBytes: number;
      totalBytes?: number | null;
      percent?: number | null;
      finished: boolean;
    }) => void
  ) => Promise<{ version: string; totalBytes: number }>;
  installAppUpdate?: () => Promise<void>;
}

interface Window {
  __TAURI_INTERNALS__?: unknown;
  __CONTROL_CENTER_URL__?: string;
  __CONTROL_CENTER_PORTAL_URL__?: string;
  __DESKTOP_TEST_BRIDGE__?: DesktopTestBridge;
}
