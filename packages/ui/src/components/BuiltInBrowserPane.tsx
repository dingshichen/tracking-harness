import React, { useState } from "react";
import { Globe, MonitorPlay, X } from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessStore } from "../store/useHarnessStore.js";

/**
 * 校验并规范化内置浏览器地址栏 URL，仅放行 http/https 与 about:blank，
 * 避免 javascript:/data: 等伪协议在预览容器内执行。
 *
 * @author ding.shichen
 */
function normalizeSafeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "about:blank") return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

export const BuiltInBrowserPane: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const { pendingInterrupt, togglePanel, environment } = useHarnessStore();
  const [urlInput, setUrlInput] = useState("https://example.com");
  const [activeUrl, setActiveUrl] = useState("https://example.com");
  const [urlError, setUrlError] = useState<string | null>(null);

  const vncUrl =
    pendingInterrupt?.kind === "takeover" ? pendingInterrupt.vncUrl : undefined;

  return (
    <section
      aria-label="Built-in Browser"
      className="flex h-full w-[420px] max-w-full shrink-0 flex-col"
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
          title="Close built-in browser"
          aria-label="Close built-in browser"
          onClick={() => togglePanel("browser")}
          className="rounded p-1 hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </header>

      {!vncUrl && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const safeUrl = normalizeSafeBrowserUrl(urlInput);
            if (!safeUrl) {
              setUrlError("Enter a valid http:// or https:// URL.");
              return;
            }
            setUrlError(null);
            setActiveUrl(safeUrl);
          }}
          className="flex flex-col gap-1 px-2.5 py-1.5"
          style={{ borderBottom: "1px solid var(--border-subtle)" }}
        >
          <div className="flex items-center gap-1.5">
            <input
              type="url"
              aria-label="Browser address"
              placeholder="https://example.com"
              value={urlInput}
              onChange={(e) => {
                setUrlInput(e.target.value);
                if (urlError) setUrlError(null);
              }}
              className="font-code min-w-0 flex-1 rounded-lg px-2 py-1 text-[11px] outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                color: "var(--text-primary)",
                border: "1px solid var(--border-subtle)"
              }}
            />
            <button
              type="submit"
              title="Navigate to URL"
              className="rounded-lg px-2.5 py-1 text-[11px] text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
              style={{ backgroundColor: "var(--accent)" }}
            >
              Go
            </button>
          </div>
          {urlError && (
            <div role="alert" className="text-[11px] text-red-500">
              {urlError}
            </div>
          )}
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
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
            className="h-full w-full border-0 bg-white"
          />
        )}
      </div>
    </section>
  );
};
