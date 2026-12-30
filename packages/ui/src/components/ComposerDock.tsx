import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { useShallow } from "zustand/react/shallow";
import { ComposerPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { Paperclip, Plus } from "lucide-react";
import {
  filterModelsByModalities,
  getEnabledModels,
  modelSupportsModalities,
  normalizePermissionMode,
  PERMISSION_MODES,
  ReasoningEffortSchema,
  resolveModelDisplayedReasoningEffort,
  resolveModelSupportedReasoningEfforts,
  type PermissionMode
} from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import {
  isAwaitingInterruptStatus,
  isBotOrGroupSession,
  isEnvironmentGitRepo,
  isUnifiedDesktopMode,
  resolveActiveSession,
  resolveRightPaneVisibility,
  resolveSessionControlRole,
  useHarnessStore
} from "../store/useHarnessStore.js";
import { formatPermissionModeLabel } from "../utils/labels.js";
import { isTicketActivelyRunning } from "../utils/superagent-labels.js";
import {
  buildRichEditableContextMenuItems,
  useOptionalContextMenu
} from "./ContextMenu.js";
import {
  buildModelGroups,
  isLocalSlashCommand,
  parsePermissionModeSlashCommand,
  type PlusItem,
  type SlashPaletteItem
} from "./composer/composer-command-utils.js";
import {
  ComposerAutocompleteMenus,
  ComposerBannersStack
} from "./composer/ComposerBannersStack.js";
import { ComposerBackgroundTasksBar } from "./composer/ComposerBackgroundTasksBar.js";
import { ComposerPlusMenuPortal } from "./composer/ComposerPlusMenuPortal.js";
import { ComposerActionCluster } from "./composer/ComposerActionCluster.js";
import { ComposerStatusBar } from "./composer/ComposerStatusBar.js";
import { removeAttachmentMentionFromText } from "./composer/composer-inline-tokens.js";
import { InlineComposerEditor } from "./composer/InlineComposerEditor.js";
import {
  useComposerAttachments,
  type ComposerAttachmentIngress
} from "./composer/useComposerAttachments.js";
import { useComposerDraftAndMenus } from "./composer/useComposerDraftAndMenus.js";

export {
  computePlusMenuPosition,
  computePlusSubMenuPosition,
  type MenuRectLike
} from "./composer/composer-command-utils.js";
export { ContextRingGauge } from "./composer/ContextRingGauge.js";
export type { ComposerAttachmentIngress } from "./composer/useComposerAttachments.js";

export interface ComposerDockProps {
  platformBridge: IPlatformBridge;
  isDropTargetActive?: boolean;
  dropZoneManagedByParent?: boolean;
  attachmentIngressRef?: React.MutableRefObject<ComposerAttachmentIngress | null>;
}

/**
 * 主对话输入编排区：协调草稿隔离、多模式送信控制、附件上传及微状态栏展示。
 * @author ding.shichen
 */
export const ComposerDock: React.FC<ComposerDockProps> = ({
  platformBridge,
  isDropTargetActive = false,
  dropZoneManagedByParent = false,
  attachmentIngressRef
}) => {
  const {
    activeSessionStatus,
    activeSessionId,
    loadingSessionId,
    sessionLoadError,
    messagesCount,
    pendingInterrupt,
    sessions,
    activeEphemeralSession,
    settings,
    authStatus,
    currentUser,
    executionMode,
    switchingExecutionMode,
    cloudSyncStatus,
    sessionSyncById,
    retrySessionSync,
    effectiveCatalog,
    environment,
    recentWorkspaceRoots,
    projects,
    pendingSessionProjectId,
    selectSessionProject,
    createProject,
    contextSnapshot,
    rightInspectorOpen,
    sideChatOpen,
    openPanels,
    activeArtifactId,
    openBrowserPanel,
    toggleRightInspector,
    pendingAttachments,
    addPendingAttachment,
    removePendingAttachment,
    workspaceTree,
    mountFolder,
    switchDraftExecutionMode,
    listGitBranches,
    checkoutGitBranch,
    toggleMcpServer,
    togglePlugin,
    setPermissionMode,
    setActiveModel,
    setSessionReasoningEffort,
    pendingSessionReasoningEffort,
    pendingSessionPermissionMode,
    pendingSessionUseWorktree,
    setPendingSessionUseWorktree,
    pendingSessionIsEphemeral,
    sendShortcut,
    sendMessage,
    compactSession,
    steerRun,
    abortRun,
    stopBotTicket,
    openImRightPanelTab,
    botRouterStates,
    sessionTickets,
    bots,
    orgMembers,
    clientId,
    activeSessionControl,
    sessionControlTakenOverBy,
    takingOverControl,
    takeoverSessionControl,
    createNewSession,
    setModalOpen,
    openSettings,
    skills,
    sendSideChat,
    pendingComposerInsertion,
    clearPendingComposerInsertion,
    composerReplyTarget,
    composerDraftSessionId,
    composerDraftEpoch,
    setComposerTextDraft,
    setComposerReplyTarget,
    openFilePreview,
    openImLibraryFile,
    showToast,
    client
  } = useHarnessStore(
    useShallow((s) => ({
      activeSessionStatus: s.activeSessionStatus,
      activeSessionId: s.activeSessionId,
      loadingSessionId: s.loadingSessionId,
      sessionLoadError: s.sessionLoadError,
      messagesCount: s.messages.length,
      pendingInterrupt: s.pendingInterrupt,
      sessions: s.sessions,
      activeEphemeralSession: s.activeEphemeralSession,
      settings: s.settings,
      authStatus: s.authStatus,
      currentUser: s.currentUser,
      executionMode: s.executionMode,
      switchingExecutionMode: s.switchingExecutionMode,
      cloudSyncStatus: s.cloudSyncStatus,
      sessionSyncById: s.sessionSyncById,
      retrySessionSync: s.retrySessionSync,
      effectiveCatalog: s.effectiveCatalog,
      environment: s.environment,
      recentWorkspaceRoots: s.recentWorkspaceRoots,
      projects: s.projects,
      pendingSessionProjectId: s.pendingSessionProjectId,
      selectSessionProject: s.selectSessionProject,
      createProject: s.createProject,
      contextSnapshot: s.contextSnapshot,
      rightInspectorOpen: s.rightInspectorOpen,
      sideChatOpen: s.sideChatOpen,
      openPanels: s.openPanels,
      activeArtifactId: s.activeArtifactId,
      openBrowserPanel: s.openBrowserPanel,
      toggleRightInspector: s.toggleRightInspector,
      pendingAttachments: s.pendingAttachments,
      addPendingAttachment: s.addPendingAttachment,
      removePendingAttachment: s.removePendingAttachment,
      workspaceTree: s.workspaceTree,
      mountFolder: s.mountFolder,
      switchDraftExecutionMode: s.switchDraftExecutionMode,
      listGitBranches: s.listGitBranches,
      checkoutGitBranch: s.checkoutGitBranch,
      toggleMcpServer: s.toggleMcpServer,
      togglePlugin: s.togglePlugin,
      setPermissionMode: s.setPermissionMode,
      setActiveModel: s.setActiveModel,
      setSessionReasoningEffort: s.setSessionReasoningEffort,
      pendingSessionReasoningEffort: s.pendingSessionReasoningEffort,
      pendingSessionPermissionMode: s.pendingSessionPermissionMode,
      pendingSessionUseWorktree: s.pendingSessionUseWorktree,
      setPendingSessionUseWorktree: s.setPendingSessionUseWorktree,
      pendingSessionIsEphemeral: s.pendingSessionIsEphemeral,
      sendShortcut: s.sendShortcut,
      sendMessage: s.sendMessage,
      compactSession: s.compactSession,
      steerRun: s.steerRun,
      abortRun: s.abortRun,
      stopBotTicket: s.stopBotTicket,
      openImRightPanelTab: s.openImRightPanelTab,
      botRouterStates: s.botRouterStates,
      sessionTickets: s.sessionTickets,
      bots: s.bots,
      orgMembers: s.orgMembers,
      clientId: s.clientId,
      activeSessionControl: s.activeSessionControl,
      sessionControlTakenOverBy: s.sessionControlTakenOverBy,
      takingOverControl: s.takingOverControl,
      takeoverSessionControl: s.takeoverSessionControl,
      createNewSession: s.createNewSession,
      setModalOpen: s.setModalOpen,
      openSettings: s.openSettings,
      skills: s.skills,
      sendSideChat: s.sendSideChat,
      pendingComposerInsertion: s.pendingComposerInsertion,
      clearPendingComposerInsertion: s.clearPendingComposerInsertion,
      composerReplyTarget: s.composerReplyTarget,
      composerDraftSessionId: s.composerDraftSessionId,
      composerDraftEpoch: s.composerDraftEpoch,
      setComposerTextDraft: s.setComposerTextDraft,
      setComposerReplyTarget: s.setComposerReplyTarget,
      openFilePreview: s.openFilePreview,
      openImLibraryFile: s.openImLibraryFile,
      showToast: s.showToast,
      client: s.client
    }))
  );

  const ctxMenu = useOptionalContextMenu();
  const aui = useAui();
  const inputValue = useAuiState((s) => (s.composer.isEditing ? s.composer.text : ""));
  const [statusMenu, setStatusMenu] = useState<null | "model" | "effort" | "permission">(null);
  const [folderPromptOpen, setFolderPromptOpen] = useState(false);
  const [folderInput, setFolderInput] = useState("");
  const [mountingFolder, setMountingFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [takeoverConfirmOpen, setTakeoverConfirmOpen] = useState(false);
  const [stopMenuOpen, setStopMenuOpen] = useState(false);
  const [modelWarning, setModelWarning] = useState(false);

  const folderInputRef = useRef<HTMLInputElement>(null);
  const mountingFolderRef = useRef(false);
  const blockedSubmitUntilRef = useRef(0);
  const steeringSessionsRef = useRef(new Set<string>());

  const currentSessionKey = activeSessionId ?? "__none__";
  const isRunning = activeSessionStatus === "running";
  const isAwaitingInterrupt =
    Boolean(pendingInterrupt) || isAwaitingInterruptStatus(activeSessionStatus);
  const controlRole = resolveSessionControlRole({
    clientId,
    activeSessionStatus,
    activeSessionControl,
    sessionControlTakenOverBy
  });
  const isRemoteReadOnly = controlRole !== "controller";
  const remoteTakeoverClosed = activeSessionControl?.allowRemoteControl === false;

  const activeRunningTickets = useMemo(
    () => sessionTickets.filter(isTicketActivelyRunning),
    [sessionTickets]
  );
  const { showBrowser } = resolveRightPaneVisibility(openPanels, activeArtifactId);
  const hasText = inputValue.trim().length > 0;
  const hasPendingAttachments = pendingAttachments.length > 0;
  const hasImageAttachment = pendingAttachments.some((a) => a.kind === "image");

  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const isCloudMode =
    environment?.mode === "sandbox" ||
    (executionMode === "cloud" && (authStatus === "authenticated" || Boolean(currentUser)));
  const isCloudImSession = isBotOrGroupSession(activeSession);
  const isGroupChatSession = activeSession?.kind === "group";
  const isSessionReadOnly = Boolean(activeSession?.readOnly);
  const canRunSlashWhileAwaiting =
    !isCloudImSession && isAwaitingInterrupt && isLocalSlashCommand(inputValue);
  const canRunSlashWhileRemoteReadOnly =
    !isCloudImSession && isRemoteReadOnly && isLocalSlashCommand(inputValue);
  const isEphemeralMode = Boolean(pendingSessionIsEphemeral || activeEphemeralSession);
  const activeProject = useMemo(() => {
    if (isCloudMode) return null;
    if (activeSession?.projectId) {
      return projects.find((p) => p.id === activeSession.projectId) ?? null;
    }
    if (!activeSession && typeof pendingSessionProjectId === "string") {
      return projects.find((p) => p.id === pendingSessionProjectId) ?? null;
    }
    return null;
  }, [activeSession, isCloudMode, pendingSessionProjectId, projects]);
  const isScratchWorkspace = Boolean(
    !isCloudMode &&
      (activeSession
        ? activeSession.isScratchWorkspace
        : pendingSessionProjectId === null ||
          (Boolean(activeProject) && activeProject!.directories.length === 0))
  );
  const canToggleDraftWorktree =
    !isCloudMode &&
    !isScratchWorkspace &&
    activeSessionId === null &&
    !isEphemeralMode &&
    isEnvironmentGitRepo(environment);
  const hasActiveSessionWorktree = !isCloudMode && !isScratchWorkspace && Boolean(activeSession?.worktree);
  const showWorktreeToggle = canToggleDraftWorktree || hasActiveSessionWorktree;
  const worktreeChecked = hasActiveSessionWorktree ? true : pendingSessionUseWorktree;

  const enabledModels = useMemo(() => getEnabledModels(settings), [settings]);
  const preferredModelId =
    activeSession?.modelId && enabledModels.some((m) => m.id === activeSession.modelId)
      ? activeSession.modelId
      : settings?.activeModelId;
  const activeModel = enabledModels.find((m) => m.id === preferredModelId) ?? enabledModels[0];
  const sessionEffortOverride = activeSession
    ? activeSession.reasoningEffort
    : pendingSessionReasoningEffort;
  const effortOptions = activeModel
    ? resolveModelSupportedReasoningEfforts(activeModel)
    : ReasoningEffortSchema.options;
  const sessionEffort = activeModel
    ? resolveModelDisplayedReasoningEffort(activeModel, sessionEffortOverride)
    : (sessionEffortOverride ?? undefined);
  const sessionPermissionMode = normalizePermissionMode(
    activeSession?.permissionMode ??
      pendingSessionPermissionMode ??
      settings?.permissionMode ??
      "auto"
  );
  const allowedPermissionModes = effectiveCatalog?.policy?.allowedPermissionModes;
  const permissionLocked = useCallback(
    (mode: PermissionMode) =>
      Boolean(
        allowedPermissionModes &&
          allowedPermissionModes.length > 0 &&
          !allowedPermissionModes.includes(mode)
      ),
    [allowedPermissionModes]
  );

  const visionModels = useMemo(
    () => filterModelsByModalities(enabledModels, { inputModalities: ["image"] }),
    [enabledModels]
  );
  const visionUnsupported = Boolean(
    !isCloudImSession &&
      activeModel &&
      hasImageAttachment &&
      !modelSupportsModalities(activeModel, { inputModalities: ["image"] })
  );
  const isCloudOfflineReadOnly =
    executionMode === "cloud" &&
    (cloudSyncStatus === "offline" ||
      (activeSessionId !== null &&
        sessionSyncById[activeSessionId]?.syncStatus === "offline"));
  const isSwitchingSessionDetail = Boolean(
    loadingSessionId && loadingSessionId !== activeSessionId
  );
  const isSessionLoadErrorBlocked = Boolean(
    sessionLoadError &&
      !isSwitchingSessionDetail &&
      (sessionLoadError.sessionId !== activeSessionId || messagesCount === 0)
  );
  const isComposerLocked = isSessionReadOnly || isSessionLoadErrorBlocked;
  const canControlRunningConversation =
    isRunning &&
    !isAwaitingInterrupt &&
    !isCloudImSession &&
    !isRemoteReadOnly &&
    !isCloudOfflineReadOnly &&
    !isSessionLoadErrorBlocked &&
    !switchingExecutionMode &&
    !isSwitchingSessionDetail;

  const awaitingKind =
    pendingInterrupt?.kind ??
    (activeSessionStatus === "awaiting_approval"
      ? "approval"
      : activeSessionStatus === "awaiting_takeover"
        ? "takeover"
        : "clarification");
  const awaitingNoticeText =
    awaitingKind === "approval"
      ? "等待你在上方批准工具执行后继续。"
      : awaitingKind === "takeover"
        ? "等待人工接管"
        : "等待你在上方回答澄清问题后继续。";
  const composerPlaceholder = isSessionReadOnly
    ? ""
    : isSessionLoadErrorBlocked
      ? "会话加载失败，请重试后继续..."
      : isAwaitingInterrupt && awaitingKind === "takeover"
        ? "请先在右侧完成人工接管操作后继续..."
        : controlRole === "taken_over" || controlRole === "observer"
          ? "当前为只读跟随态"
          : isCloudOfflineReadOnly
            ? "当前网络已离线，恢复连接后可继续发送..."
            : isAwaitingInterrupt
              ? "请先处理上方的待确认提示..."
              : isEphemeralMode
                ? "输入临时会话消息（不保存至历史记录）..."
                : "输入消息...";

  const modelGroups = useMemo(
    () => buildModelGroups(enabledModels, settings?.providers),
    [enabledModels, settings?.providers]
  );
  const needsWorkbenchModel = !isCloudImSession && enabledModels.length === 0;
  const showModelWarning = modelWarning && needsWorkbenchModel;

  const draftAndMenus = useComposerDraftAndMenus({
    inputValue,
    activeSessionId,
    activeSession,
    loadingSessionId,
    executionMode,
    isCloudMode,
    isCloudImSession,
    isGroupChatSession,
    isSessionReadOnly,
    canControlRunningConversation,
    composerDraftSessionId,
    composerDraftEpoch,
    composerReplyTarget,
    pendingComposerInsertion,
    clearPendingComposerInsertion,
    setComposerTextDraft,
    pendingAttachments,
    workspaceTree,
    skills,
    settings,
    allowedPermissionModes,
    bots,
    orgMembers,
    toggleMcpServer,
    togglePlugin,
    openSettings
  });

  const {
    plusMenuOpen,
    setPlusMenuOpen,
    subMenu,
    setSubMenu,
    subMenuFocused,
    setSubMenuFocused,
    setSubHighlight,
    mainCoords,
    subCoords,
    paletteDismissed,
    setPaletteDismissed,
    setHighlight,
    inputRef,
    isComposingRef,
    composerRef,
    plusPortalRef,
    mainMenuRef,
    subMenuRef,
    slashMenuRef,
    connectorsBtnRef,
    pluginsBtnRef,
    stopMenuRootRef,
    currentDraftKey,
    syncedDraftKeyRef,
    focusComposerInput,
    setComposerText,
    setCaretOffset,
    directoryPaths,
    groupParticipantNames,
    applyAtCandidate,
    atCandidates,
    slashItems,
    activeMenu,
    cloudVisibleConnectors,
    visiblePlusItems,
    menuLength,
    hl,
    closePlusMenu,
    openSubMenu,
    activeSubMenuItems,
    safeSubHl,
    itemCls,
    bindPlusKeyboardNavigation
  } = draftAndMenus;

  const attachments = useComposerAttachments({
    platformBridge,
    client,
    activeSessionId,
    currentSessionKey,
    isSessionReadOnly,
    isCloudOfflineReadOnly,
    isRemoteReadOnly,
    awaitingKind,
    isDropTargetActive,
    dropZoneManagedByParent,
    attachmentIngressRef,
    addPendingAttachment,
    sendMessage,
    closePlusMenu,
    setComposerText,
    focusComposerInput
  });

  const {
    fileInputRef,
    uploadingCount,
    uploadError,
    setUploadError,
    cancelCurrentSessionUploads,
    sendingAttachmentsRef,
    isSendingAttachmentsOnly,
    effectiveDropActive,
    handlePickFiles,
    handleBrowserFileChange,
    submitAttachmentsOnlyMessage,
    handleLocalDragEnter,
    handleLocalDragOver,
    handleLocalDragLeave,
    handleLocalDrop,
    handleLocalPaste
  } = attachments;

  const sendDisabled =
    isComposerLocked ||
    isRunning ||
    switchingExecutionMode ||
    isSwitchingSessionDetail ||
    isSendingAttachmentsOnly ||
    (isRemoteReadOnly && !canRunSlashWhileRemoteReadOnly) ||
    isCloudOfflineReadOnly ||
    (isAwaitingInterrupt && !canRunSlashWhileAwaiting) ||
    (visionUnsupported && !isLocalSlashCommand(inputValue)) ||
    (!hasText && !hasPendingAttachments);

  // Stop 浮层自动关闭及外部点击/Esc 收起
  useEffect(() => {
    if (!stopMenuOpen) return;
    if (activeRunningTickets.length <= 1 || hasText || hasPendingAttachments) {
      setStopMenuOpen(false);
      return;
    }
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (stopMenuRootRef.current && target && !stopMenuRootRef.current.contains(target)) {
        setStopMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setStopMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [activeRunningTickets.length, hasPendingAttachments, hasText, stopMenuOpen, stopMenuRootRef]);

  useEffect(() => {
    setStopMenuOpen(false);
  }, [activeSessionId]);

  const changePermissionMode = useCallback(async (mode: PermissionMode) => {
    try {
      await setPermissionMode(mode);
    } catch (err) {
      showToast(`切换权限模式失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [setPermissionMode, showToast]);

  // 工作台 Shift+Tab 快捷循环切换组织允许的执行模式（仅在输入组合器内或无焦点在可交互控件上时触发）
  useEffect(() => {
    if (isCloudImSession || isSessionReadOnly) return;
    const handleShiftTabModeCycle = (e: KeyboardEvent) => {
      if (
        e.key !== "Tab" ||
        !e.shiftKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.isComposing
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [data-modal-backdrop="true"]')) {
        return;
      }
      const activeEl = document.activeElement as HTMLElement | null;
      const inComposerArea = Boolean(activeEl?.closest?.('[data-composer-root="true"]'));
      if (!inComposerArea) {
        const isPageRoot =
          !activeEl || activeEl === document.body || activeEl === document.documentElement;
        if (!isPageRoot) {
          return;
        }
      }
      const available = PERMISSION_MODES.filter((mode) => !permissionLocked(mode));
      if (available.length <= 1) return;
      e.preventDefault();
      const curIdx = available.indexOf(sessionPermissionMode);
      const nextMode = available[(curIdx + 1 + available.length) % available.length]!;
      void changePermissionMode(nextMode);
    };
    window.addEventListener("keydown", handleShiftTabModeCycle);
    return () => window.removeEventListener("keydown", handleShiftTabModeCycle);
  }, [changePermissionMode, isCloudImSession, isSessionReadOnly, permissionLocked, sessionPermissionMode]);

  useEffect(() => {
    if (isSessionReadOnly && plusMenuOpen) {
      closePlusMenu();
    }
  }, [closePlusMenu, isSessionReadOnly, plusMenuOpen]);

  useEffect(() => {
    if (folderPromptOpen) {
      folderInputRef.current?.focus();
    }
  }, [folderPromptOpen]);

  useEffect(() => {
    setFolderError(null);
    if (isCloudImSession) {
      setStatusMenu(null);
      closePlusMenu();
      setFolderPromptOpen(false);
    }
  }, [activeSessionId, isCloudImSession, closePlusMenu]);

  useEffect(() => {
    setTakeoverConfirmOpen(false);
  }, [activeSessionId, controlRole]);

  const isUnifiedDesktop = isUnifiedDesktopMode({
    platformBridge,
    currentUser,
    authStatus
  });
  const canCrossSwitch = isUnifiedDesktop && activeSessionId === null;

  const handleMountFolderFromPopover = async (dir: string) => {
    if (isCloudMode && canCrossSwitch) {
      await switchDraftExecutionMode("local-daemon", { folderPath: dir });
      return;
    }
    await mountFolder(dir);
  };

  const handlePickFolder = async () => {
    closePlusMenu();
    if (isCloudMode && !canCrossSwitch) {
      return;
    }
    if (isRunning) {
      showToast("任务运行中暂不支持切换工作目录。");
      return;
    }
    if (platformBridge.pickFolder) {
      try {
        const dir = await platformBridge.pickFolder();
        if (dir) {
          await handleMountFolderFromPopover(dir);
          showToast(`已挂载文件夹：${dir}`);
        }
      } catch (err) {
        const reason =
          err instanceof Error
            ? err.message
            : typeof err === "string"
              ? err
              : typeof err === "object" &&
                  err !== null &&
                  "message" in err &&
                  typeof (err as { message?: unknown }).message === "string"
                ? (err as { message: string }).message
                : String(err);
        showToast(`挂载文件夹失败：${reason || "未知错误"}`);
      }
      return;
    }
    setFolderError(null);
    setFolderPromptOpen(true);
    queueMicrotask(() => {
      folderInputRef.current?.focus();
    });
  };

  const closeFolderPrompt = useCallback(() => {
    if (mountingFolderRef.current) return;
    setFolderPromptOpen(false);
    setFolderInput("");
    setFolderError(null);
    focusComposerInput();
  }, [focusComposerInput]);

  const handleMountFolderSubmit = async () => {
    if (mountingFolderRef.current) return;
    const trimmed = folderInput.trim();
    if (!trimmed) {
      setFolderError("请输入工作区目录路径。");
      folderInputRef.current?.focus();
      return;
    }
    mountingFolderRef.current = true;
    setMountingFolder(true);
    setFolderError(null);
    try {
      await handleMountFolderFromPopover(trimmed);
      setFolderPromptOpen(false);
      setFolderInput("");
      setFolderError(null);
      showToast(`已挂载文件夹：${trimmed}`);
      focusComposerInput();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setFolderError(reason || "挂载工作区目录失败。");
      folderInputRef.current?.focus();
    } finally {
      mountingFolderRef.current = false;
      setMountingFolder(false);
    }
  };

  const executeSlashCommand = (rawCmd: string, fromMenu: boolean): boolean => {
    if (isCloudImSession) {
      return false;
    }
    if (fromMenu && rawCmd.startsWith("/side ")) {
      setComposerText(rawCmd);
      focusComposerInput(true);
      return true;
    }
    const trimmed = rawCmd.trim();
    if (trimmed === "/new") {
      setComposerText("");
      void createNewSession();
      focusComposerInput();
      return true;
    }
    if (trimmed === "/compact" || trimmed.startsWith("/compact ")) {
      const focus = trimmed.slice(8).trim() || undefined;
      setComposerText("");
      void compactSession(focus);
      focusComposerInput();
      return true;
    }
    if (trimmed === "/routines") {
      setComposerText("");
      setModalOpen("routines", true);
      return true;
    }
    const parsedMode = parsePermissionModeSlashCommand(trimmed);
    if (parsedMode) {
      if (permissionLocked(parsedMode)) {
        showToast(`权限模式「${formatPermissionModeLabel(parsedMode)}」已被组织策略禁用。`);
        return true;
      }
      setComposerText("");
      void changePermissionMode(parsedMode);
      focusComposerInput();
      return true;
    }
    if (trimmed === "/side" || trimmed.startsWith("/side ")) {
      const q = trimmed.slice(5).trim();
      setComposerText("");
      setModalOpen("sideChat", true);
      if (q) {
        void sendSideChat(q);
      }
      focusComposerInput();
      return true;
    }
    return false;
  };

  const handleSlashExecute = (item: SlashPaletteItem) => {
    closePlusMenu();
    if (item.kind === "skill") {
      setComposerText(`/${item.skillId} `);
      focusComposerInput(true);
      return;
    }
    executeSlashCommand(item.cmd, true);
  };

  const runPreSendChecks = (e: {
    preventDefault: () => void;
  }): "blocked" | "attachment-only" | "text" => {
    if (isSessionReadOnly) {
      e.preventDefault();
      return "blocked";
    }
    if (isRunning || sendingAttachmentsRef.current.has(currentSessionKey)) {
      e.preventDefault();
      return "blocked";
    }
    if (isRemoteReadOnly) {
      if (executeSlashCommand(inputValue, false)) {
        e.preventDefault();
        return "blocked";
      }
      e.preventDefault();
      showToast("当前会话正由其他设备控制，请先接管此会话。");
      return "blocked";
    }
    if (isAwaitingInterrupt) {
      if (executeSlashCommand(inputValue, false)) {
        e.preventDefault();
        return "blocked";
      }
      e.preventDefault();
      if (hasText || hasPendingAttachments) {
        showToast("请先处理上方的待确认提示后再继续。");
      }
      return "blocked";
    }
    if (needsWorkbenchModel) {
      e.preventDefault();
      setModelWarning(true);
      focusComposerInput();
      return "blocked";
    }
    if (executeSlashCommand(inputValue, false)) {
      e.preventDefault();
      return "blocked";
    }
    if (visionUnsupported) {
      e.preventDefault();
      showToast(
        `当前模型「${activeModel?.label ?? ""}」不支持图像识别，请在设置中切换模型或开启读图能力。`
      );
      return "blocked";
    }
    if (!hasText && !hasPendingAttachments) {
      e.preventDefault();
      return "blocked";
    }
    closePlusMenu();
    focusComposerInput();
    return hasText ? "text" : "attachment-only";
  };

  const handleSendAttempt = (e: { preventDefault: () => void }) => {
    if (isComposingRef.current || Date.now() <= blockedSubmitUntilRef.current) {
      e.preventDefault();
      return;
    }
    const mode = runPreSendChecks(e);
    if (mode === "attachment-only") {
      e.preventDefault();
      void submitAttachmentsOnlyMessage();
    }
  };

  const handleSendButtonClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    blockedSubmitUntilRef.current = 0;
    const mode = runPreSendChecks(e);
    if (mode === "attachment-only") {
      void submitAttachmentsOnlyMessage();
    } else if (mode === "text") {
      aui.composer.send();
    }
  };

  const handleEditorSubmitKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isComposingRef.current) {
      e.preventDefault();
      return;
    }
    blockedSubmitUntilRef.current = 0;
    if (canControlRunningConversation) {
      void submitSteer();
      return;
    }
    const mode = runPreSendChecks(e);
    if (mode === "attachment-only") {
      void submitAttachmentsOnlyMessage();
    } else if (mode === "text") {
      aui.composer.send();
    }
  };

  const submitSteer = async () => {
    const sessionId = activeSessionId;
    const pending = steeringSessionsRef.current;
    if (!sessionId || !hasText || isComposingRef.current || pending.has(sessionId)) return;
    const draft = inputValue;
    pending.add(sessionId);
    try {
      await steerRun(draft);
      if (
        useHarnessStore.getState().activeSessionId === sessionId &&
        aui.composer.getState().text === draft
      ) {
        setComposerText("");
      }
    } catch (err) {
      showToast(`发送补充指令失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      pending.delete(sessionId);
    }
  };

  const runMenuItem = (index: number) => {
    if (activeMenu === "plus") {
      const item: PlusItem = visiblePlusItems[index]!;
      if (item === "files") void handlePickFiles();
      else if (item === "folder") void handlePickFolder();
      else if (item === "slash") {
        closePlusMenu();
        setComposerText("/");
        focusComposerInput(true);
      } else {
        openSubMenu(item, true);
      }
    } else if (activeMenu === "at") {
      const candidate = atCandidates[index]!;
      applyAtCandidate(candidate.insertName);
    } else if (activeMenu === "slash") {
      void handleSlashExecute(slashItems[index]!);
    }
  };

  bindPlusKeyboardNavigation(runMenuItem);

  const onComposerKeyDownCapture = (e: React.KeyboardEvent) => {
    if (!activeMenu || activeMenu === "plus" || stopMenuRootRef.current?.contains(e.target as Node)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setPaletteDismissed(true);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setHighlight((hl + step + menuLength) % menuLength);
      return;
    }
    const accepts = e.key === "Enter" || e.key === "Tab";
    if (
      accepts &&
      !e.nativeEvent.isComposing &&
      !isComposingRef.current &&
      e.keyCode !== 229
    ) {
      e.preventDefault();
      e.stopPropagation();
      runMenuItem(hl);
    }
  };

  const handleRemovePendingAttachment = useCallback(
    (attachmentId: string) => {
      const target = pendingAttachments.find((item) => item.id === attachmentId);
      removePendingAttachment(attachmentId);
      if (target) {
        const currentText = aui.composer.getState().text;
        const { nextText, removedCount } = removeAttachmentMentionFromText(
          currentText,
          target.path
        );
        if (removedCount > 0) {
          setComposerText(nextText);
        }
      }
    },
    [aui, pendingAttachments, removePendingAttachment, setComposerText]
  );

  const handleOpenComposerAttachmentPreview = useCallback(
    (target: {
      path: string;
      name?: string;
      mimeType?: string;
      sizeBytes?: number;
      sessionId?: string;
      initialData?: import("@tracking-harness/protocol").WorkspaceFilePreviewResult;
    }) => {
      if (isCloudImSession) {
        openImLibraryFile(target);
      } else {
        openFilePreview(target);
      }
    },
    [isCloudImSession, openFilePreview, openImLibraryFile]
  );

  return (
    <div
      data-testid="composer-dock"
      onDragEnter={dropZoneManagedByParent ? undefined : handleLocalDragEnter}
      onDragOver={dropZoneManagedByParent ? undefined : handleLocalDragOver}
      onDragLeave={dropZoneManagedByParent ? undefined : handleLocalDragLeave}
      onDrop={dropZoneManagedByParent ? undefined : handleLocalDrop}
      onPaste={dropZoneManagedByParent ? undefined : handleLocalPaste}
      data-composer-root="true"
      className="mx-auto w-full max-w-[760px] px-5 pb-3 pt-1"
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        aria-label="上传文件或图片"
        className="hidden"
        onChange={(e) => void handleBrowserFileChange(e)}
      />

      <ComposerBannersStack
        activeSessionId={activeSessionId}
        controlRole={controlRole}
        isRemoteReadOnly={isRemoteReadOnly}
        remoteTakeoverClosed={remoteTakeoverClosed}
        isAwaitingInterrupt={isAwaitingInterrupt}
        isRunning={isRunning}
        awaitingKind={awaitingKind}
        awaitingNoticeText={awaitingNoticeText}
        showBrowser={showBrowser}
        sessionControlTakenOverBy={sessionControlTakenOverBy}
        activeSessionControl={activeSessionControl}
        takeoverConfirmOpen={takeoverConfirmOpen}
        setTakeoverConfirmOpen={setTakeoverConfirmOpen}
        takingOverControl={takingOverControl}
        takeoverSessionControl={takeoverSessionControl}
        pendingInterrupt={pendingInterrupt}
        openBrowserPanel={openBrowserPanel}
        isCloudOfflineReadOnly={isCloudOfflineReadOnly}
        retrySessionSync={retrySessionSync}
        pendingAttachments={pendingAttachments}
        uploadingCount={uploadingCount}
        onCancelUpload={cancelCurrentSessionUploads}
        removePendingAttachment={handleRemovePendingAttachment}
        openFilePreview={handleOpenComposerAttachmentPreview}
        uploadError={uploadError}
        setUploadError={setUploadError}
        folderPromptOpen={folderPromptOpen}
        folderInputRef={folderInputRef}
        folderInput={folderInput}
        setFolderInput={setFolderInput}
        folderError={folderError}
        setFolderError={setFolderError}
        mountingFolder={mountingFolder}
        closeFolderPrompt={closeFolderPrompt}
        handleMountFolderSubmit={handleMountFolderSubmit}
        visionUnsupported={visionUnsupported}
        activeModel={activeModel}
        visionModels={visionModels}
        setActiveModel={setActiveModel}
        setModalOpen={setModalOpen}
        showModelWarning={showModelWarning}
        setModelWarning={setModelWarning}
        openSettings={openSettings}
        isCloudImSession={isCloudImSession}
        isSessionReadOnly={isSessionReadOnly}
        composerReplyTarget={composerReplyTarget}
        setComposerReplyTarget={setComposerReplyTarget}
        focusComposerInput={focusComposerInput}
        showToast={showToast}
      />

      <ComposerBackgroundTasksBar isCloudImSession={isCloudImSession} />

      {/* Main Capsule Composer */}
      <div
        className="relative"
        ref={composerRef}
        data-testid="composer-capsule"
        onKeyDownCapture={onComposerKeyDownCapture}
      >
        <ComposerPlusMenuPortal
          plusMenuOpen={plusMenuOpen}
          isCloudImSession={isCloudImSession}
          isCloudMode={isCloudMode}
          plusPortalRef={plusPortalRef}
          mainMenuRef={mainMenuRef}
          subMenuRef={subMenuRef}
          connectorsBtnRef={connectorsBtnRef}
          pluginsBtnRef={pluginsBtnRef}
          mainCoords={mainCoords}
          subCoords={subCoords}
          visiblePlusItems={visiblePlusItems}
          subMenu={subMenu}
          subMenuFocused={subMenuFocused}
          safeSubHl={safeSubHl}
          cloudVisibleConnectors={cloudVisibleConnectors}
          pluginsList={settings?.plugins}
          activeSubMenuItems={activeSubMenuItems}
          setHighlight={setHighlight}
          setSubMenu={setSubMenu}
          setSubMenuFocused={setSubMenuFocused}
          setSubHighlight={setSubHighlight}
          closePlusMenu={closePlusMenu}
          openSubMenu={openSubMenu}
          handlePickFiles={handlePickFiles}
          handlePickFolder={handlePickFolder}
          setComposerText={setComposerText}
          focusComposerInput={focusComposerInput}
          itemCls={itemCls}
        />

        <ComposerAutocompleteMenus
          paletteDismissed={paletteDismissed}
          isGroupChatSession={isGroupChatSession}
          atCandidates={atCandidates}
          activeMenu={activeMenu}
          slashItems={slashItems}
          slashMenuRef={slashMenuRef}
          itemCls={itemCls}
          onSelectAtCandidate={(cand) => applyAtCandidate(cand.insertName)}
          handleSlashExecute={handleSlashExecute}
        />

        {isCloudImSession && isSessionReadOnly ? (
          <div
            role="status"
            data-testid="composer-readonly-notice"
            data-readonly="true"
            className="flex items-center justify-center rounded-2xl border border-subtle bg-sidebar px-4 py-2.5 text-center text-xs text-fg-muted"
          >
            {activeSession?.kind === "user_dm"
              ? "该成员已停用，当前为只读历史记录"
              : "当前会话为只读历史记录，暂不可发送新消息"}
          </div>
        ) : (
        <ComposerPrimitive.Root
          onSubmit={handleSendAttempt}
          data-awaiting-interrupt={isAwaitingInterrupt ? "true" : "false"}
          data-readonly={isComposerLocked ? "true" : undefined}
          data-drag-active={effectiveDropActive ? "true" : "false"}
          className={`flex items-end gap-2 rounded-3xl px-3 py-2 bg-composer border ${
            effectiveDropActive
              ? "border-accent ring-2 ring-accent/25"
              : isComposerLocked || isAwaitingInterrupt
                ? "border-subtle"
                : "border-strong"
          }${isComposerLocked ? " opacity-60" : ""}`}
        >
          {isCloudImSession ? (
            <button
              type="button"
              data-testid="composer-attach-btn"
              aria-label="添加文件或图片"
              title="添加文件或图片 (Ctrl+U)"
              disabled={isComposerLocked}
              onClick={() => void handlePickFiles()}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent text-fg-secondary hover:text-fg"
            >
              <Paperclip className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              aria-label="添加上下文"
              aria-expanded={plusMenuOpen}
              aria-haspopup="menu"
              disabled={isComposerLocked}
              onClick={() => {
                if (isComposerLocked) return;
                if (plusMenuOpen) {
                  closePlusMenu();
                } else {
                  setPlusMenuOpen(true);
                  setSubMenu(null);
                  setSubMenuFocused(false);
                }
              }}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-elevated bg-elevated border border-subtle text-fg"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
            </button>
          )}

          <InlineComposerEditor
            ref={inputRef}
            value={inputValue}
            autoFocus={!isComposerLocked}
            disabled={isComposerLocked}
            data-testid="composer-input"
            ariaLabel={canControlRunningConversation ? "向运行中的助手发送补充指令" : undefined}
            sendShortcut={sendShortcut}
            submitMode={
              canControlRunningConversation
                ? "none"
                : sendShortcut === "ctrl_enter"
                  ? "ctrlEnter"
                  : "enter"
            }
            placeholder={
              isSessionReadOnly
                ? ""
                : canControlRunningConversation
                  ? "输入补充指令…"
                  : composerPlaceholder
            }
            skills={skills}
            directoryPaths={directoryPaths}
            attachments={pendingAttachments}
            isCloudImSession={isCloudImSession}
            isGroupChatSession={isGroupChatSession}
            participantNames={groupParticipantNames}
            onChange={(nextValue, nextCaret) => {
              if (nextCaret !== undefined) {
                setCaretOffset(nextCaret);
              }
              aui.composer.setText(nextValue);
              if (syncedDraftKeyRef.current === currentDraftKey) {
                setComposerTextDraft(nextValue);
              }
            }}
            onCaretChange={setCaretOffset}
            onCompositionChange={(composing) => {
              isComposingRef.current = composing;
              if (!composing) {
                blockedSubmitUntilRef.current = 0;
              }
            }}
            onComposingEnter={() => {
              blockedSubmitUntilRef.current = Date.now() + 80;
            }}
            onSubmitKey={handleEditorSubmitKey}
            onPreviewFile={(filePath, fileName) => {
              const matchedAtt = pendingAttachments.find((att) => att.path === filePath);
              handleOpenComposerAttachmentPreview({
                path: filePath,
                name: matchedAtt?.name ?? fileName,
                mimeType: matchedAtt?.mimeType,
                sizeBytes: matchedAtt?.sizeBytes,
                sessionId: activeSessionId ?? undefined
              });
            }}
            onContextMenu={(e) => {
              if (!ctxMenu || isSessionReadOnly || !inputRef.current) return;
              const editor = inputRef.current;
              ctxMenu.openContextMenu(
                e,
                buildRichEditableContextMenuItems(
                  {
                    getValue: () => editor.getValue(),
                    getSelectionRange: () => editor.getSelectionRange(),
                    replaceRange: (start, end, replacement) =>
                      editor.replaceRange(start, end, replacement),
                    selectAll: () => editor.selectAll(),
                    disabled: isSessionReadOnly
                  },
                  {
                    onToast: showToast,
                    extraItems: [
                      ...(!isCloudImSession
                        ? [
                            {
                              id: "composer-slash",
                              label: "打开斜杠指令菜单",
                              shortcut: "/",
                              onSelect: () => {
                                closePlusMenu();
                                setComposerText("/");
                                focusComposerInput(true);
                              }
                            }
                          ]
                        : []),
                      {
                        id: "composer-clear",
                        label: "清空输入框",
                        disabled: !inputValue,
                        onSelect: () => {
                          setComposerText("");
                          focusComposerInput();
                        }
                      }
                    ]
                  }
                )
              );
            }}
          />

          <ComposerActionCluster
            stopMenuRootRef={stopMenuRootRef}
            canControlRunningConversation={canControlRunningConversation}
            hasText={hasText}
            hasPendingAttachments={hasPendingAttachments}
            isCloudImSession={isCloudImSession}
            botRouterStates={botRouterStates}
            activeRunningTickets={activeRunningTickets}
            isRemoteReadOnly={isRemoteReadOnly}
            isCloudOfflineReadOnly={isCloudOfflineReadOnly}
            stopMenuOpen={stopMenuOpen}
            setStopMenuOpen={setStopMenuOpen}
            isAwaitingInterrupt={isAwaitingInterrupt}
            canRunSlashWhileAwaiting={canRunSlashWhileAwaiting}
            sendShortcut={sendShortcut}
            sendDisabled={sendDisabled}
            submitSteer={submitSteer}
            abortRun={abortRun}
            stopBotTicket={stopBotTicket}
            openImRightPanelTab={openImRightPanelTab}
            handleSendButtonClick={handleSendButtonClick}
            showToast={showToast}
          />
        </ComposerPrimitive.Root>
        )}
      </div>

      <ComposerStatusBar
        isCloudImSession={isCloudImSession}
        isCloudMode={isCloudMode}
        isScratchWorkspace={isScratchWorkspace}
        isSessionReadOnly={isSessionReadOnly}
        canSwitchCloud={isUnifiedDesktop}
        canCrossSwitch={canCrossSwitch}
        onSelectCloud={() => switchDraftExecutionMode("cloud")}
        environment={environment}
        activeSession={activeSession}
        sessions={sessions}
        recentWorkspaceRoots={recentWorkspaceRoots}
        projects={projects}
        pendingSessionProjectId={pendingSessionProjectId}
        isRunning={isRunning}
        onSelectProject={selectSessionProject}
        onCreateProject={createProject}
        onManageProject={(projectId) => openSettings("projects", { projectId })}
        onPickFolderPath={platformBridge.pickFolder ? () => platformBridge.pickFolder!() : undefined}
        mountFolder={handleMountFolderFromPopover}
        handlePickFolder={handlePickFolder}
        listGitBranches={listGitBranches}
        checkoutGitBranch={checkoutGitBranch}
        showToast={showToast}
        focusComposerInput={focusComposerInput}
        showWorktreeToggle={showWorktreeToggle}
        worktreeChecked={worktreeChecked}
        hasActiveSessionWorktree={hasActiveSessionWorktree}
        pendingSessionUseWorktree={pendingSessionUseWorktree}
        setPendingSessionUseWorktree={setPendingSessionUseWorktree}
        openSettings={openSettings}
        enabledModels={enabledModels}
        modelGroups={modelGroups}
        activeModel={activeModel}
        statusMenu={statusMenu}
        setStatusMenu={setStatusMenu}
        setActiveModel={setActiveModel}
        effortOptions={effortOptions}
        sessionEffort={sessionEffort}
        sessionEffortOverride={sessionEffortOverride}
        setSessionReasoningEffort={setSessionReasoningEffort}
        sessionPermissionMode={sessionPermissionMode}
        allowedPermissionModes={allowedPermissionModes}
        setPermissionMode={changePermissionMode}
        contextSnapshot={contextSnapshot}
        rightInspectorOpen={rightInspectorOpen}
        sideChatOpen={sideChatOpen}
        toggleRightInspector={toggleRightInspector}
      />
    </div>
  );
};
