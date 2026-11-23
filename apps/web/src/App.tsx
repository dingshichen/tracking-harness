import React, { useMemo } from "react";
import { createBrowserPlatformBridge, WorkbenchLayout } from "@tracking-harness/ui";
import { VncTakeoverViewport } from "./components/VncTakeoverViewport.js";

export const App: React.FC = () => {
  const bridge = useMemo(() => {
    const defaultControlCenter =
      import.meta.env.VITE_CONTROL_CENTER_URL ||
      import.meta.env.VITE_HARNESS_URL ||
      (typeof window !== "undefined" ? `${window.location.protocol}//${window.location.hostname}:14400` : "http://127.0.0.1:14400");

    return createBrowserPlatformBridge({
      platform: "web",
      isDesktop: false,
      defaultServerUrl: import.meta.env.VITE_HARNESS_URL || defaultControlCenter,
      defaultControlCenterUrl: defaultControlCenter,
      requireControlCenterAuth: true,
      renderTakeoverViewport: ({ vncUrl, onConnected, onDisconnected }) => (
        <VncTakeoverViewport
          vncUrl={vncUrl}
          onConnected={onConnected}
          onDisconnected={onDisconnected}
        />
      )
    });
  }, []);

  return <WorkbenchLayout platformBridge={bridge} />;
};
