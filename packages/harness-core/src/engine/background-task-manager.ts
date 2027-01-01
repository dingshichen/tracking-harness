import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * 在模块加载期捕获干净的顶层异步上下文快照，供后台 Shell、后台子代理与自动唤醒调度使用，
 * 避免从 LangGraph `tools:*` 节点继承父回合的 AsyncLocalStorage 上下文而被误判为嵌套子图。
 * @author ding.shichen
 */
const runInDetachedAsyncContext = AsyncLocalStorage.snapshot();
import type {
  BackgroundTaskOutputPage,
  BackgroundTaskOutputStatus,
  BackgroundTaskOutputStream,
  BackgroundTaskRecord,
  BackgroundTaskStatus,
  HarnessEvent,
  IHarnessDriver,
  IShellDriver,
  ShellExecuteOptions,
  ShellExecuteResult
} from "@tracking-harness/protocol";
import { createId, nowIso } from "../utils/id.js";
import { BackgroundTaskDiskLogReader } from "./background-task-log-reader.js";

const DEFAULT_MAX_RUNNING_PER_SESSION = 8;
const DEFAULT_BG_SHELL_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_SYNC_SHELL_TIMEOUT_MS = 60 * 1000;
const DEFAULT_SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_TASK_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_TASK_TIMEOUT_MS = 5 * 1000;

const STREAM_FLUSH_INTERVAL_MS = 200;
const STREAM_CHUNK_MAX_CHARS = 4096;
const STREAM_PERSIST_MAX_CHARS = 64 * 1024;
const SUMMARY_UPDATE_INTERVAL_MS = 1000;
const MEMORY_BUFFER_MAX_CHARS = 1024 * 1024;

const PREVIEW_HEAD_CHARS = 4096;
const PREVIEW_TAIL_CHARS = 2048;

/** 后台任务完成时回调给引擎的数据载荷。 */
export interface BackgroundTaskCompletionEvent {
  sessionId: string;
  task: BackgroundTaskRecord;
  stoppedByUser: boolean;
  notificationText: string;
}

/** 构造 `SessionBackgroundTaskManager` 所需的依赖与可选限流参数。 */
export interface SessionBackgroundTaskManagerOptions {
  driver: IHarnessDriver;
  emitEvent: (sessionId: string, runId: string, event: HarnessEvent) => Promise<unknown>;
  onTaskComplete?: (completion: BackgroundTaskCompletionEvent) => void;
  onActivityChange?: () => void;
  maxRunningPerSession?: number;
}

interface InternalTaskEntry {
  record: BackgroundTaskRecord;
  controller: AbortController;
  logFilePath?: string;
  memoryBuffer: string;
  totalChars: number;
  streamedChars: number;
  truncatedInStream: boolean;
  pendingStreamChunks: Array<{ stream: BackgroundTaskOutputStream; text: string }>;
  flushTimer?: ReturnType<typeof setTimeout>;
  summaryTimer?: ReturnType<typeof setTimeout>;
  lastSummaryEmitMs: number;
  logWriteQueue: Promise<void>;
  hasWrittenDiskLog?: boolean;
  outputWaiters: Set<() => void>;
  stoppedByUser: boolean;
  timeoutTimer?: ReturnType<typeof setTimeout>;
}

function sanitizePathSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
  return cleaned || "unknown";
}

function extractLatestNonEmptyLine(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed) {
      return trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
    }
  }
  return undefined;
}

function truncatePreview(raw: string): { text: string; truncated: boolean } {
  if (raw.length <= PREVIEW_HEAD_CHARS + PREVIEW_TAIL_CHARS + 64) {
    return { text: raw, truncated: false };
  }
  const omitted = raw.length - PREVIEW_HEAD_CHARS - PREVIEW_TAIL_CHARS;
  return {
    text: `${raw.slice(0, PREVIEW_HEAD_CHARS)}\n...[已省略 ${omitted} 字符，完整日志可通过 bg_output 查看]...\n${raw.slice(-PREVIEW_TAIL_CHARS)}`,
    truncated: true
  };
}

function computeDurationMs(startedAt: string, endedAt?: string): number {
  const start = Date.parse(startedAt);
  const end = endedAt ? Date.parse(endedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, end - start);
}

/**
 * 构建推送回主会话上下文的结构化 `<background-task-notification>` 文本。
 * @author ding.shichen
 */
