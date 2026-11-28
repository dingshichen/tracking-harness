import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronRight,
  Folder,
  FolderOpen,
  GitBranch,
  Loader2,
  Search
} from "lucide-react";
import type { EnvironmentInfo, GitBranchList, SessionSummary } from "@tracking-harness/protocol";
import { isEnvironmentGitRepo } from "../store/useHarnessStore.js";
import {
  formatWorkspaceFolderName,
  mergeRecentWorkspaceRoots,
  normalizeWorkspacePathKey
} from "../utils/preferences.js";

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
  const width = menuSize.width > 0 ? menuSize.width : 272;
  const height = menuSize.height > 0 ? menuSize.height : 280;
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

function computeBranchSubMenuPosition(
  mainRect: RectLike,
  triggerRect: Pick<RectLike, "top" | "bottom"> | null,
  subSize: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
  gap = 4
): { left: number; top: number; maxHeight: number } {
  const width = subSize.width > 0 ? subSize.width : 224;
  const height = subSize.height > 0 ? subSize.height : 120;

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
  const maxHeight = Math.max(80, Math.floor(safeBottomLimit - margin));
  const effectiveHeight = Math.min(height, maxHeight);
  const baseTop = (triggerRect ? triggerRect.top : mainRect.top) - 6;
  const maxTop = Math.max(margin, safeBottomLimit - effectiveHeight);
  const top = Math.max(margin, Math.min(baseTop, maxTop));
  return { left, top, maxHeight };
}

function getParentFolderHint(rawPath: string): string {
  const normalized = rawPath.trim().replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length <= 1) return "";
  return segments[segments.length - 2]!;
}

export interface WorkspaceFolderPopoverProps {
  environment: EnvironmentInfo | null;
  activeSession?: SessionSummary;
  sessions: SessionSummary[];
  recentWorkspaceRoots: string[];
  isRunning: boolean;
  onMountFolder: (rootPath: string) => Promise<void>;
  onOpenFolder: () => void | Promise<void>;
  onListGitBranches: () => Promise<GitBranchList>;
  onCheckoutGitBranch: (branch: string) => Promise<void>;
  onToast: (text: string) => void;
  onCloseFocusRestore?: () => void;
}

/**
 * 对话框底栏的工作目录触发按钮与向上弹出菜单，支持搜索最近目录、打开文件夹及 Git 分支级联切换。
 * @author ding.shichen
 */
