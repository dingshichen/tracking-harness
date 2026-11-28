import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { Eye, MessageSquareDashed, PanelLeftOpen, PanelRightOpen, Share2 } from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessRuntime } from "../runtime/useHarnessRuntime.js";
import { resolveRightPaneVisibility, useHarnessStore } from "../store/useHarnessStore.js";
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
    leftSidebarOpen,
    toggleLeftSidebar,
    rightInspectorOpen,
    toggleRightInspector,
    setRightInspectorOpen,
    viewDensity,
    cycleViewDensity,
    openPanels,
    togglePanel,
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
    activeSessionId,
    artifacts,
    connected,
    connectionError,
    client,
    theme,
    toggleTheme,
    setPlatformBridge,
    createNewSession,
    insertIntoComposer,
    sendSideChat,
    toastMessage,
    showToast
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
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[data-modal-backdrop="true"]')) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "o") {
        e.preventDefault();
        cycleViewDensity();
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
  }, [cycleViewDensity, setModalOpen, sideChatOpen, togglePanel]);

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

  const { showFiles, showDiff, showBrowser, showTerminal, showArtifact } =
    resolveRightPaneVisibility(openPanels, activeArtifactId);
  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const headerTitle = activeSession
    ? formatSessionTitleForDisplay(activeSession.title)
    : "新对话";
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
  const hasRightSplit = (showArtifact && artifacts.length > 0) || showDiff || showBrowser;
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

  if (requiresCcAuth && authStatus !== "authenticated") {
    return <LoginView platformBridge={platformBridge} />;
  }

  return (
    <div
      onContextMenu={handleFallbackContextMenu}
      className="flex h-screen w-screen overflow-hidden"
      style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-primary)" }}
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
          className="flex h-11 shrink-0 items-center justify-between px-3 text-xs select-none"
          style={{ borderBottom: "1px solid var(--border-subtle)" }}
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
                className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            )}
            <span
              data-testid="workbench-header-title"
              className="max-w-[280px] truncate font-medium sm:max-w-[420px]"
              style={{ color: "var(--text-secondary)" }}
              title={headerTitle}
            >
              {headerTitle}
            </span>
            {!connected && connectionError && (
              <span className="flex items-center gap-1 rounded-full bg-red-500/15 py-0.5 pl-2 pr-1 text-[11px] text-red-500">
                <span>已断开（{connectionError}）</span>
                <button
                  type="button"
                  onClick={() => void init(client.getBaseUrl())}
                  className="rounded-full px-1.5 py-0.5 font-medium hover:bg-red-500/15"
                >
                  重试
                </button>
                <button
                  type="button"
                  onClick={() => setModalOpen("settings", true)}
                  className="rounded-full px-1.5 py-0.5 font-medium hover:bg-red-500/15"
                >
                  设置
                </button>
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {authStatus === "authenticated" && activeSessionId && (
              <button
                type="button"
                data-testid="header-share-session-btn"
                title="在组织内只读分享当前会话"
                onClick={() => openShareModal("session")}
                className="flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition hover:bg-[var(--bg-hover)]"
                style={{ color: "var(--text-secondary)" }}
              >
                <Share2 className="h-3.5 w-3.5" />
                <span>分享</span>
              </button>
            )}
            <button
              type="button"
              data-density={viewDensity}
              title="切换视图密度 (Ctrl+O)"
              onClick={cycleViewDensity}
              className="flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-secondary)" }}
            >
              <Eye className="h-3.5 w-3.5" />
              <span>{formatViewDensityLabel(viewDensity)}</span>
            </button>

            <button
              type="button"
              title="打开侧边对话 (Ctrl+;)"
              onClick={() => setModalOpen("sideChat", !sideChatOpen)}
              className="flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: sideChatOpen ? "var(--accent-soft)" : "transparent",
                color: sideChatOpen ? "var(--accent)" : "var(--text-secondary)"
              }}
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
                className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
              >
                <PanelRightOpen className="h-4 w-4" />
              </button>
            )}

            {!sideChatOpen && !rightInspectorOpen && platformBridge.isDesktop && (
              <>
                <span
                  aria-hidden="true"
                  className="mx-0.5 h-3.5 w-px"
                  style={{ backgroundColor: "var(--border-subtle)" }}
                />
                <DesktopWindowControls platformBridge={platformBridge} />
              </>
            )}
          </div>
        </header>

        {/* Elastic Multi-Panel Workspace Area */}
        <div ref={workspaceRef} className="flex min-h-0 flex-1 overflow-hidden">
          {renderFilesPane && <FileTreePane />}

          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div
                ref={conversationColumnRef}
                data-testid="main-conversation-column"
                className="flex min-w-[420px] flex-1 flex-col overflow-hidden"
              >
                <div className="min-h-0 flex-1 overflow-hidden">
                  <ChatThread platformBridge={platformBridge} />
                </div>
                <ComposerDock platformBridge={platformBridge} />
              </div>

              {showArtifact && <ArtifactsPane />}
              {showDiff && <DiffReviewerPane />}
              {showBrowser && <BuiltInBrowserPane platformBridge={platformBridge} />}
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
          } z-[100] max-w-[min(25rem,calc(100vw-2rem))] -translate-x-1/2 truncate rounded-full px-4 py-1.5 text-center text-xs font-medium xl:max-w-[min(32rem,calc(100vw-2rem))]`}
          style={{
            backgroundColor: "var(--bg-elevated)",
            border: "1px solid var(--border-strong)",
            boxShadow: "var(--shadow-popover)",
            color: "var(--text-primary)",
            ...(!hasOpenModal && toastAnchorStyle
              ? {
                  left: `${toastAnchorStyle.left}px`,
                  maxWidth: `${toastAnchorStyle.maxWidth}px`
                }
              : {})
          }}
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
