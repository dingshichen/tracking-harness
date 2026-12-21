import React, { useEffect, useMemo, useState } from "react";
import {
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  Square,
  X,
  XCircle
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  resolveRightPaneVisibility,
  useHarnessStore,
  type UiBackgroundTask
} from "../../store/useHarnessStore.js";
import {
  buildBackgroundTaskSubtitle,
  computeBackgroundTaskDurationMs,
  orderBackgroundTasksForDisplay
} from "../../utils/background-task-display.js";
import {
  formatBackgroundTaskKindLabel,
  formatBackgroundTaskStatusLabel,
  formatDurationCompact
} from "../../utils/labels.js";

export interface ComposerBackgroundTasksBarProps {
  isCloudImSession: boolean;
}

function buildSettledSignature(sessionKey: string, tasks: readonly UiBackgroundTask[]): string {
  return `${sessionKey}:${tasks.map((t) => `${t.taskId}@${t.status}:${t.endedAt ?? ""}`).join(",")}`;
}

/**
 * 主会话输入区上方的轻量后台任务状态条：
 * - 无论右侧边栏是否展开，只要当前会话有后台任务正在运行即常驻可见，实时展示任务进度、动态耗时与独立停止控制；
 * - 任务在本会话停留期间从运行中全部结束时平滑转为可关闭的终态汇总条，切换会话或打开历史已结束会话时保持界面干净；
 * - 点击任意条目或「查看」按钮可直接打开中央右侧分屏「后台任务」详情面板，无需先展开右侧边栏。
 *
 * @author ding.shichen
 */