export const WorkspaceFolderPopover: React.FC<WorkspaceFolderPopoverProps> = ({
  environment,
  activeSession,
  sessions,
  recentWorkspaceRoots,
  isRunning,
  onMountFolder,
  onOpenFolder,
  onListGitBranches,
  onCheckoutGitBranch,
  onToast,
  onCloseFocusRestore
}) => {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [switchingPath, setSwitchingPath] = useState<string | null>(null);

  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branchSearchQuery, setBranchSearchQuery] = useState("");
  const [branchLoading, setBranchLoading] = useState(false);
  const [branchList, setBranchList] = useState<GitBranchList | null>(null);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [switchingBranch, setSwitchingBranch] = useState<string | null>(null);

  const [popoverCoords, setPopoverCoords] = useState<{ left: number; top: number }>({
    left: 0,
    top: 0
  });
  const [branchCoords, setBranchCoords] = useState<{
    left: number;
    top: number;
    maxHeight?: number;
  }>({ left: 0, top: 0 });

  const triggerBtnRef = useRef<HTMLButtonElement>(null);
  const portalRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const branchTriggerRef = useRef<HTMLButtonElement>(null);
  const branchSubMenuRef = useRef<HTMLDivElement>(null);
  const branchReqSeqRef = useRef(0);

  const isGitRepo = isEnvironmentGitRepo(environment);
  const currentDisplayRoot = useMemo(() => {
    if (activeSession?.worktree?.repoRoot) {
      return activeSession.worktree.repoRoot;
    }
    return environment?.activeRoot || activeSession?.workspaceRoot || "";
  }, [activeSession, environment?.activeRoot]);

  const currentFolderName = formatWorkspaceFolderName(currentDisplayRoot);
  const currentRootKey = normalizeWorkspacePathKey(currentDisplayRoot);

  const triggerTitle = useMemo(() => {
    if (activeSession?.worktree) {
      return `工作目录：${activeSession.worktree.repoRoot}（当前 Worktree：${activeSession.worktree.path}）`;
    }
    return currentDisplayRoot ? `工作目录：${currentDisplayRoot}` : "选择工作目录";
  }, [activeSession?.worktree, currentDisplayRoot]);

  const recentFolders = useMemo(() => {
    const sessionRoots = sessions
      .map((item) => item.worktree?.repoRoot ?? item.workspaceRoot)
      .filter((r): r is string => Boolean(r && r.trim()));
    return mergeRecentWorkspaceRoots(
      [...recentWorkspaceRoots, ...sessionRoots],
      currentDisplayRoot ? [currentDisplayRoot] : [],
      15
    );
  }, [currentDisplayRoot, recentWorkspaceRoots, sessions]);

  const folderNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const dir of recentFolders) {
      const name = formatWorkspaceFolderName(dir);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return counts;
  }, [recentFolders]);

  const filteredFolders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return recentFolders;
    return recentFolders.filter((dir) => {
      const name = formatWorkspaceFolderName(dir).toLowerCase();
      return name.includes(q) || dir.toLowerCase().includes(q);
    });
  }, [recentFolders, searchQuery]);

  const looksLikeAbsolutePath = useMemo(() => {
    const trimmed = searchQuery.trim();
    return /^(\/|[A-Za-z]:[\\/])/.test(trimmed);
  }, [searchQuery]);

  const closePopover = useCallback(
    (restoreFocus = false) => {
      setOpen(false);
      setBranchMenuOpen(false);
      if (restoreFocus) {
        onCloseFocusRestore?.();
      }
    },
    [onCloseFocusRestore]
  );

  const loadBranches = useCallback(async () => {
    const seq = ++branchReqSeqRef.current;
    setBranchLoading(true);
    setBranchError(null);
    try {
      const result = await onListGitBranches();
      if (seq !== branchReqSeqRef.current) return;
      setBranchList(result);
    } catch (err) {
      if (seq !== branchReqSeqRef.current) return;
      setBranchError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === branchReqSeqRef.current) {
        setBranchLoading(false);
      }
    }
  }, [onListGitBranches]);

  const openBranchMenu = useCallback(() => {
    if (!isGitRepo) return;
    setBranchMenuOpen(true);
    setBranchSearchQuery("");
    void loadBranches();
  }, [isGitRepo, loadBranches]);

  useEffect(() => {
    if (!open) return;
    setSearchQuery("");
    setHighlightedIndex(0);
    setBranchMenuOpen(false);
    setBranchList(null);
    setBranchError(null);
    queueMicrotask(() => {
      searchInputRef.current?.focus();
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setHighlightedIndex((prev) =>
      filteredFolders.length === 0 ? 0 : Math.min(prev, filteredFolders.length - 1)
    );
  }, [open, filteredFolders.length]);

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

    if (branchMenuOpen && branchSubMenuRef.current) {
      const subEl = branchSubMenuRef.current;
      const subRect = subEl.getBoundingClientRect();
      const branchTriggerRect = branchTriggerRef.current?.getBoundingClientRect() ?? null;
      const effWidth = mainRect.width > 0 ? mainRect.width : 272;
      const effHeight = mainRect.height > 0 ? mainRect.height : 280;
      const effectiveMainRect: RectLike = {
        left: nextMain.left,
        top: nextMain.top,
        width: effWidth,
        height: effHeight,
        right: nextMain.left + effWidth,
        bottom: nextMain.top + effHeight
      };
      const deltaY = nextMain.top - mainRect.top;
      const effectiveTriggerRect = branchTriggerRect
        ? { top: branchTriggerRect.top + deltaY, bottom: branchTriggerRect.bottom + deltaY }
        : null;
      const borderY = Math.max(0, subEl.offsetHeight - subEl.clientHeight);
      const naturalHeight =
        subEl.scrollHeight > 0
          ? Math.max(subRect.height, subEl.scrollHeight + borderY)
          : subRect.height;
      const nextSub = computeBranchSubMenuPosition(
        effectiveMainRect,
        effectiveTriggerRect,
        { width: subRect.width, height: naturalHeight },
        { width: vw, height: vh }
      );
      setBranchCoords((prev) =>
        prev.left === nextSub.left &&
        prev.top === nextSub.top &&
        prev.maxHeight === nextSub.maxHeight
          ? prev
          : nextSub
      );
    }
  }, [open, branchMenuOpen]);

  useLayoutEffect(() => {
    updatePositions();
  }, [updatePositions, filteredFolders.length, branchList?.branches.length, branchLoading]);

  useEffect(() => {
    if (!open) return;
    const onRelayout = () => updatePositions();
    window.addEventListener("resize", onRelayout);
    window.addEventListener("scroll", onRelayout, true);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(onRelayout);
      if (triggerBtnRef.current) observer.observe(triggerBtnRef.current);
      if (popoverRef.current) observer.observe(popoverRef.current);
      if (branchSubMenuRef.current) observer.observe(branchSubMenuRef.current);
    }
    return () => {
      window.removeEventListener("resize", onRelayout);
      window.removeEventListener("scroll", onRelayout, true);
      observer?.disconnect();
    };
  }, [open, updatePositions]);

  const handleSelectFolder = async (folderPath: string) => {
    if (switchingPath || switchingBranch) return;
    if (isRunning) {
      onToast("任务运行中暂不支持切换工作目录。");
      return;
    }
    const targetKey = normalizeWorkspacePathKey(folderPath);
    if (targetKey && targetKey === currentRootKey && !activeSession?.worktree) {
      closePopover(true);
      return;
    }
    setSwitchingPath(folderPath);
    try {
      await onMountFolder(folderPath);
      closePopover(true);
      onToast(`已切换工作目录：${formatWorkspaceFolderName(folderPath)}`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      onToast(`切换工作目录失败：${reason || "未知错误"}`);
    } finally {
      setSwitchingPath(null);
    }
  };

  const handleSelectBranch = async (branchName: string, isCurrent: boolean) => {
    if (switchingBranch || switchingPath) return;
    if (isCurrent) {
      closePopover(true);
      return;
    }
    if (isRunning) {
      onToast("任务运行中暂不支持切换分支。");
      return;
    }
    setSwitchingBranch(branchName);
    try {
      await onCheckoutGitBranch(branchName);
      closePopover(true);
      onToast(`已切换至分支：${branchName}`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      onToast(reason || `切换分支失败：${branchName}`);
    } finally {
      setSwitchingBranch(null);
    }
  };

  const branches = branchList?.branches ?? [];
  const filteredBranches = useMemo(() => {
    const q = branchSearchQuery.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter((b) => b.name.toLowerCase().includes(q));
  }, [branches, branchSearchQuery]);

  const busy = Boolean(switchingPath || switchingBranch);

  const popoverPortal = open ? (
    <div ref={portalRef} data-workspace-popover-portal="true">
      <div
        ref={popoverRef}
        role="menu"
        aria-label="工作目录菜单"
        data-testid="composer-workspace-popover"
        className="w-72 rounded-2xl p-1.5 text-xs"
        style={{
          position: "fixed",
          left: popoverCoords.left,
          top: popoverCoords.top,
          zIndex: 45,
          maxWidth: "calc(100vw - 16px)",
          backgroundColor: "var(--bg-elevated)",
          border: "1px solid var(--border-strong)",
          boxShadow: "var(--shadow-popover)"
        }}
      >
        <div
          className="mb-1 flex items-center gap-1.5 rounded-xl px-2.5 py-1.5"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <Search className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-muted)" }} />
          <input
            ref={searchInputRef}
            type="text"
            aria-label="搜索文件夹"
            data-testid="workspace-folder-search-input"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setHighlightedIndex(0);
              setBranchMenuOpen(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                if (filteredFolders.length === 0) return;
                e.preventDefault();
                setHighlightedIndex((prev) => (prev + 1) % filteredFolders.length);
              } else if (e.key === "ArrowUp") {
                if (filteredFolders.length === 0) return;
                e.preventDefault();
                setHighlightedIndex(
                  (prev) => (prev - 1 + filteredFolders.length) % filteredFolders.length
                );
              } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                if (filteredFolders.length > 0) {
                  e.preventDefault();
                  const target = filteredFolders[highlightedIndex] ?? filteredFolders[0]!;
                  void handleSelectFolder(target);
                } else if (looksLikeAbsolutePath) {
                  e.preventDefault();
                  void handleSelectFolder(searchQuery.trim());
                }
              }
            }}
            placeholder="搜索文件夹..."
            className="min-w-0 flex-1 bg-transparent text-xs outline-none"
            style={{ color: "var(--text-primary)" }}
          />
        </div>

        <div className="px-2.5 py-1 text-[10.5px] font-medium" style={{ color: "var(--text-muted)" }}>
          最近使用
        </div>

        <div className="slim-scroll max-h-56 space-y-0.5 overflow-y-auto">
          {filteredFolders.length === 0 ? (
            <div className="space-y-1.5 px-2.5 py-2">
              <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                {recentFolders.length === 0 ? "暂无最近工作目录" : "未找到匹配的文件夹"}
              </div>
              {looksLikeAbsolutePath && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy}
                  onClick={() => void handleSelectFolder(searchQuery.trim())}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{ color: "var(--accent)" }}
                >
                  <span className="truncate">挂载路径：{searchQuery.trim()}</span>
                </button>
              )}
            </div>
          ) : (
            filteredFolders.map((dir, index) => {
              const name = formatWorkspaceFolderName(dir);
              const isCurrent =
                Boolean(currentRootKey) && normalizeWorkspacePathKey(dir) === currentRootKey;
              const isDuplicateName = (folderNameCounts.get(name) ?? 0) > 1;
              const parentHint = isDuplicateName ? getParentFolderHint(dir) : "";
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
                  onMouseEnter={() => {
                    setHighlightedIndex(index);
                    setBranchMenuOpen(false);
                  }}
                  onClick={() => void handleSelectFolder(dir)}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition ${
                    isHighlighted ? "bg-[var(--bg-hover)]" : "hover:bg-[var(--bg-hover)]"
                  }`}
                  style={{ color: "var(--text-primary)" }}
                >
                  <span className="min-w-0 truncate">{name}</span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {parentHint && (
                      <span className="max-w-[92px] truncate text-[10.5px]" style={{ color: "var(--text-muted)" }}>
                        {parentHint}
                      </span>
                    )}
                    {switchingPath === dir ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: "var(--accent)" }} />
                    ) : isCurrent ? (
                      <Check className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                    ) : null}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="my-1 border-t border-[var(--border-subtle)]" />

        <button
          type="button"
          role="menuitem"
          data-testid="workspace-open-folder-btn"
          disabled={busy}
          onMouseEnter={() => setBranchMenuOpen(false)}
          onClick={() => {
            closePopover(false);
            void onOpenFolder();
          }}
          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left transition hover:bg-[var(--bg-hover)]"
          style={{ color: "var(--text-primary)" }}
        >
          <FolderOpen className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-secondary)" }} />
          <span>打开文件夹...</span>
        </button>

        {isGitRepo && (
          <>
            <div className="my-1 border-t border-[var(--border-subtle)]" />
            <button
              ref={branchTriggerRef}
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={branchMenuOpen}
              data-testid="workspace-branch-trigger"
              onMouseEnter={() => {
                if (!branchMenuOpen) {
                  openBranchMenu();
                }
              }}
              onClick={() => {
                if (branchMenuOpen) {
                  setBranchMenuOpen(false);
                } else {
                  openBranchMenu();
                }
              }}
              className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition ${
                branchMenuOpen ? "bg-[var(--bg-hover)]" : "hover:bg-[var(--bg-hover)]"
              }`}
              style={{ color: "var(--text-primary)" }}
            >
              <span className="flex items-center gap-2">
                <GitBranch className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-secondary)" }} />
                <span>分支</span>
              </span>
              <span className="flex min-w-0 items-center gap-1" style={{ color: "var(--text-muted)" }}>
                <span className="font-code max-w-[120px] truncate text-[11px]">
                  {environment?.gitBranch || "HEAD"}
                </span>
                <ChevronRight className="h-3.5 w-3.5 shrink-0" />
              </span>
            </button>
          </>
        )}
      </div>

      {isGitRepo && branchMenuOpen && (
        <div
          ref={branchSubMenuRef}
          role="menu"
          aria-label="Git 分支切换菜单"
          data-testid="composer-branch-submenu"
          className="slim-scroll w-60 rounded-2xl p-1.5 text-xs"
          style={{
            position: "fixed",
            left: branchCoords.left,
            top: branchCoords.top,
            zIndex: 46,
            maxWidth: "calc(100vw - 16px)",
            maxHeight: branchCoords.maxHeight
              ? `${branchCoords.maxHeight}px`
              : "calc(100vh - 16px)",
            overflowY: "auto",
            backgroundColor: "var(--bg-elevated)",
            border: "1px solid var(--border-strong)",
            boxShadow: "var(--shadow-popover)"
          }}
        >
          {branches.length > 6 && (
            <div
              className="mb-1 flex items-center gap-1.5 rounded-xl px-2 py-1"
              style={{
                backgroundColor: "var(--bg-sidebar)",
                border: "1px solid var(--border-subtle)"
              }}
            >
              <Search className="h-3 w-3 shrink-0" style={{ color: "var(--text-muted)" }} />
              <input
                type="text"
                aria-label="搜索分支"
                data-testid="workspace-branch-search-input"
                value={branchSearchQuery}
                onChange={(e) => setBranchSearchQuery(e.target.value)}
                placeholder="搜索分支..."
                className="min-w-0 flex-1 bg-transparent text-[11.5px] outline-none"
                style={{ color: "var(--text-primary)" }}
              />
            </div>
          )}

          {branchLoading ? (
            <div
              className="flex items-center gap-2 px-2.5 py-2 text-[11px]"
              style={{ color: "var(--text-muted)" }}
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>正在加载分支...</span>
            </div>
          ) : branchError ? (
            <div className="px-2.5 py-2 text-[11px]" style={{ color: "var(--diff-del-fg)" }}>
              {branchError}
            </div>
          ) : filteredBranches.length === 0 ? (
            <div className="px-2.5 py-2 text-[11px]" style={{ color: "var(--text-muted)" }}>
              {branches.length === 0 ? "暂无本地分支" : "未找到匹配的分支"}
            </div>
          ) : (
            <div className="space-y-0.5">
              {filteredBranches.map((branch) => {
                const isCurrent =
                  branch.current ||
                  Boolean(environment?.gitBranch && branch.name === environment.gitBranch);
                return (
                  <button
                    key={branch.name}
                    type="button"
                    role="menuitem"
                    title={branch.name}
                    disabled={busy || (isRunning && !isCurrent)}
                    data-testid="workspace-branch-option"
                    data-branch-name={branch.name}
                    onClick={() => void handleSelectBranch(branch.name, isCurrent)}
                    className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                    style={{
                      color: isCurrent ? "var(--text-primary)" : "var(--text-secondary)"
                    }}
                  >
                    <span className="font-code min-w-0 truncate text-[11.5px]">{branch.name}</span>
                    {switchingBranch === branch.name ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" style={{ color: "var(--accent)" }} />
                    ) : isCurrent ? (
                      <Check className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  ) : null;

  return (
    <>
      <button
        ref={triggerBtnRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`当前工作目录：${currentFolderName}`}
        title={triggerTitle}
        data-testid="composer-workspace-btn"
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex min-w-0 max-w-[160px] items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] ${
          open ? "bg-[var(--bg-hover)] text-[var(--text-primary)]" : ""
        }`}
        style={{ color: open ? "var(--text-primary)" : "var(--text-secondary)" }}
      >
        {switchingPath ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
        ) : (
          <Folder className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 truncate">{currentFolderName}</span>
      </button>

      {popoverPortal &&
        (typeof document !== "undefined"
          ? createPortal(popoverPortal, document.body)
          : popoverPortal)}
    </>
  );
};
