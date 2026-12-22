import React, { useEffect, useRef, useState } from "react";
import { Check, Code, Copy, Eye, FileText, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Badge, Button } from "../primitives/index.js";
import {
  isPlanApprovalInterrupt,
  resolveDisplayPlanRecord,
  resolveSessionControlRole,
  useHarnessStore
} from "../store/useHarnessStore.js";
import { formatPermissionModeLabel } from "../utils/labels.js";
import { copyTextToClipboard, useOptionalContextMenu } from "./ContextMenu.js";
import { MarkdownContent } from "./MarkdownContent.js";
import {
  ExpandedPaneLeftSidebarButton,
  ExpandedPaneWindowControls,
  PaneExpandToggleButton,
  useExpandedPane
} from "./PaneExpandControls.js";
import { PlanApprovalControls } from "./chat-thread/PlanApprovalControls.js";

/**
 * 工作台右侧专属实施计划阅读分屏：
 * - 占用与产物/Diff/子代理同级的右侧主分屏槽位，支持进一步展开全宽；
 * - 提供 Markdown 渲染与源码切换、全文复制与右键引用；
 * - 待确认态在底部粘性固定与左侧卡片双向同步的审批操作栏，批准/退回后转为只读对照态。
 *
 * @author ding.shichen
 */
export const PlanPreviewPane: React.FC = () => {
  const {
    planRecords,
    activePlanId,
    pendingInterrupt,
    interruptSubmitting,
    interruptError,
    clientId,
    activeSessionStatus,
    activeSessionControl,
    sessionControlTakenOverBy,
    closePlanPanel,
    submitApproval,
    insertIntoComposer,
    showToast
  } = useHarnessStore(
    useShallow((s) => ({
      planRecords: s.planRecords,
      activePlanId: s.activePlanId,
      pendingInterrupt: s.pendingInterrupt,
      interruptSubmitting: s.interruptSubmitting,
      interruptError: s.interruptError,
      clientId: s.clientId,
      activeSessionStatus: s.activeSessionStatus,
      activeSessionControl: s.activeSessionControl,
      sessionControlTakenOverBy: s.sessionControlTakenOverBy,
      closePlanPanel: s.closePlanPanel,
      submitApproval: s.submitApproval,
      insertIntoComposer: s.insertIntoComposer,
      showToast: s.showToast
    }))
  );

  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const bodyScrollRef = useRef<HTMLDivElement>(null);
  const ctxMenu = useOptionalContextMenu();
  const { isExpanded } = useExpandedPane("plan");

  const plan = resolveDisplayPlanRecord({
    planRecords,
    activePlanId,
    pendingInterrupt
  });

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setViewMode("preview");
    if (bodyScrollRef.current) {
      bodyScrollRef.current.scrollTop = 0;
    }
  }, [plan?.planId]);

  if (!plan) return null;

  const isActivePendingPlan =
    isPlanApprovalInterrupt(pendingInterrupt) &&
    pendingInterrupt.interruptId === plan.interruptId;
  const effectiveStatus = isActivePendingPlan ? "pending" : plan.status;

  const isRemoteReadOnly =
    resolveSessionControlRole({
      clientId,
      activeSessionStatus,
      activeSessionControl,
      sessionControlTakenOverBy
    }) !== "controller";

  const statusTone =
    effectiveStatus === "approved"
      ? "success"
      : effectiveStatus === "revising"
        ? "warn"
        : "accent";
  const statusLabel =
    effectiveStatus === "approved"
      ? "已批准"
      : effectiveStatus === "revising"
        ? "修订中"
        : "待确认";

  const showMetaStrip = Boolean(
    plan.filePath ||
      effectiveStatus === "revising" ||
      (effectiveStatus === "approved" && plan.approvedMode)
  );

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(plan.content, showToast, "已复制计划内容");
    if (!ok) {
      showToast("复制失败，请检查剪贴板权限");
      return;
    }
    setCopied(true);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copiedTimerRef.current = null;
    }, 1500);
  };

  return (
    <section
      aria-label="实施计划预览"
      data-testid="plan-preview-pane"
      data-pane-expanded={isExpanded ? "true" : "false"}
      data-plan-id={plan.planId}
      data-plan-status={effectiveStatus}
      onContextMenu={(e) => {
        if (!ctxMenu) return;
        const selected = window.getSelection()?.toString().trim() ?? "";
        ctxMenu.openContextMenu(e, [
          ...(selected
            ? [
                {
                  id: "plan-copy-sel",
                  label: "复制选中内容",
                  shortcut: "Ctrl+C",
                  onSelect: () => {
                    void copyTextToClipboard(selected, showToast);
                  }
                },
                {
                  id: "plan-quote-sel",
                  label: "引用到输入框",
                  onSelect: () => {
                    insertIntoComposer(`> ${selected.replace(/\n/g, "\n> ")}\n\n`, "append");
                  }
                },
                { id: "plan-div-sel", type: "divider" as const }
              ]
            : []),
          {
            id: "plan-copy-all",
            label: "复制计划全文",
            onSelect: () => {
              void handleCopy();
            }
          }
        ]);
      }}
      className={
        isExpanded
          ? "flex h-full w-full min-w-0 flex-1 flex-col bg-elevated"
          : "flex h-full w-[48%] min-w-[260px] max-w-[760px] flex-col border-l border-subtle bg-elevated"
      }
    >
      {/* 1. 顶栏 */}
      <header
        data-testid="plan-pane-header"
        data-tauri-drag-region={isExpanded ? true : undefined}
        className="flex h-11 shrink-0 flex-nowrap items-center justify-between gap-2 border-b border-subtle px-3"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ExpandedPaneLeftSidebarButton pane="plan" />
          <FileText className="h-3.5 w-3.5 shrink-0 text-fg-secondary" aria-hidden="true" />
          <span
            role="heading"
            aria-level={2}
            data-testid="plan-pane-title"
            title={plan.title}
            className="min-w-0 truncate text-[13px] font-medium text-fg"
          >
            {plan.title}
          </span>
          <Badge
            tone={statusTone}
            size="xs"
            data-testid="plan-pane-status-badge"
            className="shrink-0"
          >
            {statusLabel}
          </Badge>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <div className="mr-0.5 flex shrink-0 rounded-lg bg-hover p-0.5 text-[11px]">
            <Button
              variant="ghost"
              size="xs"
              data-testid="plan-pane-mode-rendered"
              aria-pressed={viewMode === "preview"}
              onClick={() => setViewMode("preview")}
              className={`gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 font-normal ${
                viewMode === "preview" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"
              }`}
            >
              <Eye className="hidden h-3 w-3 xl:inline" aria-hidden="true" />
              <span>预览</span>
            </Button>
            <Button
              variant="ghost"
              size="xs"
              data-testid="plan-pane-mode-source"
              aria-pressed={viewMode === "source"}
              onClick={() => setViewMode("source")}
              className={`gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 font-normal ${
                viewMode === "source" ? "bg-elevated text-fg hover:bg-elevated" : "bg-transparent"
              }`}
            >
              <Code className="hidden h-3 w-3 xl:inline" aria-hidden="true" />
              <span>源码</span>
            </Button>
          </div>

          <Button
            variant="ghost"
            size="iconXs"
            data-testid="plan-pane-copy-btn"
            title="复制计划内容"
            aria-label="复制计划内容"
            onClick={() => void handleCopy()}
            className="text-fg"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </Button>
          <PaneExpandToggleButton pane="plan" />
          <Button
            variant="ghost"
            size="iconXs"
            data-testid="plan-pane-close-btn"
            title="关闭"
            aria-label="关闭计划面板"
            onClick={closePlanPanel}
            className="text-fg"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          <ExpandedPaneWindowControls pane="plan" />
        </div>
      </header>

      {/* 2. 轻量元信息条 */}
      {showMetaStrip && (
        <div
          data-testid="plan-pane-meta-strip"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-subtle bg-sidebar/50 px-4 py-1.5 text-[11px] text-fg-secondary"
        >
          {plan.filePath ? (
            <span
              data-testid="plan-pane-file-path"
              title={plan.filePath}
              className="font-code min-w-0 truncate text-fg-muted"
            >
              {plan.filePath}
            </span>
          ) : (
            <span />
          )}
          {effectiveStatus === "approved" && plan.approvedMode && (
            <span
              data-testid="plan-pane-approved-mode"
              className="shrink-0 text-fg-secondary"
            >
              执行模式：{formatPermissionModeLabel(plan.approvedMode)}
            </span>
          )}
          {effectiveStatus === "revising" && (
            <span
              data-testid="plan-pane-revising-hint"
              className="shrink-0 text-fg-secondary"
            >
              等待新版计划更新…
            </span>
          )}
        </div>
      )}

      {/* 3. 正文阅读区 */}
      <div
        ref={bodyScrollRef}
        data-testid="plan-pane-body"
        className="slim-scroll min-h-0 flex-1 overflow-auto px-5 py-4"
      >
        {viewMode === "preview" ? (
          <article
            data-testid="plan-pane-markdown"
            className="font-editorial mx-auto w-full max-w-[740px] min-w-0 break-words leading-7 text-fg text-artifact-prose"
          >
            <MarkdownContent content={plan.content} />
          </article>
        ) : (
          <pre
            data-testid="plan-pane-source"
            className="font-code mx-auto w-full max-w-[740px] whitespace-pre-wrap break-words text-xs leading-relaxed text-fg"
          >
            {plan.content}
          </pre>
        )}
      </div>

      {/* 4. 粘性底部审批栏（仅待确认态展示，与左侧卡片双向同步） */}
      {isActivePendingPlan && pendingInterrupt && (
        <div
          data-testid="plan-pane-approval-footer"
          className="shrink-0 border-t border-subtle bg-sidebar/60 px-4 py-3"
        >
          <PlanApprovalControls
            interrupt={pendingInterrupt}
            storeSubmitting={interruptSubmitting}
            storeError={interruptError}
            readOnly={isRemoteReadOnly}
            testIdPrefix="plan-pane"
            onSubmit={submitApproval}
          />
        </div>
      )}
    </section>
  );
};
