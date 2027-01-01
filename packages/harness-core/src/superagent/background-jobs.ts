import type { IHarnessDriver, IShellDriver } from "@tracking-harness/protocol";
import { createId } from "../utils/id.js";

/** 后台作业是一条 shell 命令，还是一次不阻塞主回合的子代理调用。 */
export type BackgroundJobKind = "shell" | "subagent";
/** 后台作业当前是还在跑、已经完成、失败，还是被主动停掉。 */
export type BackgroundJobStatus = "running" | "completed" | "failed" | "stopped";

/** 一条后台命令或子代理作业的状态、日志位置和可供界面展示的摘要。 */
export interface BackgroundJobRecord {
  jobId: string;
  sessionId: string;
  kind: BackgroundJobKind;
  label: string;
  status: BackgroundJobStatus;
  startedAt: string;
  endedAt?: string;
  exitCode?: number;
  logPath?: string;
  logWriteError?: string;
  outputPreview?: string;
  error?: string;
}

/** 作业结束时交回 Worker 的记录，以及可以直接注入对话的结果文本。 */
export interface BackgroundJobCompletion {
  job: BackgroundJobRecord;
  messageText: string;
}

const HEAD_CHARS = 4096;
const TAIL_CHARS = 1024;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;

function truncateOutput(raw: string): { text: string; truncated: boolean } {
  if (raw.length <= HEAD_CHARS + TAIL_CHARS + 64) {
    return { text: raw, truncated: false };
  }
  const omitted = raw.length - HEAD_CHARS - TAIL_CHARS;
  return {
    text: `${raw.slice(0, HEAD_CHARS)}\n...[已省略 ${omitted} 字符]...\n${raw.slice(-TAIL_CHARS)}`,
    truncated: true
  };
}

/**
 * 将截断后的完整后台日志写入当前工单目录下的 `.jobs/<jobId>.log`，
 * 并返回文件工具与 Shell（cwd 位于当前工单目录）均可直接使用的工单相对路径。
 * 严格校验驱动写入结果，失败时明确返回错误而不暴露虚假路径。
 *
 * @author ding.shichen
 */
