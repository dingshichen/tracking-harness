import React, { useEffect, useRef, useState } from "react";
import { Eraser, GripHorizontal, X } from "lucide-react";
import type { ITheme } from "@xterm/xterm";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import { clearTerminal } from "../utils/terminal-clear.js";

export { clearTerminal };

type ConnectionStatus = "connecting" | "connected" | "disconnected";

const TERMINAL_THEMES: Record<"light" | "dark", ITheme> = {
  light: {
    background: "#f3f1ea",
    foreground: "#1f1e1d",
    cursor: "#c96442",
    cursorAccent: "#f3f1ea",
    selectionBackground: "#e4dfd2",
    black: "#1f1e1d",
    red: "#b42318",
    green: "#1b7f37",
    yellow: "#855a13",
    blue: "#245da8",
    magenta: "#87479b",
    cyan: "#16737a",
    white: "#f3f1ea",
    brightBlack: "#68635c",
    brightRed: "#c7352a",
    brightGreen: "#258a43",
    brightYellow: "#956b1e",
    brightBlue: "#3675c4",
    brightMagenta: "#a15cb2",
    brightCyan: "#218b91",
    brightWhite: "#1f1e1d"
  },
  dark: {
    background: "#161513",
    foreground: "#eceae4",
    cursor: "#d97757",
    cursorAccent: "#161513",
    selectionBackground: "#34322d",
    brightBlack: "#a8a399",
    brightWhite: "#eceae4"
  }
};

const MIN_TERMINAL_HEIGHT = 160;
const MAX_TERMINAL_HEIGHT = 640;
const TERMINAL_HEIGHT_KEY = "tracking-harness:terminal-height";
const STATUS_LABELS: Record<ConnectionStatus, string> = {
  connecting: "Connecting",
  connected: "Connected",
  disconnected: "Disconnected"
};

function clampTerminalHeight(value: number): number {
  const viewportMaximum = typeof window === "undefined" ? MAX_TERMINAL_HEIGHT : window.innerHeight - 160;
  return Math.min(
    Math.max(MIN_TERMINAL_HEIGHT, value),
    Math.max(MIN_TERMINAL_HEIGHT, Math.min(MAX_TERMINAL_HEIGHT, viewportMaximum))
  );
}

function readTerminalHeight(): number {
  try {
    return clampTerminalHeight(Number(globalThis.localStorage?.getItem(TERMINAL_HEIGHT_KEY)) || 240);
  } catch {
    return 240;
  }
}

