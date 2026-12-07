import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  Loader2,
  RefreshCw,
  Search,
  Settings,
  Wrench,
  X,
  XCircle
} from "lucide-react";
import type {
  TraceRunSummary,
  TraceSpanPayload,
  TraceSpanSummary
} from "@tracking-harness/protocol";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { Badge, Button, Input, Select } from "../primitives/index.js";
import { formatCompactTokens } from "../utils/context-metrics.js";
import {
  formatBytesCompact,
  formatDurationCompact,
  formatTraceActorLabel,
  formatTraceLevelLabel,
  formatTraceRunStatusLabel,
  formatTraceSpanKindLabel
} from "../utils/labels.js";
import { copyTextToClipboard } from "./ContextMenu.js";
import {
  ExpandedPaneLeftSidebarButton,
  ExpandedPaneWindowControls,
  PaneExpandToggleButton,
  useExpandedPane
} from "./PaneExpandControls.js";

function statusTone(
  status: string
): "neutral" | "success" | "warn" | "danger" | "accent" {
  switch (status) {
    case "completed":
    case "ok":
      return "success";
    case "running":
      return "accent";
    case "interrupted":
      return "warn";
    case "error":
      return "danger";
    default:
      return "neutral";
  }
}

function formatRunOptionLabel(run: TraceRunSummary, index: number, total: number): string {
  const num = total - index;
  const prompt = run.userPromptPreview?.trim() || "本轮执行";
  const shortPrompt = prompt.length > 26 ? `${prompt.slice(0, 26)}…` : prompt;
  return `#${num} · ${shortPrompt} (${formatDurationCompact(run.totalDurationMs)})`;
}

function computeTimelineBar(
  runStartMs: number,
  runTotalMs: number,
  span: TraceSpanSummary
): { leftPct: number; widthPct: number; ttftPct: number } {
  const spanStartMs = Date.parse(span.startedAt);
  const safeTotal = Math.max(1, runTotalMs);
  const offsetMs = Number.isFinite(spanStartMs) ? Math.max(0, spanStartMs - runStartMs) : 0;
  const rawLeft = (offsetMs / safeTotal) * 100;
  const leftPct = Math.min(96, Math.max(0, Number(rawLeft.toFixed(2))));
  const rawWidth = (Math.max(1, span.durationMs) / safeTotal) * 100;
  const widthPct = Math.min(100 - leftPct, Math.max(3, Number(rawWidth.toFixed(2))));
  const ttftPct =
    span.kind === "llm" &&
    span.ttftMs !== undefined &&
    span.durationMs > 0
      ? Math.min(95, Math.max(6, Number(((span.ttftMs / span.durationMs) * 100).toFixed(1))))
      : 0;
  return { leftPct, widthPct, ttftPct };
}

/**
 * 右侧分屏「执行分析」面板：
 * 展示单轮任务的模型推理与工具调用瀑布流时间轴，点击节点按需懒加载完整提示词、工具定义与返回结果。
 *
 * @author ding.shichen
 */
