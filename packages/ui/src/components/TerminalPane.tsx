import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { useHarnessStore } from "../store/useHarnessStore.js";

export const TerminalPane: React.FC = () => {
  const { activeSessionId, client, togglePanel } = useHarnessStore();
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !activeSessionId) return;

    let disposed = false;
    let term: import("@xterm/xterm").Terminal | null = null;
    let ws: WebSocket | null = null;

    void (async () => {
      try {
        const [{ Terminal }, { FitAddon }] = await Promise.all([
          import("@xterm/xterm"),
          import("@xterm/addon-fit")
        ]);
        if (disposed) return;

        term = new Terminal({
          fontFamily: "var(--font-mono)",
          fontSize: 12,
          theme: {
            background: "#161513",
            foreground: "#eceae4"
          }
        });
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(el);
        fit.fit();

        const wsUrl = client.getTerminalWsUrl(activeSessionId);
        ws = new WebSocket(wsUrl);
        ws.onmessage = (ev) => {
          term?.write(String(ev.data));
        };
        ws.onerror = () => {
          term?.writeln("\r\n[Terminal WebSocket unavailable]");
        };
        term.onData((data) => {
          if (ws?.readyState === 1) {
            ws.send(JSON.stringify({ type: "input", data }));
          }
        });
      } catch {
        // Ignore in non-DOM test environment
      }
    })();

    return () => {
      disposed = true;
      ws?.close();
      term?.dispose();
    };
  }, [activeSessionId, client]);

  return (
    <section
      aria-label="Embedded Terminal"
      className="flex h-60 flex-col"
      style={{
        backgroundColor: "#161513",
        borderTop: "1px solid var(--border-subtle)"
      }}
    >
      <div className="flex h-8 items-center justify-between px-3 text-xs text-[#a8a399]">
        <span className="font-code">Terminal</span>
        <button type="button" onClick={() => togglePanel("terminal")}>
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div ref={containerRef} className="flex-1 overflow-hidden px-2 pb-2" />
    </section>
  );
};