export const TerminalPane: React.FC = () => {
  const { activeSessionId, client, theme, togglePanel, showToast } = useHarnessStore();
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<import("@xterm/xterm").Terminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const resizeRef = useRef<(() => void) | null>(null);
  const heightRef = useRef(240);
  const [height, setHeight] = useState(readTerminalHeight);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>(
    activeSessionId ? "connecting" : "disconnected"
  );
  const ctxMenu = useOptionalContextMenu();

  useEffect(() => {
    heightRef.current = height;
  }, [height]);

  const resizeHeight = (nextHeight: number, persist = false) => {
    const next = clampTerminalHeight(nextHeight);
    heightRef.current = next;
    setHeight(next);
    if (persist) {
      try {
        globalThis.localStorage?.setItem(TERMINAL_HEIGHT_KEY, String(next));
      } catch {
        // 禁用存储时仍保留当前会话中的终端高度。
      }
    }
  };

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    const startY = event.clientY;
    const startHeight = heightRef.current;
    const pointerId = event.pointerId;
    const handle = event.currentTarget;
    handle.setPointerCapture?.(pointerId);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";

    const onMove = (moveEvent: PointerEvent) => {
      resizeHeight(startHeight + startY - moveEvent.clientY);
    };
    const stop = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", stop);
      handle.removeEventListener("pointercancel", stop);
      handle.removeEventListener("lostpointercapture", stop);
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      try {
        globalThis.localStorage?.setItem(TERMINAL_HEIGHT_KEY, String(heightRef.current));
      } catch {
        // 禁用存储时仍保留当前会话中的终端高度。
      }
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
    handle.addEventListener("lostpointercapture", stop);
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !activeSessionId) {
      setConnectionStatus("disconnected");
      return;
    }

    let disposed = false;
    let frame: number | null = null;
    let observer: ResizeObserver | null = null;
    let term: import("@xterm/xterm").Terminal | null = null;
    let ws: WebSocket | null = null;
    let lastSentSize = "";
    setConnectionStatus("connecting");

    const sendResize = () => {
      if (!term || ws?.readyState !== WebSocket.OPEN || term.cols < 1 || term.rows < 1) return;
      const size = `${term.cols}:${term.rows}`;
      if (size === lastSentSize) return;
      lastSentSize = size;
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    };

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
          screenReaderMode: true,
          theme: TERMINAL_THEMES[useHarnessStore.getState().theme]
        });
        termRef.current = term;
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(el);

        const fitAndSync = () => {
          if (disposed || !term || el.clientWidth === 0 || el.clientHeight === 0) return;
          const dimensions = fit.proposeDimensions();
          if (!dimensions || dimensions.cols < 1 || dimensions.rows < 1) return;
          fit.fit();
          sendResize();
        };
        const scheduleFit = () => {
          if (frame !== null) cancelAnimationFrame(frame);
          frame = requestAnimationFrame(() => {
            frame = null;
            fitAndSync();
          });
        };
        resizeRef.current = scheduleFit;
        observer = new ResizeObserver(scheduleFit);
        observer.observe(el);
        fitAndSync();

        const wsUrl = client.resolveTerminalWsUrl
          ? await client.resolveTerminalWsUrl(activeSessionId)
          : client.getTerminalWsUrl(activeSessionId);
        if (disposed) return;
        ws = new WebSocket(wsUrl);
        wsRef.current = ws;
        ws.onopen = () => {
          if (disposed) return;
          lastSentSize = "";
          setConnectionStatus("connected");
          fitAndSync();
        };
        ws.onclose = () => {
          if (!disposed) setConnectionStatus("disconnected");
        };
        ws.onmessage = (ev) => {
          term?.write(String(ev.data));
        };
        ws.onerror = () => {
          if (!disposed) setConnectionStatus("disconnected");
          term?.writeln("\r\n[Terminal WebSocket unavailable]");
        };
        term.onData((data) => {
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "input", data }));
          }
        });
        term.onResize(sendResize);
      } catch {
        if (!disposed) {
          setConnectionStatus("disconnected");
          term?.writeln("\r\n[Terminal unavailable]");
        }
      }
    })();

    return () => {
      disposed = true;
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      resizeRef.current = null;
      termRef.current = null;
      wsRef.current = null;
      ws?.close();
      term?.dispose();
    };
  }, [activeSessionId, client]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = TERMINAL_THEMES[theme];
  }, [theme]);

  useEffect(() => {
    resizeRef.current?.();
  }, [height]);

  return (
    <section
      aria-label="Terminal"
      onContextMenu={(event) => {
        event.preventDefault();
        ctxMenu?.openContextMenu(event, [
          {
            id: "term-copy",
            label: "复制选中内容",
            disabled: !termRef.current?.hasSelection(),
            onSelect: () => {
              const text = termRef.current?.getSelection();
              if (text) void copyTextToClipboard(text).then((ok) => {
                if (ok) showToast("已复制终端选中内容");
                else showToast("复制失败，请使用系统快捷键复制");
              });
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
                  if (text && wsRef.current?.readyState === WebSocket.OPEN) {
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
              void clearTerminal(termRef.current);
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
      className="relative flex shrink-0 flex-col bg-[var(--bg-terminal)]"
      style={{
        height,
        borderTop: "1px solid var(--border-subtle)"
      }}
    >
      <div
        role="separator"
        aria-label="Resize terminal"
        aria-orientation="horizontal"
        aria-valuemin={MIN_TERMINAL_HEIGHT}
        aria-valuemax={MAX_TERMINAL_HEIGHT}
        aria-valuenow={height}
        title="Drag to resize terminal"
        tabIndex={0}
        className="group absolute inset-x-0 top-0 z-10 flex h-2 cursor-row-resize items-center justify-center outline-none"
        onPointerDown={startResize}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 48 : 16;
          let nextHeight: number | null = null;
          if (event.key === "ArrowUp") nextHeight = height + step;
          if (event.key === "ArrowDown") nextHeight = height - step;
          if (event.key === "Home") nextHeight = MIN_TERMINAL_HEIGHT;
          if (event.key === "End") nextHeight = MAX_TERMINAL_HEIGHT;
          if (nextHeight !== null) {
            event.preventDefault();
            resizeHeight(nextHeight, true);
          }
        }}
      >
        <GripHorizontal className="h-3 w-5 text-[var(--text-muted)] opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
      </div>
      <div className="flex h-9 shrink-0 items-center justify-between px-3 text-xs text-[var(--text-secondary)]">
        <div className="flex items-center gap-2">
          <span className="font-code">Terminal</span>
          <span
            role="status"
            aria-label={`Terminal connection: ${STATUS_LABELS[connectionStatus]}`}
            className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]"
          >
            <span
              data-testid="terminal-connection-dot"
              className="h-1.5 w-1.5 rounded-full"
              style={{
                backgroundColor:
                  connectionStatus === "connected"
                    ? "var(--diff-add-fg)"
                    : connectionStatus === "connecting"
                      ? "#b8872e"
                      : "var(--text-muted)"
              }}
            />
            {STATUS_LABELS[connectionStatus]}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Clear terminal"
            aria-label="Clear terminal"
            className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            onClick={() => {
              void clearTerminal(termRef.current);
            }}
          >
            <Eraser className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Close terminal"
            aria-label="Close terminal"
            className="rounded p-1 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            onClick={() => togglePanel("terminal")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <div ref={containerRef} className="min-h-0 flex-1 overflow-hidden px-2 pb-2" />
    </section>
  );
};
