import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import {
  AlertTriangle,
  Download,
  EyeOff,
  MessageSquareDashed,
  PanelLeftOpen,
  PanelRightOpen,
  RefreshCw,
  Share2,
  WifiOff,
  X
} from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessRuntime } from "../runtime/useHarnessRuntime.js";
import {
  resolveActiveSession,
  resolveRightPaneVisibility,
  useHarnessStore
} from "../store/useHarnessStore.js";
import { formatSessionTitleForDisplay, formatViewDensityLabel } from "../utils/labels.js";
import { ArtifactsPane } from "./ArtifactsPane.js";
import { BuiltInBrowserPane } from "./BuiltInBrowserPane.js";
import { ChatThread } from "./ChatThread.js";
import { ComposerDock } from "./ComposerDock.js";
import {
  buildEditableContextMenuItems,
  ContextMenuProvider,
  copyTextToClipboard,
  isTextEditableElement,
  useContextMenu
} from "./ContextMenu.js";
import { DiffReviewerPane } from "./DiffReviewerPane.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";
import { FileTreePane } from "./FileTreePane.js";
import { LeftSidebar } from "./LeftSidebar.js";
import { LoginView } from "./LoginView.js";
import {
  CustomizeModal,
  RoutinesModal,
  SearchModal,
  SettingsModal
} from "./Modals.js";
import { OrgShareModal, OrgSharePreviewModal } from "./OrgShareModals.js";
import { RightInspector } from "./RightInspector.js";
import { SideChatDrawer } from "./SideChatDrawer.js";
import { TerminalPane } from "./TerminalPane.js";
import { TraceInspectorPane } from "./TraceInspectorPane.js";
import { WorktreeCleanupDialog } from "./WorktreeCleanupDialog.js";

export const WORKBENCH_LAYOUT_WIDTHS = {
  leftSidebar: 264,
  rightInspector: 308,
  sideChatWide: 360,
  sideChatCompact: 280,
  fileTree: 288,
  minConversation: 420,
  minRightSplit: 260
} as const;

export interface WorkspacePaneLayoutInput {
  viewportWidth: number;
  compactWorkspace: boolean;
  leftSidebarOpen: boolean;
  rightInspectorOpen: boolean;
  sideChatOpen: boolean;
  showFiles: boolean;
  hasRightSplit: boolean;
}

export interface WorkspacePaneLayoutResult {
  renderLeftSidebarInline: boolean;
  renderRightInspectorInline: boolean;
  renderFilesPane: boolean;
  availableMainWidthPx: number;
}

/**
 * 协调多面板并发时的水平宽度预算：
 * 优先保障主对话列（>= 420px）与右侧主分屏面板（Artifact / Diff / Browser >= 260px）的可用宽度，
 * 在空间不足时依次按优先级自动收敛 FileTreePane 与非紧凑屏左侧栏，避免压窄 Diff 顶栏折字或标题消失。
 *
 * @author ding.shichen
 */
export function resolveWorkspacePaneLayout(
  input: WorkspacePaneLayoutInput
): WorkspacePaneLayoutResult {
  const {
    viewportWidth,
    compactWorkspace,
    leftSidebarOpen,
    rightInspectorOpen,
    sideChatOpen,
    showFiles,
    hasRightSplit
  } = input;

  let renderLeftSidebarInline = !compactWorkspace && leftSidebarOpen;
  const renderRightInspectorInline =
    !compactWorkspace && !sideChatOpen && rightInspectorOpen;

  const sideChatWidth = sideChatOpen
    ? compactWorkspace
      ? WORKBENCH_LAYOUT_WIDTHS.sideChatCompact
      : WORKBENCH_LAYOUT_WIDTHS.sideChatWide
    : 0;

  const computeMainWidth = (leftInline: boolean) =>
    viewportWidth -
    (leftInline ? WORKBENCH_LAYOUT_WIDTHS.leftSidebar : 0) -
    (renderRightInspectorInline ? WORKBENCH_LAYOUT_WIDTHS.rightInspector : 0) -
    sideChatWidth;

  let availableMainWidthPx = computeMainWidth(renderLeftSidebarInline);

  const effectiveShowFiles = showFiles && !(compactWorkspace && sideChatOpen);
  const requiredCoreMainWidth =
    WORKBENCH_LAYOUT_WIDTHS.minConversation +
    (hasRightSplit ? WORKBENCH_LAYOUT_WIDTHS.minRightSplit : 0);
  const requiredTargetWidth =
    requiredCoreMainWidth +
    (effectiveShowFiles ? WORKBENCH_LAYOUT_WIDTHS.fileTree : 0);

  // 优先收敛左侧导航栏（保留顶栏展开按钮供按需呼出），保全已显式打开的文件树与右侧分屏面板
  if (renderLeftSidebarInline && availableMainWidthPx < requiredTargetWidth) {
    renderLeftSidebarInline = false;
    availableMainWidthPx = computeMainWidth(false);
  }

  // 收起左侧栏后若仍不足以同时容纳主对话区、右侧分屏面板与文件树，则自动收敛文件树
  const requiredWithFilesWidth =
    requiredCoreMainWidth + WORKBENCH_LAYOUT_WIDTHS.fileTree;
  const renderFilesPane =
    effectiveShowFiles && availableMainWidthPx >= requiredWithFilesWidth;

  return {
    renderLeftSidebarInline,
    renderRightInspectorInline,
    renderFilesPane,
    availableMainWidthPx
  };
}

