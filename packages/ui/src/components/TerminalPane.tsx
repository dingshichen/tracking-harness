import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";

export const TerminalPane: React.FC = () => {
  const { activeSessionId, client, togglePanel, showToast } = useHarnessStore();
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<import("@xterm/xterm").Terminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const ctxMenu = useOptionalContextMenu();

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
        termRef.current = term;
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(el);
        fit.fit();

        const wsUrl = client.getTerminalWsUrl(activeSessionId);
        ws = new WebSocket(wsUrl);
        wsRef.current = ws;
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
        // 在非 DOM 测试环境中忽略
      }
    })();

    return () => {
      disposed = true;
      wsRef.current = null;
      termRef.current = null;
      ws?.close();
      term?.dispose();
    };
  }, [activeSessionId, client]);

  return (
    <section
      aria-label="Embedded Terminal"
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        const sel = termRef.current?.getSelection() ?? "";
        ctxMenu.openContextMenu(e, [
          {
            id: "term-copy",
            label: "复制选中内容",
            shortcut: "Ctrl+C",
            disabled: !sel,
            onSelect: () => {
              void copyTextToClipboard(sel, showToast);
            }
          },
          {
            id: "term-paste",
            label: "粘贴到终端",
            onSelect: () => {
              void (async () => {
                try {
                  if (!navigator.clipboard?.readText) {
                    showToast("当前环境不支持直接读取剪贴板");
                    return;
                  }
                  const text = await navigator.clipboard.readText();
                  if (text && wsRef.current?.readyState === 1) {
                    wsRef.current.send(JSON.stringify({ type: "input", data: text }));
                  }
                } catch {
                  showToast("读取剪贴板失败，请使用快捷键粘贴");
                }
              })();
            }
          },
          {
            id: "term-clear",
            label: "清屏",
            onSelect: () => {
              termRef.current?.clear();
            }
          },
          { id: "term-div-1", type: "divider" },
          {
            id: "term-close",
            label: "关闭终端面板",
            onSelect: () => togglePanel("terminal")
          }
        ]);
      }}
      className="flex h-60 flex-col"
      style={{
        backgroundColor: "#161513",
        borderTop: "1px solid var(--border-subtle)"
      }}
    >
      <div className="flex h-8 items-center justify-between px-3 text-xs text-[#a8a399]">
        <span className="font-code">Terminal</span>
        <button
          type="button"
          title="Close terminal"
          aria-label="Close terminal"
          onClick={() => togglePanel("terminal")}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div ref={containerRef} className="flex-1 overflow-hidden px-2 pb-2" />
    </section>
  );
};
