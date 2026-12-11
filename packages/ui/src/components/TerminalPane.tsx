import React, { useCallback, useEffect, useRef, useState } from "react";
import { Eraser, GripHorizontal, Plus, RotateCw, X } from "lucide-react";
import type { ITheme } from "@xterm/xterm";
import {
  useHarnessStore,
  type TerminalConnectionStatus,
  type TerminalTabItem
} from "../store/useHarnessStore.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import {
  ExpandedPaneLeftSidebarButton,
  ExpandedPaneWindowControls,
  PaneExpandToggleButton,
  useExpandedPane
} from "./PaneExpandControls.js";
import { clearTerminal } from "../utils/terminal-clear.js";

export { clearTerminal };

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
const STATUS_LABELS: Record<TerminalConnectionStatus, string> = {
  connecting: "连接中",
  connected: "已连接",
  disconnected: "已断开"
};

function getStatusDotClass(status: TerminalConnectionStatus): string {
  if (status === "connected") return "bg-diff-add-fg";
  if (status === "connecting") return "bg-warn";
  return "bg-fg-muted";
}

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

interface TerminalRuntimeHandle {
  term: import("@xterm/xterm").Terminal | null;
  ws: WebSocket | null;
  fitAndSync: (() => void) | null;
}

interface TerminalTabViewportProps {
  sessionId: string;
  tab: TerminalTabItem;
  active: boolean;
  expanded: boolean;
  hidden: boolean;
  height: number;
  autoFocusOnActivate: boolean;
  onRegisterHandle: (terminalId: string, handle: TerminalRuntimeHandle | null) => void;
  onStatusChange: (sessionId: string, terminalId: string, status: TerminalConnectionStatus) => void;
}

/**
 * 单个终端标签页的独立保活视图，各自持有独立的 xterm 实例与 WebSocket 连接；
 * 切换标签时仅切换显隐，完整保留输出滚动缓冲与连接状态。
 *
 * @author ding.shichen
 */