const WorkbenchShell: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const {
    init,
    bootstrapControlCenter,
    authStatus,
    executionMode,
    refreshSessions,
    refreshActiveCloudSessions,
    leftSidebarOpen,
    toggleLeftSidebar,
    rightInspectorOpen,
    toggleRightInspector,
    setRightInspectorOpen,
    viewDensity,
    cycleViewDensity,
    openPanels,
    togglePanel,
    openBrowserPanel,
    pendingInterrupt,
    activeSessionStatus,
    sideChatOpen,
    searchModalOpen,
    customizeModalOpen,
    routinesModalOpen,
    settingsModalOpen,
    shareModalOpen,
    sharedPreviewOpen,
    openShareModal,
    worktreeCleanupModal,
    closeWorktreeCleanupModal,
    setModalOpen,
    activeArtifactId,
    sessions,
    activeEphemeralSession,
    pendingSessionIsEphemeral,
    activeSessionId,
    artifacts,
    connected,
    connectionError,
    client,
    theme,
    toggleTheme,
    setPlatformBridge,
    createNewSession,
    closeEphemeralSession,
    exportSession,
    insertIntoComposer,
    sendSideChat,
    toastMessage,
    showToast,
    deepLinkError,
    clearDeepLinkError,
    cloudSyncStatus,
    cloudSyncError,
    sessionSyncById,
    sessionSyncConflict,
    dismissedSyncBannerSessionId,
    localContinueSessionIds,
    retrySessionSync,
    resolveSessionSyncConflict,
    setCloudSyncOffline
  } = useHarnessStore();

  const { openContextMenu } = useContextMenu();
  const requiresCcAuth = Boolean(
    platformBridge.requireControlCenterAuth || platformBridge.defaultControlCenterUrl
  );

  useEffect(() => {
    setPlatformBridge(platformBridge);
  }, [platformBridge, setPlatformBridge]);

  useEffect(() => {
    return () => {
      if (platformBridge.isDesktop) {
        void platformBridge.setPreventSleep?.(false).catch(() => {});
      }
    };
  }, [platformBridge]);

  useEffect(() => {
    if (requiresCcAuth) {
      void bootstrapControlCenter(platformBridge);
    } else {
      void init(platformBridge.defaultServerUrl);
    }
  }, [bootstrapControlCenter, init, platformBridge, requiresCcAuth]);

  useEffect(() => {
    if (authStatus !== "authenticated") return;
    const syncRemoteState = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      void refreshActiveCloudSessions();
      if (executionMode === "cloud" && connected) {
        void refreshSessions();
      }
    };
    const timer = window.setInterval(syncRemoteState, 3500);
    window.addEventListener("focus", syncRemoteState);
    document.addEventListener("visibilitychange", syncRemoteState);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", syncRemoteState);
      document.removeEventListener("visibilitychange", syncRemoteState);
    };
  }, [authStatus, connected, executionMode, refreshActiveCloudSessions, refreshSessions]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[data-modal-backdrop="true"]')) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "o") {
        e.preventDefault();
        cycleViewDensity();
        showToast(
          `对话视图密度已切换为「${formatViewDensityLabel(useHarnessStore.getState().viewDensity)}」`
        );
      } else if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setModalOpen("search", true);
      } else if (mod && e.key === ";") {
        e.preventDefault();
        setModalOpen("sideChat", !sideChatOpen);
      } else if (mod && e.key === "`") {
        e.preventDefault();
        if (window.innerWidth <= 1200 && sideChatOpen) setModalOpen("sideChat", false);
        togglePanel("terminal");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cycleViewDensity, setModalOpen, showToast, sideChatOpen, togglePanel]);

  // 兜底屏蔽浏览器/WebView 原生右键菜单
  useEffect(() => {
    const suppressNativeMenu = (e: MouseEvent) => {
      if (!e.defaultPrevented) {
        e.preventDefault();
      }
    };
    document.addEventListener("contextmenu", suppressNativeMenu);
    return () => document.removeEventListener("contextmenu", suppressNativeMenu);
  }, []);

  // 页面卸载前尽最大努力通过 keepalive 通知清理激活中的临时会话
  useEffect(() => {
    const cleanupEphemeralOnExit = () => {
      const state = useHarnessStore.getState();
      const ephemeral = state.activeEphemeralSession;
      if (!ephemeral) return;
      state.client.sendKeepaliveRpc("session.delete", { sessionId: ephemeral.id });
    };
    window.addEventListener("pagehide", cleanupEphemeralOnExit);
    window.addEventListener("beforeunload", cleanupEphemeralOnExit);
    return () => {
      window.removeEventListener("pagehide", cleanupEphemeralOnExit);
      window.removeEventListener("beforeunload", cleanupEphemeralOnExit);
    };
  }, []);

  const handleFallbackContextMenu = (e: React.MouseEvent) => {
    const editable = isTextEditableElement(e.target);
    if (editable) {
      openContextMenu(e, buildEditableContextMenuItems(editable, { onToast: showToast }));
      return;
    }

    const selected = window.getSelection()?.toString().trim() ?? "";
    if (selected) {
      openContextMenu(e, [
        {
          id: "fb-copy-sel",
          label: "复制选中内容",
          shortcut: "Ctrl+C",
          onSelect: () => {
            void copyTextToClipboard(selected, showToast);
          }
        },
        {
          id: "fb-quote-sel",
          label: "引用到输入框",
          onSelect: () => {
            insertIntoComposer(`> ${selected.replace(/\n/g, "\n> ")}\n\n`, "append");
          }
        },
        {
          id: "fb-side-sel",
          label: "在侧边对话中追问",
          shortcut: "Ctrl+;",
          onSelect: () => {
            setModalOpen("sideChat", true);
            void sendSideChat(`请解释以下内容：\n\n${selected}`);
          }
        }
      ]);
      return;
    }

    openContextMenu(e, [
      {
        id: "ws-new-chat",
        label: "新建对话",
        onSelect: () => {
          void createNewSession();
        }
      },
      {
        id: "ws-new-ephemeral-chat",
        label: "新建临时会话",
        onSelect: () => {
          void createNewSession({ isEphemeral: true });
        }
      },
      {
        id: "ws-sidechat",
        label: sideChatOpen ? "收起侧边对话" : "打开侧边对话",
        shortcut: "Ctrl+;",
        onSelect: () => setModalOpen("sideChat", !sideChatOpen)
      },
      {
        id: "ws-density",
        label: "切换视图密度",
        shortcut: "Ctrl+O",
        onSelect: cycleViewDensity
      },
      { id: "ws-div-1", type: "divider" },
      {
        id: "ws-theme",
        label: theme === "light" ? "切换到深色主题" : "切换到浅色主题",
        onSelect: toggleTheme
      },
      {
        id: "ws-settings",
        label: "打开全局设置",
        onSelect: () => setModalOpen("settings", true)
      }
    ]);
  };

  const { showFiles, showDiff, showBrowser, showTerminal, showArtifact, showTrace } =
    resolveRightPaneVisibility(openPanels, activeArtifactId);
  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const isEphemeralActive = Boolean(
    activeEphemeralSession || pendingSessionIsEphemeral || activeSession?.isEphemeral
  );
  const headerTitle =
    isEphemeralActive && !activeSession
      ? "临时会话"
      : activeSession
        ? formatSessionTitleForDisplay(activeSession.title)
        : "新对话";
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setExportMenuOpen(false);
  }, [activeSessionId]);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [exportMenuOpen]);

  const workspaceRef = useRef<HTMLDivElement>(null);
  const conversationColumnRef = useRef<HTMLDivElement>(null);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [toastAnchorStyle, setToastAnchorStyle] = useState<{
    left: number;
    maxWidth: number;
  } | null>(null);

  useEffect(() => {
    const updateWidth = () => setViewportWidth(window.innerWidth);
    updateWidth();
    window.addEventListener("resize", updateWidth);
    const workspace = workspaceRef.current;
    if (!workspace || typeof ResizeObserver !== "function") {
      return () => window.removeEventListener("resize", updateWidth);
    }
    const observer = new ResizeObserver(updateWidth);
    observer.observe(workspace);
    return () => {
      window.removeEventListener("resize", updateWidth);
      observer.disconnect();
    };
  }, [authStatus, requiresCcAuth]);
  const compactWorkspace = viewportWidth <= 1200;
  const rightInspectorVisible = rightInspectorOpen && !sideChatOpen;
  const hasRightSplit =
    (showArtifact && artifacts.length > 0) || showDiff || showBrowser || showTrace;
  const { renderLeftSidebarInline, renderFilesPane } = resolveWorkspacePaneLayout({
    viewportWidth,
    compactWorkspace,
    leftSidebarOpen,
    rightInspectorOpen,
    sideChatOpen,
    showFiles,
    hasRightSplit
  });
  const leftSidebarDeferredByWidth =
    !compactWorkspace && leftSidebarOpen && !renderLeftSidebarInline;
  const [deferredLeftOverlayOpen, setDeferredLeftOverlayOpen] = useState(false);
  const leftSidebarVisibleAnywhere =
    renderLeftSidebarInline ||
    (compactWorkspace && leftSidebarOpen) ||
    (leftSidebarDeferredByWidth && deferredLeftOverlayOpen);

  useEffect(() => {
    if (!leftSidebarDeferredByWidth) {
      setDeferredLeftOverlayOpen(false);
    }
  }, [leftSidebarDeferredByWidth]);

  const [domModalOpen, setDomModalOpen] = useState(false);
  useLayoutEffect(() => {
    setDomModalOpen(Boolean(document.querySelector('[data-modal-backdrop="true"]')));
  }, [
    toastMessage,
    searchModalOpen,
    customizeModalOpen,
    routinesModalOpen,
    settingsModalOpen,
    shareModalOpen,
    sharedPreviewOpen
  ]);
  const hasOpenModal =
    searchModalOpen ||
    customizeModalOpen ||
    routinesModalOpen ||
    settingsModalOpen ||
    shareModalOpen ||
    sharedPreviewOpen ||
    Boolean(worktreeCleanupModal) ||
    domModalOpen;
  const previousCompactWorkspace = useRef(compactWorkspace);
  const lastAutoTakeoverKeyRef = useRef<string | null>(null);

  // 收到人工接管中断或回放 awaiting_takeover 会话时，自动展开接管画面（不重复强弹用户手动收起或刚刚交还的中断）
  useEffect(() => {
    const sessionPrefix = `${activeSessionId ?? ""}:`;
    if (pendingInterrupt?.kind === "takeover") {
      const takeoverKey = `${sessionPrefix}${pendingInterrupt.interruptId}`;
      if (lastAutoTakeoverKeyRef.current === takeoverKey) {
        return;
      }
      lastAutoTakeoverKeyRef.current = takeoverKey;
      openBrowserPanel(pendingInterrupt.target === "desktop" ? "desktop" : "browser", {
        autoForTakeover: true
      });
      return;
    }
    if (activeSessionStatus === "awaiting_takeover") {
      if (lastAutoTakeoverKeyRef.current?.startsWith(sessionPrefix)) {
        return;
      }
      lastAutoTakeoverKeyRef.current = `${sessionPrefix}status`;
      openBrowserPanel("browser", { autoForTakeover: true });
      return;
    }
    lastAutoTakeoverKeyRef.current = null;
  }, [activeSessionId, activeSessionStatus, openBrowserPanel, pendingInterrupt]);

  useLayoutEffect(() => {
    if (!toastMessage || hasOpenModal) {
      setToastAnchorStyle(null);
      return;
    }
    const updateToastAnchor = () => {
      const col = conversationColumnRef.current;
      if (!col) {
        setToastAnchorStyle(null);
        return;
      }
      const rect = col.getBoundingClientRect();
      if (rect.width <= 0) {
        setToastAnchorStyle(null);
        return;
      }
      const maxWidth = Math.max(180, Math.min(Math.floor(rect.width - 24), 512));
      const rawCenter = Math.round(rect.left + rect.width / 2);
      const halfLimit = Math.ceil(maxWidth / 2) + 8;
      const clampedLeft =
        window.innerWidth > halfLimit * 2
          ? Math.max(halfLimit, Math.min(rawCenter, window.innerWidth - halfLimit))
          : Math.round(window.innerWidth / 2);
      setToastAnchorStyle({ left: clampedLeft, maxWidth });
    };
    updateToastAnchor();
    window.addEventListener("resize", updateToastAnchor);
    return () => window.removeEventListener("resize", updateToastAnchor);
  }, [
    toastMessage,
    hasOpenModal,
    showArtifact,
    showDiff,
    showBrowser,
    renderLeftSidebarInline,
    rightInspectorVisible,
    sideChatOpen,
    renderFilesPane,
    viewportWidth
  ]);

  useEffect(() => {
    if (previousCompactWorkspace.current === compactWorkspace) return;
    previousCompactWorkspace.current = compactWorkspace;
    if (compactWorkspace && leftSidebarOpen) toggleLeftSidebar();
    if (compactWorkspace && rightInspectorOpen) setRightInspectorOpen(false);
  }, [compactWorkspace, leftSidebarOpen, rightInspectorOpen, toggleLeftSidebar, setRightInspectorOpen]);

  useEffect(() => {
    if (executionMode !== "cloud" || typeof window === "undefined") return;
    const handleOffline = () => {
      setCloudSyncOffline(true);
    };
    const handleOnline = () => {
      setCloudSyncOffline(false);
      void retrySessionSync();
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, [executionMode, retrySessionSync, setCloudSyncOffline]);

  if (requiresCcAuth && authStatus !== "authenticated") {
    return <LoginView platformBridge={platformBridge} />;
  }

  const syncBannerTargetId = activeSessionId ?? "__workspace__";
  const activeSessionSync = activeSessionId ? sessionSyncById[activeSessionId] : undefined;
  const isConflictSyncBanner = Boolean(
    sessionSyncConflict &&
      (!activeSessionId || sessionSyncConflict.sessionId === activeSessionId)
  );
  const isOfflineSyncBanner =
    executionMode === "cloud" &&
    !isConflictSyncBanner &&
    (cloudSyncStatus === "offline" || activeSessionSync?.syncStatus === "offline") &&
    !localContinueSessionIds[syncBannerTargetId];
  const isErrorSyncBanner =
    executionMode === "cloud" &&
    !isConflictSyncBanner &&
    !isOfflineSyncBanner &&
    (cloudSyncStatus === "error" || activeSessionSync?.syncStatus === "error");
  const syncBannerKind = isConflictSyncBanner
    ? "conflict"
    : isOfflineSyncBanner
      ? "offline"
      : isErrorSyncBanner
        ? "error"
        : null;
  const syncBannerDismissKey = isConflictSyncBanner
    ? sessionSyncConflict!.sessionId
    : syncBannerTargetId;
  const showSyncStatusBanner =
    syncBannerKind !== null && dismissedSyncBannerSessionId !== syncBannerDismissKey;

  return (
    <div
      onContextMenu={handleFallbackContextMenu}
      className="flex h-screen w-screen overflow-hidden bg-canvas text-fg"
    >
      {renderLeftSidebarInline && <LeftSidebar />}
      {((compactWorkspace && leftSidebarOpen) ||
        (leftSidebarDeferredByWidth && deferredLeftOverlayOpen)) && (
        <>
          <button
            type="button"
            aria-label="关闭紧凑导航栏"
            className="fixed inset-0 z-40 cursor-default bg-black/25 backdrop-blur-[1px] transition-opacity"
            onClick={() => {
              if (compactWorkspace) {
                toggleLeftSidebar();
              } else {
                setDeferredLeftOverlayOpen(false);
              }
            }}
          />
          <div className="fixed inset-y-0 left-0 z-50 shadow-2xl">
            <LeftSidebar />
          </div>
        </>
      )}

      {/* Central Dynamic Main Workspace */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Minimal Frameless Header Bar */}
        <header
          data-tauri-drag-region
          className="flex h-11 shrink-0 items-center justify-between px-3 text-xs select-none border-b border-subtle"
        >
          <div className="flex items-center gap-2">
            {!leftSidebarVisibleAnywhere && (
              <button
                type="button"
                title="展开左侧导航栏"
                aria-label="展开左侧导航栏"
                onClick={() => {
                  if (leftSidebarDeferredByWidth) {
                    setDeferredLeftOverlayOpen(true);
                  } else {
                    toggleLeftSidebar();
                  }
                }}
                className="rounded-lg p-1.5 hover:bg-hover"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            )}
            <span
              data-testid="workbench-header-title"
              className="max-w-[280px] truncate font-medium sm:max-w-[420px] text-fg-secondary"
              title={headerTitle}
            >
              {headerTitle}
            </span>
            {isEphemeralActive && (
              <span
                data-testid="ephemeral-session-badge"
                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium bg-accent-soft text-accent"
              >
                <EyeOff className="h-3 w-3" />
                <span>临时会话</span>
              </span>
            )}
            {activeEphemeralSession && (
              <button
                type="button"
                data-testid="close-ephemeral-session-btn"
                title="结束临时会话"
                onClick={() => void closeEphemeralSession()}
                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition hover:bg-hover border border-subtle text-fg-secondary"
              >
                <X className="h-3 w-3" />
                <span>结束临时会话</span>
              </button>
            )}
            {!connected && connectionError && (
              <span className="flex items-center gap-1 rounded-full bg-danger/15 py-0.5 pl-2 pr-1 text-[11px] text-danger">
                <span>已断开（{connectionError}）</span>
                <button
                  type="button"
                  onClick={() => void init(client.getBaseUrl())}
                  className="rounded-full px-1.5 py-0.5 font-medium hover:bg-danger/15"
                >
                  重试
                </button>
                <button
                  type="button"
                  onClick={() => setModalOpen("settings", true)}
                  className="rounded-full px-1.5 py-0.5 font-medium hover:bg-danger/15"
                >
                  设置
                </button>
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {activeSessionId && (
              <div ref={exportMenuRef} className="relative">
                <button
                  type="button"
                  data-testid="workbench-export-btn"
                  aria-haspopup="menu"
                  aria-expanded={exportMenuOpen}
                  title="导出"
                  onClick={() => setExportMenuOpen((v) => !v)}
                  className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition hover:bg-hover text-fg-secondary ${exportMenuOpen ? "bg-hover" : "bg-transparent"}`}
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>导出</span>
                </button>
                {exportMenuOpen && (
                  <div
                    role="menu"
                    data-testid="workbench-export-menu"
                    aria-label="选择会话导出格式"
                    className="absolute right-0 top-full z-40 mt-1 min-w-[164px] rounded-xl p-1 bg-elevated border border-strong shadow-popover"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="export-session-markdown-btn"
                      onClick={() => {
                        setExportMenuOpen(false);
                        void exportSession(activeSessionId, "markdown");
                      }}
                      className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-hover text-fg"
                    >
                      导出为 Markdown
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="export-session-json-btn"
                      onClick={() => {
                        setExportMenuOpen(false);
                        void exportSession(activeSessionId, "json");
                      }}
                      className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-hover text-fg"
                    >
                      导出为 JSON
                    </button>
                  </div>
                )}
              </div>
            )}
            {authStatus === "authenticated" && activeSessionId && !isEphemeralActive && (
              <button
                type="button"
                data-testid="header-share-session-btn"
                title="分享"
                onClick={() => openShareModal("session")}
                className="flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition hover:bg-hover text-fg-secondary"
              >
                <Share2 className="h-3.5 w-3.5" />
                <span>分享</span>
              </button>
            )}

            <button
              type="button"
              title="打开侧边对话 (Ctrl+;)"
              onClick={() => setModalOpen("sideChat", !sideChatOpen)}
              className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition hover:bg-hover ${sideChatOpen ? "bg-accent-soft" : "bg-transparent"} ${sideChatOpen ? "text-accent" : "text-fg-secondary"}`}
            >
              <MessageSquareDashed className="h-3.5 w-3.5" />
              <span>侧边对话</span>
            </button>

            {!rightInspectorVisible && (
              <button
                type="button"
                title="展开右侧检查器"
                aria-label="展开右侧检查器"
                onClick={toggleRightInspector}
                className="rounded-lg p-1.5 hover:bg-hover"
              >
                <PanelRightOpen className="h-4 w-4" />
              </button>
            )}

            {!sideChatOpen && !rightInspectorOpen && platformBridge.isDesktop && (
              <>
                <span
                  aria-hidden="true"
                  className="mx-0.5 h-3.5 w-px bg-subtle"
                />
                <DesktopWindowControls platformBridge={platformBridge} />
              </>
            )}
          </div>
        </header>

        {deepLinkError && (
          <div
            role="alert"
            data-testid="session-deeplink-error"
            className="flex shrink-0 items-center justify-between gap-3 px-4 py-2 text-xs bg-status-danger-bg text-status-danger-fg border-b border-subtle"
          >
            <span className="min-w-0 truncate">{deepLinkError}</span>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={clearDeepLinkError}
              className="shrink-0 rounded-md p-1 transition hover:bg-hover"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Elastic Multi-Panel Workspace Area */}
        <div ref={workspaceRef} className="flex min-h-0 flex-1 overflow-hidden">
          {renderFilesPane && <FileTreePane />}

          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div
                ref={conversationColumnRef}
                data-testid="main-conversation-column"
                data-view-density={viewDensity}
                className="flex min-w-[420px] flex-1 flex-col overflow-hidden"
              >
                {showSyncStatusBanner && syncBannerKind && (
                  <div
                    role={syncBannerKind === "error" ? "alert" : "status"}
                    data-testid="session-sync-banner"
                    data-sync-kind={syncBannerKind}
                    className={`mx-4 mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2 text-xs text-fg ${
                      syncBannerKind === "error"
                        ? "bg-status-danger-bg border-diff-del-fg"
                        : "bg-status-warn-bg border-strong"
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      {syncBannerKind === "offline" ? (
                        <WifiOff
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-warn-fg"
                          aria-hidden="true"
                        />
                      ) : (
                        <AlertTriangle
                          className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                            syncBannerKind === "error"
                              ? "text-status-danger-fg"
                              : "text-status-warn-fg"
                          }`}
                          aria-hidden="true"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-fg">
                          {syncBannerKind === "conflict"
                            ? `检测到多设备同时打开此会话${sessionSyncConflict?.deviceLabel ? `（${sessionSyncConflict.deviceLabel}）` : ""}`
                            : syncBannerKind === "offline"
                              ? "当前网络已离线，云端会话处于只读状态"
                              : "云端会话同步失败"}
                        </div>
                        <div
                          className="mt-0.5 truncate text-[11px] text-fg-secondary"
                          title={
                            syncBannerKind === "conflict"
                              ? sessionSyncConflict?.message ||
                                "另一台设备已更新此会话，继续发送可能造成记录冲突，建议先重新同步。"
                              : syncBannerKind === "offline"
                                ? "仅可查看已同步的历史记录；恢复网络后可重试连接，或在本机继续草拟。"
                                : activeSessionSync?.errorMessage ||
                                  cloudSyncError ||
                                  "无法拉取云端最新会话记录，请检查连接后重试。"
                          }
                        >
                          {syncBannerKind === "conflict"
                            ? sessionSyncConflict?.message ||
                              "另一台设备已更新此会话，继续发送可能造成记录冲突，建议先重新同步。"
                            : syncBannerKind === "offline"
                              ? "仅可查看已同步的历史记录；恢复网络后可重试连接，或在本机继续草拟。"
                              : activeSessionSync?.errorMessage ||
                                cloudSyncError ||
                                "无法拉取云端最新会话记录，请检查连接后重试。"}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="sync-banner-retry-btn"
                        onClick={() =>
                          void resolveSessionSyncConflict(
                            "retry",
                            isConflictSyncBanner
                              ? sessionSyncConflict?.sessionId
                              : (activeSessionId ?? undefined)
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-[11px] font-medium text-on-solid transition hover:opacity-90"
                      >
                        <RefreshCw className="h-3 w-3" aria-hidden="true" />
                        <span>
                          {syncBannerKind === "conflict"
                            ? "重新同步最新状态"
                            : syncBannerKind === "offline"
                              ? "重试连接"
                              : "重试同步"}
                        </span>
                      </button>
                      <button
                        type="button"
                        data-testid="sync-banner-continue-local-btn"
                        onClick={() =>
                          void resolveSessionSyncConflict("continue_local", syncBannerDismissKey)
                        }
                        className="rounded-lg border border-subtle bg-elevated px-2.5 py-1 text-[11px] font-medium text-fg transition hover:bg-hover"
                      >
                        在本机继续
                      </button>
                      <button
                        type="button"
                        data-testid="sync-banner-defer-btn"
                        onClick={() =>
                          void resolveSessionSyncConflict("defer", syncBannerDismissKey)
                        }
                        className="rounded-lg px-2 py-1 text-[11px] text-fg-secondary transition hover:bg-hover"
                      >
                        稍后查看
                      </button>
                    </div>
                  </div>
                )}
                <div className="min-h-0 flex-1 overflow-hidden">
                  <ChatThread platformBridge={platformBridge} />
                </div>
                <ComposerDock platformBridge={platformBridge} />
              </div>

              {showArtifact && <ArtifactsPane />}
              {showDiff && <DiffReviewerPane />}
              {showBrowser && <BuiltInBrowserPane platformBridge={platformBridge} />}
              {showTrace && <TraceInspectorPane />}
            </div>

            {showTerminal && <TerminalPane />}
          </div>
        </div>
      </main>

      {sideChatOpen ? (
        <SideChatDrawer platformBridge={platformBridge} compact={compactWorkspace} />
      ) : compactWorkspace ? (
        rightInspectorOpen && (
          <>
            <button
              type="button"
              aria-label="关闭紧凑检查器"
              className="fixed inset-0 z-40 cursor-default bg-black/25 backdrop-blur-[1px] transition-opacity"
              onClick={() => setRightInspectorOpen(false)}
            />
            <div className="fixed inset-y-0 right-0 z-50 shadow-2xl">
              <RightInspector
                platformBridge={platformBridge}
                compact
                filesPaneVisible={renderFilesPane}
              />
            </div>
          </>
        )
      ) : (
        <RightInspector
          platformBridge={platformBridge}
          filesPaneVisible={renderFilesPane}
        />
      )}

      {/* Modals */}
      <SearchModal />
      <CustomizeModal />
      <RoutinesModal />
      <SettingsModal />
      <OrgShareModal />
      <OrgSharePreviewModal />
      {worktreeCleanupModal && (
        <WorktreeCleanupDialog
          session={worktreeCleanupModal.session}
          mode={worktreeCleanupModal.mode}
          onClose={closeWorktreeCleanupModal}
        />
      )}

      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          data-testid="workbench-toast"
          data-toast-placement={hasOpenModal ? "modal-top" : "workbench"}
          data-toast-anchor={!hasOpenModal && toastAnchorStyle ? "conversation-column" : undefined}
          className={`pointer-events-none fixed ${hasOpenModal ? "top-2.5" : "top-14"} ${
            !hasOpenModal && toastAnchorStyle ? "" : "left-1/2"
          } z-[100] max-w-[min(25rem,calc(100vw-2rem))] -translate-x-1/2 truncate rounded-full px-4 py-1.5 text-center text-xs font-medium xl:max-w-[min(32rem,calc(100vw-2rem))] bg-elevated border border-strong shadow-popover text-fg`}
          style={
            !hasOpenModal && toastAnchorStyle
              ? {
                  left: `${toastAnchorStyle.left}px`,
                  maxWidth: `${toastAnchorStyle.maxWidth}px`
                }
              : undefined
          }
        >
          {toastMessage.text}
        </div>
      )}
    </div>
  );
};

export const WorkbenchLayout: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const runtime = useHarnessRuntime();

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ContextMenuProvider>
        <WorkbenchShell platformBridge={platformBridge} />
      </ContextMenuProvider>
    </AssistantRuntimeProvider>
  );
};
