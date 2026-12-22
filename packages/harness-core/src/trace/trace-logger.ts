import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import type {
  TraceLevel,
  TraceRunSummary,
  TraceSpanPayload,
  TraceSpanSummary
} from "@tracking-harness/protocol";
import { sanitizeTracePreview } from "./redaction.js";

const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5;

/** 追踪日志的滚动文件、控制台格式和测试时可替换的输出函数。 */
export interface HarnessTraceLoggerOptions {
  /** 滚动 JSONL 详细日志文件路径（通常为 `<dbDir>/logs/agent-trace.jsonl`） */
  logFilePath?: string;
  /** 单个 JSONL 文件体积上限（字节，默认 20 MB） */
  maxFileBytes?: number;
  /** 最多保留的滚动文件数（含主文件，默认 5 个，即 100 MB 封顶） */
  maxFiles?: number;
  /** 控制控制台单行日志输出格式；默认读取 `HARNESS_LOG_FORMAT`（pretty | json） */
  logFormat?: "pretty" | "json";
  /** 是否静默控制台输出（默认在 Vitest 下自动静默，除非显式开启或设置 HARNESS_LOG_LEVEL=info） */
  silentStdout?: boolean;
  /** 自定义 stdout 输出函数（方便单测断言） */
  stdoutWriter?: (line: string) => void;
}

/**
 * Agent 全链路双通道日志器：
 * 1) 控制台 stdout 始终输出清爽单行调用链指标（run.start / llm.done / tool.done / run.done），杜绝刷屏；
 * 2) 仅当开启「深度追踪」时，将脱敏后的完整提示词与工具结果写入按大小滚动的 JSONL 文件（20MB × 5 封顶）；
 *    若设置开启 `echoDetailToStdout` 或 `HARNESS_TRACE_STDOUT_DETAIL=true`，则同步打印详细内容到控制台。
 *
 * @author ding.shichen
 */
export class HarnessTraceLogger {
  private readonly logFilePath?: string;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private readonly logFormat: "pretty" | "json";
  private readonly silentStdout: boolean;
  private readonly stdoutWriter: (line: string) => void;
  private fileWriteQueue: Promise<void> = Promise.resolve();

  constructor(options: HarnessTraceLoggerOptions = {}) {
    this.logFilePath = options.logFilePath;
    this.maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
    const envFmt = process.env.HARNESS_LOG_FORMAT?.trim().toLowerCase();
    this.logFormat = options.logFormat ?? (envFmt === "json" ? "json" : "pretty");
    const envLevel = process.env.HARNESS_LOG_LEVEL?.trim().toLowerCase();
    const isTestEnv = Boolean(process.env.VITEST);
    this.silentStdout =
      options.silentStdout ??
      (envLevel === "silent" || (isTestEnv && envLevel !== "info"));
    this.stdoutWriter = options.stdoutWriter ?? ((line) => console.log(line));
  }

  getLogFilePath(): string | undefined {
    return this.logFilePath;
  }

  logRunStart(run: TraceRunSummary, modelLabel?: string): void {
    const prompt = sanitizeTracePreview(run.userPromptPreview, 120);
    this.emitStdout("run.start", {
      ts: run.startedAt,
      sessionId: run.sessionId,
      runId: run.runId,
      mode: run.traceLevel,
      ...(modelLabel ? { model: modelLabel } : {}),
      prompt
    });
  }

  logRunDone(run: TraceRunSummary): void {
    const tokens = run.usage
      ? `${run.usage.inputTokens}/${run.usage.outputTokens}`
      : "0/0";
    this.emitStdout("run.done", {
      ts: run.completedAt ?? new Date().toISOString(),
      sessionId: run.sessionId,
      runId: run.runId,
      mode: run.traceLevel,
      status: run.status,
      totalMs: Math.round(run.totalDurationMs),
      activeMs: Math.round(run.activeDurationMs),
      waitMs: Math.round(run.waitDurationMs),
      llmCalls: run.llmCallCount,
      llmMs: Math.round(run.llmDurationMs),
      toolCalls: run.toolCallCount,
      toolMs: Math.round(run.toolDurationMs),
      tokens,
      ...(run.errorMessage ? { error: sanitizeTracePreview(run.errorMessage, 160) } : {})
    });
  }

