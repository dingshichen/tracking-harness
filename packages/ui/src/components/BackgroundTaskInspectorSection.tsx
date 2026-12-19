import React, { useEffect, useMemo, useState } from "react";
import {
  Ban,
  CheckCircle2,
  ChevronRight,
  Loader2,
  Square,
  XCircle
} from "lucide-react";
import {
  resolveRightPaneVisibility,
  useHarnessStore,
  type UiBackgroundTask
} from "../store/useHarnessStore.js";
import {
  formatBackgroundTaskKindLabel,
  formatBackgroundTaskStatusLabel,
  formatDurationCompact
} from "../utils/labels.js";

function computeBackgroundTaskDurationMs(
  task: UiBackgroundTask,
  nowMs: number
): number | null {
  if (task.status === "running") {
    const startMs = Date.parse(task.startedAt);
    if (!Number.isFinite(startMs)) return null;
    return Math.max(0, nowMs - startMs);
  }
  if (typeof task.durationMs === "number" && Number.isFinite(task.durationMs)) {
    return task.durationMs;
  }
  if (task.endedAt) {
    const startMs = Date.parse(task.startedAt);
    const endMs = Date.parse(task.endedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      return Math.max(0, endMs - startMs);
    }
  }
  return null;
}

function buildBackgroundTaskSubtitle(task: UiBackgroundTask): string {
  if (task.status === "running") {
    if (task.latestLine) return task.latestLine;
    if (task.kind === "subagent") {
      return task.stepCount && task.stepCount > 0
        ? `已执行 ${task.stepCount} 步`
        : "正在执行后台子代理…";
    }
    return "正在后台运行…";
  }
  if (task.status === "failed") {
    if (task.error) return task.error;
    if (typeof task.exitCode === "number" && task.exitCode !== 0) {
      return `退出码 ${task.exitCode}`;
    }
    return "执行失败";
  }
  if (task.status === "stopped") {
    return task.error || "已停止";
  }
  if (task.latestLine) {
    return task.latestLine;
  }
  if (task.kind === "shell" && typeof task.exitCode === "number") {
    return `退出码 ${task.exitCode}`;
  }
  if (task.kind === "subagent" && task.stepCount && task.stepCount > 0) {
    return `共 ${task.stepCount} 步`;
  }
  return "已完成";
}

/**
 * 右侧检查器「后台任务」监控栏目：
 * 遵循渐进式披露原则，仅在当前会话存在后台任务时自动出现并默认展开；
 * 实时展示每个后台命令/子代理的状态、最新摘要、动态耗时，并提供单任务与批量独立停止控制。
 *
 * @author ding.shichen
 */
