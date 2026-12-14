import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { AIMessage, BaseMessage, ToolMessage } from "@langchain/core/messages";
import type { Serialized } from "@langchain/core/load/serializable";
import type { LLMResult } from "@langchain/core/outputs";
import { createMiddleware } from "langchain";
import type {
  HarnessEvent,
  ITraceRepository,
  LlmProviderId,
  TokenUsageSource,
  TokenUsageSummary,
  ToolCategory,
  TraceActor,
  TraceLevel,
  TracePromptMessage,
  TraceRunStatus,
  TraceRunSummary,
  TraceSpanPayload,
  TraceSpanStatus,
  TraceSpanSummary,
  TraceToolDefSummary
} from "@tracking-harness/protocol";
import {
  redactTraceObject,
  sanitizeTracePreview,
  sanitizeTraceText
} from "../trace/redaction.js";
import type { HarnessTraceLogger } from "../trace/trace-logger.js";
import { createId, nowIso } from "../utils/id.js";
import { extractReasoningAndTextFromMessage } from "../utils/stream-extractors.js";
import { extractTextContent, extractTokenUsageFromMessage } from "../utils/tokens.js";
import {
  AUTO_PERMISSION_CLASSIFIER_LC_SOURCE,
  AUTO_PERMISSION_CLASSIFIER_TAG
} from "./auto-permission-classifier.js";

/** 创建一轮追踪器所需的会话、模型、存储上限和事件出口。 */
export interface RunExecutionTracerOptions {
  runId: string;
  sessionId: string;
  traceLevel: TraceLevel;
  maxPayloadChars: number;
  maxStorageBytes: number;
  echoDetailToStdout: boolean;
  userPromptPreview: string;
  modelTarget: {
    provider: LlmProviderId;
    modelId: string;
    modelKey: string;
    modelLabel: string;
    source: TokenUsageSource;
  };
  tracesRepo?: ITraceRepository;
  logger?: HarnessTraceLogger;
  emit: (event: HarnessEvent) => void;
  classifyToolCategory: (toolName: string) => ToolCategory;
}

interface ActiveMiddlewareModelCall {
  spanId: string;
  seq: number;
  stepIndex: number;
  startedAtMs: number;
  startedAtIso: string;
  firstTokenAtMs?: number;
  lcRunId?: string;
  modelKey: string;
  modelLabel: string;
  actor: TraceActor;
  parentSpanId?: string;
}

interface PendingCallbackLlmCall {
  lcRunId: string;
  startedAtMs: number;
  startedAtIso: string;
  firstTokenAtMs?: number;
  actor: TraceActor;
  parentSpanId?: string;
  modelName: string;
  messages: BaseMessage[];
  handledByMiddleware: boolean;
}

interface ActiveToolCallMeta {
  spanId: string;
  seq: number;
  startedAtMs: number;
  startedAtIso: string;
  toolName: string;
  toolCallId: string;
  actor: TraceActor;
  parentSpanId?: string;
}

function serializeCompactJson(val: unknown): string {
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val ?? {});
  } catch {
    return String(val ?? "");
  }
}

function resolveMessageRole(msg: BaseMessage): string {
  const rec = msg as unknown as { getType?: () => string; _getType?: () => string; role?: string };
  const t = rec.getType?.() ?? rec._getType?.() ?? rec.role ?? "unknown";
  if (t === "human") return "user";
  if (t === "ai") return "assistant";
  if (t === "system") return "system";
  if (t === "tool") return "tool";
  return String(t);
}

function extractPromptMessages(
  messages: readonly BaseMessage[],
  maxPayloadChars: number
): { list: TracePromptMessage[]; truncated: boolean; originalBytes: number } {
  const perMsgBudget = Math.max(2048, Math.floor(maxPayloadChars / Math.max(4, Math.min(messages.length, 24))));
  let anyTruncated = false;
  let originalBytes = 0;

  const list: TracePromptMessage[] = messages.map((msg, index) => {
    const role = resolveMessageRole(msg);
    const rec = msg as unknown as {
      name?: string;
      tool_call_id?: string;
      tool_calls?: Array<{ id?: string; name: string; args: unknown }>;
    };
    const extracted = extractReasoningAndTextFromMessage(msg);
    const rawContent = extracted.textDelta || extractTextContent(msg.content);
    const rawReasoning = extracted.reasoningDelta || undefined;

    const cleanContent = sanitizeTraceText(rawContent, perMsgBudget);
    originalBytes += cleanContent.originalBytes;
    if (cleanContent.truncated) anyTruncated = true;

    let cleanReasoning: string | undefined;
    if (rawReasoning) {
      const r = sanitizeTraceText(rawReasoning, Math.max(1024, Math.floor(perMsgBudget / 2)));
      cleanReasoning = r.text;
      originalBytes += r.originalBytes;
      if (r.truncated) anyTruncated = true;
    }

    const toolCalls = Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0
      ? rec.tool_calls.map((tc) => {
          const safeArgs = sanitizeTraceText(
            serializeCompactJson(redactTraceObject(tc.args)),
            Math.max(1024, Math.floor(perMsgBudget / 2))
          );
          originalBytes += safeArgs.originalBytes;
          if (safeArgs.truncated) anyTruncated = true;
          return {
            ...(tc.id ? { id: tc.id } : {}),
            name: tc.name,
            args: safeArgs.text
          };
        })
      : undefined;

    return {
      index,
      role,
      ...(rec.name ? { name: rec.name } : {}),
      ...(rec.tool_call_id ? { toolCallId: rec.tool_call_id } : {}),
      content: cleanContent.text,
      ...(cleanReasoning ? { reasoning: cleanReasoning } : {}),
      ...(toolCalls ? { toolCalls } : {}),
      ...(cleanContent.truncated ? { truncated: true } : {})
    };
  });

  return { list, truncated: anyTruncated, originalBytes };
}

