import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import {
  AlertTriangle,
  Download,
  EyeOff,
  MessageSquareDashed,
  PanelLeftOpen,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Share2,
  Sparkles,
  Upload,
  Users,
  WifiOff,
  X
} from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { Button, DropdownButton } from "../primitives/index.js";
import { useHarnessRuntime } from "../runtime/useHarnessRuntime.js";
import {
  isBotOrGroupSession,
  resolveActiveSession,
  resolveRightPaneVisibility,
  useHarnessStore
} from "../store/useHarnessStore.js";
import {
  extractFilesFromClipboardData,
  extractFilesFromDataTransfer,
  hasDraggableFiles,
  shouldPreventPasteDefault,
  type WorkspaceAttachmentSource
} from "../utils/attachment-upload.js";
import { formatSessionTitleForDisplay, formatViewDensityLabel } from "../utils/labels.js";
import { ArtifactsPane } from "./ArtifactsPane.js";
import { BotAvatarView } from "./BotAvatar.js";
import { BuiltInBrowserPane } from "./BuiltInBrowserPane.js";
import { ChatThread } from "./ChatThread.js";
import { ComposerDock, type ComposerAttachmentIngress } from "./ComposerDock.js";
import {
  buildEditableContextMenuItems,
  ContextMenuProvider,
  copyTextToClipboard,
  isTextEditableElement,
  useContextMenu
} from "./ContextMenu.js";
import { DiffReviewerPane } from "./DiffReviewerPane.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";
import { FilePreviewModal } from "./FilePreviewModal.js";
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

