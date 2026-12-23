import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Copy, GitBranch, Loader2, Terminal } from "lucide-react";
import type { SessionSummary, SessionWorktreeStatus } from "@tracking-harness/protocol";
import { Button, Switch } from "../primitives/index.js";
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

  const cleanupToggleLabel = dirtyNeedsForce
    ? "同时清理该会话绑定的独立 Git Worktree"
    : "同时安全清理该会话绑定的独立 Git Worktree";

  const confirmButtonText = submitting
    ? mode === "delete"
      ? "删除中..."
      : mode === "archive"
        ? "归档中..."
        : "清理中..."
    : shouldCleanup && dirtyNeedsForce
      ? mode === "delete"
        ? "强制删除并丢弃变更"
        : mode === "archive"
          ? "强制归档并丢弃变更"
          : "强制清理并丢弃变更"
      : shouldCleanup && unmergedBranchNeedsForce
        ? mode === "delete"
          ? "强制删除对话与分支"
          : mode === "archive"
            ? "强制归档并删分支"
            : "强制清理并删分支"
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
        <p className="leading-relaxed text-fg-secondary">
          {mode === "delete" ? (
            <>
              即将永久删除对话「<strong className="text-fg">{session.title}</strong>」，该会话绑定了独立 Git Worktree：
            </>
          ) : mode === "archive" ? (
            <>
              即将归档对话「<strong className="text-fg">{session.title}</strong>」，可同步清理关联的独立 Git Worktree：
            </>
          ) : (
            <>
              即将移除对话「<strong className="text-fg">{session.title}</strong>」绑定的独立 Git Worktree，并将该会话还原至主仓库根目录：
            </>
          )}
        </p>

        {/* Worktree 绑定信息与合并命令（合并为单一扁平分区卡，减少多层嵌套） */}
        <div
          className="divide-y divide-subtle rounded-xl border border-subtle bg-sidebar text-[11px]"
        >
          <div className="space-y-1.5 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5 font-medium text-fg">
                <GitBranch className="h-3.5 w-3.5 shrink-0 text-accent" />
                <span className="font-code truncate">{displayBranch || "未知分支"}</span>
              </span>
              {displayBaseBranch && (
                <span className="font-code shrink-0 text-[10px] text-fg-muted">
                  基于 {displayBaseBranch}
                </span>
              )}
            </div>
            {displayPath && (
              <div className="font-code break-all text-[10.5px] text-fg-secondary">
                {displayPath}
              </div>
            )}
          </div>

          {!loadingStatus && status?.mergeCommand && (status.dirty || status.unmergedCommits > 0) && (
            <div
              data-testid="worktree-merge-guide"
              className="space-y-1.5 px-3 py-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-medium text-fg">
                  <Terminal className="h-3 w-3 text-accent" />
                  <span>合并到主分支引导</span>
                </span>
                <Button
                  variant="secondary"
                  size="xs"
                  aria-label="复制合并命令"
                  onClick={() => void handleCopyMerge()}
                  className={`gap-1 py-0.5 text-[10.5px] ${copiedMerge ? "text-accent" : "text-fg-secondary"}`}
                >
                  {copiedMerge ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  <span>{copiedMerge ? "已复制" : "复制命令"}</span>
                </Button>
              </div>
              <pre
                data-testid="worktree-merge-command"
                className="font-code whitespace-pre-wrap break-all rounded-md bg-canvas px-2.5 py-1.5 text-[10.5px] leading-relaxed text-fg"
              >
                {status.mergeCommand}
              </pre>
            </div>
          )}
        </div>

        {loadingStatus && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-lg px-3 py-2 text-[11px] bg-sidebar text-fg-secondary"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>正在检查 Git Worktree 未提交变更与未合并提交...</span>
          </div>
        )}

        {statusError && (
          <div
            role="alert"
            className="rounded-lg px-3 py-2 text-[11px] bg-status-danger-bg border border-danger/25 text-danger"
          >
            检查 Worktree 状态失败：{statusError}
          </div>
        )}

        {!loadingStatus && status && (
          <div className="space-y-2">
            {!status.existsOnDisk && (
              <div
                className="rounded-lg px-3 py-2 text-[11px] bg-sidebar border border-subtle text-fg-secondary"
              >
                该 Worktree 目录已不在磁盘中，确认后将自动清理关联记录。
              </div>
            )}

            {status.existsOnDisk && status.dirty && (
              <div
                role="alert"
                data-testid="worktree-dirty-warning"
                className="flex items-start gap-2 rounded-lg px-3 py-2 text-[11px] bg-status-danger-bg border border-danger/25 text-danger"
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
                className="flex items-start gap-2 rounded-lg px-3 py-2 text-[11px] bg-status-warn-bg border border-warn/25 text-status-warn-fg"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  该分支尚有 <strong>{status.unmergedCommits}</strong> 个未合并提交；清理工作目录后分支提交仍会保留在仓库中（除非开启删除本地分支）。
                </span>
              </div>
            )}
          </div>
        )}

        {/* 清理与风险开关 */}
        <div className="space-y-2 pt-1">
          {mode !== "cleanup" && (
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <Switch
                data-testid="worktree-cleanup-checkbox"
                aria-label={cleanupToggleLabel}
                checked={cleanupChecked}
                disabled={submitting}
                onCheckedChange={setCleanupChecked}
              />
              <span className="text-fg">{cleanupToggleLabel}</span>
            </label>
          )}

          {shouldCleanup && (
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <Switch
                data-testid="worktree-delete-branch-checkbox"
                aria-label={`同时删除本地分支 ${displayBranch}`}
                checked={deleteBranchChecked}
                disabled={submitting}
                onCheckedChange={setDeleteBranchChecked}
              />
              <span className="text-fg-secondary">
                同时删除本地分支 <code className="font-code">{displayBranch}</code>
              </span>
            </label>
          )}

          {needsForceConfirm && (
            <label
              className="flex cursor-pointer items-center gap-2 rounded-lg border border-danger/25 bg-status-danger-bg/60 px-2.5 py-2 text-xs text-danger"
            >
              <Switch
                tone="warn"
                data-testid="worktree-force-cleanup-checkbox"
                aria-label={
                  dirtyNeedsForce
                    ? "已知悉风险，强制清理并丢弃未提交变更"
                    : "已知悉风险，强制删除尚未合并的本地分支"
                }
                checked={forceChecked}
                disabled={submitting}
                onCheckedChange={setForceChecked}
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
          <p role="alert" data-testid="worktree-cleanup-error" className="text-xs text-danger">
            {submitError}
          </p>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" size="sm" disabled={submitting} onClick={onClose} className="px-3 font-normal text-fg">
            取消
          </Button>
          <Button
            variant={mode === "delete" || needsForceConfirm ? "dangerSolid" : "primary"}
            size="sm"
            data-testid="worktree-cleanup-confirm-btn"
            disabled={confirmDisabled}
            onClick={() => void handleConfirm()}
            className="px-3.5"
          >
            {confirmButtonText}
          </Button>
        </div>
      </div>
    </ModalBackdrop>
  );
};
