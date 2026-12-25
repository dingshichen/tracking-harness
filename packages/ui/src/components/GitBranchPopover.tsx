import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, GitBranch, Loader2, Search } from "lucide-react";
import type { EnvironmentInfo, GitBranchList } from "@tracking-harness/protocol";
import { isEnvironmentGitRepo } from "../store/useHarnessStore.js";

interface RectLike {
  left: number;
  top: number;
  bottom: number;
}

function computeAboveAnchorPosition(
  anchorRect: RectLike,
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
  gap = 8
): { left: number; top: number } {
  const width = menuSize.width > 0 ? menuSize.width : 240;
  const height = menuSize.height > 0 ? menuSize.height : 220;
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

export interface GitBranchPopoverProps {
  environment: EnvironmentInfo | null;
  isRunning: boolean;
  onListGitBranches: () => Promise<GitBranchList>;
  onCheckoutGitBranch: (branch: string) => Promise<void>;
  onToast: (text: string) => void;
  onCloseFocusRestore?: () => void;
}

/**
 * 输入框底栏独立的 Git 分支展示按钮与向上弹出分支切换菜单。
 * @author ding.shichen
 */
export const GitBranchPopover: React.FC<GitBranchPopoverProps> = ({
  environment,
  isRunning,
  onListGitBranches,
  onCheckoutGitBranch,
  onToast,
  onCloseFocusRestore
}) => {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [branchList, setBranchList] = useState<GitBranchList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [switchingBranch, setSwitchingBranch] = useState<string | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  const triggerBtnRef = useRef<HTMLButtonElement>(null);
  const portalRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const reqSeqRef = useRef(0);

  const isGitRepo = isEnvironmentGitRepo(environment);
  const currentBranchLabel = environment?.gitBranch || "HEAD";

  const closePopover = useCallback(
    (restoreFocus = false) => {
      setOpen(false);
      if (restoreFocus) {
        onCloseFocusRestore?.();
      }
    },
    [onCloseFocusRestore]
  );

  const loadBranches = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await onListGitBranches();
      if (seq !== reqSeqRef.current) return;
      setBranchList(result);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [onListGitBranches]);

  useEffect(() => {
    if (!open) return;
    setSearchQuery("");
    void loadBranches();
  }, [open, loadBranches]);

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

  const updatePosition = useCallback(() => {
    if (!open) return;
    const anchorEl = triggerBtnRef.current;
    const menuEl = popoverRef.current;
    if (!anchorEl || !menuEl) return;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const anchorRect = anchorEl.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    const next = computeAboveAnchorPosition(
      anchorRect,
      { width: menuRect.width, height: menuRect.height },
      { width: vw, height: vh }
    );
    setCoords((prev) => (prev.left === next.left && prev.top === next.top ? prev : next));
  }, [open]);

  const branches = useMemo(() => branchList?.branches ?? [], [branchList]);
  const filteredBranches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter((b) => b.name.toLowerCase().includes(q));
  }, [branches, searchQuery]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, updatePosition, loading, filteredBranches.length]);

  useEffect(() => {
    if (open && branches.length > 6) {
      queueMicrotask(() => {
        searchInputRef.current?.focus();
      });
    }
  }, [open, branches.length]);

  const handleSelectBranch = async (branchName: string, isCurrent: boolean) => {
    if (isCurrent) {
      closePopover(true);
      return;
    }
    if (isRunning) {
      onToast("当前会话正在运行，请等待完成或先停止后再切换分支。");
      return;
    }
    if (switchingBranch) return;
    setSwitchingBranch(branchName);
    try {
      await onCheckoutGitBranch(branchName);
      onToast(`已切换分支：${branchName}`);
      closePopover(true);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      onToast(`切换分支失败：${reason || "未知错误"}`);
    } finally {
      setSwitchingBranch(null);
    }
  };

  if (!isGitRepo) return null;

  const popoverNode = open ? (
    <div ref={portalRef}>
      <div
        ref={popoverRef}
        role="menu"
        aria-label="Git 分支切换菜单"
        data-testid="composer-branch-popover"
        className="slim-scroll w-60 rounded-2xl border border-strong bg-elevated p-1.5 text-xs shadow-popover"
        style={{
          position: "fixed",
          left: coords.left,
          top: coords.top,
          zIndex: 45,
          maxWidth: "calc(100vw - 16px)",
          maxHeight: "min(300px, calc(100vh - 16px))",
          overflowY: "auto"
        }}
      >
        <div className="px-2.5 py-1 text-[10.5px] font-medium text-fg-muted">Git 分支</div>
        {branches.length > 6 && (
          <div className="mb-1 flex items-center gap-1.5 rounded-xl border border-subtle bg-sidebar px-2 py-1">
            <Search className="h-3 w-3 shrink-0 text-fg-muted" />
            <input
              ref={searchInputRef}
              type="text"
              aria-label="搜索分支"
              data-testid="workspace-branch-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索分支..."
              className="min-w-0 flex-1 bg-transparent text-[11.5px] text-fg outline-none"
            />
          </div>
        )}

        {loading ? (
          <div className="flex items-center gap-2 px-2.5 py-2 text-[11px] text-fg-muted">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>正在加载分支...</span>
          </div>
        ) : error ? (
          <div className="px-2.5 py-2 text-[11px] text-diff-del-fg">{error}</div>
        ) : filteredBranches.length === 0 ? (
          <div className="px-2.5 py-2 text-[11px] text-fg-muted">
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
                  disabled={Boolean(switchingBranch) || (isRunning && !isCurrent)}
                  data-testid="workspace-branch-option"
                  data-branch-name={branch.name}
                  onClick={() => void handleSelectBranch(branch.name, isCurrent)}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50 ${
                    isCurrent ? "text-fg" : "text-fg-secondary"
                  }`}
                >
                  <span className="font-code min-w-0 truncate text-[11.5px]">{branch.name}</span>
                  {switchingBranch === branch.name ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                  ) : isCurrent ? (
                    <Check className="h-3.5 w-3.5 shrink-0 text-accent" />
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  ) : null;

  return (
    <>
      <button
        ref={triggerBtnRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`当前 Git 分支：${currentBranchLabel}`}
        title={`Git 分支：${currentBranchLabel}`}
        data-testid="composer-branch-btn"
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex min-w-0 max-w-[140px] items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition ${
          open
            ? "bg-hover text-fg hover:bg-hover hover:text-fg"
            : "text-fg-secondary hover:bg-hover hover:text-fg"
        }`}
      >
        {switchingBranch ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
        ) : (
          <GitBranch className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="font-code min-w-0 truncate">{currentBranchLabel}</span>
      </button>

      {popoverNode &&
        (typeof document !== "undefined"
          ? createPortal(popoverNode, document.body)
          : popoverNode)}
    </>
  );
};
