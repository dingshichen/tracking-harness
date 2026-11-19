import type React from "react";

export type PlatformKind = "web" | "windows" | "macos" | "linux";

export interface PickedLocalFile {
  name: string;
  path?: string;
  mimeType?: string;
  contentBase64: string;
}

export interface IPlatformBridge {
  readonly platform: PlatformKind;
  readonly isDesktop: boolean;
  readonly defaultServerUrl: string;
  minimizeWindow?: () => Promise<void>;
  toggleMaximizeWindow?: () => Promise<void>;
  closeWindow?: () => Promise<void>;
  pickFolder?: () => Promise<string | null>;
  pickFiles?: () => Promise<PickedLocalFile[]>;
  openExternalUrl?: (url: string) => Promise<void>;
  renderTakeoverViewport?: (props: {
    vncUrl: string;
    onConnected?: () => void;
    onDisconnected?: () => void;
  }) => React.ReactNode;
}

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
    ...overrides,
    defaultServerUrl
  };
}