const TerminalTabViewport: React.FC<TerminalTabViewportProps> = ({
  sessionId,
  tab,
  active,
  expanded,
  hidden,
  height,
  autoFocusOnActivate,
  onRegisterHandle,
  onStatusChange
}) => {
  const client = useHarnessStore((s) => s.client);
  const theme = useHarnessStore((s) => s.theme);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<import("@xterm/xterm").Terminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const activeRef = useRef(active);
  const autoFocusRef = useRef(autoFocusOnActivate);

  useEffect(() => {
    activeRef.current = active;
    autoFocusRef.current = autoFocusOnActivate;
  }, [active, autoFocusOnActivate]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !sessionId) {
      onStatusChange(sessionId, tab.id, "disconnected");
      return;
    }

    let disposed = false;
    let frame: number | null = null;
    let observer: ResizeObserver | null = null;
    let term: import("@xterm/xterm").Terminal | null = null;
    let ws: WebSocket | null = null;
    let lastSentSize = "";
    onStatusChange(sessionId, tab.id, "connecting");

    const publishHandle = () => {
      onRegisterHandle(tab.id, {
        term,
        ws,
        fitAndSync: fitRef.current
      });
    };

    const sendResize = () => {
      if (!term || ws?.readyState !== WebSocket.OPEN || term.cols < 1 || term.rows < 1) return;
      const size = `${term.cols}:${term.rows}`;
      if (size === lastSentSize) return;
      lastSentSize = size;
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    };

    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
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
        fitRef.current = scheduleFit;
        publishHandle();

        observer = new ResizeObserver(scheduleFit);
        observer.observe(el);
        fitAndSync();
        if (activeRef.current && autoFocusRef.current) {
          term.focus();
        }

        let reconnectAttempt = 0;
        const maxAutoReconnects = 5;

        const connectTerminalWs = async (isRetry = false) => {
          if (disposed) return;
          try {
            const wsUrl = client.resolveTerminalWsUrl
              ? await client.resolveTerminalWsUrl(sessionId, tab.id)
              : client.getTerminalWsUrl(sessionId, tab.id);
            if (disposed) return;

            const nextWs = new WebSocket(wsUrl);
            ws = nextWs;
            wsRef.current = nextWs;
            publishHandle();

            let opened = false;
            nextWs.onopen = () => {
              if (disposed || ws !== nextWs) return;
              opened = true;
              reconnectAttempt = 0;
              lastSentSize = "";
              onStatusChange(sessionId, tab.id, "connected");
              fitAndSync();
            };
            nextWs.onclose = (ev) => {
              if (disposed || ws !== nextWs) return;
              onStatusChange(sessionId, tab.id, "disconnected");
              const code = ev?.code;
              // 服务端平滑重启(1012)或短暂网络中断(1006)时自动静默重连复用沙箱内持久 PTY；
              // 4408 表示会话空间已因闲置停机，切勿自动重连唤醒容器，等待用户手动重连。
              const shouldAutoReconnect =
                code === 1012 ||
                (opened &&
                  typeof code === "number" &&
                  code !== 1000 &&
                  code !== 4404 &&
                  code !== 4408 &&
                  code !== 4000);
              if (shouldAutoReconnect && reconnectAttempt < maxAutoReconnects) {
                const delayMs =
                  code === 1012
                    ? 400 + Math.floor(Math.random() * 500)
                    : Math.min(4_000, 600 * Math.pow(2, reconnectAttempt));
                reconnectAttempt += 1;
                reconnectTimer = setTimeout(() => {
                  reconnectTimer = null;
                  void connectTerminalWs(true);
                }, delayMs);
              }
            };
            nextWs.onmessage = (ev) => {
              if (ws === nextWs) {
                term?.write(String(ev.data));
              }
            };
            nextWs.onerror = () => {
              if (disposed || ws !== nextWs) return;
              onStatusChange(sessionId, tab.id, "disconnected");
              if (!isRetry && reconnectAttempt === 0) {
                term?.writeln("\r\n[终端 WebSocket 连接不可用]");
              }
            };
          } catch {
            if (disposed) return;
            onStatusChange(sessionId, tab.id, "disconnected");
            if (reconnectAttempt < maxAutoReconnects && isRetry) {
              const delayMs = Math.min(4_000, 600 * Math.pow(2, reconnectAttempt));
              reconnectAttempt += 1;
              reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                void connectTerminalWs(true);
              }, delayMs);
            } else if (!isRetry) {
              term?.writeln("\r\n[终端不可用]");
            }
          }
        };

        term.onData((data) => {
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "input", data }));
          }
        });
        term.onResize(sendResize);
        await connectTerminalWs(false);
      } catch {
        if (!disposed) {
          onStatusChange(sessionId, tab.id, "disconnected");
          term?.writeln("\r\n[终端不可用]");
        }
      }
    })();

    return () => {
      disposed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      fitRef.current = null;
      termRef.current = null;
      wsRef.current = null;
      onRegisterHandle(tab.id, null);
      ws?.close();
      term?.dispose();
    };
  }, [sessionId, tab.id, tab.reconnectNonce, client, onRegisterHandle, onStatusChange]);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = TERMINAL_THEMES[theme];
    }
  }, [theme]);

  useEffect(() => {
    if (active && !hidden) {
      fitRef.current?.();
      if (autoFocusOnActivate) {
        termRef.current?.focus();
      }
    }
  }, [active, expanded, hidden, height, autoFocusOnActivate]);

  return (
    <div
      ref={containerRef}
      data-testid={`terminal-viewport-${tab.id}`}
      data-terminal-active={active ? "true" : "false"}
      aria-hidden={!active}
      className={active ? "min-h-0 flex-1 overflow-hidden px-2 pb-2" : "hidden"}
    />
  );
};

