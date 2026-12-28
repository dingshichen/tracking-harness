import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { filterFinalArtifacts } from "@tracking-harness/protocol";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Download,
  Ghost,
  Info,
  Layers,
  Loader2,
  MessageSquareDashed,
  PanelLeftOpen,
  PanelRightOpen,
  RefreshCw,
  Share2,
  Sparkles,
  Upload,
  Users,
  WifiOff,
  X
} from "lucide-react";
import { WEB_AUTH_STORAGE_KEY, type IPlatformBridge } from "../bridge/platform-bridge.js";
import { Button, DropdownButton } from "../primitives/index.js";
import { useHarnessRuntime } from "../runtime/useHarnessRuntime.js";
import {
  isBotOrGroupSession,
  isSessionActiveOrAwaiting,
  isUnifiedDesktopMode,
  resolveActiveExpandedPane,
  resolveActiveSession,
  resolveRightPaneVisibility,
  resolveSessionDisplayStatus,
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
import {
  formatToastMessageWithFilename,
  inferWorkbenchToastTone,
  type WorkbenchToastTone
} from "../utils/toast-format.js";
import { ArtifactsPane } from "./ArtifactsPane.js";
import { BackgroundTaskInspectorPane } from "./BackgroundTaskInspectorPane.js";
import {
  BotAvatarView,
  BotIdentityTag,
  GroupAvatarView,
  ParticipantAvatarView
} from "./BotAvatar.js";
import { BotGroupRightPanel } from "./BotGroupRightPanel.js";
import { ThreadPanel } from "./ThreadPanel.js";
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
import { DesktopUpdateBanner } from "./DesktopUpdateBanner.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";
import { ExpandedPaneChromeProvider } from "./PaneExpandControls.js";
import { FilePreviewModal } from "./FilePreviewModal.js";
import { FileTreePane } from "./FileTreePane.js";
import { LeftSidebar } from "./LeftSidebar.js";
import { LoginView } from "./LoginView.js";
import { PlanPreviewPane } from "./PlanPreviewPane.js";
import {
  CustomizeModal,
  RoutinesModal,
  SearchModal,
  SettingsModal
} from "./Modals.js";
import { OrgShareModal, OrgSharePreviewModal } from "./OrgShareModals.js";
import { RightInspector } from "./RightInspector.js";
import { SideChatDrawer } from "./SideChatDrawer.js";
import { SubagentInspectorPane } from "./SubagentInspectorPane.js";
import { TerminalPane } from "./TerminalPane.js";
import { TraceInspectorPane } from "./TraceInspectorPane.js";
import { WorktreeCleanupDialog } from "./WorktreeCleanupDialog.js";

const handledPasteEvents = new WeakSet<Event>();

export const WORKBENCH_LAYOUT_WIDTHS = {
  leftSidebar: 264,
  rightInspector: 308,
  threadWide: 340,
  sideChatWide: 360,
  sideChatCompact: 280,
  fileTree: 288,
  minConversation: 420,
  minCompactConversation: 520,
  minRightSplit: 260
} as const;

export interface WorkspacePaneLayoutInput {
  viewportWidth: number;
  compactWorkspace: boolean;
  leftSidebarOpen: boolean;
  rightInspectorOpen: boolean;
  sideChatOpen: boolean;
  threadOpen?: boolean;
  showFiles: boolean;
  hasRightSplit: boolean;
  hasExpandedPane?: boolean;
}

export interface WorkspacePaneLayoutResult {
  renderLeftSidebarInline: boolean;
  renderRightInspectorInline: boolean;
  renderFilesPane: boolean;
  renderRightSplit: boolean;
  availableMainWidthPx: number;
}

/**
 * 协调多面板并发时的水平宽度预算：
 * 优先保障主对话列（常规屏 >= 420px，紧凑屏 <= 1200px 下 >= 520px）与右侧主分屏面板（>= 260px）的可用宽度；
 * 紧凑屏下文件树与右侧主分屏互斥，且开启侧边对话覆盖抽屉时自动避让底层右分屏与文件树，避免压窄或残缺露边。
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
    hasRightSplit,
    hasExpandedPane = false
  } = input;

  if (hasExpandedPane) {
    const renderLeftSidebarInline = !compactWorkspace && leftSidebarOpen;
    return {
      renderLeftSidebarInline,
      renderRightInspectorInline: false,
      renderFilesPane: false,
      renderRightSplit: hasRightSplit,
      availableMainWidthPx:
        viewportWidth - (renderLeftSidebarInline ? WORKBENCH_LAYOUT_WIDTHS.leftSidebar : 0)
    };
  }

  if (compactWorkspace) {
    if (sideChatOpen) {
      return {
        renderLeftSidebarInline: false,
        renderRightInspectorInline: false,
        renderFilesPane: false,
        renderRightSplit: false,
        availableMainWidthPx: Math.max(0, viewportWidth - WORKBENCH_LAYOUT_WIDTHS.sideChatCompact)
      };
    }
    const renderRightSplit =
      hasRightSplit &&
      viewportWidth >=
        WORKBENCH_LAYOUT_WIDTHS.minCompactConversation + WORKBENCH_LAYOUT_WIDTHS.minRightSplit;
    const renderFilesPane =
      showFiles &&
      !renderRightSplit &&
      viewportWidth >=
        WORKBENCH_LAYOUT_WIDTHS.minCompactConversation + WORKBENCH_LAYOUT_WIDTHS.fileTree;
    return {
      renderLeftSidebarInline: false,
      renderRightInspectorInline: false,
      renderFilesPane,
      renderRightSplit,
      availableMainWidthPx: viewportWidth
    };
  }

  let renderLeftSidebarInline = leftSidebarOpen;
  const renderRightInspectorInline = !sideChatOpen && rightInspectorOpen;

  const sideChatWidth = sideChatOpen ? WORKBENCH_LAYOUT_WIDTHS.sideChatWide : 0;

  const threadWidth =
    !sideChatOpen && input.threadOpen ? WORKBENCH_LAYOUT_WIDTHS.threadWide : 0;

  const computeMainWidth = (leftInline: boolean) =>
    viewportWidth -
    (leftInline ? WORKBENCH_LAYOUT_WIDTHS.leftSidebar : 0) -
    (renderRightInspectorInline ? WORKBENCH_LAYOUT_WIDTHS.rightInspector : 0) -
    threadWidth -
    sideChatWidth;

  let availableMainWidthPx = computeMainWidth(renderLeftSidebarInline);

  const requiredCoreMainWidth =
    WORKBENCH_LAYOUT_WIDTHS.minConversation +
    (hasRightSplit ? WORKBENCH_LAYOUT_WIDTHS.minRightSplit : 0);
  const requiredTargetWidth =
    requiredCoreMainWidth +
    (showFiles ? WORKBENCH_LAYOUT_WIDTHS.fileTree : 0);

  // 优先收敛左侧导航栏（保留顶栏展开按钮供按需呼出），保全已显式打开的文件树与右侧分屏面板
  if (renderLeftSidebarInline && availableMainWidthPx < requiredTargetWidth) {
    renderLeftSidebarInline = false;
    availableMainWidthPx = computeMainWidth(false);
  }

  // 收起左侧栏后若仍不足以同时容纳主对话区、右侧分屏面板与文件树，则自动收敛文件树
  const requiredWithFilesWidth =
    requiredCoreMainWidth + WORKBENCH_LAYOUT_WIDTHS.fileTree;
  const renderFilesPane =
    showFiles && availableMainWidthPx >= requiredWithFilesWidth;

  return {
    renderLeftSidebarInline,
    renderRightInspectorInline,
    renderFilesPane,
    renderRightSplit: hasRightSplit,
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
    authError,
    sessionRecoveryState,
    ssoFlowState,
    startBrowserSsoLogin,
    cancelBrowserSsoLogin,
    ensureFreshAuthSession,
    retrySessionAuthRecovery,
    dismissSessionAuthRecovery,
    activeOrg,
    controlCenterClient,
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
    expandedWorkbenchPane,
    setExpandedWorkbenchPane,
    togglePanel,
    openBrowserPanel,
    pendingInterrupt,
    activeSessionStatus,
    sideChatOpen,
    activeThreadRootId,
    closeThread,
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
    activeArtifactFile,
    backgroundTasks,
    sessions,
    activeEphemeralSession,
    pendingSessionIsEphemeral,
    activeSessionId,
    loadingSessionId,
    sessionLoadError,
    artifacts,
    imLibraryPreviewArtifactId,
    imLibraryPreviewFile,
    connected,
    connectionError,
    client,
    setThemePreference,
    setPlatformBridge,
    triggerStartupAppUpdateCheck,
    controlCenterUrl,
    createNewSession,
    closeEphemeralSession,
    exportSession,
    insertIntoComposer,
    sendSideChat,
    toastMessage,
    showToast,
    dismissToast,
    pauseToastTimer,
    resumeToastTimer,
    deepLinkError,
    clearDeepLinkError,
    cloudSyncStatus,
    cloudSyncError,
    sessionSyncById,
    sessionSyncConflict,
    dismissedSyncBannerSessionId,
    retrySessionSync,
    retryLocalDaemonConnection,
    refreshCloudSessions,
    resolveSessionSyncConflict,
    setCloudSyncOffline,
    backgroundRefreshError,
    retryBackgroundRefresh,
    clearBackgroundRefreshError,
    messages,
    currentUser,
    bots,
    orgMembers,
    activeSessionBotProfile,
    refreshCloudBotsAndMembers,
    imRightPanelTab,
    openImRightPanelTab
  } = useHarnessStore();

  const { openContextMenu } = useContextMenu();
  const requiresCcAuth = Boolean(
    platformBridge.requireControlCenterAuth || platformBridge.defaultControlCenterUrl
  );

  useEffect(() => {
    setPlatformBridge(platformBridge);
  }, [platformBridge, setPlatformBridge]);

  useEffect(() => {
    if (!platformBridge.isDesktop || !platformBridge.checkForAppUpdate) {
      return;
    }
    const targetUrl = (controlCenterUrl || platformBridge.defaultControlCenterUrl || "").trim();
    if (!targetUrl) {
      return;
    }
    void triggerStartupAppUpdateCheck();
  }, [controlCenterUrl, platformBridge, triggerStartupAppUpdateCheck]);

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
    const isUnified = isUnifiedDesktopMode({
      platformBridge,
      currentUser,
      authStatus
    });
    const syncRemoteState = async (fromForeground = false) => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      const latest = useHarnessStore.getState();
      if (latest.sessionRecoveryState) {
        return;
      }
      if (fromForeground || latest.controlCenterClient.isAccessTokenExpiringSoon(120_000)) {
        const fresh = await ensureFreshAuthSession({
          bufferMs: 120_000,
          syncAfterRefresh: fromForeground
        });
        if (!fresh) return;
      }
      void refreshActiveCloudSessions();
      if (isUnified || (executionMode === "cloud" && connected)) {
        void refreshSessions();
      }
    };
    const handleForeground = () => {
      void syncRemoteState(true);
    };
    const handleStorageSync = (ev: StorageEvent) => {
      if (ev.key !== WEB_AUTH_STORAGE_KEY || !ev.newValue) return;
      try {
        const parsed = JSON.parse(ev.newValue) as {
          controlCenterUrl?: string;
          refreshToken?: string;
        };
        const savedCcUrl = parsed.controlCenterUrl?.trim().replace(/\/+$/, "");
        if (
          parsed.refreshToken &&
          (!savedCcUrl || savedCcUrl === useHarnessStore.getState().controlCenterUrl)
        ) {
          controlCenterClient.syncRefreshToken(parsed.refreshToken);
        }
      } catch {
        // 忽略跨标签页损坏存储项
      }
    };
    const timer = window.setInterval(() => void syncRemoteState(false), 3500);
    const proactiveAuthTimer = window.setInterval(() => {
      const latest = useHarnessStore.getState();
      if (latest.sessionRecoveryState) return;
      if (latest.controlCenterClient.isAccessTokenExpiringSoon(120_000)) {
        void ensureFreshAuthSession({ bufferMs: 120_000, syncAfterRefresh: false });
      }
    }, 30_000);
    window.addEventListener("focus", handleForeground);
    window.addEventListener("online", handleForeground);
    document.addEventListener("visibilitychange", handleForeground);
    window.addEventListener("storage", handleStorageSync);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(proactiveAuthTimer);
      window.removeEventListener("focus", handleForeground);
      window.removeEventListener("online", handleForeground);
      document.removeEventListener("visibilitychange", handleForeground);
      window.removeEventListener("storage", handleStorageSync);
    };
  }, [
    authStatus,
    platformBridge,
    connected,
    controlCenterClient,
    currentUser,
    ensureFreshAuthSession,
    executionMode,
    refreshActiveCloudSessions,
    refreshSessions
  ]);

  useEffect(() => {
    if (
      authStatus !== "authenticated" ||
      sessionRecoveryState !== null ||
      !currentUser?.id ||
      typeof controlCenterClient.subscribeChatNotifications !== "function"
    ) {
      return;
    }
    return controlCenterClient.subscribeChatNotifications((event) => {
      useHarnessStore.getState().handleChatNotificationEvent(event);
    });
  }, [authStatus, sessionRecoveryState, activeOrg?.id, currentUser?.id, controlCenterClient]);

  const hasBackgroundActiveLocalSession = useMemo(
    () =>
      executionMode === "local-daemon" &&
      sessions.some(
        (item) =>
          item.id !== activeSessionId &&
          isSessionActiveOrAwaiting(
            resolveSessionDisplayStatus(item, activeSessionId, backgroundTasks)
          )
      ),
    [activeSessionId, backgroundTasks, executionMode, sessions]
  );

  const hasAnyActiveLocalSession = useMemo(
    () =>
      executionMode === "local-daemon" &&
      (isSessionActiveOrAwaiting(activeSessionStatus) ||
        backgroundTasks.some((task) => task.status === "running") ||
        sessions.some((item) =>
          isSessionActiveOrAwaiting(
            resolveSessionDisplayStatus(item, activeSessionId, backgroundTasks)
          )
        )),
    [activeSessionId, activeSessionStatus, backgroundTasks, executionMode, sessions]
  );

  // 本地守护进程存在运行中/待处理会话时，定期在短时 llmToken 临期前自动续期并同步给本地守护进程，防止长回合 15 分钟后 401 中断
  useEffect(() => {
    if (
      !connected ||
      executionMode !== "local-daemon" ||
      authStatus !== "authenticated" ||
      !hasAnyActiveLocalSession
    ) {
      return;
    }
    const checkAndRefreshManagedToken = () => {
      const state = useHarnessStore.getState();
      if (state.executionMode !== "local-daemon" || state.authStatus !== "authenticated") {
        return;
      }
      const models = state.settings?.models ?? [];
      const hasManagedCapability =
        models.some((m) => m.managed && m.enabled && m.provider !== "mock") ||
        (state.cloudConnections?.length ?? 0) > 0;
      if (!hasManagedCapability) return;
      const expiresMs = state.managedTokenExpiresAt ? Date.parse(state.managedTokenExpiresAt) : NaN;
      if (!Number.isFinite(expiresMs) || expiresMs - Date.now() < 180_000) {
        void state.syncLocalDaemonRuntimeContext();
      }
    };
    const handleVisibilityOrFocus = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      checkAndRefreshManagedToken();
    };
    checkAndRefreshManagedToken();
    const timer = window.setInterval(checkAndRefreshManagedToken, 30_000);
    window.addEventListener("focus", handleVisibilityOrFocus);
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
    };
  }, [authStatus, connected, executionMode, hasAnyActiveLocalSession]);

  // 本地守护进程存在后台运行或待处理会话时定期同步会话状态，确保并行执行期间侧栏与防休眠状态实时更新
  useEffect(() => {
    if (!connected || executionMode !== "local-daemon" || !hasBackgroundActiveLocalSession) {
      return;
    }
    const syncLocalSessions = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      void refreshSessions();
    };
    const timer = window.setInterval(syncLocalSessions, 3500);
    window.addEventListener("focus", syncLocalSessions);
    document.addEventListener("visibilitychange", syncLocalSessions);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", syncLocalSessions);
      document.removeEventListener("visibilitychange", syncLocalSessions);
    };
  }, [connected, executionMode, hasBackgroundActiveLocalSession, refreshSessions]);

  useEffect(() => {
    const isInsideVncViewport = (node: EventTarget | null): boolean =>
      node instanceof Element && Boolean(node.closest('[data-testid="novnc-viewport-root"]'));

    const onKeyDown = (e: KeyboardEvent) => {
      if (
        document.querySelector('[data-modal-backdrop="true"]') ||
        isInsideVncViewport(e.target) ||
        isInsideVncViewport(document.activeElement)
      ) {
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "o") {
        e.preventDefault();
        if (isBotOrGroupSession(resolveActiveSession(useHarnessStore.getState()))) return;
        cycleViewDensity();
        showToast(
          `对话视图密度已切换为「${formatViewDensityLabel(useHarnessStore.getState().viewDensity)}」`
        );
      } else if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setModalOpen("search", true);
      } else if (mod && e.key === ";") {
        e.preventDefault();
        if (isBotOrGroupSession(resolveActiveSession(useHarnessStore.getState()))) return;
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

    const isImActive = isBotOrGroupSession(resolveActiveSession(useHarnessStore.getState()));

    openContextMenu(e, [
      {
        id: "ws-new-chat",
        label: "新建对话",
        onSelect: () => {
          void createNewSession();
        }
      },
      ...(isImActive
        ? []
        : [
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
            }
          ]),
      { id: "ws-div-1", type: "divider" },
      {
        id: "ws-theme-light",
        label: "切换主题：浅色",
        onSelect: () => setThemePreference("light")
      },
      {
        id: "ws-theme-dark",
        label: "切换主题：深色",
        onSelect: () => setThemePreference("dark")
      },
      {
        id: "ws-theme-system",
        label: "切换主题：跟随系统",
        onSelect: () => setThemePreference("system")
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
  const {
    showFiles,
    showDiff,
    showBrowser,
    showTerminal,
    showArtifact,
    showTrace,
    showSubagent,
    showBackground,
    showPlan
  } = resolveRightPaneVisibility(openPanels, activeArtifactId, {
    disableWorkbenchPanels: isImSession,
    activeArtifactFile
  });
  const isSwitchingSession = Boolean(loadingSessionId && loadingSessionId !== activeSessionId);
  const isShowingSessionLoadErrorCard = Boolean(
    sessionLoadError &&
      !isSwitchingSession &&
      (sessionLoadError.sessionId !== activeSessionId || messages.length === 0)
  );
  const loadingTargetSession = isSwitchingSession
    ? (sessions.find((item) => item.id === loadingSessionId) ?? null)
    : null;
  const failedTargetSession =
    isShowingSessionLoadErrorCard && sessionLoadError
      ? (sessions.find((item) => item.id === sessionLoadError.sessionId) ?? null)
      : null;
  const headerSession = isSwitchingSession
    ? loadingTargetSession
    : isShowingSessionLoadErrorCard
      ? failedTargetSession
      : activeSession;
  const isHeaderLoading = Boolean(loadingSessionId);
  const isEphemeralActive =
    !isSwitchingSession &&
    Boolean(activeEphemeralSession || pendingSessionIsEphemeral || activeSession?.isEphemeral);
  const headerPeerUser =
    headerSession?.kind === "user_dm"
      ? headerSession.participants?.find((p) => p.type === "user" && p.id !== currentUser?.id)
      : undefined;
  const headerPeerMember = headerPeerUser
    ? orgMembers.find((m) => m.userId === headerPeerUser.id)
    : undefined;
  const resolvedSessionTitle = headerSession
    ? headerSession.kind === "bot_dm" && headerSession.botId
      ? (bots.find((b) => b.id === headerSession.botId)?.name || headerSession.title)
      : headerSession.kind === "user_dm"
        ? (headerPeerMember?.displayName || headerPeerUser?.name || headerSession.title)
        : headerSession.title
    : "";
  const headerTitle = isSwitchingSession
    ? headerSession
      ? formatSessionTitleForDisplay(resolvedSessionTitle)
      : "加载中…"
    : isShowingSessionLoadErrorCard
      ? headerSession
        ? formatSessionTitleForDisplay(resolvedSessionTitle)
        : "加载失败"
      : isEphemeralActive && !headerSession
        ? "临时会话"
        : headerSession
          ? formatSessionTitleForDisplay(resolvedSessionTitle)
          : "新对话";
  const showSeparateEphemeralTitle =
    !isEphemeralActive ||
    Boolean(
      headerSession &&
        resolvedSessionTitle.trim() &&
        resolvedSessionTitle.trim() !== "临时会话" &&
        resolvedSessionTitle.trim() !== "新对话"
    );
  const [exportMenuOpen, setExportMenuOpen] = useState(false);

  useEffect(() => {
    setExportMenuOpen(false);
  }, [activeSessionId, loadingSessionId]);

  const workspaceRef = useRef<HTMLDivElement>(null);
  const conversationColumnRef = useRef<HTMLDivElement>(null);
  const composerAttachmentIngressRef = useRef<ComposerAttachmentIngress | null>(null);
  const dragDepthRef = useRef(0);
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);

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
  const botsById = useMemo(() => {
    const map = new Map<string, (typeof bots)[number]>();
    for (const bot of bots) {
      map.set(bot.id, bot);
    }
    return map;
  }, [bots]);
  const orgMembersById = useMemo(() => {
    const map = new Map<string, (typeof orgMembers)[number]>();
    for (const member of orgMembers) {
      map.set(member.userId, member);
    }
    return map;
  }, [orgMembers]);
  const matchedHeaderBot =
    activeSession?.kind === "bot_dm" && activeSession.botId
      ? botsById.get(activeSession.botId)
      : undefined;
  const headerBotAvatar =
    activeSession?.kind === "bot_dm"
      ? (matchedHeaderBot?.avatar ??
        (activeSessionBotProfile?.sessionId === activeSession.id
          ? activeSessionBotProfile.avatar
          : undefined))
      : undefined;

  const compactWorkspace = viewportWidth <= 1200;
  const effectiveSideChatOpen = !isImSession && sideChatOpen;
  const useImRightPanel = executionMode === "cloud" && isImSession;
  const effectiveRightInspectorOpen = (!isImSession || useImRightPanel) && rightInspectorOpen;
  const effectiveThreadOpen = isImSession && Boolean(activeThreadRootId) && !effectiveSideChatOpen;
  const rightInspectorVisible = effectiveRightInspectorOpen && !effectiveSideChatOpen;
  const hasRightSplit =
    !isImSession &&
    ((showArtifact && (artifacts.length > 0 || Boolean(activeArtifactFile))) ||
      showDiff ||
      showBrowser ||
      showTrace ||
      showSubagent ||
      showBackground ||
      showPlan);
  const finalArtifacts = useMemo(() => filterFinalArtifacts(artifacts), [artifacts]);
  const hasArtifactContent = Boolean(
    (activeArtifactId && finalArtifacts.length > 0) || activeArtifactFile
  );
  const hasImLibraryPreview = Boolean(
    imRightPanelTab === "library" &&
      ((imLibraryPreviewArtifactId &&
        artifacts.some((a) => a.artifactId === imLibraryPreviewArtifactId)) ||
        imLibraryPreviewFile)
  );
  const effectiveExpandedPane = resolveActiveExpandedPane({
    expandedWorkbenchPane,
    isImSession,
    useImRightPanel,
    rightInspectorOpen,
    imRightPanelTab,
    hasImLibraryPreview,
    hasFilePreview: Boolean(filePreviewTarget),
    visibility: {
      showFiles,
      showDiff,
      showBrowser,
      showTerminal,
      showArtifact,
      showTrace,
      showSubagent,
      showBackground,
      showPlan
    },
    hasArtifactContent
  });
  const isAnyPaneExpanded = effectiveExpandedPane !== null;
  const isImLibraryExpanded = effectiveExpandedPane === "im-library";
  const isMainAreaExpanded = isAnyPaneExpanded && !isImLibraryExpanded;
  const compactSideChatOpen = compactWorkspace && effectiveSideChatOpen && !isMainAreaExpanded;
  const sideChatTriggerRef = useRef<HTMLButtonElement>(null);
  const wasCompactSideChatOpen = useRef(false);
  useEffect(() => {
    if (wasCompactSideChatOpen.current && !compactSideChatOpen && document.activeElement === document.body) {
      sideChatTriggerRef.current?.focus({ preventScroll: true });
    }
    wasCompactSideChatOpen.current = compactSideChatOpen;
  }, [compactSideChatOpen]);

  const { renderLeftSidebarInline, renderFilesPane, renderRightSplit } =
    resolveWorkspacePaneLayout({
      viewportWidth,
      compactWorkspace,
      leftSidebarOpen,
      rightInspectorOpen: effectiveRightInspectorOpen,
      sideChatOpen: effectiveSideChatOpen,
      threadOpen: effectiveThreadOpen,
      showFiles,
      hasRightSplit,
      hasExpandedPane: isAnyPaneExpanded
    });

  useEffect(() => {
    if (expandedWorkbenchPane !== null && effectiveExpandedPane === null) {
      setExpandedWorkbenchPane(null);
    }
  }, [expandedWorkbenchPane, effectiveExpandedPane, setExpandedWorkbenchPane]);

  const prevExpandedSessionRef = useRef<string | null>(activeSessionId);
  useEffect(() => {
    if (prevExpandedSessionRef.current !== activeSessionId) {
      prevExpandedSessionRef.current = activeSessionId;
      if (useHarnessStore.getState().expandedWorkbenchPane !== null) {
        setExpandedWorkbenchPane(null);
      }
    }
  }, [activeSessionId, setExpandedWorkbenchPane]);

  useEffect(() => {
    if (!effectiveExpandedPane) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.key !== "Escape") return;
      if (
        document.querySelector(
          '[data-modal-backdrop="true"], [data-context-menu-portal="true"], [data-floating-portal="true"]'
        )
      ) {
        return;
      }
      const target = e.target;
      const inXterm = target instanceof Element && Boolean(target.closest(".xterm"));
      if (e.defaultPrevented && !inXterm) return;
      e.preventDefault();
      setExpandedWorkbenchPane(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [effectiveExpandedPane, setExpandedWorkbenchPane]);

  const [topCompactDrawer, setTopCompactDrawer] = useState<"thread" | "inspector">("inspector");
  useEffect(() => {
    if (activeThreadRootId) {
      setTopCompactDrawer("thread");
    }
  }, [activeThreadRootId]);
  useEffect(() => {
    if (effectiveRightInspectorOpen && !activeThreadRootId) {
      setTopCompactDrawer("inspector");
    }
  }, [effectiveRightInspectorOpen, activeThreadRootId]);
  useEffect(() => {
    if (imLibraryPreviewArtifactId || imLibraryPreviewFile) {
      setTopCompactDrawer("inspector");
    }
  }, [imLibraryPreviewArtifactId, imLibraryPreviewFile]);
  const leftSidebarDeferredByWidth =
    !compactWorkspace && leftSidebarOpen && !renderLeftSidebarInline;
  const [deferredLeftOverlayOpen, setDeferredLeftOverlayOpen] = useState(false);
  const leftSidebarVisibleAnywhere =
    renderLeftSidebarInline ||
    (compactWorkspace && leftSidebarOpen && !compactSideChatOpen) ||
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
    filePreviewTarget,
    effectiveExpandedPane
  ]);
  const hasOpenModal =
    searchModalOpen ||
    customizeModalOpen ||
    routinesModalOpen ||
    settingsModalOpen ||
    shareModalOpen ||
    sharedPreviewOpen ||
    Boolean(worktreeCleanupModal) ||
    (Boolean(filePreviewTarget) && effectiveExpandedPane !== "file") ||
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

  useEffect(() => {
    if (previousCompactWorkspace.current === compactWorkspace) return;
    previousCompactWorkspace.current = compactWorkspace;
    if (compactWorkspace && leftSidebarOpen) toggleLeftSidebar();
    if (compactWorkspace && rightInspectorOpen) setRightInspectorOpen(false);
  }, [compactWorkspace, leftSidebarOpen, rightInspectorOpen, toggleLeftSidebar, setRightInspectorOpen]);

  useEffect(() => {
    const isUnified = isUnifiedDesktopMode({
      platformBridge,
      currentUser,
      authStatus
    });
    if ((!isUnified && executionMode !== "cloud") || typeof window === "undefined") return;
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
  }, [authStatus, platformBridge, currentUser, executionMode, retrySessionSync, setCloudSyncOffline]);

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
      if (resolveActiveSession(useHarnessStore.getState())?.readOnly) return;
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
    if (activeSession?.readOnly || hasOpenModal || !hasDraggableFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsFileDragOver(true);
  };

  const handleConversationDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (activeSession?.readOnly || hasOpenModal || !hasDraggableFiles(e.dataTransfer)) return;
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
    if (activeSession?.readOnly || hasOpenModal || !hasDraggableFiles(e.dataTransfer)) return;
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

  const handleOpenLeftSidebar = useCallback(() => {
    if (leftSidebarDeferredByWidth) {
      setDeferredLeftOverlayOpen(true);
    } else {
      toggleLeftSidebar();
    }
  }, [leftSidebarDeferredByWidth, toggleLeftSidebar]);

  const expandedChromeValue = useMemo(
    () => ({
      activeExpandedPane: effectiveExpandedPane,
      platformBridge,
      showLeftSidebarExpandButton: !leftSidebarVisibleAnywhere,
      onOpenLeftSidebar: handleOpenLeftSidebar
    }),
    [effectiveExpandedPane, handleOpenLeftSidebar, leftSidebarVisibleAnywhere, platformBridge]
  );

  const { runningBackgroundTaskCount, hasFailedBackgroundTask } = useMemo(() => {
    let running = 0;
    let hasFailed = false;
    for (const task of backgroundTasks) {
      if (task.status === "running") running += 1;
      else if (task.status === "failed") hasFailed = true;
    }
    return {
      runningBackgroundTaskCount: running,
      hasFailedBackgroundTask: hasFailed
    };
  }, [backgroundTasks]);

  if (requiresCcAuth && authStatus !== "authenticated") {
    return (
      <>
        <LoginView platformBridge={platformBridge} />
        <DesktopUpdateBanner placement="floating" />
      </>
    );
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
    syncBannerKind !== null &&
    dismissedSyncBannerSessionId !== syncBannerDismissKey &&
    !(isShowingSessionLoadErrorCard && syncBannerKind === "error");

  return (
    <div
      onContextMenu={handleFallbackContextMenu}
      className="flex h-screen w-screen overflow-hidden bg-canvas text-fg"
    >
      {renderLeftSidebarInline && <LeftSidebar />}
      {((compactWorkspace && leftSidebarOpen && !compactSideChatOpen) ||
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
      <ExpandedPaneChromeProvider value={expandedChromeValue}>
      <div
        data-testid="workbench-main-stage"
        data-expanded-pane={effectiveExpandedPane ?? undefined}
        className="relative flex min-w-0 flex-1 overflow-hidden"
      >
      <main
        inert={compactSideChatOpen}
        className={`flex min-w-0 flex-1 flex-col overflow-hidden ${
          isImLibraryExpanded ? "hidden" : ""
        }`}
      >
        {/* Minimal Frameless Header Bar */}
        <header
          data-tauri-drag-region
          className={`flex h-11 shrink-0 items-center justify-between px-3 text-xs select-none border-b border-subtle ${
            isMainAreaExpanded ? "hidden" : ""
          }`}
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
            {isImSession ? (
              <button
                type="button"
                data-testid="header-im-details-trigger"
                aria-label="详情"
                onClick={() => openImRightPanelTab("details")}
                className="-ml-1.5 flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-left transition hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {activeSession?.kind === "bot_dm" && (
                  <BotAvatarView
                    avatar={headerBotAvatar}
                    name={headerTitle}
                    size="md"
                    testId="header-im-bot-avatar"
                  />
                )}
                {activeSession?.kind === "user_dm" && (
                  <ParticipantAvatarView
                    type="user"
                    seed={headerPeerUser?.id || activeSession.id}
                    avatar={headerPeerMember?.avatar ?? headerPeerUser?.avatar}
                    name={headerTitle}
                    size="md"
                    className={activeSession.readOnly ? "opacity-60 grayscale" : undefined}
                    testId="header-im-user-avatar"
                  />
                )}
                {activeSession?.kind === "group" && (
                  <GroupAvatarView
                    participants={activeSession.participants ?? []}
                    botsById={botsById}
                    usersById={orgMembersById}
                    size="md"
                    testId="header-im-group-avatar"
                  />
                )}
                <span
                  data-testid="workbench-header-title"
                  className="max-w-[280px] truncate text-[13px] font-medium text-fg sm:max-w-[420px]"
                  title={headerTitle}
                >
                  {headerTitle}
                </span>
                {activeSession?.kind === "bot_dm" && (
                  <BotIdentityTag testId="header-im-bot-badge" />
                )}
                {activeSession?.kind === "user_dm" && activeSession.readOnly && (
                  <span
                    data-testid="header-im-disabled-badge"
                    className="inline-flex shrink-0 items-center rounded bg-status-neutral-bg px-1.5 py-0.5 text-[10px] font-medium leading-none text-fg-muted"
                  >
                    已停用
                  </span>
                )}
              </button>
            ) : (
              showSeparateEphemeralTitle && (
                <span
                  data-testid="workbench-header-title"
                  className="max-w-[280px] truncate font-medium text-fg-secondary sm:max-w-[420px]"
                  title={headerTitle}
                >
                  {headerTitle}
                </span>
              )
            )}
            {isEphemeralActive && (
              <>
                <span
                  data-testid="ephemeral-session-badge"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent"
                >
                  <Ghost className="h-3 w-3" aria-hidden="true" />
                  <span>临时会话</span>
                </span>
                <Button
                  variant="secondary"
                  size="xs"
                  pill
                  data-testid="close-ephemeral-session-btn"
                  title="退出临时会话"
                  onClick={() => {
                    if (activeEphemeralSession) {
                      void closeEphemeralSession();
                    } else {
                      void createNewSession({ isEphemeral: false });
                    }
                  }}
                  className="shrink-0 gap-1 px-2 py-0.5 text-fg-secondary"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                  <span>退出临时会话</span>
                </Button>
              </>
            )}
            {!connected && connectionError && (
              <span className="flex items-center gap-1 rounded-full bg-danger/15 py-0.5 pl-2 pr-1 text-[11px] text-danger">
                <span>已断开（{connectionError}）</span>
                <Button
                  variant="ghost"
                  size="xs"
                  pill
                  onClick={() => {
                    const isUnified = isUnifiedDesktopMode({
                      platformBridge,
                      currentUser,
                      authStatus
                    });
                    if (isUnified) {
                      if (executionMode === "cloud") {
                        void refreshCloudSessions();
                      } else {
                        void retryLocalDaemonConnection();
                      }
                      return;
                    }
                    void init(client.getBaseUrl());
                  }}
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
              <Button
                variant="ghost"
                size="xs"
                pill
                data-testid="header-group-members-btn"
                title="成员"
                aria-label={
                  activeSession.participants && activeSession.participants.length > 0
                    ? `群成员（${activeSession.participants.length}）`
                    : "群成员"
                }
                onClick={() => {
                  openImRightPanelTab("members");
                  void refreshCloudBotsAndMembers();
                }}
                className="gap-1.5 px-2 py-1 font-normal"
              >
                {activeSession.participants && activeSession.participants.length > 0 ? (
                  <>
                    <span className="flex items-center -space-x-0.5" aria-hidden="true">
                      {activeSession.participants.slice(0, 4).map((part) => {
                        const liveBot =
                          part.type === "bot" ? bots.find((b) => b.id === part.id) : undefined;
                        const liveUser =
                          part.type === "user" ? orgMembersById.get(part.id) : undefined;
                        const partName = liveBot?.name || liveUser?.displayName || part.name;
                        const partAvatar =
                          part.type === "bot"
                            ? (liveBot?.avatar ?? part.avatar)
                            : (liveUser?.avatar ?? part.avatar);
                        return (
                          <ParticipantAvatarView
                            key={`${part.type}:${part.id}`}
                            type={part.type}
                            seed={part.type === "user" ? part.id : undefined}
                            avatar={partAvatar}
                            name={partName}
                            size="xs"
                            className="ring-1 ring-canvas"
                          />
                        );
                      })}
                    </span>
                    <span
                      data-testid="header-group-member-count"
                      className="text-[11px] font-medium text-fg-secondary tabular-nums"
                    >
                      {activeSession.participants.length}
                    </span>
                  </>
                ) : (
                  <Users className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </Button>
            )}

            {!isImSession && activeSessionId && (
              <DropdownButton
                data-testid="workbench-export-btn"
                menuTestId="workbench-export-menu"
                menuAriaLabel="选择会话导出格式"
                title="导出"
                variant="ghost"
                size="xs"
                pill
                hideChevron
                disabled={isHeaderLoading}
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
            {!isImSession && authStatus === "authenticated" && activeSessionId && !isEphemeralActive && (
              <Button
                variant="ghost"
                size="xs"
                pill
                disabled={isHeaderLoading}
                data-testid="header-share-session-btn"
                title="分享"
                onClick={() => openShareModal("session")}
                className="px-2.5 py-1 font-normal"
              >
                <Share2 className="h-3.5 w-3.5" />
                <span>分享</span>
              </Button>
            )}

            {!isImSession && (
              <Button
                variant={sideChatOpen ? "soft" : "ghost"}
                size="xs"
                pill
                ref={sideChatTriggerRef}
                title="侧边对话"
                aria-expanded={effectiveSideChatOpen}
                onClick={() => setModalOpen("sideChat", !sideChatOpen)}
                className="px-2.5 py-1 font-normal"
              >
                <MessageSquareDashed className="h-3.5 w-3.5" />
                <span>侧边对话</span>
              </Button>
            )}

            {useImRightPanel && !rightInspectorVisible && (
              <Button
                variant="ghost"
                size="icon"
                data-testid="im-right-panel-expand-btn"
                aria-label="打开详情"
                onClick={toggleRightInspector}
              >
                <PanelRightOpen className="h-4 w-4" />
              </Button>
            )}

            {!isImSession && !rightInspectorVisible && (backgroundTasks.length > 0 || showBackground) && (
              <Button
                variant={
                  showBackground || runningBackgroundTaskCount > 0 ? "soft" : "ghost"
                }
                size="xs"
                pill
                data-testid="header-background-tasks-btn"
                data-bg-running-count={runningBackgroundTaskCount}
                title="打开/关闭后台任务"
                aria-label={
                  runningBackgroundTaskCount > 0
                    ? `打开或关闭后台任务，当前 ${runningBackgroundTaskCount} 个运行中`
                    : `打开或关闭后台任务，共 ${backgroundTasks.length} 个`
                }
                aria-pressed={showBackground}
                onClick={() => togglePanel("background")}
                className={`px-2.5 py-1 font-normal ${
                  runningBackgroundTaskCount > 0
                    ? "text-accent"
                    : hasFailedBackgroundTask && !showBackground
                      ? "text-status-danger-fg"
                      : ""
                }`}
              >
                {runningBackgroundTaskCount > 0 ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {runningBackgroundTaskCount > 0
                    ? `后台任务 ${runningBackgroundTaskCount}`
                    : `后台任务 ${backgroundTasks.length}`}
                </span>
              </Button>
            )}

            {!isImSession && !rightInspectorVisible && !effectiveSideChatOpen && (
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

            {!effectiveSideChatOpen &&
              !effectiveRightInspectorOpen &&
              !effectiveThreadOpen &&
              platformBridge.isDesktop && (
              <DesktopWindowControls
                platformBridge={platformBridge}
                className="ml-2 border-l border-strong pl-2"
              />
            )}
          </div>
        </header>

        {!isMainAreaExpanded && sessionRecoveryState?.dismissed && (
          <div
            role="alert"
            data-testid="session-auth-recovery-banner"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-danger/30 bg-status-danger-bg px-4 py-2 text-xs text-danger"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">
                {sessionRecoveryState.message} 当前会话内容与输入草稿已保留。
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={sessionRecoveryState.retrying}
                data-testid="session-recovery-banner-retry-btn"
                onClick={() => void retrySessionAuthRecovery()}
                className="whitespace-nowrap font-normal"
              >
                {sessionRecoveryState.retrying ? "重试中..." : "重试"}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="xs"
                disabled={ssoFlowState === "waiting_browser" || ssoFlowState === "exchanging"}
                data-testid="session-recovery-banner-relogin-btn"
                onClick={() => void startBrowserSsoLogin()}
                className="whitespace-nowrap"
              >
                重新登录
              </Button>
            </div>
          </div>
        )}

        {!isMainAreaExpanded && deepLinkError && (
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

        {!isMainAreaExpanded && activeSession?.isArchived && (
          <div
            data-testid="session-archived-banner"
            className="flex shrink-0 items-center justify-between gap-3 border-b border-subtle bg-sidebar px-4 py-1.5 text-xs text-fg-secondary"
          >
            <span>此对话已归档</span>
            <button
              type="button"
              data-testid="session-unarchive-btn"
              onClick={() => void useHarnessStore.getState().toggleSessionArchive(activeSession.id)}
              className="shrink-0 rounded-md border border-subtle bg-elevated px-2.5 py-0.5 text-[11px] font-medium text-fg transition hover:bg-hover"
            >
              取消归档
            </button>
          </div>
        )}

        {!isMainAreaExpanded && <DesktopUpdateBanner placement="workbench" />}

        {/* Elastic Multi-Panel Workspace Area */}
        <div ref={workspaceRef} className="flex min-h-0 flex-1 overflow-hidden">
          {renderFilesPane && <FileTreePane onAttachFile={handleAttachWorkspaceFile} />}

          <div
            className={`flex min-w-0 flex-1 flex-col overflow-hidden ${
              effectiveExpandedPane === "file" ? "hidden" : ""
            }`}
          >
            <div
              className={`flex min-h-0 flex-1 overflow-hidden ${
                effectiveExpandedPane === "terminal" ? "hidden" : ""
              }`}
            >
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
                className={
                  isMainAreaExpanded
                    ? "hidden"
                    : `relative flex ${
                        compactWorkspace ? "min-w-[min(520px,100%)]" : "min-w-[min(420px,100%)]"
                      } flex-1 flex-col overflow-hidden`
                }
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

              {renderRightSplit && !isImSession && showArtifact && <ArtifactsPane />}
              {renderRightSplit && showDiff && <DiffReviewerPane />}
              {renderRightSplit && showBrowser && (
                <BuiltInBrowserPane platformBridge={platformBridge} />
              )}
              {renderRightSplit && showTrace && <TraceInspectorPane />}
              {renderRightSplit && showSubagent && <SubagentInspectorPane />}
              {renderRightSplit && showBackground && <BackgroundTaskInspectorPane />}
              {renderRightSplit && showPlan && <PlanPreviewPane />}
            </div>

            {showTerminal && (
              <TerminalPane hidden={isMainAreaExpanded && effectiveExpandedPane !== "terminal"} />
            )}
          </div>
          <FilePreviewModal />
        </div>
      </main>

      {isMainAreaExpanded ? null : effectiveSideChatOpen ? (
        <>
          {compactWorkspace && (
            <button
              type="button"
              aria-label="关闭侧边对话遮罩"
              tabIndex={-1}
              className="fixed inset-0 z-40 cursor-default bg-black/25 backdrop-blur-[1px] transition-opacity"
              onClick={() => setModalOpen("sideChat", false)}
            />
          )}
          <SideChatDrawer platformBridge={platformBridge} compact={compactWorkspace} />
        </>
      ) : isImSession ? (
        compactWorkspace ? (
          <>
            {!isImLibraryExpanded && (effectiveThreadOpen || effectiveRightInspectorOpen) && (
              <button
                type="button"
                aria-label={
                  effectiveThreadOpen && (!effectiveRightInspectorOpen || topCompactDrawer === "thread")
                    ? "关闭话题"
                    : "关闭右侧栏"
                }
                className="fixed inset-0 z-40 cursor-default bg-black/25 backdrop-blur-[1px] transition-opacity"
                onClick={() => {
                  if (
                    effectiveThreadOpen &&
                    (!effectiveRightInspectorOpen || topCompactDrawer === "thread")
                  ) {
                    closeThread();
                  } else {
                    setRightInspectorOpen(false);
                  }
                }}
              />
            )}
            {effectiveThreadOpen && (
              <div
                className={
                  isImLibraryExpanded
                    ? "hidden"
                    : `fixed inset-y-0 right-0 shadow-2xl ${
                        !effectiveRightInspectorOpen || topCompactDrawer === "thread" ? "z-50" : "z-[45]"
                      }`
                }
              >
                <ThreadPanel
                  compact
                  platformBridge={platformBridge}
                  showWindowControls={
                    !effectiveRightInspectorOpen || topCompactDrawer === "thread"
                  }
                  deferEscape={effectiveRightInspectorOpen && topCompactDrawer === "inspector"}
                  onOpenTicketFromThread={() => setTopCompactDrawer("inspector")}
                />
              </div>
            )}
            {useImRightPanel && effectiveRightInspectorOpen && (
              <div
                className={
                  isImLibraryExpanded
                    ? "flex h-full min-w-0 flex-1"
                    : `fixed inset-y-0 right-0 shadow-2xl ${
                        !effectiveThreadOpen || topCompactDrawer === "inspector" ? "z-50" : "z-[45]"
                      }`
                }
              >
                <BotGroupRightPanel
                  platformBridge={platformBridge}
                  compact={!isImLibraryExpanded}
                  showWindowControls={
                    isImLibraryExpanded || !effectiveThreadOpen || topCompactDrawer === "inspector"
                  }
                  deferEscape={effectiveThreadOpen && topCompactDrawer === "thread"}
                />
              </div>
            )}
          </>
        ) : (
          <>
            {effectiveThreadOpen && (
              <div className={isImLibraryExpanded ? "hidden" : "flex h-full shrink-0"}>
                <ThreadPanel
                  platformBridge={platformBridge}
                  showWindowControls={!effectiveRightInspectorOpen}
                />
              </div>
            )}
            {useImRightPanel && (
              <BotGroupRightPanel platformBridge={platformBridge} showWindowControls />
            )}
          </>
        )
      ) : compactWorkspace ? (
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
      </div>
      </ExpandedPaneChromeProvider>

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

      {sessionRecoveryState && !sessionRecoveryState.dismissed && (
        <div
          data-modal-backdrop="true"
          className="fixed inset-0 z-[105] flex items-center justify-center bg-black/40 p-4 backdrop-blur-[2px]"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="session-auth-recovery-title"
            data-testid="session-auth-recovery-modal"
            className="w-full max-w-md rounded-2xl border border-strong bg-elevated p-5 text-fg shadow-popover"
          >
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-status-danger-bg text-danger">
                <AlertTriangle className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1 space-y-1.5">
                <h2 id="session-auth-recovery-title" className="text-sm font-semibold text-fg">
                  {sessionRecoveryState.reason === "disabled" ? "账号已停用" : "登录会话已失效"}
                </h2>
                <p className="text-xs leading-relaxed text-fg-secondary">
                  {sessionRecoveryState.message}
                </p>
                <p className="text-xs leading-relaxed text-fg-muted">
                  当前会话、输入草稿与面板状态已保留。重新登录后将原位恢复连接，也可先返回工作台查看内容。
                </p>
                {authError && authError !== sessionRecoveryState.message && (
                  <div
                    role="alert"
                    className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger"
                  >
                    {authError}
                  </div>
                )}
              </div>
            </div>

            {ssoFlowState === "waiting_browser" || ssoFlowState === "exchanging" ? (
              <div className="mt-4 flex items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-2 text-xs text-fg-secondary">
                <div className="flex items-center gap-2">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" aria-hidden="true" />
                  <span>
                    {ssoFlowState === "exchanging"
                      ? "正在恢复工作台会话..."
                      : "请在浏览器中完成登录授权..."}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => void cancelBrowserSsoLogin()}
                >
                  取消
                </Button>
              </div>
            ) : null}

            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="md"
                data-testid="session-recovery-return-btn"
                onClick={dismissSessionAuthRecovery}
                className="mr-auto text-fg-secondary"
              >
                返回工作台
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={sessionRecoveryState.retrying}
                data-testid="session-recovery-retry-btn"
                onClick={() => void retrySessionAuthRecovery()}
                className="gap-1.5"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${sessionRecoveryState.retrying ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                <span>{sessionRecoveryState.retrying ? "重试中..." : "重试"}</span>
              </Button>
              <Button
                type="button"
                variant="primary"
                size="md"
                disabled={ssoFlowState === "waiting_browser" || ssoFlowState === "exchanging"}
                data-testid="session-recovery-relogin-btn"
                onClick={() => void startBrowserSsoLogin()}
              >
                重新登录
              </Button>
            </div>
          </div>
        </div>
      )}

      {toastMessage && (() => {
        const toastTone: WorkbenchToastTone =
          toastMessage.tone ?? inferWorkbenchToastTone(toastMessage.text);
        const isErrorToast = toastTone === "error";
        const toastIconClass =
          toastTone === "success"
            ? "text-status-success-fg"
            : toastTone === "warn"
              ? "text-status-warn-fg"
              : toastTone === "error"
                ? "text-danger"
                : "text-accent";
        const toastBorderClass = isErrorToast ? "border-danger/40" : "border-strong";
        const toastBottomClass = hasOpenModal
          ? "bottom-4"
          : effectiveSideChatOpen
            ? "bottom-16"
            : rightInspectorVisible && !compactWorkspace
              ? "bottom-4"
              : "bottom-24";
        const formattedToastText = formatToastMessageWithFilename(toastMessage.text);
        const ToastIcon =
          toastTone === "success"
            ? CheckCircle2
            : toastTone === "warn"
              ? AlertTriangle
              : toastTone === "error"
                ? AlertCircle
                : Info;
        return (
          <div
            role={isErrorToast ? "alert" : "status"}
            aria-live={isErrorToast ? "assertive" : "polite"}
            data-testid="workbench-toast"
            data-toast-tone={toastTone}
            data-toast-placement={hasOpenModal ? "modal-bottom-right" : "workbench-bottom-right"}
            onMouseEnter={pauseToastTimer}
            onMouseLeave={resumeToastTimer}
            onFocus={pauseToastTimer}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                resumeToastTimer();
              }
            }}
            className={`pointer-events-auto fixed ${toastBottomClass} right-4 z-[110] flex w-[min(24rem,calc(100vw-2rem))] items-start gap-2.5 rounded-2xl border bg-elevated px-3.5 py-2.5 text-xs text-fg shadow-popover ${toastBorderClass}`}
          >
            <ToastIcon className={`mt-0.5 h-4 w-4 shrink-0 ${toastIconClass}`} aria-hidden="true" />
            <span
              className="min-w-0 flex-1 leading-relaxed break-words line-clamp-2"
              title={toastMessage.text}
            >
              {formattedToastText}
            </span>
            <button
              type="button"
              data-testid="workbench-toast-close"
              aria-label="关闭通知"
              onClick={dismissToast}
              className="shrink-0 rounded-lg p-0.5 text-fg-muted outline-none transition hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })()}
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
