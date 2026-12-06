import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { createPortal } from "react-dom";
import { ComposerPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import {
  ArrowUp,
  Check,
  ChevronRight,
  Clock,
  CornerUpLeft,
  FolderPlus,
  ImagePlus,
  Loader2,
  Monitor,
  Paperclip,
  Plug,
  Plus,
  Puzzle,
  Send,
  Settings,
  Slash,
  Square,
  WifiOff,
  X
} from "lucide-react";
import type {
  BotAvatar,
  ContextSnapshot,
  ModelConfig,
  PermissionMode,
  ReasoningEffort,
  WorkspaceTreeNode
} from "@tracking-harness/protocol";
import {
  BUILTIN_SLASH_COMMAND_NAMES,
  filterCloudAllowedMcpServers,
  getEnabledModels,
  normalizePermissionMode,
  PERMISSION_MODES,
  ReasoningEffortSchema
} from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { Button, Select } from "../primitives/index.js";
import { ParticipantAvatarView } from "./BotAvatar.js";
import {
  isAwaitingInterruptStatus,
  isBotOrGroupSession,
  isEnvironmentGitRepo,
  resolveActiveSession,
  resolveRightPaneVisibility,
  resolveSessionControlRole,
  useHarnessStore
} from "../store/useHarnessStore.js";
import {
  deriveContextMetrics,
  formatCompactTokens,
  formatContextPercent
} from "../utils/context-metrics.js";
import {
  extractFilesFromClipboardData,
  extractFilesFromDataTransfer,
  formatUploadFailureReason,
  hasDraggableFiles,
  prepareBrowserFileForUpload,
  prepareWorkspaceFileForUpload,
  resolveBrowserUploadFileName,
  shouldPreventPasteDefault,
  type WorkspaceAttachmentSource
} from "../utils/attachment-upload.js";
import {
  formatPermissionModeLabel,
  formatReasoningEffortLabel
} from "../utils/labels.js";
import {
  getTicketStateDisplay,
  isTicketActivelyRunning
} from "../utils/superagent-labels.js";
import {
  buildEditableContextMenuItems,
  useOptionalContextMenu
} from "./ContextMenu.js";
import { PermissionModeMenu } from "./PermissionModeMenu.js";
import { WorkspaceFolderPopover } from "./WorkspaceFolderPopover.js";

function flattenTreePaths(nodes: WorkspaceTreeNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    out.push(n.path);
    if (n.children) out.push(...flattenTreePaths(n.children));
  }
  return out;
}

const SLASH_COMMANDS = [
  { cmd: "/new", desc: "开启新对话" },
  { cmd: "/compact", desc: "压缩历史对话为摘要（/compact [焦点]）" },
  { cmd: "/side ", desc: "发起零污染侧边对话提问（Ctrl+;）" },
  { cmd: "/mode auto", desc: "切换执行模式为「自动」（推荐）" },
  { cmd: "/mode manual", desc: "切换执行模式为「手动确认」" },
  { cmd: "/mode accept_edits", desc: "切换执行模式为「自动接受编辑」" },
  { cmd: "/mode plan", desc: "切换执行模式为「规划」" },
  { cmd: "/mode bypass_permissions", desc: "切换执行模式为「跳过权限」" },
  { cmd: "/routines", desc: "打开后台例行任务管理" }
];

const MODE_SLASH_RE = /^\/mode\s+(auto|manual|accept_edits|plan|bypass_permissions|ask|code)$/i;

function isLocalSlashCommand(rawCmd: string): boolean {
  const trimmed = rawCmd.trim();
  return (
    trimmed === "/new" ||
    trimmed === "/routines" ||
    MODE_SLASH_RE.test(trimmed) ||
    trimmed === "/side" ||
    trimmed.startsWith("/side ")
  );
}

// + 菜单主项顺序即键盘导航顺序（与渲染顺序一致）
const PLUS_ITEMS = ["files", "folder", "slash", "connectors", "plugins"] as const;
type PlusItem = (typeof PLUS_ITEMS)[number];

export interface MenuRectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * 计算 `+` 主菜单相对锚点的视口安全坐标，优先置于输入框左上方并在空间不足时自适应夹紧。
 * @author ding.shichen
 */
export function computePlusMenuPosition(
  anchorRect: Pick<MenuRectLike, "left" | "top" | "bottom">,
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
  gap = 8
): { left: number; top: number } {
  const width = menuSize.width > 0 ? menuSize.width : 256;
  const height = menuSize.height > 0 ? menuSize.height : 200;
  const maxLeft = Math.max(margin, viewport.width - width - margin);
  const left = Math.min(Math.max(margin, anchorRect.left), maxLeft);

  const aboveTop = anchorRect.top - gap - height;
  let top = aboveTop;
  if (aboveTop < margin) {
    const belowTop = anchorRect.bottom + gap;
    if (belowTop + height <= viewport.height - margin) {
      top = belowTop;
    } else {
      top = Math.max(margin, Math.min(aboveTop, viewport.height - height - margin));
    }
  }
  return { left, top };
}

/**
 * 计算 `+` 级联子菜单的视口安全坐标：默认在主菜单右侧展开，右侧空间不足时向左翻转，
 * 纵向底边夹紧至不越过主菜单底边（Composer 安全线）与视口底边距，超出可用高度时返回 maxHeight 内部滚动。
 * @author ding.shichen
 */
export function computePlusSubMenuPosition(
  mainRect: MenuRectLike,
  triggerRect: Pick<MenuRectLike, "top" | "bottom"> | null,
  subSize: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
  gap = 4
): { left: number; top: number; maxHeight: number } {
  const width = subSize.width > 0 ? subSize.width : 224;
  const height = subSize.height > 0 ? subSize.height : 84;

  const rightCandidate = mainRect.right + gap;
  const leftCandidate = mainRect.left - width - gap;
  let left = rightCandidate;
  if (rightCandidate + width + margin > viewport.width) {
    if (leftCandidate >= margin) {
      left = leftCandidate;
    } else {
      left = Math.max(margin, Math.min(rightCandidate, viewport.width - width - margin));
    }
  }
  left = Math.max(margin, Math.min(left, Math.max(margin, viewport.width - width - margin)));

  const safeBottomLimit = Math.max(margin, Math.min(viewport.height - margin, mainRect.bottom));
  const maxHeight = Math.max(64, Math.floor(safeBottomLimit - margin));
  const effectiveHeight = Math.min(height, maxHeight);
  const baseTop = (triggerRect ? triggerRect.top : mainRect.top) - 6;
  const maxTop = Math.max(margin, safeBottomLimit - effectiveHeight);
  const top = Math.max(margin, Math.min(baseTop, maxTop));
  return { left, top, maxHeight };
}

export const ContextRingGauge: React.FC<{
  percent?: number;
  snapshot?: ContextSnapshot | null;
  rightInspectorOpen?: boolean;
  onClick?: () => void;
}> = ({ percent, snapshot, rightInspectorOpen = true, onClick }) => {
  const r = 7;
  const c = 2 * Math.PI * r;
  const metrics = snapshot ? deriveContextMetrics(snapshot) : null;

  const activePct = metrics ? metrics.usedPercent : Math.max(0, Math.min(100, percent ?? 0));
  const allocatedPct = metrics ? metrics.allocatedPercent : activePct;
  const activeTokens = metrics?.usedTokens ?? 0;

  const allocatedVisual = Math.min(
    100,
    Math.max(allocatedPct, metrics && metrics.allocatedTokens > 0 ? 2 : 0)
  );
  const activeVisual = Math.min(
    allocatedVisual,
    Math.max(activePct, activeTokens > 0 ? 3 : 0)
  );

  const allocatedOffset = c - (allocatedVisual / 100) * c;
  const activeOffset = c - (activeVisual / 100) * c;

  const allocatedText = metrics
    ? formatContextPercent(metrics.allocatedPercent, metrics.allocatedTokens)
    : formatContextPercent(activePct);
  const activeText = metrics
    ? formatContextPercent(metrics.usedPercent, metrics.usedTokens)
    : formatContextPercent(activePct);
  const bufferText = metrics
    ? formatContextPercent(metrics.reservedPercent, metrics.reservedTokens)
    : "0%";
  const freeText = metrics
    ? formatContextPercent(metrics.freePercent, metrics.freeTokens)
    : `${Math.max(0, Number((100 - activePct).toFixed(1)))}%`;

  const inspectorToggleHint = rightInspectorOpen
    ? "点击收起上下文检视"
    : "点击展开上下文检视";

  const label = metrics
    ? `上下文：已分配 ${allocatedText}（${formatCompactTokens(metrics.allocatedTokens)} / ${formatCompactTokens(metrics.totalTokens)}）· 活跃已用 ${formatCompactTokens(metrics.usedTokens)}（${activeText}）· 预留缓冲 ${formatCompactTokens(metrics.reservedTokens)}（${bufferText}）· 可用空间 ${formatCompactTokens(metrics.freeTokens)}（${freeText}）· ${inspectorToggleHint}`
    : `上下文已用 ${activeText} · ${inspectorToggleHint}`;

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      data-testid="context-ring-gauge"
      data-allocated-percent={allocatedPct}
      data-used-percent={activePct}
      className="group relative inline-flex items-center justify-center rounded-md p-0.5 transition hover:bg-hover"
    >
      <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
        <circle
          cx="10"
          cy="10"
          r={r}
          fill="none"
          stroke="var(--border-strong)"
          strokeWidth="2.5"
        />
        {allocatedVisual > 0 && (
          <circle
            cx="10"
            cy="10"
            r={r}
            fill="none"
            stroke="#A89F91"
            strokeOpacity="0.65"
            strokeWidth="2.5"
            strokeDasharray={c}
            strokeDashoffset={allocatedOffset}
            strokeLinecap="round"
            transform="rotate(-90 10 10)"
          />
        )}
        {activeVisual > 0 && (
          <circle
            cx="10"
            cy="10"
            r={r}
            fill="none"
            stroke="var(--accent)"
            strokeWidth="2.5"
            strokeDasharray={c}
            strokeDashoffset={activeOffset}
            strokeLinecap="round"
            transform="rotate(-90 10 10)"
          />
        )}
      </svg>

      {metrics && (
        <div
          role="tooltip"
          className="font-code pointer-events-none absolute right-0 bottom-full z-30 mb-2 hidden w-60 rounded-xl p-2.5 text-left text-[11px] group-hover:block group-focus-visible:block bg-elevated border border-strong text-fg shadow-popover"
        >
          <div className="mb-1.5 flex items-baseline justify-between font-semibold">
            <span>上下文预算</span>
            <span>已分配 {allocatedText}</span>
          </div>
          <div className="space-y-0.5 text-[10.5px] text-fg-secondary">
            <div className="flex justify-between">
              <span>活跃已用</span>
              <span>
                {formatCompactTokens(metrics.usedTokens)}（{activeText}）
              </span>
            </div>
            <div className="flex justify-between">
              <span>自动压缩预留</span>
              <span>
                {formatCompactTokens(metrics.reservedTokens)}（{bufferText}）
              </span>
            </div>
            <div className="flex justify-between">
              <span>可用空间</span>
              <span>
                {formatCompactTokens(metrics.freeTokens)}（{freeText}）
              </span>
            </div>
          </div>
          <div
            className="mt-1.5 pt-1 text-[10px] border-t border-subtle text-fg-muted"
          >
            {inspectorToggleHint}
          </div>
        </div>
      )}
    </button>
  );
};

