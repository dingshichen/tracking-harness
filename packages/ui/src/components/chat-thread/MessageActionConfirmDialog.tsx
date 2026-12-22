import React, { useEffect, useRef, useState } from "react";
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

function getFallbackActionError(kind: MessageActionDialogState["kind"]): string {
  switch (kind) {
    case "edit":
      return "编辑重发未能完成，请稍后重试。";
    case "regenerate":
      return "重新生成未能完成，请稍后重试。";
    default:
      return "回退操作未能完成，请稍后重试。";
  }
}

const DialogRadioDot: React.FC<{ selected: boolean }> = ({ selected }) => (
  <span
    aria-hidden="true"
    className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-[1.5px] transition ${
      selected ? "border-accent bg-accent" : "border-strong bg-transparent"
    }`}
  >
    {selected && <span className="h-1.5 w-1.5 rounded-full bg-on-solid" />}
  </span>
);

/**
 * 消息编辑重发、重新生成与检查点回退的二次确认弹窗：
 * - 无文件变更的纯文本对话采用清爽精简的单步确认；
 * - 涉及工作区文件变更时展示受影响文件清单、自定义语义单选策略与外部副作用提示；
 * - 提交中锁定关闭（遮罩、Esc、关闭与取消按钮），失败时在弹窗内直接给出中文错误反馈。
 *
 * @author ding.shichen
 */
export const MessageActionConfirmDialog: React.FC<{
  modal: MessageActionDialogState;
  onClose: () => void;
}> = ({ modal, onClose }) => {
  const editAndResendMessage = useHarnessStore((s) => s.editAndResendMessage);
  const regenerateMessage = useHarnessStore((s) => s.regenerateMessage);
  const rewindSession = useHarnessStore((s) => s.rewindSession);
  const [restoreFiles, setRestoreFiles] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const chatOnlyBtnRef = useRef<HTMLButtonElement>(null);
  const restoreFilesBtnRef = useRef<HTMLButtonElement>(null);

  const hasAffectedFiles = modal.affectedFiles.length > 0;

  useEffect(() => {
    setRestoreFiles(false);
    setSubmitting(false);
    setErrorMessage(null);
  }, [modal]);

  // 提交中同步禁用 ModalBackdrop 头部关闭按钮，防止通过视觉/键盘触发强关
  useEffect(() => {
    const dialogEl = bodyRef.current?.closest('[role="dialog"]');
    const closeBtn = dialogEl?.querySelector<HTMLButtonElement>('button[aria-label="关闭弹窗"]');
    if (!closeBtn) return;
    closeBtn.disabled = submitting;
    closeBtn.classList.toggle("opacity-50", submitting);
    closeBtn.classList.toggle("cursor-not-allowed", submitting);
    return () => {
      closeBtn.disabled = false;
      closeBtn.classList.remove("opacity-50", "cursor-not-allowed");
    };
  }, [submitting]);

  const handleRequestClose = () => {
    if (submitting) return;
    onClose();
  };

  const handleRadioKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (submitting || !hasAffectedFiles) return;
    if (
      e.key === "ArrowDown" ||
      e.key === "ArrowRight" ||
      e.key === "ArrowUp" ||
      e.key === "ArrowLeft"
    ) {
      e.preventDefault();
      setErrorMessage(null);
      const nextRestore = !restoreFiles;
      setRestoreFiles(nextRestore);
      (nextRestore ? restoreFilesBtnRef.current : chatOnlyBtnRef.current)?.focus();
    }
  };

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    setErrorMessage(null);
    const prevToastId = useHarnessStore.getState().toastMessage?.id ?? null;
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
      } else {
        const latestToast = useHarnessStore.getState().toastMessage;
        const detail =
          latestToast && latestToast.id !== prevToastId && latestToast.text.trim()
            ? latestToast.text.trim()
            : getFallbackActionError(modal.kind);
        setErrorMessage(detail);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message.trim() : String(err).trim();
      setErrorMessage(msg || getFallbackActionError(modal.kind));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalBackdrop
      title={modal.title}
      onClose={handleRequestClose}
      maxWidthClass={hasAffectedFiles ? "max-w-lg" : "max-w-md"}
    >
      <div
        ref={bodyRef}
        className="space-y-4 text-sm"
        data-testid="message-action-dialog"
        data-has-affected-files={hasAffectedFiles ? "true" : "false"}
      >
        <div className="space-y-1.5">
          <p className="leading-relaxed text-fg">{modal.description}</p>
          {!hasAffectedFiles && modal.affectedTurnCount > 0 && (
            <p className="text-xs text-fg-muted">
              涉及 {modal.affectedTurnCount} 个对话回合，不会修改工作区文件。
            </p>
          )}
        </div>

        {hasAffectedFiles && (
          <>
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
            <div className="rounded-xl p-3 bg-composer border border-subtle">
              <div className="mb-2 flex items-center justify-between text-xs font-medium text-fg-secondary">
                <span>受影响的工作区文件变更（{modal.affectedFiles.length}）</span>
                <span>受影响回合：{modal.affectedTurnCount}</span>
              </div>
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
            </div>

            {/* 回退模式自定义单选 */}
            <div role="radiogroup" aria-label="选择回退策略" className="space-y-2">
              <button
                ref={chatOnlyBtnRef}
                type="button"
                role="radio"
                aria-checked={!restoreFiles}
                tabIndex={!restoreFiles ? 0 : -1}
                disabled={submitting}
                data-testid="rewind-mode-chat-only"
                onClick={() => {
                  setErrorMessage(null);
                  setRestoreFiles(false);
                }}
                onKeyDown={handleRadioKeyDown}
                className={`flex w-full cursor-pointer items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-left transition border disabled:cursor-not-allowed disabled:opacity-60 ${
                  !restoreFiles ? "bg-accent-soft border-accent" : "bg-sidebar border-subtle"
                }`}
              >
                <DialogRadioDot selected={!restoreFiles} />
                <div className="min-w-0">
                  <div className="text-xs font-medium text-fg">仅回退对话</div>
                  <div className="mt-0.5 text-[11px] text-fg-secondary">
                    仅裁剪对话历史与检查点状态，保留当前工作区中的全部文件修改。
                  </div>
                </div>
              </button>

              <button
                ref={restoreFilesBtnRef}
                type="button"
                role="radio"
                aria-checked={restoreFiles}
                tabIndex={restoreFiles ? 0 : -1}
                disabled={submitting}
                data-testid="rewind-mode-restore-files"
                onClick={() => {
                  setErrorMessage(null);
                  setRestoreFiles(true);
                }}
                onKeyDown={handleRadioKeyDown}
                className={`flex w-full cursor-pointer items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-left transition border disabled:cursor-not-allowed disabled:opacity-60 ${
                  restoreFiles ? "bg-accent-soft border-accent" : "bg-sidebar border-subtle"
                }`}
              >
                <DialogRadioDot selected={restoreFiles} />
                <div className="min-w-0">
                  <div className="text-xs font-medium text-fg">
                    回退对话并还原该回合文件变更
                  </div>
                  <div className="mt-0.5 text-[11px] text-fg-secondary">
                    将受影响的 {modal.affectedFiles.length} 个文件恢复到修改前内容（回合内新建的文件将被移除）。
                  </div>
                </div>
              </button>
            </div>
          </>
        )}

        {errorMessage && (
          <div
            role="alert"
            data-testid="message-action-error"
            className="break-words rounded-xl px-3 py-2 text-xs bg-diff-del-bg text-diff-del-fg"
          >
            {errorMessage}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={handleRequestClose}
            className="rounded-lg px-3 py-1.5 text-xs font-medium transition hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-50 bg-sidebar border border-subtle text-fg-secondary"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="message-action-confirm-btn"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 bg-accent text-on-solid"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            <span>{modal.confirmLabel}</span>
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
};
