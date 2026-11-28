import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  Copy,
  Folder,
  GitBranch,
  Globe,
  Loader2,
  Minimize2,
  MoreHorizontal,
  PanelRightClose,
  Pencil,
  Plus,
  RefreshCw,
  Settings,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import type { ContextAssetItem, EnvironmentPreset } from "@tracking-harness/protocol";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import {
  isAwaitingInterruptStatus,
  resolveActiveSession,
  resolveRightPaneVisibility,
  useHarnessStore
} from "../store/useHarnessStore.js";
import {
  deriveContextMetrics,
  formatCompactTokens,
  formatContextPercent
} from "../utils/context-metrics.js";
import { formatTokenCount, formatUsageSourceLabel } from "../utils/token-usage.js";
import {
  formatContextCategoryLabel,
  formatPermissionModeLabel
} from "../utils/labels.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import { DesktopWindowControls } from "./DesktopWindowControls.js";

interface CollapsibleAssetListProps {
  id: string;
  label: string;
  items: ContextAssetItem[];
  expanded: boolean;
  onToggle: () => void;
  emptyHint: React.ReactNode;
}

const CollapsibleAssetList: React.FC<CollapsibleAssetListProps> = ({
  id,
  label,
  items,
  expanded,
  onToggle,
  emptyHint
}) => (
  <div>
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={id}
      onClick={onToggle}
      className="flex w-full items-center justify-between rounded px-1 py-1 hover:bg-[var(--bg-hover)]"
    >
      <span className="flex items-center gap-1" style={{ color: "var(--text-secondary)" }}>
        <ChevronRight
          className={`h-3 w-3 transition-transform ${expanded ? "rotate-90" : ""}`}
        />
        <span>{label}</span>
      </span>
      <span
        className="font-code rounded px-1.5 py-0.5 text-[10px]"
        style={{ backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }}
      >
        {items.length}
      </span>
    </button>
    {expanded && (
      <div
        id={id}
        className="space-y-1 py-1 pl-4 text-[11px] leading-relaxed"
        style={{ color: "var(--text-muted)" }}
      >
        {items.length === 0 ? (
          <div>{emptyHint}</div>
        ) : (
          items.map((item) => (
            <div key={item.id} className="flex justify-between gap-2" title={item.source}>
              <span className="truncate">{item.name}</span>
              <span className="font-code shrink-0">{formatCompactTokens(item.tokens)}</span>
            </div>
          ))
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
    openArtifact,
    togglePanel,
    environment,
    contextSnapshot,
    compactions,
    compactingSessionId,
    activeSessionStatus,
    pendingInterrupt,
    messages,
    sessionUsage,
    settings,
    sessions,
    activeEphemeralSession,
    activeSessionId,
    pendingSessionPermissionMode,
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
    setModalOpen,
    openSettings,
    openWorktreeCleanupModal,
    refreshWorkspaceTree,
    showToast
  } = useHarnessStore();

  const ctxMenu = useOptionalContextMenu();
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

  const enabledConnectorIds = useMemo(
    () => new Set((settings?.mcpServers ?? []).filter((s) => s.enabled).map((s) => s.id)),
    [settings?.mcpServers]
  );
  const activeSession = resolveActiveSession({
    sessions,
    activeSessionId,
    activeEphemeralSession
  });
  const activePermissionMode =
    activeSession?.permissionMode ??
    pendingSessionPermissionMode ??
    settings?.permissionMode ??
    "auto";

  // 紧凑屏覆盖抽屉态支持 Esc 收起；模态弹窗打开或浮层已消费 Esc 时跳过
  useEffect(() => {
    if (!compact || !rightInspectorOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[data-modal-backdrop="true"]')) return;
      if (e.key === "Escape") {
        setRightInspectorOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [compact, rightInspectorOpen, setRightInspectorOpen]);

  if (!rightInspectorOpen) return null;

  const rootSegments = (environment?.activeRoot ?? "")
    .replaceAll("\\", "/")
    .split("/")
    .filter(Boolean)
    .slice(-2)
    .join(" · ");

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const isDesktopRuntime =
    executionMode === "local-daemon" ||
    platformBridge.runtimeMode === "local-daemon" ||
    (platformBridge.isDesktop && platformBridge.runtimeMode !== "cloud");
  const isCloudSandbox =
    environment?.mode === "sandbox" ||
    (!isDesktopRuntime && executionMode === "cloud");
  const rawHostLabel = environment?.hostLabel?.trim() ?? "";
  const hostDisplayLabel = isCloudSandbox
    ? !rawHostLabel ||
      rawHostLabel === "This computer" ||
      rawHostLabel === "本机" ||
      /^Cloud Sandbox\s*\(/i.test(rawHostLabel)
      ? "云端沙箱"
      : rawHostLabel
    : !rawHostLabel || rawHostLabel === "This computer"
      ? "本机"
      : rawHostLabel;
  const hostDisplayTitle = isCloudSandbox
    ? [hostDisplayLabel, environment?.sandboxId ?? activeWorkspace?.id]
        .filter(Boolean)
        .join(" · ")
    : environment?.platform
      ? `${hostDisplayLabel} · ${environment.platform}`
      : hostDisplayLabel;
  const workspaceDisplayLabel = isCloudSandbox
    ? activeWorkspace?.name?.trim() ||
      activeOrg?.name?.trim() ||
      rootSegments ||
      "云端工作区"
    : rootSegments || "未挂载工作目录";
  const workspaceDisplayTitle = isCloudSandbox
    ? [
        activeWorkspace?.name,
        activeWorkspace?.id ?? environment?.sandboxId,
        environment?.activeRoot
      ]
        .filter(Boolean)
        .join(" · ") || undefined
    : environment?.activeRoot;
  const defaultPresetName =
    isCloudSandbox && activeWorkspace?.name?.trim()
      ? activeWorkspace.name.trim()
      : rootSegments || "默认工作区";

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

  const handleConfirmSavePreset = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (presetSaving) return;
    const targetName = presetNameDraft.trim() || defaultPresetName;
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
      await applyPreset(presetId);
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
      await deletePreset(presetId);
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
  const activeCategories = categories.filter(
    (c) => c.key !== "free_space" && c.key !== "autocompact_buffer" && c.tokens > 0
  );
  const bufferCategory = categories.find(
    (c) => c.key === "autocompact_buffer" && c.tokens > 0
  );
  const allocatedWidthPct =
    metrics.totalTokens > 0
      ? Math.min(
          100,
          Math.max(
            metrics.allocatedTokens > 0 ? 1 : 0,
            (metrics.allocatedTokens / metrics.totalTokens) * 100
          )
        )
      : 0;
  const activeShareInAllocated =
    metrics.allocatedTokens > 0
      ? Math.min(100, (metrics.usedTokens / metrics.allocatedTokens) * 100)
      : 0;

  const {
    showTerminal: terminalActive,
    showDiff: diffActive,
    showBrowser: browserActive,
    showFiles: filesActive
  } = resolveRightPaneVisibility(openPanels, activeArtifactId);
  const effectiveFilesActive = filesActive && (filesPaneVisible ?? true);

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
      className="flex h-full w-[308px] shrink-0 flex-col select-none"
      style={{
        backgroundColor: "var(--bg-sidebar)",
        borderLeft: "1px solid var(--border-subtle)"
      }}
    >
      {/* 1. Top Panel Quick-Toggles & OS Window Controls */}
      <div
        data-tauri-drag-region
        className="flex h-11 shrink-0 items-center justify-between px-2.5"
      >
        <button
          type="button"
          title="收起右侧检查器"
          onClick={toggleRightInspector}
          className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <PanelRightClose className="h-4 w-4" />
        </button>

        {/* 5 Auxiliary Panel Icons: Terminal, Diff, Browser, Files, More */}
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            title="打开/关闭终端 (Ctrl+`)"
            aria-pressed={terminalActive}
            onClick={() => togglePanel("terminal")}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: terminalActive ? "var(--bg-active)" : "transparent",
              color: terminalActive ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            <Terminal className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="打开/关闭 Diff 审查"
            aria-pressed={diffActive}
            onClick={() => togglePanel("diff")}
            className="rounded-lg px-1.5 py-1 font-code text-xs font-medium transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: diffActive ? "var(--bg-active)" : "transparent",
              color: diffActive ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            ±
          </button>
          <button
            type="button"
            title="打开/关闭内置浏览器 / noVNC"
            aria-pressed={browserActive}
            onClick={() => togglePanel("browser")}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: browserActive ? "var(--bg-active)" : "transparent",
              color: browserActive ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            <Globe className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="打开/关闭文件浏览"
            aria-pressed={effectiveFilesActive}
            onClick={() => {
              if (filesActive && filesPaneVisible === false) {
                if (activeArtifactId) {
                  openArtifact(null);
                } else if (diffActive) {
                  togglePanel("diff");
                } else if (browserActive) {
                  togglePanel("browser");
                }
                return;
              }
              togglePanel("files");
            }}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: effectiveFilesActive ? "var(--bg-active)" : "transparent",
              color: effectiveFilesActive ? "var(--text-primary)" : "var(--text-secondary)"
            }}
          >
            <Folder className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="更多选项与设置"
            onClick={() => setModalOpen("settings", true)}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Native frameless window controls for Tauri / Electron */}
        {platformBridge.isDesktop ? (
          <DesktopWindowControls platformBridge={platformBridge} />
        ) : (
          <div className="w-4" />
        )}
      </div>

      <div className="slim-scroll flex-1 space-y-5 overflow-y-auto px-4 py-3 text-xs">
        {/* 2. Environment Section */}
        <section aria-label="运行环境">
          <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
            运行环境
          </h3>
          <div className="flex items-center justify-between gap-2">
            <span
              data-testid="environment-host-label"
              className="truncate font-medium"
              style={{ color: "var(--text-primary)" }}
              title={hostDisplayTitle}
            >
              {hostDisplayLabel}
            </span>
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
              className="shrink-0 underline decoration-dotted underline-offset-2 transition hover:opacity-80"
              style={{ color: presetSavedNotice ? "var(--accent)" : "var(--text-secondary)" }}
            >
              {presetEditorOpen ? "取消" : presetSavedNotice ? "已保存" : "保存"}
            </button>
          </div>
          <div
            data-testid="environment-workspace-label"
            className="mt-1.5 truncate"
            style={{ color: "var(--text-secondary)" }}
            title={workspaceDisplayTitle}
          >
            {workspaceDisplayLabel}
          </div>
          {environment?.gitBranch && (
            <div className="mt-1 flex items-center gap-2 font-code text-[11px]" style={{ color: "var(--text-muted)" }}>
              <span>git:{environment.gitBranch}</span>
              {typeof environment.gitDirtyCount === "number" && environment.gitDirtyCount > 0 && (
                <span style={{ color: "var(--accent)" }}>
                  ({environment.gitDirtyCount} 项变更)
                </span>
              )}
            </div>
          )}

          {activeSession?.worktree && (
            <div
              data-testid="environment-worktree-card"
              className="mt-2.5 rounded-xl p-2.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-strong)"
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div
                  className="flex items-center gap-1.5 text-[11.5px] font-medium"
                  style={{ color: "var(--text-primary)" }}
                >
                  <GitBranch className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                  <span>独立 Git Worktree</span>
                </div>
                <span
                  className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px]"
                  style={{
                    backgroundColor:
                      (environment?.gitDirtyCount ?? 0) > 0
                        ? "var(--accent-soft)"
                        : "var(--bg-hover)",
                    color:
                      (environment?.gitDirtyCount ?? 0) > 0
                        ? "var(--accent)"
                        : "var(--text-muted)"
                  }}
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
                    className="truncate font-code"
                    style={{ color: "var(--text-primary)" }}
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
                    className="shrink-0 rounded p-0.5 transition hover:bg-[var(--bg-hover)]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {copiedWorktreeField === "branch" ? (
                      <Check className="h-3 w-3" style={{ color: "var(--accent)" }} />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </div>
                {activeSession.worktree.baseBranch && (
                  <div className="truncate text-[10.5px]" style={{ color: "var(--text-muted)" }}>
                    基线分支：{activeSession.worktree.baseBranch}
                  </div>
                )}
                <div className="flex items-center justify-between gap-1.5">
                  <span
                    data-testid="environment-worktree-path"
                    className="truncate font-code text-[10.5px]"
                    style={{ color: "var(--text-secondary)" }}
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
                    className="shrink-0 rounded p-0.5 transition hover:bg-[var(--bg-hover)]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {copiedWorktreeField === "path" ? (
                      <Check className="h-3 w-3" style={{ color: "var(--accent)" }} />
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
                  className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1 text-[10.5px] transition hover:bg-[var(--bg-hover)]"
                  style={{
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-secondary)"
                  }}
                >
                  {copiedWorktreeField === "merge" ? (
                    <Check className="h-3 w-3" style={{ color: "var(--accent)" }} />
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
                  className="inline-flex items-center justify-center gap-1 rounded-lg px-2 py-1 text-[10.5px] transition hover:bg-[var(--bg-hover)]"
                  style={{
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-secondary)"
                  }}
                >
                  <Trash2 className="h-3 w-3" />
                  <span>安全清理</span>
                </button>
              </div>
            </div>
          )}

          {presetEditorOpen && (
            <form
              data-testid="env-preset-save-form"
              onSubmit={(e) => void handleConfirmSavePreset(e)}
              className="mt-2 flex items-center gap-1 rounded-lg p-1.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-strong)"
              }}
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
                className="min-w-0 flex-1 rounded bg-transparent px-1.5 py-0.5 text-[11px] outline-none"
                style={{ color: "var(--text-primary)" }}
              />
              <button
                type="submit"
                aria-label="确认保存预设"
                title="确认保存预设"
                disabled={presetSaving}
                className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-white transition disabled:opacity-50"
                style={{ backgroundColor: "var(--accent)" }}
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
                  setPresetError(null);
                }}
                className="shrink-0 rounded p-1 transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{ color: "var(--text-muted)" }}
              >
                <X className="h-3 w-3" />
              </button>
            </form>
          )}

          {presetError && (
            <div
              role="alert"
              data-testid="env-preset-error"
              className="mt-1.5 rounded-lg px-2 py-1 text-[11px]"
              style={{
                backgroundColor: "var(--diff-del-bg)",
                color: "var(--diff-del-fg)"
              }}
            >
              {presetError}
            </div>
          )}

          {presets.length > 0 && (
            <div className="mt-2.5 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
              <button
                type="button"
                aria-expanded={presetsExpanded}
                aria-controls="environment-presets-list"
                onClick={() => setPresetsExpanded((v) => !v)}
                className="flex w-full items-center justify-between rounded px-1 py-1 hover:bg-[var(--bg-hover)]"
              >
                <span className="flex items-center gap-1" style={{ color: "var(--text-secondary)" }}>
                  <ChevronRight
                    className={`h-3 w-3 transition-transform ${presetsExpanded ? "rotate-90" : ""}`}
                  />
                  <span>环境预设</span>
                </span>
                <span
                  className="font-code rounded px-1.5 py-0.5 text-[10px]"
                  style={{ backgroundColor: "var(--bg-hover)", color: "var(--text-primary)" }}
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
                    const titleText = `${preset.name} · ${formatPermissionModeLabel(preset.permissionMode)} · ${preset.connectorIds.length} MCP · ${preset.workspaceRoots[0] || "默认"}`;
                    return (
                      <div
                        key={preset.id}
                        data-testid={`env-preset-item-${preset.id}`}
                        data-preset-active={isActive ? "true" : "false"}
                        className="flex items-center gap-0.5 rounded-lg px-1.5 py-1 transition"
                        style={{
                          backgroundColor: isActive ? "var(--bg-active)" : "var(--bg-elevated)",
                          border: isActive
                            ? "1px solid var(--border-strong)"
                            : "1px solid var(--border-subtle)"
                        }}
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
                              className="min-w-0 flex-1 rounded bg-transparent px-1.5 py-0.5 text-[11px] outline-none"
                              style={{
                                color: "var(--text-primary)",
                                border: "1px solid var(--accent)"
                              }}
                            />
                            <button
                              type="submit"
                              aria-label="确认重命名预设"
                              title="确认重命名"
                              disabled={isBusy}
                              className="shrink-0 rounded p-1 text-white transition disabled:opacity-50"
                              style={{ backgroundColor: "var(--accent)" }}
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
                              className="shrink-0 rounded p-1 transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                              style={{ color: "var(--text-muted)" }}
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
                              className="min-w-0 flex-1 rounded px-1 py-0.5 text-left transition hover:bg-[var(--bg-hover)] disabled:opacity-60"
                            >
                              <div className="flex items-center justify-between gap-1.5">
                                <span className="truncate font-medium" style={{ color: "var(--text-primary)" }}>
                                  {preset.name}
                                </span>
                                {isBusy ? (
                                  <span className="shrink-0 text-[10px]" style={{ color: "var(--text-muted)" }}>
                                    应用中...
                                  </span>
                                ) : isActive ? (
                                  <span
                                    className="shrink-0 rounded px-1 py-0.5 text-[10px] font-medium"
                                    style={{
                                      backgroundColor: "var(--accent-soft)",
                                      color: "var(--accent)"
                                    }}
                                  >
                                    当前使用
                                  </span>
                                ) : null}
                              </div>
                              <div
                                className="mt-0.5 flex items-center gap-1.5 truncate text-[10px]"
                                style={{ color: "var(--text-muted)" }}
                              >
                                <span className="font-code shrink-0">{formatPermissionModeLabel(preset.permissionMode)}</span>
                                <span>·</span>
                                <span className="font-code shrink-0">{preset.connectorIds.length} MCP</span>
                                <span>·</span>
                                <span className="truncate">{rootTail}</span>
                              </div>
                            </button>
                            <button
                              type="button"
                              aria-label={`更新预设 ${preset.name}`}
                              title={`用当前环境覆盖预设 ${preset.name}`}
                              disabled={busyPresetId !== null}
                              onClick={() => void handleOverwritePreset(preset.id)}
                              className="shrink-0 rounded p-1 transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                              style={{ color: "var(--text-muted)" }}
                            >
                              <RefreshCw className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              aria-label={`重命名预设 ${preset.name}`}
                              title={`重命名预设 ${preset.name}`}
                              disabled={busyPresetId !== null}
                              onClick={() => openRenamePreset(preset)}
                              className="shrink-0 rounded p-1 transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                              style={{ color: "var(--text-muted)" }}
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              aria-label={`删除预设 ${preset.name}`}
                              title={`删除预设 ${preset.name}`}
                              disabled={busyPresetId !== null}
                              onClick={() => void handleDeletePreset(preset.id)}
                              className="shrink-0 rounded p-1 transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                              style={{ color: "var(--text-muted)" }}
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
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

        {/* 3. Whitebox Context Window Monitor */}
        <section aria-label="上下文预算监控">
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
              上下文
            </h3>
            <div className="font-code text-[11px]" style={{ color: "var(--text-secondary)" }}>
              <span
                data-testid="context-allocated-summary"
                className="font-semibold"
                style={{ color: "var(--text-primary)" }}
              >
                已分配 {formatContextPercent(metrics.allocatedPercent, metrics.allocatedTokens)}
              </span>{" "}
              · {formatCompactTokens(metrics.allocatedTokens)} / {formatCompactTokens(metrics.totalTokens)}
            </div>
          </div>

          <div
            data-testid="context-sub-summary"
            className="font-code mb-2 flex items-center justify-between text-[10.5px]"
            style={{ color: "var(--text-secondary)" }}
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
              title="在设置中调节自动压缩阈值与预留缓冲区"
              className="font-code inline-flex min-w-0 items-center gap-1 truncate rounded px-1 py-0.5 transition hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-muted)" }}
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
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-primary)"
              }}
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
              className="font-code mb-2 truncate rounded-md px-2 py-1 text-[10px]"
              style={{
                backgroundColor: "var(--accent-soft)",
                color: "var(--accent)"
              }}
              title={lastCompaction.focus ? `保留焦点：${lastCompaction.focus}` : undefined}
            >
              最近压缩 ({lastCompaction.trigger === "auto" ? "自动" : "手动"}):{" "}
              {formatCompactTokens(lastCompaction.beforeTokens)} →{" "}
              {formatCompactTokens(lastCompaction.afterTokens)}
            </div>
          )}

          {/* Multi-color horizontal stacked progress bar (solid active + hatched reserved buffer) */}
          <div
            className="relative mb-3 flex h-2 w-full overflow-hidden rounded-full"
            style={{ backgroundColor: "var(--bg-hover)" }}
          >
            {allocatedWidthPct > 0 && (
              <div
                data-context-bar="allocated"
                className="flex h-full overflow-hidden"
                style={{ width: `${allocatedWidthPct}%` }}
              >
                {activeCategories.length > 0 && (
                  <div
                    className="flex h-full shrink-0 overflow-hidden"
                    style={{
                      width: `${activeShareInAllocated}%`,
                      minWidth: "4px",
                      maxWidth: "100%"
                    }}
                  >
                    {activeCategories.map((cat) => (
                      <div
                        key={cat.key}
                        data-context-segment={cat.key}
                        title={`${formatContextCategoryLabel(cat.key, cat.label)}: ${formatCompactTokens(cat.tokens)} (${formatContextPercent(cat.percent, cat.tokens)})`}
                        style={{
                          flexGrow: cat.tokens,
                          minWidth: "1px",
                          backgroundColor: cat.color
                        }}
                      />
                    ))}
                  </div>
                )}
                {bufferCategory && (
                  <div
                    key={bufferCategory.key}
                    data-context-segment="autocompact_buffer"
                    title={`自动压缩预留缓冲区：${formatCompactTokens(bufferCategory.tokens)} (${formatContextPercent(bufferCategory.percent, bufferCategory.tokens)})`}
                    className="h-full min-w-0 flex-1"
                    style={{
                      backgroundColor: "rgba(168, 159, 145, 0.22)",
                      backgroundImage:
                        "repeating-linear-gradient(-45deg, rgba(168, 159, 145, 0.58) 0 3px, rgba(168, 159, 145, 0.14) 3px 6px)",
                      borderLeft:
                        activeCategories.length > 0
                          ? "1px dashed rgba(168, 159, 145, 0.85)"
                          : undefined
                    }}
                  />
                )}
              </div>
            )}
          </div>

          {/* 4-column structured breakdown table */}
          {categories.length === 0 ? (
            <div className="py-1 text-[11px]" style={{ color: "var(--text-muted)" }}>
              正在等待会话上下文快照...
            </div>
          ) : (
            <div className="space-y-1.5" data-testid="context-breakdown-table">
              {categories.map((cat) => (
                <div
                  key={cat.key}
                  data-context-row={cat.key}
                  title={cat.detail}
                  className="grid grid-cols-[12px_1fr_auto_auto] items-center gap-2 text-[12px]"
                >
                  <span
                    className="inline-block h-2 w-2 rounded-full"
                    style={
                      cat.key === "autocompact_buffer"
                        ? {
                            backgroundColor: "rgba(168, 159, 145, 0.28)",
                            backgroundImage:
                              "repeating-linear-gradient(-45deg, rgba(168, 159, 145, 0.75) 0 2px, transparent 2px 4px)",
                            border: "1px solid rgba(168, 159, 145, 0.7)"
                          }
                        : { backgroundColor: cat.color }
                    }
                  />
                  <span
                    className={
                      cat.detail
                        ? "truncate underline decoration-dotted decoration-[var(--border-strong)] underline-offset-2"
                        : "truncate"
                    }
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {formatContextCategoryLabel(cat.key, cat.label)}
                  </span>
                  <span className="font-code text-right text-[11px]" style={{ color: "var(--text-primary)" }}>
                    {formatCompactTokens(cat.tokens)}
                  </span>
                  <span className="font-code w-12 text-right text-[11px]" style={{ color: "var(--text-muted)" }}>
                    {formatContextPercent(cat.percent, cat.tokens)}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Collapsible Asset Inventories */}
          <div className="mt-3 space-y-1 pt-2" style={{ borderTop: "1px solid var(--border-subtle)" }}>
            <CollapsibleAssetList
              id="context-assets-mcp"
              label="MCP 工具"
              items={contextSnapshot?.mcpToolsList ?? []}
              expanded={mcpExpanded}
              onToggle={() => setMcpExpanded((v) => !v)}
              emptyHint={
                <div className="space-y-1">
                  <div>暂无已激活的 MCP 工具，可在设置或 + 菜单中启用连接器。</div>
                  <button
                    type="button"
                    onClick={() => openSettings("mcp")}
                    className="inline-flex items-center gap-1 font-medium underline decoration-dotted underline-offset-2 hover:opacity-80"
                    style={{ color: "var(--accent)" }}
                  >
                    <span>前往设置配置 MCP</span>
                  </button>
                </div>
              }
            />
            <CollapsibleAssetList
              id="context-assets-memory"
              label="记忆文件"
              items={contextSnapshot?.memoryFilesList ?? []}
              expanded={memoryExpanded}
              onToggle={() => setMemoryExpanded((v) => !v)}
              emptyHint={
                <div className="space-y-1">
                  <div>
                    暂未加载记忆文件，可在工作区添加 <code className="font-code">AGENTS.md</code> 或{" "}
                    <code className="font-code">.tracking-harness/MEMORY.md</code>。
                  </div>
                  <button
                    type="button"
                    onClick={() => setModalOpen("customize", true)}
                    className="inline-flex items-center gap-1 font-medium underline decoration-dotted underline-offset-2 hover:opacity-80"
                    style={{ color: "var(--accent)" }}
                  >
                    <span>打开自定义设置</span>
                  </button>
                </div>
              }
            />
            {(contextSnapshot?.groupReferencesList?.length ?? 0) > 0 && (
              <CollapsibleAssetList
                id="context-assets-group-refs"
                label="分组参考资料"
                items={contextSnapshot?.groupReferencesList ?? []}
                expanded={groupRefsExpanded}
                onToggle={() => setGroupRefsExpanded((v) => !v)}
                emptyHint={<span>当前分组未关联参考资料</span>}
              />
            )}
            <CollapsibleAssetList
              id="context-assets-skills"
              label="Skills"
              items={contextSnapshot?.skillsList ?? []}
              expanded={skillsExpanded}
              onToggle={() => setSkillsExpanded((v) => !v)}
              emptyHint={
                <div className="space-y-1">
                  <div>
                    暂未加载 Skills，请将 <code className="font-code">SKILL.md</code> 目录放置于{" "}
                    <code className="font-code">.tracking-harness/skills/</code>、{" "}
                    <code className="font-code">.agents/skills/</code> 或{" "}
                    <code className="font-code">~/.agents/skills/</code>。
                  </div>
                  <button
                    type="button"
                    onClick={() => setModalOpen("customize", true)}
                    className="inline-flex items-center gap-1 font-medium underline decoration-dotted underline-offset-2 hover:opacity-80"
                    style={{ color: "var(--accent)" }}
                  >
                    <span>打开自定义设置</span>
                  </button>
                </div>
              }
            />
          </div>
        </section>

        {/* 3.5. Session Token Usage Summary */}
        <section
          aria-label="会话 Token 用量"
          className="space-y-2 pt-3"
          style={{ borderTop: "1px solid var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
              会话用量
            </h3>
            <button
              type="button"
              aria-label="打开账户与用量设置"
              onClick={() => openSettings("usage")}
              className="rounded px-1.5 py-0.5 text-[10.5px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--accent)" }}
            >
              配额与计费
            </button>
          </div>
          {!sessionUsage || (sessionUsage.totalTokens === 0 && sessionUsage.turns === 0) ? (
            <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
              当前会话暂无 Token 消耗记录。
            </div>
          ) : (
            <div
              data-testid="session-usage-summary"
              className="space-y-1.5 rounded-xl p-2.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-code text-xs font-semibold" style={{ color: "var(--text-primary)" }}>
                  {formatTokenCount(sessionUsage.totalTokens)} Token
                </span>
                <span className="font-code text-[10.5px]" style={{ color: "var(--text-muted)" }}>
                  {sessionUsage.turns} 轮
                </span>
              </div>
              <div className="font-code text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                输入 {formatTokenCount(sessionUsage.inputTokens)} · 输出 {formatTokenCount(sessionUsage.outputTokens)}
                {sessionUsage.cachedInputTokens > 0
                  ? ` · 缓存 ${formatTokenCount(sessionUsage.cachedInputTokens)}`
                  : ""}
              </div>
              <div className="flex flex-wrap gap-1 pt-0.5">
                {(["org_gateway", "local_direct", "mock", "unknown"] as const).map((src) => {
                  const bucket = sessionUsage.bySource[src];
                  if (!bucket || (bucket.totalTokens === 0 && bucket.turns === 0)) return null;
                  return (
                    <span
                      key={src}
                      data-usage-source={src}
                      className="font-code rounded px-1.5 py-0.5 text-[10px]"
                      style={{
                        backgroundColor: src === "org_gateway" ? "var(--accent-soft)" : "var(--bg-sidebar)",
                        color: src === "org_gateway" ? "var(--accent)" : "var(--text-secondary)"
                      }}
                    >
                      {formatUsageSourceLabel(src)}: {formatTokenCount(bucket.totalTokens)}
                      {src === "local_direct" ? "（不计 USD）" : ""}
                    </span>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {/* 4. Connectors Section */}
        <section className="pt-3" style={{ borderTop: "1px solid var(--border-subtle)" }}>
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
              MCP 连接器
            </h3>
            <button
              type="button"
              title="在设置中管理 MCP 连接器"
              aria-label="在设置中管理 MCP 连接器"
              onClick={() => openSettings("mcp")}
              className="rounded p-1 transition hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-muted)" }}
            >
              <Settings className="h-3 w-3" />
            </button>
          </div>
          {(settings?.mcpServers ?? []).length === 0 ? (
            <div
              className="space-y-2 rounded-xl p-2.5 text-[11px]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px dashed var(--border-strong)",
                color: "var(--text-muted)"
              }}
            >
              <div>暂未配置连接器，请在设置或 + 菜单中添加 MCP 服务。</div>
              <button
                type="button"
                aria-label="在设置中添加 MCP 连接器"
                onClick={() => openSettings("mcp")}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{
                  color: "var(--accent)",
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-sidebar)"
                }}
              >
                <Plus className="h-3 w-3" />
                <span>添加 MCP 连接器</span>
              </button>
            </div>
          ) : (
            <div className="space-y-1.5">
              {settings!.mcpServers.map((srv) => (
                <button
                  key={srv.id}
                  type="button"
                  aria-label={`切换连接器 ${srv.name}`}
                  title={srv.description || srv.name}
                  onClick={() => void toggleMcpServer(srv.id, !srv.enabled)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition hover:bg-[var(--bg-hover)]"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold"
                      style={{
                        backgroundColor: srv.enabled ? "var(--accent-soft)" : "var(--bg-hover)",
                        color: srv.enabled ? "var(--accent)" : "var(--text-muted)"
                      }}
                    >
                      {srv.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="truncate" style={{ color: "var(--text-primary)" }}>
                      {srv.name}
                    </span>
                  </div>
                  <span
                    className="shrink-0 text-[10px]"
                    style={{ color: srv.enabled ? "var(--accent)" : "var(--text-muted)" }}
                  >
                    {srv.enabled ? "已启用" : "关闭"}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
};
