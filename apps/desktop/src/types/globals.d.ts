declare module "@novnc/novnc" {
  export default class RFB {
    scaleViewport: boolean;
    resizeSession: boolean;
    constructor(
      target: HTMLElement,
      url: string,
      options?: {
        shared?: boolean;
        credentials?: { username?: string; password?: string; target?: string };
      }
    );
    addEventListener(type: "connect" | "disconnect", listener: () => void): void;
    removeEventListener(type: "connect" | "disconnect", listener: () => void): void;
    disconnect(): void;
  }
}

declare const __STARTUP_CONTROL_CENTER_URL__: string | undefined;

interface ElectronBridgeApi {
  platform: "linux" | "win32" | "darwin";
  minimizeWindow: () => Promise<void>;
  toggleMaximizeWindow: () => Promise<void>;
  closeWindow: () => Promise<void>;
  pickFolder: () => Promise<string | null>;
  pickFiles: () => Promise<Array<{ name: string; path: string; contentBase64: string }>>;
  getDaemonUrl: () => Promise<string>;
  getControlCenterUrl?: () => Promise<string | null>;
  openExternalUrl: (url: string) => Promise<void>;
  loadAuthSession?: () => Promise<{ controlCenterUrl: string; refreshToken: string } | null>;
  saveAuthSession?: (
    session: { controlCenterUrl: string; refreshToken: string } | null
  ) => Promise<void>;
}

interface Window {
  __TAURI_INTERNALS__?: unknown;
  __CONTROL_CENTER_URL__?: string;
  electronAPI?: ElectronBridgeApi;
}
