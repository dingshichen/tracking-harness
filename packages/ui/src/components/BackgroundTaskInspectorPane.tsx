import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  Check,
  Copy,
  Layers,
  Loader2,
  RefreshCw,
  Square,
  WrapText,
  X
} from "lucide-react";
import {
  useHarnessStore
} from "../store/useHarnessStore.js";
import { Badge, Button, Select } from "../primitives/index.js";
import { computeBackgroundTaskDurationMs } from "../utils/background-task-display.js";
import {
  formatBackgroundTaskKindLabel,
  formatBackgroundTaskStatusLabel,
  formatDurationCompact
} from "../utils/labels.js";
import { copyTextToClipboard } from "./ContextMenu.js";
import {
  ExpandedPaneLeftSidebarButton,
  ExpandedPaneWindowControls,
  PaneExpandToggleButton,
  useExpandedPane
} from "./PaneExpandControls.js";

function backgroundTaskStatusTone(
  status: string
): "neutral" | "success" | "warn" | "danger" | "accent" {
  switch (status) {
    case "completed":
      return "success";
    case "running":
      return "accent";
    case "failed":
      return "danger";
    case "stopped":
    default:
      return "neutral";
  }
}

function formatTimeLabel(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

/**
 * 右侧主分屏「后台任务」详情与实时日志面板：
 * 支持多后台任务即时切换、查看命令/子代理指令、实时流式日志跟随、按需加载完整落盘日志以及独立停止任务。
 *
 * @author ding.shichen
 */
export const BackgroundTaskInspectorPane: React.FC = () => {
  const backgroundTasks = useHarnessStore((s) => s.backgroundTasks);
  const activeBackgroundTaskId = useHarnessStore((s) => s.activeBackgroundTaskId);
  const stoppingBackgroundTaskIds = useHarnessStore((s) => s.stoppingBackgroundTaskIds);
  const openBackgroundTaskPanel = useHarnessStore((s) => s.openBackgroundTaskPanel);
  const closeBackgroundTaskPanel = useHarnessStore((s) => s.closeBackgroundTaskPanel);
  const loadBackgroundTaskOutput = useHarnessStore((s) => s.loadBackgroundTaskOutput);
  const stopBackgroundTask = useHarnessStore((s) => s.stopBackgroundTask);
  const showToast = useHarnessStore((s) => s.showToast);

  const { isExpanded } = useExpandedPane("background");
  const [wrapLines, setWrapLines] = useState(true);
  const [copiedField, setCopiedField] = useState<"command" | "output" | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const logScrollRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  const lastFetchedTotalRef = useRef<number>(0);

  const activeTask = useMemo(() => {
    if (backgroundTasks.length === 0) return null;
    if (activeBackgroundTaskId) {
      const matched = backgroundTasks.find((t) => t.taskId === activeBackgroundTaskId);
      if (matched) return matched;
    }
    return (
      [...backgroundTasks].reverse().find((t) => t.status === "running") ??
      backgroundTasks[backgroundTasks.length - 1] ??
      null
    );
  }, [activeBackgroundTaskId, backgroundTasks]);

  const isRunning = activeTask?.status === "running";
  const isStopping = activeTask ? stoppingBackgroundTaskIds.includes(activeTask.taskId) : false;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    autoFollowRef.current = true;
    setShowScrollBottom(false);
    lastFetchedTotalRef.current = 0;
  }, [activeTask?.taskId]);

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, activeTask?.taskId]);

  // 历史已结束任务若无内存流内容且磁盘日志可用，或流式输出超出 64KB 持久化阈值时自动拉取完整/尾部日志
  const activeTaskId = activeTask?.taskId;
  const activeTotalChars = activeTask?.totalOutputChars ?? 0;
  const activeTruncatedInStream = Boolean(activeTask?.truncatedInStream);
  const activeHasLocalOutput = Boolean(
    activeTask && (activeTask.fullOutput !== undefined || activeTask.streamOutput.length > 0)
  );

  useEffect(() => {
    if (!activeTaskId || !activeTask) return;
    if (activeTask.loadingOutput || activeTask.outputError) return;

    // 历史任务尚无流式输出时首次按需加载
    if (!activeHasLocalOutput && activeTask.logAvailable && activeTotalChars > 0) {
      lastFetchedTotalRef.current = activeTotalChars;
      void loadBackgroundTaskOutput(activeTaskId, { tailChars: 65_536 });
      return;
    }

    // 运行中超 64KB 持久化上限后，随着 totalOutputChars 增长增量拉取最新尾巴
    if (activeTruncatedInStream && activeTotalChars > lastFetchedTotalRef.current) {
      const prevOffset = activeTask.fullOutputTotalChars ?? lastFetchedTotalRef.current;
      lastFetchedTotalRef.current = activeTotalChars;
      if (activeTask.fullOutput !== undefined && prevOffset > 0 && prevOffset < activeTotalChars) {
        void loadBackgroundTaskOutput(activeTaskId, {
          offsetChars: prevOffset,
          limitChars: 65_536,
          append: true
        });
      } else {
        void loadBackgroundTaskOutput(activeTaskId, { tailChars: 65_536 });
      }
    }
  }, [
    activeHasLocalOutput,
    activeTask,
    activeTaskId,
    activeTotalChars,
    activeTruncatedInStream,
    loadBackgroundTaskOutput
  ]);

  const displayedLogText = useMemo(() => {
    if (!activeTask) return "";
    if (activeTask.fullOutput !== undefined) return activeTask.fullOutput;
    if (activeTask.streamOutput) return activeTask.streamOutput;
    if (activeTask.outputPreview) return activeTask.outputPreview;
    return "";
  }, [activeTask]);

  useEffect(() => {
    if (!autoFollowRef.current) return;
    const el = logScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [displayedLogText.length, activeTask?.taskId]);

  const handleScroll = () => {
    const el = logScrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 36;
    autoFollowRef.current = nearBottom;
    setShowScrollBottom(!nearBottom && el.scrollHeight > el.clientHeight + 40);
  };

  const scrollToBottom = () => {
    const el = logScrollRef.current;
    if (!el) return;
    autoFollowRef.current = true;
    setShowScrollBottom(false);
    el.scrollTop = el.scrollHeight;
  };

  const handleCopy = async (field: "command" | "output", content: string) => {
    if (!content) return;
    const ok = await copyTextToClipboard(
      content,
      showToast,
      field === "command" ? "已复制任务指令" : "已复制输出日志"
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

  const durationMs = activeTask ? computeBackgroundTaskDurationMs(activeTask, nowMs) : null;
  const specText = activeTask?.command || activeTask?.prompt || "";
  const canLoadFullLog = Boolean(
    activeTask &&
      activeTask.logAvailable &&
      (activeTask.truncatedInStream ||
        (activeTask.fullOutput === undefined &&
          (activeTask.totalOutputChars ?? 0) > (activeTask.streamOutput.length || 0)))
  );

  return (
    <section
      aria-label="后台任务详情"
      data-testid="background-task-inspector-pane"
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
          <ExpandedPaneLeftSidebarButton pane="background" />
          <Layers className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate font-semibold text-fg" data-testid="bg-pane-title">
            后台任务
          </span>
          {activeTask && (
            <>
              <Badge tone="elevated" size="xs" data-testid="bg-pane-kind-badge">
                {formatBackgroundTaskKindLabel(activeTask.kind, activeTask.subagentType)}
              </Badge>
              <Badge
                tone={backgroundTaskStatusTone(activeTask.status)}
                size="xs"
                pill
                data-testid="bg-pane-status-badge"
              >
                {formatBackgroundTaskStatusLabel(activeTask.status)}
              </Badge>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {activeTask && isRunning && (
            <Button
              variant="danger"
              size="xs"
              data-testid="bg-pane-stop-btn"
              disabled={isStopping}
              onClick={() => void stopBackgroundTask(activeTask.taskId)}
            >
              {isStopping ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : (
                <Square className="h-3 w-3 fill-current" aria-hidden="true" />
              )}
              <span>停止</span>
            </Button>
          )}
          <PaneExpandToggleButton pane="background" />
          <Button
            variant="ghost"
            size="iconXs"
            data-testid="bg-pane-close-btn"
            aria-label="关闭后台任务面板"
            title="关闭"
            onClick={closeBackgroundTaskPanel}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          <ExpandedPaneWindowControls pane="background" />
        </div>
      </header>

      {!activeTask ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-fg-muted">
          当前会话尚无后台任务记录
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* 2. 多任务切换与元数据概览 */}
          <div className="shrink-0 space-y-2 border-b border-subtle bg-sidebar/50 px-3 py-2.5 text-xs">
            {backgroundTasks.length > 1 && (
              <Select
                aria-label="切换后台任务"
                data-testid="bg-pane-task-selector"
                value={activeTask.taskId}
                onChange={(e) => openBackgroundTaskPanel(e.target.value)}
              >
                {[...backgroundTasks].reverse().map((task) => (
                  <option key={task.taskId} value={task.taskId}>
                    {`[${formatBackgroundTaskStatusLabel(task.status)}] ${task.label}`}
                  </option>
                ))}
              </Select>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-muted">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-code">{activeTask.taskId}</span>
                {durationMs !== null && (
                  <span className="font-code tabular-nums">
                    耗时 {formatDurationCompact(durationMs)}
                  </span>
                )}
                {activeTask.kind === "shell" &&
                  activeTask.exitCode !== undefined &&
                  activeTask.exitCode !== null && (
                    <span className="font-code">退出码 {activeTask.exitCode}</span>
                  )}
                {activeTask.kind === "subagent" &&
                  activeTask.stepCount !== undefined &&
                  activeTask.stepCount > 0 && <span>{activeTask.stepCount} 步</span>}
                {activeTask.autoBackgrounded && <span>超时自动转后台</span>}
              </div>
              <div className="flex items-center gap-2 font-code">
                {activeTask.startedAt && <span>开始 {formatTimeLabel(activeTask.startedAt)}</span>}
                {activeTask.endedAt && <span>结束 {formatTimeLabel(activeTask.endedAt)}</span>}
              </div>
            </div>

            {specText && (
              <div className="flex items-start justify-between gap-2 rounded-lg border border-subtle bg-elevated px-2.5 py-1.5">
                <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-all font-code text-[11px] leading-relaxed text-fg-secondary">
                  {specText}
                </pre>
                <button
                  type="button"
                  aria-label="复制任务指令"
                  title="复制任务指令"
                  onClick={() => void handleCopy("command", specText)}
                  className="shrink-0 rounded p-1 text-fg-muted transition hover:bg-hover hover:text-fg"
                >
                  {copiedField === "command" ? (
                    <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                </button>
              </div>
            )}

            {activeTask.error && (
              <div
                data-testid="bg-pane-error-banner"
                className="flex items-start gap-1.5 rounded-lg bg-status-danger-bg px-2.5 py-1.5 text-[11px] text-status-danger-fg"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 break-words">{activeTask.error}</span>
              </div>
            )}
          </div>

          {/* 3. 日志工具栏 */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-subtle px-3 py-1.5 text-[11px] text-fg-muted">
            <div className="flex items-center gap-2">
              <span className="font-medium text-fg-secondary">运行输出</span>
              {(activeTask.totalOutputChars ?? displayedLogText.length) > 0 && (
                <span className="font-code tabular-nums">
                  {activeTask.totalOutputChars ?? displayedLogText.length} 字符
                </span>
              )}
              {activeTask.loadingOutput && (
                <span className="inline-flex items-center gap-1 text-accent">
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                  <span>加载日志…</span>
                </span>
              )}
            </div>

            <div className="flex items-center gap-1">
              {canLoadFullLog && (
                <button
                  type="button"
                  data-testid="bg-pane-load-full-btn"
                  disabled={activeTask.loadingOutput}
                  onClick={() =>
                    void loadBackgroundTaskOutput(activeTask.taskId, {
                      offsetChars: 0,
                      limitChars: 262_144
                    })
                  }
                  className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-accent transition hover:bg-accent-soft disabled:opacity-50"
                >
                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                  <span>加载完整日志</span>
                </button>
              )}
              <button
                type="button"
                aria-label={wrapLines ? "关闭自动换行" : "开启自动换行"}
                title={wrapLines ? "关闭自动换行" : "开启自动换行"}
                aria-pressed={wrapLines}
                onClick={() => setWrapLines((v) => !v)}
                className={`rounded-md p-1 transition hover:bg-hover ${
                  wrapLines ? "bg-active text-fg" : "text-fg-muted"
                }`}
              >
                <WrapText className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                data-testid="bg-pane-copy-output-btn"
                aria-label="复制输出日志"
                title="复制输出日志"
                disabled={!displayedLogText}
                onClick={() => void handleCopy("output", displayedLogText)}
                className="rounded-md p-1 text-fg-muted transition hover:bg-hover hover:text-fg disabled:opacity-40"
              >
                {copiedField === "output" ? (
                  <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          {/* 4. 流式输出终端内容区 */}
          <div className="relative min-h-0 flex-1 bg-canvas">
            <div
              ref={logScrollRef}
              onScroll={handleScroll}
              data-testid="bg-pane-output-scroll"
              className="slim-scroll h-full overflow-auto px-3 py-2.5"
            >
              {activeTask.outputError ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-pane-error-banner px-3 py-2 text-xs text-status-danger-fg">
                  <span>{activeTask.outputError}</span>
                  <button
                    type="button"
                    data-testid="bg-pane-retry-output-btn"
                    onClick={() => {
                      lastFetchedTotalRef.current = activeTotalChars;
                      void loadBackgroundTaskOutput(activeTask.taskId, { tailChars: 65_536 });
                    }}
                    className="shrink-0 rounded-md border border-subtle bg-elevated px-2 py-0.5 text-[11px] font-medium text-fg transition hover:bg-hover"
                  >
                    重试加载日志
                  </button>
                </div>
              ) : null}
              {displayedLogText ? (
                activeTask.fullOutput === undefined && activeTask.streamChunks.length > 0 ? (
                  <pre
                    data-testid="bg-pane-output-content"
                    className={`m-0 font-code text-[11.5px] leading-relaxed text-fg ${
                      wrapLines ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                    }`}
                  >
                    {activeTask.streamChunks.map((chunk, idx) => (
                      <span
                        key={idx}
                        className={
                          chunk.stream === "stderr"
                            ? "text-status-danger-fg"
                            : chunk.stream === "info"
                              ? "text-fg-muted"
                              : "text-fg"
                        }
                      >
                        {chunk.text}
                      </span>
                    ))}
                  </pre>
                ) : (
                  <pre
                    data-testid="bg-pane-output-content"
                    className={`m-0 font-code text-[11.5px] leading-relaxed text-fg ${
                      wrapLines ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                    }`}
                  >
                    {displayedLogText}
                  </pre>
                )
              ) : (
                <div className="flex h-full items-center justify-center text-xs text-fg-muted">
                  {isRunning ? "等待输出…" : "暂无输出日志"}
                </div>
              )}
            </div>

            {showScrollBottom && (
              <button
                type="button"
                data-testid="bg-pane-scroll-bottom-btn"
                aria-label="滚动到底部"
                onClick={scrollToBottom}
                className="absolute bottom-3 right-3 inline-flex items-center gap-1 rounded-full border border-subtle bg-elevated px-2.5 py-1 text-[11px] font-medium text-fg shadow-popover transition hover:bg-hover"
              >
                <ArrowDown className="h-3 w-3" aria-hidden="true" />
                <span>回到底部</span>
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