export const TraceInspectorPane: React.FC = () => {
  const {
    activeSessionId,
    settings,
    traceRuns,
    traceSpansByRunId,
    tracePayloadsBySpanId,
    selectedTraceRunId,
    traceLoadingRunId,
    traceLoadingSpanId,
    togglePanel,
    selectTraceRun,
    loadTraceRuns,
    loadTraceSpanPayload,
    openSettings,
    showToast
  } = useHarnessStore();

  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<"overview" | "prompt" | "output">("overview");
  const [promptFilter, setPromptFilter] = useState("");
  const [expandedMsgIndexes, setExpandedMsgIndexes] = useState<Record<number, boolean>>({});
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const { isExpanded } = useExpandedPane("trace");

  const activeRun = useMemo(() => {
    if (traceRuns.length === 0) return null;
    if (selectedTraceRunId) {
      return traceRuns.find((r) => r.runId === selectedTraceRunId) ?? traceRuns[0] ?? null;
    }
    return traceRuns[0] ?? null;
  }, [traceRuns, selectedTraceRunId]);

  const spans = useMemo(
    () => (activeRun ? (traceSpansByRunId[activeRun.runId] ?? []) : []),
    [activeRun, traceSpansByRunId]
  );

  useEffect(() => {
    if (activeSessionId && activeRun && !traceSpansByRunId[activeRun.runId]) {
      void selectTraceRun(activeRun.runId);
    }
  }, [activeSessionId, activeRun, traceSpansByRunId, selectTraceRun]);

  useEffect(() => {
    if (spans.length === 0) {
      setSelectedSpanId(null);
      return;
    }
    if (!selectedSpanId || !spans.some((s) => s.spanId === selectedSpanId)) {
      setSelectedSpanId(spans[0]!.spanId);
    }
  }, [spans, selectedSpanId]);

  const selectedSpan = useMemo(
    () => spans.find((s) => s.spanId === selectedSpanId) ?? null,
    [spans, selectedSpanId]
  );

  const selectedPayload: TraceSpanPayload | null | undefined = selectedSpan
    ? tracePayloadsBySpanId[selectedSpan.spanId]
    : undefined;

  useEffect(() => {
    if (!selectedSpan) return;
    setPromptFilter("");
    setExpandedMsgIndexes({});
    setToolsExpanded(false);
    if (selectedSpan.hasFullPayload) {
      void loadTraceSpanPayload(selectedSpan.spanId);
    }
  }, [selectedSpan?.spanId, selectedSpan?.hasFullPayload, loadTraceSpanPayload]);

  const runStartMs = useMemo(() => {
    if (!activeRun) return 0;
    const parsed = Date.parse(activeRun.startedAt);
    return Number.isFinite(parsed) ? parsed : 0;
  }, [activeRun]);

  const runTotalMs = useMemo(() => {
    if (!activeRun) return 1;
    if (activeRun.totalDurationMs > 0) return activeRun.totalDurationMs;
    const maxEnd = spans.reduce((acc, sp) => {
      const st = Date.parse(sp.startedAt);
      if (!Number.isFinite(st)) return acc;
      return Math.max(acc, st - runStartMs + sp.durationMs);
    }, 1);
    return Math.max(1, maxEnd);
  }, [activeRun, spans, runStartMs]);

  const isSettingFullEnabled = Boolean(settings?.tracePolicy?.enabled);
  const errorToolCount = spans.filter((s) => s.kind === "tool" && s.status === "error").length;

  const filteredMessages = useMemo(() => {
    if (!selectedPayload || selectedPayload.kind !== "llm") return [];
    const q = promptFilter.trim().toLowerCase();
    if (!q) return selectedPayload.messages;
    return selectedPayload.messages.filter(
      (m) =>
        m.role.toLowerCase().includes(q) ||
        m.content.toLowerCase().includes(q) ||
        (m.name?.toLowerCase().includes(q) ?? false)
    );
  }, [selectedPayload, promptFilter]);

  return (
    <section
      aria-label="执行分析"
      data-testid="trace-inspector-pane"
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
          <ExpandedPaneLeftSidebarButton pane="trace" />
          <Activity className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="truncate font-semibold text-fg" data-testid="trace-pane-title">
            执行分析
          </span>
          <button
            type="button"
            data-testid="trace-pane-mode-btn"
            onClick={() => openSettings("trace")}
            title="前往设置调整追踪级别"
            className="shrink-0 rounded-full transition hover:opacity-85"
          >
            <Badge
              tone={
                activeRun?.traceLevel === "full" || isSettingFullEnabled ? "accent" : "neutral"
              }
              size="xs"
              pill
            >
              {formatTraceLevelLabel(activeRun?.traceLevel ?? (isSettingFullEnabled ? "full" : "summary"))}
            </Badge>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="iconXs"
            aria-label="刷新执行分析"
            title="刷新"
            onClick={() => {
              if (activeSessionId) {
                void loadTraceRuns(activeSessionId);
                if (activeRun) {
                  void selectTraceRun(activeRun.runId);
                }
              }
            }}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${traceLoadingRunId ? "animate-spin" : ""}`}
            />
          </Button>
          <PaneExpandToggleButton pane="trace" />
          <Button
            variant="ghost"
            size="iconXs"
            aria-label="关闭执行分析面板"
            title="关闭"
            onClick={() => togglePanel("trace")}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
          <ExpandedPaneWindowControls pane="trace" />
        </div>
      </header>

      {traceRuns.length === 0 || !activeRun ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-xs text-fg-muted">
          <Activity className="h-7 w-7 text-fg-muted" />
          <div className="font-medium text-fg-secondary">暂无执行轨迹记录</div>
          <p className="max-w-[280px] text-[11px] leading-relaxed">
            发送指令后，这里会自动呈现每次大模型推理耗时、工具调用耗时与执行瀑布流；如需查看完整提示词与工具结果，可在设置中开启「深度追踪」。
          </p>
          <Button
            variant="secondary"
            size="xs"
            onClick={() => openSettings("trace")}
            className="mt-1"
          >
            <Settings className="h-3 w-3" />
            <span>前往追踪设置</span>
          </Button>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden text-xs">
          {/* 2. 轮次切换与四宫格总览 */}
          <div className="shrink-0 space-y-2.5 border-b border-subtle bg-sidebar px-3 py-2.5">
            <div className="flex items-center gap-2">
              <Select
                aria-label="选择执行轮次"
                data-testid="trace-run-select"
                controlSize="xs"
                fullWidth
                value={activeRun.runId}
                onChange={(e) => void selectTraceRun(e.target.value)}
              >
                {traceRuns.map((run, idx) => (
                  <option key={run.runId} value={run.runId}>
                    {formatRunOptionLabel(run, idx, traceRuns.length)}
                  </option>
                ))}
              </Select>
              <Badge tone={statusTone(activeRun.status)} size="xs" pill>
                {formatTraceRunStatusLabel(activeRun.status)}
              </Badge>
            </div>

            <div className="grid grid-cols-4 gap-1.5" data-testid="trace-run-metrics">
              <div className="rounded-lg border border-subtle bg-elevated px-2 py-1.5">
                <div className="text-[10px] text-fg-muted">总耗时</div>
                <div className="font-code mt-0.5 font-semibold text-fg">
                  {formatDurationCompact(activeRun.totalDurationMs)}
                </div>
                {activeRun.waitDurationMs > 0 && (
                  <div className="text-[10px] text-fg-muted">
                    含等待 {formatDurationCompact(activeRun.waitDurationMs)}
                  </div>
                )}
              </div>
              <div className="rounded-lg border border-subtle bg-elevated px-2 py-1.5">
                <div className="text-[10px] text-fg-muted">模型推理</div>
                <div className="font-code mt-0.5 font-semibold text-fg">
                  {activeRun.llmCallCount} 次 · {formatDurationCompact(activeRun.llmDurationMs)}
                </div>
              </div>
              <div className="rounded-lg border border-subtle bg-elevated px-2 py-1.5">
                <div className="text-[10px] text-fg-muted">工具调用</div>
                <div className="font-code mt-0.5 font-semibold text-fg">
                  {activeRun.toolCallCount} 次 · {formatDurationCompact(activeRun.toolDurationMs)}
                </div>
                {errorToolCount > 0 && (
                  <div className="text-[10px] text-diff-del-fg">{errorToolCount} 项失败</div>
                )}
              </div>
              <div className="rounded-lg border border-subtle bg-elevated px-2 py-1.5">
                <div className="text-[10px] text-fg-muted">Token</div>
                <div className="font-code mt-0.5 font-semibold text-fg">
                  {activeRun.usage ? formatCompactTokens(activeRun.usage.totalTokens) : "0"}
                </div>
                {activeRun.usage && (
                  <div className="font-code truncate text-[10px] text-fg-muted">
                    {formatCompactTokens(activeRun.usage.inputTokens)}/
                    {formatCompactTokens(activeRun.usage.outputTokens)}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 3. 瀑布流时间轴（上半区） */}
          <div className="slim-scroll max-h-[42%] min-h-[130px] shrink-0 overflow-y-auto border-b border-subtle px-2 py-2">
            {spans.length === 0 ? (
              <div className="flex h-20 items-center justify-center text-[11px] text-fg-muted">
                {traceLoadingRunId === activeRun.runId ? (
                  <span className="flex items-center gap-1.5">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    正在加载执行步骤...
                  </span>
                ) : (
                  "暂无步骤明细"
                )}
              </div>
            ) : (
              <div className="space-y-1" data-testid="trace-waterfall-list">
                {spans.map((span) => {
                  const isSelected = span.spanId === selectedSpan?.spanId;
                  const isChild = Boolean(span.parentSpanId);
                  const { leftPct, widthPct, ttftPct } = computeTimelineBar(
                    runStartMs,
                    runTotalMs,
                    span
                  );
                  const isError = span.status === "error";
                  return (
                    <button
                      key={span.spanId}
                      type="button"
                      data-testid={`trace-span-row-${span.spanId}`}
                      onClick={() => setSelectedSpanId(span.spanId)}
                      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition ${
                        isSelected
                          ? "bg-active border border-strong"
                          : "border border-transparent hover:bg-hover"
                      } ${isChild ? "pl-5" : ""}`}
                    >
                      <div className="flex min-w-0 w-[44%] shrink-0 items-center gap-1.5">
                        {span.kind === "llm" ? (
                          <Cpu className="h-3.5 w-3.5 shrink-0 text-accent" />
                        ) : span.kind === "interrupt" ? (
                          <Clock className="h-3.5 w-3.5 shrink-0 text-status-warn-fg" />
                        ) : isError ? (
                          <XCircle className="h-3.5 w-3.5 shrink-0 text-diff-del-fg" />
                        ) : (
                          <Wrench className="h-3.5 w-3.5 shrink-0 text-fg-secondary" />
                        )}
                        <span className="truncate text-[11px] font-medium text-fg">
                          {span.kind === "llm"
                            ? `第 ${span.stepIndex ?? span.seq} 步 · ${span.name}`
                            : span.name}
                        </span>
                        {span.actor !== "root" && (
                          <Badge tone="elevated" size="xs">
                            {formatTraceActorLabel(span.actor)}
                          </Badge>
                        )}
                      </div>

                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <div className="relative h-2.5 flex-1 overflow-hidden rounded-full bg-sidebar">
                          <div
                            style={{ marginLeft: `${leftPct}%`, width: `${widthPct}%` }}
                            className={`relative flex h-full overflow-hidden rounded-full ${
                              isError
                                ? "bg-status-danger-bg"
                                : span.kind === "llm"
                                  ? "bg-accent"
                                  : span.kind === "interrupt"
                                    ? "bg-status-warn-bg"
                                    : "bg-status-success-bg"
                            }`}
                          >
                            {ttftPct > 0 && (
                              <div
                                style={{ width: `${ttftPct}%` }}
                                className="h-full bg-on-solid/35"
                              />
                            )}
                          </div>
                        </div>
                        <span className="font-code w-14 shrink-0 text-right text-[10.5px] text-fg-secondary">
                          {formatDurationCompact(span.durationMs)}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* 4. 节点深度检查器（下半区） */}
          <div className="slim-scroll min-h-0 flex-1 overflow-y-auto p-3">
            {!selectedSpan ? (
              <div className="py-8 text-center text-[11px] text-fg-muted">
                点击上方任一执行节点查看详情
              </div>
            ) : (
              <div className="space-y-3" data-testid="trace-span-inspector">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Badge tone={statusTone(selectedSpan.status)} size="xs" pill>
                      {formatTraceSpanKindLabel(selectedSpan.kind)}
                    </Badge>
                    <span className="truncate font-semibold text-fg">{selectedSpan.name}</span>
                  </div>
                  <div className="font-code flex items-center gap-2 text-[11px] text-fg-secondary">
                    <span>耗时 {formatDurationCompact(selectedSpan.durationMs)}</span>
                    {selectedSpan.ttftMs !== undefined && (
                      <span>首字 {formatDurationCompact(selectedSpan.ttftMs)}</span>
                    )}
                    {selectedSpan.approvalWaitMs !== undefined && selectedSpan.approvalWaitMs > 0 && (
                      <span>审批等待 {formatDurationCompact(selectedSpan.approvalWaitMs)}</span>
                    )}
                  </div>
                </div>

                {selectedSpan.kind === "llm" && (
                  <>
                    <div
                      role="tablist"
                      aria-label="模型推理详情标签页"
                      className="flex items-center gap-1 rounded-lg bg-sidebar p-0.5 text-[11px]"
                    >
                      {(
                        [
                          { id: "overview", label: "概览" },
                          { id: "prompt", label: "提示词" },
                          { id: "output", label: "模型输出" }
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={detailTab === tab.id}
                          data-testid={`trace-tab-${tab.id}`}
                          onClick={() => setDetailTab(tab.id)}
                          className={`flex-1 rounded-md px-2 py-1 font-medium transition ${
                            detailTab === tab.id
                              ? "bg-elevated text-fg shadow-sm"
                              : "text-fg-secondary hover:text-fg"
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    {detailTab === "overview" && (
                      <div className="space-y-2 rounded-xl border border-subtle bg-sidebar p-2.5 text-[11px]">
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            输入消息数：
                            <strong className="font-code text-fg">
                              {selectedSpan.llmMeta?.messageCount ?? 0} 条
                            </strong>
                          </div>
                          <div>
                            注入工具定义：
                            <strong className="font-code text-fg">
                              {selectedSpan.llmMeta?.toolDefCount ?? 0} 个
                            </strong>
                          </div>
                          <div>
                            输入字符估算：
                            <strong className="font-code text-fg">
                              {selectedSpan.llmMeta?.inputCharsEstimate ?? 0}
                            </strong>
                          </div>
                          <div>
                            模型输出工具：
                            <strong className="font-code text-fg">
                              {selectedSpan.llmMeta?.toolCallNames.length
                                ? selectedSpan.llmMeta.toolCallNames.join(", ")
                                : "无"}
                            </strong>
                          </div>
                          {selectedSpan.llmMeta?.usage && (
                            <div className="col-span-2 font-code text-fg-secondary">
                              Token：输入 {selectedSpan.llmMeta.usage.inputTokens}（缓存命中{" "}
                              {selectedSpan.llmMeta.usage.cachedInputTokens}）/ 输出{" "}
                              {selectedSpan.llmMeta.usage.outputTokens} / 思考{" "}
                              {selectedSpan.llmMeta.usage.reasoningTokens}
                            </div>
                          )}
                        </div>
                        {selectedSpan.llmMeta?.errorMessage && (
                          <div className="rounded-lg bg-status-danger-bg px-2.5 py-1.5 text-status-danger-fg">
                            {selectedSpan.llmMeta.errorMessage}
                          </div>
                        )}
                      </div>
                    )}

                    {detailTab === "prompt" && (
                      <div className="space-y-2.5">
                        {!selectedSpan.hasFullPayload ? (
                          <div className="space-y-2 rounded-xl border border-subtle bg-sidebar p-3 text-[11px] text-fg-secondary">
                            <div>
                              本步在「轻量摘要」模式下运行（或详细载荷已被自动/手动清理），仅保留元信息：共{" "}
                              <strong className="font-code text-fg">
                                {selectedSpan.llmMeta?.messageCount ?? 0}
                              </strong>{" "}
                              条上下文消息、{" "}
                              <strong className="font-code text-fg">
                                {selectedSpan.llmMeta?.toolDefCount ?? 0}
                              </strong>{" "}
                              个可用工具（系统提示词约{" "}
                              <strong className="font-code text-fg">
                                {selectedSpan.llmMeta?.systemPromptChars ?? 0}
                              </strong>{" "}
                              字符）。
                            </div>
                            {!isSettingFullEnabled && (
                              <Button
                                variant="secondary"
                                size="xs"
                                onClick={() => openSettings("trace")}
                              >
                                <Settings className="h-3 w-3" />
                                <span>前往设置开启深度追踪</span>
                              </Button>
                            )}
                          </div>
                        ) : traceLoadingSpanId === selectedSpan.spanId && !selectedPayload ? (
                          <div className="flex items-center gap-2 py-4 text-[11px] text-fg-muted">
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            <span>正在加载完整提示词栈...</span>
                          </div>
                        ) : selectedPayload?.kind === "llm" ? (
                          <div className="space-y-2.5" data-testid="trace-full-prompt-view">
                            {selectedPayload.truncated && (
                              <div className="rounded-lg bg-status-warn-bg px-2.5 py-1 text-[10.5px] text-status-warn-fg">
                                部分超长文本已按单字段上限安全截断（原始载荷约{" "}
                                {formatBytesCompact(selectedPayload.originalBytes)}）。
                              </div>
                            )}

                            {selectedPayload.systemPrompt && (
                              <div className="rounded-xl border border-subtle bg-sidebar p-2.5">
                                <div className="mb-1.5 flex items-center justify-between gap-2">
                                  <span className="text-[11px] font-semibold text-fg">
                                    系统提示词
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void copyTextToClipboard(
                                        selectedPayload.systemPrompt!,
                                        showToast,
                                        "已复制系统提示词"
                                      )
                                    }
                                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-fg-secondary hover:bg-hover"
                                  >
                                    <Copy className="h-3 w-3" />
                                    <span>复制</span>
                                  </button>
                                </div>
                                <pre className="slim-scroll max-h-44 overflow-auto whitespace-pre-wrap break-words font-code text-[11px] leading-relaxed text-fg-secondary">
                                  {selectedPayload.systemPrompt}
                                </pre>
                              </div>
                            )}

                            <div className="space-y-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] font-semibold text-fg">
                                  对话消息栈 ({selectedPayload.messages.length})
                                </span>
                                <div className="relative w-44">
                                  <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-fg-muted" />
                                  <Input
                                    value={promptFilter}
                                    onChange={(e) => setPromptFilter(e.target.value)}
                                    placeholder="过滤消息内容..."
                                    aria-label="过滤提示词消息"
                                    controlSize="xs"
                                    fullWidth
                                    className="pl-6"
                                  />
                                </div>
                              </div>

                              {filteredMessages.map((msg) => {
                                const isOpen =
                                  expandedMsgIndexes[msg.index] ??
                                  (msg.index === selectedPayload.messages.length - 1);
                                return (
                                  <div
                                    key={msg.index}
                                    className="rounded-lg border border-subtle bg-sidebar"
                                  >
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedMsgIndexes((prev) => ({
                                          ...prev,
                                          [msg.index]: !isOpen
                                        }))
                                      }
                                      className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] hover:bg-hover"
                                    >
                                      <div className="flex min-w-0 items-center gap-1.5">
                                        {isOpen ? (
                                          <ChevronDown className="h-3 w-3 shrink-0 text-fg-muted" />
                                        ) : (
                                          <ChevronRight className="h-3 w-3 shrink-0 text-fg-muted" />
                                        )}
                                        <Badge tone="elevated" size="xs" mono>
                                          #{msg.index + 1} · {msg.role}
                                        </Badge>
                                        {msg.name && (
                                          <span className="font-code truncate text-[10.5px] text-fg-secondary">
                                            {msg.name}
                                          </span>
                                        )}
                                      </div>
                                      <span className="font-code shrink-0 text-[10px] text-fg-muted">
                                        {msg.content.length} 字
                                      </span>
                                    </button>
                                    {isOpen && (
                                      <div className="space-y-1.5 border-t border-subtle px-2.5 py-2">
                                        {msg.content && (
                                          <pre className="slim-scroll max-h-56 overflow-auto whitespace-pre-wrap break-words font-code text-[11px] leading-relaxed text-fg">
                                            {msg.content}
                                          </pre>
                                        )}
                                        {msg.toolCalls && msg.toolCalls.length > 0 && (
                                          <div className="space-y-1">
                                            {msg.toolCalls.map((tc, idx) => (
                                              <div
                                                key={`${tc.id ?? idx}`}
                                                className="rounded bg-elevated px-2 py-1 font-code text-[10.5px] text-fg-secondary"
                                              >
                                                调用工具 {tc.name}({tc.args})
                                              </div>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>

                            {selectedPayload.tools.length > 0 && (
                              <div className="rounded-xl border border-subtle bg-sidebar">
                                <button
                                  type="button"
                                  onClick={() => setToolsExpanded((v) => !v)}
                                  className="flex w-full items-center justify-between px-2.5 py-1.5 text-[11px] font-medium text-fg hover:bg-hover"
                                >
                                  <span>可用工具定义 ({selectedPayload.tools.length})</span>
                                  {toolsExpanded ? (
                                    <ChevronDown className="h-3 w-3" />
                                  ) : (
                                    <ChevronRight className="h-3 w-3" />
                                  )}
                                </button>
                                {toolsExpanded && (
                                  <div className="space-y-1 border-t border-subtle p-2">
                                    {selectedPayload.tools.map((t) => (
                                      <div
                                        key={t.name}
                                        className="rounded bg-elevated px-2 py-1 text-[10.5px]"
                                      >
                                        <div className="font-code font-medium text-fg">
                                          {t.name}
                                        </div>
                                        {t.schemaPreview && (
                                          <div className="text-fg-muted">{t.schemaPreview}</div>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        ) : null}
                      </div>
                    )}

                    {detailTab === "output" && (
                      <div className="space-y-2">
                        {selectedPayload?.kind === "llm" ? (
                          <>
                            {selectedPayload.responseReasoning && (
                              <div className="rounded-xl border border-subtle bg-sidebar p-2.5">
                                <div className="mb-1 text-[11px] font-semibold text-fg-secondary">
                                  思考过程
                                </div>
                                <pre className="slim-scroll max-h-40 overflow-auto whitespace-pre-wrap break-words font-code text-[11px] text-fg-muted">
                                  {selectedPayload.responseReasoning}
                                </pre>
                              </div>
                            )}
                            {selectedPayload.responseText && (
                              <div className="rounded-xl border border-subtle bg-sidebar p-2.5">
                                <div className="mb-1 text-[11px] font-semibold text-fg">
                                  模型回复正文
                                </div>
                                <pre className="slim-scroll max-h-56 overflow-auto whitespace-pre-wrap break-words font-code text-[11px] text-fg">
                                  {selectedPayload.responseText}
                                </pre>
                              </div>
                            )}
                            {selectedPayload.responseToolCalls &&
                              selectedPayload.responseToolCalls.length > 0 && (
                                <div className="space-y-1 rounded-xl border border-subtle bg-sidebar p-2.5">
                                  <div className="text-[11px] font-semibold text-fg">
                                    发起的工具调用
                                  </div>
                                  {selectedPayload.responseToolCalls.map((tc, i) => (
                                    <div
                                      key={`${tc.id ?? i}`}
                                      className="rounded bg-elevated px-2 py-1 font-code text-[10.5px] text-fg-secondary"
                                    >
                                      {tc.name}({tc.args})
                                    </div>
                                  ))}
                                </div>
                              )}
                          </>
                        ) : (
                          <div className="space-y-2 rounded-xl border border-subtle bg-sidebar p-2.5 text-[11px]">
                            {selectedSpan.llmMeta?.reasoningPreview && (
                              <div>
                                <div className="mb-0.5 font-medium text-fg-secondary">思考预览</div>
                                <div className="whitespace-pre-wrap text-fg-muted">
                                  {selectedSpan.llmMeta.reasoningPreview}
                                </div>
                              </div>
                            )}
                            {selectedSpan.llmMeta?.textPreview ? (
                              <div>
                                <div className="mb-0.5 font-medium text-fg-secondary">回复预览</div>
                                <div className="whitespace-pre-wrap text-fg">
                                  {selectedSpan.llmMeta.textPreview}
                                </div>
                              </div>
                            ) : (
                              <div className="text-fg-muted">
                                本步未生成文本回复
                                {selectedSpan.llmMeta?.toolCallNames.length
                                  ? `，发起了 ${selectedSpan.llmMeta.toolCallNames.join("、")} 调用`
                                  : ""}
                                。
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}

                {selectedSpan.kind === "tool" && (
                  <div className="space-y-2.5">
                    <div className="rounded-xl border border-subtle bg-sidebar p-2.5">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-fg">
                          输入参数 ({formatBytesCompact(selectedSpan.toolMeta?.argsBytes ?? 0)})
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void copyTextToClipboard(
                              selectedPayload?.kind === "tool"
                                ? selectedPayload.args
                                : (selectedSpan.toolMeta?.argsPreview ?? ""),
                              showToast,
                              "已复制工具输入参数"
                            )
                          }
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-fg-secondary hover:bg-hover"
                        >
                          <Copy className="h-3 w-3" />
                          <span>复制</span>
                        </button>
                      </div>
                      <pre className="slim-scroll max-h-40 overflow-auto whitespace-pre-wrap break-words font-code text-[11px] text-fg-secondary">
                        {selectedPayload?.kind === "tool"
                          ? selectedPayload.args
                          : (selectedSpan.toolMeta?.argsPreview || "{}")}
                      </pre>
                    </div>

                    <div className="rounded-xl border border-subtle bg-sidebar p-2.5">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-fg">
                          执行结果 ({formatBytesCompact(selectedSpan.toolMeta?.resultBytes ?? 0)})
                          {!selectedSpan.hasFullPayload && " · 轻量预览"}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void copyTextToClipboard(
                              selectedPayload?.kind === "tool"
                                ? selectedPayload.result
                                : (selectedSpan.toolMeta?.resultPreview ?? ""),
                              showToast,
                              "已复制工具执行结果"
                            )
                          }
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-fg-secondary hover:bg-hover"
                        >
                          <Copy className="h-3 w-3" />
                          <span>复制</span>
                        </button>
                      </div>
                      {traceLoadingSpanId === selectedSpan.spanId && !selectedPayload ? (
                        <div className="flex items-center gap-1.5 py-2 text-[11px] text-fg-muted">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          <span>正在加载完整结果...</span>
                        </div>
                      ) : (
                        <pre className="slim-scroll max-h-60 overflow-auto whitespace-pre-wrap break-words font-code text-[11px] text-fg">
                          {selectedPayload?.kind === "tool"
                            ? selectedPayload.result
                            : (selectedSpan.toolMeta?.resultPreview || "(无输出)")}
                        </pre>
                      )}
                    </div>
                  </div>
                )}

                {selectedSpan.kind === "interrupt" && (
                  <div className="rounded-xl border border-subtle bg-sidebar p-2.5 text-[11px] text-fg-secondary">
                    该节点记录了等待人工审批/澄清/接管的挂起时长（
                    {formatDurationCompact(selectedSpan.durationMs)}），不计入模型推理或工具净执行耗时。
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
