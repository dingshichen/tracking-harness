import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Bot,
  Check,
  ChevronRight,
  Copy,
  Folder,
  GitBranch,
  Globe,
  Layers,
  Loader2,
  Minimize2,
  Monitor,
  MoreHorizontal,
  PanelRightClose,
  Pencil,
  Pin,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import {
  filterCloudAllowedMcpServers,
  isCloudOneClickMcpServer,
  type ContextAssetItem,
  type EnvironmentPreset
} from "@tracking-harness/protocol";
import { DropdownButton } from "../primitives/index.js";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import {
  isAwaitingInterruptStatus,
  isBotOrGroupSession,
  resolveActiveSession,
  resolveRightPaneVisibility,
  resolveSessionControlRole,
  useHarnessStore
} from "../store/useHarnessStore.js";
import {
  contextCategoryBarClass,
  deriveContextMetrics,
  formatCompactTokens,
  formatContextPercent,
  orderContextCategories
} from "../utils/context-metrics.js";
import { buildCompactionManagementPlan } from "../utils/context-compaction-manager.js";
import {
  formatContextCategoryLabel,
  formatPermissionModeLabel
} from "../utils/labels.js";
import { formatMcpWarningDisplay } from "../utils/mcp-warning-format.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";
import { McpCapabilitiesPanel } from "./McpCapabilitiesPanel.js";
import { BackgroundTaskInspectorSection } from "./BackgroundTaskInspectorSection.js";
import { SubagentInspectorSection } from "./SubagentInspectorSection.js";

interface CollapsibleAssetListProps {
  id: string;
  label: string;
  items: ContextAssetItem[];
  expanded: boolean;
  onToggle: () => void;
  emptyHint: React.ReactNode;
  pinnedAssetIds?: ReadonlySet<string>;
  onTogglePinAsset?: (assetKey: string) => void;
}

