import React, { useEffect, useId, useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Loader2
} from "lucide-react";
import {
  sortClarifyingOptions,
  type ClarifyingQuestion
} from "@tracking-harness/protocol";
import type {
  PendingInterruptState
} from "../../store/useHarnessStore.js";
import {
  Button
} from "../../primitives/index.js";

export function isQuestionAnswered(
  q: ClarifyingQuestion,
  answers: Record<string, string | string[]>,
  freeText: Record<string, string>
): boolean {
  const custom = q.allowFreeText ? (freeText[q.id] ?? "").trim() : "";
  if (custom.length > 0) return true;
  const val = answers[q.id];
  if (q.multiSelect) {
    return Array.isArray(val) && val.length > 0;
  }
  return typeof val === "string" && val.trim().length > 0;
}

export function isClarificationValid(
  questions: ClarifyingQuestion[],
  answers: Record<string, string | string[]>,
  freeText: Record<string, string>
): boolean {
  return questions.length > 0 && questions.every((q) => isQuestionAnswered(q, answers, freeText));
}

/**
 * 判断步骤进度条中能否从当前题跳转到目标题：
 * - 允许回退到任意前序题目（即使当前题尚未作答）；
 * - 前进到后续题目时要求其前置所有题目均已作答。
 * @author ding.shichen
 */
export function canJumpToClarificationStep(
  questions: ClarifyingQuestion[],
  answers: Record<string, string | string[]>,
  freeText: Record<string, string>,
  currentIndex: number,
  targetIndex: number
): boolean {
  if (targetIndex < 0 || targetIndex >= questions.length || targetIndex === currentIndex) {
    return false;
  }
  if (targetIndex < currentIndex) {
    return true;
  }
  for (let i = 0; i < targetIndex; i += 1) {
    const question = questions[i];
    if (!question || !isQuestionAnswered(question, answers, freeText)) {
      return false;
    }
  }
  return true;
}

export function buildClarificationPayload(
  questions: ClarifyingQuestion[],
  answers: Record<string, string | string[]>,
  freeText: Record<string, string>
): Record<string, string | string[]> {
  const merged: Record<string, string | string[]> = {};
  for (const q of questions) {
    const custom = q.allowFreeText ? (freeText[q.id] ?? "").trim() : "";
    if (q.multiSelect) {
      const selected = Array.isArray(answers[q.id]) ? (answers[q.id] as string[]) : [];
      const combined = custom ? [...selected, custom] : [...selected];
      if (combined.length > 0) {
        merged[q.id] = combined;
      }
    } else if (custom) {
      merged[q.id] = custom;
    } else {
      const selected = answers[q.id];
      if (typeof selected === "string" && selected.trim().length > 0) {
        merged[q.id] = selected;
      }
    }
  }
  return merged;
}