  logSpanDone(
    span: TraceSpanSummary,
    payload: TraceSpanPayload | null | undefined,
    traceLevel: TraceLevel,
    echoDetailToStdout = false
  ): void {
    if (span.kind === "llm") {
      const llm = span.llmMeta;
      const usage = llm?.usage;
      this.emitStdout("llm.done", {
        ts: span.completedAt ?? span.startedAt,
        sessionId: span.sessionId,
        runId: span.runId,
        spanId: span.spanId,
        step: span.stepIndex ?? span.seq,
        actor: span.actor,
        model: llm?.modelKey ?? span.name,
        status: span.status,
        durationMs: Math.round(span.durationMs),
        ...(span.ttftMs !== undefined ? { ttftMs: Math.round(span.ttftMs) } : {}),
        msgs: llm?.messageCount ?? 0,
        toolsDef: llm?.toolDefCount ?? 0,
        inTok: usage?.inputTokens ?? 0,
        cachedTok: usage?.cachedInputTokens ?? 0,
        outTok: usage?.outputTokens ?? 0,
        calls: llm?.toolCallNames ?? [],
        ...(llm?.errorMessage ? { error: sanitizeTracePreview(llm.errorMessage, 160) } : {})
      });
    } else if (span.kind === "tool") {
      const tool = span.toolMeta;
      this.emitStdout("tool.done", {
        ts: span.completedAt ?? span.startedAt,
        sessionId: span.sessionId,
        runId: span.runId,
        spanId: span.spanId,
        actor: span.actor,
        tool: span.name,
        status: span.status,
        durationMs: Math.round(span.durationMs),
        ...(span.approvalWaitMs !== undefined && span.approvalWaitMs > 0
          ? { waitMs: Math.round(span.approvalWaitMs) }
          : {}),
        argsBytes: tool?.argsBytes ?? 0,
        resultBytes: tool?.resultBytes ?? 0
      });
    } else if (span.kind === "interrupt") {
      this.emitStdout("interrupt.done", {
        ts: span.completedAt ?? span.startedAt,
        sessionId: span.sessionId,
        runId: span.runId,
        spanId: span.spanId,
        kind: span.name,
        waitMs: Math.round(span.durationMs)
      });
    }

    if (traceLevel === "full" && payload) {
      const detailRecord = {
        ts: span.completedAt ?? span.startedAt,
        event: `${span.kind}.detail`,
        sessionId: span.sessionId,
        runId: span.runId,
        span,
        payload
      };
      if (this.logFilePath) {
        void this.appendJsonl(detailRecord);
      }
      const envEcho = process.env.HARNESS_TRACE_STDOUT_DETAIL?.trim().toLowerCase() === "true";
      if ((echoDetailToStdout || envEcho) && !this.silentStdout) {
        this.stdoutWriter(
          `${detailRecord.ts} [trace] ${detailRecord.event} run=${span.runId} span=${span.spanId} payload=${JSON.stringify(payload)}`
        );
      }
    }
  }

  /** 等已经排队的日志写完，关闭进程前调用可减少丢行。 */
  async flush(): Promise<void> {
    await this.fileWriteQueue;
  }

