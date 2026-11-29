import React, { useMemo } from "react";
import {
  createBrowserPlatformBridge,
  VncTakeoverViewport,
  WorkbenchLayout
} from "@tracking-harness/ui";

declare const __STARTUP_CONTROL_CENTER_URL__: string | undefined;
declare const __STARTUP_CONTROL_CENTER_PORTAL_URL__: string | undefined;

function resolveStartupControlCenterUrl(): string {
  const fromWindow =
    typeof window !== "undefined"
      ? (window as unknown as { __CONTROL_CENTER_URL__?: string }).__CONTROL_CENTER_URL__?.trim()
      : undefined;
  const fromViteEnv = import.meta.env.VITE_CONTROL_CENTER_URL?.trim();
  const fromStartupDefine =
    typeof __STARTUP_CONTROL_CENTER_URL__ === "string"
      ? __STARTUP_CONTROL_CENTER_URL__.trim()
      : "";
  const fromHarnessEnv = import.meta.env.VITE_HARNESS_URL?.trim();

  return (
    fromWindow ||
    fromViteEnv ||
    fromStartupDefine ||
    fromHarnessEnv ||
    (typeof window !== "undefined"
      ? `${window.location.protocol}//${window.location.hostname}:17721`
      : "http://127.0.0.1:17721")
  );
}

function resolveStartupControlCenterPortalUrl(): string | undefined {
  const fromWindow =
    typeof window !== "undefined"
      ? (window as unknown as { __CONTROL_CENTER_PORTAL_URL__?: string }).__CONTROL_CENTER_PORTAL_URL__?.trim()
      : undefined;
  const fromViteEnv = import.meta.env.VITE_CONTROL_CENTER_PORTAL_URL?.trim();
  const fromStartupDefine =
    typeof __STARTUP_CONTROL_CENTER_PORTAL_URL__ === "string"
      ? __STARTUP_CONTROL_CENTER_PORTAL_URL__.trim()
      : "";
  const resolved = fromWindow || fromViteEnv || fromStartupDefine;
  return resolved ? resolved.replace(/\/+$/, "") : undefined;
}

export const App: React.FC = () => {
  const bridge = useMemo(() => {
    const defaultControlCenter = resolveStartupControlCenterUrl();
    const defaultControlCenterPortalUrl = resolveStartupControlCenterPortalUrl();

    return createBrowserPlatformBridge({
      platform: "web",
      isDesktop: false,
      runtimeMode: "cloud",
      supportsCloudWorkspaces: true,
      deviceLabel: "Web 工作台",
      defaultServerUrl: import.meta.env.VITE_HARNESS_URL?.trim() || defaultControlCenter,
      defaultControlCenterUrl: defaultControlCenter,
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
  }, []);

  return <WorkbenchLayout platformBridge={bridge} />;
};
