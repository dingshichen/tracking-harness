import React, { useEffect, useMemo, useState } from "react";
import {
  Ban,
  CheckCircle2,
  ChevronRight,
  Clock,
  Loader2,
  XCircle
} from "lucide-react";
import {
  isAwaitingInterruptStatus,
  resolveRightPaneVisibility,
  useHarnessStore,
  type UiSubagentRun
} from "../store/useHarnessStore.js";
import {
  getSubagentRunningTool,
  getSubagentToolStepCount
} from "../store/helpers/subagent-runs.js";
import {
  formatDurationCompact,
  formatSubagentStatusLabel,
  formatSubagentTypeLabel
} from "../utils/labels.js";
import {
  extractLatestThinkingPreview,
  formatToolSingleLineAction
} from "./AgentActivityBar.js";

function computeSubagentDurationMs(run: UiSubagentRun, nowMs: number): number | null {
  if (run.status === "running") {
    const startMs = Date.parse(run.startedAt);
    if (!Number.isFinite(startMs)) return null;
    return Math.max(0, nowMs - startMs);
  }
  if (typeof run.durationMs === "number" && Number.isFinite(run.durationMs)) {
    return run.durationMs;
  }
  if (run.completedAt) {
    const startMs = Date.parse(run.startedAt);
    const endMs = Date.parse(run.completedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      return Math.max(0, endMs - startMs);
    }
  }
  return null;
}

function buildSubagentItemSubtitle(
  run: UiSubagentRun,
  isAwaitingSession: boolean
): string {
  const stepCount = getSubagentToolStepCount(run);
  if (run.status === "running") {
    const runningTool = getSubagentRunningTool(run);
    if (isAwaitingSession) {
      return runningTool
        ? `等待确认 · ${formatToolSingleLineAction(runningTool, false)}`
        : "等待确认";
    }
    if (runningTool) {
      return formatToolSingleLineAction(runningTool, true);
    }
    for (let i = run.entries.length - 1; i >= 0; i -= 1) {
      const entry = run.entries[i]!;
      if (entry.kind === "reasoning") {
        const preview = extractLatestThinkingPreview(entry.text);
        return preview ? `正在思考 · ${preview}` : "正在思考…";
      }
      if (entry.kind === "text" && entry.text.trim()) {
        return "正在整理结果…";
      }
    }
    return stepCount > 0 ? `已执行 ${stepCount} 步` : "正在启动…";
  }

  if (run.status === "error") {
    return stepCount > 0 ? `${stepCount} 步 · 执行失败` : "执行失败";
  }
  if (run.status === "aborted") {
    return stepCount > 0 ? `${stepCount} 步 · 已中止` : "已中止";
  }
  return stepCount > 0 ? `共 ${stepCount} 步` : "已完成";
}

/**
 * 右侧检查器「子代理」监控栏目：
 * 遵循渐进式披露原则，仅在当前会话调用过子代理时自动出现并默认展开；
 * 实时展示每个子代理的角色、运行状态、当前动作、步骤数与耗时，点击可在右侧主分屏打开完整工作过程。
 *
 * @author ding.shichen
 */
