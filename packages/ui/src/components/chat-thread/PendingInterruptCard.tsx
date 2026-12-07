import React, { useEffect, useState } from "react";
import {
  useShallow
} from "zustand/react/shallow";
import {
  AlertTriangle,
  Monitor,
  MonitorPlay,
  Sparkles
} from "lucide-react";
import type {
  PermissionMode
} from "@tracking-harness/protocol";
import type {
  IPlatformBridge
} from "../../bridge/platform-bridge.js";
import {
  formatPermissionModeLabel,
  formatTakeoverReasonLabel,
  formatTakeoverTargetLabel
} from "../../utils/labels.js";
import {
  resolveRightPaneVisibility,
  resolveSessionControlRole,
  useHarnessStore,
  type PendingInterruptState
} from "../../store/useHarnessStore.js";
import {
  MarkdownContent
} from "../MarkdownContent.js";
import {
  Badge,
  Button
} from "../../primitives/index.js";
import {
  useInterruptSubmit,
  InterruptErrorAlert,
  InterruptActionButton,
  ClarificationCard
} from "./ClarificationCard.js";

export interface ApprovalSubmitOptions {
  editedArgs?: Record<string, unknown>;
  note?: string;
  rememberForSession?: boolean;
  switchPermissionMode?: PermissionMode;
}

export const ApprovalCard: React.FC<{
  interrupt: Extract<PendingInterruptState, { kind: "approval" }>;
  storeSubmitting: boolean;
  storeError: string | null;
  readOnly?: boolean;
  allowedPermissionModes?: readonly PermissionMode[];
  onSubmit: (
    decision: "approve" | "edit" | "reject",
    options?: ApprovalSubmitOptions
  ) => Promise<void>;
}> = ({
  interrupt,
  storeSubmitting,
  storeError,
  readOnly = false,
  allowedPermissionModes,
  onSubmit
}) => {
  const { isSubmitting, submittingAction, displayError, runAction } = useInterruptSubmit(
    interrupt.interruptId,
    storeSubmitting,
    storeError
  );
  const [rejectNote, setRejectNote] = useState("");

  const isAutoEscalation =
    interrupt.riskSource === "static_rule" ||
    interrupt.riskSource === "llm_classifier" ||
    interrupt.riskSource === "classifier_fallback";

  const canSwitchToAcceptEdits =
    interrupt.suggestSwitchMode === "accept_edits" &&
    (!allowedPermissionModes ||
      allowedPermissionModes.length === 0 ||
      allowedPermissionModes.includes("accept_edits"));

  const showAllowForSession = interrupt.canAllowForSession !== false;

  return (
    <div
      data-testid="chat-approval-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4 bg-elevated border border-accent"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <AlertTriangle className="h-4 w-4 shrink-0 text-accent" />
          <span>需要工具审批：{interrupt.toolName}</span>
        </div>
        {isAutoEscalation && (
          <Badge tone="warn" size="sm" data-testid="approval-risk-source-badge">
            {interrupt.riskSource === "classifier_fallback"
              ? "智能评估兜底"
              : "自动模式风险拦截"}
          </Badge>
        )}
      </div>

      {interrupt.riskReason ? (
        <div
          data-testid="approval-risk-reason"
          className="mt-2 rounded-xl bg-accent-soft px-3 py-2 text-xs text-fg"
        >
          {interrupt.riskReason}
        </div>
      ) : (
        <p className="mt-1 text-xs text-fg-secondary">{interrupt.description}</p>
      )}

      <pre className="font-code slim-scroll mt-2 max-h-36 overflow-auto rounded-lg p-2 text-[11px] bg-sidebar">
        {JSON.stringify(interrupt.args, null, 2)}
      </pre>

      <div className="mt-2.5">
        <input
          type="text"
          data-testid="approval-reject-note-input"
          aria-label="拒绝原因或修改建议"
          disabled={isSubmitting || readOnly}
          value={rejectNote}
          onChange={(e) => setRejectNote(e.target.value)}
          placeholder="可选：填写拒绝理由或调整建议给助手..."
          className="w-full rounded-xl border border-subtle bg-composer px-3 py-1.5 text-xs text-fg outline-none transition placeholder:text-fg-muted focus:border-accent disabled:opacity-50"
        />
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
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <InterruptActionButton
          variant="secondary"
          disabled={isSubmitting || readOnly}
          loading={submittingAction === "reject"}
          onClick={() =>
            void runAction("reject", () =>
              onSubmit("reject", rejectNote.trim() ? { note: rejectNote.trim() } : undefined)
            )
          }
        >
          拒绝
        </InterruptActionButton>
        {showAllowForSession && (
          <InterruptActionButton
            variant="secondary"
            data-testid="approval-allow-session-btn"
            disabled={isSubmitting || readOnly}
            loading={submittingAction === "approve_session"}
            onClick={() =>
              void runAction("approve_session", () =>
                onSubmit("approve", { rememberForSession: true })
              )
            }
          >
            本会话始终允许
          </InterruptActionButton>
        )}
        {canSwitchToAcceptEdits && (
          <InterruptActionButton
            variant="secondary"
            data-testid="approval-switch-accept-edits-btn"
            disabled={isSubmitting || readOnly}
            loading={submittingAction === "approve_accept_edits"}
            onClick={() =>
              void runAction("approve_accept_edits", () =>
                onSubmit("approve", { switchPermissionMode: "accept_edits" })
              )
            }
          >
            允许并切至自动接受编辑
          </InterruptActionButton>
        )}
        <InterruptActionButton
          variant="primary"
          disabled={isSubmitting || readOnly}
          loading={submittingAction === "approve"}
          onClick={() => void runAction("approve", () => onSubmit("approve"))}
        >
          批准执行
        </InterruptActionButton>
      </div>
    </div>
  );
};