function extractToolDefsSummary(
  tools: readonly unknown[] | undefined
): TraceToolDefSummary[] {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  return tools.map((t) => {
    if (!t || typeof t !== "object") {
      return { name: String(t ?? "unknown") };
    }
    const rec = t as Record<string, unknown>;
    const fnRec =
      rec.type === "function" && rec.function && typeof rec.function === "object"
        ? (rec.function as Record<string, unknown>)
        : rec;
    const name = typeof fnRec.name === "string" ? fnRec.name : "tool";
    const desc =
      typeof fnRec.description === "string"
        ? sanitizeTracePreview(fnRec.description, 240)
        : undefined;
    let schemaPreview: string | undefined;
    const rawSchema = fnRec.schema ?? fnRec.parameters;
    if (rawSchema && typeof rawSchema === "object") {
      try {
        const keys =
          "shape" in rawSchema && rawSchema.shape && typeof rawSchema.shape === "object"
            ? Object.keys(rawSchema.shape as Record<string, unknown>)
            : "properties" in rawSchema &&
                rawSchema.properties &&
                typeof rawSchema.properties === "object"
              ? Object.keys(rawSchema.properties as Record<string, unknown>)
              : null;
        if (keys && keys.length > 0) {
          schemaPreview = `参数: ${keys.join(", ")}`;
        }
      } catch {
        schemaPreview = undefined;
      }
    }
    return {
      name,
      ...(desc ? { description: desc } : {}),
      ...(schemaPreview ? { schemaPreview } : {})
    };
  });
}

function estimateMessagesChars(systemText: string, messages: readonly BaseMessage[]): number {
  let chars = systemText.length;
  for (const m of messages) {
    const rec = m as unknown as {
      tool_calls?: Array<{ name?: string; args?: unknown }>;
    };
    chars += extractTextContent(m.content).length;
    if (Array.isArray(rec.tool_calls)) {
      for (const tc of rec.tool_calls) {
        chars += (tc.name?.length ?? 0) + serializeCompactJson(tc.args).length;
      }
    }
  }
  return chars;
}

/**
 * 单轮 Agent 任务全链路执行追踪器：
 * - 统一协调「轻量摘要（常驻）」与「深度追踪（开关开启）」双档数据采集；
 * - 结合最内层 `wrapModelCall` / `wrapToolCall` 与 LangChain `BaseCallbackHandler` 精确测量每次模型推理耗时、
 *   首字到达时间 TTFT、工具净耗时、人工审批等待时长，以及子智能体/自动压缩的内部模型调用；
 * - 持久化至独立 SQLite `trace_runs` / `trace_spans` 表，向前端推送轻量实时进度事件，并同步输出服务双通道日志。
 *
 * @author ding.shichen
 */
export class RunExecutionTracer {
  readonly runId: string;
  readonly sessionId: string;
  readonly traceLevel: TraceLevel;
  private readonly maxPayloadChars: number;
  private readonly maxStorageBytes: number;
  private readonly echoDetailToStdout: boolean;
  private readonly modelTarget: RunExecutionTracerOptions["modelTarget"];
  private readonly tracesRepo?: ITraceRepository;
  private readonly logger?: HarnessTraceLogger;
  private readonly emit: (event: HarnessEvent) => void;
  private readonly classifyToolCategory: (toolName: string) => ToolCategory;

  private readonly startedAtMs: number;
  private readonly startedAtIso: string;
  private waitDurationMs = 0;
  private llmCallCount = 0;
  private llmDurationMs = 0;
  private toolCallCount = 0;
  private toolDurationMs = 0;
  private seqCounter = 0;
  private llmStepCounter = 0;
  private status: TraceRunStatus = "running";
  private errorMessage?: string;
  private readonly userPromptPreview: string;
  private totalUsage: TokenUsageSummary;

  private readonly activeMiddlewareStack: ActiveMiddlewareModelCall[] = [];
  private readonly callbackLlmMap = new Map<string, PendingCallbackLlmCall>();
  private readonly activeTaskToolStack: Array<{ toolCallId: string; spanId: string }> = [];
  private readonly activeTaskSpansByToolCallId = new Map<string, string>();
  private readonly pendingApprovalWaits = new Map<string, number>();
  private activeInterrupt?: {
    interruptId: string;
    spanId: string;
    seq: number;
    kind: string;
    startedAtMs: number;
    startedAtIso: string;
  };
  private persistQueue: Promise<void> = Promise.resolve();
  private startedLogged = false;

  readonly callbackHandler: BaseCallbackHandler;

  constructor(options: RunExecutionTracerOptions) {
    this.runId = options.runId;
    this.sessionId = options.sessionId;
    this.traceLevel = options.traceLevel;
    this.maxPayloadChars = options.maxPayloadChars;
    this.maxStorageBytes = options.maxStorageBytes;
    this.echoDetailToStdout = options.echoDetailToStdout;
    this.modelTarget = options.modelTarget;
    this.tracesRepo = options.tracesRepo;
    this.logger = options.logger;
    this.emit = options.emit;
    this.classifyToolCategory = options.classifyToolCategory;
    this.startedAtMs = Date.now();
    this.startedAtIso = nowIso();
    this.userPromptPreview = sanitizeTracePreview(options.userPromptPreview, 240);
    this.totalUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      source: options.modelTarget.source,
      providerType: options.modelTarget.provider,
      modelId: options.modelTarget.modelId,
      modelKey: options.modelTarget.modelKey,
      modelLabel: options.modelTarget.modelLabel
    };