export const BackgroundTaskInspectorSection: React.FC<{
  compact?: boolean;
}> = ({ compact = false }) => {
  const backgroundTasks = useHarnessStore((s) => s.backgroundTasks);
  const activeBackgroundTaskId = useHarnessStore((s) => s.activeBackgroundTaskId);
  const stoppingBackgroundTaskIds = useHarnessStore((s) => s.stoppingBackgroundTaskIds);
  const openPanels = useHarnessStore((s) => s.openPanels);
  const activeArtifactId = useHarnessStore((s) => s.activeArtifactId);
  const activeArtifactFile = useHarnessStore((s) => s.activeArtifactFile);
  const openBackgroundTaskPanel = useHarnessStore((s) => s.openBackgroundTaskPanel);
  const stopBackgroundTask = useHarnessStore((s) => s.stopBackgroundTask);
  const stopAllBackgroundTasks = useHarnessStore((s) => s.stopAllBackgroundTasks);
  const setRightInspectorOpen = useHarnessStore((s) => s.setRightInspectorOpen);

  const [expanded, setExpanded] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const runningCount = useMemo(
    () => backgroundTasks.filter((task) => task.status === "running").length,
    [backgroundTasks]
  );

  useEffect(() => {
    if (runningCount === 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [runningCount]);

  // 按运行中优先、最新启动靠前排序展示（保持在早退分支之前以满足 React Hooks 调用顺序规则）
  const orderedTasks = useMemo(() => {
    const running: UiBackgroundTask[] = [];
    const settled: UiBackgroundTask[] = [];
    for (let i = backgroundTasks.length - 1; i >= 0; i -= 1) {
      const task = backgroundTasks[i]!;
      if (task.status === "running") running.push(task);
      else settled.push(task);
    }
    return [...running, ...settled];
  }, [backgroundTasks]);

  if (backgroundTasks.length === 0) {
    return null;
  }

  const { showBackground } = resolveRightPaneVisibility(openPanels, activeArtifactId, {
    activeArtifactFile
  });

  return (
    <section
      aria-label="后台任务"
      data-testid="inspector-background-tasks-section"
      className="pt-3 border-t border-subtle"
    >
      <div className="flex items-center justify-between gap-1">
        <h3 className="m-0 min-w-0 flex-1">
          <button
            type="button"
            data-testid="inspector-background-tasks-toggle"
            aria-expanded={expanded}
            aria-controls="inspector-background-tasks-list"
            title={expanded ? "收起后台任务" : "展开后台任务"}
            onClick={() => setExpanded((v) => !v)}
            className="flex w-full items-center justify-between gap-2 rounded-md px-1 py-1 text-left transition hover:bg-hover"
          >
            <span className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">
              <ChevronRight
                className={`h-3 w-3 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`}
                aria-hidden="true"
              />
              <span>后台任务</span>
            </span>
            <span
              data-testid="inspector-background-tasks-count"
              className={`font-code shrink-0 rounded px-1.5 py-0.5 text-[10px] font-normal ${
                runningCount > 0
                  ? "bg-accent-soft text-accent font-medium"
                  : "bg-hover text-fg"
              }`}
            >
              {runningCount > 0
                ? backgroundTasks.length > runningCount
                  ? `${runningCount}/${backgroundTasks.length} 运行中`
                  : `${runningCount} 运行中`
                : `${backgroundTasks.length}`}
            </span>
          </button>
        </h3>
        {runningCount >= 2 && (
          <button
            type="button"
            data-testid="inspector-background-tasks-stop-all"
            aria-label="停止全部后台任务"
            title="停止全部后台任务"
            onClick={() => void stopAllBackgroundTasks()}
            className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-status-danger-fg transition hover:bg-status-danger-bg"
          >
            全部停止
          </button>
        )}
      </div>

      {expanded && (
        <div
          id="inspector-background-tasks-list"
          data-testid="inspector-background-tasks-list"
          className="slim-scroll mt-2 max-h-64 space-y-1.5 overflow-y-auto pr-0.5"
        >
          {orderedTasks.map((task) => {
            const isSelected = showBackground && activeBackgroundTaskId === task.taskId;
            const isRunning = task.status === "running";
            const isStopping = stoppingBackgroundTaskIds.includes(task.taskId);
            const kindLabel = formatBackgroundTaskKindLabel(task.kind, task.subagentType);
            const subtitle = buildBackgroundTaskSubtitle(task);
            const durationMs = computeBackgroundTaskDurationMs(task, nowMs);
            const durationLabel =
              durationMs !== null && (isRunning || durationMs > 0)
                ? formatDurationCompact(durationMs)
                : "";

            return (
              <div
                key={task.taskId}
                data-testid={`inspector-bg-task-item-${task.taskId}`}
                data-bg-task-status={task.status}
                className={`group flex w-full items-stretch rounded-xl border transition ${
                  isSelected
                    ? "border-strong bg-active"
                    : "border-subtle bg-elevated hover:border-strong hover:bg-hover"
                }`}
              >
                <button
                  type="button"
                  data-testid={`inspector-bg-task-open-${task.taskId}`}
                  aria-pressed={isSelected}
                  onClick={() => {
                    openBackgroundTaskPanel(task.taskId);
                    if (compact) {
                      setRightInspectorOpen(false);
                    }
                  }}
                  className="flex min-w-0 flex-1 flex-col gap-1 px-2.5 py-2 text-left"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      {isRunning ? (
                        <Loader2
                          className="h-3.5 w-3.5 shrink-0 animate-spin text-accent"
                          aria-hidden="true"
                        />
                      ) : task.status === "failed" ? (
                        <XCircle
                          className="h-3.5 w-3.5 shrink-0 text-status-danger-fg"
                          aria-hidden="true"
                        />
                      ) : task.status === "stopped" ? (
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
                        title={task.command || task.label}
                      >
                        {task.label}
                      </span>
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-medium ${
                        isRunning
                          ? "bg-accent-soft text-accent"
                          : task.status === "failed"
                            ? "bg-status-danger-bg text-status-danger-fg"
                            : "bg-hover text-fg-secondary"
                      }`}
                    >
                      {kindLabel}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2 pl-5 text-[10.5px]">
                    <span
                      className={`min-w-0 flex-1 truncate ${
                        task.status === "failed"
                          ? "text-status-danger-fg"
                          : isRunning
                            ? "text-fg-secondary"
                            : "text-fg-muted"
                      }`}
                      title={`${formatBackgroundTaskStatusLabel(task.status)} · ${subtitle}`}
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

                {isRunning && (
                  <div className="flex shrink-0 items-center pr-1.5">
                    <button
                      type="button"
                      data-testid={`inspector-bg-task-stop-${task.taskId}`}
                      aria-label={`停止后台任务 ${task.label}`}
                      title="停止任务"
                      disabled={isStopping}
                      onClick={(e) => {
                        e.stopPropagation();
                        void stopBackgroundTask(task.taskId);
                      }}
                      className="flex h-6 w-6 items-center justify-center rounded-lg text-fg-muted transition hover:bg-status-danger-bg hover:text-status-danger-fg disabled:opacity-50"
                    >
                      {isStopping ? (
                        <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                      ) : (
                        <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