export const TerminalPane: React.FC<{ hidden?: boolean }> = ({ hidden = false }) => {
  const {
    activeSessionId,
    togglePanel,
    showToast,
    terminalTabsBySession,
    activeTerminalIdBySession,
    syncSessionTerminals,
    createTerminalTab,
    selectTerminalTab,
    renameTerminalTab,
    closeTerminalTab,
    closeOtherTerminalTabs,
    setTerminalTabStatus,
    reconnectTerminalTab
  } = useHarnessStore();
  const { isExpanded } = useExpandedPane("terminal");

  const handlesRef = useRef<Map<string, TerminalRuntimeHandle>>(new Map());
  const syncedSessionRef = useRef<string | null>(null);
  const heightRef = useRef(240);
  const [height, setHeight] = useState(readTerminalHeight);
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [focusOnTabActivate, setFocusOnTabActivate] = useState(false);
  const editInputRef = useRef<HTMLInputElement>(null);
  const activeRenameIdRef = useRef<string | null>(null);
  const ctxMenu = useOptionalContextMenu();

  const tabs = activeSessionId ? (terminalTabsBySession[activeSessionId] ?? []) : [];
  const activeTabId = activeSessionId
    ? (activeTerminalIdBySession[activeSessionId] ?? tabs[0]?.id ?? null)
    : null;
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null;
  const connectionStatus: TerminalConnectionStatus | null =
    activeSessionId && activeTab ? activeTab.status : null;
  const showHeaderConnectionStatus =
    connectionStatus === "connecting" || connectionStatus === "disconnected";

  useEffect(() => {
    heightRef.current = height;
  }, [height]);

  useEffect(() => {
    if (!activeSessionId) {
      syncedSessionRef.current = null;
      return;
    }
    if (syncedSessionRef.current === activeSessionId) return;
    syncedSessionRef.current = activeSessionId;
    activeRenameIdRef.current = null;
    setEditingTabId(null);
    setFocusOnTabActivate(false);
    void syncSessionTerminals(activeSessionId);
  }, [activeSessionId, syncSessionTerminals]);

  useEffect(() => {
    if (editingTabId) {
      editInputRef.current?.focus();
      editInputRef.current?.select();
    }
  }, [editingTabId]);

  const registerHandle = useCallback(
    (terminalId: string, handle: TerminalRuntimeHandle | null) => {
      if (handle) {
        handlesRef.current.set(terminalId, handle);
      } else {
        handlesRef.current.delete(terminalId);
      }
    },
    []
  );

  const getActiveHandle = (): TerminalRuntimeHandle | undefined =>
    activeTab ? handlesRef.current.get(activeTab.id) : undefined;

  const clearActiveTerminal = async (targetId?: string) => {
    const id = targetId ?? activeTab?.id;
    if (!id) return;
    const handle = handlesRef.current.get(id);
    if (!handle) return;
    await clearTerminal(handle.term);
    if (handle.ws?.readyState === WebSocket.OPEN) {
      handle.ws.send(JSON.stringify({ type: "clear" }));
    }
  };

  const handleNewTab = () => {
    if (!activeSessionId) return;
    setFocusOnTabActivate(true);
    createTerminalTab(activeSessionId);
  };

  const handleSelectTab = (terminalId: string) => {
    if (!activeSessionId) return;
    setFocusOnTabActivate(true);
    selectTerminalTab(activeSessionId, terminalId);
  };

  const startRename = (tab: TerminalTabItem) => {
    activeRenameIdRef.current = tab.id;
    setEditingTabId(tab.id);
    setEditingTitle(tab.title);
  };

  const commitRename = () => {
    const targetId = activeRenameIdRef.current;
    activeRenameIdRef.current = null;
    setEditingTabId(null);
    if (!activeSessionId || !targetId) return;
    const trimmed = editingTitle.trim();
    if (trimmed) {
      void renameTerminalTab(activeSessionId, targetId, trimmed);
    }
  };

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

  return (
    <section
      aria-label="终端"
      data-pane-expanded={isExpanded ? "true" : "false"}
      onContextMenu={(event) => {
        if (event.defaultPrevented) return;
        event.preventDefault();
        const activeHandle = getActiveHandle();
        ctxMenu?.openContextMenu(event, [
          {
            id: "term-copy",
            label: "复制选中内容",
            disabled: !activeHandle?.term?.hasSelection(),
            onSelect: () => {
              const text = activeHandle?.term?.getSelection();
              if (text) {
                void copyTextToClipboard(text).then((ok) => {
                  if (ok) showToast("已复制终端选中内容");
                  else showToast("复制失败，请使用系统快捷键复制");
                });
              }
            }
          },
          {
            id: "term-paste",
            label: "粘贴到终端",
            disabled: !activeHandle?.ws || activeHandle.ws.readyState !== WebSocket.OPEN,
            onSelect: () => {
              void (async () => {
                try {
                  if (!navigator.clipboard?.readText) {
                    showToast("当前环境不支持直接读取剪贴板");
                    return;
                  }
                  const text = await navigator.clipboard.readText();
                  if (text && activeHandle?.ws?.readyState === WebSocket.OPEN) {
                    activeHandle.ws.send(JSON.stringify({ type: "input", data: text }));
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
            disabled: !activeTab,
            onSelect: () => {
              void clearActiveTerminal();
            }
          },
          { id: "term-div-new", type: "divider" },
          {
            id: "term-new-tab",
            label: "新建终端标签",
            disabled: !activeSessionId,
            onSelect: handleNewTab
          },
          ...(activeTab && activeSessionId
            ? [
                {
                  id: "term-rename-active",
                  label: "重命名当前终端",
                  onSelect: () => startRename(activeTab)
                },
                {
                  id: "term-close-tab",
                  label: "关闭当前终端",
                  onSelect: () => {
                    void closeTerminalTab(activeSessionId, activeTab.id);
                  }
                }
              ]
            : []),
          { id: "term-div-1", type: "divider" },
          {
            id: "term-close",
            label: "关闭终端面板",
            onSelect: () => togglePanel("terminal")
          }
        ]);
      }}
      className={
        hidden
          ? "hidden"
          : isExpanded
            ? "relative flex h-full min-h-0 w-full flex-1 flex-col bg-terminal"
            : "relative flex shrink-0 flex-col bg-terminal border-t border-subtle"
      }
      style={hidden || isExpanded ? undefined : { height }}
    >
      {!isExpanded && (
      <div
        role="separator"
        aria-label="调整终端高度"
        aria-orientation="horizontal"
        aria-valuemin={MIN_TERMINAL_HEIGHT}
        aria-valuemax={MAX_TERMINAL_HEIGHT}
        aria-valuenow={height}
        title="拖拽调整终端高度"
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
        <GripHorizontal className="h-3 w-5 text-fg-muted opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
      </div>
      )}

      <div
        data-tauri-drag-region={isExpanded ? true : undefined}
        className={`flex shrink-0 items-center justify-between gap-2 px-3 text-xs text-fg-secondary border-b border-subtle ${
          isExpanded ? "h-11" : "h-9"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <ExpandedPaneLeftSidebarButton pane="terminal" />
          <div
            role="tablist"
            aria-label="终端标签页"
            className="slim-scroll flex min-w-0 items-center gap-1 overflow-x-auto py-0.5"
          >
            {tabs.map((tab, index) => {
              const isActive = activeTab?.id === tab.id;
              const isEditing = editingTabId === tab.id;
              return (
                <div
                  key={tab.id}
                  data-testid={`terminal-tab-item-${tab.id}`}
                  onContextMenu={(event) => {
                    if (!ctxMenu || !activeSessionId) return;
                    event.preventDefault();
                    event.stopPropagation();
                    ctxMenu.openContextMenu(event, [
                      {
                        id: `tab-rename-${tab.id}`,
                        label: "重命名终端",
                        onSelect: () => startRename(tab)
                      },
                      {
                        id: `tab-reconnect-${tab.id}`,
                        label: "重新连接终端",
                        onSelect: () => {
                          setFocusOnTabActivate(true);
                          selectTerminalTab(activeSessionId, tab.id);
                          reconnectTerminalTab(activeSessionId, tab.id);
                        }
                      },
                      {
                        id: `tab-clear-${tab.id}`,
                        label: "清空此终端",
                        onSelect: () => {
                          void clearActiveTerminal(tab.id);
                        }
                      },
                      { id: `tab-div-${tab.id}`, type: "divider" },
                      {
                        id: `tab-close-${tab.id}`,
                        label: "关闭此终端",
                        onSelect: () => {
                          void closeTerminalTab(activeSessionId, tab.id);
                        }
                      },
                      {
                        id: `tab-close-others-${tab.id}`,
                        label: "关闭其他终端",
                        disabled: tabs.length <= 1,
                        onSelect: () => {
                          void closeOtherTerminalTabs(activeSessionId, tab.id);
                        }
                      }
                    ]);
                  }}
                  className={`group/tab flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 transition-colors border ${isActive ? "bg-elevated" : "bg-transparent"} ${isActive ? "text-fg" : "text-fg-secondary"} ${isActive ? "border-subtle" : "border-transparent"}`}
                >
                  {isEditing ? (
                    <div className="flex items-center gap-1.5 px-0.5">
                      <span
                        data-testid={`terminal-tab-dot-${tab.id}`}
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${getStatusDotClass(tab.status)}`}
                      />
                      <input
                        ref={editInputRef}
                        type="text"
                        aria-label={`重命名 ${tab.title}`}
                        value={editingTitle}
                        onChange={(e) => setEditingTitle(e.target.value)}
                        onBlur={commitRename}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                            e.preventDefault();
                            commitRename();
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            activeRenameIdRef.current = null;
                            setEditingTabId(null);
                          }
                        }}
                        className="font-code w-24 rounded bg-hover px-1 py-0.5 text-[11px] text-fg outline-none"
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      title={`${tab.title} (${STATUS_LABELS[tab.status]})`}
                      onClick={() => handleSelectTab(tab.id)}
                      onDoubleClick={(e) => {
                        e.preventDefault();
                        startRename(tab);
                      }}
                      onKeyDown={(e) => {
                        if (!activeSessionId || tabs.length === 0) return;
                        if (e.key === "F2") {
                          e.preventDefault();
                          startRename(tab);
                        } else if (e.key === "ArrowRight") {
                          e.preventDefault();
                          const next = tabs[(index + 1) % tabs.length]!;
                          handleSelectTab(next.id);
                        } else if (e.key === "ArrowLeft") {
                          e.preventDefault();
                          const prev = tabs[(index - 1 + tabs.length) % tabs.length]!;
                          handleSelectTab(prev.id);
                        }
                      }}
                      className="flex items-center gap-1.5 rounded px-1 py-0.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-accent"
                    >
                      <span
                        data-testid={`terminal-tab-dot-${tab.id}`}
                        aria-label={`${tab.title}: ${STATUS_LABELS[tab.status]}`}
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${getStatusDotClass(tab.status)}`}
                      />
                      <span className="font-code max-w-[140px] truncate text-[11px] font-medium">
                        {tab.title}
                      </span>
                    </button>
                  )}

                  {activeSessionId && (
                    <button
                      type="button"
                      title={`关闭 ${tab.title}`}
                      aria-label={`关闭 ${tab.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (editingTabId === tab.id) setEditingTabId(null);
                        void closeTerminalTab(activeSessionId, tab.id);
                      }}
                      className={`rounded p-0.5 transition-colors hover:bg-hover hover:text-fg ${
                        isActive ? "opacity-75 hover:opacity-100" : "opacity-50 group-hover/tab:opacity-100"
                      }`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {activeSessionId && (
            <button
              type="button"
              title="新建终端"
              aria-label="新建终端"
              onClick={handleNewTab}
              className="shrink-0 rounded p-1 transition-colors hover:bg-hover hover:text-fg"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {showHeaderConnectionStatus && connectionStatus && (
            <span
              role="status"
              aria-label={`终端连接：${STATUS_LABELS[connectionStatus]}`}
              className="flex items-center gap-1.5 text-[11px] text-fg-muted"
            >
              <span
                data-testid="terminal-connection-dot"
                className={`h-1.5 w-1.5 rounded-full ${getStatusDotClass(connectionStatus)}`}
              />
              {STATUS_LABELS[connectionStatus]}
            </span>
          )}

          {activeSessionId && activeTab && connectionStatus === "disconnected" && (
            <button
              type="button"
              title="重连终端"
              aria-label="重连终端"
              className="rounded p-1 transition-colors hover:bg-hover hover:text-fg"
              onClick={() => {
                setFocusOnTabActivate(true);
                reconnectTerminalTab(activeSessionId, activeTab.id);
              }}
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>
          )}

          <button
            type="button"
            title="清空终端"
            aria-label="清空终端"
            className="rounded p-1 transition-colors hover:bg-hover hover:text-fg"
            onClick={() => {
              void clearActiveTerminal();
            }}
          >
            <Eraser className="h-3.5 w-3.5" />
          </button>
          <PaneExpandToggleButton pane="terminal" />
          <button
            type="button"
            title="关闭终端"
            aria-label="关闭终端"
            className="rounded p-1 transition-colors hover:bg-hover hover:text-fg"
            onClick={() => togglePanel("terminal")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
          <ExpandedPaneWindowControls pane="terminal" />
        </div>
      </div>

      {activeSessionId && tabs.length > 0 ? (
        tabs.map((tab) => (
          <TerminalTabViewport
            key={`${activeSessionId}:${tab.id}`}
            sessionId={activeSessionId}
            tab={tab}
            active={activeTab?.id === tab.id}
            expanded={isExpanded}
            hidden={hidden}
            height={height}
            autoFocusOnActivate={focusOnTabActivate}
            onRegisterHandle={registerHandle}
            onStatusChange={setTerminalTabStatus}
          />
        ))
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-xs text-fg-muted">
          <span>{activeSessionId ? "暂无活跃终端标签页。" : "请先选择或新建一个会话以打开终端。"}</span>
          {activeSessionId && (
            <button
              type="button"
              onClick={handleNewTab}
              className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors hover:bg-hover bg-elevated text-fg border border-subtle"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建终端</span>
            </button>
          )}
        </div>
      )}
    </section>
  );
};