export function buildBackgroundTaskNotificationText(task: BackgroundTaskRecord): string {
  const payload = {
    task_id: task.taskId,
    kind: task.kind,
    label: task.label,
    ...(task.subagentType ? { subagent_type: task.subagentType } : {}),
    status: task.status,
    ...(task.exitCode !== undefined ? { exit_code: task.exitCode } : {}),
    ...(task.durationMs !== undefined ? { duration_ms: task.durationMs } : {}),
    ...(task.totalOutputChars !== undefined ? { total_output_chars: task.totalOutputChars } : {}),
    ...(task.outputPreview ? { output_preview: task.outputPreview } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(task.logAvailable && (task.totalOutputChars ?? 0) > (task.outputPreview?.length ?? 0)
      ? { hint: `如需完整输出，请调用 bg_output(task_id="${task.taskId}") 分页或按尾部读取。` }
      : {})
  };
  return `<background-task-notification>\n${JSON.stringify(payload, null, 2)}\n</background-task-notification>`;
}

/**
 * 交互式主会话通用后台任务管理器：
 * - 按 `sessionId` 隔离管理后台 Shell 命令与后台子代理生命周期；
 * - 支持 `execute` 混合执行（显式后台或 `wait_ms` 超时自动晋升后台）；
 * - 双轨日志：完整日志落盘驱动私有数据目录（不污染用户工作区），持久化事件流经节流与 64KB 预算守卫推送；
 * - 任务结束自动回调唤醒主会话，支持单任务/全会话手动停止与服务退出强清理进程树。
 *
 * @author ding.shichen
 */
export class SessionBackgroundTaskManager {
  private readonly driver: IHarnessDriver;
  private readonly emitEvent: SessionBackgroundTaskManagerOptions["emitEvent"];
  private readonly onTaskComplete?: SessionBackgroundTaskManagerOptions["onTaskComplete"];
  private readonly onActivityChange?: SessionBackgroundTaskManagerOptions["onActivityChange"];
  private readonly maxRunningPerSession: number;
  private readonly tasksBySession = new Map<string, Map<string, InternalTaskEntry>>();
  private readonly persistedStatusCache = new Map<string, Exclude<BackgroundTaskStatus, "running">>();
  private readonly diskLogReader = new BackgroundTaskDiskLogReader();

  constructor(options: SessionBackgroundTaskManagerOptions) {
    this.driver = options.driver;
    this.emitEvent = options.emitEvent;
    this.onTaskComplete = options.onTaskComplete;
    this.onActivityChange = options.onActivityChange;
    this.maxRunningPerSession = Math.max(
      1,
      options.maxRunningPerSession ?? DEFAULT_MAX_RUNNING_PER_SESSION
    );
  }

  private resolveLogFilePath(sessionId: string, taskId: string): string | undefined {
    const dataDir = this.driver.env.getDataDir?.();
    if (!dataDir) return undefined;
    return path.join(
      path.resolve(dataDir),
      "background-tasks",
      sanitizePathSegment(sessionId),
      `${sanitizePathSegment(taskId)}.log`
    );
  }

  private ensureBucket(sessionId: string): Map<string, InternalTaskEntry> {
    let bucket = this.tasksBySession.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      this.tasksBySession.set(sessionId, bucket);
    }
    return bucket;
  }

  private countRunningInSession(sessionId: string): number {
    const bucket = this.tasksBySession.get(sessionId);
    if (!bucket) return 0;
    let count = 0;
    for (const entry of bucket.values()) {
      if (entry.record.status === "running") count += 1;
    }
    return count;
  }

  /**
   * 返回指定会话当前仍在运行的后台任务数，供会话列表与详情摘要同步运行态。
   * @author ding.shichen
   */
  getActiveTaskCountForSession(sessionId: string): number {
    return this.countRunningInSession(sessionId);
  }

  private assertConcurrencyLimit(sessionId: string): void {
    const running = this.countRunningInSession(sessionId);
    if (running >= this.maxRunningPerSession) {
      throw new Error(
        `当前会话正在运行的后台任务已达到上限（${this.maxRunningPerSession} 个），请等待部分任务完成或先停止后再启动。`
      );
    }
  }

  private appendToLogFile(entry: InternalTaskEntry, chunk: string): void {
    if (!entry.logFilePath || !chunk) return;
    const targetPath = entry.logFilePath;
    const chunkBuf = Buffer.from(chunk, "utf8");
    const chunkChars = chunk.length;
    const isInitialWrite = !entry.hasWrittenDiskLog;
    entry.hasWrittenDiskLog = true;
    entry.logWriteQueue = entry.logWriteQueue
      .then(async () => {
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.appendFile(targetPath, chunkBuf);
        this.diskLogReader.recordAppendedChunk(targetPath, chunkBuf, chunkChars, {
          createIfMissing: isInitialWrite
        });
      })
      .catch(() => {
        this.diskLogReader.invalidate(targetPath);
      });
  }

  private appendMemoryChunk(entry: InternalTaskEntry, chunk: string): void {
    if (!chunk) return;
    entry.totalChars += chunk.length;
    entry.record.totalOutputChars = entry.totalChars;
    const latestLine = extractLatestNonEmptyLine(chunk);
    if (latestLine) {
      entry.record.latestLine = latestLine;
    }

    if (entry.memoryBuffer.length + chunk.length <= MEMORY_BUFFER_MAX_CHARS) {
      entry.memoryBuffer += chunk;
    } else {
      const combined = entry.memoryBuffer + chunk;
      entry.memoryBuffer = combined.slice(combined.length - MEMORY_BUFFER_MAX_CHARS);
    }
  }

  private notifyOutputWaiters(entry: InternalTaskEntry): void {
    if (entry.outputWaiters.size === 0) return;
    const waiters = Array.from(entry.outputWaiters);
    entry.outputWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  private flushPendingStream(entry: InternalTaskEntry, force = false): void {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = undefined;
    }
    if (entry.pendingStreamChunks.length === 0) return;

    const mergedByStream: Array<{ stream: BackgroundTaskOutputStream; text: string }> = [];
    for (const part of entry.pendingStreamChunks) {
      const last = mergedByStream[mergedByStream.length - 1];
      if (last && last.stream === part.stream && last.text.length + part.text.length <= STREAM_CHUNK_MAX_CHARS) {
        last.text += part.text;
      } else {
        mergedByStream.push({ stream: part.stream, text: part.text });
      }
    }
    entry.pendingStreamChunks = [];

    for (const part of mergedByStream) {
      let remaining = part.text;
      while (remaining.length > 0) {
        const budget = STREAM_PERSIST_MAX_CHARS - entry.streamedChars;
        if (budget <= 0) {
          entry.truncatedInStream = true;
          entry.record.truncatedInStream = true;
          break;
        }
        const pieceLen = Math.min(remaining.length, STREAM_CHUNK_MAX_CHARS, budget);
        const piece = remaining.slice(0, pieceLen);
        remaining = remaining.slice(pieceLen);
        entry.streamedChars += piece.length;
        void this.emitEvent(entry.record.sessionId, `bg_${entry.record.taskId}`, {
          type: "background_task.output",
          taskId: entry.record.taskId,
          stream: part.stream,
          chunk: piece,
          totalOutputChars: entry.totalChars
        }).catch(() => {});
      }
      if (remaining.length > 0) {
        entry.truncatedInStream = true;
        entry.record.truncatedInStream = true;
      }
    }

    if (entry.truncatedInStream && !force) {
      this.scheduleSummaryUpdate(entry);
    }
  }

  private scheduleSummaryUpdate(entry: InternalTaskEntry, forceNow = false): void {
    const emitNow = () => {
      if (entry.summaryTimer) {
        clearTimeout(entry.summaryTimer);
        entry.summaryTimer = undefined;
      }
      if (entry.record.status !== "running") return;
      entry.lastSummaryEmitMs = Date.now();
      void this.emitEvent(entry.record.sessionId, `bg_${entry.record.taskId}`, {
        type: "background_task.updated",
        taskId: entry.record.taskId,
        latestLine: entry.record.latestLine,
        ...(entry.record.stepCount !== undefined ? { stepCount: entry.record.stepCount } : {}),
        totalOutputChars: entry.totalChars,
        ...(entry.truncatedInStream ? { truncatedInStream: true } : {})
      }).catch(() => {});
    };

    if (forceNow || Date.now() - entry.lastSummaryEmitMs >= SUMMARY_UPDATE_INTERVAL_MS) {
      emitNow();
      return;
    }
    if (!entry.summaryTimer) {
      const delay = Math.max(50, SUMMARY_UPDATE_INTERVAL_MS - (Date.now() - entry.lastSummaryEmitMs));
      entry.summaryTimer = setTimeout(emitNow, delay);
      entry.summaryTimer.unref?.();
    }
  }

  private ingestLiveOutput(
    entry: InternalTaskEntry,
    stream: BackgroundTaskOutputStream,
    chunk: string
  ): void {
    if (!chunk) return;
    this.appendMemoryChunk(entry, chunk);
    this.appendToLogFile(entry, chunk);
    this.notifyOutputWaiters(entry);

    if (entry.streamedChars < STREAM_PERSIST_MAX_CHARS) {
      entry.pendingStreamChunks.push({ stream, text: chunk });
      if (!entry.flushTimer) {
        entry.flushTimer = setTimeout(() => {
          this.flushPendingStream(entry);
        }, STREAM_FLUSH_INTERVAL_MS);
        entry.flushTimer.unref?.();
      }
    } else {
      entry.truncatedInStream = true;
      entry.record.truncatedInStream = true;
      this.scheduleSummaryUpdate(entry);
    }
  }

  private async finalizeEntry(
    entry: InternalTaskEntry,
    outcome: {
      status: Exclude<BackgroundTaskStatus, "running">;
      exitCode?: number | null;
      error?: string;
      finalOutputOverride?: string;
      stoppedByUser?: boolean;
    }
  ): Promise<void> {
    if (entry.record.status !== "running") return;

    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = undefined;
    }
    if (entry.summaryTimer) {
      clearTimeout(entry.summaryTimer);
      entry.summaryTimer = undefined;
    }

    if (outcome.finalOutputOverride && entry.totalChars === 0) {
      this.ingestLiveOutput(entry, "stdout", outcome.finalOutputOverride);
    }
    this.flushPendingStream(entry, true);

    const endedAt = nowIso();
    entry.record.status = outcome.status;
    entry.record.endedAt = endedAt;
    entry.record.durationMs = computeDurationMs(entry.record.startedAt, endedAt);
    if (outcome.exitCode !== undefined) {
      entry.record.exitCode = outcome.exitCode;
    }
    if (outcome.error) {
      entry.record.error = outcome.error;
    }
    entry.record.totalOutputChars = entry.totalChars;
    entry.record.truncatedInStream = entry.truncatedInStream || undefined;
    entry.record.logAvailable = entry.totalChars > 0 || Boolean(entry.logFilePath);

    await entry.logWriteQueue;

    const previewSource =
      outcome.finalOutputOverride && outcome.finalOutputOverride.length > entry.memoryBuffer.length
        ? outcome.finalOutputOverride
        : entry.memoryBuffer;
    if (previewSource) {
      const { text } = truncatePreview(previewSource);
      entry.record.outputPreview = text;
    }

    this.notifyOutputWaiters(entry);

    const snapshot: BackgroundTaskRecord = { ...entry.record };
    const stoppedByUser = Boolean(outcome.stoppedByUser || entry.stoppedByUser);

    await this.emitEvent(snapshot.sessionId, `bg_${snapshot.taskId}`, {
      type: "background_task.completed",
      task: snapshot,
      ...(stoppedByUser ? { stoppedByUser: true } : {})
    }).catch(() => {});

    this.onActivityChange?.();

    this.onTaskComplete?.({
      sessionId: snapshot.sessionId,
      task: snapshot,
      stoppedByUser,
      notificationText: buildBackgroundTaskNotificationText(snapshot)
    });
  }

  /**
   * 统一执行 Shell 命令：
   * - `runInBackground=true`：立即注册为后台任务并返回；
   * - `waitMs > 0`：在窗口内若命令完成则直接同步返回，超时未完成则无缝晋升为后台任务；
   * - 均未指定时按同步命令执行。
   *
   * @author ding.shichen
   */
  async executeOrStartShellTask(params: {
    sessionId: string;
    command: string;
    cwd: string;
    argv?: ShellExecuteOptions["argv"];
    env?: Record<string, string>;
    label?: string;
    toolCallId?: string;
    runInBackground?: boolean;
    waitMs?: number;
    timeoutMs?: number;
    parentSignal?: AbortSignal;
    prepareShell?: () => Promise<{
      shellDriver: IShellDriver;
      dispose?: () => Promise<void>;
    }>;
  }): Promise<
    | { mode: "sync"; result: ShellExecuteResult }
    | { mode: "background"; task: BackgroundTaskRecord }
  > {
    const explicitBg = Boolean(params.runInBackground);
    const waitMs =
      !explicitBg && typeof params.waitMs === "number" && params.waitMs > 0
        ? Math.min(60_000, Math.max(200, Math.round(params.waitMs)))
        : 0;

    if (explicitBg || waitMs > 0) {
      this.assertConcurrencyLimit(params.sessionId);
    }

    const defaultTimeout =
      explicitBg || waitMs > 0 ? DEFAULT_BG_SHELL_TIMEOUT_MS : DEFAULT_SYNC_SHELL_TIMEOUT_MS;
    const timeoutMs = Math.min(
      MAX_TASK_TIMEOUT_MS,
      Math.max(MIN_TASK_TIMEOUT_MS, Math.round(params.timeoutMs ?? defaultTimeout))
    );

    const taskController = new AbortController();
    let promotedEntry: InternalTaskEntry | null = null;
    const earlyChunks: Array<{ stream: BackgroundTaskOutputStream; text: string }> = [];

    const onParentAbort = () => {
      if (!promotedEntry) {
        taskController.abort();
      }
    };
    if (!explicitBg && params.parentSignal) {
      if (params.parentSignal.aborted) {
        return {
          mode: "sync",
          result: { output: "[Aborted]", exitCode: 130, truncated: false }
        };
      }
      params.parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }

    const cleanupParentAbort = () => {
      params.parentSignal?.removeEventListener("abort", onParentAbort);
    };

    const promoteToBackground = (autoBackgrounded: boolean): InternalTaskEntry => {
      try {
        this.assertConcurrencyLimit(params.sessionId);
      } catch (err) {
        cleanupParentAbort();
        taskController.abort();
        throw err;
      }
      cleanupParentAbort();
      const taskId = createId("bgt");
      const trimmedLabel = (params.label?.trim() || params.command.trim()).slice(0, 80);
      const record: BackgroundTaskRecord = {
        taskId,
        sessionId: params.sessionId,
        kind: "shell",
        label: trimmedLabel || "后台命令",
        command: params.command,
        ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
        ...(autoBackgrounded ? { autoBackgrounded: true } : {}),
        status: "running",
        startedAt: nowIso(),
        totalOutputChars: 0,
        logAvailable: true
      };
      const entry: InternalTaskEntry = {
        record,
        controller: taskController,
        logFilePath: this.resolveLogFilePath(params.sessionId, taskId),
        memoryBuffer: "",
        totalChars: 0,
        streamedChars: 0,
        truncatedInStream: false,
        pendingStreamChunks: [],
        lastSummaryEmitMs: 0,
        logWriteQueue: Promise.resolve(),
        outputWaiters: new Set(),
        stoppedByUser: false
      };
      this.ensureBucket(params.sessionId).set(taskId, entry);
      promotedEntry = entry;

      void this.emitEvent(params.sessionId, `bg_${taskId}`, {
        type: "background_task.started",
        task: { ...record }
      }).catch(() => {});

      if (earlyChunks.length > 0) {
        const snapshotChunks = earlyChunks.splice(0, earlyChunks.length);
        for (const c of snapshotChunks) {
          this.ingestLiveOutput(entry, c.stream, c.text);
        }
        this.flushPendingStream(entry);
      }
      this.onActivityChange?.();
      return entry;
    };

    if (explicitBg) {
      promoteToBackground(false);
    }

    const runPromise: Promise<ShellExecuteResult> = runInDetachedAsyncContext(() =>
      (async () => {
      let disposeShell: (() => Promise<void>) | undefined;
      try {
        const prepared = params.prepareShell ? await params.prepareShell() : undefined;
        disposeShell = prepared?.dispose;
        const shellDriver = prepared?.shellDriver ?? this.driver.shell;
        const res = await shellDriver.execute(params.command, {
          cwd: params.cwd,
          ...(params.argv ? { argv: params.argv } : {}),
          ...(params.env ? { env: params.env } : {}),
          timeoutMs,
          signal: taskController.signal,
          onOutput: (stream, chunk) => {
            if (promotedEntry) {
              this.ingestLiveOutput(promotedEntry, stream, chunk);
            } else if (waitMs > 0) {
              earlyChunks.push({ stream, text: chunk });
            }
          }
        });

        const activeEntry = promotedEntry as InternalTaskEntry | null;
        if (activeEntry) {
          if (taskController.signal.aborted) {
            await this.finalizeEntry(activeEntry, {
              status: "stopped",
              exitCode: res.exitCode ?? 130,
              stoppedByUser: activeEntry.stoppedByUser
            });
          } else {
            const exitCode = res.exitCode ?? 0;
            await this.finalizeEntry(activeEntry, {
              status: exitCode === 0 ? "completed" : "failed",
              exitCode,
              finalOutputOverride: res.output,
              ...(exitCode !== 0 ? { error: `命令退出码 ${exitCode}` } : {})
            });
          }
        }
        return res;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const activeEntry = promotedEntry as InternalTaskEntry | null;
        if (activeEntry) {
          if (taskController.signal.aborted) {
            await this.finalizeEntry(activeEntry, {
              status: "stopped",
              stoppedByUser: activeEntry.stoppedByUser
            });
          } else {
            await this.finalizeEntry(activeEntry, {
              status: "failed",
              error: errMsg
            });
          }
        }
        return {
          output: `Error: ${errMsg}`,
          exitCode: 1,
          truncated: false
        };
      } finally {
        cleanupParentAbort();
        await disposeShell?.().catch(() => {});
      }
      })()
    );

    if (explicitBg) {
      void runPromise;
      return { mode: "background", task: { ...promotedEntry!.record } };
    }

    if (waitMs === 0) {
      const result = await runPromise;
      return { mode: "sync", result };
    }

    // 混合模式：等待 waitMs，期间结束则直接同步返回，超时则晋升后台
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      runPromise.then((result) => ({ kind: "done" as const, result })),
      new Promise<{ kind: "timeout" }>((resolve) => {
        waitTimer = setTimeout(() => resolve({ kind: "timeout" }), waitMs);
        waitTimer.unref?.();
      })
    ]);
    if (waitTimer) clearTimeout(waitTimer);

    if (outcome.kind === "done") {
      return { mode: "sync", result: outcome.result };
    }

    const entry = promoteToBackground(true);
    void runPromise;
    return { mode: "background", task: { ...entry.record } };
  }

  /**
   * 异步启动一个隔离上下文的非交互后台子代理任务，并实时收集其进展日志。
   *
   * @author ding.shichen
   */
  startSubagentTask(params: {
    sessionId: string;
    description: string;
    prompt: string;
    subagentType: string;
    toolCallId?: string;
    timeoutMs?: number;
    runSubagent: (
      prompt: string,
      signal: AbortSignal,
      hooks: {
        onProgress: (line: string, stepDelta?: number) => void;
        onOutput: (stream: BackgroundTaskOutputStream, chunk: string) => void;
      }
    ) => Promise<string>;
  }): BackgroundTaskRecord {
    this.assertConcurrencyLimit(params.sessionId);

    const taskId = createId("bgt");
    const controller = new AbortController();
    const timeoutMs = Math.min(
      MAX_TASK_TIMEOUT_MS,
      Math.max(MIN_TASK_TIMEOUT_MS, Math.round(params.timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS))
    );
    const label = (params.description.trim() || params.prompt.trim()).slice(0, 80) || "后台子代理";
    const record: BackgroundTaskRecord = {
      taskId,
      sessionId: params.sessionId,
      kind: "subagent",
      label,
      subagentType: params.subagentType,
      prompt: params.prompt,
      ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
      status: "running",
      startedAt: nowIso(),
      stepCount: 0,
      totalOutputChars: 0,
      logAvailable: true
    };
    const entry: InternalTaskEntry = {
      record,
      controller,
      logFilePath: this.resolveLogFilePath(params.sessionId, taskId),
      memoryBuffer: "",
      totalChars: 0,
      streamedChars: 0,
      truncatedInStream: false,
      pendingStreamChunks: [],
      lastSummaryEmitMs: 0,
      logWriteQueue: Promise.resolve(),
      outputWaiters: new Set(),
      stoppedByUser: false
    };

    entry.timeoutTimer = setTimeout(() => {
      if (entry.record.status === "running") {
        controller.abort();
      }
    }, timeoutMs);
    entry.timeoutTimer.unref?.();

    this.ensureBucket(params.sessionId).set(taskId, entry);
    void this.emitEvent(params.sessionId, `bg_${taskId}`, {
      type: "background_task.started",
      task: { ...record }
    }).catch(() => {});
    this.onActivityChange?.();

    runInDetachedAsyncContext(() => {
      void (async () => {
        try {
          const finalText = await params.runSubagent(params.prompt, controller.signal, {
            onProgress: (line, stepDelta = 0) => {
              if (entry.record.status !== "running") return;
              if (stepDelta > 0) {
                entry.record.stepCount = (entry.record.stepCount ?? 0) + stepDelta;
              }
              if (line.trim()) {
                entry.record.latestLine = line.trim().slice(0, 160);
              }
              this.scheduleSummaryUpdate(entry);
            },
            onOutput: (stream, chunk) => {
              if (entry.record.status !== "running") return;
              this.ingestLiveOutput(entry, stream, chunk);
            }
          });

          if (controller.signal.aborted) {
            await this.finalizeEntry(entry, {
              status: "stopped",
              stoppedByUser: entry.stoppedByUser,
              ...(entry.stoppedByUser ? {} : { error: "后台子代理执行超时已中止" })
            });
            return;
          }

          if (finalText.trim()) {
            const separator = entry.totalChars > 0 ? "\n\n--- 最终结论 ---\n" : "";
            this.ingestLiveOutput(entry, "stdout", `${separator}${finalText}`);
          }
          await this.finalizeEntry(entry, {
            status: "completed",
            finalOutputOverride: finalText
          });
        } catch (err) {
          if (controller.signal.aborted) {
            await this.finalizeEntry(entry, {
              status: "stopped",
              stoppedByUser: entry.stoppedByUser,
              ...(entry.stoppedByUser ? {} : { error: "后台子代理执行超时已中止" })
            });
            return;
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          this.ingestLiveOutput(entry, "stderr", `\n[错误] ${errMsg}\n`);
          await this.finalizeEntry(entry, {
            status: "failed",
            error: errMsg
          });
        }
      })();
    });

    return { ...record };
  }

  /** 列出指定会话当前内存中记录的后台任务（按开始时间升序）。 */
  listTasks(sessionId: string): BackgroundTaskRecord[] {
    const bucket = this.tasksBySession.get(sessionId);
    if (!bucket) return [];
    return Array.from(bucket.values()).map((entry) => ({
      ...entry.record,
      ...(entry.record.status === "running"
        ? { durationMs: computeDurationMs(entry.record.startedAt) }
        : {})
    }));
  }

  /** 获取单个后台任务摘要。 */
  getTask(sessionId: string, taskId: string): BackgroundTaskRecord | null {
    const entry = this.tasksBySession.get(sessionId)?.get(taskId);
    if (!entry) return null;
    return {
      ...entry.record,
      ...(entry.record.status === "running"
        ? { durationMs: computeDurationMs(entry.record.startedAt) }
        : {})
    };
  }

  /** 统计所有会话当前运行中的后台任务总数（用于 /internal/status 与闲置保护）。 */
  getActiveTaskCount(): number {
    let count = 0;
    for (const bucket of this.tasksBySession.values()) {
      for (const entry of bucket.values()) {
        if (entry.record.status === "running") count += 1;
      }
    }
    return count;
  }

  /**
   * 进程重启后内存中不再保留任务表时，从持久化会话事件日志恢复任务的真实终态；
   * 若事件记录缺失、读取失败或仅记录启动而无终态事件，则明确返回 `"unknown"`。
   * @author ding.shichen
   */
  private async resolvePersistedTaskStatus(
    sessionId: string,
    taskId: string
  ): Promise<BackgroundTaskOutputStatus> {
    const cacheKey = `${sessionId}:${taskId}`;
    const cached = this.persistedStatusCache.get(cacheKey);
    if (cached) return cached;

    const eventsStore = this.driver.persistence?.events;
    if (!eventsStore) {
      return "unknown";
    }
    try {
      const history = eventsStore.readByTypes
        ? await eventsStore.readByTypes(sessionId, ["background_task.completed"], {
            order: "desc"
          })
        : (await eventsStore.readAfter(sessionId, 0)).reverse();
      for (const env of history) {
        const ev = env.event;
        if (ev.type === "background_task.completed" && ev.task.taskId === taskId) {
          const terminal = ev.task.status;
          if (terminal === "completed" || terminal === "failed" || terminal === "stopped") {
            this.persistedStatusCache.set(cacheKey, terminal);
            return terminal;
          }
          return "unknown";
        }
      }
    } catch {
      // 事件存储不可读时返回未知，避免误报已完成
    }
    return "unknown";
  }

  /** 按需读取后台任务输出日志（支持 `tailChars` 尾部读取或 `offsetChars` + `limitChars` 分页读取，兼容重启后读取落盘日志）。 */
  async readOutput(
    sessionId: string,
    taskId: string,
    options?: {
      offsetChars?: number;
      limitChars?: number;
      tailChars?: number;
      waitMs?: number;
    }
  ): Promise<BackgroundTaskOutputPage> {
    const entry = this.tasksBySession.get(sessionId)?.get(taskId);

    // 可选等待新输出（仅当显式传 waitMs 且任务仍在运行）
    if (
      entry &&
      entry.record.status === "running" &&
      typeof options?.waitMs === "number" &&
      options.waitMs > 0
    ) {
      const waitLimit = Math.min(30_000, Math.max(100, Math.round(options.waitMs)));
      const beforeChars = entry.totalChars;
      const shouldWait =
        options.offsetChars !== undefined ? beforeChars <= options.offsetChars : true;
      if (shouldWait) {
        await new Promise<void>((resolve) => {
          const onChange = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            entry.outputWaiters.delete(onChange);
            resolve();
          }, waitLimit);
          timer.unref?.();
          entry.outputWaiters.add(onChange);
          if (entry.record.status !== "running" || entry.totalChars > beforeChars) {
            entry.outputWaiters.delete(onChange);
            clearTimeout(timer);
            resolve();
          }
        });
      }
    }

    if (entry) {
      await entry.logWriteQueue;
    }

    const limitChars = Math.min(262_144, Math.max(256, options?.limitChars ?? 32_768));
    const diskPath = entry?.logFilePath ?? this.resolveLogFilePath(sessionId, taskId);
    let content = "";
    let totalChars = 0;
    let startOffset = 0;
    let endOffset = 0;
    let availableStartOffset = 0;
    let readFromDisk = false;

    if (diskPath) {
      const diskResult = await this.diskLogReader
        .readWindow(diskPath, {
          offsetChars: options?.offsetChars,
          limitChars,
          tailChars: options?.tailChars
        })
        .catch(() => null);
      if (diskResult) {
        content = diskResult.content;
        totalChars = diskResult.totalChars;
        startOffset = diskResult.startOffset;
        endOffset = diskResult.endOffset;
        availableStartOffset = 0;
        readFromDisk = true;
      }
    }

    if (!readFromDisk) {
      if (!entry) {
        throw new Error(`未找到后台任务「${taskId}」或日志已不可用。`);
      }
      const contentSource = entry.memoryBuffer;
      totalChars = Math.max(entry.totalChars, contentSource.length);
      availableStartOffset = Math.max(0, totalChars - contentSource.length);
      startOffset = availableStartOffset;
      endOffset = totalChars;
      if (typeof options?.tailChars === "number" && options.tailChars > 0) {
        const tail = Math.min(262_144, Math.max(256, options.tailChars));
        startOffset = Math.max(availableStartOffset, totalChars - tail);
        endOffset = totalChars;
      } else if (typeof options?.offsetChars === "number" && options.offsetChars >= 0) {
        startOffset = Math.min(totalChars, Math.max(availableStartOffset, options.offsetChars));
        endOffset = Math.min(totalChars, startOffset + limitChars);
      } else if (totalChars - availableStartOffset > limitChars) {
        startOffset = Math.max(availableStartOffset, totalChars - limitChars);
        endOffset = totalChars;
      }
      const sliceStart = Math.max(0, startOffset - availableStartOffset);
      const sliceEnd = Math.max(sliceStart, endOffset - availableStartOffset);
      content = contentSource.slice(sliceStart, sliceEnd);
    }

    const status: BackgroundTaskOutputStatus = entry
      ? entry.record.status
      : await this.resolvePersistedTaskStatus(sessionId, taskId);

    return {
      taskId,
      content,
      totalChars,
      startOffset,
      endOffset,
      availableStartOffset,
      hasMore: endOffset < totalChars,
      status
    };
  }

  /** 停止指定会话下的单个后台任务。 */
  async stopTask(
    sessionId: string,
    taskId: string,
    options?: { stoppedByUser?: boolean }
  ): Promise<{ stopped: boolean; task?: BackgroundTaskRecord }> {
    const entry = this.tasksBySession.get(sessionId)?.get(taskId);
    if (!entry) {
      return { stopped: false };
    }
    if (entry.record.status !== "running") {
      return { stopped: false, task: { ...entry.record } };
    }
    entry.stoppedByUser = Boolean(options?.stoppedByUser);
    entry.controller.abort();
    await this.finalizeEntry(entry, {
      status: "stopped",
      stoppedByUser: entry.stoppedByUser
    });
    return { stopped: true, task: { ...entry.record } };
  }

  /** 停止指定会话下的所有运行中后台任务；删除会话时可同时清理记录。 */
  async stopAllTasks(
    sessionId: string,
    options?: { stoppedByUser?: boolean; removeRecords?: boolean }
  ): Promise<{ stoppedCount: number }> {
    const bucket = this.tasksBySession.get(sessionId);
    if (!bucket) return { stoppedCount: 0 };
    const runningEntries = Array.from(bucket.values()).filter((e) => e.record.status === "running");
    const stoppedByUser = Boolean(options?.stoppedByUser);

    // 先同步中止全部运行中子进程与定时器，避免逐条 await 阻塞其他子进程释放句柄
    for (const entry of runningEntries) {
      entry.stoppedByUser = stoppedByUser;
      if (entry.timeoutTimer) {
        clearTimeout(entry.timeoutTimer);
        entry.timeoutTimer = undefined;
      }
      if (entry.summaryTimer) {
        clearTimeout(entry.summaryTimer);
        entry.summaryTimer = undefined;
      }
      if (entry.flushTimer) {
        clearTimeout(entry.flushTimer);
        entry.flushTimer = undefined;
      }
      entry.controller.abort();
    }

    if (options?.removeRecords) {
      const removedBucket = this.tasksBySession.get(sessionId);
      if (removedBucket) {
        for (const removedEntry of removedBucket.values()) {
          if (removedEntry.logFilePath) {
            this.diskLogReader.invalidate(removedEntry.logFilePath);
          }
        }
      }
      this.tasksBySession.delete(sessionId);
      const prefix = `${sessionId}:`;
      for (const key of this.persistedStatusCache.keys()) {
        if (key.startsWith(prefix)) {
          this.persistedStatusCache.delete(key);
        }
      }
      this.onActivityChange?.();
    }

    await Promise.all(
      runningEntries.map((entry) =>
        this.finalizeEntry(entry, {
          status: "stopped",
          stoppedByUser
        })
      )
    );

    return { stoppedCount: runningEntries.length };
  }

  /** 服务关停时强制终止全部会话的运行中后台任务，避免泄漏孤儿进程。 */
  async disposeAll(): Promise<number> {
    const sessionIds = Array.from(this.tasksBySession.keys());
    let total = 0;
    for (const sid of sessionIds) {
      const { stoppedCount } = await this.stopAllTasks(sid, {
        stoppedByUser: true,
        removeRecords: true
      });
      total += stoppedCount;
    }
    this.diskLogReader.clear();
    return total;
  }
}
