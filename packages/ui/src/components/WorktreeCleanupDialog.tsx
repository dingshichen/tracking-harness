import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Copy, GitBranch, Loader2, Terminal } from "lucide-react";
import type { SessionSummary, SessionWorktreeStatus } from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { copyTextToClipboard } from "./ContextMenu.js";
import { ModalBackdrop } from "./Modals.js";

export type WorktreeDialogMode = "delete" | "archive" | "cleanup";

export interface WorktreeCleanupDialogProps {
  session: SessionSummary;
  mode: WorktreeDialogMode;
  onClose: () => void;
  onCompleted?: () => void;
}

/**
 * 会话删除、归档或主动移除独立 Git Worktree 时的安全检查与合并引导确认弹窗。
 * 展示未提交变更与未合并提交数、合并引导命令，并在存在风险时要求用户显式确认。
 *
 * @author ding.shichen
 */
export const WorktreeCleanupDialog: React.FC<WorktreeCleanupDialogProps> = ({
  session,
  mode,
  onClose,
  onCompleted
}) => {
  const {
    getSessionWorktreeStatus,
    cleanupSessionWorktree,
    deleteSession,
    toggleSessionArchive,
    showToast
  } = useHarnessStore();

  const [status, setStatus] = useState<SessionWorktreeStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [cleanupChecked, setCleanupChecked] = useState(true);
  const [forceChecked, setForceChecked] = useState(false);
  const [deleteBranchChecked, setDeleteBranchChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [copiedMerge, setCopiedMerge] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoadingStatus(true);
    setStatusError(null);
    setForceChecked(false);
    setSubmitError(null);
    void getSessionWorktreeStatus(session.id)
      .then((res) => {
        if (!cancelled) {
          setStatus(res);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setStatusError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingStatus(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [session.id, getSessionWorktreeStatus]);

  const worktree = session.worktree;
  const displayBranch = status?.branch ?? worktree?.branch ?? "";
  const displayPath = status?.path ?? worktree?.path ?? "";
  const displayBaseBranch = status?.baseBranch ?? worktree?.baseBranch;
  const shouldCleanup = mode === "cleanup" || cleanupChecked;
  const dirtyNeedsForce = Boolean(status?.existsOnDisk && status.dirty);
  const unmergedBranchNeedsForce = Boolean(
    deleteBranchChecked && (status?.unmergedCommits ?? 0) > 0
  );
  const needsForceConfirm = shouldCleanup && (dirtyNeedsForce || unmergedBranchNeedsForce);

  const dialogTitle =
    mode === "delete"
      ? "删除对话并清理 Worktree"
      : mode === "archive"
        ? "归档对话并清理 Worktree"
        : "清理独立 Git Worktree";

  const confirmButtonText = submitting
    ? mode === "delete"
      ? "删除中..."
      : mode === "archive"
        ? "归档中..."
        : "清理中..."
    : mode === "delete"
      ? "确认删除"
      : mode === "archive"
        ? "确认归档"
        : "确认清理";

  const confirmDisabled =
    submitting ||
    (shouldCleanup && loadingStatus) ||
    (needsForceConfirm && !forceChecked);

  const handleCopyMerge = async () => {
    if (!status?.mergeCommand) return;
    await copyTextToClipboard(status.mergeCommand, showToast, "已复制合并命令");
    setCopiedMerge(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedMerge(false);
    }, 1800);
  };

  const handleConfirm = async () => {
    if (confirmDisabled) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      if (mode === "delete") {
        const ok = await deleteSession(session.id, {
          removeWorktree: cleanupChecked,
          forceRemoveWorktree: forceChecked,
          deleteWorktreeBranch: cleanupChecked && deleteBranchChecked
        });
        if (!ok) {
          setSubmitError(
            useHarnessStore.getState().toastMessage?.text ?? "删除对话失败，请重试"
          );
          return;
        }
      } else if (mode === "archive") {
        await toggleSessionArchive(session.id, {
          cleanupWorktree: cleanupChecked,
          forceCleanupWorktree: forceChecked,
          deleteWorktreeBranch: cleanupChecked && deleteBranchChecked
        });
      } else {
        await cleanupSessionWorktree({
          sessionId: session.id,
          force: forceChecked,
          deleteBranch: deleteBranchChecked
        });
      }
      onCompleted?.();
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalBackdrop
      title={dialogTitle}
      maxWidthClass="max-w-lg"
      onClose={() => {
        if (submitting) return;
        onClose();
      }}
    >
      <div className="space-y-3.5" data-testid="worktree-cleanup-dialog">
        <p className="leading-relaxed" style={{ color: "var(--text-secondary)" }}>
          {mode === "delete" ? (
            <>
              即将永久删除对话「<strong style={{ color: "var(--text-primary)" }}>{session.title}</strong>」，该会话绑定了独立 Git Worktree：
            </>
          ) : mode === "archive" ? (
            <>
              即将归档对话「<strong style={{ color: "var(--text-primary)" }}>{session.title}</strong>」，可同步清理关联的独立 Git Worktree：
            </>
          ) : (
            <>
              即将移除对话「<strong style={{ color: "var(--text-primary)" }}>{session.title}</strong>」绑定的独立 Git Worktree，并将该会话还原至主仓库根目录：
            </>
          )}
        </p>

        {/* Worktree 绑定信息卡 */}
        <div
          className="space-y-1.5 rounded-xl p-3 text-[11px]"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            border: "1px solid var(--border-subtle)"
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 font-medium" style={{ color: "var(--text-primary)" }}>
              <GitBranch className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
              <span className="font-code truncate">{displayBranch || "未知分支"}</span>
            </span>
            {displayBaseBranch && (
              <span className="font-code shrink-0 text-[10px]" style={{ color: "var(--text-muted)" }}>
                基于 {displayBaseBranch}
              </span>
            )}
          </div>
          {displayPath && (
            <div className="font-code break-all text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
              {displayPath}
            </div>
          )}
        </div>

        {loadingStatus && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl px-3 py-2 text-[11px]"
            style={{
              backgroundColor: "var(--bg-sidebar)",
              color: "var(--text-secondary)"
            }}
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>正在检查 Git Worktree 未提交变更与未合并提交...</span>
          </div>
        )}

        {statusError && (
          <div
            role="alert"
            className="rounded-xl px-3 py-2 text-[11px]"
            style={{
              backgroundColor: "var(--diff-del-bg)",
              border: "1px solid var(--diff-del-fg)",
              color: "var(--diff-del-fg)"
            }}
          >
            检查 Worktree 状态失败：{statusError}
          </div>
        )}

        {!loadingStatus && status && (
          <div className="space-y-2">
            {!status.existsOnDisk && (
              <div
                className="rounded-xl px-3 py-2 text-[11px]"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border: "1px solid var(--border-subtle)",
                  color: "var(--text-secondary)"
                }}
              >
                该 Worktree 目录已不在磁盘中，确认后将自动执行 <code className="font-code">git worktree prune</code> 清理 Git 注册条目。
              </div>
            )}

            {status.existsOnDisk && status.dirty && (
              <div
                role="alert"
                data-testid="worktree-dirty-warning"
                className="flex items-start gap-2 rounded-xl px-3 py-2 text-[11px]"
                style={{
                  backgroundColor: "var(--diff-del-bg)",
                  border: "1px solid var(--diff-del-fg)",
                  color: "var(--diff-del-fg)"
                }}
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  检测到 <strong>{status.dirtyCount}</strong> 项未提交变更，清理 Worktree 将永久丢弃工作区中的未暂存/未提交修改。
                </span>
              </div>
            )}

            {status.unmergedCommits > 0 && (
              <div
                data-testid="worktree-unmerged-warning"
                className="flex items-start gap-2 rounded-xl px-3 py-2 text-[11px]"
                style={{
                  backgroundColor: "var(--accent-soft)",
                  border: "1px solid var(--accent)",
                  color: "var(--text-primary)"
                }}
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                <span>
                  该分支尚有 <strong>{status.unmergedCommits}</strong> 个未合并提交；清理工作目录后分支提交仍会保留在仓库中（除非勾选删除本地分支）。
                </span>
              </div>
            )}

            {status.mergeCommand && (status.dirty || status.unmergedCommits > 0) && (
              <div
                data-testid="worktree-merge-guide"
                className="space-y-1.5 rounded-xl p-2.5 text-[11px]"
                style={{
                  backgroundColor: "var(--bg-sidebar)",
                  border: "1px solid var(--border-subtle)"
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-medium" style={{ color: "var(--text-primary)" }}>
                    <Terminal className="h-3 w-3" style={{ color: "var(--accent)" }} />
                    <span>合并到主分支引导</span>
                  </span>
                  <button
                    type="button"
                    aria-label="复制合并命令"
                    onClick={() => void handleCopyMerge()}
                    className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      color: copiedMerge ? "var(--accent)" : "var(--text-secondary)"
                    }}
                  >
                    {copiedMerge ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    <span>{copiedMerge ? "已复制" : "复制命令"}</span>
                  </button>
                </div>
                <pre
                  className="font-code slim-scroll overflow-x-auto rounded-lg px-2.5 py-1.5 text-[10.5px]"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)"
                  }}
                >
                  {status.mergeCommand}
                </pre>
              </div>
            )}
          </div>
        )}

        {/* 清理与风险勾选框 */}
        <div className="space-y-2 pt-1">
          {mode !== "cleanup" && (
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <input
                type="checkbox"
                data-testid="worktree-cleanup-checkbox"
                checked={cleanupChecked}
                disabled={submitting}
                onChange={(e) => setCleanupChecked(e.target.checked)}
              />
              <span style={{ color: "var(--text-primary)" }}>
                同时安全清理该会话绑定的独立 Git Worktree
              </span>
            </label>
          )}

          {shouldCleanup && (
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <input
                type="checkbox"
                data-testid="worktree-delete-branch-checkbox"
                checked={deleteBranchChecked}
                disabled={submitting}
                onChange={(e) => setDeleteBranchChecked(e.target.checked)}
              />
              <span style={{ color: "var(--text-secondary)" }}>
                同时删除本地分支 <code className="font-code">{displayBranch}</code>
              </span>
            </label>
          )}

          {needsForceConfirm && (
            <label
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs"
              style={{
                backgroundColor: "var(--diff-del-bg)",
                color: "var(--diff-del-fg)"
              }}
            >
              <input
                type="checkbox"
                data-testid="worktree-force-cleanup-checkbox"
                checked={forceChecked}
                disabled={submitting}
                onChange={(e) => setForceChecked(e.target.checked)}
              />
              <span className="font-medium">
                {dirtyNeedsForce
                  ? "已知悉风险，强制清理并丢弃未提交变更"
                  : "已知悉风险，强制删除尚未合并的本地分支"}
              </span>
            </label>
          )}
        </div>

        {submitError && (
          <p role="alert" data-testid="worktree-cleanup-error" className="text-xs text-red-500">
            {submitError}
          </p>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="rounded-lg px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="worktree-cleanup-confirm-btn"
            disabled={confirmDisabled}
            onClick={() => void handleConfirm()}
            className="rounded-lg px-3.5 py-1.5 text-xs font-medium text-white transition disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor:
                mode === "delete" || needsForceConfirm ? "#dc2626" : "var(--accent)"
            }}
          >
            {confirmButtonText}
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
};
