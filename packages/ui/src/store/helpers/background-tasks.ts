import type {
  BackgroundTaskOutputPage,
  BackgroundTaskOutputStream,
  BackgroundTaskRecord,
  HarnessEventEnvelope
} from "@tracking-harness/protocol";

const MAX_IN_MEMORY_STREAM_CHARS = 256 * 1024;

/** 前端展示的后台任务完整状态（聚合协议字段与实时流式日志缓冲）。 */
export interface UiBackgroundTask extends BackgroundTaskRecord {
  streamChunks: Array<{ stream: BackgroundTaskOutputStream; text: string }>;
  streamOutput: string;
  fullOutput?: string;
  fullOutputTotalChars?: number;
  loadingOutput?: boolean;
  outputError?: string | null;
}

function extractLatestLine(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed) {
      return trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
    }
  }
  return undefined;
}

function createFromRecord(record: BackgroundTaskRecord): UiBackgroundTask {
  return {
    ...record,
    streamChunks: [],
    streamOutput: ""
  };
}

/**
 * 将单条 `background_task.*` 事件纯归约到当前会话的后台任务列表中（实时推送与历史回放共用）。
 * @author ding.shichen
 */
export function reduceBackgroundTasksEvent(
  tasks: UiBackgroundTask[],
  envelope: HarnessEventEnvelope
): UiBackgroundTask[] {
  const ev = envelope.event;
  switch (ev.type) {
    case "background_task.started": {
      const idx = tasks.findIndex((t) => t.taskId === ev.task.taskId);
      if (idx >= 0) {
        const next = [...tasks];
        const existing = next[idx]!;
        next[idx] = {
          ...existing,
          ...ev.task
        };
        return next;
      }
      return [...tasks, createFromRecord(ev.task)];
    }

    case "background_task.updated": {
      const idx = tasks.findIndex((t) => t.taskId === ev.taskId);
      if (idx < 0) return tasks;
      const existing = tasks[idx]!;
      const next = [...tasks];
      next[idx] = {
        ...existing,
        ...(ev.status !== undefined ? { status: ev.status } : {}),
        ...(ev.latestLine !== undefined ? { latestLine: ev.latestLine } : {}),
        ...(ev.stepCount !== undefined ? { stepCount: ev.stepCount } : {}),
        ...(ev.totalOutputChars !== undefined ? { totalOutputChars: ev.totalOutputChars } : {}),
        ...(ev.truncatedInStream !== undefined ? { truncatedInStream: ev.truncatedInStream } : {})
      };
      return next;
    }

    case "background_task.output": {
      const idx = tasks.findIndex((t) => t.taskId === ev.taskId);
      const existing =
        idx >= 0
          ? tasks[idx]!
          : createFromRecord({
              taskId: ev.taskId,
              sessionId: envelope.sessionId,
              kind: "shell",
              label: "后台任务",
              status: "running",
              startedAt: envelope.timestamp,
              totalOutputChars: 0,
              logAvailable: true
            });

      let nextOutput = existing.streamOutput + ev.chunk;
      let nextChunks = [...existing.streamChunks];
      const lastChunk = nextChunks[nextChunks.length - 1];
      if (lastChunk && lastChunk.stream === ev.stream) {
        nextChunks[nextChunks.length - 1] = {
          stream: lastChunk.stream,
          text: lastChunk.text + ev.chunk
        };
      } else {
        nextChunks.push({ stream: ev.stream, text: ev.chunk });
      }
      if (nextOutput.length > MAX_IN_MEMORY_STREAM_CHARS) {
        nextOutput = nextOutput.slice(nextOutput.length - MAX_IN_MEMORY_STREAM_CHARS);
        nextChunks = [{ stream: "stdout", text: nextOutput }];
      }

      const latestLine = extractLatestLine(ev.chunk) ?? existing.latestLine;
      const updated: UiBackgroundTask = {
        ...existing,
        streamChunks: nextChunks,
        streamOutput: nextOutput,
        ...(latestLine ? { latestLine } : {}),
        totalOutputChars: Math.max(
          existing.totalOutputChars ?? 0,
          ev.totalOutputChars ?? nextOutput.length
        ),
        logAvailable: true
      };

      if (idx >= 0) {
        const next = [...tasks];
        next[idx] = updated;
        return next;
      }
      return [...tasks, updated];
    }

    case "background_task.completed": {
      const idx = tasks.findIndex((t) => t.taskId === ev.task.taskId);
      if (idx >= 0) {
        const existing = tasks[idx]!;
        const next = [...tasks];
        next[idx] = {
          ...existing,
          ...ev.task,
          streamChunks: existing.streamChunks,
          streamOutput: existing.streamOutput
        };
        return next;
      }
      return [...tasks, createFromRecord(ev.task)];
    }

    default:
      return tasks;
  }
}

/** 从历史事件序列完整重建后台任务列表。 */
export function reconstructBackgroundTasksFromEvents(
  events: readonly HarnessEventEnvelope[]
): UiBackgroundTask[] {
  let tasks: UiBackgroundTask[] = [];
  for (const env of events) {
    if (env.event.type === "session.rewound") {
      const toSeq = env.event.toSeq;
      if (toSeq === 0) {
        tasks = [];
      }
      continue;
    }
    tasks = reduceBackgroundTasksEvent(tasks, env);
  }
  return tasks;
}

/**
 * 用服务端实时 `backgroundTask.list` 快照校准历史回放结果：
 * - 补全或刷新实时运行中的任务字段；
 * - 若历史事件里有标记为 `running` 的任务但服务端已无该任务（例如守护进程或容器已重启），将其安全收口为 `stopped`。
 *
 * @author ding.shichen
 */
export function reconcileBackgroundTasksWithLiveSnapshot(
  replayed: readonly UiBackgroundTask[],
  liveRecords: readonly BackgroundTaskRecord[]
): UiBackgroundTask[] {
  const liveById = new Map<string, BackgroundTaskRecord>();
  for (const rec of liveRecords) {
    liveById.set(rec.taskId, rec);
  }

  const seen = new Set<string>();
  const merged: UiBackgroundTask[] = replayed.map((item) => {
    seen.add(item.taskId);
    const live = liveById.get(item.taskId);
    if (live) {
      return {
        ...item,
        ...live
      };
    }
    if (item.status === "running") {
      return {
        ...item,
        status: "stopped",
        endedAt: item.endedAt ?? new Date().toISOString(),
        error: item.error ?? "进程已结束或服务已重启"
      };
    }
    return item;
  });

  for (const live of liveRecords) {
    if (!seen.has(live.taskId)) {
      merged.push(createFromRecord(live));
    }
  }
  return merged;
}

/** 将按需拉取的日志分页/尾段内容合入指定后台任务。 */
export function applyBackgroundTaskOutputPage(
  tasks: UiBackgroundTask[],
  page: BackgroundTaskOutputPage,
  mode: "replace" | "append" = "replace"
): UiBackgroundTask[] {
  const idx = tasks.findIndex((t) => t.taskId === page.taskId);
  if (idx < 0) return tasks;
  const existing = tasks[idx]!;
  const nextFull =
    mode === "append" && existing.fullOutput !== undefined
      ? existing.fullOutput + page.content
      : page.content;
  const next = [...tasks];
  next[idx] = {
    ...existing,
    status:
      existing.status === "running" && page.status !== "unknown"
        ? page.status
        : existing.status,
    fullOutput: nextFull,
    fullOutputTotalChars: page.endOffset,
    totalOutputChars: Math.max(existing.totalOutputChars ?? 0, page.totalChars),
    loadingOutput: false,
    outputError: null
  };
  return next;
}
