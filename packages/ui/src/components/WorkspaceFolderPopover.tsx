import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  Cloud,
  Folder,
  FolderOpen,
  Layers,
  Loader2,
  Plus,
  Search,
  Settings
} from "lucide-react";
import {
  getProjectPrimaryDirectory,
  normalizeProjectPathKey,
  type EnvironmentInfo,
  type GitBranchList,
  type Project,
  type SessionSummary
} from "@tracking-harness/protocol";
import {
  formatWorkspaceFolderName,
  mergeRecentWorkspaceRoots,
  normalizeWorkspacePathKey
} from "../utils/preferences.js";
import { CreateProjectDialog } from "./CreateProjectDialog.js";

interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

function computeAboveAnchorPosition(
  anchorRect: Pick<RectLike, "left" | "top" | "bottom">,
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
  gap = 8
): { left: number; top: number } {
  const width = menuSize.width > 0 ? menuSize.width : 288;
  const height = menuSize.height > 0 ? menuSize.height : 300;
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

export interface WorkspaceFolderPopoverProps {
  environment: EnvironmentInfo | null;
  activeSession?: SessionSummary;
  sessions: SessionSummary[];
  recentWorkspaceRoots: string[];
  projects?: Project[];
  pendingSessionProjectId?: string | null | undefined;
  isRunning: boolean;
  canSwitchCloud?: boolean;
  isCloudMode?: boolean;
  canCrossSwitch?: boolean;
  onSelectCloud?: () => Promise<void>;
  onSelectProject?: (projectId: string | null) => Promise<void>;
  onCreateProject?: (input: { name: string; directoryPaths?: string[] }) => Promise<Project>;
  onManageProject?: (projectId: string) => void;
  onPickFolderPath?: () => Promise<string | null>;
  onMountFolder: (rootPath: string) => Promise<void>;
  onOpenFolder: () => void | Promise<void>;
  onListGitBranches?: () => Promise<GitBranchList>;
  onCheckoutGitBranch?: (branch: string) => Promise<void>;
  onToast: (text: string) => void;
  onCloseFocusRestore?: () => void;
}

/**
 * 对话框底栏的项目选择器触发按钮与向上弹出菜单，支持云端切换、无项目工作、项目搜索与快捷管理齿轮入口及新建项目。
 * @author ding.shichen
 */
export const WorkspaceFolderPopover: React.FC<WorkspaceFolderPopoverProps> = ({
  environment,
  activeSession,
  sessions,
  recentWorkspaceRoots,
  projects = [],
  pendingSessionProjectId,
  isRunning,
  canSwitchCloud = false,
  isCloudMode = false,
  canCrossSwitch = false,
  onSelectCloud,
  onSelectProject,
  onCreateProject,
  onManageProject,
  onPickFolderPath,
  onMountFolder,
  onOpenFolder,
  onToast,
  onCloseFocusRestore
}) => {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [switchingCloud, setSwitchingCloud] = useState(false);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);

  const [popoverCoords, setPopoverCoords] = useState<{ left: number; top: number }>({
    left: 0,
    top: 0
  });

  const triggerBtnRef = useRef<HTMLButtonElement>(null);
  const portalRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const isLockedCloudHistory = isCloudMode && !canCrossSwitch;
  const useProjectMode = Boolean(onSelectProject);

  const currentDisplayRoot = useMemo(() => {
    if (isCloudMode) return "";
    if (activeSession?.isScratchWorkspace) return "";
    if (activeSession?.worktree?.repoRoot) {
      return activeSession.worktree.repoRoot;
    }
    return environment?.activeRoot || activeSession?.workspaceRoot || "";
  }, [activeSession, environment?.activeRoot, isCloudMode]);

  const activeProject = useMemo(() => {
    if (isCloudMode) return null;
    if (activeSession) {
      if (activeSession.projectId) {
        return projects.find((p) => p.id === activeSession.projectId) ?? null;
      }
      if (activeSession.isScratchWorkspace) {
        return null;
      }
    } else if (pendingSessionProjectId === null) {
      return null;
    } else if (typeof pendingSessionProjectId === "string") {
      return projects.find((p) => p.id === pendingSessionProjectId) ?? null;
    }

    if (currentDisplayRoot) {
      const targetKey = normalizeProjectPathKey(currentDisplayRoot);
      const matched = projects.find((p) => {
        const primary = getProjectPrimaryDirectory(p);
        return primary && normalizeProjectPathKey(primary.path) === targetKey;
      });
      if (matched) return matched;
    }
    return null;
  }, [activeSession, currentDisplayRoot, isCloudMode, pendingSessionProjectId, projects]);

  const isNoProjectSelected = useMemo(() => {
    if (isCloudMode) return false;
    if (activeSession) {
      return !activeSession.projectId && Boolean(activeSession.isScratchWorkspace);
    }
    return pendingSessionProjectId === null;
  }, [activeSession, isCloudMode, pendingSessionProjectId]);

  const currentLabel = useMemo(() => {
    if (isCloudMode) return "云端";
    if (isNoProjectSelected) return "无项目";
    if (activeProject) return activeProject.name;
    if (currentDisplayRoot) return formatWorkspaceFolderName(currentDisplayRoot);
    return useProjectMode ? "无项目" : "工作目录";
  }, [activeProject, currentDisplayRoot, isCloudMode, isNoProjectSelected, useProjectMode]);

  const triggerTitle = useMemo(() => {
    if (isLockedCloudHistory) {
      return "已有消息的会话不可切换环境，请新建对话";
    }
    if (isCloudMode) {
      return "运行环境：云端";
    }
    if (isNoProjectSelected) {
      return "当前状态：无项目（会话隔离临时空间）";
    }
    if (activeProject) {
      const primary = getProjectPrimaryDirectory(activeProject);
      if (!primary) return `项目：${activeProject.name}（未关联工作目录）`;
      const extraCount = Math.max(0, activeProject.directories.length - 1);
      return extraCount > 0
        ? `项目：${activeProject.name}（主目录：${primary.path}，另含 ${extraCount} 个附加目录）`
        : `项目：${activeProject.name}（${primary.path}）`;
    }
    if (activeSession?.worktree) {
      return `工作目录：${activeSession.worktree.repoRoot}（当前 Worktree：${activeSession.worktree.path}）`;
    }
    return currentDisplayRoot ? `工作目录：${currentDisplayRoot}` : "选择项目";
  }, [
    activeProject,
    activeSession?.worktree,
    currentDisplayRoot,
    isCloudMode,
    isLockedCloudHistory,
    isNoProjectSelected
  ]);

  // 兼容旧测试/无项目列表场景的目录回退
  const legacyRecentFolders = useMemo(() => {
    if (useProjectMode) return [];
    const sessionRoots = sessions
      .map((item) => item.worktree?.repoRoot ?? item.workspaceRoot)
      .filter((r): r is string => Boolean(r && r.trim()));
    return mergeRecentWorkspaceRoots(
      [...recentWorkspaceRoots, ...sessionRoots],
      currentDisplayRoot ? [currentDisplayRoot] : [],
      15
    );
  }, [currentDisplayRoot, recentWorkspaceRoots, sessions, useProjectMode]);

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((project) => {
      if (project.name.toLowerCase().includes(q)) return true;
      return project.directories.some((d) => d.path.toLowerCase().includes(q));
    });
  }, [projects, searchQuery]);

  const filteredLegacyFolders = useMemo(() => {
    if (useProjectMode) return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return legacyRecentFolders;
    return legacyRecentFolders.filter((dir) => {
      const name = formatWorkspaceFolderName(dir).toLowerCase();
      return name.includes(q) || dir.toLowerCase().includes(q);
    });
  }, [legacyRecentFolders, searchQuery, useProjectMode]);

  const closePopover = useCallback(
    (restoreFocus = false) => {
      setOpen(false);
      if (restoreFocus) {
        onCloseFocusRestore?.();
      }
    },
    [onCloseFocusRestore]
  );

  useEffect(() => {
    if (!open) return;
    setSearchQuery("");
    setHighlightedIndex(0);
    queueMicrotask(() => {
      searchInputRef.current?.focus();
    });
  }, [open]);

  const listCount = useProjectMode ? filteredProjects.length : filteredLegacyFolders.length;
  useEffect(() => {
    if (!open) return;
    setHighlightedIndex((prev) => (listCount === 0 ? 0 : Math.min(prev, listCount - 1)));
  }, [open, listCount]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (triggerBtnRef.current?.contains(target) || portalRef.current?.contains(target))
      ) {
        return;
      }
      closePopover(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closePopover(true);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, closePopover]);

  const updatePositions = useCallback(() => {
    if (!open) return;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const anchorEl = triggerBtnRef.current;
    const mainEl = popoverRef.current;
    if (!anchorEl || !mainEl) return;

    const anchorRect = anchorEl.getBoundingClientRect();
    const mainRect = mainEl.getBoundingClientRect();
    const nextMain = computeAboveAnchorPosition(
      anchorRect,
      { width: mainRect.width, height: mainRect.height },
      { width: vw, height: vh }
    );
    setPopoverCoords((prev) =>
      prev.left === nextMain.left && prev.top === nextMain.top ? prev : nextMain
    );
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePositions();
    const raf = window.requestAnimationFrame(updatePositions);
    window.addEventListener("resize", updatePositions);
    window.addEventListener("scroll", updatePositions, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", updatePositions);
      window.removeEventListener("scroll", updatePositions, true);
    };
  }, [open, updatePositions, listCount]);

  const busy = Boolean(switchingKey || switchingCloud);

  const handleSelectCloud = async () => {
    if (!canSwitchCloud || !onSelectCloud || busy) return;
    if (isCloudMode) {
      closePopover(true);
      return;
    }
    if (!canCrossSwitch) {
      onToast("已有消息的会话不可切换环境，请新建对话。");
      return;
    }
    setSwitchingCloud(true);
    try {
      await onSelectCloud();
      onToast("已切换到云端环境");
      closePopover(true);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      onToast(`切换云端环境失败：${reason || "未知错误"}`);
    } finally {
      setSwitchingCloud(false);
    }
  };

  const handleChooseProject = async (projectId: string | null, displayName: string) => {
    if (!onSelectProject || busy) return;
    if (isRunning) {
      onToast("任务运行中暂不支持切换项目。");
      return;
    }
    if (isCloudMode && !canCrossSwitch) {
      onToast("已有消息的云端会话不可切换到本地项目，请新建对话。");
      return;
    }
    if (
      !isCloudMode &&
      ((projectId === null && isNoProjectSelected) ||
        (projectId !== null && activeProject?.id === projectId))
    ) {
      closePopover(true);
      return;
    }
    const key = projectId ?? "__no_project__";
    setSwitchingKey(key);
    try {
      await onSelectProject(projectId);
      onToast(projectId === null ? "已切换到无项目工作" : `已切换项目：${displayName}`);
      closePopover(true);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      onToast(`切换项目失败：${reason || "未知错误"}`);
    } finally {
      setSwitchingKey(null);
    }
  };

  const handleSelectLegacyFolder = async (dir: string) => {
    if (busy) return;
    if (isRunning) {
      onToast("任务运行中暂不支持切换工作目录。");
      return;
    }
    if (!isCloudMode && normalizeWorkspacePathKey(dir) === normalizeWorkspacePathKey(currentDisplayRoot)) {
      closePopover(true);
      return;
    }
    setSwitchingKey(dir);
    try {
      await onMountFolder(dir);
      onToast(`已切换工作目录：${formatWorkspaceFolderName(dir)}`);
      closePopover(true);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      onToast(`切换工作目录失败：${reason || "未知错误"}`);
    } finally {
      setSwitchingKey(null);
    }
  };

  const popoverPortal = open ? (
    <div ref={portalRef}>
      <div
        ref={popoverRef}
        role="menu"
        aria-label={useProjectMode ? "项目选择菜单" : "工作目录菜单"}
        data-testid="composer-workspace-popover"
        className="w-72 rounded-2xl border border-strong bg-elevated p-1.5 text-xs shadow-popover"
        style={{
          position: "fixed",
          left: popoverCoords.left,
          top: popoverCoords.top,
          zIndex: 45,
          maxWidth: "calc(100vw - 16px)"
        }}
      >
        {canSwitchCloud && (
          <button
            type="button"
            role="menuitem"
            data-testid="workspace-cloud-option"
            disabled={busy || (!isCloudMode && !canCrossSwitch)}
            title={
              !isCloudMode && !canCrossSwitch
                ? "已有消息的会话不可切换环境，请新建对话"
                : "切换到云端环境"
            }
            onClick={() => void handleSelectCloud()}
            className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition ${
              !isCloudMode && !canCrossSwitch
                ? "cursor-not-allowed text-fg-muted opacity-55"
                : "text-fg hover:bg-hover"
            }`}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Cloud
                className={`h-3.5 w-3.5 shrink-0 ${isCloudMode ? "text-accent" : "text-fg-secondary"}`}
                aria-hidden="true"
              />
              <span className="truncate font-medium">云端</span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {!isCloudMode && !canCrossSwitch ? (
                <span className="text-[10.5px] text-fg-muted">新建对话可切换</span>
              ) : switchingCloud ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
              ) : isCloudMode ? (
                <Check className="h-3.5 w-3.5 text-accent" />
              ) : null}
            </span>
          </button>
        )}

        {useProjectMode && (
          <button
            type="button"
            role="menuitem"
            data-testid="workspace-no-project-option"
            disabled={busy || (isCloudMode && !canCrossSwitch)}
            onClick={() => void handleChooseProject(null, "无项目")}
            className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition ${
              isCloudMode && !canCrossSwitch
                ? "cursor-not-allowed text-fg-muted opacity-55"
                : "text-fg hover:bg-hover"
            }`}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Layers
                className={`h-3.5 w-3.5 shrink-0 ${
                  !isCloudMode && isNoProjectSelected ? "text-accent" : "text-fg-secondary"
                }`}
                aria-hidden="true"
              />
              <span className="truncate font-medium">无项目</span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {switchingKey === "__no_project__" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
              ) : !isCloudMode && isNoProjectSelected ? (
                <Check className="h-3.5 w-3.5 text-accent" />
              ) : null}
            </span>
          </button>
        )}

        {(canSwitchCloud || useProjectMode) && <div className="my-1.5 border-t border-subtle" />}

        <div className="mb-1 flex items-center gap-1.5 rounded-xl border border-subtle bg-sidebar px-2.5 py-1.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-fg-muted" />
          <input
            ref={searchInputRef}
            type="text"
            aria-label={useProjectMode ? "搜索项目" : "搜索文件夹"}
            data-testid="workspace-folder-search-input"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setHighlightedIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                if (listCount === 0) return;
                e.preventDefault();
                setHighlightedIndex((prev) => (prev + 1) % listCount);
              } else if (e.key === "ArrowUp") {
                if (listCount === 0) return;
                e.preventDefault();
                setHighlightedIndex((prev) => (prev - 1 + listCount) % listCount);
              } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                if (useProjectMode && filteredProjects.length > 0) {
                  e.preventDefault();
                  const target = filteredProjects[highlightedIndex] ?? filteredProjects[0]!;
                  void handleChooseProject(target.id, target.name);
                } else if (!useProjectMode && filteredLegacyFolders.length > 0) {
                  e.preventDefault();
                  const target =
                    filteredLegacyFolders[highlightedIndex] ?? filteredLegacyFolders[0]!;
                  void handleSelectLegacyFolder(target);
                }
              }
            }}
            placeholder={useProjectMode ? "搜索项目..." : "搜索文件夹..."}
            className="min-w-0 flex-1 bg-transparent text-xs text-fg outline-none"
          />
        </div>

        <div className="px-2.5 py-1 text-[10.5px] font-medium text-fg-muted">
          {useProjectMode ? "项目" : "最近使用"}
        </div>

        <div className="slim-scroll max-h-56 space-y-0.5 overflow-y-auto">
          {useProjectMode ? (
            filteredProjects.length === 0 ? (
              <div className="px-2.5 py-2 text-[11px] text-fg-muted">
                {projects.length === 0 ? "暂无项目" : "未找到匹配的项目"}
              </div>
            ) : (
              filteredProjects.map((project, index) => {
                const isCurrent = !isCloudMode && activeProject?.id === project.id;
                const isHighlighted = index === highlightedIndex;
                const primaryDir = getProjectPrimaryDirectory(project);
                const dirCount = project.directories.length;
                const rowTitle = primaryDir
                  ? dirCount > 1
                    ? `${primaryDir.path}（共 ${dirCount} 个目录）`
                    : primaryDir.path
                  : "未关联工作目录";
                return (
                  <div
                    key={project.id}
                    data-testid="workspace-project-item"
                    data-project-id={project.id}
                    onMouseEnter={() => setHighlightedIndex(index)}
                    className={`group flex items-center gap-1 rounded-xl px-1 transition ${
                      isHighlighted ? "bg-hover" : "hover:bg-hover"
                    }`}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      title={rowTitle}
                      disabled={busy || (isCloudMode && !canCrossSwitch)}
                      onClick={() => void handleChooseProject(project.id, project.name)}
                      className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-1.5 py-1.5 text-left text-fg disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <Folder
                          className={`h-3.5 w-3.5 shrink-0 ${
                            isCurrent ? "text-accent" : "text-fg-secondary"
                          }`}
                          aria-hidden="true"
                        />
                        <span className="truncate">{project.name}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {dirCount > 1 ? (
                          <span className="text-[10.5px] text-fg-muted">{dirCount} 目录</span>
                        ) : dirCount === 0 ? (
                          <span className="text-[10.5px] text-fg-muted">无目录</span>
                        ) : null}
                        {switchingKey === project.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                        ) : isCurrent ? (
                          <Check className="h-3.5 w-3.5 text-accent" />
                        ) : null}
                      </span>
                    </button>
                    {onManageProject && (
                      <button
                        type="button"
                        aria-label={`管理项目 ${project.name}`}
                        title="管理项目"
                        data-testid={`workspace-project-settings-btn-${project.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          closePopover(false);
                          onManageProject(project.id);
                        }}
                        className="shrink-0 rounded-lg p-1 text-fg-muted transition hover:bg-active hover:text-fg"
                      >
                        <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
              })
            )
          ) : filteredLegacyFolders.length === 0 ? (
            <div className="px-2.5 py-2 text-[11px] text-fg-muted">
              {legacyRecentFolders.length === 0 ? "暂无最近工作目录" : "未找到匹配的文件夹"}
            </div>
          ) : (
            filteredLegacyFolders.map((dir, index) => {
              const name = formatWorkspaceFolderName(dir);
              const isCurrent =
                !isCloudMode &&
                Boolean(currentDisplayRoot) &&
                normalizeWorkspacePathKey(dir) === normalizeWorkspacePathKey(currentDisplayRoot);
              const isHighlighted = index === highlightedIndex;
              return (
                <button
                  key={normalizeWorkspacePathKey(dir) || dir}
                  type="button"
                  role="menuitem"
                  title={dir}
                  disabled={busy}
                  data-testid="workspace-recent-folder-item"
                  data-folder-path={dir}
                  onMouseEnter={() => setHighlightedIndex(index)}
                  onClick={() => void handleSelectLegacyFolder(dir)}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-fg transition ${
                    isHighlighted ? "bg-hover" : "hover:bg-hover"
                  }`}
                >
                  <span className="min-w-0 truncate">{name}</span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {switchingKey === dir ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                    ) : isCurrent ? (
                      <Check className="h-3.5 w-3.5 text-accent" />
                    ) : null}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="my-1 border-t border-subtle" />

        {useProjectMode && onCreateProject ? (
          <button
            type="button"
            role="menuitem"
            data-testid="workspace-create-project-btn"
            disabled={busy || (isCloudMode && !canCrossSwitch)}
            onClick={() => {
              if (isRunning) {
                onToast("任务运行中暂不支持切换项目。");
                closePopover(false);
                return;
              }
              closePopover(false);
              setCreateDialogOpen(true);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-fg transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-55"
          >
            <Plus className="h-3.5 w-3.5 shrink-0 text-fg-secondary" />
            <span>新建项目</span>
          </button>
        ) : (
          <button
            type="button"
            role="menuitem"
            data-testid="workspace-open-folder-btn"
            disabled={busy}
            onClick={() => {
              closePopover(false);
              void onOpenFolder();
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-fg transition hover:bg-hover"
          >
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-fg-secondary" />
            <span>打开文件夹...</span>
          </button>
        )}
      </div>
    </div>
  ) : null;

  return (
    <>
      <button
        ref={triggerBtnRef}
        type="button"
        aria-haspopup={isLockedCloudHistory ? undefined : "menu"}
        aria-expanded={isLockedCloudHistory ? undefined : open}
        aria-label={
          isCloudMode
            ? isLockedCloudHistory
              ? "当前运行环境：云端（已有消息的会话不可切换环境）"
              : "当前运行环境：云端"
            : isNoProjectSelected
              ? "当前项目：无项目"
              : `当前项目：${currentLabel}`
        }
        title={triggerTitle}
        disabled={isLockedCloudHistory}
        data-testid="composer-workspace-btn"
        onClick={() => {
          if (isLockedCloudHistory) return;
          setOpen((prev) => !prev);
        }}
        className={`inline-flex min-w-0 max-w-[168px] items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px] transition ${
          isLockedCloudHistory
            ? "cursor-not-allowed text-fg-muted opacity-80"
            : open
              ? "bg-hover text-fg hover:bg-hover hover:text-fg"
              : "text-fg-secondary hover:bg-hover hover:text-fg"
        }`}
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
        ) : isCloudMode ? (
          <Cloud className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
        ) : isNoProjectSelected ? (
          <Layers className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <Folder className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 truncate">{currentLabel}</span>
      </button>

      {popoverPortal &&
        (typeof document !== "undefined"
          ? createPortal(popoverPortal, document.body)
          : popoverPortal)}

      {onCreateProject && (
        <CreateProjectDialog
          open={createDialogOpen}
          onClose={() => {
            setCreateDialogOpen(false);
            onCloseFocusRestore?.();
          }}
          onPickFolder={onPickFolderPath}
          onSubmit={async ({ name, directoryPaths }) => {
            return onCreateProject({ name, directoryPaths });
          }}
          onCreated={async (created) => {
            if (onSelectProject) {
              await onSelectProject(created.id);
            }
            onToast(`已创建并切换到项目：${created.name}`);
          }}
        />
      )}
    </>
  );
};