  /**
   * 清理磁盘上的全部追踪 JSONL 主文件与滚动归档分片（如 agent-trace.jsonl 及 .1~.N），
   * 通过写入队列串行化，避免与并发追加产生竞态。
   * @author ding.shichen
   */
  async clearLogFiles(): Promise<{ removedFiles: number; freedBytes: number }> {
    if (!this.logFilePath) {
      return { removedFiles: 0, freedBytes: 0 };
    }
    const targetPath = this.logFilePath;
    const task = this.fileWriteQueue.then(async () => {
      const dir = path.dirname(targetPath);
      const ext = path.extname(targetPath);
      const base = path.basename(targetPath, ext);
      const candidates = new Set<string>([targetPath]);
      for (let i = 1; i <= Math.max(this.maxFiles, 10); i += 1) {
        candidates.add(path.join(dir, `${base}.${i}${ext}`));
      }
      const dirEntries = await fsPromises.readdir(dir).catch(() => []);
      const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const escapedExt = ext.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const archivePattern = new RegExp(`^${escapedBase}\\.\\d+${escapedExt}$`);
      for (const name of dirEntries) {
        if (archivePattern.test(name)) {
          candidates.add(path.join(dir, name));
        }
      }

      let removedFiles = 0;
      let freedBytes = 0;
      for (const filePath of candidates) {
        const stat = await fsPromises.stat(filePath).catch(() => null);
        if (!stat || !stat.isFile()) continue;
        try {
          await fsPromises.rm(filePath, { force: true });
          removedFiles += 1;
          freedBytes += stat.size;
        } catch {
          // Windows 文件句柄占用时降级截断清空，防止历史追踪明文残留
          try {
            await fsPromises.truncate(filePath, 0);
            freedBytes += stat.size;
          } catch {
            // 忽略无法访问的孤立文件
          }
        }
      }
      return { removedFiles, freedBytes };
    });
    this.fileWriteQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  /** 按文本或 JSON 格式打一行控制台日志，静默模式下不输出。 */
  private emitStdout(event: string, fields: Record<string, unknown>): void {
    if (this.silentStdout) return;
    if (this.logFormat === "json") {
      this.stdoutWriter(JSON.stringify({ event: `trace.${event}`, ...fields }));
      return;
    }
    const ts = typeof fields.ts === "string" ? fields.ts : new Date().toISOString();
    const pairs: string[] = [];
    for (const [k, v] of Object.entries(fields)) {
      if (k === "ts" || v === undefined) continue;
      if (Array.isArray(v)) {
        pairs.push(`${k}=[${v.join(",")}]`);
      } else if (typeof v === "string") {
        const needsQuotes = /[\s=]/.test(v) || v === "";
        pairs.push(needsQuotes ? `${k}=${JSON.stringify(v)}` : `${k}=${v}`);
      } else {
        pairs.push(`${k}=${String(v)}`);
      }
    }
    this.stdoutWriter(`${ts} [trace] ${event.padEnd(10)} ${pairs.join(" ")}`);
  }

  /** 追加一行 JSONL；写文件失败只降级，不打断正在运行的代理。 */
  private appendJsonl(record: Record<string, unknown>): Promise<void> {
    if (!this.logFilePath) return Promise.resolve();
    const targetPath = this.logFilePath;
    const line = `${JSON.stringify(record)}\n`;
    const task = this.fileWriteQueue.then(async () => {
      try {
        await fsPromises.mkdir(path.dirname(targetPath), { recursive: true });
        await this.rotateIfNeeded(targetPath, Buffer.byteLength(line, "utf8"));
        await fsPromises.appendFile(targetPath, line, "utf8");
      } catch {
        // 日志文件写入失败时静默降级，绝不中断 Agent 主流程
      }
    });
    this.fileWriteQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  /** 当前日志即将超限时滚动旧文件，并丢掉超出保留数量的最老文件；Windows 下 rename 失败时降级 copy+truncate 确保严格封顶。 */
  private async rotateIfNeeded(targetPath: string, incomingBytes: number): Promise<void> {
    const stat = await fsPromises.stat(targetPath).catch(() => null);
    if (!stat || stat.size + incomingBytes <= this.maxFileBytes) {
      return;
    }
    const dir = path.dirname(targetPath);
    const ext = path.extname(targetPath);
    const base = path.basename(targetPath, ext);
    const archivePath = (idx: number) => path.join(dir, `${base}.${idx}${ext}`);

    const maxArchiveIndex = this.maxFiles - 1;
    if (maxArchiveIndex <= 0) {
      await fsPromises.truncate(targetPath, 0).catch(async () => {
        await fsPromises.writeFile(targetPath, "", "utf8").catch(() => {});
      });
      return;
    }

    // 删除超出保留数上限的最旧分片
    await fsPromises.rm(archivePath(maxArchiveIndex), { force: true }).catch(() => {});
    for (let i = maxArchiveIndex - 1; i >= 1; i -= 1) {
      const src = archivePath(i);
      const dst = archivePath(i + 1);
      if (fs.existsSync(src)) {
        try {
          await fsPromises.rename(src, dst);
        } catch {
          try {
            await fsPromises.copyFile(src, dst);
            await fsPromises.rm(src, { force: true }).catch(() => {});
          } catch {
            // 忽略单个历史分片移动失败，优先确保主文件可滚动封顶
          }
        }
      }
    }
    if (fs.existsSync(targetPath)) {
      try {
        await fsPromises.rename(targetPath, archivePath(1));
      } catch {
        // Windows 句柄占用导致 rename 失败时，降级 copyFile + truncate（或直接 truncate）严格封顶主文件大小
        try {
          await fsPromises.copyFile(targetPath, archivePath(1));
        } catch {
          // 即使归档复制失败也必须截断主文件，防止突破 maxFileBytes 无限膨胀
        }
        await fsPromises.truncate(targetPath, 0).catch(async () => {
          await fsPromises.writeFile(targetPath, "", "utf8").catch(() => {});
        });
      }
    }
  }
}