    const tracer = this;
    this.callbackHandler = BaseCallbackHandler.fromMethods({
      handleChatModelStart(
        llm: Serialized,
        messages: BaseMessage[][],
        lcRunId: string,
        _parentRunId?: string,
        _extraParams?: Record<string, unknown>,
        tags?: string[],
        metadata?: Record<string, unknown>
      ) {
        tracer.onCallbackLlmStart(llm, messages[0] ?? [], lcRunId, tags, metadata);
      },
      handleLLMStart(
        llm: Serialized,
        _prompts: string[],
        lcRunId: string,
        _parentRunId?: string,
        _extraParams?: Record<string, unknown>,
        tags?: string[],
        metadata?: Record<string, unknown>
      ) {
        tracer.onCallbackLlmStart(llm, [], lcRunId, tags, metadata);
      },
      handleLLMNewToken(token: string, _idx: unknown, lcRunId: string, _p?: string, _t?: string[], fields?: Record<string, unknown>) {
        tracer.onCallbackLlmToken(lcRunId, token, fields);
      },
      handleLLMEnd(output: LLMResult, lcRunId: string) {
        tracer.onCallbackLlmEnd(output, lcRunId);
      },
      handleLLMError(err: Error, lcRunId: string) {
        tracer.onCallbackLlmError(err, lcRunId);
      }
    });
  }

  start(): void {
    if (!this.startedLogged) {
      this.startedLogged = true;
      this.logger?.logRunStart(this.buildRunSummary(), this.modelTarget.modelKey);
    }
    const summary = this.buildRunSummary();
    this.enqueuePersistRun(summary);
    this.emit({ type: "trace.run.updated", run: summary });
  }

  markInterruptStarted(interruptId: string, kind: "approval" | "clarification" | "takeover", detailLabel?: string): void {
    this.status = "interrupted";
    const startedAtMs = Date.now();
    const startedAtIso = nowIso();
    const spanId = createId("spn");
    const seq = ++this.seqCounter;
    this.activeInterrupt = {
      interruptId,
      spanId,
      seq,
      kind,
      startedAtMs,
      startedAtIso
    };
    const span: TraceSpanSummary = {
      spanId,
      runId: this.runId,
      sessionId: this.sessionId,
      seq,
      kind: "interrupt",
      actor: "root",
      name: detailLabel ? `${kind}:${detailLabel}` : kind,
      startedAt: startedAtIso,
      durationMs: 0,
      status: "interrupted",
      hasFullPayload: false,
      payloadBytes: 0
    };
    this.enqueuePersistSpan(span, undefined);
    this.emit({ type: "trace.span.updated", span });
    const runSummary = this.buildRunSummary();
    this.enqueuePersistRun(runSummary);
    this.emit({ type: "trace.run.updated", run: runSummary });
  }

  markInterruptResolved(toolCallIdForApproval?: string): void {
    this.status = "running";
    if (!this.activeInterrupt) return;
    const nowMs = Date.now();
    const waitMs = Math.max(0, nowMs - this.activeInterrupt.startedAtMs);
    this.waitDurationMs += waitMs;
    if (toolCallIdForApproval) {
      this.pendingApprovalWaits.set(
        toolCallIdForApproval,
        (this.pendingApprovalWaits.get(toolCallIdForApproval) ?? 0) + waitMs
      );
    }
    const completedSpan: TraceSpanSummary = {
      spanId: this.activeInterrupt.spanId,
      runId: this.runId,
      sessionId: this.sessionId,
      seq: this.activeInterrupt.seq,
      kind: "interrupt",
      actor: "root",
      name: this.activeInterrupt.kind,
      startedAt: this.activeInterrupt.startedAtIso,
      completedAt: nowIso(),
      durationMs: waitMs,
      status: "ok",
      hasFullPayload: false,
      payloadBytes: 0
    };
    this.activeInterrupt = undefined;
    this.enqueuePersistSpan(completedSpan, undefined);
    this.emit({ type: "trace.span.updated", span: completedSpan });
    this.logger?.logSpanDone(completedSpan, null, this.traceLevel, this.echoDetailToStdout);
    const runSummary = this.buildRunSummary();
    this.enqueuePersistRun(runSummary);
    this.emit({ type: "trace.run.updated", run: runSummary });
  }

  /** 结束本轮追踪，补上总耗时和最终状态，并把尚未落库的记录刷完。 */
  async finish(
    finalStatus: Exclude<TraceRunStatus, "running">,
    options?: { errorMessage?: string; fallbackUsage?: TokenUsageSummary }
  ): Promise<TraceRunSummary> {
    this.status = finalStatus;
    if (options?.errorMessage) {
      this.errorMessage = sanitizeTracePreview(options.errorMessage, 320);
    }
    if (options?.fallbackUsage && this.totalUsage.totalTokens === 0) {
      this.totalUsage = { ...options.fallbackUsage };
    }
    const nowMs = Date.now();
    const totalDurationMs = Math.max(1, nowMs - this.startedAtMs);
    const activeDurationMs = Math.max(0, totalDurationMs - this.waitDurationMs);
    const summary: TraceRunSummary = {
      ...this.buildRunSummary(),
      completedAt: nowIso(),
      totalDurationMs,
      activeDurationMs
    };
    this.enqueuePersistRun(summary);
    this.emit({ type: "trace.run.updated", run: summary });
    if (finalStatus !== "interrupted") {
      this.logger?.logRunDone(summary);
    }
    await this.flush();
    return summary;
  }

  /** 等待追踪记录和日志都写完，查询详情前先调用它。 */
  async flush(): Promise<void> {
    await Promise.all([this.persistQueue, this.logger?.flush() ?? Promise.resolve()]);
  }

  getNextLlmStepHint(): number {
    return this.llmStepCounter + 1;
  }

  /** 包住一次模型调用，记录耗时、首字时间和最终看到的提示词。 */
  async traceModelCall(
    request: {
      systemPrompt?: string;
      systemMessage?: { content: unknown };
      messages: BaseMessage[];
      tools?: unknown[];
    },
    invoke: () => Promise<AIMessage>
  ): Promise<AIMessage> {
    const seq = ++this.seqCounter;
    const stepIndex = ++this.llmStepCounter;
    const spanId = createId("spn");
    const startedAtMs = Date.now();
    const startedAtIso = nowIso();
    const actor: TraceActor = "root";

    const systemPromptRaw =
      (request.systemMessage ? extractTextContent(request.systemMessage.content as never) : "") ||
      request.systemPrompt ||
      "";
    const messages = Array.isArray(request.messages) ? request.messages : [];
    const tools = Array.isArray(request.tools) ? request.tools : [];
    const inputCharsEstimate = estimateMessagesChars(systemPromptRaw, messages);

    const activeEntry: ActiveMiddlewareModelCall = {
      spanId,
      seq,
      stepIndex,
      startedAtMs,
      startedAtIso,
      modelKey: this.modelTarget.modelKey,
      modelLabel: this.modelTarget.modelLabel,
      actor
    };
    this.activeMiddlewareStack.push(activeEntry);

    const initialSpan: TraceSpanSummary = {
      spanId,
      runId: this.runId,
      sessionId: this.sessionId,
      seq,
      kind: "llm",
      actor,
      name: this.modelTarget.modelLabel || this.modelTarget.modelKey,
      stepIndex,
      startedAt: startedAtIso,
      durationMs: 0,
      status: "running",
      hasFullPayload: false,
      payloadBytes: 0,
      llmMeta: {
        provider: this.modelTarget.provider,
        modelKey: this.modelTarget.modelKey,
        modelLabel: this.modelTarget.modelLabel,
        messageCount: messages.length,
        toolDefCount: tools.length,
        inputCharsEstimate,
        systemPromptChars: systemPromptRaw.length,
        toolCallNames: []
      }
    };
    this.enqueuePersistSpan(initialSpan, undefined);
    this.emit({ type: "trace.span.updated", span: initialSpan });

    try {
      const response = await invoke();
      const completedAtMs = Date.now();
      const durationMs = Math.max(1, completedAtMs - startedAtMs);
      const ttftMs =
        activeEntry.firstTokenAtMs !== undefined
          ? Math.max(0, activeEntry.firstTokenAtMs - startedAtMs)
          : undefined;

      const rawCounts = extractTokenUsageFromMessage(response);
      const stepUsage: TokenUsageSummary | undefined = rawCounts
        ? {
            ...rawCounts,
            source: this.modelTarget.source,
            providerType: this.modelTarget.provider,
            modelId: this.modelTarget.modelId,
            modelKey: this.modelTarget.modelKey,
            modelLabel: this.modelTarget.modelLabel
          }
        : undefined;
      if (stepUsage) {
        this.accumulateUsage(stepUsage);
      }

      const extracted = extractReasoningAndTextFromMessage(response);
      const respText = extracted.textDelta || extractTextContent(response.content);
      const respReasoning = extracted.reasoningDelta || "";
      const respToolCalls = Array.isArray((response as unknown as { tool_calls?: unknown[] }).tool_calls)
        ? ((response as unknown as {
            tool_calls: Array<{ id?: string; name: string; args: unknown }>;
          }).tool_calls)
        : [];
      const toolCallNames = respToolCalls.map((tc) => tc.name).filter(Boolean);

      this.llmCallCount += 1;
      this.llmDurationMs += durationMs;

      let payload: TraceSpanPayload | null = null;
      let payloadBytes = 0;
      if (this.traceLevel === "full") {
        const cleanSys = sanitizeTraceText(systemPromptRaw, this.maxPayloadChars);
        const promptMsgs = extractPromptMessages(messages, this.maxPayloadChars);
        const cleanRespText = sanitizeTraceText(respText, this.maxPayloadChars);
        const cleanRespReasoning = respReasoning
          ? sanitizeTraceText(respReasoning, this.maxPayloadChars)
          : undefined;
        const cleanRespTools = respToolCalls.map((tc) => {
          const cleanArgs = sanitizeTraceText(
            serializeCompactJson(redactTraceObject(tc.args)),
            Math.max(4096, Math.floor(this.maxPayloadChars / 4))
          );
          return {
            ...(tc.id ? { id: tc.id } : {}),
            name: tc.name,
            args: cleanArgs.text
          };
        });
        payload = {
          kind: "llm",
          ...(cleanSys.text ? { systemPrompt: cleanSys.text } : {}),
          messages: promptMsgs.list,
          tools: extractToolDefsSummary(tools),
          ...(cleanRespText.text ? { responseText: cleanRespText.text } : {}),
          ...(cleanRespReasoning?.text ? { responseReasoning: cleanRespReasoning.text } : {}),
          ...(cleanRespTools.length > 0 ? { responseToolCalls: cleanRespTools } : {}),
          truncated:
            cleanSys.truncated ||
            promptMsgs.truncated ||
            cleanRespText.truncated ||
            Boolean(cleanRespReasoning?.truncated),
          originalBytes:
            cleanSys.originalBytes +
            promptMsgs.originalBytes +
            cleanRespText.originalBytes +
            (cleanRespReasoning?.originalBytes ?? 0)
        };
        payloadBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
      }

      const completedSpan: TraceSpanSummary = {
        ...initialSpan,
        completedAt: nowIso(),
        durationMs,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        status: "ok",
        hasFullPayload: Boolean(payload),
        payloadBytes,
        llmMeta: {
          ...initialSpan.llmMeta!,
          ...(stepUsage ? { usage: stepUsage } : {}),
          ...(respText ? { textPreview: sanitizeTracePreview(respText, 300) } : {}),
          ...(respReasoning
            ? { reasoningPreview: sanitizeTracePreview(respReasoning, 240) }
            : {}),
          toolCallNames
        }
      };

      this.enqueuePersistSpan(completedSpan, payload);
      this.emit({ type: "trace.span.updated", span: completedSpan });
      this.logger?.logSpanDone(completedSpan, payload, this.traceLevel, this.echoDetailToStdout);
      const runSummary = this.buildRunSummary();
      this.enqueuePersistRun(runSummary);
      this.emit({ type: "trace.run.updated", run: runSummary });
      return response;
    } catch (err) {
      const durationMs = Math.max(1, Date.now() - startedAtMs);
      const errMsg = sanitizeTracePreview(err instanceof Error ? err.message : String(err), 320);
      this.llmCallCount += 1;
      this.llmDurationMs += durationMs;

      let payload: TraceSpanPayload | null = null;
      let payloadBytes = 0;
      if (this.traceLevel === "full") {
        const cleanSys = sanitizeTraceText(systemPromptRaw, this.maxPayloadChars);
        const promptMsgs = extractPromptMessages(messages, this.maxPayloadChars);
        payload = {
          kind: "llm",
          ...(cleanSys.text ? { systemPrompt: cleanSys.text } : {}),
          messages: promptMsgs.list,
          tools: extractToolDefsSummary(tools),
          truncated: cleanSys.truncated || promptMsgs.truncated,
          originalBytes: cleanSys.originalBytes + promptMsgs.originalBytes
        };
        payloadBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
      }

      const errorSpan: TraceSpanSummary = {
        ...initialSpan,
        completedAt: nowIso(),
        durationMs,
        status: "error",
        hasFullPayload: Boolean(payload),
        payloadBytes,
        llmMeta: {
          ...initialSpan.llmMeta!,
          errorMessage: errMsg
        }
      };
      this.enqueuePersistSpan(errorSpan, payload);
      this.emit({ type: "trace.span.updated", span: errorSpan });
      this.logger?.logSpanDone(errorSpan, payload, this.traceLevel, this.echoDetailToStdout);
      const runSummary = this.buildRunSummary();
      this.enqueuePersistRun(runSummary);
      this.emit({ type: "trace.run.updated", run: runSummary });
      throw err;
    } finally {
      const idx = this.activeMiddlewareStack.lastIndexOf(activeEntry);
      if (idx >= 0) {
        this.activeMiddlewareStack.splice(idx, 1);
      }
      if (activeEntry.lcRunId) {
        this.callbackLlmMap.delete(activeEntry.lcRunId);
      }
    }
  }

  async traceToolCall<T extends ToolMessage | unknown>(
    toolCall: { id?: string; name: string; args: unknown },
    invoke: () => Promise<T>
  ): Promise<T> {
    const seq = ++this.seqCounter;
    const spanId = createId("spn");
    const startedAtMs = Date.now();
    const startedAtIso = nowIso();
    const toolCallId = toolCall.id ?? createId("tc");
    const toolName = toolCall.name || "tool";
    // ExecutionTracerMiddleware 挂载在主代理中间件链上，进入此处的所有工具（含同一轮并行发起的多个 task 与兄弟工具）均为 root 调用
    const actor: TraceActor = "root";

    if (toolName === "task") {
      this.activeTaskSpansByToolCallId.set(toolCallId, spanId);
      this.activeTaskToolStack.push({ toolCallId, spanId });
    }

    const sanitizedArgsObj = redactTraceObject(toolCall.args ?? {});
    const argsRawText = serializeCompactJson(sanitizedArgsObj);
    const argsBytes = Buffer.byteLength(argsRawText, "utf8");
    const argsPreview = sanitizeTracePreview(argsRawText, 300);

    const activeMeta: ActiveToolCallMeta = {
      spanId,
      seq,
      startedAtMs,
      startedAtIso,
      toolName,
      toolCallId,
      actor
    };

    const initialSpan: TraceSpanSummary = {
      spanId,
      runId: this.runId,
      sessionId: this.sessionId,
      ...(activeMeta.parentSpanId ? { parentSpanId: activeMeta.parentSpanId } : {}),
      seq,
      kind: "tool",
      actor,
      name: toolName,
      startedAt: startedAtIso,
      durationMs: 0,
      status: "running",
      hasFullPayload: false,
      payloadBytes: 0,
      toolMeta: {
        toolCallId,
        category: this.classifyToolCategory(toolName),
        argsBytes,
        resultBytes: 0,
        argsPreview,
        isError: false,
        truncated: false
      }
    };
    this.enqueuePersistSpan(initialSpan, undefined);
    this.emit({ type: "trace.span.updated", span: initialSpan });

    try {
      const res = await invoke();
      const durationMs = Math.max(1, Date.now() - startedAtMs);
      const approvalWaitMs = this.pendingApprovalWaits.get(toolCallId);
      if (approvalWaitMs !== undefined) {
        this.pendingApprovalWaits.delete(toolCallId);
      }

      const isToolMessage =
        Boolean(res) &&
        typeof res === "object" &&
        ("content" in (res as Record<string, unknown>) || "status" in (res as Record<string, unknown>));
      const toolMsg = isToolMessage ? (res as ToolMessage) : null;
      const resultTextRaw = toolMsg
        ? extractTextContent(toolMsg.content)
        : serializeCompactJson(res);
      const isError = toolMsg?.status === "error";
      const resultBytes = Buffer.byteLength(resultTextRaw, "utf8");
      const resultPreview = sanitizeTracePreview(resultTextRaw, 500);

      this.toolCallCount += 1;
      this.toolDurationMs += durationMs;

      let payload: TraceSpanPayload | null = null;
      let payloadBytes = 0;
      let payloadTruncated = false;
      if (this.traceLevel === "full") {
        const cleanArgs = sanitizeTraceText(argsRawText, this.maxPayloadChars);
        const cleanResult = sanitizeTraceText(resultTextRaw, this.maxPayloadChars);
        payloadTruncated = cleanArgs.truncated || cleanResult.truncated;
        payload = {
          kind: "tool",
          args: cleanArgs.text,
          result: cleanResult.text,
          truncated: payloadTruncated,
          originalBytes: cleanArgs.originalBytes + cleanResult.originalBytes
        };
        payloadBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
      }

      const completedSpan: TraceSpanSummary = {
        ...initialSpan,
        completedAt: nowIso(),
        durationMs,
        ...(approvalWaitMs !== undefined ? { approvalWaitMs } : {}),
        status: isError ? "error" : "ok",
        hasFullPayload: Boolean(payload),
        payloadBytes,
        toolMeta: {
          ...initialSpan.toolMeta!,
          resultBytes,
          resultPreview,
          isError,
          truncated: payloadTruncated
        }
      };

      this.enqueuePersistSpan(completedSpan, payload);
      this.emit({ type: "trace.span.updated", span: completedSpan });
      this.logger?.logSpanDone(completedSpan, payload, this.traceLevel, this.echoDetailToStdout);
      const runSummary = this.buildRunSummary();
      this.enqueuePersistRun(runSummary);
      this.emit({ type: "trace.run.updated", run: runSummary });
      return res;
    } catch (err) {
      const durationMs = Math.max(1, Date.now() - startedAtMs);
      const errMsg = err instanceof Error ? err.message : String(err);
      const resultBytes = Buffer.byteLength(errMsg, "utf8");
      this.toolCallCount += 1;
      this.toolDurationMs += durationMs;

      let payload: TraceSpanPayload | null = null;
      let payloadBytes = 0;
      if (this.traceLevel === "full") {
        const cleanArgs = sanitizeTraceText(argsRawText, this.maxPayloadChars);
        const cleanResult = sanitizeTraceText(errMsg, this.maxPayloadChars);
        payload = {
          kind: "tool",
          args: cleanArgs.text,
          result: cleanResult.text,
          truncated: cleanArgs.truncated || cleanResult.truncated,
          originalBytes: cleanArgs.originalBytes + cleanResult.originalBytes
        };
        payloadBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
      }

      const errorSpan: TraceSpanSummary = {
        ...initialSpan,
        completedAt: nowIso(),
        durationMs,
        status: "error",
        hasFullPayload: Boolean(payload),
        payloadBytes,
        toolMeta: {
          ...initialSpan.toolMeta!,
          resultBytes,
          resultPreview: sanitizeTracePreview(errMsg, 500),
          isError: true,
          truncated: false
        }
      };
      this.enqueuePersistSpan(errorSpan, payload);
      this.emit({ type: "trace.span.updated", span: errorSpan });
      this.logger?.logSpanDone(errorSpan, payload, this.traceLevel, this.echoDetailToStdout);
      const runSummary = this.buildRunSummary();
      this.enqueuePersistRun(runSummary);
      this.emit({ type: "trace.run.updated", run: runSummary });
      throw err;
    } finally {
      if (toolName === "task") {
        if (this.activeTaskSpansByToolCallId.get(toolCallId) === spanId) {
          this.activeTaskSpansByToolCallId.delete(toolCallId);
        }
        const idx = this.activeTaskToolStack.findIndex((item) => item.spanId === spanId);
        if (idx >= 0) {
          this.activeTaskToolStack.splice(idx, 1);
        }
      }
    }
  }

  /** 收到模型回调开始事件，区分主代理、子代理和已经被中间件接管的调用。 */
  private onCallbackLlmStart(
    llm: Serialized,
    messages: BaseMessage[],
    lcRunId: string,
    tags?: string[],
    metadata?: Record<string, unknown>
  ): void {
    if (
      metadata?.lc_source === AUTO_PERMISSION_CLASSIFIER_LC_SOURCE ||
      tags?.includes(AUTO_PERMISSION_CLASSIFIER_TAG)
    ) {
      return;
    }
    const ns = typeof metadata?.langgraph_checkpoint_ns === "string" ? metadata.langgraph_checkpoint_ns : "";
    const subagentToolCallId =
      typeof metadata?.lc_subagent_tool_call_id === "string" &&
      metadata.lc_subagent_tool_call_id.trim().length > 0
        ? metadata.lc_subagent_tool_call_id.trim()
        : undefined;
    const isSubagentMeta = Boolean(subagentToolCallId || ns.includes("tools:"));

    const unboundMiddleware = !isSubagentMeta
      ? [...this.activeMiddlewareStack].reverse().find((entry) => !entry.lcRunId)
      : undefined;

    if (unboundMiddleware) {
      unboundMiddleware.lcRunId = lcRunId;
      this.callbackLlmMap.set(lcRunId, {
        lcRunId,
        startedAtMs: unboundMiddleware.startedAtMs,
        startedAtIso: unboundMiddleware.startedAtIso,
        actor: unboundMiddleware.actor,
        parentSpanId: unboundMiddleware.parentSpanId,
        modelName: unboundMiddleware.modelKey,
        messages,
        handledByMiddleware: true
      });
      return;
    }

    const isExplicitCompaction =
      tags?.some((t) => /summariz|compact/i.test(t)) ||
      metadata?.lc_source === "summarization";
    const matchedParentSpanId =
      (subagentToolCallId ? this.activeTaskSpansByToolCallId.get(subagentToolCallId) : undefined) ??
      (!isExplicitCompaction && (ns.includes("tools:") || this.activeTaskToolStack.length > 0)
        ? this.activeTaskToolStack[this.activeTaskToolStack.length - 1]?.spanId
        : undefined);
    const isSubagentCall =
      !isExplicitCompaction &&
      Boolean(subagentToolCallId || matchedParentSpanId || ns.includes("tools:"));
    const isCompaction =
      isExplicitCompaction ||
      (!isSubagentCall && this.activeTaskToolStack.length === 0 && !ns.includes("tools:"));
    const actor: TraceActor = isSubagentCall ? "subagent" : isCompaction ? "compaction" : "root";
    const modelName =
      Array.isArray(llm?.id) && llm.id.length > 0
        ? String(llm.id[llm.id.length - 1])
        : this.modelTarget.modelKey;

    this.callbackLlmMap.set(lcRunId, {
      lcRunId,
      startedAtMs: Date.now(),
      startedAtIso: nowIso(),
      actor,
      parentSpanId: isSubagentCall ? matchedParentSpanId : undefined,
      modelName,
      messages,
      handledByMiddleware: false
    });
  }

  /** 记下这条模型流第一次吐出内容的时间，用来算首字延迟。 */
  private onCallbackLlmToken(
    lcRunId: string,
    token: string,
    fields?: Record<string, unknown>
  ): void {
    const hasContent = Boolean(token) || Boolean(fields?.chunk);
    if (!hasContent) return;

    const mwEntry = this.activeMiddlewareStack.find((e) => e.lcRunId === lcRunId);
    if (mwEntry && mwEntry.firstTokenAtMs === undefined) {
      mwEntry.firstTokenAtMs = Date.now();
    }
    const cbEntry = this.callbackLlmMap.get(lcRunId);
    if (cbEntry && cbEntry.firstTokenAtMs === undefined) {
      cbEntry.firstTokenAtMs = Date.now();
    }
  }

  /** 收尾一次未被中间件直接追踪的模型调用，避免子代理调用漏记。 */
  private onCallbackLlmEnd(output: LLMResult, lcRunId: string): void {
    const entry = this.callbackLlmMap.get(lcRunId);
    if (!entry) return;
    this.callbackLlmMap.delete(lcRunId);
    if (entry.handledByMiddleware) return;

    const durationMs = Math.max(1, Date.now() - entry.startedAtMs);
    const ttftMs =
      entry.firstTokenAtMs !== undefined
        ? Math.max(0, entry.firstTokenAtMs - entry.startedAtMs)
        : undefined;
    const seq = ++this.seqCounter;
    const stepIndex = ++this.llmStepCounter;
    const spanId = createId("spn");

    const firstGen = output.generations?.[0]?.[0] as
      | { text?: string; message?: AIMessage }
      | undefined;
    const aiMsg = firstGen?.message;
    const rawCounts = aiMsg ? extractTokenUsageFromMessage(aiMsg) : null;
    const stepUsage: TokenUsageSummary | undefined = rawCounts
      ? {
          ...rawCounts,
          source: this.modelTarget.source,
          providerType: this.modelTarget.provider,
          modelId: this.modelTarget.modelId,
          modelKey: this.modelTarget.modelKey,
          modelLabel: this.modelTarget.modelLabel
        }
      : undefined;
    if (stepUsage) {
      this.accumulateUsage(stepUsage);
    }

    const extracted = aiMsg ? extractReasoningAndTextFromMessage(aiMsg) : null;
    const respText = extracted?.textDelta || (aiMsg ? extractTextContent(aiMsg.content) : (firstGen?.text ?? ""));
    const respReasoning = extracted?.reasoningDelta || "";
    const respToolCalls = Array.isArray(
      (aiMsg as unknown as { tool_calls?: unknown[] } | undefined)?.tool_calls
    )
      ? ((aiMsg as unknown as {
          tool_calls: Array<{ id?: string; name: string; args: unknown }>;
        }).tool_calls)
      : [];
    const toolCallNames = respToolCalls.map((tc) => tc.name).filter(Boolean);
    const systemPromptChars = entry.messages.reduce(
      (acc, msg) =>
        resolveMessageRole(msg) === "system" ? acc + extractTextContent(msg.content).length : acc,
      0
    );
    const inputCharsEstimate = estimateMessagesChars("", entry.messages);

    this.llmCallCount += 1;
    this.llmDurationMs += durationMs;

    let payload: TraceSpanPayload | null = null;
    let payloadBytes = 0;
    if (this.traceLevel === "full") {
      const promptMsgs = extractPromptMessages(entry.messages, this.maxPayloadChars);
      const cleanResp = sanitizeTraceText(respText, this.maxPayloadChars);
      const cleanRespReasoning = respReasoning
        ? sanitizeTraceText(respReasoning, this.maxPayloadChars)
        : undefined;
      const cleanRespTools = respToolCalls.map((tc) => {
        const cleanArgs = sanitizeTraceText(
          serializeCompactJson(redactTraceObject(tc.args)),
          Math.max(4096, Math.floor(this.maxPayloadChars / 4))
        );
        return {
          ...(tc.id ? { id: tc.id } : {}),
          name: tc.name,
          args: cleanArgs.text
        };
      });
      payload = {
        kind: "llm",
        messages: promptMsgs.list,
        tools: [],
        ...(cleanResp.text ? { responseText: cleanResp.text } : {}),
        ...(cleanRespReasoning?.text ? { responseReasoning: cleanRespReasoning.text } : {}),
        ...(cleanRespTools.length > 0 ? { responseToolCalls: cleanRespTools } : {}),
        truncated:
          promptMsgs.truncated || cleanResp.truncated || Boolean(cleanRespReasoning?.truncated),
        originalBytes:
          promptMsgs.originalBytes +
          cleanResp.originalBytes +
          (cleanRespReasoning?.originalBytes ?? 0)
      };
      payloadBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    }

    const span: TraceSpanSummary = {
      spanId,
      runId: this.runId,
      sessionId: this.sessionId,
      ...(entry.parentSpanId ? { parentSpanId: entry.parentSpanId } : {}),
      seq,
      kind: "llm",
      actor: entry.actor,
      name:
        entry.actor === "compaction"
          ? `${this.modelTarget.modelLabel || this.modelTarget.modelKey} (摘要压缩)`
          : this.modelTarget.modelLabel || entry.modelName,
      stepIndex,
      startedAt: entry.startedAtIso,
      completedAt: nowIso(),
      durationMs,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      status: "ok",
      hasFullPayload: Boolean(payload),
      payloadBytes,
      llmMeta: {
        provider: this.modelTarget.provider,
        modelKey: this.modelTarget.modelKey,
        modelLabel: this.modelTarget.modelLabel,
        messageCount: entry.messages.length,
        toolDefCount: 0,
        inputCharsEstimate,
        systemPromptChars,
        ...(stepUsage ? { usage: stepUsage } : {}),
        ...(respText ? { textPreview: sanitizeTracePreview(respText, 300) } : {}),
        ...(respReasoning
          ? { reasoningPreview: sanitizeTracePreview(respReasoning, 240) }
          : {}),
        toolCallNames
      }
    };

    this.enqueuePersistSpan(span, payload);
    this.emit({ type: "trace.span.updated", span });
    this.logger?.logSpanDone(span, payload, this.traceLevel, this.echoDetailToStdout);
    const runSummary = this.buildRunSummary();
    this.enqueuePersistRun(runSummary);
    this.emit({ type: "trace.run.updated", run: runSummary });
  }

  /** 把回调层看到的模型失败记成错误步骤，已由中间件处理的不重复记。 */
  private onCallbackLlmError(err: Error, lcRunId: string): void {
    const entry = this.callbackLlmMap.get(lcRunId);
    if (!entry) return;
    this.callbackLlmMap.delete(lcRunId);
    if (entry.handledByMiddleware) return;

    const durationMs = Math.max(1, Date.now() - entry.startedAtMs);
    const seq = ++this.seqCounter;
    const stepIndex = ++this.llmStepCounter;
    const spanId = createId("spn");
    this.llmCallCount += 1;
    this.llmDurationMs += durationMs;

    const systemPromptChars = entry.messages.reduce(
      (acc, msg) =>
        resolveMessageRole(msg) === "system" ? acc + extractTextContent(msg.content).length : acc,
      0
    );
    const span: TraceSpanSummary = {
      spanId,
      runId: this.runId,
      sessionId: this.sessionId,
      ...(entry.parentSpanId ? { parentSpanId: entry.parentSpanId } : {}),
      seq,
      kind: "llm",
      actor: entry.actor,
      name: this.modelTarget.modelLabel || entry.modelName,
      stepIndex,
      startedAt: entry.startedAtIso,
      completedAt: nowIso(),
      durationMs,
      status: "error",
      hasFullPayload: false,
      payloadBytes: 0,
      llmMeta: {
        provider: this.modelTarget.provider,
        modelKey: this.modelTarget.modelKey,
        modelLabel: this.modelTarget.modelLabel,
        messageCount: entry.messages.length,
        toolDefCount: 0,
        inputCharsEstimate: estimateMessagesChars("", entry.messages),
        systemPromptChars,
        toolCallNames: [],
        errorMessage: sanitizeTracePreview(err.message, 240)
      }
    };
    this.enqueuePersistSpan(span, null);
    this.emit({ type: "trace.span.updated", span });
    this.logger?.logSpanDone(span, null, this.traceLevel, this.echoDetailToStdout);
    const runSummary = this.buildRunSummary();
    this.enqueuePersistRun(runSummary);
    this.emit({ type: "trace.run.updated", run: runSummary });
  }

  /** 把单次模型返回的用量累加到本轮汇总。 */
  private accumulateUsage(stepUsage: TokenUsageSummary): void {
    this.totalUsage = {
      ...this.totalUsage,
      inputTokens: this.totalUsage.inputTokens + stepUsage.inputTokens,
      outputTokens: this.totalUsage.outputTokens + stepUsage.outputTokens,
      cachedInputTokens: this.totalUsage.cachedInputTokens + stepUsage.cachedInputTokens,
      reasoningTokens: this.totalUsage.reasoningTokens + stepUsage.reasoningTokens,
      totalTokens:
        this.totalUsage.totalTokens +
        (stepUsage.totalTokens > 0
          ? stepUsage.totalTokens
          : stepUsage.inputTokens + stepUsage.outputTokens)
    };
  }

  /** 用当前计数生成一份可随时推送的运行摘要，结束前也会反复更新它。 */
  private buildRunSummary(): TraceRunSummary {
    const totalDurationMs = Math.max(0, Date.now() - this.startedAtMs);
    const activeDurationMs = Math.max(0, totalDurationMs - this.waitDurationMs);
    return {
      runId: this.runId,
      sessionId: this.sessionId,
      traceLevel: this.traceLevel,
      status: this.status,
      userPromptPreview: this.userPromptPreview,
      startedAt: this.startedAtIso,
      totalDurationMs,
      activeDurationMs,
      waitDurationMs: this.waitDurationMs,
      llmCallCount: this.llmCallCount,
      llmDurationMs: this.llmDurationMs,
      toolCallCount: this.toolCallCount,
      toolDurationMs: this.toolDurationMs,
      ...(this.totalUsage.totalTokens > 0 ? { usage: this.totalUsage } : {}),
      payloadBytes: 0,
      ...(this.errorMessage ? { errorMessage: this.errorMessage } : {})
    };
  }

  /** 把运行摘要按顺序写入存储，失败不影响正在进行的代理回合。 */
  private enqueuePersistRun(run: TraceRunSummary): void {
    if (!this.tracesRepo) return;
    const repo = this.tracesRepo;
    this.persistQueue = this.persistQueue
      .then(() => repo.upsertRun(run))
      .catch(() => {});
  }

  /** 把单个步骤和可选的完整载荷排队写入，并受存储上限约束。 */
  private enqueuePersistSpan(
    span: TraceSpanSummary,
    payload: TraceSpanPayload | null | undefined
  ): void {
    if (!this.tracesRepo) return;
    const repo = this.tracesRepo;
    const maxStorageBytes = this.maxStorageBytes;
    this.persistQueue = this.persistQueue
      .then(() => repo.upsertSpan(span, payload, { maxStorageBytes }))
      .catch(() => {});
  }
}

/**
 * 创建挂载在中间件栈最内层的执行追踪中间件，通过 `getTracer()` 动态绑定当前轮次的 `RunExecutionTracer`，
 * 在模型最终调用前捕获经过全部前序中间件加工后的完整提示词、工具列表与每次推理/工具调用耗时。
 *
 * @author ding.shichen
 */
export function createExecutionTracerMiddleware(
  getTracer: () => RunExecutionTracer | undefined
) {
  return createMiddleware({
    name: "ExecutionTracerMiddleware",
    wrapModelCall: async (request, handler) => {
      const tracer = getTracer();
      if (!tracer) {
        return handler(request);
      }
      return tracer.traceModelCall(
        {
          systemPrompt: request.systemPrompt,
          systemMessage: request.systemMessage,
          messages: request.messages,
          tools: request.tools
        },
        () => Promise.resolve(handler(request))
      );
    },
    wrapToolCall: async (request, handler) => {
      const tracer = getTracer();
      if (!tracer) {
        return handler(request);
      }
      return tracer.traceToolCall(
        {
          id: request.toolCall.id,
          name: request.toolCall.name,
          args: request.toolCall.args
        },
        () => Promise.resolve(handler(request))
      );
    }
  });
}
