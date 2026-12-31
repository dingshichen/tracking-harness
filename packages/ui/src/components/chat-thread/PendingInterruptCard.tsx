import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  useShallow
} from "zustand/react/shallow";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Maximize2,
  Monitor,
  MonitorPlay,
  PanelRightClose
} from "lucide-react";
import type {
  PermissionMode
} from "@tracking-harness/protocol";
import type {
  IPlatformBridge
} from "../../bridge/platform-bridge.js";
import {
  formatTakeoverReasonLabel,
  formatTakeoverTargetLabel,
  redactUrlForDisplay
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
  copyTextToClipboard
} from "../ContextMenu.js";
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
import { PlanApprovalControls } from "./PlanApprovalControls.js";

export interface ApprovalSubmitOptions {
  editedArgs?: Record<string, unknown>;
  note?: string;
  rememberForSession?: boolean;
  switchPermissionMode?: PermissionMode;
}

interface ApprovalDetailItem {
  label: string;
  value: string;
  mono?: boolean;
}

interface ApprovalReadableSummary {
  actionLabel: string;
  details: ApprovalDetailItem[];
  hasRawArgs: boolean;
  formattedJson: string;
}

const APPROVAL_SENSITIVE_KEY_RE =
  /(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|private[_-]?key)/i;

function pickStringArg(args: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return "";
}

function summarizeMultilineContent(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const firstNonEmpty = lines.find((l) => l.trim().length > 0)?.trim() ?? "";
  const preview =
    firstNonEmpty.length > 64 ? `${firstNonEmpty.slice(0, 63)}…` : firstNonEmpty;
  const meta = `共 ${lines.length} 行（${raw.length} 字符）`;
  return preview ? `${meta} · ${preview}` : meta;
}

/**
 * 将审批工具名称与参数提炼为可读动作名称与关键目标摘要，避免审批时只能硬读原始 JSON 块。
 *
 * @author ding.shichen
 */