export const PlanApprovalCard: React.FC<{
  interrupt: Extract<PendingInterruptState, { kind: "approval" }>;
  storeSubmitting: boolean;
  storeError: string | null;
  readOnly?: boolean;
  onSubmit: (
    decision: "approve" | "edit" | "reject",
    options?: ApprovalSubmitOptions
  ) => Promise<void>;
}> = ({ interrupt, storeSubmitting, storeError, readOnly = false, onSubmit }) => {
  const { isSubmitting, submittingAction, displayError, runAction } = useInterruptSubmit(
    interrupt.interruptId,
    storeSubmitting,
    storeError
  );
  const targetModes: PermissionMode[] =
    interrupt.availableTargetModes && interrupt.availableTargetModes.length > 0
      ? interrupt.availableTargetModes
      : ["auto", "accept_edits", "manual"];
  const [selectedMode, setSelectedMode] = useState<PermissionMode>(
    interrupt.suggestSwitchMode && targetModes.includes(interrupt.suggestSwitchMode)
      ? interrupt.suggestSwitchMode
      : targetModes[0]!
  );
  const [feedback, setFeedback] = useState("");

  useEffect(() => {
    const nextDefault =
      interrupt.suggestSwitchMode && targetModes.includes(interrupt.suggestSwitchMode)
        ? interrupt.suggestSwitchMode
        : targetModes[0]!;
    setSelectedMode(nextDefault);
    setFeedback("");
  }, [interrupt.interruptId, interrupt.suggestSwitchMode, targetModes.join(",")]);

  const planTitle = interrupt.planTitle || "实施计划";
  const planBody = interrupt.planContent || interrupt.description;

  return (
    <div
      data-testid="chat-plan-approval-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4 bg-elevated border border-accent"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <Sparkles className="h-4 w-4 shrink-0 text-accent" />
          <span>实施计划待确认：{planTitle}</span>
        </div>
        {interrupt.planFilePath && (
          <span
            data-testid="plan-approval-file-path"
            className="font-code rounded-md bg-sidebar border border-subtle px-2 py-0.5 text-[11px] text-fg-secondary"
          >
            {interrupt.planFilePath}
          </span>
        )}
      </div>

      <div
        data-testid="plan-approval-content"
        className="slim-scroll mt-2.5 max-h-80 overflow-auto rounded-xl bg-sidebar border border-subtle p-3 text-xs leading-relaxed text-fg"
      >
        <MarkdownContent content={planBody} />
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-fg-secondary">批准后切换执行模式：</span>
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="批准后执行模式">
          {targetModes.map((mode) => {
            const active = selectedMode === mode;
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={active}
                data-testid={`plan-target-mode-${mode}`}
                disabled={isSubmitting || readOnly}
                onClick={() => setSelectedMode(mode)}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium transition border cursor-pointer disabled:opacity-50 ${
                  active
                    ? "bg-accent-soft text-accent border-accent"
                    : "bg-sidebar text-fg-secondary border-subtle hover:bg-hover hover:text-fg"
                }`}
              >
                {formatPermissionModeLabel(mode)}
              </button>
            );
          })}
        </div>
      </div>

      <div className="mt-2.5">
        <input
          type="text"
          data-testid="plan-revision-feedback-input"
          aria-label="计划修改意见"
          disabled={isSubmitting || readOnly}
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          placeholder="如需调整方案，可在此输入修改意见后退回继续规划..."
          className="w-full rounded-xl border border-subtle bg-composer px-3 py-1.5 text-xs text-fg outline-none transition placeholder:text-fg-muted focus:border-accent disabled:opacity-50"
        />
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

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <InterruptActionButton
          variant="secondary"
          data-testid="plan-reject-btn"
          disabled={isSubmitting || readOnly}
          loading={submittingAction === "reject"}
          onClick={() =>
            void runAction("reject", () =>
              onSubmit("reject", feedback.trim() ? { note: feedback.trim() } : undefined)
            )
          }
        >
          退回修改计划
        </InterruptActionButton>
        <InterruptActionButton
          variant="primary"
          data-testid="plan-approve-btn"
          disabled={isSubmitting || readOnly}
          loading={submittingAction === "approve"}
          onClick={() =>
            void runAction("approve", () =>
              onSubmit("approve", { switchPermissionMode: selectedMode })
            )
          }
        >
          批准并按「{formatPermissionModeLabel(selectedMode)}」执行
        </InterruptActionButton>
      </div>
    </div>
  );
};

export const TakeoverCard: React.FC<{
  interrupt: Extract<PendingInterruptState, { kind: "takeover" }>;
  platformBridge: IPlatformBridge;
  storeSubmitting: boolean;
  storeError: string | null;
  readOnly?: boolean;
  onSubmit: (resolution: "resumed" | "aborted") => Promise<void>;
}> = ({ interrupt, platformBridge, storeSubmitting, storeError, readOnly = false, onSubmit }) => {
  const openPanels = useHarnessStore((s) => s.openPanels);
  const activeArtifactId = useHarnessStore((s) => s.activeArtifactId);
  const openBrowserPanel = useHarnessStore((s) => s.openBrowserPanel);
  const { showBrowser } = resolveRightPaneVisibility(openPanels, activeArtifactId);
  const { isSubmitting, submittingAction, displayError, runAction } = useInterruptSubmit(
    interrupt.interruptId,
    storeSubmitting,
    storeError
  );
  const screenshotSrc = interrupt.screenshotBase64
    ? /^data:image\//i.test(interrupt.screenshotBase64)
      ? interrupt.screenshotBase64
      : `data:image/png;base64,${interrupt.screenshotBase64}`
    : null;
  const canOpenExternal =
    Boolean(platformBridge.openExternalUrl) && /^https?:\/\//i.test(interrupt.url.trim());

  return (
    <div
      data-testid="chat-takeover-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4 bg-elevated border border-accent"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold">
          {interrupt.target === "desktop" ? (
            <Monitor className="h-4 w-4 text-accent" aria-hidden="true" />
          ) : (
            <MonitorPlay className="h-4 w-4 text-accent" aria-hidden="true" />
          )}
          <span>需要人工接管（{formatTakeoverReasonLabel(interrupt.reason)}）</span>
          <Badge tone="neutral" size="xs">
            {formatTakeoverTargetLabel(interrupt.target)}
          </Badge>
        </div>
        <span
          title={interrupt.url}
          className="font-code max-w-[260px] truncate text-xs text-fg-muted"
        >
          {interrupt.url}
        </span>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-fg-secondary">
        {interrupt.message}
      </p>

      {!showBrowser && screenshotSrc && (
        <img
          alt="接管页面截图"
          src={screenshotSrc}
          className="mt-3 max-h-52 rounded-xl border border-subtle object-contain bg-sidebar"
        />
      )}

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
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="soft"
            size="sm"
            data-testid="takeover-card-open-pane-btn"
            onClick={() => openBrowserPanel("browser")}
          >
            {showBrowser ? "查看接管画面" : "打开接管画面"}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            data-testid="takeover-card-open-desktop-btn"
            onClick={() => openBrowserPanel("desktop")}
          >
            接手桌面
          </Button>
          {canOpenExternal && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void platformBridge.openExternalUrl?.(interrupt.url)}
            >
              外部浏览器打开
            </Button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <InterruptActionButton
            variant="secondary"
            disabled={isSubmitting || readOnly}
            loading={submittingAction === "aborted"}
            onClick={() => void runAction("aborted", () => onSubmit("aborted"))}
          >
            取消接管
          </InterruptActionButton>
          <InterruptActionButton
            variant="primary"
            disabled={isSubmitting || readOnly}
            loading={submittingAction === "resumed"}
            onClick={() => void runAction("resumed", () => onSubmit("resumed"))}
          >
            交还继续
          </InterruptActionButton>
        </div>
      </div>
    </div>
  );
};


interface PendingInterruptBodyProps {
  pendingInterrupt: PendingInterruptState;
  platformBridge: IPlatformBridge;
}

const PendingInterruptBody: React.FC<PendingInterruptBodyProps> = ({
  pendingInterrupt,
  platformBridge
}) => {
  const {
    interruptSubmitting,
    interruptError,
    clientId,
    activeSessionStatus,
    activeSessionControl,
    sessionControlTakenOverBy,
    effectiveCatalog,
    submitClarification,
    submitApproval,
    submitTakeover
  } = useHarnessStore(
    useShallow((s) => ({
      interruptSubmitting: s.interruptSubmitting,
      interruptError: s.interruptError,
      clientId: s.clientId,
      activeSessionStatus: s.activeSessionStatus,
      activeSessionControl: s.activeSessionControl,
      sessionControlTakenOverBy: s.sessionControlTakenOverBy,
      effectiveCatalog: s.effectiveCatalog,
      submitClarification: s.submitClarification,
      submitApproval: s.submitApproval,
      submitTakeover: s.submitTakeover
    }))
  );

  const isRemoteReadOnly =
    resolveSessionControlRole({
      clientId,
      activeSessionStatus,
      activeSessionControl,
      sessionControlTakenOverBy
    }) !== "controller";

  if (pendingInterrupt.kind === "clarification") {
    return (
      <ClarificationCard
        key={pendingInterrupt.interruptId}
        interrupt={pendingInterrupt}
        storeSubmitting={interruptSubmitting}
        storeError={interruptError}
        readOnly={isRemoteReadOnly}
        onSubmit={submitClarification}
      />
    );
  }

  if (pendingInterrupt.kind === "approval") {
    if (pendingInterrupt.approvalKind === "plan") {
      return (
        <PlanApprovalCard
          key={pendingInterrupt.interruptId}
          interrupt={pendingInterrupt}
          storeSubmitting={interruptSubmitting}
          storeError={interruptError}
          readOnly={isRemoteReadOnly}
          onSubmit={submitApproval}
        />
      );
    }
    return (
      <ApprovalCard
        key={pendingInterrupt.interruptId}
        interrupt={pendingInterrupt}
        storeSubmitting={interruptSubmitting}
        storeError={interruptError}
        readOnly={isRemoteReadOnly}
        allowedPermissionModes={effectiveCatalog?.policy?.allowedPermissionModes}
        onSubmit={submitApproval}
      />
    );
  }

  return (
    <TakeoverCard
      key={pendingInterrupt.interruptId}
      interrupt={pendingInterrupt}
      platformBridge={platformBridge}
      storeSubmitting={interruptSubmitting}
      storeError={interruptError}
      readOnly={false}
      onSubmit={submitTakeover}
    />
  );
};

export const PendingInterruptCard: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const pendingInterrupt = useHarnessStore((s) => s.pendingInterrupt);
  if (!pendingInterrupt) return null;
  return (
    <PendingInterruptBody
      pendingInterrupt={pendingInterrupt}
      platformBridge={platformBridge}
    />
  );
};