export const SubagentInspectorSection: React.FC<{
  compact?: boolean;
}> = ({ compact = false }) => {
  const subagentRuns = useHarnessStore((s) => s.subagentRuns);
  const activeSubagentId = useHarnessStore((s) => s.activeSubagentId);
  const openPanels = useHarnessStore((s) => s.openPanels);
  const activeArtifactId = useHarnessStore((s) => s.activeArtifactId);
  const activeArtifactFile = useHarnessStore((s) => s.activeArtifactFile);
  const activeSessionStatus = useHarnessStore((s) => s.activeSessionStatus);
  const pendingInterrupt = useHarnessStore((s) => s.pendingInterrupt);
  const openSubagentPanel = useHarnessStore((s) => s.openSubagentPanel);
  const setRightInspectorOpen = useHarnessStore((s) => s.setRightInspectorOpen);

  const [expanded, setExpanded] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const runningCount = useMemo(
    () => subagentRuns.filter((run) => run.status === "running").length,
    [subagentRuns]
  );

  useEffect(() => {
    if (runningCount === 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [runningCount]);

  if (subagentRuns.length === 0) {
    return null;
  }

  const { showSubagent } = resolveRightPaneVisibility(openPanels, activeArtifactId, {
    activeArtifactFile
  });
  const isAwaitingSession =
    Boolean(pendingInterrupt) || isAwaitingInterruptStatus(activeSessionStatus);

  return (
    <section
      aria-label="子代理"
      data-testid="inspector-subagents-section"
      className="pt-3 border-t border-subtle"
    >
      <h3 className="m-0">
        <button
          type="button"
          data-testid="inspector-subagents-toggle"
          aria-expanded={expanded}
          aria-controls="inspector-subagents-list"
          title={expanded ? "收起子代理" : "展开子代理"}
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center justify-between gap-2 rounded-md px-1 py-1 text-left transition hover:bg-hover"
        >
          <span className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">
            <ChevronRight
              className={`h-3 w-3 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`}
              aria-hidden="true"
            />
            <span>子代理</span>
          </span>
          <span
            data-testid="inspector-subagents-count"
            className={`font-code shrink-0 rounded px-1.5 py-0.5 text-[10px] font-normal ${
              runningCount > 0
                ? "bg-accent-soft text-accent font-medium"
                : "bg-hover text-fg"
            }`}
          >
            {runningCount > 0
              ? subagentRuns.length > runningCount
                ? `${runningCount}/${subagentRuns.length} 运行中`
                : `${runningCount} 运行中`
              : `${subagentRuns.length}`}
          </span>
        </button>
      </h3>

      {expanded && (
        <div
          id="inspector-subagents-list"
          data-testid="inspector-subagents-list"
          className="slim-scroll mt-2 max-h-64 space-y-1.5 overflow-y-auto pr-0.5"
        >
          {subagentRuns.map((run) => {
            const isSelected = showSubagent && activeSubagentId === run.toolCallId;
            const effectiveStatus =
              run.status === "running" && isAwaitingSession ? "awaiting" : run.status;
            const roleLabel = formatSubagentTypeLabel(run.subagentType);
            const subtitle = buildSubagentItemSubtitle(run, isAwaitingSession);
            const durationMs = computeSubagentDurationMs(run, nowMs);
            const durationLabel =
              durationMs !== null && (run.status === "running" || durationMs > 0)
                ? formatDurationCompact(durationMs)
                : "";

            return (
              <button
                key={run.toolCallId}
                type="button"
                data-testid={`inspector-subagent-item-${run.toolCallId}`}
                data-subagent-status={effectiveStatus}
                aria-pressed={isSelected}
                onClick={() => {
                  openSubagentPanel(run.toolCallId);
                  if (compact) {
                    setRightInspectorOpen(false);
                  }
                }}
                className={`group flex w-full flex-col gap-1 rounded-xl border px-2.5 py-2 text-left transition ${
                  isSelected
                    ? "border-strong bg-active"
                    : "border-subtle bg-elevated hover:border-strong hover:bg-hover"
                }`}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    {effectiveStatus === "awaiting" ? (
                      <Clock
                        className="h-3.5 w-3.5 shrink-0 text-accent"
                        aria-hidden="true"
                      />
                    ) : effectiveStatus === "running" ? (
                      <Loader2
                        className="h-3.5 w-3.5 shrink-0 animate-spin text-accent"
                        aria-hidden="true"
                      />
                    ) : effectiveStatus === "error" ? (
                      <XCircle
                        className="h-3.5 w-3.5 shrink-0 text-status-danger-fg"
                        aria-hidden="true"
                      />
                    ) : effectiveStatus === "aborted" ? (
                      <Ban
                        className="h-3.5 w-3.5 shrink-0 text-fg-muted"
                        aria-hidden="true"
                      />
                    ) : (
                      <CheckCircle2
                        className="h-3.5 w-3.5 shrink-0 text-status-success-fg"
                        aria-hidden="true"
                      />
                    )}
                    <span
                      className="min-w-0 truncate text-[11.5px] font-medium text-fg"
                      title={run.title}
                    >
                      {run.title}
                    </span>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-medium ${
                      effectiveStatus === "running" || effectiveStatus === "awaiting"
                        ? "bg-accent-soft text-accent"
                        : effectiveStatus === "error"
                          ? "bg-status-danger-bg text-status-danger-fg"
                          : "bg-hover text-fg-secondary"
                    }`}
                  >
                    {roleLabel}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2 pl-5 text-[10.5px]">
                  <span
                    className={`min-w-0 flex-1 truncate ${
                      effectiveStatus === "error"
                        ? "text-status-danger-fg"
                        : effectiveStatus === "running" || effectiveStatus === "awaiting"
                          ? "text-fg-secondary"
                          : "text-fg-muted"
                    }`}
                    title={`${formatSubagentStatusLabel(effectiveStatus)} · ${subtitle}`}
                  >
                    {subtitle}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {durationLabel && (
                      <span className="font-code tabular-nums text-[10px] text-fg-muted">
                        {durationLabel}
                      </span>
                    )}
                    <ChevronRight
                      className="h-3 w-3 text-fg-muted opacity-70 transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
};
