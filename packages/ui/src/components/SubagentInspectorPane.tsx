import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Ban,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Loader2,
  Wrench,
  X,
  XCircle
} from "lucide-react";
import {
  isAwaitingInterruptStatus,
  useHarnessStore,
  type UiSubagentRun,
  type UiSubagentTimelineEntry,
  type UiToolCallRecord
} from "../store/useHarnessStore.js";
import {
  getSubagentRunningTool,
  getSubagentToolStepCount
} from "../store/helpers/subagent-runs.js";
import { Badge, Button, Select } from "../primitives/index.js";
import {
  formatDurationCompact,
  formatSubagentStatusLabel,
  formatSubagentTypeLabel
} from "../utils/labels.js";
import {
  buildToolReadableDetailLines,
  formatToolSingleLineAction,
  isUiToolCallFailed
} from "./AgentActivityBar.js";
import { AgentReasoningContent } from "./chat-thread/AgentReasoningContent.js";
import { copyTextToClipboard } from "./ContextMenu.js";
import { MarkdownContent } from "./MarkdownContent.js";
import {
  ExpandedPaneLeftSidebarButton,
  ExpandedPaneWindowControls,
  PaneExpandToggleButton,
  useExpandedPane
} from "./PaneExpandControls.js";

function subagentStatusTone(
  status: string
): "neutral" | "success" | "warn" | "danger" | "accent" {
  switch (status) {
    case "completed":
      return "success";
    case "running":
      return "accent";
    case "awaiting":
      return "warn";
    case "error":
      return "danger";
    default:
      return "neutral";
  }
}

function formatRunTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