async function persistBackgroundJobFullLog(
  driver: IHarnessDriver,
  workDirRelative: string,
  jobId: string,
  rawOutput: string
): Promise<{ ok: true; workerLogPath: string } | { ok: false; error: string }> {
  const workerLogPath = `.jobs/${jobId}.log`;
  const cleanedWorkDir = workDirRelative.replace(/\/+$/, "");
  const diskLogPath = cleanedWorkDir ? `${cleanedWorkDir}/${workerLogPath}` : workerLogPath;
  try {
    const writeRes = await driver.fs.write(diskLogPath, rawOutput);
    if (writeRes && typeof writeRes === "object" && "error" in writeRes && writeRes.error) {
      return { ok: false, error: writeRes.error };
    }
    return { ok: true, workerLogPath };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

interface InternalJobEntry {
  record: BackgroundJobRecord;
  controller: AbortController;
  stoppedByCaller: boolean;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** 管理 Worker 的后台作业：立即启动、单独停止，并在任务结束时清理全部作业。 */
export class SuperagentBackgroundJobManager {
  private readonly jobsBySession = new Map<string, Map<string, InternalJobEntry>>();

  startShellJob(params: {
    sessionId: string;
    workDirRelative: string;
    workDirPath?: string;
    command: string;
    timeoutMinutes?: number;
    driver: IHarnessDriver;
    prepareShell?: () => Promise<{
      shellDriver: IShellDriver;
      dispose?: () => Promise<void>;
    }>;
    onComplete: (completion: BackgroundJobCompletion) => void;
  }): BackgroundJobRecord {
    const jobId = createId("bg");
    const controller = new AbortController();
    const timeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(5_000, Math.round((params.timeoutMinutes ?? 10) * 60_000))
    );
    const record: BackgroundJobRecord = {
      jobId,
      sessionId: params.sessionId,
      kind: "shell",
      label: params.command.slice(0, 80),
      status: "running",
      startedAt: new Date().toISOString()
    };

    const bucket = this.ensureBucket(params.sessionId);
    const entry: InternalJobEntry = {
      record,
      controller,
      stoppedByCaller: false,
      settled: false
    };
    bucket.set(jobId, entry);

    void (async () => {
      let disposeShell: (() => Promise<void>) | undefined;
      try {
        const prepared = params.prepareShell ? await params.prepareShell() : undefined;
        disposeShell = prepared?.dispose;
        const shellDriver = prepared?.shellDriver ?? params.driver.shell;
        const res = await shellDriver.execute(params.command, {
          ...(params.workDirPath ? { cwd: params.workDirPath } : {}),
          timeoutMs,
          signal: controller.signal
        });
        if (entry.settled || entry.stoppedByCaller || controller.signal.aborted) {
          entry.settled = true;
          record.status = "stopped";
          record.endedAt ??= new Date().toISOString();
          return;
        }
        entry.settled = true;
        const rawOutput = res.output ?? "";
        const { text: previewText, truncated } = truncateOutput(rawOutput);
        let fullLogUnavailableError: string | undefined;
        if (truncated) {
          const persisted = await persistBackgroundJobFullLog(
            params.driver,
            params.workDirRelative,
            jobId,
            rawOutput
          );
          if (persisted.ok) {
            record.logPath = persisted.workerLogPath;
          } else {
            fullLogUnavailableError = persisted.error;
            record.logWriteError = persisted.error;
          }
        }
        record.exitCode = res.exitCode ?? 0;
        record.outputPreview = previewText;
        record.status = record.exitCode === 0 ? "completed" : "failed";
        record.endedAt = new Date().toISOString();

        const msg = JSON.stringify({
          kind: "background_job_completed",
          job_id: jobId,
          job_kind: "shell",
          status: record.status,
          exit_code: record.exitCode,
          output: previewText,
          ...(record.logPath
            ? { full_log_path: record.logPath, total_chars: rawOutput.length }
            : fullLogUnavailableError
              ? {
                  full_log_unavailable: true,
                  full_log_error: fullLogUnavailableError,
                  total_chars: rawOutput.length
                }
              : {})
        });
        params.onComplete({ job: { ...record }, messageText: msg });
      } catch (err) {
        if (entry.settled || entry.stoppedByCaller || controller.signal.aborted) {
          entry.settled = true;
          record.status = "stopped";
          record.endedAt ??= new Date().toISOString();
          return;
        }
        entry.settled = true;
        record.status = "failed";
        record.error = err instanceof Error ? err.message : String(err);
        record.endedAt = new Date().toISOString();
        const msg = JSON.stringify({
          kind: "background_job_completed",
          job_id: jobId,
          job_kind: "shell",
          status: "failed",
          error: record.error
        });
        params.onComplete({ job: { ...record }, messageText: msg });
      } finally {
        await disposeShell?.().catch(() => {});
      }
    })();

    return { ...record };
  }

  startSubagentJob(params: {
    sessionId: string;
    workDirRelative: string;
    description: string;
    prompt: string;
    driver: IHarnessDriver;
    runSubagent: (prompt: string, signal: AbortSignal) => Promise<string>;
    onComplete: (completion: BackgroundJobCompletion) => void;
    timeoutMs?: number;
  }): BackgroundJobRecord {
    const jobId = createId("bg");
    const controller = new AbortController();
    const effectiveTimeoutMs =
      typeof params.timeoutMs === "number" &&
      Number.isFinite(params.timeoutMs) &&
      params.timeoutMs > 0
        ? Math.min(MAX_TIMEOUT_MS, Math.round(params.timeoutMs))
        : MAX_TIMEOUT_MS;
    const record: BackgroundJobRecord = {
      jobId,
      sessionId: params.sessionId,
      kind: "subagent",
      label: params.description.slice(0, 80),
      status: "running",
      startedAt: new Date().toISOString()
    };

    const bucket = this.ensureBucket(params.sessionId);
    const entry: InternalJobEntry = {
      record,
      controller,
      stoppedByCaller: false,
      settled: false
    };
    bucket.set(jobId, entry);

    const clearJobTimer = () => {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
    };

    const finalizeTimedOut = () => {
      if (entry.settled || entry.stoppedByCaller) return;
      entry.settled = true;
      clearJobTimer();
      record.status = "stopped";
      record.error = "后台子任务执行超时已中止";
      record.endedAt = new Date().toISOString();
      const msg = JSON.stringify({
        kind: "background_job_completed",
        job_id: jobId,
        job_kind: "subagent",
        description: params.description,
        status: "stopped",
        timed_out: true,
        error: record.error
      });
      params.onComplete({ job: { ...record }, messageText: msg });
    };

    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (entry.settled || entry.stoppedByCaller) return;
      controller.abort();
      finalizeTimedOut();
    }, effectiveTimeoutMs);
    entry.timer.unref?.();

    void (async () => {
      try {
        const rawOutput = await params.runSubagent(params.prompt, controller.signal);
        clearJobTimer();
        if (entry.settled || entry.stoppedByCaller) {
          return;
        }
        if (controller.signal.aborted) {
          finalizeTimedOut();
          return;
        }
        entry.settled = true;
        const { text: previewText, truncated } = truncateOutput(rawOutput);
        let fullLogUnavailableError: string | undefined;
        if (truncated) {
          const persisted = await persistBackgroundJobFullLog(
            params.driver,
            params.workDirRelative,
            jobId,
            rawOutput
          );
          if (persisted.ok) {
            record.logPath = persisted.workerLogPath;
          } else {
            fullLogUnavailableError = persisted.error;
            record.logWriteError = persisted.error;
          }
        }
        record.outputPreview = previewText;
        record.status = "completed";
        record.endedAt = new Date().toISOString();
        const msg = JSON.stringify({
          kind: "background_job_completed",
          job_id: jobId,
          job_kind: "subagent",
          description: params.description,
          status: "completed",
          output: previewText,
          ...(record.logPath
            ? { full_log_path: record.logPath, total_chars: rawOutput.length }
            : fullLogUnavailableError
              ? {
                  full_log_unavailable: true,
                  full_log_error: fullLogUnavailableError,
                  total_chars: rawOutput.length
                }
              : {})
        });
        params.onComplete({ job: { ...record }, messageText: msg });
      } catch (err) {
        clearJobTimer();
        if (entry.settled || entry.stoppedByCaller) {
          return;
        }
        if (controller.signal.aborted) {
          finalizeTimedOut();
          return;
        }
        entry.settled = true;
        record.status = "failed";
        record.error = err instanceof Error ? err.message : String(err);
        record.endedAt = new Date().toISOString();
        const msg = JSON.stringify({
          kind: "background_job_completed",
          job_id: jobId,
          job_kind: "subagent",
          description: params.description,
          status: "failed",
          error: record.error
        });
        params.onComplete({ job: { ...record }, messageText: msg });
      }
    })();

    return { ...record };
  }

  stopJob(sessionId: string, jobId: string): { stopped: boolean; status?: BackgroundJobStatus } {
    const entry = this.jobsBySession.get(sessionId)?.get(jobId);
    if (!entry) return { stopped: false };
    if (entry.record.status !== "running") {
      return { stopped: false, status: entry.record.status };
    }
    entry.stoppedByCaller = true;
    entry.settled = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.record.status = "stopped";
    entry.record.endedAt = new Date().toISOString();
    entry.controller.abort();
    return { stopped: true, status: "stopped" };
  }

  listJobs(sessionId: string): BackgroundJobRecord[] {
    const bucket = this.jobsBySession.get(sessionId);
    if (!bucket) return [];
    return Array.from(bucket.values()).map((e) => ({ ...e.record }));
  }

  hasRunningJobs(sessionId: string): boolean {
    const bucket = this.jobsBySession.get(sessionId);
    if (!bucket) return false;
    for (const entry of bucket.values()) {
      if (entry.record.status === "running") return true;
    }
    return false;
  }

  stopAllJobs(sessionId: string): number {
    const bucket = this.jobsBySession.get(sessionId);
    if (!bucket) return 0;
    let count = 0;
    for (const entry of bucket.values()) {
      if (entry.record.status === "running") {
        entry.stoppedByCaller = true;
        entry.settled = true;
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = undefined;
        }
        entry.record.status = "stopped";
        entry.record.endedAt = new Date().toISOString();
        entry.controller.abort();
        count += 1;
      }
    }
    return count;
  }

  /** 取出或创建某个会话自己的作业表，不同工单的作业不会混在一起。 */
  private ensureBucket(sessionId: string): Map<string, InternalJobEntry> {
    let bucket = this.jobsBySession.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      this.jobsBySession.set(sessionId, bucket);
    }
    return bucket;
  }
}