const CollapsibleAssetList: React.FC<CollapsibleAssetListProps> = ({
  id,
  label,
  items,
  expanded,
  onToggle,
  emptyHint,
  pinnedAssetIds,
  onTogglePinAsset
}) => (
  <div>
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={id}
      onClick={onToggle}
      className="flex w-full items-center justify-between rounded px-1 py-1 hover:bg-hover"
    >
      <span className="flex items-center gap-1 text-fg-secondary">
        <ChevronRight
          className={`h-3 w-3 transition-transform ${expanded ? "rotate-90" : ""}`}
        />
        <span>{label}</span>
      </span>
      <span
        className="font-code rounded px-1.5 py-0.5 text-[10px] bg-hover text-fg"
      >
        {items.length}
      </span>
    </button>
    {expanded && (
      <div
        id={id}
        className="space-y-1 py-1 pl-4 text-[11px] leading-relaxed text-fg-muted"
      >
        {items.length === 0 ? (
          <div>{emptyHint}</div>
        ) : (
          items.map((item) => {
            const assetKey = `${id}:${item.name}`;
            const isPinned = Boolean(pinnedAssetIds?.has(assetKey));
            return (
              <div
                key={item.id}
                className="flex items-center justify-between gap-1.5"
                title={item.source}
              >
                <span className="min-w-0 flex-1 truncate">{item.name}</span>
                <span className="font-code shrink-0">{formatCompactTokens(item.tokens)}</span>
                {onTogglePinAsset && (
                  <button
                    type="button"
                    data-testid={`context-pin-asset-${item.id}`}
                    aria-pressed={isPinned}
                    aria-label={isPinned ? `取消固定 ${item.name}` : `固定 ${item.name}`}
                    title={isPinned ? "已固定（压缩时保留）" : "固定到压缩保留列表"}
                    onClick={() => onTogglePinAsset(assetKey)}
                    className={`shrink-0 rounded p-0.5 transition ${
                      isPinned
                        ? "bg-accent-soft text-accent"
                        : "text-fg-muted hover:bg-hover hover:text-fg"
                    }`}
                  >
                    <Pin className="h-2.5 w-2.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    )}
  </div>
);

function formatPresetRootTail(roots: readonly string[]): string {
  const first = roots.find((r) => Boolean(r && r.trim()));
  if (!first) return "默认";
  const segs = first.replaceAll("\\", "/").split("/").filter(Boolean);
  return segs.slice(-2).join(" · ") || first;
}

function isPresetMatchingCurrent(
  preset: EnvironmentPreset,
  activeRoot: string | undefined,
  permissionMode: string | undefined,
  enabledConnectorIds: ReadonlySet<string>
): boolean {
  const norm = (p: string) => p.replaceAll("\\", "/").replace(/\/+$/, "");
  const presetRoot = preset.workspaceRoots.find((r) => Boolean(r && r.trim()));
  if (presetRoot && norm(activeRoot ?? "") !== norm(presetRoot)) {
    return false;
  }
  if ((permissionMode ?? "auto") !== preset.permissionMode) {
    return false;
  }
  if (preset.connectorIds.length !== enabledConnectorIds.size) {
    return false;
  }
  return preset.connectorIds.every((id) => enabledConnectorIds.has(id));
}

export const RightInspector: React.FC<{
  platformBridge: IPlatformBridge;
  compact?: boolean;
  filesPaneVisible?: boolean;
}> = ({
  platformBridge,
  compact = false,
  filesPaneVisible
}) => {
  const {
    rightInspectorOpen,
    toggleRightInspector,
    setRightInspectorOpen,
    openPanels,
    activeArtifactId,
    activeArtifactFile,
    openArtifact,
    openArtifactFile,
    togglePanel,
    openBrowserPanel,
    environment,
    contextSnapshot,
    compactions,
    compactingSessionId,
    checkpoints,
    pinnedContextMessageIdsBySession,
    pinnedContextAssetIdsBySession,
    pinnedContextToolCallIdsBySession,
    excludedContextToolCallIdsBySession,
    togglePinContextMessage,
    togglePinContextAsset,
    togglePinContextToolCall,
    toggleExcludeContextToolCall,
    restoreBeforeCompaction,
    activeSessionStatus,
    activeSessionSpaceStatus,
    wakingSessionSpace,
    wakeActiveSessionSpace,
    clientId,
    activeSessionControl,
    sessionControlTakenOverBy,
    pendingInterrupt,
    messages,
    subagentRuns,
    backgroundTasks,
    settings,
    sessions,
    activeEphemeralSession,
    activeSessionId,
    pendingSessionPermissionMode,
    authStatus,
    currentUser,
    executionMode,
    workspaces,
    activeWorkspaceId,
    activeOrg,
    compactSession,
    presets,
    activePresetId,
    savePreset,
    renamePreset,
    updatePresetFromCurrent,
    applyPreset,
    deletePreset,
    toggleMcpServer,
    testMcpServer,
    mcpWarnings,
    mcpCapabilitiesByServer,
    loadMcpCapabilities,
    setModalOpen,
    openSettings,
    openWorktreeCleanupModal,
    refreshWorkspaceTree,
    showToast
  } = useHarnessStore();

  const ctxMenu = useOptionalContextMenu();
  const [contextSectionExpanded, setContextSectionExpanded] = useState(false);
  const [compactionManagerExpanded, setCompactionManagerExpanded] = useState(false);
  const [compactionHistoryOpen, setCompactionHistoryOpen] = useState(false);
  const [restoringCompaction, setRestoringCompaction] = useState(false);
  const [connectorsSectionExpanded, setConnectorsSectionExpanded] = useState(false);
  const [retryingMcpId, setRetryingMcpId] = useState<string | null>(null);
  const [expandedMcpCapById, setExpandedMcpCapById] = useState<Record<string, boolean>>({});
  const [mcpExpanded, setMcpExpanded] = useState(false);
  const [memoryExpanded, setMemoryExpanded] = useState(false);
  const [groupRefsExpanded, setGroupRefsExpanded] = useState(true);
  const [skillsExpanded, setSkillsExpanded] = useState(false);
  const [presetsExpanded, setPresetsExpanded] = useState(true);
  const [presetEditorOpen, setPresetEditorOpen] = useState(false);
  const [presetNameDraft, setPresetNameDraft] = useState("");
  const [presetSaving, setPresetSaving] = useState(false);
  const [renamingPresetId, setRenamingPresetId] = useState<string | null>(null);
  const [presetRenameDraft, setPresetRenameDraft] = useState("");
  const [busyPresetId, setBusyPresetId] = useState<string | null>(null);
  const [presetError, setPresetError] = useState<string | null>(null);
  const [presetSavedNotice, setPresetSavedNotice] = useState(false);
  const [confirmSaveOverwriteName, setConfirmSaveOverwriteName] = useState<string | null>(null);
  const [confirmPresetAction, setConfirmPresetAction] = useState<{
    id: string;
    kind: "overwrite" | "delete";
  } | null>(null);
  const [copiedWorktreeField, setCopiedWorktreeField] = useState<"branch" | "path" | "merge" | null>(null);
  const presetInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const savedNoticeTimerRef = useRef<number | null>(null);
  const copyWorktreeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (savedNoticeTimerRef.current !== null) {
        window.clearTimeout(savedNoticeTimerRef.current);
      }
      if (copyWorktreeTimerRef.current !== null) {
        window.clearTimeout(copyWorktreeTimerRef.current);
      }
    };
  }, []);

  const handleCopyWorktreeText = async (
    field: "branch" | "path" | "merge",
    value: string
  ) => {
    const ok = await copyTextToClipboard(value);
    if (!ok) {
      showToast("复制失败，请手动选中复制");
      return;
    }
    setCopiedWorktreeField(field);
    if (copyWorktreeTimerRef.current !== null) {
      window.clearTimeout(copyWorktreeTimerRef.current);
    }
    copyWorktreeTimerRef.current = window.setTimeout(() => {
      setCopiedWorktreeField(null);
      copyWorktreeTimerRef.current = null;
    }, 1500);
    if (field === "merge") {
      showToast("已复制合并命令");
    }
  };

  const rawMcpServers = settings?.mcpServers ?? [];
  const isCloudExecution = executionMode === "cloud";
  const mcpServers = isCloudExecution ? filterCloudAllowedMcpServers(rawMcpServers) : rawMcpServers;
  const showConnectorsSection = !isCloudExecution || mcpServers.length > 0;
  const enabledConnectorIds = useMemo(
    () => new Set(mcpServers.filter((s) => s.enabled).map((s) => s.id)),
    [mcpServers]
  );
  const mcpWarningByServerId = useMemo(() => {
    const serverMap = new Map(mcpServers.map((s) => [s.id, s]));
    const byId = new Map<string, { serverId: string; serverName: string; error: string }>();
    for (const warning of mcpWarnings) {
      const matched = serverMap.get(warning.serverId);
      if (!matched) continue;
      if (isCloudExecution && !isCloudOneClickMcpServer(matched)) continue;
      byId.set(warning.serverId, warning);
    }
    return byId;
  }, [mcpWarnings, mcpServers, isCloudExecution]);
  const failedEnabledConnectorCount = useMemo(() => {
    let count = 0;
    for (const id of enabledConnectorIds) {
      if (mcpWarningByServerId.has(id)) count += 1;
    }
    return count;
  }, [enabledConnectorIds, mcpWarningByServerId]);
  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const isImSession = isBotOrGroupSession(activeSession);
  const activePermissionMode =
    activeSession?.permissionMode ??
    pendingSessionPermissionMode ??
    settings?.permissionMode ??
    "auto";

  const sessionKeyForContext = activeSessionId ?? "__draft__";
  const pinnedMessageIds =
    pinnedContextMessageIdsBySession[sessionKeyForContext] ?? [];
  const pinnedAssetIds =
    pinnedContextAssetIdsBySession[sessionKeyForContext] ?? [];
  const pinnedToolCallIds =
    pinnedContextToolCallIdsBySession[sessionKeyForContext] ?? [];
  const excludedToolCallIds =
    excludedContextToolCallIdsBySession[sessionKeyForContext] ?? [];
  const pinnedAssetSet = useMemo(() => new Set(pinnedAssetIds), [pinnedAssetIds]);
  const compactionPlan = useMemo(
    () =>
      buildCompactionManagementPlan({
        messages,
        contextSnapshot,
        pinnedMessageIds,
        excludedToolCallIds,
        pinnedToolCallIds
      }),
    [contextSnapshot, excludedToolCallIds, messages, pinnedMessageIds, pinnedToolCallIds]
  );

  // 紧凑屏覆盖抽屉态支持 Esc 收起；模态弹窗打开或浮层已消费 Esc 时跳过
  useEffect(() => {
    if (!compact || !rightInspectorOpen || isImSession) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[data-modal-backdrop="true"]')) return;
      if (e.key === "Escape") {
        setRightInspectorOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [compact, isImSession, rightInspectorOpen, setRightInspectorOpen]);

  if (!rightInspectorOpen || isImSession) return null;

  const rootSegments = (environment?.activeRoot ?? "")
    .replaceAll("\\", "/")
    .split("/")
    .filter(Boolean)
    .slice(-2)
    .join(" · ");

  const isCloudMode =
    executionMode === "cloud" &&
    (authStatus === "authenticated" || Boolean(currentUser));
  const isCloudSandbox = environment?.mode === "sandbox" || isCloudMode;
  const rawHostLabel = environment?.hostLabel?.trim() ?? "";
  const hostDisplayLabel = isCloudSandbox
    ? !rawHostLabel ||
      rawHostLabel === "This computer" ||
      rawHostLabel === "本机" ||
      /super-?agent/i.test(rawHostLabel) ||
      /^Cloud Sandbox(?:\s*\(|$)/i.test(rawHostLabel)
      ? "云端沙箱"
      : rawHostLabel
    : !rawHostLabel || rawHostLabel === "This computer"
      ? "本机"
      : rawHostLabel;
  const hasActiveSession = Boolean(activeSessionId || activeEphemeralSession);
  const isDormantCloudSpace = Boolean(
    isCloudSandbox &&
      activeSessionId &&
      !isImSession &&
      activeSessionSpaceStatus === "stopped"
  );
  const hostDisplayTitle = isCloudSandbox
    ? [hostDisplayLabel, hasActiveSession ? environment?.sandboxId : undefined]
        .filter(Boolean)
        .join(" · ")
    : environment?.platform
      ? `${hostDisplayLabel} · ${environment.platform}`
      : hostDisplayLabel;
  const workspaceDisplayLabel = rootSegments || "未挂载工作目录";
  const workspaceDisplayTitle = environment?.activeRoot;
  const defaultPresetName = isCloudSandbox ? "云端会话" : rootSegments || "默认工作区";
  const controlRole = resolveSessionControlRole({
    clientId,
    activeSessionStatus,
    activeSessionControl,
    sessionControlTakenOverBy
  });
  const executionLocationNodeLabel = isCloudSandbox ? "云端沙箱" : "本地守护进程";
  const controlStatusText =
    controlRole === "taken_over"
      ? "已在其他设备被接管"
      : controlRole === "observer"
        ? "正在其他设备运行"
        : null;
  const controlStatusTitle =
    controlRole === "taken_over"
      ? `由 ${sessionControlTakenOverBy?.deviceLabel || "其他设备"} 接管`
      : controlRole === "observer"
        ? `正由 ${activeSessionControl?.controllerDeviceLabel || "其他设备"} 运行`
        : undefined;
  const controlDetailText = controlStatusTitle
    ? `${executionLocationNodeLabel} · ${controlStatusTitle}`
    : executionLocationNodeLabel;

  const openPresetEditor = () => {
    setPresetError(null);
    setRenamingPresetId(null);
    setPresetNameDraft(defaultPresetName);
    setPresetEditorOpen(true);
    window.requestAnimationFrame(() => {
      presetInputRef.current?.focus();
      presetInputRef.current?.select();
    });
  };

  const handleConfirmSavePreset = async (e?: React.FormEvent, allowOverwrite = false) => {
    e?.preventDefault();
    if (presetSaving) return;
    const targetName = presetNameDraft.trim() || defaultPresetName;
    if (
      !allowOverwrite &&
      presets.some((p) => p.name.trim() === targetName)
    ) {
      setConfirmSaveOverwriteName(targetName);
      return;
    }
    setConfirmSaveOverwriteName(null);
    setPresetSaving(true);
    setPresetError(null);
    try {
      await savePreset(targetName);
      setPresetEditorOpen(false);
      setPresetsExpanded(true);
      setPresetSavedNotice(true);
      if (savedNoticeTimerRef.current !== null) {
        window.clearTimeout(savedNoticeTimerRef.current);
      }
      savedNoticeTimerRef.current = window.setTimeout(() => {
        setPresetSavedNotice(false);
      }, 1800);
    } catch (error) {
      setPresetError(error instanceof Error ? error.message : String(error));
    } finally {
      setPresetSaving(false);
    }
  };

  const handleApplyPreset = async (presetId: string) => {
    if (busyPresetId !== null) return;
    setBusyPresetId(presetId);
    setPresetError(null);
    try {
      await applyPreset(presetId, { silentToast: true });
    } catch (error) {
      setPresetError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyPresetId(null);
    }
  };

  const handleDeletePreset = async (presetId: string) => {
    if (busyPresetId !== null) return;
    setBusyPresetId(presetId);
    setPresetError(null);
    try {
      await deletePreset(presetId, { silentToast: true });
      if (renamingPresetId === presetId) {
        setRenamingPresetId(null);
      }
    } catch (error) {
      setPresetError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyPresetId(null);
    }
  };

  const openRenamePreset = (preset: EnvironmentPreset) => {
    setPresetError(null);
    setPresetEditorOpen(false);
    setRenamingPresetId(preset.id);
    setPresetRenameDraft(preset.name);
    window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  };

  const handleConfirmRenamePreset = async (e: React.FormEvent, presetId: string) => {
    e.preventDefault();
    if (busyPresetId !== null) return;
    setBusyPresetId(presetId);
    setPresetError(null);
    try {
      await renamePreset(presetId, presetRenameDraft);
      setRenamingPresetId(null);
    } catch (error) {
      setPresetError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyPresetId(null);
    }
  };

  const handleOverwritePreset = async (presetId: string) => {
    if (busyPresetId !== null) return;
    setBusyPresetId(presetId);
    setPresetError(null);
    try {
      await updatePresetFromCurrent(presetId);
      setPresetsExpanded(true);
    } catch (error) {
      setPresetError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyPresetId(null);
    }
  };

  const categories = contextSnapshot?.categories ?? [];
  const metrics = deriveContextMetrics(contextSnapshot);
  const messageCategoryTokens =
    categories.find((c) => c.key === "messages")?.tokens ?? 0;
  const hasCompactableHistory = messages.length > 0 || messageCategoryTokens > 0;
  const isCompacting = Boolean(activeSessionId && compactingSessionId === activeSessionId);
  const isRunningOrAwaiting =
    activeSessionStatus === "running" ||
    Boolean(pendingInterrupt) ||
    isAwaitingInterruptStatus(activeSessionStatus);
  const compactDisabled =
    !activeSessionId || isCompacting || isRunningOrAwaiting || !hasCompactableHistory;
  const thresholdRatio =
    contextSnapshot?.autocompactThresholdRatio ??
    settings?.autocompactThresholdRatio ??
    0.82;
  const thresholdPct = Math.round(thresholdRatio * 100);
  const lastCompaction =
    compactions.length > 0 ? compactions[compactions.length - 1] : null;
  const canRestoreCompaction = Boolean(
    lastCompaction &&
      !isRunningOrAwaiting &&
      (lastCompaction.beforeCheckpointId || checkpoints.length > 0)
  );
  const orderedCategories = orderContextCategories(categories);
  const barSegments = orderedCategories.filter(
    (c) => c.key !== "free_space" && c.tokens > 0
  );

  const {
    showTerminal: terminalActive,
    showDiff: diffActive,
    showBrowser: browserActive,
    showTrace: traceActive,
    showSubagent: subagentActive,
    showBackground: backgroundActive,
    showFiles: filesActive
  } = resolveRightPaneVisibility(openPanels, activeArtifactId, { activeArtifactFile });
  const effectiveFilesActive = filesActive && (filesPaneVisible ?? true);
  const hasRunningSubagent = subagentRuns.some((run) => run.status === "running");
  const hasRunningBackgroundTask = backgroundTasks.some((task) => task.status === "running");
  const isTakeoverAwaiting =
    pendingInterrupt?.kind === "takeover" || activeSessionStatus === "awaiting_takeover";

  const secondaryPanelCount =
    (subagentRuns.length > 0 ? 1 : 0) + (backgroundTasks.length > 0 ? 1 : 0);
  const secondaryPanelHasActive =
    subagentActive || backgroundActive || traceActive || hasRunningSubagent || hasRunningBackgroundTask;

  const panelQuickBar = (
    <div className="flex items-center gap-0.5">
      <button
        type="button"
        title="打开/关闭终端 (Ctrl+`)"
        aria-label="打开/关闭终端"
        aria-pressed={terminalActive}
        onClick={() => togglePanel("terminal")}
        className={`rounded-lg p-1.5 transition hover:bg-hover ${terminalActive ? "bg-active" : "bg-transparent"} ${terminalActive ? "text-fg" : "text-fg-secondary"}`}
      >
        <Terminal className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title="打开/关闭 Diff 审查"
        aria-label="打开/关闭 Diff 审查"
        aria-pressed={diffActive}
        onClick={() => togglePanel("diff")}
        className={`rounded-lg px-1.5 py-1 font-code text-xs font-medium transition hover:bg-hover ${diffActive ? "bg-active" : "bg-transparent"} ${diffActive ? "text-fg" : "text-fg-secondary"}`}
      >
        <span aria-hidden="true">±</span>
      </button>
      {!(executionMode === "cloud" && isBotOrGroupSession(activeSession)) && (
        <button
          type="button"
          title="打开/关闭内置浏览器 / noVNC"
          aria-label="打开/关闭内置浏览器"
          aria-pressed={browserActive}
          onClick={() => togglePanel("browser")}
          className={`relative rounded-lg p-1.5 transition hover:bg-hover ${browserActive ? "bg-active" : "bg-transparent"} ${
            isTakeoverAwaiting
              ? "text-accent"
              : browserActive
                ? "text-fg"
                : "text-fg-secondary"
          }`}
        >
          <Globe className="h-3.5 w-3.5" />
          {isTakeoverAwaiting && (
            <span
              aria-hidden="true"
              className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-accent"
            />
          )}
        </button>
      )}
      <button
        type="button"
        title="打开/关闭文件浏览"
        aria-label="打开/关闭文件浏览"
        aria-pressed={effectiveFilesActive}
        onClick={() => {
          if (filesActive && filesPaneVisible === false) {
            if (activeArtifactId) {
              openArtifact(null);
            } else if (activeArtifactFile) {
              openArtifactFile(null);
            } else if (diffActive) {
              togglePanel("diff");
            } else if (browserActive) {
              togglePanel("browser");
            } else if (traceActive) {
              togglePanel("trace");
            } else if (subagentActive) {
              togglePanel("subagent");
            } else if (backgroundActive) {
              togglePanel("background");
            } else {
              togglePanel("files");
              showToast("当前窗口较窄，请适当拉宽窗口后查看文件树");
            }
            return;
          }
          togglePanel("files");
        }}
        className={`rounded-lg p-1.5 transition hover:bg-hover ${effectiveFilesActive ? "bg-active" : "bg-transparent"} ${effectiveFilesActive ? "text-fg" : "text-fg-secondary"}`}
      >
        <Folder className="h-3.5 w-3.5" />
      </button>
      <DropdownButton
        variant="ghost"
        size="xs"
        hideChevron
        placement="bottom-end"
        active={secondaryPanelHasActive}
        aria-label="更多面板"
        data-testid="inspector-more-panels-btn"
        icon={
          <span className="relative inline-flex items-center">
            <MoreHorizontal className="h-3.5 w-3.5" />
            {(hasRunningSubagent || hasRunningBackgroundTask) && (
              <span
                aria-hidden="true"
                className="absolute -right-1 -top-1 h-1.5 w-1.5 rounded-full bg-accent"
              />
            )}
          </span>
        }
        label={secondaryPanelCount > 0 ? String(secondaryPanelCount) : ""}
        groups={[
          {
            items: [
              {
                id: "subagent",
                label: `子代理工作过程${subagentRuns.length > 0 ? `（${subagentRuns.length}）` : ""}`,
                icon: <Bot className="h-3.5 w-3.5" />,
                selected: subagentActive,
                onSelect: () => togglePanel("subagent")
              },
              {
                id: "background",
                label: `后台任务${backgroundTasks.length > 0 ? `（${backgroundTasks.length}）` : ""}`,
                icon: <Layers className="h-3.5 w-3.5" />,
                selected: backgroundActive,
                onSelect: () => togglePanel("background")
              },
              {
                id: "trace",
                label: "执行分析",
                icon: <Activity className="h-3.5 w-3.5" />,
                selected: traceActive,
                onSelect: () => togglePanel("trace")
              }
            ]
          }
        ]}
      />
    </div>
  );

  return (
    <aside
      aria-label="右侧检查器"
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        ctxMenu.openContextMenu(e, [
          {
            id: "ri-save-preset",
            label: "保存当前环境预设",
            onSelect: openPresetEditor
          },
          {
            id: "ri-refresh-tree",
            label: "刷新工作区文件树",
            onSelect: () => {
              void refreshWorkspaceTree();
              showToast("已刷新工作区文件树");
            }
          },
          {
            id: "ri-open-settings",
            label: "打开全局设置",
            onSelect: () => setModalOpen("settings", true)
          },
          { id: "ri-div-1", type: "divider" },
          {
            id: "ri-collapse",
            label: "收起右侧检查器",
            onSelect: toggleRightInspector
          }
        ]);
      }}
      className="flex h-full w-[308px] shrink-0 flex-col select-none bg-sidebar border-l border-subtle"
    >
      {/* 1. Top Panel Quick-Toggles & OS Window Controls */}
      {platformBridge.isDesktop ? (
        <div className="shrink-0 border-b border-subtle">
          <div
            data-tauri-drag-region
            className="flex h-7 items-center justify-end gap-1 px-2"
          >
            <button
              type="button"
              title="收起右侧检查器"
              aria-label="收起右侧检查器"
              onClick={toggleRightInspector}
              className="rounded-md p-1 transition hover:bg-hover text-fg-secondary"
            >
              <PanelRightClose className="h-3.5 w-3.5" />
            </button>
            <DesktopWindowControls
              platformBridge={platformBridge}
              className="ml-2 border-l border-strong pl-2"
            />
          </div>
          <div className="flex h-9 items-center justify-between px-2.5">
            {panelQuickBar}
          </div>
        </div>
      ) : (
        <div
          data-tauri-drag-region
          className="flex h-11 shrink-0 items-center justify-between px-2.5"
        >
          <button
            type="button"
            title="收起右侧检查器"
            aria-label="收起右侧检查器"
            onClick={toggleRightInspector}
            className="rounded-lg p-1.5 transition hover:bg-hover text-fg-secondary"
          >
            <PanelRightClose className="h-4 w-4" />
          </button>
          {panelQuickBar}
        </div>
      )}

      <div className="slim-scroll flex-1 space-y-5 overflow-y-auto px-4 py-3 text-xs">
        {/* 2. Environment Section */}
        <section aria-label="运行环境">
          <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">
            运行环境
          </h3>
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                data-testid="environment-host-label"
                className="truncate font-medium text-fg"
                title={hostDisplayTitle}
              >
                {hostDisplayLabel}
              </span>
              {isDormantCloudSpace && (
                <span
                  data-testid="environment-sandbox-dormant-badge"
                  className="shrink-0 rounded-full border border-subtle bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg-secondary"
                >
                  已休眠
                </span>
              )}
            </div>
            {isDormantCloudSpace && (
              <button
                type="button"
                data-testid="environment-wake-sandbox-btn"
                disabled={wakingSessionSpace}
                onClick={() => void wakeActiveSessionSpace()}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-subtle bg-elevated px-2 py-0.5 text-[11px] font-medium text-fg transition hover:bg-hover disabled:opacity-60"
              >
                {wakingSessionSpace ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    <span>唤醒中</span>
                  </>
                ) : (
                  <>
                    <Play className="h-2.5 w-2.5" aria-hidden="true" />
                    <span>唤醒</span>
                  </>
                )}
              </button>
            )}
            {!isCloudSandbox && (
              <button
                type="button"
                aria-label={presetEditorOpen ? "取消" : "保存"}
                title={presetEditorOpen ? "取消保存预设" : "将当前运行环境保存为预设"}
                onClick={() => {
                  if (presetEditorOpen) {
                    setPresetEditorOpen(false);
                    setPresetError(null);
                  } else {
                    openPresetEditor();
                  }
                }}
                className={`shrink-0 underline decoration-dotted underline-offset-2 transition hover:opacity-80 ${presetSavedNotice ? "text-accent" : "text-fg-secondary"}`}
              >
                {presetEditorOpen ? "取消" : presetSavedNotice ? "已保存" : "保存"}
              </button>
            )}
          </div>
          {!isCloudSandbox && !activeSession?.worktree && (
            <div
              data-testid="environment-workspace-label"
              className="mt-1.5 truncate text-fg-secondary"
              title={workspaceDisplayTitle}
            >
              {workspaceDisplayLabel}
            </div>
          )}
          {environment?.gitBranch && !activeSession?.worktree && (
            <div
              data-testid="environment-git-summary"
              className="mt-1 flex min-w-0 items-center gap-1.5 font-code text-[11px] text-fg-muted"
            >
              <span
                data-testid="environment-git-branch"
                className="min-w-0 truncate"
                title={`git:${environment.gitBranch}`}
              >
                git:{environment.gitBranch}
              </span>
              {typeof environment.gitDirtyCount === "number" && environment.gitDirtyCount > 0 && (
                <span
                  data-testid="environment-git-dirty-count"
                  className="shrink-0 whitespace-nowrap text-accent"
                >
                  {`(${environment.gitDirtyCount} 项变更)`}
                </span>
              )}
            </div>
          )}

          {!isCloudSandbox ? (
            <div
              data-testid="environment-execution-location"
              className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-fg-muted"
            >
              <span className="flex min-w-0 items-center gap-1.5 truncate" title={controlDetailText}>
                <Monitor className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{controlDetailText}</span>
              </span>
              {controlStatusText && (
                <span
                  data-testid="environment-control-holder"
                  title={controlStatusTitle}
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    controlRole === "taken_over"
                      ? "bg-status-warn-bg text-status-warn-fg"
                      : "bg-status-accent-bg text-status-accent-fg"
                  }`}
                >
                  {controlStatusText}
                </span>
              )}
            </div>
          ) : (
            controlStatusText && (
              <div
                data-testid="environment-execution-location"
                className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-subtle bg-elevated px-2.5 py-2 text-[11px]"
              >
                <span className="text-fg-muted">控制状态</span>
                <span
                  data-testid="environment-control-holder"
                  title={controlStatusTitle}
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    controlRole === "taken_over"
                      ? "bg-status-warn-bg text-status-warn-fg"
                      : "bg-status-accent-bg text-status-accent-fg"
                  }`}
                >
                  {controlStatusText}
                </span>
              </div>
            )
          )}

          {activeSession?.worktree && (
            <div
              data-testid="environment-worktree-card"
              className="mt-2.5 rounded-xl p-2.5 bg-elevated border border-strong"
            >
              <div className="flex items-center justify-between gap-2">
                <div
                  className="flex items-center gap-1.5 text-[11.5px] font-medium text-fg"
                >
                  <GitBranch className="h-3.5 w-3.5 shrink-0 text-accent" />
                  <span>独立 Git Worktree</span>
                </div>
                <span
                  className={`shrink-0 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] ${(environment?.gitDirtyCount ?? 0) > 0 ? "bg-accent-soft" : "bg-hover"} ${(environment?.gitDirtyCount ?? 0) > 0 ? "text-accent" : "text-fg-muted"}`}
                >
                  {(environment?.gitDirtyCount ?? 0) > 0
                    ? `${environment?.gitDirtyCount} 项未提交`
                    : "工作区干净"}
                </span>
              </div>
              <div className="mt-2 space-y-1.5 text-[11px]">
                <div className="flex items-center justify-between gap-1.5">
                  <span
                    data-testid="environment-worktree-branch"
                    className="min-w-0 truncate font-code text-fg"
                    title={activeSession.worktree.branch}
                  >
                    {activeSession.worktree.branch}
                  </span>
                  <button
                    type="button"
                    aria-label="复制 Worktree 分支名"
                    title="复制分支名"
                    onClick={() =>
                      void handleCopyWorktreeText("branch", activeSession.worktree!.branch)
                    }
                    className="shrink-0 rounded p-0.5 transition hover:bg-hover text-fg-secondary"
                  >
                    {copiedWorktreeField === "branch" ? (
                      <Check className="h-3 w-3 text-accent" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </div>
                {activeSession.worktree.baseBranch && (
                  <div className="truncate text-[10.5px] text-fg-muted">
                    基线分支：{activeSession.worktree.baseBranch}
                  </div>
                )}
                <div className="flex items-center justify-between gap-1.5">
                  <span
                    data-testid="environment-worktree-path"
                    className="min-w-0 truncate font-code text-[10.5px] text-fg-secondary"
                    title={activeSession.worktree.path}
                  >
                    {activeSession.worktree.path}
                  </span>
                  <button
                    type="button"
                    aria-label="复制 Worktree 目录路径"
                    title="复制目录路径"
                    onClick={() =>
                      void handleCopyWorktreeText("path", activeSession.worktree!.path)
                    }
                    className="shrink-0 rounded p-0.5 transition hover:bg-hover text-fg-secondary"
                  >
                    {copiedWorktreeField === "path" ? (
                      <Check className="h-3 w-3 text-accent" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </div>
              </div>
              <div className="mt-2 flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="worktree-copy-merge-btn"
                  onClick={() => {
                    const wt = activeSession.worktree!;
                    const cmd = wt.baseBranch
                      ? `git checkout ${wt.baseBranch} && git merge --no-ff ${wt.branch}`
                      : `git merge --no-ff ${wt.branch}`;
                    void handleCopyWorktreeText("merge", cmd);
                  }}
                  className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1 text-[10.5px] transition hover:bg-hover border border-subtle text-fg-secondary"
                >
                  {copiedWorktreeField === "merge" ? (
                    <Check className="h-3 w-3 text-accent" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{copiedWorktreeField === "merge" ? "已复制命令" : "复制合并命令"}</span>
                </button>
                <button
                  type="button"
                  data-testid="worktree-cleanup-trigger-btn"
                  onClick={() => {
                    if (activeSession) {
                      openWorktreeCleanupModal(activeSession, "cleanup");
                    }
                  }}
                  className="inline-flex items-center justify-center gap-1 rounded-lg px-2 py-1 text-[10.5px] transition hover:bg-hover border border-subtle text-fg-secondary"
                >
                  <Trash2 className="h-3 w-3" />
                  <span>安全清理</span>
                </button>
              </div>
            </div>
          )}

          {isTakeoverAwaiting && !browserActive && (
            <div data-testid="inspector-takeover-reopen" className="mt-2">
              <button
                type="button"
                data-testid="inspector-reopen-takeover-btn"
                onClick={() =>
                  openBrowserPanel(
                    pendingInterrupt?.kind === "takeover" && pendingInterrupt.target === "desktop"
                      ? "desktop"
                      : "browser"
                  )
                }
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-accent bg-accent-soft px-2.5 py-1.5 text-[11px] font-medium text-accent transition hover:bg-hover"
              >
                <span>打开接管画面</span>
              </button>
            </div>
          )}

          {!isCloudSandbox && presetEditorOpen && (
            <form
              data-testid="env-preset-save-form"
              onSubmit={(e) => void handleConfirmSavePreset(e)}
              className="mt-2 flex items-center gap-1 rounded-lg p-1.5 bg-elevated border border-strong"
            >
              <input
                ref={presetInputRef}
                type="text"
                aria-label="预设名称"
                placeholder="预设名称"
                value={presetNameDraft}
                disabled={presetSaving}
                onChange={(e) => setPresetNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setPresetEditorOpen(false);
                    setPresetError(null);
                  }
                }}
                className="min-w-0 flex-1 rounded bg-transparent px-1.5 py-0.5 text-[11px] outline-none text-fg"
              />
              <button
                type="submit"
                aria-label="确认保存预设"
                title="确认保存预设"
                disabled={presetSaving}
                className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-on-solid transition disabled:opacity-50 bg-accent"
              >
                <Check className="h-3 w-3" />
                <span>{presetSaving ? "..." : "确认"}</span>
              </button>
              <button
                type="button"
                aria-label="取消保存预设"
                title="取消 (Esc)"
                disabled={presetSaving}
                onClick={() => {
                  setPresetEditorOpen(false);
                  setConfirmSaveOverwriteName(null);
                  setPresetError(null);
                }}
                className="shrink-0 rounded p-1 transition hover:bg-hover disabled:opacity-50 text-fg-muted"
              >
                <X className="h-3 w-3" />
              </button>
            </form>
          )}
          {presetEditorOpen && confirmSaveOverwriteName && (
            <div
              role="alert"
              className="mt-1.5 flex items-center justify-between gap-2 rounded-lg bg-status-warn-bg px-2.5 py-1.5 text-[11px] text-status-warn-fg"
            >
              <span className="min-w-0 truncate">
                已存在同名预设「{confirmSaveOverwriteName}」，是否覆盖？
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  disabled={presetSaving}
                  onClick={() => void handleConfirmSavePreset(undefined, true)}
                  className="rounded bg-accent px-2 py-0.5 font-medium text-on-solid"
                >
                  覆盖
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmSaveOverwriteName(null)}
                  className="rounded border border-subtle bg-elevated px-2 py-0.5 text-fg-secondary"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {!isCloudSandbox && presetError && (
            <div
              role="alert"
              data-testid="env-preset-error"
              className="mt-1.5 rounded-lg px-2 py-1 text-[11px] bg-diff-del-bg text-diff-del-fg"
            >
              {presetError}
            </div>
          )}

          {!isCloudSandbox && presets.length > 0 && (
            <div className="mt-2.5 pt-2 border-t border-subtle">
              <button
                type="button"
                aria-expanded={presetsExpanded}
                aria-controls="environment-presets-list"
                onClick={() => setPresetsExpanded((v) => !v)}
                className="flex w-full items-center justify-between rounded px-1 py-1 hover:bg-hover"
              >
                <span className="flex items-center gap-1 text-fg-secondary">
                  <ChevronRight
                    className={`h-3 w-3 transition-transform ${presetsExpanded ? "rotate-90" : ""}`}
                  />
                  <span>环境预设</span>
                </span>
                <span
                  className="font-code rounded px-1.5 py-0.5 text-[10px] bg-hover text-fg"
                >
                  {presets.length}
                </span>
              </button>
              {presetsExpanded && (
                <div
                  id="environment-presets-list"
                  data-testid="environment-presets-list"
                  className="slim-scroll mt-1 max-h-40 space-y-1 overflow-y-auto pr-0.5"
                >
                  {presets.map((preset) => {
                    const isActive =
                      activePresetId === preset.id ||
                      (!activePresetId &&
                        isPresetMatchingCurrent(
                          preset,
                          environment?.activeRoot,
                          activePermissionMode,
                          enabledConnectorIds
                        ));
                    const isBusy = busyPresetId === preset.id;
                    const isRenaming = renamingPresetId === preset.id;
                    const rootTail = formatPresetRootTail(preset.workspaceRoots);
                    const connectorSummary = isCloudExecution
                      ? preset.connectorIds.length > 0
                        ? ` · ${preset.connectorIds.length} 连接`
                        : ""
                      : ` · ${preset.connectorIds.length} MCP`;
                    const titleText = `${preset.name} · ${formatPermissionModeLabel(preset.permissionMode)}${connectorSummary} · ${preset.workspaceRoots[0] || "默认"}`;
                    const isConfirmingAction = confirmPresetAction?.id === preset.id;

  return (
                      <div
                        key={preset.id}
                        data-testid={`env-preset-item-${preset.id}`}
                        data-preset-active={isActive ? "true" : "false"}
                        className={`flex items-center gap-0.5 rounded-lg px-1.5 py-1 transition border ${isActive ? "bg-active" : "bg-elevated"} ${isActive ? "border-strong" : "border-subtle"}`}
                      >
                        {isRenaming ? (
                          <form
                            data-testid={`env-preset-rename-form-${preset.id}`}
                            onSubmit={(e) => void handleConfirmRenamePreset(e, preset.id)}
                            className="flex w-full items-center gap-1"
                          >
                            <input
                              ref={renameInputRef}
                              type="text"
                              aria-label="重命名预设输入框"
                              placeholder="预设名称"
                              value={presetRenameDraft}
                              disabled={isBusy}
                              onChange={(e) => setPresetRenameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setRenamingPresetId(null);
                                  setPresetError(null);
                                }
                              }}
                              className="min-w-0 flex-1 rounded bg-transparent px-1.5 py-0.5 text-[11px] outline-none text-fg border border-accent"
                            />
                            <button
                              type="submit"
                              aria-label="确认重命名预设"
                              title="确认重命名"
                              disabled={isBusy}
                              className="shrink-0 rounded p-1 text-on-solid transition disabled:opacity-50 bg-accent"
                            >
                              <Check className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              aria-label="取消重命名预设"
                              title="取消 (Esc)"
                              disabled={isBusy}
                              onClick={() => {
                                setRenamingPresetId(null);
                                setPresetError(null);
                              }}
                              className="shrink-0 rounded p-1 transition hover:bg-hover disabled:opacity-50 text-fg-muted"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </form>
                        ) : (
                          <>
                            <button
                              type="button"
                              aria-label={`应用预设 ${preset.name}`}
                              aria-pressed={isActive}
                              title={titleText}
                              disabled={busyPresetId !== null}
                              onClick={() => void handleApplyPreset(preset.id)}
                              className="min-w-0 flex-1 rounded px-1 py-0.5 text-left transition hover:bg-hover disabled:opacity-60"
                            >
                              <div className="flex items-center justify-between gap-1.5">
                                <span className="truncate font-medium text-fg">
                                  {preset.name}
                                </span>
                                {isBusy ? (
                                  <span className="shrink-0 text-[10px] text-fg-muted">
                                    应用中...
                                  </span>
                                ) : isActive ? (
                                  <span
                                    className="shrink-0 rounded px-1 py-0.5 text-[10px] font-medium bg-accent-soft text-accent"
                                  >
                                    当前使用
                                  </span>
                                ) : null}
                              </div>
                              <div
                                className="mt-0.5 flex items-center gap-1.5 truncate text-[10px] text-fg-muted"
                              >
                                <span className="font-code shrink-0">{formatPermissionModeLabel(preset.permissionMode)}</span>
                                {(!isCloudExecution || preset.connectorIds.length > 0) && (
                                  <>
                                    <span>·</span>
                                    <span className="font-code shrink-0">
                                      {preset.connectorIds.length} {isCloudExecution ? "连接" : "MCP"}
                                    </span>
                                  </>
                                )}
                                <span>·</span>
                                <span className="truncate">{rootTail}</span>
                              </div>
                            </button>
                            {isConfirmingAction ? (
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  disabled={busyPresetId !== null}
                                  onClick={() => {
                                    const kind = confirmPresetAction!.kind;
                                    setConfirmPresetAction(null);
                                    if (kind === "delete") {
                                      void handleDeletePreset(preset.id);
                                    } else {
                                      void handleOverwritePreset(preset.id);
                                    }
                                  }}
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium text-on-solid ${
                                    confirmPresetAction!.kind === "delete" ? "bg-danger" : "bg-accent"
                                  }`}
                                >
                                  {confirmPresetAction!.kind === "delete" ? "确认删除" : "确认覆盖"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmPresetAction(null)}
                                  className="rounded border border-subtle bg-elevated px-1.5 py-0.5 text-[10px] text-fg-secondary"
                                >
                                  取消
                                </button>
                              </div>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  aria-label={`更新预设 ${preset.name}`}
                                  title={`用当前环境覆盖预设 ${preset.name}`}
                                  disabled={busyPresetId !== null}
                                  onClick={() =>
                                    setConfirmPresetAction({ id: preset.id, kind: "overwrite" })
                                  }
                                  className="shrink-0 rounded p-1 transition hover:bg-hover disabled:opacity-50 text-fg-muted"
                                >
                                  <RefreshCw className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  aria-label={`重命名预设 ${preset.name}`}
                                  title={`重命名预设 ${preset.name}`}
                                  disabled={busyPresetId !== null}
                                  onClick={() => openRenamePreset(preset)}
                                  className="shrink-0 rounded p-1 transition hover:bg-hover disabled:opacity-50 text-fg-muted"
                                >
                                  <Pencil className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  aria-label={`删除预设 ${preset.name}`}
                                  title={`删除预设 ${preset.name}`}
                                  disabled={busyPresetId !== null}
                                  onClick={() =>
                                    setConfirmPresetAction({ id: preset.id, kind: "delete" })
                                  }
                                  className="shrink-0 rounded p-1 transition hover:bg-hover disabled:opacity-50 text-fg-muted"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        {/* 2.5 Subagents & Background Tasks Monitor (Progressive Disclosure) */}
        <SubagentInspectorSection compact={compact} />
        <BackgroundTaskInspectorSection compact={compact} />

        {/* 3. Whitebox Context Window Monitor */}
        <section aria-label="上下文预算监控" className="pt-3 border-t border-subtle">
          <h3 className="m-0">
            <button
              type="button"
              data-testid="inspector-context-toggle"
              aria-expanded={contextSectionExpanded}
              aria-controls="inspector-context-panel"
              title={contextSectionExpanded ? "收起上下文板块" : "展开上下文板块"}
              onClick={() => setContextSectionExpanded((v) => !v)}
              className="flex w-full items-center justify-between gap-2 rounded-md px-1 py-1 text-left transition hover:bg-hover"
            >
              <span className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">
                <ChevronRight
                  className={`h-3 w-3 shrink-0 transition-transform ${contextSectionExpanded ? "rotate-90" : ""}`}
                  aria-hidden="true"
                />
                <span>上下文</span>
              </span>
              <span className="font-code text-[11px] font-normal text-fg-secondary">
                <span
                  data-testid="context-allocated-summary"
                  className="font-semibold text-fg"
                >
                  已分配 {formatContextPercent(metrics.allocatedPercent, metrics.allocatedTokens)}
                </span>{" "}
                · {formatCompactTokens(metrics.allocatedTokens)} / {formatCompactTokens(metrics.totalTokens)}
              </span>
            </button>
          </h3>

          {contextSectionExpanded && (
            <div id="inspector-context-panel" data-testid="inspector-context-panel" className="mt-2">

          <div
            data-testid="context-sub-summary"
            className="font-code mb-2 flex items-center justify-between text-[10.5px] text-fg-secondary"
          >
            <span>
              已用 {formatCompactTokens(metrics.usedTokens)} (
              {formatContextPercent(metrics.usedPercent, metrics.usedTokens)})
            </span>
            <span>
              预留 {formatCompactTokens(metrics.reservedTokens)} (
              {formatContextPercent(metrics.reservedPercent, metrics.reservedTokens)})
            </span>
          </div>

          <div className="mb-2 flex items-center justify-between gap-2 text-[10.5px]">
            <button
              type="button"
              data-testid="context-threshold-link"
              onClick={() => openSettings("compaction")}
              title="压缩设置"
              className="font-code inline-flex min-w-0 items-center gap-1 truncate rounded px-1 py-0.5 transition hover:bg-hover text-fg-muted"
            >
              <span className="truncate">自动压缩阈值 {thresholdPct}%</span>
            </button>
            <button
              type="button"
              data-testid="compact-context-btn"
              aria-label="立即压缩上下文"
              title={
                !hasCompactableHistory
                  ? "暂无可压缩的历史消息"
                  : isRunningOrAwaiting
                    ? "请先等待当前回合结束或处理待决交互"
                    : "立即将历史对话压缩为摘要（或输入 /compact [保留焦点]）"
              }
              disabled={compactDisabled}
              onClick={() => void compactSession()}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45 bg-elevated border border-subtle text-fg"
            >
              {isCompacting ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : (
                <Minimize2 className="h-3 w-3" aria-hidden="true" />
              )}
              <span>{isCompacting ? "压缩中..." : "立即压缩"}</span>
            </button>
          </div>

          {lastCompaction && (
            <div
              data-testid="right-inspector-compaction-receipt"
              className="mb-2 space-y-1.5 rounded-lg border border-subtle bg-accent-soft p-2 text-[10.5px] text-accent"
              title={lastCompaction.focus ? `保留焦点：${lastCompaction.focus}` : undefined}
            >
              <div className="font-code truncate font-medium">
                最近压缩 ({lastCompaction.trigger === "auto" ? "自动" : "手动"}):{" "}
                {formatCompactTokens(lastCompaction.beforeTokens)} →{" "}
                {formatCompactTokens(lastCompaction.afterTokens)}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-testid="compaction-view-summary-btn"
                  aria-expanded={compactionHistoryOpen}
                  onClick={() => setCompactionHistoryOpen((v) => !v)}
                  className="rounded border border-subtle bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg transition hover:bg-hover"
                >
                  {compactionHistoryOpen ? "收起压缩前摘要" : "查看压缩前摘要"}
                </button>
                {canRestoreCompaction && (
                  <button
                    type="button"
                    data-testid="compaction-restore-btn"
                    disabled={restoringCompaction}
                    onClick={() => {
                      setRestoringCompaction(true);
                      void restoreBeforeCompaction(lastCompaction.id).finally(() =>
                        setRestoringCompaction(false)
                      );
                    }}
                    className="inline-flex items-center gap-1 rounded border border-subtle bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg transition hover:bg-hover disabled:opacity-50"
                  >
                    <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                    <span>{restoringCompaction ? "恢复中..." : "恢复压缩前"}</span>
                  </button>
                )}
              </div>
              {compactionHistoryOpen && (
                <div
                  data-testid="compaction-pre-summary-panel"
                  className="space-y-1.5 rounded-md border border-subtle bg-elevated p-2 text-[10.5px] text-fg-secondary"
                >
                  {lastCompaction.summaryPreview && (
                    <div>
                      <div className="font-medium text-fg">压缩摘要</div>
                      <p className="mt-0.5 whitespace-pre-wrap break-words leading-relaxed">
                        {lastCompaction.summaryPreview}
                      </p>
                    </div>
                  )}
                  {lastCompaction.preCompactionItems &&
                    lastCompaction.preCompactionItems.length > 0 && (
                      <div>
                        <div className="font-medium text-fg">
                          压缩前归约内容（{lastCompaction.summarizedCount} 条）
                        </div>
                        <div className="mt-1 max-h-32 space-y-1 overflow-y-auto slim-scroll">
                          {lastCompaction.preCompactionItems.map((entry, idx) => (
                            <div
                              key={idx}
                              className="flex items-start justify-between gap-2 rounded bg-sidebar px-1.5 py-1"
                            >
                              <span className="min-w-0 flex-1 truncate">
                                <span className="font-medium text-fg">
                                  {entry.role === "user" ? "用户" : "助手"}：
                                </span>
                                {entry.preview}
                              </span>
                              <span className="font-code shrink-0 text-[10px] text-fg-muted">
                                {formatCompactTokens(entry.tokens)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  {!lastCompaction.summaryPreview &&
                    (!lastCompaction.preCompactionItems ||
                      lastCompaction.preCompactionItems.length === 0) && (
                      <div className="text-fg-muted">
                        已归约 {lastCompaction.summarizedCount} 条历史消息
                        {lastCompaction.focus ? `（保留焦点：${lastCompaction.focus}）` : ""}。
                      </div>
                    )}
                </div>
              )}
            </div>
          )}

          {/* 压缩前候选预览、固定与低价值工具排除管理 */}
          {(compactionPlan.messages.length > 0 || compactionPlan.toolOutputs.length > 0) && (
            <div
              data-testid="context-compaction-manager"
              className="mb-2.5 rounded-lg border border-subtle bg-elevated p-2 text-[11px]"
            >
              <button
                type="button"
                data-testid="context-compaction-manager-toggle"
                aria-expanded={compactionManagerExpanded}
                onClick={() => setCompactionManagerExpanded((v) => !v)}
                className="flex w-full items-center justify-between gap-1 text-left"
              >
                <span className="flex items-center gap-1 font-medium text-fg">
                  <ChevronRight
                    className={`h-3 w-3 shrink-0 transition-transform ${
                      compactionManagerExpanded ? "rotate-90" : ""
                    }`}
                    aria-hidden="true"
                  />
                  <span>压缩内容管理</span>
                </span>
                <span
                  data-testid="context-estimated-freed-tokens"
                  className="font-code shrink-0 text-[10px] text-accent"
                >
                  预计释放 {formatCompactTokens(compactionPlan.estimatedFreedTokens)}
                </span>
              </button>

              <div
                data-testid="context-compaction-budget-impact"
                className="mt-1 flex flex-wrap items-center justify-between gap-1 text-[10px] text-fg-muted"
              >
                <span>
                  候选 {compactionPlan.candidateMessages.length} 条 · 已固定{" "}
                  {compactionPlan.pinnedMessageCount +
                    pinnedAssetIds.length +
                    compactionPlan.pinnedToolCount}{" "}
                  项
                </span>
                {compactionPlan.excludedToolCount > 0 ? (
                  <span data-testid="context-excluded-impact" className="font-code text-accent">
                    排除节省 {formatCompactTokens(compactionPlan.excludedSavedTokens)} → 预计{" "}
                    {formatContextPercent(
                      compactionPlan.projectedUsedPercent,
                      compactionPlan.projectedUsedTokens
                    )}
                  </span>
                ) : (
                  <span className="font-code">
                    压缩后预计 {formatCompactTokens(compactionPlan.projectedUsedTokens)}
                  </span>
                )}
              </div>

              {compactionManagerExpanded && (
                <div className="mt-2 space-y-2 border-t border-subtle pt-2">
                  {compactionPlan.messages.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[10.5px] font-medium text-fg-secondary">
                        候选消息（可固定以跳过压缩）
                      </div>
                      <div
                        data-testid="context-candidate-messages-list"
                        className="slim-scroll max-h-36 space-y-1 overflow-y-auto"
                      >
                        {compactionPlan.messages.map((item) => (
                          <div
                            key={item.messageId}
                            data-testid={`context-candidate-msg-${item.messageId}`}
                            className="flex items-center justify-between gap-1.5 rounded-md bg-sidebar px-1.5 py-1 text-[10.5px]"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1">
                                <span className="shrink-0 font-medium text-fg">
                                  {item.role === "user" ? "用户" : "助手"}
                                </span>
                                <span
                                  className={`shrink-0 rounded px-1 text-[9.5px] ${
                                    item.pinned
                                      ? "bg-accent-soft text-accent"
                                      : item.willCompact
                                        ? "bg-status-warn-bg text-status-warn-fg"
                                        : "bg-status-neutral-bg text-fg-muted"
                                  }`}
                                >
                                  {item.pinned ? "已固定" : item.willCompact ? "待压缩" : "近期保留"}
                                </span>
                              </div>
                              <div className="truncate text-fg-muted">{item.preview}</div>
                            </div>
                            <span className="font-code shrink-0 text-[10px] text-fg-secondary">
                              {formatCompactTokens(item.estimatedTokens)}
                            </span>
                            <button
                              type="button"
                              data-testid={`context-pin-msg-${item.messageId}`}
                              aria-pressed={item.pinned}
                              onClick={() => togglePinContextMessage(item.messageId)}
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] transition ${
                                item.pinned
                                  ? "bg-accent-soft text-accent"
                                  : "bg-elevated text-fg-secondary hover:bg-hover hover:text-fg"
                              }`}
                            >
                              {item.pinned ? "已固定" : "固定"}
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {compactionPlan.toolOutputs.length > 0 && (
                    <div className="space-y-1 border-t border-subtle pt-1.5">
                      <div className="text-[10.5px] font-medium text-fg-secondary">
                        工具结果（可固定重要结果或排除低价值输出）
                      </div>
                      <div
                        data-testid="context-tool-outputs-list"
                        className="slim-scroll max-h-36 space-y-1 overflow-y-auto"
                      >
                        {compactionPlan.toolOutputs.map((tool) => (
                          <div
                            key={tool.toolCallId}
                            data-testid={`context-tool-output-${tool.toolCallId}`}
                            className="space-y-1 rounded-md bg-sidebar px-1.5 py-1 text-[10.5px]"
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="min-w-0 truncate font-code font-medium text-fg">
                                {tool.toolName}
                              </span>
                              <div className="flex shrink-0 items-center gap-1">
                                {tool.isLowValue && !tool.excluded && (
                                  <span className="rounded bg-status-warn-bg px-1 text-[9.5px] text-status-warn-fg">
                                    低价值
                                  </span>
                                )}
                                <span className="font-code text-[10px] text-fg-muted">
                                  {formatCompactTokens(tool.estimatedTokens)}
                                </span>
                              </div>
                            </div>
                            <div className="flex items-center justify-between gap-1">
                              <span className="min-w-0 flex-1 truncate text-[10px] text-fg-muted">
                                {tool.preview}
                              </span>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  data-testid={`context-pin-tool-${tool.toolCallId}`}
                                  aria-pressed={tool.pinned}
                                  onClick={() => togglePinContextToolCall(tool.toolCallId)}
                                  className={`rounded px-1.5 py-0.5 text-[10px] transition ${
                                    tool.pinned
                                      ? "bg-accent-soft text-accent"
                                      : "bg-elevated text-fg-secondary hover:bg-hover hover:text-fg"
                                  }`}
                                >
                                  {tool.pinned ? "已固定" : "固定"}
                                </button>
                                <button
                                  type="button"
                                  data-testid={`context-exclude-tool-${tool.toolCallId}`}
                                  aria-pressed={tool.excluded}
                                  onClick={() => toggleExcludeContextToolCall(tool.toolCallId)}
                                  className={`rounded px-1.5 py-0.5 text-[10px] transition ${
                                    tool.excluded
                                      ? "bg-status-danger-bg text-status-danger-fg"
                                      : "bg-elevated text-fg-secondary hover:bg-hover hover:text-fg"
                                  }`}
                                >
                                  {tool.excluded ? "已排除" : "排除"}
                                </button>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div
            data-testid="context-usage-bar"
            className="mb-3 flex h-1 w-full overflow-hidden rounded-full bg-ctx-track"
          >
            {barSegments.map((cat) => (
              <div
                key={cat.key}
                data-context-segment={cat.key}
                title={`${formatContextCategoryLabel(cat.key, cat.label, { isCloudMode: isCloudExecution })}: ${formatCompactTokens(cat.tokens)} (${formatContextPercent(cat.percent, cat.tokens)})`}
                className={`h-full shrink-0 ${contextCategoryBarClass(cat.key)}`}
                style={{
                  width: `${(cat.tokens / metrics.totalTokens) * 100}%`,
                  minWidth: "2px"
                }}
              />
            ))}
          </div>

          {/* 4-column structured breakdown table */}
          {categories.length > 0 && (
            <div className="space-y-1.5" data-testid="context-breakdown-table">
              {orderedCategories.map((cat) => (
                <div
                  key={cat.key}
                  data-context-row={cat.key}
                  title={
                    isCloudExecution && cat.key === "mcp_tools" && cat.detail
                      ? cat.detail.replace(/MCP\s*工具/g, "连接工具")
                      : cat.detail
                  }
                  className="grid grid-cols-[12px_1fr_auto_auto] items-center gap-2 text-[12px]"
                >
                  <span
                    className={`inline-block h-2.5 w-2.5 rounded-sm ${contextCategoryBarClass(cat.key)}`}
                  />
                  <span
                    className={`${cat.detail
                        ? "truncate underline decoration-dotted decoration-strong underline-offset-2"
                        : "truncate"} text-fg-secondary`}
                  >
                    {formatContextCategoryLabel(cat.key, cat.label, { isCloudMode: isCloudExecution })}
                  </span>
                  <span className="font-code text-right text-[11px] text-fg">
                    {formatCompactTokens(cat.tokens)}
                  </span>
                  <span className="font-code w-12 text-right text-[11px] text-fg-muted">
                    {formatContextPercent(cat.percent, cat.tokens)}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Collapsible Asset Inventories */}
          <div className="mt-3 space-y-1 pt-2 border-t border-subtle">
            {(!isCloudExecution || (contextSnapshot?.mcpToolsList?.length ?? 0) > 0) && (
              <CollapsibleAssetList
                id="context-assets-mcp"
                label={isCloudExecution ? "连接工具" : "MCP 工具"}
                items={contextSnapshot?.mcpToolsList ?? []}
                expanded={mcpExpanded}
                onToggle={() => setMcpExpanded((v) => !v)}
                pinnedAssetIds={pinnedAssetSet}
                onTogglePinAsset={togglePinContextAsset}
                emptyHint={
                  isCloudExecution ? null : (
                    <button
                      type="button"
                      onClick={() => openSettings("mcp")}
                      className="inline-flex items-center gap-1 font-medium underline decoration-dotted underline-offset-2 hover:opacity-80 text-accent"
                    >
                      <span>前往设置配置 MCP</span>
                    </button>
                  )
                }
              />
            )}
            <CollapsibleAssetList
              id="context-assets-memory"
              label="记忆文件与项目规则"
              items={contextSnapshot?.memoryFilesList ?? []}
              expanded={memoryExpanded}
              onToggle={() => setMemoryExpanded((v) => !v)}
              pinnedAssetIds={pinnedAssetSet}
              onTogglePinAsset={togglePinContextAsset}
              emptyHint={
                <button
                  type="button"
                  onClick={() => setModalOpen("customize", true)}
                  className="inline-flex items-center gap-1 font-medium underline decoration-dotted underline-offset-2 hover:opacity-80 text-accent"
                >
                  <span>打开自定义设置</span>
                </button>
              }
            />
            {(contextSnapshot?.groupReferencesList?.length ?? 0) > 0 && (
              <CollapsibleAssetList
                id="context-assets-group-refs"
                label="分组参考资料"
                items={contextSnapshot?.groupReferencesList ?? []}
                expanded={groupRefsExpanded}
                onToggle={() => setGroupRefsExpanded((v) => !v)}
                pinnedAssetIds={pinnedAssetSet}
                onTogglePinAsset={togglePinContextAsset}
                emptyHint={<span>当前分组未关联参考资料</span>}
              />
            )}
            <CollapsibleAssetList
              id="context-assets-skills"
              label="Skills"
              items={contextSnapshot?.skillsList ?? []}
              expanded={skillsExpanded}
              onToggle={() => setSkillsExpanded((v) => !v)}
              pinnedAssetIds={pinnedAssetSet}
              onTogglePinAsset={togglePinContextAsset}
              emptyHint={
                <button
                  type="button"
                  onClick={() => setModalOpen("customize", true)}
                  className="inline-flex items-center gap-1 font-medium underline decoration-dotted underline-offset-2 hover:opacity-80 text-accent"
                >
                  <span>打开自定义设置</span>
                </button>
              }
            />
          </div>
            </div>
          )}
        </section>

        {/* 4. Connectors Section */}
        {showConnectorsSection && (
          <section aria-label={isCloudExecution ? "连接" : "MCP 连接器"} className="pt-3 border-t border-subtle">
            <div className="flex items-center justify-between gap-1">
              <h3 className="m-0 min-w-0 flex-1">
                <button
                  type="button"
                  data-testid="inspector-mcp-toggle"
                  aria-expanded={connectorsSectionExpanded}
                  aria-controls="inspector-mcp-panel"
                  title={
                    connectorsSectionExpanded
                      ? isCloudExecution
                        ? "收起连接板块"
                        : "收起 MCP 连接器板块"
                      : isCloudExecution
                        ? "展开连接板块"
                        : "展开 MCP 连接器板块"
                  }
                  onClick={() => setConnectorsSectionExpanded((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 rounded-md px-1 py-1 text-left transition hover:bg-hover"
                >
                  <span className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">
                    <ChevronRight
                      className={`h-3 w-3 shrink-0 transition-transform ${connectorsSectionExpanded ? "rotate-90" : ""}`}
                      aria-hidden="true"
                    />
                    <span>{isCloudExecution ? "连接" : "MCP 连接器"}</span>
                  </span>
                  {mcpServers.length > 0 && (
                    <span
                      data-testid="inspector-mcp-count"
                      data-warning-count={failedEnabledConnectorCount > 0 ? String(failedEnabledConnectorCount) : undefined}
                      className={`font-code inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-normal ${
                        failedEnabledConnectorCount > 0
                          ? "bg-status-warn-bg text-status-warn-fg font-medium"
                          : "bg-hover text-fg"
                      }`}
                    >
                      {failedEnabledConnectorCount > 0 ? (
                        <>
                          <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                          <span>
                            {`${Math.max(0, enabledConnectorIds.size - failedEnabledConnectorCount)}/${mcpServers.length} · ${failedEnabledConnectorCount} 异常`}
                          </span>
                        </>
                      ) : (
                        `${enabledConnectorIds.size}/${mcpServers.length}`
                      )}
                    </span>
                  )}
                </button>
              </h3>
              <button
                type="button"
                title={isCloudExecution ? "管理连接" : "管理 MCP 连接器"}
                aria-label={isCloudExecution ? "在设置中管理连接" : "在设置中管理 MCP 连接器"}
                onClick={() => openSettings("mcp")}
                className="shrink-0 rounded p-1 transition hover:bg-hover text-fg-muted"
              >
                <Settings className="h-3 w-3" />
              </button>
            </div>
            {connectorsSectionExpanded && (
              <div id="inspector-mcp-panel" data-testid="inspector-mcp-panel" className="mt-2">
                {mcpServers.length === 0 ? (
                  <button
                    type="button"
                    aria-label="在设置中添加 MCP 连接器"
                    onClick={() => openSettings("mcp")}
                    className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium transition hover:bg-hover text-accent border border-subtle bg-elevated"
                  >
                    <Plus className="h-3 w-3" aria-hidden="true" />
                    <span>添加 MCP 连接器</span>
                  </button>
                ) : (
                  <div className="space-y-1.5">
                    {mcpServers.map((srv) => {
                      const isCapExpanded = Boolean(expandedMcpCapById[srv.id]);
                      const runtimeWarning = srv.enabled ? mcpWarningByServerId.get(srv.id) : undefined;
                      const formattedWarning = runtimeWarning
                        ? formatMcpWarningDisplay(runtimeWarning.error)
                        : null;
                      const isRetryingSrv = retryingMcpId === srv.id;
                      return (
                        <div key={srv.id} className="space-y-1">
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              aria-label={`${isCloudExecution ? "切换连接" : "切换连接器"} ${srv.name}`}
                              title={srv.description || srv.name}
                              onClick={() => void toggleMcpServer(srv.id, !srv.enabled)}
                              className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition hover:bg-hover"
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <span
                                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold ${
                                    runtimeWarning
                                      ? "bg-status-warn-bg text-status-warn-fg"
                                      : srv.enabled
                                        ? "bg-accent-soft text-accent"
                                        : "bg-hover text-fg-muted"
                                  }`}
                                >
                                  {runtimeWarning ? (
                                    <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                                  ) : (
                                    srv.name.slice(0, 1).toUpperCase()
                                  )}
                                </span>
                                <span className="truncate text-fg">
                                  {srv.name}
                                </span>
                                {srv.scope === "project" && (
                                  <span className="shrink-0 rounded px-1 py-0.5 text-[9px] bg-elevated text-fg-muted border border-subtle">
                                    项目
                                  </span>
                                )}
                              </div>
                              <span
                                data-testid={`inspector-mcp-status-${srv.id}`}
                                className={`shrink-0 text-[10px] ${
                                  runtimeWarning
                                    ? "font-medium text-status-warn-fg"
                                    : srv.enabled
                                      ? "text-accent"
                                      : "text-fg-muted"
                                }`}
                              >
                                {runtimeWarning ? "连接异常" : srv.enabled ? "已启用" : "关闭"}
                              </span>
                            </button>
                            {srv.enabled && (
                              <button
                                type="button"
                                data-testid={`inspector-mcp-cap-toggle-${srv.id}`}
                                aria-expanded={isCapExpanded}
                                aria-label={`${isCloudExecution ? "查看连接" : "查看连接器"} ${srv.name} 的资源与提示词`}
                                title="资源与提示词"
                                onClick={() => {
                                  const nextOpen = !isCapExpanded;
                                  setExpandedMcpCapById((prev) => ({ ...prev, [srv.id]: nextOpen }));
                                  if (nextOpen && !mcpCapabilitiesByServer[srv.id]) {
                                    void loadMcpCapabilities(srv.id).catch(() => {});
                                  }
                                }}
                                className="shrink-0 rounded p-1 text-fg-muted transition hover:bg-hover hover:text-fg"
                              >
                                <ChevronRight
                                  className={`h-3 w-3 transition-transform ${isCapExpanded ? "rotate-90" : ""}`}
                                />
                              </button>
                            )}
                          </div>
                          {runtimeWarning && formattedWarning && (
                            <div
                              data-testid={`inspector-mcp-warning-${srv.id}`}
                              className="mx-1 flex items-center justify-between gap-2 rounded-lg border border-subtle bg-status-warn-bg px-2 py-1.5 text-[11px] text-status-warn-fg"
                            >
                              <span className="min-w-0 truncate" title={formattedWarning.rawDetail}>
                                {formattedWarning.summary}
                              </span>
                              <button
                                type="button"
                                data-testid={`inspector-mcp-retry-${srv.id}`}
                                disabled={isRetryingSrv}
                                onClick={() => {
                                  setRetryingMcpId(srv.id);
                                  void testMcpServer({ id: srv.id })
                                    .then((res) => {
                                      showToast(
                                        res.ok
                                          ? `「${srv.name}」已恢复连接`
                                          : `「${srv.name}」重试连接失败`
                                      );
                                    })
                                    .catch(() => {
                                      showToast(`「${srv.name}」重试连接失败`);
                                    })
                                    .finally(() => {
                                      setRetryingMcpId((cur) => (cur === srv.id ? null : cur));
                                    });
                                }}
                                className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium bg-elevated text-fg transition hover:bg-hover disabled:opacity-50"
                              >
                                <RefreshCw
                                  className={`h-2.5 w-2.5 ${isRetryingSrv ? "animate-spin" : ""}`}
                                  aria-hidden="true"
                                />
                                <span>{isRetryingSrv ? "重试中" : "重试"}</span>
                              </button>
                            </div>
                          )}
                          {srv.enabled && isCapExpanded && (
                            <McpCapabilitiesPanel
                              server={srv}
                              compact
                              onPromptApplied={() => {
                                if (compact) {
                                  setRightInspectorOpen(false);
                                }
                              }}
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </aside>
  );
};
