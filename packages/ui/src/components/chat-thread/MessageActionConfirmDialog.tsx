import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  Loader2
} from "lucide-react";
import {
  useHarnessStore
} from "../../store/useHarnessStore.js";
import {
  ModalBackdrop
} from "../Modals.js";
import type {
  MessageActionDialogState
} from "./chat-thread-helpers.js";

export const MessageActionConfirmDialog: React.FC<{
  modal: MessageActionDialogState;
  onClose: () => void;
}> = ({ modal, onClose }) => {
  const editAndResendMessage = useHarnessStore((s) => s.editAndResendMessage);
  const regenerateMessage = useHarnessStore((s) => s.regenerateMessage);
  const rewindSession = useHarnessStore((s) => s.rewindSession);
  const [restoreFiles, setRestoreFiles] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const hasAffectedFiles = modal.affectedFiles.length > 0;

  useEffect(() => {
    setRestoreFiles(false);
    setSubmitting(false);
  }, [modal]);

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const shouldRestore = hasAffectedFiles ? restoreFiles : false;
      let ok = false;
      if (modal.kind === "edit") {
        ok = await editAndResendMessage({
          messageId: modal.messageId,
          content: modal.editedContent ?? "",
          attachments: modal.attachments,
          restoreFiles: shouldRestore
        });
      } else if (modal.kind === "regenerate") {
        ok = await regenerateMessage({
          messageId: modal.messageId,
          userMessageId: modal.userMessageId,
          restoreFiles: shouldRestore
        });
      } else {
        ok = await rewindSession({
          checkpointId: modal.checkpointId,
          beforeMessageId: modal.beforeMessageId,
          restoreFiles: shouldRestore
        });
      }
      if (ok) {
        modal.onConfirmedSuccess?.();
        onClose();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalBackdrop title={modal.title} onClose={onClose} maxWidthClass="max-w-lg">
      <div className="space-y-4 text-sm" data-testid="message-action-dialog">
        <p className="leading-relaxed text-fg">
          {modal.description}
        </p>

        {/* 非文件类外部副作用不可自动撤回明确警示 */}
        <div
          role="note"
          data-testid="rewind-nonfile-warning"
          className="flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-xs leading-relaxed bg-sidebar border border-strong text-fg-secondary"
        >
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-warn"
            aria-hidden="true"
          />
          <span>
            注意：检查点与文件还原仅覆盖由文件工具记录的工作区文件快照；外部网络请求、数据库写入、第三方 API 或 Shell 产生的外部副作用无法自动撤回。
          </span>
        </div>

        {/* 受影响文件列表 */}
        <div
          className="rounded-xl p-3 bg-composer border border-subtle"
        >
          <div
            className="mb-2 flex items-center justify-between text-xs font-medium text-fg-secondary"
          >
            <span>受影响的工作区文件变更（{modal.affectedFiles.length}）</span>
            <span>受影响回合：{modal.affectedTurnCount}</span>
          </div>
          {hasAffectedFiles ? (
            <ul className="slim-scroll max-h-36 space-y-1.5 overflow-y-auto text-xs">
              {modal.affectedFiles.map((file) => (
                <li
                  key={file.filePath}
                  className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 bg-canvas border border-subtle"
                >
                  <span className="font-code min-w-0 truncate" title={file.filePath}>
                    {file.filePath}
                  </span>
                  <span className="font-code shrink-0 text-[11px]">
                    {file.willDelete ? (
                      <span className="text-diff-del-fg">新建文件（还原将删除）</span>
                    ) : (
                      <>
                        <span className="text-diff-add-fg">+{file.additions}</span>{" "}
                        <span className="text-diff-del-fg">-{file.deletions}</span>
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-fg-muted">
              该范围内未检测到工作区文件变更记录。
            </p>
          )}
        </div>

        {/* 回退模式单选 */}
        <div role="radiogroup" aria-label="选择回退策略" className="space-y-2">
          <label
            data-testid="rewind-mode-chat-only"
            className={`flex cursor-pointer items-start gap-2.5 rounded-xl px-3.5 py-2.5 transition border ${!restoreFiles ? "bg-accent-soft" : "bg-sidebar"} ${!restoreFiles ? "border-accent" : "border-subtle"}`}
          >
            <input
              type="radio"
              name="rewind-restore-mode"
              className="mt-0.5 shrink-0"
              checked={!restoreFiles}
              onChange={() => setRestoreFiles(false)}
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-fg">
                仅回退对话
              </div>
              <div className="mt-0.5 text-[11px] text-fg-secondary">
                仅裁剪对话历史与检查点状态，保留当前工作区中的全部文件修改。
              </div>
            </div>
          </label>

          <label
            data-testid="rewind-mode-restore-files"
            className={`flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 transition ${
              hasAffectedFiles ? "cursor-pointer" : "cursor-not-allowed opacity-55"
            } border ${restoreFiles && hasAffectedFiles ? "bg-accent-soft" : "bg-sidebar"} ${restoreFiles && hasAffectedFiles ? "border-accent" : "border-subtle"}`}
          >
            <input
              type="radio"
              name="rewind-restore-mode"
              className="mt-0.5 shrink-0"
              disabled={!hasAffectedFiles}
              checked={restoreFiles && hasAffectedFiles}
              onChange={() => {
                if (hasAffectedFiles) setRestoreFiles(true);
              }}
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-fg">
                回退对话并还原该回合文件变更
              </div>
              <div className="mt-0.5 text-[11px] text-fg-secondary">
                {hasAffectedFiles
                  ? `将受影响的 ${modal.affectedFiles.length} 个文件恢复到修改前内容（回合内新建的文件将被移除）。`
                  : "当前范围内无文件变更快照可还原。"}
              </div>
            </div>
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="rounded-lg px-3 py-1.5 text-xs font-medium transition hover:opacity-85 disabled:opacity-50 bg-sidebar border border-subtle text-fg-secondary"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="message-action-confirm-btn"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition hover:opacity-90 disabled:opacity-50 bg-accent text-on-solid"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            <span>{modal.confirmLabel}</span>
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
};