export const ComposerBackgroundTasksBar: React.FC<ComposerBackgroundTasksBarProps> = ({
  isCloudImSession
}) => {
  const {
    activeSessionId,
    backgroundTasks,
    activeBackgroundTaskId,
    stoppingBackgroundTaskIds,
    openPanels,
    activeArtifactId,
    activeArtifactFile,
    openBackgroundTaskPanel,
    stopBackgroundTask,
    stopAllBackgroundTasks
  } = useHarnessStore(
    useShallow((s) => ({
      activeSessionId: s.activeSessionId,
      backgroundTasks: s.backgroundTasks,
      activeBackgroundTaskId: s.activeBackgroundTaskId,
      stoppingBackgroundTaskIds: s.stoppingBackgroundTaskIds,
      openPanels: s.openPanels,
      activeArtifactId: s.activeArtifactId,
      activeArtifactFile: s.activeArtifactFile,
      openBackgroundTaskPanel: s.openBackgroundTaskPanel,
      stopBackgroundTask: s.stopBackgroundTask,
      stopAllBackgroundTasks: s.stopAllBackgroundTasks
    }))
  );

  const sessionKey = activeSessionId ?? "__draft__";
  const [observedRunningSessionKey, setObservedRunningSessionKey] = useState<string | null>(null);
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const orderedTasks = useMemo(
    () => orderBackgroundTasksForDisplay(backgroundTasks),
    [backgroundTasks]
  );

  const runningTasks = useMemo(
    () => orderedTasks.filter((task) => task.status === "running"),
    [orderedTasks]
  );

  const runningCount = runningTasks.length;

  useEffect(() => {
    setExpanded(false);
  }, [sessionKey]);

  useEffect(() => {
    if (runningCount > 0) {
      setObservedRunningSessionKey(sessionKey);
      setDismissedSignature(null);
    }
  }, [runningCount, sessionKey]);

  useEffect(() => {
    if (runningCount === 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [runningCount]);

  if (isCloudImSession || orderedTasks.length === 0) {
    return null;
  }

  const settledSignature = buildSettledSignature(sessionKey, orderedTasks);
  const sawRunningHere = observedRunningSessionKey === sessionKey;
  const shouldShow =
    runningCount > 0 || (sawRunningHere && dismissedSignature !== settledSignature);

  if (!shouldShow) {
    return null;
  }

  const { showBackground } = resolveRightPaneVisibility(openPanels, activeArtifactId, {
    activeArtifactFile
  });

  const failedTasks = orderedTasks.filter((task) => task.status === "failed");
  const completedTasks = orderedTasks.filter((task) => task.status === "completed");
  const primaryTask =
    runningTasks[0] ?? failedTasks[0] ?? orderedTasks[0]!;
  const hasMultipleTasks = orderedTasks.length > 1;
  const isSingleRunning = runningCount === 1;
  const primaryDurationMs = computeBackgroundTaskDurationMs(primaryTask, nowMs);
  const primaryDurationLabel =
    primaryDurationMs !== null && (primaryTask.status === "running" || primaryDurationMs > 0)
      ? formatDurationCompact(primaryDurationMs)
      : "";
  const primarySubtitle = buildBackgroundTaskSubtitle(primaryTask);
  const isPrimaryStopping = stoppingBackgroundTaskIds.includes(primaryTask.taskId);
  const isPrimaryOpened = showBackground && activeBackgroundTaskId === primaryTask.taskId;

  const isSettledFailure = runningCount === 0 && failedTasks.length > 0;
  const isSettledSuccess =
    runningCount === 0 && failedTasks.length === 0 && completedTasks.length > 0;

  const summaryTitle =
    runningCount > 1
      ? `${runningCount} 个后台任务运行中`
      : runningCount === 1
        ? "后台运行中"
        : isSettledFailure
          ? failedTasks.length > 1
            ? `${failedTasks.length} 个后台任务执行失败`
            : "后台任务执行失败"
          : isSettledSuccess
            ? completedTasks.length > 1 && orderedTasks.length === completedTasks.length
              ? `${completedTasks.length} 个后台任务已完成`
              : "后台任务已完成"
            : orderedTasks.length > 1
              ? `${orderedTasks.length} 个后台任务已停止`
              : "后台任务已停止";

  const statusAttr =
    runningCount > 0
      ? "running"
      : isSettledFailure
        ? "failed"
        : isSettledSuccess
          ? "completed"
          : "stopped";

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="composer-background-tasks-bar"
      data-bg-bar-status={statusAttr}
      className={`mb-2 overflow-hidden rounded-2xl border text-xs ${
        isSettledFailure
          ? "border-diff-del-fg bg-sidebar text-fg"
          : "border-strong bg-sidebar text-fg-secondary"
      }`}
    >
      <div className="flex items-center gap-1.5 px-3 py-1.5">
        <button
          type="button"
          data-testid="composer-bg-bar-primary-btn"
          aria-expanded={hasMultipleTasks ? expanded : undefined}
          onClick={() => {
            if (hasMultipleTasks) {
              setExpanded((prev) => !prev);
            } else {
              openBackgroundTaskPanel(primaryTask.taskId);
            }
          }}
          className="flex min-w-0 flex-1 items-center gap-2 text-left transition hover:text-fg"
        >
          {runningCount > 0 ? (
            <Loader2
              className="h-3.5 w-3.5 shrink-0 animate-spin text-accent"
              aria-hidden="true"
            />
          ) : isSettledFailure ? (
            <XCircle
              className="h-3.5 w-3.5 shrink-0 text-status-danger-fg"
              aria-hidden="true"
            />
          ) : isSettledSuccess ? (
            <CheckCircle2
              className="h-3.5 w-3.5 shrink-0 text-status-success-fg"
              aria-hidden="true"
            />
          ) : (
            <Ban className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
          )}

          <span
            className={`shrink-0 font-medium ${
              isSettledFailure ? "text-status-danger-fg" : "text-fg"
            }`}
          >
            {summaryTitle}
          </span>

          <span
            className="min-w-0 truncate text-fg-secondary"
            title={primaryTask.command || primaryTask.label}
          >
            · {primaryTask.label}
          </span>

          {isSingleRunning && primarySubtitle && (
            <span
              className="hidden min-w-0 flex-1 truncate text-[11px] text-fg-muted sm:inline"
              title={primarySubtitle}
            >
              · {primarySubtitle}
            </span>
          )}

          {isSingleRunning && primaryDurationLabel && (
            <span className="font-code shrink-0 tabular-nums text-[11px] text-fg-muted">
              {primaryDurationLabel}
            </span>
          )}

          {hasMultipleTasks && (
            <span className="shrink-0 text-fg-muted" aria-hidden="true">
              {expanded ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="composer-bg-bar-open-btn"
            onClick={() => openBackgroundTaskPanel(primaryTask.taskId)}
            className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition ${
              isPrimaryOpened
                ? "bg-active text-fg"
                : "text-accent hover:bg-hover"
            }`}
          >
            {isPrimaryOpened ? "查看中" : "查看"}
          </button>

          {isSingleRunning && (
            <button
              type="button"
              data-testid={`composer-bg-bar-stop-${primaryTask.taskId}`}
              aria-label={`停止后台任务 ${primaryTask.label}`}
              title="停止任务"
              disabled={isPrimaryStopping}
              onClick={() => void stopBackgroundTask(primaryTask.taskId)}
              className="flex h-6 w-6 items-center justify-center rounded-lg text-fg-muted transition hover:bg-status-danger-bg hover:text-status-danger-fg disabled:opacity-50"
            >
              {isPrimaryStopping ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : (
                <Square className="h-3 w-3 fill-current" aria-hidden="true" />
              )}
            </button>
          )}

          {runningCount >= 2 && (
            <button
              type="button"
              data-testid="composer-bg-bar-stop-all-btn"
              aria-label="停止全部后台任务"
              onClick={() => void stopAllBackgroundTasks()}
              className="rounded-lg px-2 py-0.5 text-[11px] font-medium text-status-danger-fg transition hover:bg-status-danger-bg"
            >
              全部停止
            </button>
          )}

          {runningCount === 0 && (
            <button
              type="button"
              data-testid="composer-bg-bar-dismiss-btn"
              aria-label="关闭后台任务状态提示"
              onClick={() => {
                setDismissedSignature(settledSignature);
                setExpanded(false);
              }}
              className="flex h-6 w-6 items-center justify-center rounded-lg text-fg-muted transition hover:bg-hover hover:text-fg"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {hasMultipleTasks && expanded && (
        <div
          data-testid="composer-bg-bar-list"
          className="slim-scroll max-h-44 space-y-1 overflow-y-auto border-t border-subtle bg-elevated/50 px-2 py-1.5"
        >
          {orderedTasks.map((task) => {
            const isRunning = task.status === "running";
            const isStopping = stoppingBackgroundTaskIds.includes(task.taskId);
            const isSelected = showBackground && activeBackgroundTaskId === task.taskId;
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
                data-testid={`composer-bg-bar-item-${task.taskId}`}
                data-bg-task-status={task.status}
                className={`flex items-center gap-1.5 rounded-xl px-2 py-1 transition ${
                  isSelected ? "bg-active" : "hover:bg-hover"
                }`}
              >
                <button
                  type="button"
                  data-testid={`composer-bg-bar-item-open-${task.taskId}`}
                  onClick={() => openBackgroundTaskPanel(task.taskId)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  {isRunning ? (
                    <Loader2
                      className="h-3 w-3 shrink-0 animate-spin text-accent"
                      aria-hidden="true"
                    />
                  ) : task.status === "failed" ? (
                    <XCircle
                      className="h-3 w-3 shrink-0 text-status-danger-fg"
                      aria-hidden="true"
                    />
                  ) : task.status === "stopped" ? (
                    <Ban
                      className="h-3 w-3 shrink-0 text-fg-muted"
                      aria-hidden="true"
                    />
                  ) : (
                    <CheckCircle2
                      className="h-3 w-3 shrink-0 text-status-success-fg"
                      aria-hidden="true"
                    />
                  )}

                  <span
                    className="min-w-0 max-w-[40%] truncate font-medium text-fg"
                    title={task.command || task.label}
                  >
                    {task.label}
                  </span>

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

                  <span
                    className={`min-w-0 flex-1 truncate text-[11px] ${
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

                  {durationLabel && (
                    <span className="font-code shrink-0 tabular-nums text-[10.5px] text-fg-muted">
                      {durationLabel}
                    </span>
                  )}
                </button>

                {isRunning && (
                  <button
                    type="button"
                    data-testid={`composer-bg-bar-item-stop-${task.taskId}`}
                    aria-label={`停止后台任务 ${task.label}`}
                    title="停止任务"
                    disabled={isStopping}
                    onClick={() => void stopBackgroundTask(task.taskId)}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-fg-muted transition hover:bg-status-danger-bg hover:text-status-danger-fg disabled:opacity-50"
                  >
                    {isStopping ? (
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    ) : (
                      <Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                    )}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