function buildApprovalReadableSummary(
  toolName: string,
  rawArgs: Record<string, unknown> | undefined
): ApprovalReadableSummary {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const entries = Object.entries(args).filter(([, v]) => v !== undefined);
  const hasRawArgs = entries.length > 0;
  const formattedJson = hasRawArgs ? JSON.stringify(args, null, 2) : "";

  const normalizedName = toolName.trim().toLowerCase();
  const command = pickStringArg(args, ["command", "cmd"]);
  const cwd = pickStringArg(args, ["cwd", "workdir", "working_directory"]);
  const filePath = pickStringArg(args, [
    "file_path",
    "path",
    "target_file",
    "filePath",
    "destination"
  ]);
  const url = pickStringArg(args, ["url", "uri", "endpoint"]);
  const query = pickStringArg(args, ["query", "pattern", "glob"]);
  const description = pickStringArg(args, ["description", "reason", "title"]);
  const content = pickStringArg(args, ["content", "new_string", "text"]);
  const selector = pickStringArg(args, ["selector", "element", "ref"]);

  let actionLabel = "执行工具操作";
  if (normalizedName === "execute" || normalizedName === "run_shell" || normalizedName === "bash") {
    actionLabel = args.run_in_background === true ? "后台执行终端命令" : "执行终端命令";
  } else if (normalizedName === "run_skill_script") {
    actionLabel = args.run_in_background === true ? "后台运行技能脚本" : "运行技能脚本";
  } else if (normalizedName === "write_file") {
    actionLabel = "写入工作区文件";
  } else if (normalizedName === "edit_file") {
    actionLabel = "修改工作区文件";
  } else if (normalizedName === "delete_file" || normalizedName === "delete") {
    actionLabel = "删除工作区文件";
  } else if (normalizedName === "read_file") {
    actionLabel = "读取工作区文件";
  } else if (normalizedName === "deliver_file") {
    actionLabel = "交付工作区文件";
  } else if (normalizedName === "web_fetch") {
    actionLabel = "抓取网页内容";
  } else if (normalizedName === "web_search") {
    actionLabel = "搜索网页信息";
  } else if (normalizedName === "browser_navigate") {
    actionLabel = "浏览器访问网页";
  } else if (normalizedName === "browser_click") {
    actionLabel = "浏览器点击元素";
  } else if (normalizedName === "browser_type") {
    actionLabel = "浏览器输入文本";
  } else if (normalizedName.startsWith("browser_")) {
    actionLabel = "执行浏览器操作";
  } else if (normalizedName.includes("__")) {
    const [server] = toolName.split("__");
    actionLabel = `调用 ${server || "外部"} MCP 工具`;
  }

  const details: ApprovalDetailItem[] = [];
  if (normalizedName === "run_skill_script") {
    const skillId = pickStringArg(args, ["skill_id"]);
    const scriptPath = pickStringArg(args, ["script_path"]);
    const interpreter = pickStringArg(args, ["interpreter"]);
    if (skillId) {
      details.push({ label: "技能", value: skillId, mono: true });
    }
    if (scriptPath) {
      details.push({ label: "脚本路径", value: scriptPath, mono: true });
    }
    if (interpreter) {
      details.push({ label: "解释器", value: interpreter, mono: true });
    }
    if (Array.isArray(args.args) && args.args.length > 0) {
      details.push({
        label: "参数",
        value: args.args.map((item) => String(item)).join(" "),
        mono: true
      });
    }
  }
  if (command) {
    details.push({ label: "执行命令", value: command, mono: true });
  }
  if (cwd) {
    details.push({ label: "工作目录", value: cwd, mono: true });
  }
  if (filePath) {
    details.push({ label: "目标路径", value: filePath, mono: true });
  }
  if (url) {
    details.push({ label: "目标网址", value: redactUrlForDisplay(url), mono: true });
  }
  if (query) {
    details.push({ label: "查询内容", value: query, mono: true });
  }
  if (selector) {
    details.push({ label: "目标元素", value: selector, mono: true });
  }
  if (description) {
    details.push({ label: "操作说明", value: description });
  }
  if (content) {
    details.push({ label: "内容摘要", value: summarizeMultilineContent(content) });
  }
  if (args.run_in_background === true) {
    details.push({ label: "运行方式", value: "后台执行" });
  }

  // 若未命中内置常见键，则提炼前 3 个可读标量字段作为摘要
  if (details.length === 0 && hasRawArgs) {
    for (const [key, val] of entries) {
      if (details.length >= 3) break;
      if (val === null) continue;
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        const displayValue = APPROVAL_SENSITIVE_KEY_RE.test(key)
          ? "[已脱敏]"
          : typeof val === "string" && val.length > 120
            ? `${val.slice(0, 119)}…`
            : String(val);
        details.push({ label: key, value: displayValue, mono: typeof val === "string" });
      }
    }
  }

  return {
    actionLabel,
    details,
    hasRawArgs,
    formattedJson
  };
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
  const showToast = useHarnessStore((s) => s.showToast);
  const { isSubmitting, submittingAction, displayError, clearError, runAction } =
    useInterruptSubmit(interrupt.interruptId, storeSubmitting, storeError);
  const [rejectNote, setRejectNote] = useState("");
  const [rawArgsExpanded, setRawArgsExpanded] = useState(false);
  const [copiedArgs, setCopiedArgs] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setRejectNote("");
    setRawArgsExpanded(false);
    setCopiedArgs(false);
  }, [interrupt.interruptId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const summary = useMemo(
    () => buildApprovalReadableSummary(interrupt.toolName, interrupt.args),
    [interrupt.toolName, interrupt.args]
  );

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
  const trimmedRejectNote = rejectNote.trim();
  const hasRejectNote = trimmedRejectNote.length > 0;
  const isDisabled = isSubmitting || readOnly;
  const approveBlockedByNote = hasRejectNote;
  const approveDisabledTitle = approveBlockedByNote
    ? "已填写拒绝或修改意见，请先清空后再批准，或点击「拒绝」发送意见"
    : undefined;

  const triggerReject = () => {
    if (isDisabled) return;
    void runAction("reject", () =>
      onSubmit("reject", trimmedRejectNote ? { note: trimmedRejectNote } : undefined)
    );
  };

  const handleCopyArgs = () => {
    if (!summary.hasRawArgs) return;
    void copyTextToClipboard(summary.formattedJson, showToast, "已复制工具参数");
    setCopiedArgs(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedArgs(false);
      copyTimerRef.current = null;
    }, 1800);
  };

  return (
    <div
      data-testid="chat-approval-card"
      className="mx-auto my-3 w-full max-w-[740px] rounded-2xl p-4 bg-elevated border border-accent"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          <AlertTriangle className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <span>需要工具审批：{interrupt.toolName}</span>
          <Badge tone="neutral" size="xs" data-testid="approval-action-label">
            {summary.actionLabel}
          </Badge>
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
      ) : interrupt.description ? (
        <p className="mt-1.5 text-xs text-fg-secondary">{interrupt.description}</p>
      ) : null}

      {summary.details.length > 0 && (
        <dl
          data-testid="approval-readable-summary"
          className="mt-2.5 space-y-1.5 rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-xs"
        >
          {summary.details.map((item) => (
            <div
              key={`${item.label}-${item.value}`}
              className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2"
            >
              <dt className="w-16 shrink-0 text-[11px] font-medium text-fg-muted">
                {item.label}
              </dt>
              <dd
                className={`min-w-0 flex-1 break-words text-fg ${
                  item.mono ? "font-code text-[11px]" : ""
                }`}
                style={{ overflowWrap: "anywhere" }}
              >
                {item.value}
              </dd>
            </div>
          ))}
        </dl>
      )}

      {summary.hasRawArgs && (
        <div className="mt-2">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              data-testid="approval-raw-args-toggle"
              aria-expanded={rawArgsExpanded}
              onClick={() => setRawArgsExpanded((prev) => !prev)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              {rawArgsExpanded ? (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{rawArgsExpanded ? "收起原始参数" : "查看原始参数"}</span>
            </button>

            <button
              type="button"
              data-testid="approval-copy-args-btn"
              onClick={handleCopyArgs}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-fg-secondary transition hover:bg-hover hover:text-fg"
            >
              {copiedArgs ? (
                <>
                  <Check className="h-3 w-3 text-accent" aria-hidden="true" />
                  <span>已复制</span>
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" aria-hidden="true" />
                  <span>复制参数</span>
                </>
              )}
            </button>
          </div>

          {rawArgsExpanded && (
            <pre
              data-testid="approval-raw-args"
              className="font-code slim-scroll mt-1.5 max-h-48 overflow-auto rounded-lg border border-subtle p-2.5 text-[11px] text-fg bg-sidebar"
            >
              {summary.formattedJson}
            </pre>
          )}
        </div>
      )}

      <div className="mt-2.5 space-y-1.5">
        <input
          type="text"
          data-testid="approval-reject-note-input"
          aria-label="拒绝原因或修改建议"
          disabled={isDisabled}
          value={rejectNote}
          onChange={(e) => {
            clearError();
            setRejectNote(e.target.value);
          }}
          onKeyDown={(e) => {
            if (isDisabled || e.nativeEvent.isComposing) return;
            if (
              (e.key === "Enter" && (e.ctrlKey || e.metaKey || hasRejectNote))
            ) {
              e.preventDefault();
              triggerReject();
            }
          }}
          placeholder="可选：填写拒绝理由或调整建议，按 Enter 拒绝并反馈给助手..."
          className="w-full rounded-xl border border-subtle bg-composer px-3 py-1.5 text-xs text-fg outline-none transition placeholder:text-fg-muted focus:border-accent disabled:opacity-50"
        />
        {hasRejectNote && !readOnly && (
          <div
            data-testid="approval-reject-note-hint"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-sidebar px-2.5 py-1.5 text-[11px] text-fg-secondary border border-subtle"
          >
            <span>
              已填写拒绝/修改意见，仅点击「拒绝」或按 Enter 会发送给助手；如需批准请先清空。
            </span>
            <button
              type="button"
              data-testid="approval-clear-reject-note-btn"
              disabled={isDisabled}
              onClick={() => {
                clearError();
                setRejectNote("");
              }}
              className="shrink-0 cursor-pointer font-medium text-accent hover:underline disabled:opacity-50"
            >
              清空意见
            </button>
          </div>
        )}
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
          variant={hasRejectNote ? "primary" : "secondary"}
          disabled={isDisabled}
          loading={submittingAction === "reject"}
          onClick={triggerReject}
        >
          拒绝
        </InterruptActionButton>
        {showAllowForSession && (
          <InterruptActionButton
            variant="secondary"
            data-testid="approval-allow-session-btn"
            disabled={isDisabled || approveBlockedByNote}
            title={approveDisabledTitle}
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
            disabled={isDisabled || approveBlockedByNote}
            title={approveDisabledTitle}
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
          disabled={isDisabled || approveBlockedByNote}
          muted={approveBlockedByNote && !isSubmitting}
          title={approveDisabledTitle}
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
  const { openPanels, activeArtifactId, activeArtifactFile, activePlanId, openPlanPanel, closePlanPanel } =
    useHarnessStore(
      useShallow((s) => ({
        openPanels: s.openPanels,
        activeArtifactId: s.activeArtifactId,
        activeArtifactFile: s.activeArtifactFile,
        activePlanId: s.activePlanId,
        openPlanPanel: s.openPlanPanel,
        closePlanPanel: s.closePlanPanel
      }))
    );

  const { showPlan } = resolveRightPaneVisibility(openPanels, activeArtifactId, {
    activeArtifactFile
  });
  const isThisPlanOpenInRightPane =
    showPlan && (activePlanId === null || activePlanId === interrupt.interruptId);

  const planTitle = interrupt.planTitle || "实施计划";
  const planBody = interrupt.planContent || interrupt.description;
  const hasLongPreview = planBody.split(/\r?\n/).length > 4 || planBody.length > 220;

  const handleOpenRightPane = () => {
    openPlanPanel(interrupt.interruptId);
  };

  const handleToggleRightPane = () => {
    if (isThisPlanOpenInRightPane) {
      closePlanPanel();
    } else {
      openPlanPanel(interrupt.interruptId);
    }
  };

  return (
    <div
      data-testid="chat-plan-approval-card"
      data-plan-pane-open={isThisPlanOpenInRightPane ? "true" : "false"}
      className="mx-auto my-2.5 w-full max-w-[740px] overflow-hidden rounded-xl border border-subtle bg-elevated transition-colors"
    >
      <div className="flex items-center justify-between gap-2 border-b border-subtle px-3.5 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FileText className="h-3.5 w-3.5 shrink-0 text-fg-secondary" aria-hidden="true" />
          <span
            data-testid="plan-approval-title"
            className="truncate text-[13px] font-medium text-fg"
          >
            {planTitle}
          </span>
          {interrupt.planFilePath && (
            <span
              data-testid="plan-approval-file-path"
              title={interrupt.planFilePath}
              className="font-code max-w-[200px] truncate rounded bg-sidebar px-1.5 py-0.5 text-[11px] text-fg-muted"
            >
              {interrupt.planFilePath}
            </span>
          )}
        </div>

        <button
          type="button"
          data-testid="plan-approval-expand-btn"
          aria-pressed={isThisPlanOpenInRightPane}
          aria-label={isThisPlanOpenInRightPane ? "收起右侧计划阅读" : "在右侧展开阅读计划"}
          onClick={handleToggleRightPane}
          className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
            isThisPlanOpenInRightPane
              ? "bg-active text-fg"
              : "text-fg-secondary hover:bg-hover hover:text-fg"
          }`}
        >
          {isThisPlanOpenInRightPane ? (
            <>
              <PanelRightClose className="h-3.5 w-3.5" aria-hidden="true" />
              <span>收起右侧</span>
            </>
          ) : (
            <>
              <Maximize2 className="h-3 w-3" aria-hidden="true" />
              <span>展开阅读</span>
            </>
          )}
        </button>
      </div>

      <button
        type="button"
        data-testid="plan-approval-preview-trigger"
        aria-label={`在右侧展开阅读实施计划：${planTitle}`}
        onClick={handleOpenRightPane}
        className="group relative block w-full cursor-pointer overflow-hidden bg-elevated px-3.5 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <div
          data-testid="plan-approval-content"
          className="pointer-events-none max-h-[124px] overflow-hidden text-xs leading-relaxed text-fg-secondary transition-colors group-hover:text-fg"
        >
          <MarkdownContent content={planBody} compact />
        </div>
        {hasLongPreview && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-11 bg-gradient-to-t from-elevated via-elevated/85 to-transparent"
          />
        )}
      </button>

      <div className="border-t border-subtle bg-sidebar/40 px-3.5 py-2.5">
        <PlanApprovalControls
          interrupt={interrupt}
          storeSubmitting={storeSubmitting}
          storeError={storeError}
          readOnly={readOnly}
          testIdPrefix="plan"
          onSubmit={onSubmit}
        />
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
}> = ({
  interrupt,
  platformBridge: _platformBridge,
  storeSubmitting,
  storeError,
  readOnly = false,
  onSubmit
}) => {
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

  if (showBrowser) {
    return (
      <div
        data-testid="chat-takeover-card"
        data-takeover-compact="true"
        className="mx-auto my-3 flex w-full max-w-[740px] flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/40 bg-elevated px-3.5 py-2 text-xs"
      >
        <div className="flex min-w-0 items-center gap-2">
          {interrupt.target === "desktop" ? (
            <Monitor className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          ) : (
            <MonitorPlay className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          )}
          <span className="truncate font-medium text-fg">
            需要人工接管（{formatTakeoverReasonLabel(interrupt.reason)}）
          </span>
          <span className="hidden truncate text-fg-muted sm:inline">
            请在右侧接管面板完成操作后交还继续
          </span>
        </div>
        {readOnly && (
          <span
            data-testid="interrupt-remote-readonly-notice"
            className="shrink-0 text-[11px] text-fg-secondary"
          >
            其他设备控制中
          </span>
        )}
      </div>
    );
  }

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
          {!showBrowser && (
            <Button
              variant="soft"
              size="sm"
              data-testid="takeover-card-open-pane-btn"
              onClick={() => openBrowserPanel(interrupt.target === "desktop" ? "desktop" : "browser")}
            >
              打开接管画面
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
    submitTakeover,
    abortRun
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
      submitTakeover: s.submitTakeover,
      abortRun: s.abortRun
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
        onCancel={abortRun}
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
      readOnly={isRemoteReadOnly}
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