const handledPasteEvents = new WeakSet<Event>();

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
    filePreviewTarget,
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
    retrySessionSync,
    resolveSessionSyncConflict,
    setCloudSyncOffline,
    backgroundRefreshError,
    retryBackgroundRefresh,
    clearBackgroundRefreshError,
    messages,
    currentUser,
    bots,
    orgMembers,
    refreshCloudBotsAndMembers,
    updateCloudGroupParticipants
  } = useHarnessStore();

  const [groupMembersOpen, setGroupMembersOpen] = useState(false);
  const [groupAddExpand, setGroupAddExpand] = useState(false);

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
        if (isBotOrGroupSession(resolveActiveSession(useHarnessStore.getState()))) return;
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
        ...(isBotOrGroupSession(resolveActiveSession(useHarnessStore.getState()))
          ? []
          : [
              {
                id: "fb-side-sel",
                label: "在侧边对话中追问",
                shortcut: "Ctrl+;",
                onSelect: () => {
                  setModalOpen("sideChat", true);
                  void sendSideChat(`请解释以下内容：\n\n${selected}`);
                }
              }
            ])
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

  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const isImSession = isBotOrGroupSession(activeSession);
  const { showFiles, showDiff, showBrowser, showTerminal, showArtifact, showTrace } =
    resolveRightPaneVisibility(openPanels, activeArtifactId, {
      disableWorkbenchPanels: isImSession
    });
  const isEphemeralActive = Boolean(
    activeEphemeralSession || pendingSessionIsEphemeral || activeSession?.isEphemeral
  );
  const resolvedSessionTitle = activeSession
    ? activeSession.kind === "bot_dm" && activeSession.botId
      ? (bots.find((b) => b.id === activeSession.botId)?.name || activeSession.title)
      : activeSession.title
    : "";
  const headerTitle =
    isEphemeralActive && !activeSession
      ? "临时会话"
      : activeSession
        ? formatSessionTitleForDisplay(resolvedSessionTitle)
        : "新对话";
  const [exportMenuOpen, setExportMenuOpen] = useState(false);

  useEffect(() => {
    setExportMenuOpen(false);
  }, [activeSessionId]);

  const workspaceRef = useRef<HTMLDivElement>(null);
  const conversationColumnRef = useRef<HTMLDivElement>(null);
  const composerAttachmentIngressRef = useRef<ComposerAttachmentIngress | null>(null);
  const dragDepthRef = useRef(0);
  const [isFileDragOver, setIsFileDragOver] = useState(false);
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
  const effectiveRightInspectorOpen = !isImSession && rightInspectorOpen;
  const rightInspectorVisible = effectiveRightInspectorOpen && !sideChatOpen;
  const hasRightSplit =
    (showArtifact && artifacts.length > 0) || showDiff || showBrowser || showTrace;
  const { renderLeftSidebarInline, renderFilesPane } = resolveWorkspacePaneLayout({
    viewportWidth,
    compactWorkspace,
    leftSidebarOpen,
    rightInspectorOpen: effectiveRightInspectorOpen,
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
    sharedPreviewOpen,
    filePreviewTarget
  ]);
  const hasOpenModal =
    searchModalOpen ||
    customizeModalOpen ||
    routinesModalOpen ||
    settingsModalOpen ||
    shareModalOpen ||
    sharedPreviewOpen ||
    Boolean(worktreeCleanupModal) ||
    Boolean(filePreviewTarget) ||
    domModalOpen;
  const previousCompactWorkspace = useRef(compactWorkspace);
  const lastAutoTakeoverKeyRef = useRef<string | null>(null);

  // 收到人工接管中断或回放 awaiting_takeover 会话时，自动展开接管画面（不重复强弹用户手动收起或刚刚交还的中断）
  useEffect(() => {
    if (isImSession) {
      lastAutoTakeoverKeyRef.current = null;
      return;
    }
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
  }, [activeSessionId, activeSessionStatus, isImSession, openBrowserPanel, pendingInterrupt]);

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
      let leftBound = Math.max(8, rect.left);
      let rightBound = Math.min(window.innerWidth - 8, rect.right);

      if (!renderLeftSidebarInline && leftSidebarVisibleAnywhere) {
        const leftDrawer = document.querySelector('aside[aria-label="左侧导航栏"]');
        const leftRect = leftDrawer?.getBoundingClientRect();
        if (leftRect && leftRect.width > 0) {
          leftBound = Math.max(leftBound, leftRect.right + 8);
        }
      }
      if (compactWorkspace && (sideChatOpen || effectiveRightInspectorOpen)) {
        const rightDrawer = document.querySelector(
          'aside[aria-label="侧边对话抽屉"], aside[aria-label="右侧检查器"]'
        );
        const rightRect = rightDrawer?.getBoundingClientRect();
        if (rightRect && rightRect.width > 0) {
          rightBound = Math.min(rightBound, rightRect.left - 8);
        }
      }

      const hasSafeSpan = rightBound - leftBound >= 140;
      const effectiveLeft = hasSafeSpan ? leftBound : Math.max(8, rect.left);
      const effectiveRight = hasSafeSpan ? rightBound : Math.min(window.innerWidth - 8, rect.right);
      const effectiveSpan = Math.max(120, effectiveRight - effectiveLeft);
      const maxWidth = Math.max(120, Math.min(Math.floor(effectiveSpan - 16), 512));
      const rawCenter = Math.round(effectiveLeft + effectiveSpan / 2);
      const halfLimit = Math.ceil(maxWidth / 2) + 8;
      const clampedLeft =
        effectiveSpan >= maxWidth + 16
          ? rawCenter
          : window.innerWidth > halfLimit * 2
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
    activeArtifactId,
    showDiff,
    showBrowser,
    showTrace,
    renderLeftSidebarInline,
    leftSidebarVisibleAnywhere,
    leftSidebarOpen,
    deferredLeftOverlayOpen,
    compactWorkspace,
    rightInspectorVisible,
    effectiveRightInspectorOpen,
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

  const hasOpenModalRef = useRef(hasOpenModal);
  hasOpenModalRef.current = hasOpenModal;

  // 切换会话或打开弹窗时立即清理残留的拖放目标态
  useEffect(() => {
    dragDepthRef.current = 0;
    setIsFileDragOver(false);
  }, [activeSessionId, hasOpenModal]);

  // 全局拖放安全兜底：防止落到侧栏/非放置区触发浏览器导航，并在取消/失焦时清理拖放状态
  useEffect(() => {
    if (typeof window === "undefined") return;
    const resetDragState = () => {
      dragDepthRef.current = 0;
      setIsFileDragOver(false);
    };
    const onWindowDragOver = (e: DragEvent) => {
      if (!e.defaultPrevented && hasDraggableFiles(e.dataTransfer)) {
        e.preventDefault();
        if (e.dataTransfer) {
          e.dataTransfer.dropEffect = "none";
        }
      }
    };
    const onWindowDrop = (e: DragEvent) => {
      if (!e.defaultPrevented && hasDraggableFiles(e.dataTransfer)) {
        e.preventDefault();
      }
      resetDragState();
    };
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        resetDragState();
      }
    };
    window.addEventListener("dragover", onWindowDragOver);
    window.addEventListener("drop", onWindowDrop);
    window.addEventListener("dragend", resetDragState);
    window.addEventListener("blur", resetDragState);
    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      window.removeEventListener("dragover", onWindowDragOver);
      window.removeEventListener("drop", onWindowDrop);
      window.removeEventListener("dragend", resetDragState);
      window.removeEventListener("blur", resetDragState);
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, []);

  /**
   * 统一处理工作台主对话区粘贴事件（支持剪贴板图片/文件粘贴上传，同时避免误伤其他输入框与弹窗）。
   *
   * @author ding.shichen
   */
  const handleWorkbenchPaste = useCallback(
    (event: ClipboardEvent | React.ClipboardEvent<HTMLDivElement>) => {
      const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
      if (handledPasteEvents.has(nativeEvent)) return;
      if (hasOpenModalRef.current || document.querySelector('[data-modal-backdrop="true"]')) return;
      if (!composerAttachmentIngressRef.current) return;

      const target = event.target;
      const isComposerInput =
        target instanceof Element && Boolean(target.closest('[data-testid="composer-input"]'));
      if (!isComposerInput && isTextEditableElement(target)) {
        return;
      }
      const inConversationColumn =
        target instanceof Node && Boolean(conversationColumnRef.current?.contains(target));
      const isDocumentTarget =
        target === document.body || target === document.documentElement;
      if (!isComposerInput && !inConversationColumn && !isDocumentTarget) {
        return;
      }

      const clipboardData = event.clipboardData;
      const extracted = extractFilesFromClipboardData(clipboardData);
      if (!extracted.hasAttachmentPayload) return;

      handledPasteEvents.add(nativeEvent);
      if (shouldPreventPasteDefault(clipboardData, extracted, isComposerInput)) {
        event.preventDefault();
      }
      void composerAttachmentIngressRef.current.uploadBrowserFiles(extracted.files, {
        preflightFailures: extracted.failures
      });
    },
    []
  );

  // 兜底监听 window.paste，确保点击主对话空白区域（焦点落在 body）时粘贴剪贴板图片也能上传
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onWindowPaste = (e: ClipboardEvent) => handleWorkbenchPaste(e);
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [handleWorkbenchPaste]);

  const handleConversationDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (hasOpenModal || !hasDraggableFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsFileDragOver(true);
  };

  const handleConversationDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (hasOpenModal || !hasDraggableFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }
    if (!isFileDragOver) {
      setIsFileDragOver(true);
    }
  };

  const handleConversationDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!isFileDragOver && dragDepthRef.current === 0) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    const related = e.relatedTarget as Node | null;
    if (dragDepthRef.current === 0 || !related || !e.currentTarget.contains(related)) {
      dragDepthRef.current = 0;
      setIsFileDragOver(false);
    }
  };

  const handleConversationDrop = (e: React.DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0;
    setIsFileDragOver(false);
    if (hasOpenModal || !hasDraggableFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    const extracted = extractFilesFromDataTransfer(e.dataTransfer);
    if (extracted.hasAttachmentPayload) {
      void composerAttachmentIngressRef.current?.uploadBrowserFiles(extracted.files, {
        preflightFailures: extracted.failures
      });
    }
  };

  const handleAttachWorkspaceFile = useCallback(async (file: WorkspaceAttachmentSource) => {
    const ingress = composerAttachmentIngressRef.current;
    if (!ingress) {
      throw new Error("输入框尚未就绪，请稍后重试。");
    }
    await ingress.uploadWorkspaceFiles([file]);
  }, []);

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
    (cloudSyncStatus === "offline" || activeSessionSync?.syncStatus === "offline");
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
              <Button
                variant="ghost"
                size="icon"
                title="展开左侧导航栏"
                aria-label="展开左侧导航栏"
                onClick={() => {
                  if (leftSidebarDeferredByWidth) {
                    setDeferredLeftOverlayOpen(true);
                  } else {
                    toggleLeftSidebar();
                  }
                }}
              >
                <PanelLeftOpen className="h-4 w-4" />
              </Button>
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
              <Button
                variant="secondary"
                size="xs"
                pill
                data-testid="close-ephemeral-session-btn"
                title="结束临时会话"
                onClick={() => void closeEphemeralSession()}
                className="shrink-0 gap-1 px-2 py-0.5 text-fg-secondary"
              >
                <X className="h-3 w-3" />
                <span>结束临时会话</span>
              </Button>
            )}
            {!connected && connectionError && (
              <span className="flex items-center gap-1 rounded-full bg-danger/15 py-0.5 pl-2 pr-1 text-[11px] text-danger">
                <span>已断开（{connectionError}）</span>
                <Button
                  variant="ghost"
                  size="xs"
                  pill
                  onClick={() => void init(client.getBaseUrl())}
                  className="px-1.5 py-0.5 text-danger hover:bg-danger/15 hover:text-danger"
                >
                  重试
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  pill
                  onClick={() => setModalOpen("settings", true)}
                  className="px-1.5 py-0.5 text-danger hover:bg-danger/15 hover:text-danger"
                >
                  设置
                </Button>
              </span>
            )}
          </div>

          <div className="relative flex shrink-0 items-center gap-1.5">
            {executionMode === "cloud" && activeSession?.kind === "group" && (
              <div className="relative">
                <Button
                  variant={groupMembersOpen ? "soft" : "ghost"}
                  size="xs"
                  pill
                  data-testid="header-group-members-btn"
                  aria-expanded={groupMembersOpen}
                  title="成员"
                  onClick={() => {
                    const next = !groupMembersOpen;
                    setGroupMembersOpen(next);
                    setGroupAddExpand(false);
                    if (next) {
                      void refreshCloudBotsAndMembers();
                    }
                  }}
                  className="px-2.5 py-1 font-normal"
                >
                  {activeSession.participants && activeSession.participants.length > 0 ? (
                    <span className="flex items-center -space-x-1.5" aria-hidden="true">
                      {activeSession.participants.slice(0, 3).map((part) => {
                        const liveBot =
                          part.type === "bot" ? bots.find((b) => b.id === part.id) : undefined;
                        const partName = liveBot?.name || part.name;
                        const partAvatar = liveBot?.avatar ?? part.avatar;
                        return part.type === "bot" ? (
                          <BotAvatarView
                            key={`${part.type}:${part.id}`}
                            avatar={partAvatar}
                            name={partName}
                            size="xs"
                            className="ring-1 ring-canvas"
                          />
                        ) : (
                          <span
                            key={`${part.type}:${part.id}`}
                            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-subtle bg-sidebar text-[9px] font-medium text-fg-secondary ring-1 ring-canvas"
                          >
                            {partName.trim()[0] ?? "U"}
                          </span>
                        );
                      })}
                    </span>
                  ) : (
                    <Users className="h-3.5 w-3.5" />
                  )}
                  <span>成员{activeSession.participants ? ` · ${activeSession.participants.length}` : ""}</span>
                </Button>

                {groupMembersOpen && (
                  <div
                    data-testid="group-members-popover"
                    className="absolute right-0 top-9 z-40 w-60 rounded-xl p-2.5 text-xs bg-elevated border border-strong shadow-popover"
                  >
                    <div className="mb-1.5 flex items-center justify-between px-1">
                      <span className="font-medium text-fg">群成员</span>
                      <button
                        type="button"
                        aria-label="关闭成员名单"
                        onClick={() => setGroupMembersOpen(false)}
                        className="rounded p-0.5 hover:bg-hover text-fg-muted"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="max-h-52 space-y-1 overflow-y-auto">
                      {(activeSession.participants ?? []).map((part) => {
                        const liveBot =
                          part.type === "bot" ? bots.find((b) => b.id === part.id) : undefined;
                        const partName = liveBot?.name || part.name;
                        const partAvatar = liveBot?.avatar ?? part.avatar;
                        return (
                          <div
                            key={`${part.type}:${part.id}`}
                            data-testid={`group-member-row-${part.type}-${part.id}`}
                            className="group flex items-center gap-2 rounded-lg px-2 py-1.5 text-fg"
                          >
                            {part.type === "bot" ? (
                              <BotAvatarView avatar={partAvatar} name={partName} size="sm" />
                            ) : (
                              <span
                                aria-hidden="true"
                                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-medium bg-sidebar border border-subtle text-fg-secondary"
                              >
                                {partName.trim()[0] ?? "?"}
                              </span>
                            )}
                            <span className="min-w-0 flex-1 truncate">{partName}</span>
                            {part.canRemove && (
                              <button
                                type="button"
                                data-testid={`group-remove-member-${part.type}-${part.id}`}
                                aria-label={`请出 ${partName}`}
                                onClick={() =>
                                  void updateCloudGroupParticipants({
                                    sessionId: activeSession.id,
                                    removeParticipant: { type: part.type, id: part.id }
                                  })
                                }
                                className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-fg-muted hover:text-danger hover:bg-hover"
                              >
                                请出
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {(() => {
                      const existingUserIds = new Set(
                        (activeSession.participants ?? [])
                          .filter((p) => p.type === "user")
                          .map((p) => p.id)
                      );
                      const existingBotIds = new Set(
                        (activeSession.participants ?? [])
                          .filter((p) => p.type === "bot")
                          .map((p) => p.id)
                      );
                      const candidateUsers = orgMembers.filter(
                        (m) => m.userId !== currentUser?.id && !existingUserIds.has(m.userId)
                      );
                      const candidateBots = bots.filter((b) => !existingBotIds.has(b.id));
                      const canShowAdd = candidateUsers.length > 0 || candidateBots.length > 0;
                      const canLeave = Boolean(currentUser?.id);
                      if (!canShowAdd && !canLeave) {
                        return null;
                      }
                      return (
                        <div className="mt-2 space-y-1 pt-2 border-t border-subtle">
                          {canShowAdd &&
                            (!groupAddExpand ? (
                              <button
                                type="button"
                                data-testid="group-members-add-toggle-btn"
                                onClick={() => setGroupAddExpand(true)}
                                className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-fg-secondary hover:bg-hover"
                              >
                                <Plus className="h-3.5 w-3.5" />
                                <span>添加成员</span>
                              </button>
                            ) : (
                              <div className="max-h-36 space-y-1 overflow-y-auto">
                                {candidateBots.map((b) => (
                                  <button
                                    key={`add-bot-${b.id}`}
                                    type="button"
                                    data-testid={`group-add-bot-${b.id}`}
                                    onClick={() =>
                                      void updateCloudGroupParticipants({
                                        sessionId: activeSession.id,
                                        addBotIds: [b.id]
                                      })
                                    }
                                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-hover text-fg"
                                  >
                                    <BotAvatarView avatar={b.avatar} name={b.name} size="sm" />
                                    <span className="truncate">{b.name}</span>
                                  </button>
                                ))}
                                {candidateUsers.map((m) => (
                                  <button
                                    key={`add-user-${m.userId}`}
                                    type="button"
                                    data-testid={`group-add-user-${m.userId}`}
                                    onClick={() =>
                                      void updateCloudGroupParticipants({
                                        sessionId: activeSession.id,
                                        addUserIds: [m.userId]
                                      })
                                    }
                                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-hover text-fg"
                                  >
                                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-medium bg-sidebar border border-subtle text-fg-secondary">
                                      {m.displayName.trim()[0] ?? "U"}
                                    </span>
                                    <span className="truncate">{m.displayName}</span>
                                  </button>
                                ))}
                              </div>
                            ))}
                          {canLeave && (
                            <button
                              type="button"
                              data-testid="group-leave-btn"
                              onClick={() => {
                                const uid = currentUser?.id;
                                if (!uid) return;
                                setGroupMembersOpen(false);
                                void updateCloudGroupParticipants({
                                  sessionId: activeSession.id,
                                  removeParticipant: { type: "user", id: uid }
                                });
                              }}
                              className="flex w-full items-center rounded-lg px-2 py-1 text-left text-fg-muted hover:text-danger hover:bg-hover"
                            >
                              退出群聊
                            </button>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>
            )}

            {activeSessionId && (
              <DropdownButton
                data-testid="workbench-export-btn"
                menuTestId="workbench-export-menu"
                menuAriaLabel="选择会话导出格式"
                title="导出"
                variant="ghost"
                size="xs"
                pill
                hideChevron
                open={exportMenuOpen}
                onOpenChange={setExportMenuOpen}
                placement="bottom-end"
                icon={<Download className="h-3.5 w-3.5" />}
                label="导出"
                triggerClassName="px-2.5 py-1 font-normal"
                items={[
                  {
                    id: "export-markdown",
                    label: "导出为 Markdown",
                    testId: "export-session-markdown-btn",
                    onSelect: () => void exportSession(activeSessionId, "markdown")
                  },
                  {
                    id: "export-json",
                    label: "导出为 JSON",
                    testId: "export-session-json-btn",
                    onSelect: () => void exportSession(activeSessionId, "json")
                  }
                ]}
              />
            )}
            {authStatus === "authenticated" && activeSessionId && !isEphemeralActive && (
              <Button
                variant="ghost"
                size="xs"
                pill
                data-testid="header-share-session-btn"
                title="分享"
                onClick={() => openShareModal("session")}
                className="px-2.5 py-1 font-normal"
              >
                <Share2 className="h-3.5 w-3.5" />
                <span>分享</span>
              </Button>
            )}

            <Button
              variant={sideChatOpen ? "soft" : "ghost"}
              size="xs"
              pill
              title="打开侧边对话 (Ctrl+;)"
              onClick={() => setModalOpen("sideChat", !sideChatOpen)}
              className="px-2.5 py-1 font-normal"
            >
              <MessageSquareDashed className="h-3.5 w-3.5" />
              <span>侧边对话</span>
            </Button>

            {!isImSession && !rightInspectorVisible && (
              <Button
                variant="ghost"
                size="icon"
                title="展开右侧检查器"
                aria-label="展开右侧检查器"
                onClick={toggleRightInspector}
              >
                <PanelRightOpen className="h-4 w-4" />
              </Button>
            )}

            {!sideChatOpen && !effectiveRightInspectorOpen && platformBridge.isDesktop && (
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
          {renderFilesPane && <FileTreePane onAttachFile={handleAttachWorkspaceFile} />}

          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div
                ref={conversationColumnRef}
                data-testid="main-conversation-column"
                data-view-density={viewDensity}
                data-drag-active={isFileDragOver ? "true" : "false"}
                onDragEnter={handleConversationDragEnter}
                onDragOver={handleConversationDragOver}
                onDragLeave={handleConversationDragLeave}
                onDrop={handleConversationDrop}
                onPaste={handleWorkbenchPaste}
                className="relative flex min-w-[420px] flex-1 flex-col overflow-hidden"
              >
                {isFileDragOver && (
                  <div
                    role="status"
                    aria-live="polite"
                    data-testid="conversation-drop-overlay"
                    className="pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent bg-canvas/85 backdrop-blur-[2px]"
                  >
                    <div className="flex flex-col items-center gap-2 rounded-2xl border border-accent bg-elevated px-6 py-4 text-center shadow-popover">
                      <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent-soft text-accent">
                        <Upload className="h-5 w-5" aria-hidden="true" />
                      </span>
                      <div className="text-sm font-medium text-fg">释放以添加附件</div>
                      <div className="text-xs text-fg-secondary">支持图片与常规文件</div>
                    </div>
                  </div>
                )}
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
                              ? "当前网络已离线，仅可查看已加载内容"
                              : "无法连接云端会话"}
                        </div>
                        <div
                          className="mt-0.5 truncate text-[11px] text-fg-secondary"
                          title={
                            syncBannerKind === "conflict"
                              ? sessionSyncConflict?.message ||
                                "另一台设备已更新此会话，建议先重新加载最新内容。"
                              : syncBannerKind === "offline"
                                ? "当前仅可查看已加载的历史记录；恢复网络后可重试连接。"
                                : activeSessionSync?.errorMessage ||
                                  cloudSyncError ||
                                  "无法查询云端会话，请检查连接后重试。"
                          }
                        >
                          {syncBannerKind === "conflict"
                            ? sessionSyncConflict?.message ||
                              "另一台设备已更新此会话，建议先重新加载最新内容。"
                            : syncBannerKind === "offline"
                              ? "当前仅可查看已加载的历史记录；恢复网络后可重试连接。"
                              : activeSessionSync?.errorMessage ||
                                cloudSyncError ||
                                "无法查询云端会话，请检查连接后重试。"}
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
                          {syncBannerKind === "conflict" ? "重新加载" : "重试连接"}
                        </span>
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
                {backgroundRefreshError &&
                  !showSyncStatusBanner &&
                  !(!connected && connectionError) && (
                    <div
                      role="alert"
                      data-testid="cached-refresh-error-banner"
                      className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-subtle bg-elevated/80 px-3.5 py-2 text-xs text-fg"
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-2">
                        <AlertTriangle
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-danger-fg"
                          aria-hidden="true"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-fg">
                            未能获取最新对话，当前展示缓存内容
                          </div>
                          <div
                            className="mt-0.5 truncate text-[11px] text-fg-secondary"
                            title={backgroundRefreshError.message}
                          >
                            {backgroundRefreshError.message}
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          data-testid="cached-refresh-retry-btn"
                          onClick={() => void retryBackgroundRefresh()}
                          className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-[11px] font-medium text-on-solid transition hover:opacity-90"
                        >
                          <RefreshCw className="h-3 w-3" aria-hidden="true" />
                          <span>重试</span>
                        </button>
                        <button
                          type="button"
                          aria-label="关闭刷新提示"
                          onClick={() => clearBackgroundRefreshError()}
                          className="rounded-lg p-1 text-fg-secondary transition hover:bg-hover hover:text-fg"
                        >
                          <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  )}
                <div className="min-h-0 flex-1 overflow-hidden">
                  <ChatThread platformBridge={platformBridge} />
                </div>
                <ComposerDock
                  platformBridge={platformBridge}
                  isDropTargetActive={isFileDragOver}
                  dropZoneManagedByParent
                  attachmentIngressRef={composerAttachmentIngressRef}
                />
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
      ) : isImSession ? null : compactWorkspace ? (
        effectiveRightInspectorOpen && (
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
      <FilePreviewModal />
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