export function useInterruptSubmit(
  interruptId: string,
  storeSubmitting: boolean,
  storeError: string | null
) {
  const [submittingAction, setSubmittingAction] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [dismissedStoreError, setDismissedStoreError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const currentIdRef = useRef(interruptId);

  useEffect(() => {
    currentIdRef.current = interruptId;
    setLocalError(null);
    setDismissedStoreError(null);
    return () => {
      currentIdRef.current = "";
    };
  }, [interruptId]);

  useEffect(() => {
    if (!storeError || storeError !== dismissedStoreError) {
      setDismissedStoreError(null);
    }
  }, [storeError, dismissedStoreError]);

  const clearError = () => {
    setLocalError(null);
    if (storeError) {
      setDismissedStoreError(storeError);
    }
  };

  const runAction = async (actionKey: string, task: () => Promise<void>) => {
    if (submittingRef.current || storeSubmitting) return;
    submittingRef.current = true;
    setSubmittingAction(actionKey);
    setLocalError(null);
    setDismissedStoreError(null);
    try {
      await task();
    } catch (err) {
      if (currentIdRef.current === interruptId) {
        setLocalError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (currentIdRef.current === interruptId) {
        submittingRef.current = false;
        setSubmittingAction(null);
      }
    }
  };

  const effectiveStoreError =
    storeError && storeError === dismissedStoreError ? null : storeError;

  return {
    isSubmitting: storeSubmitting || submittingAction !== null,
    submittingAction,
    displayError: localError ?? effectiveStoreError,
    clearError,
    runAction
  };
}

export const InterruptErrorAlert: React.FC<{ message: string | null }> = ({ message }) => {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="mt-3 break-words rounded-lg px-2.5 py-1.5 text-[11px] bg-diff-del-bg text-diff-del-fg"
    >
      {message}
    </div>
  );
};

export const InterruptActionButton: React.FC<{
  variant: "primary" | "secondary" | "ghost";
  disabled?: boolean;
  loading?: boolean;
  muted?: boolean;
  title?: string;
  "data-testid"?: string;
  onClick: () => void;
  children: React.ReactNode;
}> = ({
  variant,
  disabled = false,
  loading = false,
  muted = false,
  title,
  "data-testid": dataTestId,
  onClick,
  children
}) => {
  const buttonVariant =
    variant === "primary"
      ? muted
        ? "secondary"
        : "primary"
      : variant === "ghost"
        ? "ghost"
        : "secondary";
  const stateClasses =
    variant === "primary" && muted
      ? "bg-hover text-fg-muted border border-subtle"
      : variant === "secondary"
        ? "bg-hover text-fg border-0 font-normal"
        : "";

  return (
    <Button
      variant={buttonVariant}
      size="md"
      title={title}
      data-testid={dataTestId}
      disabled={disabled}
      loading={loading}
      onClick={onClick}
      className={`${variant === "primary" ? "px-3.5 py-1.5" : "px-3 py-1.5"} ${
        loading
          ? "cursor-wait opacity-75"
          : disabled
            ? "cursor-not-allowed opacity-65"
            : "hover:opacity-90"
      } ${stateClasses}`.trim()}
    >
      {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
      <span>{children}</span>
    </Button>
  );
};

export const ClarificationOptionIndicator: React.FC<{
  multiSelect: boolean;
  selected: boolean;
}> = ({ multiSelect, selected }) => (
  <span
    aria-hidden="true"
    className={`flex h-4 w-4 shrink-0 items-center justify-center border-[1.5px] ${
      multiSelect ? "rounded-[5px]" : "rounded-full"
    } ${selected ? "border-accent bg-accent" : "border-strong bg-transparent"}`}
  >
    {selected &&
      (multiSelect ? (
        <Check className="h-3 w-3 text-on-solid" strokeWidth={2.5} />
      ) : (
        <span className="h-1.5 w-1.5 rounded-full bg-on-solid" />
      ))}
  </span>
);

export const ClarificationCard: React.FC<{
  interrupt: Extract<PendingInterruptState, { kind: "clarification" }>;
  storeSubmitting: boolean;
  storeError: string | null;
  readOnly?: boolean;
  onSubmit: (answers: Record<string, string | string[]>) => Promise<void>;
  onCancel?: () => Promise<void>;
}> = ({ interrupt, storeSubmitting, storeError, readOnly = false, onSubmit, onCancel }) => {
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({});
  const [freeText, setFreeText] = useState<Record<string, string>>({});
  const [currentStepIndex, setCurrentStepIndex] = useState(0);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const freeTextInputId = useId();
  const { isSubmitting, submittingAction, displayError, clearError, runAction } =
    useInterruptSubmit(interrupt.interruptId, storeSubmitting, storeError);

  useEffect(() => {
    setAnswers({});
    setFreeText({});
    setCurrentStepIndex(0);
  }, [interrupt.interruptId]);

  const totalQuestions = interrupt.questions.length;
  if (totalQuestions === 0) return null;

  const isDisabled = isSubmitting || readOnly;
  const safeIndex = Math.min(currentStepIndex, totalQuestions - 1);
  const currentQuestion = interrupt.questions[safeIndex]!;
  const sortedOptions = sortClarifyingOptions(currentQuestion.options);
  const isFirstStep = safeIndex === 0;
  const isLastStep = safeIndex === totalQuestions - 1;
  const currentQuestionAnswered = isQuestionAnswered(currentQuestion, answers, freeText);
  const canSubmit = isClarificationValid(interrupt.questions, answers, freeText);

  const handleOptionSelect = (q: ClarifyingQuestion, optionId: string) => {
    if (isDisabled) return;
    clearError();
    if (q.multiSelect) {
      setAnswers((prev) => {
        const current = Array.isArray(prev[q.id]) ? (prev[q.id] as string[]) : [];
        const next = current.includes(optionId)
          ? current.filter((id) => id !== optionId)
          : [...current, optionId];
        return { ...prev, [q.id]: next };
      });
      return;
    }

    setAnswers((prev) => ({ ...prev, [q.id]: optionId }));
    // 单选切换为预设选项时清空自定义输入，避免视觉选中项与提交文本不一致
    setFreeText((prev) => {
      if (!prev[q.id]) return prev;
      const next = { ...prev };
      delete next[q.id];
      return next;
    });
  };

  const handleFreeTextChange = (q: ClarifyingQuestion, value: string) => {
    if (isDisabled) return;
    clearError();
    setFreeText((prev) => ({ ...prev, [q.id]: value }));
    if (!q.multiSelect && value.trim().length > 0) {
      setAnswers((prev) => {
        if (!(q.id in prev)) return prev;
        const next = { ...prev };
        delete next[q.id];
        return next;
      });
    }
  };

  const handlePrev = () => {
    if (isDisabled || isFirstStep) return;
    clearError();
    setCurrentStepIndex(safeIndex - 1);
  };

  const handleNext = () => {
    if (!currentQuestionAnswered || isDisabled || isLastStep) return;
    clearError();
    setCurrentStepIndex(safeIndex + 1);
  };

  const handleJumpToStep = (targetIndex: number) => {
    if (
      isDisabled ||
      !canJumpToClarificationStep(interrupt.questions, answers, freeText, safeIndex, targetIndex)
    ) {
      return;
    }
    clearError();
    setCurrentStepIndex(targetIndex);
  };

  const handleRadioKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, currentIdx: number) => {
    if (currentQuestion.multiSelect || isDisabled || sortedOptions.length === 0) return;
    let delta = 0;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") {
      delta = 1;
    } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
      delta = -1;
    } else {
      return;
    }
    e.preventDefault();
    const nextIdx = (currentIdx + delta + sortedOptions.length) % sortedOptions.length;
    const nextOption = sortedOptions[nextIdx];
    if (!nextOption) return;
    handleOptionSelect(currentQuestion, nextOption.id);
    optionRefs.current[nextIdx]?.focus();
  };

  const handleContinue = async () => {
    if (!canSubmit || isDisabled) return;
    const payload = buildClarificationPayload(interrupt.questions, answers, freeText);
    if (Object.keys(payload).length === 0) return;
    await runAction("clarify", () => onSubmit(payload));
  };

  const hasFreeText = Boolean(
    currentQuestion.allowFreeText && (freeText[currentQuestion.id] ?? "").trim().length > 0
  );

  return (
    <div
      data-testid="chat-clarification-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4 bg-elevated border border-strong shadow-popover"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-fg">
            {interrupt.title}
          </div>
          {interrupt.description && (
            <div className="mt-1 text-xs text-fg-secondary">
              {interrupt.description}
            </div>
          )}
        </div>
        {totalQuestions > 1 && (
          <span
            data-testid="clarification-step-counter"
            className="shrink-0 text-[11px] text-fg-muted"
          >
            第 {safeIndex + 1}/{totalQuestions} 题
          </span>
        )}
      </div>

      {totalQuestions > 1 && (
        <nav
          data-testid="clarification-step-progress"
          aria-label="澄清问题进度"
          className="mt-2.5 flex items-center gap-1.5"
        >
          {interrupt.questions.map((q, idx) => {
            const isCurrent = idx === safeIndex;
            const answered = isQuestionAnswered(q, answers, freeText);
            const canJump = canJumpToClarificationStep(
              interrupt.questions,
              answers,
              freeText,
              safeIndex,
              idx
            );
            return (
              <button
                key={q.id}
                type="button"
                data-testid={`clarification-step-dot-${idx}`}
                aria-label={`第 ${idx + 1} 题`}
                aria-current={isCurrent ? "step" : undefined}
                disabled={isDisabled || !canJump}
                onClick={() => handleJumpToStep(idx)}
                className="flex-1 rounded py-1.5 cursor-pointer disabled:cursor-default focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
              >
                <span
                  className={`block h-1.5 w-full rounded-full transition ${
                    isCurrent ? "bg-accent" : answered ? "bg-accent/45" : "bg-hover"
                  }`}
                />
              </button>
            );
          })}
        </nav>
      )}

      <div className="mt-3 space-y-3">
        <div key={currentQuestion.id} className="space-y-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="text-xs font-medium text-fg">
              {currentQuestion.question}
            </div>
            {currentQuestion.multiSelect && (
              <span className="text-[11px] text-fg-muted">
                可多选
              </span>
            )}
          </div>
          <div
            role={currentQuestion.multiSelect ? "group" : "radiogroup"}
            aria-label={currentQuestion.question}
            className="grid gap-1.5"
          >
            {sortedOptions.map((opt, optIdx) => {
              const selected = currentQuestion.multiSelect
                ? Array.isArray(answers[currentQuestion.id]) &&
                  (answers[currentQuestion.id] as string[]).includes(opt.id)
                : answers[currentQuestion.id] === opt.id;
              const selectedRadioIdx = !currentQuestion.multiSelect
                ? sortedOptions.findIndex((o) => answers[currentQuestion.id] === o.id)
                : -1;
              const radioTabIndex = !currentQuestion.multiSelect
                ? selectedRadioIdx === -1
                  ? optIdx === 0
                    ? 0
                    : -1
                  : selected
                    ? 0
                    : -1
                : undefined;
              return (
                <button
                  key={opt.id}
                  ref={(el) => {
                    optionRefs.current[optIdx] = el;
                  }}
                  type="button"
                  role={currentQuestion.multiSelect ? "checkbox" : "radio"}
                  aria-checked={selected}
                  tabIndex={radioTabIndex}
                  disabled={isDisabled}
                  onClick={() => handleOptionSelect(currentQuestion, opt.id)}
                  onKeyDown={(e) => handleRadioKeyDown(e, optIdx)}
                  className={`flex items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-xs disabled:cursor-not-allowed disabled:opacity-65 border ${selected ? "bg-accent-soft" : "bg-sidebar"} ${selected ? "border-accent" : "border-subtle"}`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <ClarificationOptionIndicator
                      multiSelect={currentQuestion.multiSelect}
                      selected={selected}
                    />
                    <span className="min-w-0">
                      <span
                        className="block break-words font-medium text-fg"
                      >
                        {opt.label}
                      </span>
                      {opt.description && (
                        <span
                          className="mt-0.5 block break-words text-[11px] text-fg-secondary"
                        >
                          {opt.description}
                        </span>
                      )}
                    </span>
                  </span>
                  {opt.recommended && (
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${selected ? "bg-accent" : "bg-accent-soft"} ${selected ? "text-on-solid" : "text-accent"}`}
                    >
                      推荐
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {currentQuestion.allowFreeText && (
            <div
              data-testid="clarification-freetext-section"
              className="mt-2.5 space-y-1.5 border-t border-subtle pt-2.5"
            >
              <label
                htmlFor={freeTextInputId}
                className="flex items-center justify-between gap-2 text-[11px] font-medium text-fg-secondary"
              >
                <span>{currentQuestion.multiSelect ? "补充自定义说明" : "或自定义回答"}</span>
                {!currentQuestion.multiSelect && (
                  <span className="font-normal text-fg-muted">
                    {hasFreeText ? "已启用自定义回答" : "输入后将替代上方选项"}
                  </span>
                )}
              </label>
              <input
                id={freeTextInputId}
                type="text"
                aria-label={`${currentQuestion.question} 的自定义回答`}
                placeholder="或输入自定义偏好..."
                disabled={isDisabled}
                value={freeText[currentQuestion.id] ?? ""}
                onChange={(e) => handleFreeTextChange(currentQuestion, e.target.value)}
                onKeyDown={(e) => {
                  if (isDisabled) return;
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (!isLastStep) {
                      handleNext();
                    } else {
                      void handleContinue();
                    }
                  }
                }}
                className={`w-full rounded-lg border bg-composer px-3 py-2 text-xs text-fg placeholder:text-fg-muted outline-none transition focus:border-accent disabled:cursor-not-allowed disabled:opacity-65 ${hasFreeText ? "border-accent" : "border-subtle"}`}
              />
            </div>
          )}
        </div>
      </div>

      <InterruptErrorAlert message={displayError} />

      {readOnly && (
        <div
          data-testid="interrupt-remote-readonly-notice"
          className="mt-2 text-xs text-fg-secondary"
        >
          当前会话正由其他设备控制，请先接管此会话后再确认。
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          {onCancel && (
            <InterruptActionButton
              variant="ghost"
              data-testid="clarification-cancel-btn"
              disabled={isDisabled}
              loading={submittingAction === "cancel"}
              onClick={() => void runAction("cancel", onCancel)}
            >
              取消
            </InterruptActionButton>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {totalQuestions > 1 && !isFirstStep && (
            <InterruptActionButton
              variant="secondary"
              data-testid="clarification-prev-btn"
              disabled={isDisabled}
              onClick={handlePrev}
            >
              <span className="inline-flex items-center gap-1">
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>上一题</span>
              </span>
            </InterruptActionButton>
          )}
          {!isLastStep ? (
            <InterruptActionButton
              variant="primary"
              data-testid="clarification-next-btn"
              disabled={!currentQuestionAnswered || isDisabled}
              muted={!currentQuestionAnswered && !isDisabled}
              onClick={handleNext}
            >
              <span className="inline-flex items-center gap-1">
                <span>下一题</span>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
            </InterruptActionButton>
          ) : (
            <InterruptActionButton
              variant="primary"
              data-testid="clarification-submit-btn"
              disabled={!canSubmit || isDisabled}
              loading={submittingAction === "clarify"}
              muted={!canSubmit && !isDisabled}
              onClick={() => void handleContinue()}
            >
              继续
            </InterruptActionButton>
          )}
        </div>
      </div>
    </div>
  );
};