export interface ComposerAttachmentIngress {
  uploadBrowserFiles: (
    files: File[],
    options?: { preflightFailures?: string[]; originSessionId?: string | null }
  ) => Promise<void>;
  uploadWorkspaceFiles: (
    files: WorkspaceAttachmentSource[],
    options?: { originSessionId?: string | null }
  ) => Promise<void>;
}

export interface ComposerDockProps {
  platformBridge: IPlatformBridge;
  isDropTargetActive?: boolean;
  dropZoneManagedByParent?: boolean;
  attachmentIngressRef?: React.MutableRefObject<ComposerAttachmentIngress | null>;
}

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
    showToast,
    client
  } = useHarnessStore();

  const ctxMenu = useOptionalContextMenu();
  const aui = useAui();
  const inputValue = useAuiState((s) => (s.composer.isEditing ? s.composer.text : ""));
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [statusMenu, setStatusMenu] = useState<null | "model" | "effort" | "permission">(null);
  const [subMenu, setSubMenu] = useState<"connectors" | "plugins" | null>(null);
  const [subMenuFocused, setSubMenuFocused] = useState(false);
  const [subHighlight, setSubHighlight] = useState(0);
  const [mainCoords, setMainCoords] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [subCoords, setSubCoords] = useState<{ left: number; top: number; maxHeight?: number }>({
    left: 0,
    top: 0
  });
  const [folderPromptOpen, setFolderPromptOpen] = useState(false);
  const [folderInput, setFolderInput] = useState("");
  const [mountingFolder, setMountingFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [uploadingBySession, setUploadingBySession] = useState<Record<string, number>>({});
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [localDragActive, setLocalDragActive] = useState(false);
  const localDragDepthRef = useRef(0);
  const currentSessionKey = activeSessionId ?? "__none__";
  const uploadingCount = uploadingBySession[currentSessionKey] ?? 0;
  const [sendingAttachmentsBySession, setSendingAttachmentsBySession] = useState<
    Record<string, boolean>
  >({});
  const sendingAttachmentsRef = useRef<Set<string>>(new Set());
  const isSendingAttachmentsOnly = Boolean(sendingAttachmentsBySession[currentSessionKey]);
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
  const [takeoverConfirmOpen, setTakeoverConfirmOpen] = useState(false);
  const [stopMenuOpen, setStopMenuOpen] = useState(false);
  const stopMenuRootRef = useRef<HTMLDivElement>(null);
  const activeRunningTickets = useMemo(
    () => sessionTickets.filter(isTicketActivelyRunning),
    [sessionTickets]
  );
  const { showBrowser } = resolveRightPaneVisibility(openPanels, activeArtifactId);
  const hasText = inputValue.trim().length > 0;
  const hasPendingAttachments = pendingAttachments.length > 0;
  const hasImageAttachment = pendingAttachments.some((a) => a.kind === "image");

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
  }, [activeRunningTickets.length, hasPendingAttachments, hasText, stopMenuOpen]);

  useEffect(() => {
    setStopMenuOpen(false);
  }, [activeSessionId]);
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
  const canToggleDraftWorktree =
    !isCloudMode && activeSessionId === null && !isEphemeralMode && isEnvironmentGitRepo(environment);
  const hasActiveSessionWorktree = !isCloudMode && Boolean(activeSession?.worktree);
  const showWorktreeToggle = canToggleDraftWorktree || hasActiveSessionWorktree;
  const worktreeChecked = hasActiveSessionWorktree ? true : pendingSessionUseWorktree;
  const enabledModels = useMemo(() => getEnabledModels(settings), [settings]);
  const preferredModelId =
    activeSession?.modelId && enabledModels.some((m) => m.id === activeSession.modelId)
      ? activeSession.modelId
      : settings?.activeModelId;
  const activeModel =
    enabledModels.find((m) => m.id === preferredModelId) ?? enabledModels[0];
  const sessionEffortOverride = activeSession ? activeSession.reasoningEffort : pendingSessionReasoningEffort;
  const sessionEffort = sessionEffortOverride ?? activeModel?.reasoningEffort;
  const effortOptions = (
    activeModel?.supportedReasoningEfforts?.length
      ? activeModel.supportedReasoningEfforts
      : ReasoningEffortSchema.options
  ).filter((effort) => effort !== "off");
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

  // 工作台 Shift+Tab 快捷循环切换组织允许的执行模式（不干扰弹窗焦点圈定与其他表单控件）
  useEffect(() => {
    if (isCloudImSession) return;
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
      if (document.querySelector('[role="dialog"]')) {
        return;
      }
      const activeEl = document.activeElement as HTMLElement | null;
      const inComposerArea = Boolean(activeEl?.closest?.('[data-composer-root="true"]'));
      const tag = activeEl?.tagName?.toLowerCase();
      if (!inComposerArea && (tag === "input" || tag === "textarea" || tag === "select")) {
        return;
      }
      const available = PERMISSION_MODES.filter((mode) => !permissionLocked(mode));
      if (available.length <= 1) return;
      e.preventDefault();
      const curIdx = available.indexOf(sessionPermissionMode);
      const nextMode = available[(curIdx + 1 + available.length) % available.length]!;
      void setPermissionMode(nextMode);
      showToast(`执行模式已切换为「${formatPermissionModeLabel(nextMode)}」`);
    };
    window.addEventListener("keydown", handleShiftTabModeCycle);
    return () => window.removeEventListener("keydown", handleShiftTabModeCycle);
  }, [isCloudImSession, permissionLocked, sessionPermissionMode, setPermissionMode, showToast]);
  const visionModels = useMemo(() => enabledModels.filter((m) => m.supportsVision), [enabledModels]);
  const visionUnsupported = Boolean(
    !isCloudImSession &&
      activeModel &&
      hasImageAttachment &&
      !activeModel.supportsVision
  );
  const isCloudOfflineReadOnly =
    executionMode === "cloud" &&
    (cloudSyncStatus === "offline" ||
      (activeSessionId !== null &&
        sessionSyncById[activeSessionId]?.syncStatus === "offline"));
  const isSwitchingSessionDetail = Boolean(
    loadingSessionId && loadingSessionId !== activeSessionId
  );
  const canControlRunningConversation =
    isRunning &&
    !isAwaitingInterrupt &&
    !isCloudImSession &&
    !isRemoteReadOnly &&
    !isCloudOfflineReadOnly &&
    !switchingExecutionMode &&
    !isSwitchingSessionDetail;
  const sendDisabled =
    isSessionReadOnly ||
    isRunning ||
    switchingExecutionMode ||
    isSwitchingSessionDetail ||
    isSendingAttachmentsOnly ||
    (isRemoteReadOnly && !canRunSlashWhileRemoteReadOnly) ||
    isCloudOfflineReadOnly ||
    (isAwaitingInterrupt && !canRunSlashWhileAwaiting) ||
    (visionUnsupported && !isLocalSlashCommand(inputValue)) ||
    (!hasText && !hasPendingAttachments);
  const awaitingKind =
    pendingInterrupt?.kind ??
    (activeSessionStatus === "awaiting_approval"
      ? "approval"
      : activeSessionStatus === "awaiting_takeover"
        ? "takeover"
        : "clarification");
  const slashHintSuffix = isCloudImSession ? "" : "斜杠命令（/）仍可使用。";
  const awaitingNoticeText =
    awaitingKind === "approval"
      ? `等待你在上方批准工具执行后继续。${slashHintSuffix}`
      : awaitingKind === "takeover"
        ? `请先在接管画面完成验证或登录，再交还继续。${slashHintSuffix}`
        : `等待你在上方回答澄清问题后继续。${slashHintSuffix}`;
  const composerPlaceholder =
    isSessionReadOnly
      ? ""
      : isAwaitingInterrupt && awaitingKind === "takeover"
      ? "请先处理上方的待确认提示..."
      : controlRole === "taken_over"
        ? "已在其他设备被接管，请先重新接管此会话..."
        : controlRole === "observer"
          ? remoteTakeoverClosed
            ? "正在其他设备运行，未开放远程接管"
            : "正在其他设备运行，请先接管此会话..."
          : isCloudOfflineReadOnly
            ? "当前网络已离线，恢复连接后可继续发送..."
            : isAwaitingInterrupt
              ? "请先处理上方的待确认提示..."
              : isCloudImSession
                ? "输入消息..."
                : "输入 / 查看快捷命令";
  const [modelWarning, setModelWarning] = useState(false);
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const mountingFolderRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const isComposingRef = useRef(false);
  const blockedSubmitUntilRef = useRef(0);
  const steeringSessionsRef = useRef(new Set<string>());
  const plusPortalRef = useRef<HTMLDivElement>(null);
  const mainMenuRef = useRef<HTMLDivElement>(null);
  const subMenuRef = useRef<HTMLDivElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const connectorsBtnRef = useRef<HTMLButtonElement>(null);
  const pluginsBtnRef = useRef<HTMLButtonElement>(null);

  const focusComposerInput = useCallback((moveCaretToEnd = false) => {
    const applyFocus = () => {
      const el = inputRef.current;
      if (!el || el.disabled) return;
      el.focus({ preventScroll: true });
      if (moveCaretToEnd) {
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    };
    applyFocus();
    queueMicrotask(() => {
      const el = inputRef.current;
      if (!el || el.disabled) return;
      if (document.activeElement !== el || moveCaretToEnd) {
        applyFocus();
      }
    });
  }, []);

  const setComposerText = useCallback(
    (next: string) => {
      aui.composer.setText(next);
      setComposerTextDraft(next);
    },
    [aui, setComposerTextDraft]
  );

  // #356 按当前会话隔离未发送草稿：切换或重置会话时恢复目标会话文本，避免旧输入串入其他 Bot 或群聊
  const draftScopeId =
    (loadingSessionId ? composerDraftSessionId : activeSessionId) ??
    activeSessionId ??
    "__none__";
  const currentDraftKey = `${draftScopeId}:${executionMode}:${composerDraftEpoch}`;
  const syncedDraftKeyRef = useRef<string | null>(null);
  const skipNextInputSyncKeyRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (syncedDraftKeyRef.current !== currentDraftKey) {
      syncedDraftKeyRef.current = currentDraftKey;
      const targetText = useHarnessStore.getState().composerText;
      if (aui.composer.getState().text !== targetText) {
        skipNextInputSyncKeyRef.current = currentDraftKey;
        aui.composer.setText(targetText);
      } else {
        skipNextInputSyncKeyRef.current = null;
      }
    }
  }, [aui, currentDraftKey]);

  useEffect(() => {
    if (syncedDraftKeyRef.current !== currentDraftKey) return;
    if (skipNextInputSyncKeyRef.current === currentDraftKey) {
      skipNextInputSyncKeyRef.current = null;
      return;
    }
    const liveText = aui.composer.getState().text;
    if (liveText !== inputValue) return;
    if (useHarnessStore.getState().composerText !== inputValue) {
      setComposerTextDraft(inputValue);
    }
  }, [aui, currentDraftKey, inputValue, setComposerTextDraft]);

  // 当前会话主动点选「引用」时聚焦输入框；跨会话恢复草稿时不抢夺焦点
  const prevReplyScopeRef = useRef<{ draftKey: string; messageId: string | null }>({
    draftKey: currentDraftKey,
    messageId: composerReplyTarget?.messageId ?? null
  });
  useEffect(() => {
    const nextMsgId = composerReplyTarget?.messageId ?? null;
    const prev = prevReplyScopeRef.current;
    prevReplyScopeRef.current = { draftKey: currentDraftKey, messageId: nextMsgId };
    if (prev.draftKey === currentDraftKey && nextMsgId && nextMsgId !== prev.messageId) {
      focusComposerInput(false);
    }
  }, [composerReplyTarget, currentDraftKey, focusComposerInput]);

  // 响应外部区域（对话引用、代码块、文件树 @路径）向输入框插入文本
  useEffect(() => {
    if (!pendingComposerInsertion) return;
    if (isSessionReadOnly) {
      clearPendingComposerInsertion();
      return;
    }
    const { text, mode } = pendingComposerInsertion;
    const nextText =
      mode === "replace" || !inputValue.trim()
        ? text
        : `${inputValue}${inputValue.endsWith("\n") || inputValue.endsWith(" ") ? "" : "\n"}${text}`;
    setComposerText(nextText);
    clearPendingComposerInsertion();
    focusComposerInput(true);
  }, [
    pendingComposerInsertion,
    inputValue,
    isSessionReadOnly,
    setComposerText,
    clearPendingComposerInsertion,
    focusComposerInput
  ]);

  const composerRef = useRef<HTMLDivElement>(null);

  const modelGroups = useMemo(() => {
    const providers = settings?.providers ?? [];
    const providerMap = new Map(providers.map((p) => [p.id, p]));
    const groups = new Map<string, { label: string; models: ModelConfig[] }>();
    for (const m of enabledModels) {
      const groupKey = m.providerId ?? "__default__";
      const prov = m.providerId ? providerMap.get(m.providerId) : undefined;
      const baseName = prov?.name ?? m.providerName ?? m.provider;
      const routeTag = m.managed ? "组织网关" : prov ? "本地直连" : "";
      const groupLabel = routeTag ? `${baseName} · ${routeTag}` : baseName;
      const bucket = groups.get(groupKey) ?? { label: groupLabel, models: [] };
      bucket.models.push(m);
      groups.set(groupKey, bucket);
    }
    return Array.from(groups.values());
  }, [enabledModels, settings?.providers]);

  const needsWorkbenchModel = !isCloudImSession && enabledModels.length === 0;
  const showModelWarning = modelWarning && needsWorkbenchModel;

  const allPaths = useMemo(() => flattenTreePaths(workspaceTree), [workspaceTree]);
  const atMatch = inputValue.match(/@([^\s@]*)$/);
  const slashMode = !isCloudImSession && !canControlRunningConversation && inputValue.startsWith("/");
  const atCandidates = useMemo<
    Array<{
      key: string;
      insertName: string;
      label: string;
      avatarKind?: "user" | "bot";
      seed?: string;
      avatar?: BotAvatar;
    }>
  >(() => {
    if (!atMatch) return [];
    const q = (atMatch[1] ?? "").toLowerCase();
    if (isGroupChatSession) {
      const currentUserId = useHarnessStore.getState().currentUser?.id;
      return (activeSession?.participants ?? [])
        .filter((p) => !(p.type === "user" && currentUserId && p.id === currentUserId))
        .map((p) => {
          const liveBot = p.type === "bot" ? bots.find((b) => b.id === p.id) : undefined;
          const liveUser = p.type === "user" ? orgMembers.find((m) => m.userId === p.id) : undefined;
          const displayName = liveBot?.name || liveUser?.displayName || p.name;
          return {
            key: `${p.type}:${p.id}`,
            insertName: displayName,
            label: displayName,
            avatarKind: p.type,
            seed: p.type === "user" ? p.id : undefined,
            avatar: p.type === "bot" ? (liveBot?.avatar ?? p.avatar) : (liveUser?.avatar ?? p.avatar)
          };
        })
        .filter((cand) => cand.label.toLowerCase().includes(q))
        .slice(0, 12);
    }
    if (isCloudImSession) return [];
    return allPaths
      .filter((p) => p.toLowerCase().includes(q))
      .slice(0, 8)
      .map((p) => ({
        key: `path:${p}`,
        insertName: p,
        label: p
      }));
  }, [atMatch, allPaths, isCloudImSession, isGroupChatSession, activeSession?.participants, bots, orgMembers]);

  type SlashPaletteItem =
    | { kind: "command"; key: string; cmd: string; desc: string }
    | { kind: "skill"; key: string; skillId: string; displayName?: string; cmd: string; desc: string };

  const slashItems = useMemo<SlashPaletteItem[]>(() => {
    if (!slashMode) return [];
    const builtinItems: SlashPaletteItem[] = SLASH_COMMANDS.filter((c) =>
      c.cmd.startsWith(inputValue)
    ).map((c) => ({
      kind: "command" as const,
      key: `cmd:${c.cmd}`,
      cmd: c.cmd,
      desc: c.desc
    }));
    if (/\s/.test(inputValue)) {
      return builtinItems;
    }
    const query = inputValue.slice(1).toLowerCase();
    const skillItems: SlashPaletteItem[] = skills
      .filter(
        (sk) =>
          sk.enabled !== false &&
          !BUILTIN_SLASH_COMMAND_NAMES.has(sk.id.toLowerCase()) &&
          (sk.id.toLowerCase().includes(query) || sk.name.toLowerCase().includes(query))
      )
      .map((sk) => ({
        kind: "skill" as const,
        key: `skill:${sk.id}`,
        skillId: sk.id,
        ...(sk.name !== sk.id ? { displayName: sk.name } : {}),
        cmd: `/${sk.id}`,
        desc: sk.description
      }));
    return [...builtinItems, ...skillItems];
  }, [slashMode, inputValue, skills]);
  // 键盘可导航的浮层：+ 菜单优先，其次 @ 补全，再次 / 命令面板；无条目则不接管按键
  const activeMenu: "plus" | "at" | "slash" | null =
    !isCloudImSession && plusMenuOpen
      ? "plus"
      : !paletteDismissed && atCandidates.length > 0
        ? "at"
        : !paletteDismissed && !plusMenuOpen && slashItems.length > 0
          ? "slash"
          : null;
  const cloudVisibleConnectors = useMemo(
    () =>
      isCloudMode
        ? filterCloudAllowedMcpServers(settings?.mcpServers ?? [])
        : (settings?.mcpServers ?? []),
    [isCloudMode, settings?.mcpServers]
  );

  const visiblePlusItems = useMemo(
    () =>
      isCloudImSession
        ? []
        : PLUS_ITEMS.filter(
            (item) =>
              !(isCloudMode && item === "folder") &&
              !(isCloudMode && item === "connectors" && cloudVisibleConnectors.length === 0)
          ),
    [isCloudImSession, isCloudMode, cloudVisibleConnectors.length]
  );
  const menuLength =
    activeMenu === "plus" ? visiblePlusItems.length : activeMenu === "at" ? atCandidates.length : activeMenu === "slash" ? slashItems.length : 0;
  const hl = menuLength > 0 ? Math.min(highlight, menuLength - 1) : 0;

  const closePlusMenu = useCallback(() => {
    setPlusMenuOpen(false);
    setSubMenu(null);
    setSubMenuFocused(false);
  }, []);

  const openSubMenu = useCallback((item: "connectors" | "plugins", enterFocus: boolean) => {
    const itemIdx = visiblePlusItems.indexOf(item);
    if (itemIdx >= 0) setHighlight(itemIdx);
    setSubMenu(item);
    setSubMenuFocused(enterFocus);
    setSubHighlight(0);
  }, [visiblePlusItems]);

  const activeSubMenuItems = useMemo(() => {
    if (subMenu === "connectors") {
      const mcpList = cloudVisibleConnectors;
      const toggleItems = mcpList.map((srv) => ({
        id: srv.id,
        kind: "toggle" as const,
        label: srv.name,
        statusText: srv.enabled ? "开启" : "关闭",
        enabled: srv.enabled,
        onSelect: () => void toggleMcpServer(srv.id, !srv.enabled)
      }));
      const settingsAction = {
        id: mcpList.length === 0 ? "__add-connector-settings__" : "__manage-connectors-settings__",
        kind: "action" as const,
        label: isCloudMode
          ? "前往设置管理连接"
          : mcpList.length === 0
            ? "添加连接器"
            : "前往设置管理连接器",
        statusText: "",
        enabled: false,
        onSelect: () => {
          closePlusMenu();
          openSettings("mcp");
        }
      };
      return [...toggleItems, settingsAction];
    }
    if (subMenu === "plugins") {
      const pluginItems = (settings?.plugins ?? []).map((pl) => ({
        id: pl.id,
        kind: "toggle" as const,
        label: pl.name,
        statusText: pl.enabled ? "已启用" : "已停用",
        enabled: pl.enabled,
        onSelect: () => void togglePlugin(pl.id, !pl.enabled)
      }));
      const manageAction = {
        id: "__manage-plugins-settings__",
        kind: "action" as const,
        label: "管理插件",
        statusText: "",
        enabled: false,
        onSelect: () => {
          closePlusMenu();
          openSettings("plugins");
        }
      };
      return [...pluginItems, manageAction];
    }
    return [];
  }, [
    subMenu,
    cloudVisibleConnectors,
    isCloudMode,
    settings?.plugins,
    toggleMcpServer,
    togglePlugin,
    closePlusMenu,
    openSettings
  ]);

  const safeSubHl =
    activeSubMenuItems.length > 0 ? Math.min(subHighlight, activeSubMenuItems.length - 1) : 0;

  // 输入变化或开关 + 菜单时，重新打开被 Esc/外部点击收起的浮层并回到首项
  useEffect(() => {
    setPaletteDismissed(false);
    setHighlight(0);
    if (!plusMenuOpen) {
      setSubMenu(null);
      setSubMenuFocused(false);
      setSubHighlight(0);
    }
  }, [inputValue, plusMenuOpen]);

  // 浮层激活时：外部点击收起（排除 Portal 内的 + 菜单及子菜单）
  useEffect(() => {
    if (!activeMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (composerRef.current?.contains(target) || plusPortalRef.current?.contains(target))
      ) {
        return;
      }
      closePlusMenu();
      setPaletteDismissed(true);
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [activeMenu, closePlusMenu]);

  // 动态计算并更新 Portal 菜单与级联子菜单坐标，规避 overflow-hidden 裁切与视口越界
  const updatePlusMenuPositions = useCallback(() => {
    if (!plusMenuOpen) return;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const anchorEl = composerRef.current;
    const mainEl = mainMenuRef.current;
    if (!anchorEl || !mainEl) return;

    const anchorRect = anchorEl.getBoundingClientRect();
    const mainRect = mainEl.getBoundingClientRect();
    const nextMain = computePlusMenuPosition(
      anchorRect,
      { width: mainRect.width, height: mainRect.height },
      { width: vw, height: vh }
    );
    setMainCoords((prev) =>
      prev.left === nextMain.left && prev.top === nextMain.top ? prev : nextMain
    );

    if (subMenu && subMenuRef.current) {
      const subRect = subMenuRef.current.getBoundingClientRect();
      const triggerEl =
        subMenu === "connectors" ? connectorsBtnRef.current : pluginsBtnRef.current;
      const triggerRect = triggerEl ? triggerEl.getBoundingClientRect() : null;
      const effWidth = mainRect.width > 0 ? mainRect.width : 256;
      const effHeight = mainRect.height > 0 ? mainRect.height : 200;
      const effectiveMainRect: MenuRectLike = {
        left: nextMain.left,
        top: nextMain.top,
        width: effWidth,
        height: effHeight,
        right: nextMain.left + effWidth,
        bottom: nextMain.top + effHeight
      };
      const deltaY = nextMain.top - mainRect.top;
      const effectiveTriggerRect = triggerRect
        ? { top: triggerRect.top + deltaY, bottom: triggerRect.bottom + deltaY }
        : null;
      const subEl = subMenuRef.current;
      const borderY = Math.max(0, subEl.offsetHeight - subEl.clientHeight);
      const naturalSubHeight =
        subEl.scrollHeight > 0 ? Math.max(subRect.height, subEl.scrollHeight + borderY) : subRect.height;
      const nextSub = computePlusSubMenuPosition(
        effectiveMainRect,
        effectiveTriggerRect,
        { width: subRect.width, height: naturalSubHeight },
        { width: vw, height: vh }
      );
      setSubCoords((prev) =>
        prev.left === nextSub.left &&
        prev.top === nextSub.top &&
        prev.maxHeight === nextSub.maxHeight
          ? prev
          : nextSub
      );
    }
  }, [plusMenuOpen, subMenu]);

  useLayoutEffect(() => {
    updatePlusMenuPositions();
  }, [updatePlusMenuPositions, activeSubMenuItems.length, inputValue]);

  useEffect(() => {
    if (!plusMenuOpen) return;
    const onRelayout = () => updatePlusMenuPositions();
    window.addEventListener("resize", onRelayout);
    window.addEventListener("scroll", onRelayout, true);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function" && composerRef.current) {
      observer = new ResizeObserver(onRelayout);
      observer.observe(composerRef.current);
      if (subMenuRef.current) observer.observe(subMenuRef.current);
      if (document.documentElement) observer.observe(document.documentElement);
    }
    return () => {
      window.removeEventListener("resize", onRelayout);
      window.removeEventListener("scroll", onRelayout, true);
      observer?.disconnect();
    };
  }, [plusMenuOpen, updatePlusMenuPositions]);

  // 子菜单与斜杠面板键盘导航时确保当前高亮项滚入可视区
  useEffect(() => {
    if (!plusMenuOpen || !subMenu || !subMenuFocused) return;
    const items = subMenuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    items?.[safeSubHl]?.scrollIntoView?.({ block: "nearest" });
  }, [plusMenuOpen, subMenu, subMenuFocused, safeSubHl]);

  useEffect(() => {
    if (activeMenu !== "slash") return;
    const items = slashMenuRef.current?.querySelectorAll<HTMLElement>("button");
    items?.[hl]?.scrollIntoView?.({ block: "nearest" });
  }, [activeMenu, hl]);

  // 打开目录挂载条时自动聚焦输入框
  useEffect(() => {
    if (folderPromptOpen) {
      folderInputRef.current?.focus();
    }
  }, [folderPromptOpen]);

  // 切换会话或进入 Bot / 群聊即时通讯会话时清除前序瞬态弹层、上传与挂载错误提示
  useEffect(() => {
    setUploadError(null);
    setFolderError(null);
    localDragDepthRef.current = 0;
    setLocalDragActive(false);
    if (isCloudImSession) {
      setStatusMenu(null);
      closePlusMenu();
      setFolderPromptOpen(false);
    }
  }, [activeSessionId, isCloudImSession, closePlusMenu]);

  useEffect(() => {
    setTakeoverConfirmOpen(false);
  }, [activeSessionId, controlRole]);

  const getEffectiveSessionId = () => {
    const state = useHarnessStore.getState();
    return state.loadingSessionId
      ? (state.composerDraftSessionId ?? state.activeSessionId)
      : state.activeSessionId;
  };

  /**
   * 统一处理本地文件批量的编码与上传：单个文件失败只记录行内错误，不中断同批次其余文件。
   *
   * @author ding.shichen
   */
  const uploadAttachmentBatch = async <T,>(
    items: T[],
    resolvePayload: (item: T) => Promise<{ name: string; contentBase64: string; mimeType?: string }>,
    getItemName: (item: T) => string,
    originSessionId: string | null = getEffectiveSessionId(),
    preflightFailures: string[] = []
  ) => {
    if (items.length === 0) {
      if (preflightFailures.length > 0 && getEffectiveSessionId() === originSessionId) {
        setUploadError(`上传失败：${preflightFailures.join("；")}`);
      }
      return;
    }
    let effectiveSessionId = originSessionId;
    const uploadStoreState = useHarnessStore.getState();
    const isAuthenticatedCloudUpload =
      uploadStoreState.environment?.mode === "sandbox" ||
      (uploadStoreState.executionMode === "cloud" &&
        (uploadStoreState.authStatus === "authenticated" || Boolean(uploadStoreState.currentUser)));
    if (!effectiveSessionId && isAuthenticatedCloudUpload) {
      try {
        effectiveSessionId = await useHarnessStore.getState().ensureActiveSession();
      } catch (err) {
        const reason = formatUploadFailureReason(err);
        setUploadError(`上传失败：${reason}`);
        return;
      }
      if (!effectiveSessionId) {
        setUploadError("上传失败：未能创建云端会话空间。");
        return;
      }
    }
    const originKey = effectiveSessionId ?? "__none__";
    setUploadError(null);
    setUploadingBySession((prev) => ({
      ...prev,
      [originKey]: (prev[originKey] ?? 0) + items.length
    }));
    const failures: string[] = [...preflightFailures];
    for (const item of items) {
      try {
        const payload = await resolvePayload(item);
        const ref = await client.uploadFile({
          ...payload,
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {})
        });
        addPendingAttachment(ref, effectiveSessionId);
      } catch (err) {
        const reason = formatUploadFailureReason(err);
        failures.push(`${getItemName(item)}（${reason}）`);
      } finally {
        setUploadingBySession((prev) => {
          const nextCount = Math.max(0, (prev[originKey] ?? 0) - 1);
          if (nextCount === 0) {
            if (!(originKey in prev)) return prev;
            const next = { ...prev };
            delete next[originKey];
            return next;
          }
          return { ...prev, [originKey]: nextCount };
        });
      }
    }
    if (failures.length > 0 && (getEffectiveSessionId() === effectiveSessionId || getEffectiveSessionId() === originSessionId)) {
      setUploadError(`上传失败：${failures.join("；")}`);
    }
  };

  const canStartAttachmentUpload = (originSessionId: string | null): boolean => {
    if (isSessionReadOnly) {
      return false;
    }
    if (isCloudOfflineReadOnly) {
      if (getEffectiveSessionId() === originSessionId) {
        setUploadError("当前网络已离线，恢复连接后再上传附件。");
      }
      return false;
    }
    if (isRemoteReadOnly && awaitingKind !== "takeover") {
      if (getEffectiveSessionId() === originSessionId) {
        setUploadError("当前会话正由其他设备控制，请先接管此会话后再上传附件。");
      }
      return false;
    }
    return true;
  };

  /**
   * 浏览器端文件上传统一入口（文件选择、剪贴板粘贴与拖放共用同一上传队列与会话归属逻辑）。
   *
   * @author ding.shichen
   */
  const uploadBrowserFiles = async (
    files: File[],
    options?: { preflightFailures?: string[]; originSessionId?: string | null }
  ) => {
    const preflightFailures = options?.preflightFailures ?? [];
    if (files.length === 0 && preflightFailures.length === 0) return;
    const originSessionId =
      options?.originSessionId !== undefined ? options.originSessionId : getEffectiveSessionId();

    if (!canStartAttachmentUpload(originSessionId)) return;

    const batchNow = Date.now();
    const indexedFiles = files.map((file, idx) => ({ file, idx }));
    await uploadAttachmentBatch(
      indexedFiles,
      ({ file, idx }) => prepareBrowserFileForUpload(file, { now: batchNow, index: idx }),
      ({ file, idx }) => resolveBrowserUploadFileName(file, { now: batchNow, index: idx }),
      originSessionId,
      preflightFailures
    );
  };

  /**
   * 工作区文件树文件添加到待发送附件统一入口：读取工作区原始字节并上传至当前会话。
   *
   * @author ding.shichen
   */
  const uploadWorkspaceFiles = async (
    files: WorkspaceAttachmentSource[],
    options?: { originSessionId?: string | null }
  ) => {
    if (files.length === 0) return;
    const originSessionId =
      options?.originSessionId !== undefined
        ? options.originSessionId
        : useHarnessStore.getState().activeSessionId;

    if (!canStartAttachmentUpload(originSessionId)) return;

    await uploadAttachmentBatch(
      files,
      (item) =>
        prepareWorkspaceFileForUpload(client, item, {
          sessionId: originSessionId ?? undefined
        }),
      (item) =>
        item.name?.trim() ||
        item.path.split(/[\\/]/).filter(Boolean).pop() ||
        item.path,
      originSessionId
    );
  };

  const uploadBrowserFilesRef = useRef(uploadBrowserFiles);
  uploadBrowserFilesRef.current = uploadBrowserFiles;
  const uploadWorkspaceFilesRef = useRef(uploadWorkspaceFiles);
  uploadWorkspaceFilesRef.current = uploadWorkspaceFiles;
  useLayoutEffect(() => {
    if (!attachmentIngressRef) return;
    attachmentIngressRef.current = {
      uploadBrowserFiles: (files, options) => uploadBrowserFilesRef.current(files, options),
      uploadWorkspaceFiles: (files, options) => uploadWorkspaceFilesRef.current(files, options)
    };
    return () => {
      attachmentIngressRef.current = null;
    };
  }, [attachmentIngressRef]);

  const handlePickFiles = async () => {
    closePlusMenu();
    if (isSessionReadOnly) {
      return;
    }
    if (platformBridge.pickFiles) {
      const originSessionId = getEffectiveSessionId();
      setUploadError(null);
      try {
        const picked = await platformBridge.pickFiles();
        await uploadAttachmentBatch(
          picked,
          async (f) => ({
            name: f.name,
            contentBase64: f.contentBase64,
            mimeType: f.mimeType?.trim() || undefined
          }),
          (f) => f.name,
          originSessionId
        );
      } catch (err) {
        if (getEffectiveSessionId() === originSessionId) {
          const reason = formatUploadFailureReason(err);
          setUploadError(`选择文件失败：${reason || "未知错误"}`);
        }
      }
      return;
    }
    fileInputRef.current?.click();
  };

  const handleBrowserFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const originSessionId = getEffectiveSessionId();
    const inputEl = e.currentTarget ?? e.target;
    const files = Array.from(inputEl.files ?? []);
    inputEl.value = "";
    await uploadBrowserFiles(files, { originSessionId });
  };

  const handlePickFolder = async () => {
    closePlusMenu();
    if (isCloudMode) {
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
          await mountFolder(dir);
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
      await mountFolder(trimmed);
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

  /**
   * Executes a recognized slash command and keeps the composer cleared/focused.
   * Returns true if handled locally so normal chat submission is skipped.
   */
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
    if (MODE_SLASH_RE.test(trimmed)) {
      const mode = normalizePermissionMode(trimmed.split(/\s+/)[1]!);
      if (permissionLocked(mode)) {
        showToast(`权限模式「${formatPermissionModeLabel(mode)}」已被组织策略禁用。`);
        return true;
      }
      setComposerText("");
      void setPermissionMode(mode);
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

  /**
   * 仅附带附件发送（输入框无有效正文）时直接通过 store 提交，绕过 ComposerPrimitive 对纯文本的空校验。
   *
   * @author ding.shichen
   */
  const submitAttachmentsOnlyMessage = useCallback(async () => {
    const sessionKey = useHarnessStore.getState().activeSessionId ?? "__none__";
    if (sendingAttachmentsRef.current.has(sessionKey)) return;
    const rawInput = aui.composer.getState().text;
    if (rawInput) {
      setComposerText("");
    }
    sendingAttachmentsRef.current.add(sessionKey);
    setSendingAttachmentsBySession((prev) => ({ ...prev, [sessionKey]: true }));
    try {
      const state = useHarnessStore.getState();
      const replyTarget =
        isBotOrGroupSession(resolveActiveSession(state)) ? state.composerReplyTarget : null;
      const ok = await sendMessage(
        "",
        replyTarget
          ? {
              replyToMessageId: replyTarget.messageId,
              replyMode: "quote",
              replyPreview: replyTarget
            }
          : undefined
      );
      if (!ok && rawInput && !aui.composer.getState().text) {
        setComposerText(rawInput);
      }
    } finally {
      sendingAttachmentsRef.current.delete(sessionKey);
      setSendingAttachmentsBySession((prev) => {
        if (!(sessionKey in prev)) return prev;
        const next = { ...prev };
        delete next[sessionKey];
        return next;
      });
      focusComposerInput();
    }
  }, [aui, focusComposerInput, sendMessage, setComposerText]);

  /**
   * Intercepts both form submit (Enter) and Send button clicks so slash commands,
   * attachment-only submissions, and missing-model checks behave identically.
   */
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

  // Ctrl/Cmd+U 唤起文件上传（阻止浏览器默认“查看源代码”）
  const pickFilesRef = useRef(handlePickFiles);
  pickFilesRef.current = handlePickFiles;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "u") {
        e.preventDefault();
        void pickFilesRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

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
      setComposerText(inputValue.replace(/@([^\s@]*)$/, `@${candidate.insertName} `));
      focusComposerInput(true);
    } else if (activeMenu === "slash") {
      void handleSlashExecute(slashItems[index]!);
    }
  };

  // 为 Portal 中的 + 主菜单与级联子菜单提供全局捕获阶段键盘导航（不依赖焦点是否在 composerRef 内）
  const plusKeyStateRef = useRef({
    hl,
    visiblePlusItems,
    subMenu,
    subMenuFocused,
    safeSubHl,
    activeSubMenuItems,
    runMenuItem,
    closePlusMenu,
    openSubMenu,
    focusComposerInput
  });
  plusKeyStateRef.current = {
    hl,
    visiblePlusItems,
    subMenu,
    subMenuFocused,
    safeSubHl,
    activeSubMenuItems,
    runMenuItem,
    closePlusMenu,
    openSubMenu,
    focusComposerInput
  };

  useEffect(() => {
    if (!plusMenuOpen || isCloudImSession) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[data-modal-backdrop="true"]')) return;
      const st = plusKeyStateRef.current;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const wasInPortal = Boolean(
          document.activeElement && plusPortalRef.current?.contains(document.activeElement)
        );
        st.closePlusMenu();
        if (wasInPortal) {
          st.focusComposerInput();
        }
        return;
      }

      if (st.subMenu && st.subMenuFocused) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          e.stopPropagation();
          setSubMenuFocused(false);
          setSubMenu(null);
          return;
        }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          const len = st.activeSubMenuItems.length;
          if (len > 0) {
            const step = e.key === "ArrowDown" ? 1 : -1;
            setSubHighlight((st.safeSubHl + step + len) % len);
          }
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const isInputTarget =
          document.activeElement instanceof HTMLTextAreaElement ||
          document.activeElement instanceof HTMLInputElement;
        if ((e.key === "Enter" || (e.key === " " && !isInputTarget)) && !e.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          if (st.activeSubMenuItems.length > 0) {
            st.activeSubMenuItems[st.safeSubHl]?.onSelect();
          }
          return;
        }
        return;
      }

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const step = e.key === "ArrowDown" ? 1 : -1;
        const len = st.visiblePlusItems.length;
        if (len > 0) {
          setHighlight((st.hl + step + len) % len);
        }
        setSubMenu(null);
        setSubMenuFocused(false);
        return;
      }

      const currentItem = st.visiblePlusItems[st.hl];
      if (e.key === "ArrowRight") {
        if (currentItem === "connectors" || currentItem === "plugins") {
          e.preventDefault();
          e.stopPropagation();
          st.openSubMenu(currentItem, true);
        }
        return;
      }

      if (e.key === "ArrowLeft" && st.subMenu) {
        e.preventDefault();
        e.stopPropagation();
        setSubMenu(null);
        setSubMenuFocused(false);
        return;
      }

      const isInputTarget =
        document.activeElement instanceof HTMLTextAreaElement ||
        document.activeElement instanceof HTMLInputElement;
      if ((e.key === "Enter" || (e.key === " " && !isInputTarget)) && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        if (currentItem === "connectors" || currentItem === "plugins") {
          st.openSubMenu(currentItem, true);
        } else {
          st.runMenuItem(st.hl);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [plusMenuOpen, isCloudImSession]);

  // 捕获阶段拦截：先于输入框自身的 Enter 发送逻辑执行（+ 菜单已由 window 捕获监听器统一处理）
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

  // 当前高亮项用 hover 同款背景突出显示（键盘与鼠标共用视觉）
  const itemCls = (menu: "plus" | "at" | "slash", i: number, base: string) =>
    `${base} ${activeMenu === menu && hl === i ? "bg-hover" : "hover:bg-hover"}`;

  const plusMenuPortal =
    !isCloudImSession && plusMenuOpen ? (
    <div ref={plusPortalRef} data-plus-menu-portal="true">
      <div
        ref={mainMenuRef}
        role="menu"
        aria-label="上下文扩展菜单"
        data-testid="composer-plus-menu"
        className="slim-scroll w-64 rounded-2xl p-1.5 text-xs bg-elevated border border-strong shadow-popover"
        style={{ position: "fixed", left: mainCoords.left, top: mainCoords.top, zIndex: 45, maxWidth: "calc(100vw - 16px)", maxHeight: "calc(100vh - 16px)", overflowY: "auto" }}
      >
        <button
          type="button"
          role="menuitem"
          onMouseEnter={() => {
            setHighlight(0);
            setSubMenu(null);
            setSubMenuFocused(false);
          }}
          onClick={() => void handlePickFiles()}
          className={itemCls("plus", 0, "flex w-full items-center justify-between rounded-xl px-2.5 py-2")}
        >
          <span className="flex items-center gap-2">
            <ImagePlus className="h-3.5 w-3.5" />
            <span>添加文件或图片</span>
          </span>
          <span className="font-code text-[10px] text-fg-muted">
            Ctrl+U
          </span>
        </button>

        {!isCloudMode && (
          <button
            type="button"
            role="menuitem"
            onMouseEnter={() => {
              const idx = visiblePlusItems.indexOf("folder");
              if (idx >= 0) setHighlight(idx);
              setSubMenu(null);
              setSubMenuFocused(false);
            }}
            onClick={() => void handlePickFolder()}
            className={itemCls(
              "plus",
              Math.max(0, visiblePlusItems.indexOf("folder")),
              "flex w-full items-center justify-between rounded-xl px-2.5 py-2"
            )}
          >
            <span className="flex items-center gap-2">
              <FolderPlus className="h-3.5 w-3.5" />
              <span>添加文件夹</span>
            </span>
          </button>
        )}

        <button
          type="button"
          role="menuitem"
          onMouseEnter={() => {
            const idx = visiblePlusItems.indexOf("slash");
            if (idx >= 0) setHighlight(idx);
            setSubMenu(null);
            setSubMenuFocused(false);
          }}
          onClick={() => {
            closePlusMenu();
            setComposerText("/");
            focusComposerInput(true);
          }}
          className={itemCls(
            "plus",
            Math.max(0, visiblePlusItems.indexOf("slash")),
            "flex w-full items-center justify-between rounded-xl px-2.5 py-2"
          )}
        >
          <span className="flex items-center gap-2">
            <Slash className="h-3.5 w-3.5" />
            <span>斜杠命令</span>
          </span>
        </button>

        <div className="my-1 border-t border-subtle" />

        {visiblePlusItems.includes("connectors") && (
          <button
            ref={connectorsBtnRef}
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={subMenu === "connectors"}
            onMouseEnter={() => openSubMenu("connectors", false)}
            onClick={() => openSubMenu("connectors", true)}
            className={itemCls(
              "plus",
              Math.max(0, visiblePlusItems.indexOf("connectors")),
              "flex w-full items-center justify-between rounded-xl px-2.5 py-2"
            )}
          >
            <span className="flex items-center gap-2">
              <Plug className="h-3.5 w-3.5" />
              <span>{isCloudMode ? "连接" : "连接器"}</span>
            </span>
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        )}

        <button
          ref={pluginsBtnRef}
          type="button"
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={subMenu === "plugins"}
          onMouseEnter={() => openSubMenu("plugins", false)}
          onClick={() => openSubMenu("plugins", true)}
          className={itemCls(
            "plus",
            Math.max(0, visiblePlusItems.indexOf("plugins")),
            "flex w-full items-center justify-between rounded-xl px-2.5 py-2"
          )}
        >
          <span className="flex items-center gap-2">
            <Puzzle className="h-3.5 w-3.5" />
            <span>插件</span>
          </span>
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>

      {subMenu && (
        <div
          ref={subMenuRef}
          role="menu"
          aria-label={
            subMenu === "connectors"
              ? isCloudMode
                ? "连接子菜单"
                : "连接器子菜单"
              : "插件子菜单"
          }
          data-testid={`composer-plus-submenu-${subMenu}`}
          className="slim-scroll w-56 rounded-2xl p-1.5 text-xs bg-elevated border border-strong shadow-popover"
          style={{ position: "fixed", left: subCoords.left, top: subCoords.top, zIndex: 46, maxWidth: "calc(100vw - 16px)", maxHeight: subCoords.maxHeight ? `${subCoords.maxHeight}px` : "calc(100vh - 16px)", overflowY: "auto" }}
        >
          {subMenu === "connectors" && cloudVisibleConnectors.length === 0 ? (
            (() => {
              const addItem = activeSubMenuItems[0];
              const isSubHighlighted = subMenuFocused && safeSubHl === 0;
              return (
                <div className="space-y-1.5 p-1">
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="添加连接器"
                    data-highlighted={isSubHighlighted ? "true" : "false"}
                    onMouseEnter={() => {
                      setSubMenuFocused(true);
                      setSubHighlight(0);
                    }}
                    onClick={() => addItem?.onSelect()}
                    className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs font-medium transition ${
                      isSubHighlighted ? "bg-hover" : "hover:bg-hover"
                    } text-accent`}
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" />
                    <span>添加连接器</span>
                  </button>
                </div>
              );
            })()
          ) : subMenu === "plugins" && (settings?.plugins ?? []).length === 0 ? (
            (() => {
              const manageItem = activeSubMenuItems[0];
              const isSubHighlighted = subMenuFocused && safeSubHl === 0;
              return (
                <div className="space-y-1.5 p-1">
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="管理插件"
                    data-highlighted={isSubHighlighted ? "true" : "false"}
                    onMouseEnter={() => {
                      setSubMenuFocused(true);
                      setSubHighlight(0);
                    }}
                    onClick={() => manageItem?.onSelect()}
                    className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs font-medium transition ${
                      isSubHighlighted ? "bg-hover" : "hover:bg-hover"
                    } text-accent`}
                  >
                    <Settings className="h-3.5 w-3.5 shrink-0" />
                    <span>管理插件</span>
                  </button>
                </div>
              );
            })()
          ) : activeSubMenuItems.length === 0 ? null : (
            <div className="space-y-0.5">
              {activeSubMenuItems.map((item, idx) => {
                const isSubHighlighted = subMenuFocused && safeSubHl === idx;
                if (item.kind === "action") {
                  return (
                    <React.Fragment key={item.id}>
                      <div className="my-1 border-t border-subtle" />
                      <button
                        type="button"
                        role="menuitem"
                        aria-label={item.label}
                        data-highlighted={isSubHighlighted ? "true" : "false"}
                        onMouseEnter={() => {
                          setSubMenuFocused(true);
                          setSubHighlight(idx);
                        }}
                        onClick={() => item.onSelect()}
                        className={`flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-[11px] font-medium transition ${
                          isSubHighlighted ? "bg-hover" : "hover:bg-hover"
                        } text-fg-secondary`}
                      >
                        <Settings className="h-3 w-3 shrink-0" />
                        <span>{item.label}</span>
                      </button>
                    </React.Fragment>
                  );
                }
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    aria-label={
                      subMenu === "connectors"
                        ? `${isCloudMode ? "切换连接" : "切换连接器"} ${item.label}`
                        : undefined
                    }
                    data-highlighted={isSubHighlighted ? "true" : "false"}
                    onMouseEnter={() => {
                      setSubMenuFocused(true);
                      setSubHighlight(idx);
                    }}
                    onClick={() => item.onSelect()}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left ${
                      isSubHighlighted ? "bg-hover" : "hover:bg-hover"
                    }`}
                  >
                    <span className="min-w-0 truncate">{item.label}</span>
                    <span
                      className={`shrink-0 ${item.enabled ? "text-accent" : "text-fg-muted"}`}
                    >
                      {item.statusText}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  ) : null;

  const effectiveDropActive = Boolean(isDropTargetActive || localDragActive);

  const handleLocalDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (dropZoneManagedByParent || !hasDraggableFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    localDragDepthRef.current += 1;
    setLocalDragActive(true);
  };

  const handleLocalDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (dropZoneManagedByParent || !hasDraggableFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }
    if (!localDragActive) {
      setLocalDragActive(true);
    }
  };

  const handleLocalDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (dropZoneManagedByParent || (!localDragActive && localDragDepthRef.current === 0)) return;
    localDragDepthRef.current = Math.max(0, localDragDepthRef.current - 1);
    const related = e.relatedTarget as Node | null;
    if (localDragDepthRef.current === 0 || !related || !e.currentTarget.contains(related)) {
      localDragDepthRef.current = 0;
      setLocalDragActive(false);
    }
  };

  const handleLocalDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (dropZoneManagedByParent) return;
    localDragDepthRef.current = 0;
    setLocalDragActive(false);
    if (!hasDraggableFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    const extracted = extractFilesFromDataTransfer(e.dataTransfer);
    if (extracted.hasAttachmentPayload) {
      void uploadBrowserFiles(extracted.files, { preflightFailures: extracted.failures });
    }
  };

  const handleLocalPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (dropZoneManagedByParent) return;
    const target = e.target;
    const isComposerInput =
      target instanceof Element && Boolean(target.closest('[data-testid="composer-input"]'));
    const isOtherEditable =
      !isComposerInput &&
      (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement);
    if (isOtherEditable) return;
    const extracted = extractFilesFromClipboardData(e.clipboardData);
    if (!extracted.hasAttachmentPayload) return;
    if (shouldPreventPasteDefault(e.clipboardData, extracted, isComposerInput)) {
      e.preventDefault();
    }
    void uploadBrowserFiles(extracted.files, { preflightFailures: extracted.failures });
  };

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

      {/* 远端控制权状态条（只读跟随或已被其他设备接管；Human Takeover 挂起时允许跨设备直接接手，不弹控制权拦截） */}
      {isRemoteReadOnly && awaitingKind !== "takeover" && (
        <div
          role="status"
          data-testid={
            controlRole === "taken_over"
              ? "remote-control-taken-over-banner"
              : "remote-control-observer-banner"
          }
          className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-2xl px-3 py-1.5 text-xs bg-sidebar border border-strong text-fg-secondary"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Monitor className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
            <span className="min-w-0 truncate text-fg">
              {controlRole === "taken_over"
                ? sessionControlTakenOverBy?.deviceLabel
                  ? `已在其他设备（${sessionControlTakenOverBy.deviceLabel}）被接管`
                  : "已在其他设备被接管"
                : activeSessionControl?.controllerDeviceLabel
                  ? `正在其他设备（${activeSessionControl.controllerDeviceLabel}）${
                      isAwaitingInterrupt ? "等待处理" : "运行"
                    }`
                  : isAwaitingInterrupt
                    ? "正在其他设备等待处理"
                    : "正在其他设备运行"}
            </span>
          </div>
          {remoteTakeoverClosed ? (
            <span className="shrink-0 text-[11px] text-fg-muted">未开放远程接管</span>
          ) : !takeoverConfirmOpen ? (
            <Button
              variant="primary"
              size="xs"
              data-testid={
                controlRole === "taken_over"
                  ? "remote-control-reclaim-btn"
                  : "remote-control-takeover-btn"
              }
              disabled={takingOverControl}
              onClick={() => setTakeoverConfirmOpen(true)}
              className="shrink-0 px-2.5"
            >
              {controlRole === "taken_over" ? "重新接管此会话" : "接管此会话"}
            </Button>
          ) : (
            <div
              data-testid="remote-control-confirm-bar"
              className="flex shrink-0 items-center gap-1.5"
            >
              <span className="text-[11px] text-fg-muted">接管后原设备将变为只读</span>
              <Button
                variant="primary"
                size="xs"
                data-testid="remote-control-confirm-btn"
                disabled={takingOverControl}
                onClick={() => {
                  void takeoverSessionControl().then((ok) => {
                    if (ok) setTakeoverConfirmOpen(false);
                  });
                }}
                className="px-2.5"
              >
                {takingOverControl ? "接管中..." : "确认接管"}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                data-testid="remote-control-cancel-btn"
                disabled={takingOverControl}
                onClick={() => setTakeoverConfirmOpen(false)}
                className="font-normal"
              >
                取消
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Pending Interrupt Guidance Strip */}
      {isAwaitingInterrupt && !isRunning && (!isRemoteReadOnly || awaitingKind === "takeover") && (
        <div
          role="status"
          data-testid="composer-interrupt-guard"
          className="mb-2 flex items-center gap-2 rounded-2xl px-3 py-1.5 text-xs bg-sidebar border border-strong text-fg-secondary"
        >
          <Clock
            className="h-3.5 w-3.5 shrink-0 text-accent"
            aria-hidden="true"
          />
          <span className="min-w-0 flex-1 truncate">{awaitingNoticeText}</span>
          {awaitingKind === "takeover" && !showBrowser && (
            <button
              type="button"
              data-testid="composer-reopen-takeover-btn"
              onClick={() =>
                openBrowserPanel(
                  pendingInterrupt?.kind === "takeover" && pendingInterrupt.target === "desktop"
                    ? "desktop"
                    : "browser"
                )
              }
              className="shrink-0 rounded-lg px-2 py-0.5 text-[11px] font-medium text-accent transition hover:bg-hover"
            >
              打开接管画面
            </button>
          )}
        </div>
      )}

      {isCloudOfflineReadOnly && (
        <div
          role="status"
          data-testid="composer-offline-readonly-guard"
          className="mb-2 flex items-center justify-between gap-2 rounded-2xl border border-strong bg-status-warn-bg px-3 py-1.5 text-xs text-fg"
        >
          <span className="flex min-w-0 items-center gap-2">
            <WifiOff className="h-3.5 w-3.5 shrink-0 text-status-warn-fg" aria-hidden="true" />
            <span className="truncate">当前网络已离线，仅可查看已加载内容。</span>
          </span>
          <button
            type="button"
            data-testid="composer-offline-retry-btn"
            onClick={() => void retrySessionSync()}
            className="shrink-0 rounded-lg border border-subtle bg-elevated px-2 py-0.5 text-[11px] font-medium text-fg transition hover:bg-hover"
          >
            重试连接
          </button>
        </div>
      )}

      {/* Pending Attachments & Upload Progress Bar */}
      {(pendingAttachments.length > 0 || uploadingCount > 0) && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5" data-testid="composer-attachments-bar">
          {pendingAttachments.map((att) => {
            const canPreview = att.kind === "image" || att.kind === "file";
            return (
              <span
                key={att.id}
                title={att.name}
                className="flex max-w-full min-w-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-xs bg-sidebar border border-subtle"
              >
                {canPreview ? (
                  <button
                    type="button"
                    data-testid="composer-attachment-preview-btn"
                    aria-label={`预览附件 ${att.name}`}
                    title={`预览 ${att.name}`}
                    onClick={() =>
                      openFilePreview({
                        path: att.path,
                        name: att.name,
                        mimeType: att.mimeType,
                        sizeBytes: att.sizeBytes,
                        sessionId: activeSessionId ?? undefined
                      })
                    }
                    className="min-w-0 cursor-pointer truncate text-left transition hover:text-accent"
                  >
                    {att.name}
                  </button>
                ) : (
                  <span className="min-w-0 truncate">{att.name}</span>
                )}
                <button
                  type="button"
                  aria-label={`移除附件 ${att.name}`}
                  title={`移除附件 ${att.name}`}
                  onClick={() => removePendingAttachment(att.id)}
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </span>
            );
          })}
          {uploadingCount > 0 && (
            <span
              role="status"
              aria-live="polite"
              data-testid="composer-upload-loading"
              className="flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs bg-sidebar border border-subtle text-fg-secondary"
            >
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              <span>
                {uploadingCount === 1 ? "正在上传文件..." : `正在上传 ${uploadingCount} 个文件...`}
              </span>
            </span>
          )}
        </div>
      )}

      {uploadError && (
        <div
          role="alert"
          data-testid="composer-upload-error"
          className="mb-2 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-diff-del-bg border border-diff-del-fg text-diff-del-fg"
        >
          <span className="min-w-0 break-words">{uploadError}</span>
          <button
            type="button"
            aria-label="关闭上传错误提示"
            title="关闭上传错误提示"
            onClick={() => setUploadError(null)}
            className="shrink-0 rounded-md p-0.5 transition hover:bg-hover"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {folderPromptOpen && (
        <div
          data-testid="folder-mount-bar"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              closeFolderPrompt();
            }
          }}
          className={`mb-2 space-y-1.5 rounded-xl px-3 py-2 text-xs bg-elevated border ${folderError ? "border-diff-del-fg" : "border-strong"}`}
        >
          <div className="flex items-center gap-2">
            <FolderPlus
              className="h-3.5 w-3.5 shrink-0 text-fg-muted"
              aria-hidden="true"
            />
            <input
              ref={folderInputRef}
              type="text"
              autoFocus
              readOnly={mountingFolder}
              aria-label="工作区目录路径"
              aria-invalid={Boolean(folderError)}
              aria-describedby={folderError ? "folder-mount-error" : undefined}
              value={folderInput}
              onChange={(e) => {
                setFolderInput(e.target.value);
                if (folderError) setFolderError(null);
              }}
              onContextMenu={(e) => {
                if (!ctxMenu) return;
                ctxMenu.openContextMenu(
                  e,
                  buildEditableContextMenuItems(e.currentTarget, { onToast: showToast })
                );
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleMountFolderSubmit();
                }
              }}
              placeholder="输入本地或容器内的工作区目录路径..."
              className="min-w-0 flex-1 bg-transparent outline-none text-fg"
            />
            <button
              type="button"
              disabled={mountingFolder}
              aria-busy={mountingFolder || undefined}
              onClick={() => void handleMountFolderSubmit()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 font-medium text-on-solid transition disabled:cursor-not-allowed disabled:opacity-60 bg-accent"
            >
              {mountingFolder && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
              <span>{mountingFolder ? "正在挂载..." : "挂载"}</span>
            </button>
            <button
              type="button"
              disabled={mountingFolder}
              aria-label="取消挂载文件夹"
              title="取消挂载文件夹 (Esc)"
              onClick={closeFolderPrompt}
              className="shrink-0 rounded-md p-1 transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 text-fg-secondary"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          {folderError && (
            <div
              id="folder-mount-error"
              role="alert"
              data-testid="folder-mount-error"
              className="break-words rounded-lg px-2.5 py-1 text-[11px] bg-diff-del-bg text-diff-del-fg"
            >
              {folderError}
            </div>
          )}
        </div>
      )}

      {visionUnsupported && activeModel && (
        <div
          role="alert"
          data-testid="vision-unsupported-warning"
          className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-diff-del-bg border border-diff-del-fg text-fg"
        >
          <span>
            当前模型 <strong>{activeModel.label}</strong> 不支持读图，请切换支持读图的模型或在设置中开启读图能力。
          </span>
          <div className="flex items-center gap-1.5">
            {visionModels[0] && (
              <button
                type="button"
                onClick={() => void setActiveModel(visionModels[0]!.id)}
                className="shrink-0 rounded-lg px-2.5 py-1 font-medium text-on-solid bg-accent"
              >
                切换为 {visionModels[0]!.label}
              </button>
            )}
            <button
              type="button"
              onClick={() => setModalOpen("settings", true)}
              className="shrink-0 rounded-lg px-2.5 py-1 font-medium hover:bg-hover bg-elevated border border-subtle"
            >
              去设置开启读图
            </button>
          </div>
        </div>
      )}

      {showModelWarning && (
        <div
          className="mb-2 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs bg-accent-soft border border-accent text-fg"
        >
          <span>暂未配置可用模型</span>
          <button
            type="button"
            onClick={() => {
              setModelWarning(false);
              openSettings("providers");
            }}
            className="shrink-0 rounded-lg px-2.5 py-1 font-medium text-on-solid bg-accent"
          >
            前往设置
          </button>
        </div>
      )}

      {/* #361 Bot 与群聊引用回复条（置于输入框上方，可一键取消，不写入 > 引用符） */}
      {isCloudImSession && !isSessionReadOnly && composerReplyTarget && (
        <div
          data-testid="composer-reply-bar"
          className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-subtle bg-sidebar px-3 py-1.5 text-xs text-fg-secondary"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <CornerUpLeft className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
            <span className="min-w-0 truncate">
              <span className="font-medium text-fg">{composerReplyTarget.senderName}：</span>
              <span>{composerReplyTarget.snippet}</span>
            </span>
          </div>
          <button
            type="button"
            data-testid="composer-reply-cancel-btn"
            aria-label="取消引用"
            onClick={() => {
              setComposerReplyTarget(null);
              focusComposerInput();
            }}
            className="shrink-0 rounded-md p-0.5 text-fg-muted transition hover:bg-hover hover:text-fg"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Main Capsule Composer */}
      <div
        className="relative"
        ref={composerRef}
        data-testid="composer-capsule"
        onKeyDownCapture={onComposerKeyDownCapture}
      >
        {/* + Context Extension Popover Menu (Portal 渲染避免被主对话栏 overflow-hidden 裁切) */}
        {plusMenuPortal &&
          (typeof document !== "undefined"
            ? createPortal(plusMenuPortal, document.body)
            : plusMenuPortal)}

        {/* @ Autocomplete Menu (群聊成员点名名单 / 工作区文件路径补全) */}
        {atCandidates.length > 0 && !paletteDismissed && (
          <div
            data-testid={isGroupChatSession ? "group-mention-menu" : "file-mention-menu"}
            className="absolute bottom-16 left-10 z-30 w-72 rounded-xl p-1.5 text-xs bg-elevated border border-strong shadow-popover"
          >
            {atCandidates.map((cand, i) => (
              <button
                key={cand.key}
                type="button"
                data-testid={isGroupChatSession ? `group-mention-option-${cand.insertName}` : undefined}
                onClick={() => {
                  setComposerText(inputValue.replace(/@([^\s@]*)$/, `@${cand.insertName} `));
                  focusComposerInput(true);
                }}
                className={itemCls(
                  "at",
                  i,
                  cand.avatarKind
                    ? "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left"
                    : "font-code block w-full truncate rounded-lg px-2.5 py-1.5 text-left"
                )}
              >
                {cand.avatarKind ? (
                  <>
                    <ParticipantAvatarView
                      type={cand.avatarKind}
                      seed={cand.seed}
                      avatar={cand.avatar}
                      name={cand.label}
                      size="sm"
                    />
                    <span className="truncate text-fg">{cand.label}</span>
                  </>
                ) : (
                  cand.label
                )}
              </button>
            ))}
          </div>
        )}

        {/* / Slash Command Palette */}
        {activeMenu === "slash" && (
          <div
            ref={slashMenuRef}
            aria-label="斜杠命令面板"
            data-testid="composer-slash-palette"
            className="slim-scroll absolute bottom-16 left-10 z-30 max-h-72 w-96 max-w-[calc(100%-2.5rem)] overflow-y-auto rounded-xl p-1.5 text-xs bg-elevated border border-strong shadow-popover"
          >
            {slashItems.map((c, i) => {
              const isFirstSkill =
                c.kind === "skill" && (i === 0 || slashItems[i - 1]?.kind !== "skill");
              return (
                <React.Fragment key={c.key}>
                  {isFirstSkill && (
                    <>
                      {i > 0 && <div className="my-1 border-t border-subtle" />}
                      <div className="px-2.5 py-1 text-[10px] font-medium text-fg-muted">
                        技能
                      </div>
                    </>
                  )}
                  <button
                    type="button"
                    data-testid={c.kind === "skill" ? `slash-skill-item-${c.skillId}` : undefined}
                    onClick={() => void handleSlashExecute(c)}
                    className={itemCls(
                      "slash",
                      i,
                      "flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left"
                    )}
                  >
                    <span className="font-code shrink-0 truncate font-medium max-w-[48%]">
                      {c.cmd}
                    </span>
                    <span className="min-w-0 truncate text-[11px] text-fg-muted">
                      {c.kind === "skill" && c.displayName ? `${c.displayName} · ${c.desc}` : c.desc}
                    </span>
                  </button>
                </React.Fragment>
              );
            })}
          </div>
        )}

        <ComposerPrimitive.Root
          onSubmit={handleSendAttempt}
          data-awaiting-interrupt={isAwaitingInterrupt ? "true" : "false"}
          data-readonly={isSessionReadOnly ? "true" : undefined}
          data-drag-active={effectiveDropActive ? "true" : "false"}
          className={`flex items-end gap-2 rounded-3xl px-3 py-2 bg-composer border ${
            effectiveDropActive
              ? "border-accent ring-2 ring-accent/25"
              : isSessionReadOnly || isAwaitingInterrupt
                ? "border-subtle"
                : "border-strong"
          }${isSessionReadOnly ? " opacity-60" : ""}`}
        >
          {isCloudImSession ? (
            <button
              type="button"
              data-testid="composer-attach-btn"
              aria-label="添加文件或图片"
              title="添加文件或图片 (Ctrl+U)"
              disabled={isSessionReadOnly}
              onClick={() => void handlePickFiles()}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent text-fg-secondary hover:text-fg"
            >
              <Paperclip className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              aria-label="添加上下文"
              onClick={() => {
                if (plusMenuOpen) {
                  closePlusMenu();
                } else {
                  setPlusMenuOpen(true);
                  setSubMenu(null);
                  setSubMenuFocused(false);
                }
              }}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-base font-medium transition hover:bg-hover bg-elevated border border-subtle text-fg"
            >
              +
            </button>
          )}

          <ComposerPrimitive.Input
            ref={inputRef}
            autoFocus={!isSessionReadOnly}
            disabled={isSessionReadOnly}
            data-testid="composer-input"
            aria-label={canControlRunningConversation ? "向运行中的助手发送补充指令" : undefined}
            data-send-shortcut={sendShortcut}
            cancelOnEscape={false}
            submitMode={canControlRunningConversation ? "none" : sendShortcut === "ctrl_enter" ? "ctrlEnter" : "enter"}
            addAttachmentOnPaste={false}
            placeholder={
              isSessionReadOnly
                ? ""
                : canControlRunningConversation
                  ? "输入补充指令…"
                  : composerPlaceholder
            }
            rows={1}
            onChange={(e) => {
              if (syncedDraftKeyRef.current === currentDraftKey) {
                setComposerTextDraft(e.currentTarget.value);
              }
            }}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const composing =
                  e.nativeEvent.isComposing || isComposingRef.current || e.keyCode === 229;
                if (composing) {
                  blockedSubmitUntilRef.current = Date.now() + 80;
                  return;
                }
                blockedSubmitUntilRef.current = 0;
                if (
                  canControlRunningConversation &&
                  !e.shiftKey &&
                  (sendShortcut !== "ctrl_enter" || e.ctrlKey || e.metaKey)
                ) {
                  e.preventDefault();
                  if (!e.repeat) void submitSteer();
                }
              }
            }}
            onContextMenu={(e) => {
              if (!ctxMenu || isSessionReadOnly) return;
              const target = e.currentTarget;
              ctxMenu.openContextMenu(
                e,
                buildEditableContextMenuItems(target, {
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
                })
              );
            }}
            className="max-h-40 flex-1 resize-none bg-transparent py-1.5 text-[14.5px] outline-none text-fg disabled:cursor-not-allowed"
          />

          <div ref={stopMenuRootRef} className="relative flex shrink-0 items-center gap-2">
            {canControlRunningConversation ? (
              <>
                {hasText && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="发送补充指令"
                    title="发送补充指令"
                    onClick={() => void submitSteer()}
                  >
                    <Send className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="xs"
                  pill
                  data-testid="composer-stop-btn"
                  aria-label="停止"
                  title="停止"
                  onClick={() => {
                    void abortRun().catch((err) => {
                      showToast(`停止失败：${err instanceof Error ? err.message : String(err)}`);
                    });
                  }}
                  className="h-8 w-8 shrink-0 p-0"
                >
                  <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                </Button>
              </>
            ) : isCloudImSession &&
            (botRouterStates.length > 0 || activeRunningTickets.length > 0) &&
            !isRemoteReadOnly &&
            !isCloudOfflineReadOnly &&
            !hasText &&
            !hasPendingAttachments ? (
              <>
                {stopMenuOpen && activeRunningTickets.length > 1 && (
                  <div
                    role="menu"
                    aria-label="选择要停止的任务"
                    data-testid="composer-stop-menu"
                    className="absolute bottom-10 right-0 z-40 w-72 rounded-xl border border-strong bg-elevated p-2 text-xs shadow-popover"
                  >
                    <div className="flex items-center justify-between px-1.5 pb-1.5 text-[11px] font-medium text-fg-muted border-b border-subtle">
                      <span>当前有 {activeRunningTickets.length} 项执行中任务</span>
                      <button
                        type="button"
                        data-testid="composer-stop-open-tasks-btn"
                        onClick={() => {
                          setStopMenuOpen(false);
                          openImRightPanelTab("tasks");
                        }}
                        className="text-accent hover:opacity-85"
                      >
                        前往任务页
                      </button>
                    </div>
                    <div className="slim-scroll mt-1.5 max-h-48 space-y-1 overflow-y-auto">
                      {activeRunningTickets.map((ticket) => (
                        <div
                          key={ticket.ticketId}
                          className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-hover"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-fg">{ticket.title}</div>
                            <div className="truncate text-[10.5px] text-fg-muted">
                              {ticket.botName} · {getTicketStateDisplay(ticket.state).label}
                            </div>
                          </div>
                          <button
                            type="button"
                            data-testid={`composer-stop-ticket-${ticket.ticketId}`}
                            onClick={() => {
                              void stopBotTicket(ticket.botId, ticket.ticketId);
                              if (activeRunningTickets.length <= 2) {
                                setStopMenuOpen(false);
                              }
                            }}
                            className="shrink-0 rounded-md border border-subtle bg-sidebar px-2 py-0.5 text-[11px] font-medium text-fg hover:bg-active"
                          >
                            停止
                          </button>
                        </div>
                      ))}
                    </div>
                    <div className="mt-1.5 border-t border-subtle pt-1.5">
                      <button
                        type="button"
                        data-testid="composer-stop-all-btn"
                        onClick={() => {
                          setStopMenuOpen(false);
                          void abortRun();
                        }}
                        className="flex w-full items-center justify-center rounded-lg px-2 py-1.5 text-[11px] font-medium text-danger transition hover:bg-danger/10"
                      >
                        全部停止（{activeRunningTickets.length}）
                      </button>
                    </div>
                  </div>
                )}
                <Button
                  variant="primary"
                  size="xs"
                  pill
                  data-testid="composer-stop-btn"
                  aria-label="停止"
                  aria-expanded={activeRunningTickets.length > 1 ? stopMenuOpen : undefined}
                  title="停止"
                  onClick={() => {
                    if (activeRunningTickets.length > 1) {
                      setStopMenuOpen((v) => !v);
                      return;
                    }
                    if (activeRunningTickets.length === 1) {
                      const only = activeRunningTickets[0]!;
                      void abortRun({ botId: only.botId, ticketId: only.ticketId });
                      return;
                    }
                    const thinkingBotIds = Array.from(
                      new Set(botRouterStates.map((item) => item.botId))
                    );
                    if (thinkingBotIds.length === 1) {
                      void abortRun({ botId: thinkingBotIds[0]! });
                    } else {
                      void abortRun();
                    }
                  }}
                  className="h-8 w-8 shrink-0 p-0"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                size="xs"
                pill
                aria-label="发送消息"
                title={
                  isAwaitingInterrupt && !canRunSlashWhileAwaiting
                    ? "请先处理上方的待确认提示后再继续"
                    : sendShortcut === "ctrl_enter"
                      ? "发送消息 (Ctrl+Enter)"
                      : "发送消息 (Enter)"
                }
                disabled={sendDisabled}
                onClick={handleSendButtonClick}
                className="h-8 w-8 shrink-0 p-0 disabled:opacity-35"
              >
                <ArrowUp className="h-4 w-4" />
              </Button>
            )}
          </div>
        </ComposerPrimitive.Root>
      </div>

      {/* Bottom Micro Status Bar */}
      {!isCloudImSession && (
      <div
        className="mt-1.5 flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 px-2 text-[11px] text-fg-muted"
      >
        <div className="mr-auto flex min-w-0 items-center gap-2">
          {!isCloudMode && (
            <WorkspaceFolderPopover
              environment={environment}
              activeSession={activeSession}
              sessions={sessions}
              recentWorkspaceRoots={recentWorkspaceRoots}
              isRunning={isRunning}
              onMountFolder={mountFolder}
              onOpenFolder={handlePickFolder}
              onListGitBranches={listGitBranches}
              onCheckoutGitBranch={checkoutGitBranch}
              onToast={showToast}
              onCloseFocusRestore={() => focusComposerInput()}
            />
          )}

          {showWorktreeToggle && (
            <button
              type="button"
              role="checkbox"
              aria-checked={worktreeChecked}
              aria-label="独立工作区"
              data-testid="composer-worktree-toggle"
              disabled={hasActiveSessionWorktree}
              title={
                hasActiveSessionWorktree && activeSession?.worktree
                  ? activeSession.worktree.branch
                  : undefined
              }
              onClick={() => {
                if (hasActiveSessionWorktree) return;
                setPendingSessionUseWorktree(!pendingSessionUseWorktree);
              }}
              onContextMenu={(e) => {
                if (hasActiveSessionWorktree || !ctxMenu) return;
                ctxMenu.openContextMenu(e, [
                  {
                    id: "toggle-worktree",
                    label: pendingSessionUseWorktree ? "关闭独立工作区" : "开启独立工作区",
                    onSelect: () => setPendingSessionUseWorktree(!pendingSessionUseWorktree)
                  },
                  {
                    id: "worktree-settings",
                    label: "修改独立工作区分支前缀...",
                    onSelect: () => openSettings("worktree")
                  }
                ]);
              }}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px] transition ${
                worktreeChecked ? "text-fg" : "text-fg-secondary"
              } ${
                hasActiveSessionWorktree
                  ? "cursor-default opacity-80"
                  : "cursor-pointer hover:bg-hover hover:text-fg"
              }`}
            >
              <span
                aria-hidden="true"
                className={`flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border-[1.5px] transition-colors text-on-solid ${
                  worktreeChecked
                    ? "border-accent bg-accent"
                    : "border-strong bg-transparent"
                }`}
              >
                {worktreeChecked && <Check className="h-2.5 w-2.5 stroke-[2.75]" />}
              </span>
              <span>独立工作区</span>
            </button>
          )}
        </div>
        {enabledModels.length === 0 ? (
          <Button
            variant="ghost"
            size="xs"
            aria-label="前往设置配置模型"
            onClick={() => openSettings("providers")}
            className="rounded-md px-1.5 py-0.5 font-normal text-accent hover:text-accent"
          >
            前往设置配置模型
          </Button>
        ) : (
          <Select
            variant="ghost"
            hideChevron
            placement="top-start"
            alignWidth="content"
            open={statusMenu === "model"}
            onOpenChange={(next) =>
              setStatusMenu((cur) => (next ? "model" : cur === "model" ? null : cur))
            }
            aria-label="当前模型"
            value={activeModel?.id ?? ""}
            placeholder="选择模型"
            className="px-0 py-0 text-[11px] font-normal hover:bg-transparent"
            groups={modelGroups.map((group) => ({
              label: modelGroups.length > 1 ? group.label : undefined,
              options: group.models.map((m) => ({ value: m.id, label: m.label }))
            }))}
            onValueChange={(id) => void setActiveModel(id)}
          />
        )}

        {activeModel && activeModel.supportsReasoning !== false && (
          <Select
            variant="subtle"
            hideChevron
            placement="top-start"
            alignWidth="content"
            open={statusMenu === "effort"}
            onOpenChange={(next) =>
              setStatusMenu((cur) => (next ? "effort" : cur === "effort" ? null : cur))
            }
            aria-label="会话推理深度"
            data-testid="session-reasoning-select"
            value={sessionEffort ?? ""}
            placeholder={sessionEffort ? formatReasoningEffortLabel(sessionEffort) : "推理强度"}
            disabled={effortOptions.length === 0}
            className="text-[11px] font-normal"
            options={effortOptions.map((effort) => ({
              value: effort,
              label: formatReasoningEffortLabel(effort)
            }))}
            onValueChange={(val) => {
              const override = val === activeModel.reasoningEffort ? null : (val as ReasoningEffort);
              if (override !== (sessionEffortOverride ?? null)) {
                void setSessionReasoningEffort(override);
              }
            }}
          />
        )}

        <PermissionModeMenu
          open={statusMenu === "permission"}
          onOpenChange={(next) =>
            setStatusMenu((cur) => (next ? "permission" : cur === "permission" ? null : cur))
          }
          value={sessionPermissionMode}
          allowedModes={allowedPermissionModes}
          onValueChange={(mode) => void setPermissionMode(mode)}
        />

        <ContextRingGauge
          snapshot={contextSnapshot}
          rightInspectorOpen={rightInspectorOpen && !sideChatOpen}
          onClick={toggleRightInspector}
        />
      </div>
      )}
    </div>
  );
};
