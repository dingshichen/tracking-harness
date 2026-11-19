import React, { useState } from "react";
import { Globe, MonitorPlay, X } from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

export const BuiltInBrowserPane: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const { pendingInterrupt, togglePanel, environment } = useHarnessStore();
  const [urlInput, setUrlInput] = useState("https://example.com");
  const [activeUrl, setActiveUrl] = useState("https://example.com");

  const vncUrl =
    pendingInterrupt?.kind === "takeover" ? pendingInterrupt.vncUrl : undefined;

  return (
    <section
      aria-label="Built-in Browser"
      className="flex h-full w-[420px] shrink-0 flex-col"
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderLeft: "1px solid var(--border-subtle)"
      }}
    >
      <header
        className="flex h-10 items-center justify-between gap-2 px-3 text-xs"
        style={{ borderBottom: "1px solid var(--border-subtle)" }}
      >
        <div className="flex items-center gap-1.5">
          {vncUrl ? (
            <MonitorPlay className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
          ) : (
            <Globe className="h-3.5 w-3.5" style={{ color: "var(--text-secondary)" }} />
          )}
          <span className="font-semibold">
            {vncUrl ? "Remote Takeover (noVNC)" : "Built-in Browser"}
          </span>
        </div>
        <button
          type="button"
          onClick={() => togglePanel("browser")}
          className="rounded p-1 hover:bg-[var(--bg-hover)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </header>

      {!vncUrl && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setActiveUrl(urlInput);
          }}
          className="flex items-center gap-1.5 px-2.5 py-1.5"
          style={{ borderBottom: "1px solid var(--border-subtle)" }}
        >
          <input
            type="url"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            className="font-code flex-1 rounded-lg px-2 py-1 text-[11px] outline-none"
            style={{ backgroundColor: "var(--bg-sidebar)" }}
          />
          <button
            type="submit"
            className="rounded-lg px-2.5 py-1 text-[11px] text-white"
            style={{ backgroundColor: "var(--accent)" }}
          >
            Go
          </button>
        </form>
      )}

      <div className="flex-1 overflow-hidden">
        {vncUrl && platformBridge.renderTakeoverViewport ? (
          platformBridge.renderTakeoverViewport({ vncUrl })
        ) : environment?.vncAvailable && platformBridge.renderTakeoverViewport ? (
          <div className="flex h-full flex-col items-center justify-center p-4 text-center text-xs" style={{ color: "var(--text-secondary)" }}>
            Remote GUI browser ready inside sandbox. Trigger a browser task or takeover to attach live noVNC stream.
          </div>
        ) : (
          <iframe
            title="Built-in Browser"
            src={activeUrl}
            sandbox="allow-scripts allow-same-origin allow-forms"
            className="h-full w-full border-0 bg-white"
          />
        )}
      </div>
    </section>
  );
};
