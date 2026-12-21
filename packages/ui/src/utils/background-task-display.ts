import type { UiBackgroundTask } from "../store/helpers/background-tasks.js";

/**
 * 计算后台任务耗时（运行中按当前时间动态计算，已结束优先取服务端记录耗时）。
 *
 * @author ding.shichen
 */
export function computeBackgroundTaskDurationMs(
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

/**
 * 构建后台任务紧凑副标题（优先呈现最新输出、步骤数、错误原因或退出码）。
 *
 * @author ding.shichen
 */
export function buildBackgroundTaskSubtitle(task: UiBackgroundTask): string {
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
 * 按「运行中优先、最新启动靠前」排序展示后台任务列表。
 *
 * @author ding.shichen
 */
export function orderBackgroundTasksForDisplay(
  tasks: readonly UiBackgroundTask[]
): UiBackgroundTask[] {
  const running: UiBackgroundTask[] = [];
  const settled: UiBackgroundTask[] = [];
  for (let i = tasks.length - 1; i >= 0; i -= 1) {
    const task = tasks[i]!;
    if (task.status === "running") running.push(task);
    else settled.push(task);
  }
  return [...running, ...settled];
}