function computeRunDuration(run: UiSubagentRun, nowMs: number): number | null {
  if (run.status === "running") {
    const startMs = Date.parse(run.startedAt);
    return Number.isFinite(startMs) ? Math.max(0, nowMs - startMs) : null;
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

const SubagentToolStepRow: React.FC<{
  toolCall: UiToolCallRecord;
}> = ({ toolCall }) => {
  const [expanded, setExpanded] = useState(false);
  const [showRawJson, setShowRawJson] = useState(false);
  const isRunning = toolCall.status === "running";
  const isFailed = isUiToolCallFailed(toolCall, false);
  const headerTitle = useMemo(
    () => formatToolSingleLineAction(toolCall, isRunning),
    [toolCall, isRunning]
  );
  const detailLines = useMemo(
    () => buildToolReadableDetailLines(toolCall, false, isRunning),
    [toolCall, isRunning]
  );

  return (
    <div
      data-testid={`subagent-tool-step-${toolCall.toolCallId}`}
      data-tool-status={isRunning ? "running" : isFailed ? "error" : "complete"}
      className="rounded-xl border border-subtle bg-sidebar/60 px-2.5 py-1.5 text-xs"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 text-left transition hover:text-fg"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {isRunning ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" aria-hidden="true" />
          ) : isFailed ? (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-status-danger-fg" aria-hidden="true" />
          ) : (
            <CheckCircle2
              className="h-3.5 w-3.5 shrink-0 text-status-success-fg"
              aria-hidden="true"
            />
          )}
          <span
            className={`min-w-0 truncate ${
              isFailed ? "font-medium text-status-danger-fg" : "text-fg"
            }`}
          >
            {headerTitle}
          </span>
          {isFailed && (
            <Badge tone="danger" size="xs" pill>
              失败
            </Badge>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {typeof toolCall.durationMs === "number" && !isRunning && (
            <span className="font-code text-[10px] tabular-nums text-fg-muted">
              {formatDurationCompact(toolCall.durationMs)}
            </span>
          )}
          <span className="text-fg-muted" aria-hidden="true">
            {expanded ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
          </span>
        </div>
      </button>

      {expanded && (
        <div className="mt-2 space-y-1.5 border-t border-subtle pt-2 text-[11px]">
          {!showRawJson ? (
            <>
              <div className="space-y-1 leading-relaxed text-fg-secondary">
                {detailLines.map((line, idx) => (
                  <div key={`${line.label}-${idx}`} className="flex min-w-0 items-baseline gap-1.5">
                    <span className="shrink-0 text-fg-muted">{line.label}：</span>
                    <span className="min-w-0 break-words text-fg-secondary">{line.value}</span>
                  </div>
                ))}
              </div>
              {toolCall.result && isFailed && (
                <pre className="font-code slim-scroll max-h-40 overflow-auto rounded-lg border border-diff-del-fg bg-status-danger-bg p-2 text-[11px] text-status-danger-fg">
                  {toolCall.result}
                </pre>
              )}
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setShowRawJson(true)}
                  className="text-[10.5px] text-fg-muted hover:underline"
                >
                  查看原始参数
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setShowRawJson(false)}
                  className="text-[10.5px] text-fg-muted hover:underline"
                >
                  返回可读摘要
                </button>
              </div>
              <pre className="font-code slim-scroll max-h-40 overflow-auto rounded-lg border border-subtle bg-elevated p-2 text-[11px] text-fg-secondary">
                {JSON.stringify(toolCall.args, null, 2)}
              </pre>
              {toolCall.result !== undefined && (
                <pre
                  className={`font-code slim-scroll max-h-48 overflow-auto rounded-lg border p-2 text-[11px] ${
                    isFailed
                      ? "border-diff-del-fg bg-status-danger-bg text-status-danger-fg"
                      : "border-subtle bg-elevated text-fg-muted"
                  }`}
                >
                  {toolCall.result}
                </pre>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};

const SubagentReasoningBlock: React.FC<{
  text: string;
  defaultExpanded: boolean;
}> = ({ text, defaultExpanded }) => {
  const [expanded, setExpanded] = useState(defaultExpanded);

  return (
    <div
      data-testid="subagent-reasoning-block"
      className="rounded-xl border border-subtle bg-sidebar/40 px-2.5 py-2 text-xs"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 text-left text-[11px] font-medium text-fg-muted transition hover:text-fg-secondary"
      >
        <span className="flex items-center gap-1">
          {expanded ? (
            <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
          )}
          <span>思考过程</span>
        </span>
      </button>
      {expanded && (
        <div className="mt-1.5 border-l border-subtle pl-2.5">
          <AgentReasoningContent reasoning={text} />
        </div>
      )}
    </div>
  );
};

/**
 * 右侧主分屏「子代理工作过程」查看面板：
 * 展示单个子代理的委托任务、实时思考/中间说明/内部工具调用时间线与最终返回结果，
 * 支持同会话多子代理快速切换、一键展开查看与跳转执行分析。
 *
 * @author ding.shichen
 */
export const SubagentInspectorPane: React.FC = () => {
  const subagentRuns = useHarnessStore((s) => s.subagentRuns);
  const activeSubagentId = useHarnessStore((s) => s.activeSubagentId);
  const activeSessionStatus = useHarnessStore((s) => s.activeSessionStatus);
  const pendingInterrupt = useHarnessStore((s) => s.pendingInterrupt);
  const traceRuns = useHarnessStore((s) => s.traceRuns);
  const openSubagentPanel = useHarnessStore((s) => s.openSubagentPanel);
  const closeSubagentPanel = useHarnessStore((s) => s.closeSubagentPanel);
  const openTracePanel = useHarnessStore((s) => s.openTracePanel);
  const showToast = useHarnessStore((s) => s.showToast);

  const { isExpanded } = useExpandedPane("subagent");
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [copiedField, setCopiedField] = useState<"prompt" | "result" | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

  const activeRun = useMemo(() => {
    if (subagentRuns.length === 0) return null;
    if (activeSubagentId) {
      const matched = subagentRuns.find((r) => r.toolCallId === activeSubagentId);
      if (matched) return matched;
    }
    return (
      [...subagentRuns].reverse().find((r) => r.status === "running") ??
      subagentRuns[subagentRuns.length - 1] ??
      null
    );
  }, [activeSubagentId, subagentRuns]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setPromptExpanded(false);
    autoFollowRef.current = true;
  }, [activeRun?.toolCallId]);

  const isRunning = activeRun?.status === "running";

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, activeRun?.toolCallId]);

  const entriesCount = activeRun?.entries.length ?? 0;
  const lastEntry = activeRun?.entries[entriesCount - 1];
  const lastEntryLen =
    lastEntry && lastEntry.kind !== "tool"
      ? lastEntry.text.length
      : lastEntry?.kind === "tool"
        ? (lastEntry.toolCall.result?.length ?? 0)
        : 0;

  useEffect(() => {
    if (!isRunning || !autoFollowRef.current) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, [isRunning, entriesCount, lastEntryLen]);

  const handleCopy = async (field: "prompt" | "result", content: string) => {
    const ok = await copyTextToClipboard(
      content,
      showToast,
      field === "prompt" ? "已复制任务指令" : "已复制返回结果"
    );
    if (!ok) return;
    setCopiedField(field);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedField(null);
      copyTimerRef.current = null;
    }, 1500);
  };

  const isAwaitingSession =
    Boolean(pendingInterrupt) || isAwaitingInterruptStatus(activeSessionStatus);
  const effectiveStatus = activeRun
    ? activeRun.status === "running" && isAwaitingSession
      ? "awaiting"
      : activeRun.status
    : "completed";
  const matchedTraceRun = activeRun?.runId
    ? traceRuns.find((r) => r.runId === activeRun.runId) ?? null
    : null;
  const stepCount = activeRun ? getSubagentToolStepCount(activeRun) : 0;
  const durationMs = activeRun ? computeRunDuration(activeRun, nowMs) : null;
  const runningTool = activeRun ? getSubagentRunningTool(activeRun) : null;

  // 若子代理已完成且时间线末尾纯文本与最终返回结果完全重复，则交由底部「返回结果」卡片统一呈现
  const visibleEntries = useMemo<UiSubagentTimelineEntry[]>(() => {
    if (!activeRun) return [];
    const list = activeRun.entries;
    if (
      activeRun.status !== "running" &&
      activeRun.result &&
      activeRun.result.trim().length > 0 &&
      list.length > 0
    ) {
      const tail = list[list.length - 1]!;
      if (tail.kind === "text") {
        const normalizedTail = tail.text.trim();
        const normalizedResult = activeRun.result.trim();
        if (
          normalizedTail === normalizedResult ||
          normalizedResult.includes(normalizedTail)
        ) {
          return list.slice(0, -1);
        }
      }
    }
    return list;
  }, [activeRun]);

  const lastReasoningEntryId = useMemo(() => {
    for (let i = visibleEntries.length - 1; i >= 0; i -= 1) {
      if (visibleEntries[i]!.kind === "reasoning") {
        return visibleEntries[i]!.id;
      }
    }
    return null;
  }, [visibleEntries]);

  return (
    <section
      aria-label="子代理工作过程"
      data-testid="subagent-inspector-pane"
      data-pane-expanded={isExpanded ? "true" : "false"}
      className={
        isExpanded
          ? "flex h-full w-full min-w-0 flex-1 flex-col bg-elevated"
          : "flex h-full w-[48%] min-w-[260px] max-w-[720px] flex-col border-l border-subtle bg-elevated"
      }
    >
      {/* 1. 顶栏 */}
      <header
        data-tauri-drag-region={isExpanded ? true : undefined}
        className={`flex shrink-0 items-center justify-between gap-2 border-b border-subtle px-3 text-xs ${
          isExpanded ? "h-11" : "py-2"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <ExpandedPaneLeftSidebarButton pane="subagent" />
          <Bot className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate font-semibold text-fg" data-testid="subagent-pane-title">
            子代理
          </span>
          {activeRun && (
            <>
              <Badge tone="elevated" size="xs" data-testid="subagent-pane-role-badge">
                {formatSubagentTypeLabel(activeRun.subagentType)}
              </Badge>
              <Badge
                tone={subagentStatusTone(effectiveStatus)}
                size="xs"
                pill
                data-testid="subagent-pane-status-badge"
              >
                {formatSubagentStatusLabel(effectiveStatus)}
              </Badge>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {matchedTraceRun && (
            <Button
              variant="ghost"
              size="iconXs"
              data-testid="subagent-pane-open-trace-btn"
              aria-label="在执行分析中查看"
              title="在执行分析中查看"
              onClick={() => void openTracePanel(matchedTraceRun.runId)}
            >
              <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          )}
          <PaneExpandToggleButton pane="subagent" />
          <Button
            variant="ghost"
            size="iconXs"
            data-testid="subagent-pane-close-btn"
            aria-label="关闭子代理面板"
            title="关闭"
            onClick={closeSubagentPanel}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          <ExpandedPaneWindowControls pane="subagent" />
        </div>
      </header>

      {!activeRun ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-fg-muted">
          当前会话暂无子代理执行记录
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden text-xs">
          {/* 2. 多子代理切换与摘要栏 */}
          <div className="shrink-0 space-y-2 border-b border-subtle bg-sidebar px-3.5 py-2.5">
            {subagentRuns.length > 1 && (
              <Select
                aria-label="切换子代理"
                data-testid="subagent-run-select"
                controlSize="xs"
                fullWidth
                value={activeRun.toolCallId}
                onChange={(e) => openSubagentPanel(e.target.value)}
              >
                {subagentRuns.map((run, idx) => {
                  const itemStatus =
                    run.status === "running" && isAwaitingSession ? "awaiting" : run.status;
                  const itemDuration = computeRunDuration(run, nowMs);
                  const suffix = itemDuration
                    ? `${formatSubagentStatusLabel(itemStatus)} · ${formatDurationCompact(itemDuration)}`
                    : formatSubagentStatusLabel(itemStatus);
                  return (
                    <option key={run.toolCallId} value={run.toolCallId}>
                      {`#${idx + 1} · ${formatSubagentTypeLabel(run.subagentType)} · ${run.title} (${suffix})`}
                    </option>
                  );
                })}
              </Select>
            )}

            <div
              data-testid="subagent-pane-task-title"
              className="text-[12.5px] font-medium leading-snug text-fg"
            >
              {activeRun.title}
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-muted">
              <span className="inline-flex items-center gap-1 font-code tabular-nums">
                <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>
                  {durationMs !== null ? formatDurationCompact(durationMs) : "0ms"}
                </span>
              </span>
              <span className="inline-flex items-center gap-1 font-code tabular-nums">
                <Wrench className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{stepCount} 步</span>
              </span>
              {activeRun.startedAt && (
                <span className="font-code tabular-nums">
                  发起于 {formatRunTime(activeRun.startedAt)}
                </span>
              )}
            </div>
          </div>

          {/* 3. 工作过程主内容区 */}
          <div
            ref={scrollContainerRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
              autoFollowRef.current = distanceFromBottom <= 48;
            }}
            className="slim-scroll flex-1 space-y-3 overflow-y-auto px-3.5 py-3"
          >
            {/* 委托任务 Prompt 卡片 */}
            {activeRun.prompt && (
              <div
                data-testid="subagent-prompt-card"
                className="rounded-xl border border-subtle bg-sidebar/60 px-3 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    aria-expanded={promptExpanded}
                    onClick={() => setPromptExpanded((v) => !v)}
                    className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11px] font-medium text-fg-muted transition hover:text-fg"
                  >
                    {promptExpanded ? (
                      <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                    )}
                    <span>委托任务</span>
                  </button>
                  <button
                    type="button"
                    aria-label="复制委托任务"
                    title="复制"
                    onClick={() => void handleCopy("prompt", activeRun.prompt)}
                    className="shrink-0 rounded p-1 text-fg-muted transition hover:bg-hover hover:text-fg"
                  >
                    {copiedField === "prompt" ? (
                      <Check className="h-3 w-3 text-accent" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3 w-3" aria-hidden="true" />
                    )}
                  </button>
                </div>
                <div
                  className={`mt-1.5 whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-fg-secondary ${
                    promptExpanded ? "" : "line-clamp-2"
                  }`}
                >
                  {activeRun.prompt}
                </div>
              </div>
            )}

            {/* 工作过程时间线 */}
            {(visibleEntries.length > 0 || activeRun.status === "running") && (
              <div className="space-y-2" data-testid="subagent-timeline">
                <div className="text-[11px] font-medium text-fg-muted">工作过程</div>
                <div className="space-y-2">
                  {visibleEntries.map((entry) => {
                    if (entry.kind === "reasoning") {
                      return (
                        <SubagentReasoningBlock
                          key={entry.id}
                          text={entry.text}
                          defaultExpanded={
                            activeRun.status === "running" ||
                            entry.id === lastReasoningEntryId
                          }
                        />
                      );
                    }
                    if (entry.kind === "text") {
                      return (
                        <div
                          key={entry.id}
                          data-testid="subagent-text-block"
                          className="rounded-xl border border-subtle bg-elevated px-3 py-2 text-xs text-fg"
                        >
                          <MarkdownContent content={entry.text} compact />
                        </div>
                      );
                    }
                    return (
                      <SubagentToolStepRow
                        key={entry.id}
                        toolCall={entry.toolCall}
                      />
                    );
                  })}

                  {activeRun.status === "running" && !runningTool && (
                    <div
                      data-testid="subagent-live-indicator"
                      className="flex items-center gap-2 rounded-xl border border-subtle bg-sidebar/40 px-3 py-2 text-[11px] text-fg-secondary"
                    >
                      {effectiveStatus === "awaiting" ? (
                        <>
                          <Clock className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                          <span>等待确认…</span>
                        </>
                      ) : (
                        <>
                          <Loader2
                            className="h-3.5 w-3.5 shrink-0 animate-spin text-accent"
                            aria-hidden="true"
                          />
                          <span>正在思考与执行…</span>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* 最终返回结果卡片 */}
            {activeRun.status !== "running" && (
              <div data-testid="subagent-result-section" className="space-y-1.5">
                {activeRun.status === "error" ? (
                  <div className="rounded-xl border border-diff-del-fg bg-status-danger-bg px-3 py-2.5 text-status-danger-fg">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-[11px] font-semibold">
                        <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>执行失败</span>
                      </span>
                      {activeRun.result && (
                        <button
                          type="button"
                          aria-label="复制错误信息"
                          title="复制"
                          onClick={() => void handleCopy("result", activeRun.result!)}
                          className="rounded p-1 transition hover:bg-hover"
                        >
                          {copiedField === "result" ? (
                            <Check className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <Copy className="h-3 w-3" aria-hidden="true" />
                          )}
                        </button>
                      )}
                    </div>
                    <pre className="font-code slim-scroll max-h-60 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed">
                      {activeRun.result?.trim() || "子代理执行失败，未返回详细原因。"}
                    </pre>
                  </div>
                ) : activeRun.status === "aborted" ? (
                  <div className="rounded-xl border border-subtle bg-sidebar px-3 py-2.5 text-fg-secondary">
                    <div className="flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
                      <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>该子代理已中止</span>
                    </div>
                    {activeRun.result?.trim() && (
                      <div className="mt-2">
                        <MarkdownContent content={activeRun.result} compact />
                      </div>
                    )}
                  </div>
                ) : activeRun.result?.trim() ? (
                  <div className="rounded-xl border border-subtle bg-sidebar/60 px-3 py-2.5">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
                        <CheckCircle2
                          className="h-3.5 w-3.5 shrink-0 text-status-success-fg"
                          aria-hidden="true"
                        />
                        <span>返回结果</span>
                      </span>
                      <button
                        type="button"
                        aria-label="复制返回结果"
                        title="复制"
                        onClick={() => void handleCopy("result", activeRun.result!)}
                        className="rounded p-1 text-fg-muted transition hover:bg-hover hover:text-fg"
                      >
                        {copiedField === "result" ? (
                          <Check className="h-3 w-3 text-accent" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3 w-3" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                    <MarkdownContent content={activeRun.result} compact />
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
