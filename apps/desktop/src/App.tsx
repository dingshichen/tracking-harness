import React, { useEffect, useState } from "react";
import { WorkbenchLayout, type IPlatformBridge } from "@tracking-harness/ui";
import { resolveDesktopPlatformBridge } from "./desktop-bridge.js";

export const App: React.FC = () => {
  const [bridge, setBridge] = useState<IPlatformBridge | null>(null);

  useEffect(() => {
    void resolveDesktopPlatformBridge().then(setBridge);
  }, []);

  if (!bridge) {
    return (
      <div
        data-tauri-drag-region
        className="flex h-screen w-screen items-center justify-center text-xs opacity-60 select-none"
      >
        Starting Tracking Harness Desktop...
      </div>
    );
  }

  return <WorkbenchLayout platformBridge={bridge} />;
};
