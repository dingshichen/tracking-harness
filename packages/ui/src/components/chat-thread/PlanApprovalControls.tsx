import React, { useMemo } from "react";
import { X } from "lucide-react";
import type { PermissionMode } from "@tracking-harness/protocol";
import { Select } from "../../primitives/index.js";
import {
  resolveDefaultPlanTargetMode,
  resolvePlanTargetModes,
  useHarnessStore,
  type PendingInterruptState
} from "../../store/useHarnessStore.js";
import { formatPermissionModeLabel } from "../../utils/labels.js";
import {
  InterruptActionButton,
  InterruptErrorAlert,
  useInterruptSubmit
} from "./ClarificationCard.js";
import type { ApprovalSubmitOptions } from "./PendingInterruptCard.js";

export interface PlanApprovalControlsProps {
  interrupt: Extract<PendingInterruptState, { kind: "approval" }>;
  storeSubmitting: boolean;
  storeError: string | null;
  readOnly?: boolean;
  testIdPrefix?: "plan" | "plan-pane";
  onSubmit: (
    decision: "approve" | "edit" | "reject",
    options?: ApprovalSubmitOptions
  ) => Promise<void>;
}

/**
 * 实施计划审批共享操作栏（左侧紧凑卡片与右侧计划分屏共用，执行模式与修改意见草稿双向实时同步）。
 * @author ding.shichen
 */
export const PlanApprovalControls: React.FC<PlanApprovalControlsProps> = ({
  interrupt,
  storeSubmitting,
  storeError,
  readOnly = false,
  testIdPrefix = "plan",
  onSubmit
}) => {
  const planApprovalDraft = useHarnessStore((s) => s.planApprovalDraft);
  const setPlanApprovalDraft = useHarnessStore((s) => s.setPlanApprovalDraft);
  const { isSubmitting, submittingAction, displayError, clearError, runAction } =
    useInterruptSubmit(interrupt.interruptId, storeSubmitting, storeError);

  const targetModes = useMemo(() => resolvePlanTargetModes(interrupt), [interrupt]);
  const defaultMode = useMemo(() => resolveDefaultPlanTargetMode(interrupt), [interrupt]);

  const syncedDraft =
    planApprovalDraft && planApprovalDraft.interruptId === interrupt.interruptId
      ? planApprovalDraft
      : null;
  const selectedMode: PermissionMode =
    syncedDraft && targetModes.includes(syncedDraft.selectedMode)
      ? syncedDraft.selectedMode
      : defaultMode;
  const feedback = syncedDraft?.feedback ?? "";

  const trimmedFeedback = feedback.trim();
  const hasFeedback = trimmedFeedback.length > 0;
  const isDisabled = isSubmitting || readOnly;
  const approveBlockedByFeedback = hasFeedback;
  const approveDisabledTitle = approveBlockedByFeedback
    ? "已填写修改意见，请先清空后再批准，或点击「发送修改意见」"
    : undefined;

  const modeOptions = useMemo(
    () =>
      targetModes.map((mode) => ({
        value: mode,
        label: formatPermissionModeLabel(mode)
      })),
    [targetModes]
  );

  const triggerReject = () => {
    if (isDisabled) return;
    void runAction("reject", () =>
      onSubmit("reject", trimmedFeedback ? { note: trimmedFeedback } : undefined)
    );
  };

  const triggerApprove = () => {
    if (isDisabled || approveBlockedByFeedback) return;
    void runAction("approve", () =>
      onSubmit("approve", { switchPermissionMode: selectedMode })
    );
  };

  return (
    <div className="space-y-2">
      <div className="relative flex items-center">
        <input
          type="text"
          data-testid={`${testIdPrefix}-revision-feedback-input`}
          aria-label="计划修改意见"
          disabled={isDisabled}
          value={feedback}
          onChange={(e) => {
            clearError();
            setPlanApprovalDraft({
              interruptId: interrupt.interruptId,
              selectedMode,
              feedback: e.target.value
            });
          }}
          onKeyDown={(e) => {
            if (isDisabled || e.nativeEvent.isComposing) return;
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey || hasFeedback)) {
              e.preventDefault();
              triggerReject();
            }
          }}
          placeholder="输入修改意见（选填），按 Enter 退回修订..."
          className="w-full rounded-lg border border-subtle bg-composer py-1.5 pl-2.5 pr-7 text-xs text-fg outline-none transition placeholder:text-fg-muted focus:border-strong disabled:opacity-50"
        />
        {hasFeedback && !isDisabled && (
          <button
            type="button"
            data-testid={`${testIdPrefix}-clear-feedback-btn`}
            aria-label="清空修改意见"
            onClick={() => {
              clearError();
              setPlanApprovalDraft({
                interruptId: interrupt.interruptId,
                selectedMode,
                feedback: ""
              });
            }}
            className="absolute right-1.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded text-fg-muted transition hover:bg-hover hover:text-fg"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        )}
      </div>

      <InterruptErrorAlert message={displayError} />

      {readOnly && (
        <div
          data-testid="interrupt-remote-readonly-notice"
          className="text-xs text-fg-secondary"
        >
          当前会话正由其他设备控制，请先接管此会话后再确认。
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Select
            value={selectedMode}
            options={modeOptions}
            disabled={isDisabled}
            variant="subtle"
            controlSize="xs"
            placement="top-start"
            alignWidth="content"
            aria-label="批准后执行模式"
            data-testid={`${testIdPrefix}-target-mode-select`}
            menuTestId={`${testIdPrefix}-target-mode-menu`}
            renderTriggerLabel={(opt) => (
              <span className="text-xs text-fg-secondary">
                批准后：<span className="font-medium text-fg">{opt?.label ?? formatPermissionModeLabel(selectedMode)}</span>
              </span>
            )}
            onValueChange={(nextVal) => {
              clearError();
              setPlanApprovalDraft({
                interruptId: interrupt.interruptId,
                selectedMode: nextVal as PermissionMode,
                feedback
              });
            }}
            className="border border-subtle px-2 py-1 text-xs hover:border-strong"
          />
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <InterruptActionButton
            variant={hasFeedback ? "primary" : "secondary"}
            data-testid={`${testIdPrefix}-reject-btn`}
            disabled={isDisabled}
            loading={submittingAction === "reject"}
            onClick={triggerReject}
          >
            {hasFeedback ? "发送修改意见" : "直接退回"}
          </InterruptActionButton>
          <InterruptActionButton
            variant="primary"
            data-testid={`${testIdPrefix}-approve-btn`}
            disabled={isDisabled || approveBlockedByFeedback}
            muted={approveBlockedByFeedback && !isSubmitting}
            title={approveDisabledTitle}
            loading={submittingAction === "approve"}
            onClick={triggerApprove}
          >
            批准执行
          </InterruptActionButton>
        </div>
      </div>
    </div>
  );
};
