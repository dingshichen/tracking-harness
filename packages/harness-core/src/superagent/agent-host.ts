import crypto from "node:crypto";
import path from "node:path";
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { anthropicPromptCachingMiddleware, createAgent } from "langchain";
import {
  buildCloudGitHubMcpServerConfig,
  CLOUD_ONE_CLICK_GITHUB_ID,
  CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID,
  classifyLibraryCategoryFromPath,
  inferMimeTypeFromFilename,
  isExcludedLibraryFilePath,
  normalizeLibraryFilePath,
  type ArtifactDeliveryRole,
  type ArtifactRecord,
  type BotSandboxBackgroundJob,
  type BotSandboxTraceEvent,
  type IBrowserDriver,
  type IHarnessDriver,
  type IShellDriver,
  type ManagedRuntimeContext,
  type McpServerConfig,
  type ReasoningEffort
} from "@tracking-harness/protocol";
import {
  sanitizeShortName,
  type SandboxRouterConnectionHint,
  type SandboxRouterDeliverRequest,
  type SandboxRouterStopRequest,
  type SandboxWorkerDeliverRequest,
  type SandboxWorkerLaunchRequest,
  type SandboxWorkerStopRequest,
  type SandboxWorkerTakeoverResolveRequest,
  type SuperagentCallbackConfig
} from "@tracking-harness/superagent-core";
import type { TakeoverInterruptPayload } from "../middleware/browser-takeover.js";
import { createAutoCompactionMiddleware } from "../middleware/context-compaction.js";
import { createAnthropicCacheBreakpointMiddleware } from "../middleware/prompt-caching.js";
import { createSteeringMiddleware, SteeringMailbox } from "../middleware/steering.js";
import { isRetryableTransientModelError } from "../models/provider-factory.js";
import {
  createAutoRefreshingTokenResolver,
  type GatewayTokenResolver
} from "../utils/gateway-token.js";
import { extractTextContent } from "../utils/tokens.js";
import {
  SuperagentBackgroundJobManager,
  type BackgroundJobCompletion
} from "./background-jobs.js";
import {
  createHttpSuperagentCallbackClient,
  type SuperagentCallbackClient
} from "./callback-client.js";
import { buildRouterSystemPrompt, buildWorkerSystemPrompt } from "./prompts.js";
import { createRouterTools, createWorkerTools } from "./tools.js";

/**
 * 沙箱侧 Super-agent 双层会话宿主：
 * - 管理常驻全局 Router 会话（无执行工具，steer 邮箱自动批处理积压候选卡）；
 * - 管理上下文隔离的 Worker 会话（完整 Deep Agents 装配 + 异步 bg_start/bg_stop 后台任务）；
 * - 按会话独立保存 ManagedRuntimeContext，彻底消除共享沙箱内跨用户 llmToken / 模型目录串号。
 * @author ding.shichen
 */

const BACKGROUND_SETTLE_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_DIAGNOSTIC_TRACE_EVENTS = 200;

/**
 * 对沙箱诊断日志与异常摘要做敏感凭证脱敏与长度截断，严禁泄露 Token / API Key。
 * @author ding.shichen
 */
function sanitizeDiagnosticText(raw: string | undefined, maxLen = 600): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,})\b/g, "[REDACTED]")
    .replace(/(token|api[_-]?key|secret|password)\s*[:=]\s*["']?[^\s"',;}]+/gi, "$1=[REDACTED]")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

/** Worker 写完文件后回报的位置、大小，以及它是过程稿还是最终交付物。 */
export interface WorkerFileWrittenInfo {
  path: string;
  sizeBytes: number;
  deliveryRole: ArtifactDeliveryRole;
  deliverableId?: string;
  title?: string;
}

/** 为单个工单装配隔离 Worker 时需要的目录、模型、工具和回调。 */
export interface BuildWorkerAgentInput {
  sessionId: string;
  workDirPath: string;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  systemPrompt: string;
  extraTools: StructuredToolInterface[];
  steeringMiddleware: unknown;
  managedContext?: ManagedRuntimeContext;
  resolveGatewayToken?: GatewayTokenResolver;
  connections?: McpServerConfig[];
  onArtifactEmitted: (artifact: ArtifactRecord) => void;
  onFileWritten?: (info: WorkerFileWrittenInfo) => void;
  browserDriver?: IBrowserDriver;
  onBrowserTakeover?: (payload: TakeoverInterruptPayload) => Promise<unknown>;
  callSource: "interactive" | "routine";
  runId: string;
}

/** 已装好的 Worker 代理，调用结束后用 `cleanup` 释放 MCP 和临时代理。 */
export interface BuiltWorkerAgent {
  invoke(input: { messages: BaseMessage[] }, config?: Record<string, unknown>): Promise<unknown>;
  cleanup?: () => Promise<void>;
}

/** 宿主运行 Bot 所需的驱动、模型装配、回调和忙碌状态通知。 */
export interface SuperagentAgentHostDeps {
  driver: IHarnessDriver;
  mailbox: SteeringMailbox;
  callbackClient?: SuperagentCallbackClient;
  resolveModelForSession: (input: {
    sessionId: string;
    modelId?: string;
    reasoningEffort?: ReasoningEffort;
    managedContext?: ManagedRuntimeContext;
    resolveGatewayToken?: GatewayTokenResolver;
    callSource: "interactive" | "routine";
    runId: string;
  }) => Promise<{ model: BaseChatModel; contextWindowTokens: number }>;
  buildWorkerAgent: (input: BuildWorkerAgentInput) => Promise<BuiltWorkerAgent>;
  prepareWorkerShellDriver?: (input: {
    connections?: McpServerConfig[];
    managedContext?: ManagedRuntimeContext;
    resolveGatewayToken?: GatewayTokenResolver;
  }) => Promise<{
    shellDriver: IShellDriver;
    dispose?: () => Promise<void>;
  }>;
  onActivityChange?: () => void;
}

interface RouterSessionState {
  botId: string;
  sessionId: string;
  callback: SuperagentCallbackConfig;
  ownerConnections?: SandboxRouterConnectionHint[];
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  managedContext?: ManagedRuntimeContext;
  tokenResolver: GatewayTokenResolver;
  connections?: McpServerConfig[];
  deliveredIds: Set<string>;
  steerChatSessionMap: Map<string, string | undefined>;
  activeTurnSteerIds: Set<string>;
  activeTurnChatSessionIds: Set<string>;
  pendingInjects: string[];
  running: boolean;
  lastError?: string;
  lastErrorAt?: string;
  controller?: AbortController;
  loopPromise?: Promise<void>;
}

function extractRouterChatSessionId(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return undefined;
    const conv = parsed.conversation as { id?: unknown } | undefined;
    if (conv && typeof conv.id === "string" && conv.id) return conv.id;
    if (typeof parsed.thread === "string" && parsed.thread.startsWith("chat:")) {
      const sid = parsed.thread.slice("chat:".length).split(":")[0];
      if (sid) return sid;
    }
    if (Array.isArray(parsed.triggers) && parsed.triggers[0] && typeof parsed.triggers[0] === "object") {
      const tConv = (parsed.triggers[0] as { conversation?: { id?: unknown } }).conversation;
      if (tConv && typeof tConv.id === "string" && tConv.id) return tConv.id;
    }
  } catch {
    // 非 JSON 消息无需解析
  }
  return undefined;
}

interface WorkerSessionState {
  botId: string;
  ticketId: string;
  assignmentId: string;
  sessionId: string;
  shortName: string;
  title: string;
  workDirRelative: string;
  workDirPath: string;
  callback: SuperagentCallbackConfig;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  managedContext?: ManagedRuntimeContext;
  tokenResolver: GatewayTokenResolver;
  connections?: McpServerConfig[];
  deliveredIds: Set<string>;
  pendingInjects: string[];
  running: boolean;
  settling: boolean;
  settleTimer?: ReturnType<typeof setTimeout>;
  hadReportInTurn: boolean;
  hasExplicitFinalDeliverableInTurn: boolean;
  pendingFactPromises: Set<Promise<void>>;
  lastAssistantText: string;
  lastError?: string;
  lastErrorAt?: string;
  controller?: AbortController;
  loopPromise?: Promise<void>;
  browserDriver?: IBrowserDriver;
  pendingTakeovers: Map<
    string,
    {
      leaseId: string;
      resolve: (value: { resolution: "resumed" | "aborted"; note?: string }) => void;
      reject: (err: Error) => void;
    }
  >;
  earlyTakeoverResolutions: Map<string, { resolution: "resumed" | "aborted"; note?: string }>;
}

function isTransientModelError(err: unknown): boolean {
  return isRetryableTransientModelError(err);
}

function isAbortErr(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  return (
    e.name === "AbortError" ||
    e.code === "ABORT_ERR" ||
    e.code === "ERR_ABORTED" ||
    (typeof e.message === "string" && e.message.toLowerCase().includes("aborted"))
  );
}

function extractLastAiText(result: unknown): string {
  const msgs = (result as { messages?: BaseMessage[] } | undefined)?.messages;
  if (!Array.isArray(msgs)) return "";
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (msg instanceof AIMessage || msg?.getType?.() === "ai") {
      const txt = extractTextContent(msg.content).trim();
      if (txt) return txt;
    }
  }
  return "";
}

function mapSandboxConnectionsToMcpServers(
  raw?: SandboxWorkerLaunchRequest["connections"]
): McpServerConfig[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return raw.map((conn) => {
    if (
      conn.id === CLOUD_ONE_CLICK_GITHUB_ID &&
      conn.templateId === CLOUD_ONE_CLICK_GITHUB_TEMPLATE_ID
    ) {
      return buildCloudGitHubMcpServerConfig({
        url: conn.url,
        enabled: conn.enabled,
        status: "connected"
      });
    }
    return {
      id: conn.id,
      name: conn.name,
      transport: conn.transport,
      url: conn.url,
      templateId: conn.templateId,
      enabled: conn.enabled,
      toolCount: 0,
      oauth: {
        enabled: true,
        scopes: conn.oauth?.scopes ?? [],
        status: "connected"
      }
    };
  });
}

/** 在沙箱里托管一个 Bot 的常驻 Router、按工单隔离的 Worker，以及它们的后台作业。 */
export class SuperagentAgentHost {
  private readonly routers = new Map<string, RouterSessionState>();
  private readonly workers = new Map<string, WorkerSessionState>();
  private readonly bgJobs = new SuperagentBackgroundJobManager();
  private readonly callbackClient: SuperagentCallbackClient;
  private readonly fallbackCheckpointer = new MemorySaver();
  private readonly traceEvents: BotSandboxTraceEvent[] = [];

  constructor(private readonly deps: SuperagentAgentHostDeps) {
    this.callbackClient = deps.callbackClient ?? createHttpSuperagentCallbackClient();
  }

  /** 记录一条已脱敏的 Bot 诊断，供沙箱状态页查看最近发生了什么。 */
  private recordTrace(input: {
    role: BotSandboxTraceEvent["role"];
    level: BotSandboxTraceEvent["level"];
    botId: string;
    sessionId: string;
    ticketId?: string;
    assignmentId?: string;
    event: string;
    summary: string;
    detail?: string;
  }): void {
    const safeSummary = sanitizeDiagnosticText(input.summary, 240) ?? input.event;
    const safeDetail = sanitizeDiagnosticText(input.detail, 600);
    this.traceEvents.push({
      id: `tr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
      at: new Date().toISOString(),
      role: input.role,
      level: input.level,
      botId: input.botId,
      sessionId: input.sessionId,
      ...(input.ticketId ? { ticketId: input.ticketId } : {}),
      ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
      event: input.event,
      summary: safeSummary,
      ...(safeDetail ? { detail: safeDetail } : {})
    });
    if (this.traceEvents.length > MAX_DIAGNOSTIC_TRACE_EVENTS) {
      this.traceEvents.splice(0, this.traceEvents.length - MAX_DIAGNOSTIC_TRACE_EVENTS);
    }
  }

  getActiveCount(): number {
    let count = 0;
    for (const r of this.routers.values()) {
      if (r.running) count += 1;
    }
    for (const w of this.workers.values()) {
      if (w.running || w.settling || this.bgJobs.hasRunningJobs(w.sessionId)) count += 1;
    }
    return count;
  }

  getStatusSnapshot(): {
    routers: Array<{ botId: string; sessionId: string; running: boolean }>;
    workers: Array<{
      botId: string;
      ticketId: string;
      assignmentId: string;
      sessionId: string;
      running: boolean;
      settling: boolean;
      runningJobs: number;
    }>;
  } {
    return {
      routers: Array.from(this.routers.values()).map((r) => ({
        botId: r.botId,
        sessionId: r.sessionId,
        running: r.running
      })),
      workers: Array.from(this.workers.values()).map((w) => ({
        botId: w.botId,
        ticketId: w.ticketId,
        assignmentId: w.assignmentId,
        sessionId: w.sessionId,
        running: w.running,
        settling: w.settling,
        runningJobs: this.bgJobs.listJobs(w.sessionId).filter((j) => j.status === "running").length
      }))
    };
  }

  getDiagnosticsSnapshot(botId?: string): {
    routers: Array<{
      botId: string;
      sessionId: string;
      running: boolean;
      modelId?: string;
      queuedCount: number;
      lastError?: string;
      lastErrorAt?: string;
    }>;
    workers: Array<{
      botId: string;
      ticketId: string;
      assignmentId: string;
      sessionId: string;
      shortName?: string;
      title?: string;
      running: boolean;
      settling: boolean;
      modelId?: string;
      runningJobs: number;
      lastError?: string;
      lastErrorAt?: string;
    }>;
    backgroundJobs: BotSandboxBackgroundJob[];
    recentEvents: BotSandboxTraceEvent[];
  } {
    const routers = Array.from(this.routers.values())
      .filter((r) => !botId || r.botId === botId)
      .map((r) => ({
        botId: r.botId,
        sessionId: r.sessionId,
        running: r.running,
        ...(r.modelId ? { modelId: r.modelId } : {}),
        queuedCount:
          (this.deps.mailbox.hasPendingStep(r.sessionId) ? 1 : 0) +
          (this.deps.mailbox.hasPendingTurn(r.sessionId) ? 1 : 0) +
          r.pendingInjects.length,
        ...(r.lastError ? { lastError: r.lastError } : {}),
        ...(r.lastErrorAt ? { lastErrorAt: r.lastErrorAt } : {})
      }));

    const matchedWorkers = Array.from(this.workers.values()).filter(
      (w) => !botId || w.botId === botId
    );
    const workers = matchedWorkers.map((w) => ({
      botId: w.botId,
      ticketId: w.ticketId,
      assignmentId: w.assignmentId,
      sessionId: w.sessionId,
      shortName: w.shortName,
      title: w.title,
      running: w.running,
      settling: w.settling,
      ...(w.modelId ? { modelId: w.modelId } : {}),
      runningJobs: this.bgJobs.listJobs(w.sessionId).filter((j) => j.status === "running").length,
      ...(w.lastError ? { lastError: w.lastError } : {}),
      ...(w.lastErrorAt ? { lastErrorAt: w.lastErrorAt } : {})
    }));

    const backgroundJobs: BotSandboxBackgroundJob[] = [];
    for (const w of matchedWorkers) {
      for (const job of this.bgJobs.listJobs(w.sessionId)) {
        backgroundJobs.push({
          ...job,
          ticketId: w.ticketId,
          ...(job.outputPreview
            ? { outputPreview: sanitizeDiagnosticText(job.outputPreview, 600) }
            : {}),
          ...(job.error ? { error: sanitizeDiagnosticText(job.error, 400) } : {})
        });
      }
    }
    backgroundJobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));

    const recentEvents = this.traceEvents
      .filter((ev) => !botId || ev.botId === botId)
      .slice()
      .reverse();

    return { routers, workers, backgroundJobs, recentEvents };
  }

  /** 把一条输入交给 Bot 的常驻 Router；重复投递会被直接去重。 */
  async deliverToRouter(
    req: SandboxRouterDeliverRequest,
    managedContext?: ManagedRuntimeContext
  ): Promise<{ accepted: boolean; deduplicated?: boolean }> {
    let state = this.routers.get(req.sessionId);
    if (!state) {
      state = {
        botId: req.botId,
        sessionId: req.sessionId,
        callback: req.callback,
        ownerConnections: req.ownerConnections,
        modelId: req.modelId,
        reasoningEffort: req.reasoningEffort,
        managedContext,
        tokenResolver: async () => undefined,
        deliveredIds: new Set(),
        steerChatSessionMap: new Map(),
        activeTurnSteerIds: new Set(),
        activeTurnChatSessionIds: new Set(),
        pendingInjects: [],
        running: false
      };
      state.tokenResolver = this.createRouterTokenResolver(state);
      this.routers.set(req.sessionId, state);
    } else {
      state.callback = req.callback;
      if (req.ownerConnections !== undefined) state.ownerConnections = req.ownerConnections;
      if (req.modelId !== undefined) state.modelId = req.modelId;
      if (req.reasoningEffort !== undefined) state.reasoningEffort = req.reasoningEffort;
      if (managedContext) state.managedContext = managedContext;
    }

    if (state.deliveredIds.has(req.messageId)) {
      return { accepted: true, deduplicated: true };
    }
    state.deliveredIds.add(req.messageId);
    state.steerChatSessionMap.set(req.messageId, extractRouterChatSessionId(req.text));

    if (req.mode === "inject") {
      state.pendingInjects.push(req.text);
      return { accepted: true };
    }

    this.deps.mailbox.enqueue(req.sessionId, {
      steerId: req.messageId,
      content: req.text,
      mode: req.mode,
      source: "superagent",
      rawMessage: true
    });

    if (!state.running) {
      this.startRouterLoop(state);
    }
    return { accepted: true };
  }

  /** 为工单启动隔离 Worker，并把它的任务目录和初始输入准备好。 */
  async launchWorker(
    req: SandboxWorkerLaunchRequest,
    managedContext?: ManagedRuntimeContext
  ): Promise<{ accepted: boolean; deduplicated?: boolean }> {
    const existing = this.workers.get(req.sessionId);
    if (existing && (existing.running || existing.settling)) {
      await this.stopWorker({
        botId: req.botId,
        ticketId: req.ticketId,
        sessionId: req.sessionId,
        reason: "superseded_by_new_assignment",
        keepInbox: true
      });
    } else if (existing?.browserDriver && existing.browserDriver !== this.deps.driver.browser) {
      await existing.browserDriver.close().catch(() => {});
      existing.browserDriver = undefined;
    }

    if (req.removeInboxIds?.length) {
      this.deps.mailbox.remove(req.sessionId, req.removeInboxIds);
    }

    const safeShort = sanitizeShortName(req.shortName, `tkt-${req.ticketId.slice(0, 8)}`);
    const workDirRelative = `work/${safeShort}`;
    const workDirPath = path.resolve(this.deps.driver.fs.getRootPath(), workDirRelative);
    await this.deps.driver.fs
      .write(`${workDirRelative}/.superagent-ticket`, `${req.ticketId}\n${req.title}\n`)
      .catch(() => {});
    await this.stageWorkerAttachments(workDirRelative, req.attachments);

    const deliveredIds = existing?.deliveredIds ?? new Set<string>();
    const state: WorkerSessionState = {
      botId: req.botId,
      ticketId: req.ticketId,
      assignmentId: req.assignmentId,
      sessionId: req.sessionId,
      shortName: safeShort,
      title: req.title,
      workDirRelative,
      workDirPath,
      callback: req.callback,
      modelId: req.modelId,
      reasoningEffort: req.reasoningEffort,
      managedContext: managedContext ?? existing?.managedContext,
      tokenResolver: async () => undefined,
      connections:
        req.connections !== undefined
          ? mapSandboxConnectionsToMcpServers(req.connections)
          : existing?.connections,
      deliveredIds,
      pendingInjects: existing?.pendingInjects ?? [],
      running: false,
      settling: false,
      hadReportInTurn: false,
      hasExplicitFinalDeliverableInTurn: false,
      pendingFactPromises: new Set<Promise<void>>(),
      lastAssistantText: "",
      pendingTakeovers: new Map(),
      earlyTakeoverResolutions: new Map()
    };
    state.tokenResolver = this.createWorkerTokenResolver(state);
    this.workers.set(req.sessionId, state);

    const deduplicated = state.deliveredIds.has(req.messageId);
    if (!deduplicated) {
      state.deliveredIds.add(req.messageId);
      this.deps.mailbox.enqueue(req.sessionId, {
        steerId: req.messageId,
        content: req.text,
        mode: "queue",
        source: "superagent",
        rawMessage: true
      });
    }

    await this.callbackClient
      .emitFact(state.callback, {
        fact: "assignment.started",
        ticketId: state.ticketId,
        assignmentId: state.assignmentId
      })
      .catch(() => {});

    if (!state.running) {
      this.startWorkerLoop(state);
    }

    this.recordTrace({
      role: "worker",
      level: "info",
      botId: state.botId,
      sessionId: state.sessionId,
      ticketId: state.ticketId,
      assignmentId: state.assignmentId,
      event: "worker.launched",
      summary: `启动任务执行器「${state.title}」(${state.shortName})`
    });

    return { accepted: true, ...(deduplicated ? { deduplicated: true } : {}) };
  }

  /** 向正在执行的 Worker 追加输入；派工编号不匹配时拒绝，避免串到别的任务。 */
  async deliverToWorker(
    req: SandboxWorkerDeliverRequest,
    managedContext?: ManagedRuntimeContext
  ): Promise<{ accepted: boolean; deliveredInputIds: string[] }> {
    const state = this.workers.get(req.sessionId);
    if (!state || state.assignmentId !== req.assignmentId) {
      throw new Error(`Worker session ${req.sessionId} is not running assignment ${req.assignmentId}`);
    }
    state.callback = req.callback;
    if (req.modelId !== undefined) state.modelId = req.modelId;
    if (req.reasoningEffort !== undefined) state.reasoningEffort = req.reasoningEffort;
    if (managedContext) state.managedContext = managedContext;
    if (req.connections !== undefined) {
      state.connections = mapSandboxConnectionsToMcpServers(req.connections);
    }

    await this.stageWorkerAttachments(state.workDirRelative, req.attachments);

    const deliveredInputIds: string[] = [];
    for (const msg of req.messages) {
      deliveredInputIds.push(msg.inputId);
      if (state.deliveredIds.has(msg.messageId)) {
        continue;
      }
      state.deliveredIds.add(msg.messageId);
      if (msg.mode === "inject") {
        state.pendingInjects.push(msg.text);
        continue;
      }
      this.deps.mailbox.enqueue(req.sessionId, {
        steerId: msg.messageId,
        content: msg.text,
        mode: msg.mode,
        source: "superagent",
        inputId: msg.inputId,
        rawMessage: true
      });
    }

    if (deliveredInputIds.length > 0) {
      await this.callbackClient
        .emitFact(state.callback, {
          fact: "inputs.delivered",
          ticketId: state.ticketId,
          assignmentId: state.assignmentId,
          inputIds: deliveredInputIds
        })
        .catch(() => {});
    }

    if (!state.running && this.hasQueuedWork(req.sessionId)) {
      this.clearSettleTimer(state);
      this.startWorkerLoop(state);
    }

    return { accepted: true, deliveredInputIds };
  }

  /**
   * 停止或打断正在「思考中」的 Router 回合及排队评估项，避免仅思考无工单时无法打断 (#339)。
   * @author ding.shichen
   */
  async stopRouter(req: SandboxRouterStopRequest): Promise<{ stopped: boolean }> {
    const state = this.routers.get(req.sessionId);
    if (!state || state.botId !== req.botId) return { stopped: false };

    const targetEvalSteerIds = new Set((req.evalIds ?? []).map((id) => `candidate:${id}`));
    let removedQueued = false;
    if (!req.chatSessionId && targetEvalSteerIds.size === 0) {
      if (this.hasQueuedWork(state.sessionId)) {
        this.deps.mailbox.clear(state.sessionId);
        removedQueued = true;
      }
    } else {
      const toRemove: string[] = [];
      for (const [steerId, chatSid] of state.steerChatSessionMap.entries()) {
        if (
          targetEvalSteerIds.has(steerId) ||
          (req.chatSessionId && chatSid === req.chatSessionId)
        ) {
          if (this.deps.mailbox.has(state.sessionId, steerId)) {
            toRemove.push(steerId);
          }
        }
      }
      if (toRemove.length > 0) {
        this.deps.mailbox.remove(state.sessionId, toRemove);
        removedQueued = true;
      }
    }

    let abortedRunning = false;
    if (state.running) {
      const matchesEval = Array.from(targetEvalSteerIds).some((id) =>
        state.activeTurnSteerIds.has(id)
      );
      const matchesChat = Boolean(
        req.chatSessionId && state.activeTurnChatSessionIds.has(req.chatSessionId)
      );
      const untargeted = !req.chatSessionId && targetEvalSteerIds.size === 0;
      const unattributed = state.activeTurnChatSessionIds.size === 0;
      if (untargeted || matchesEval || matchesChat || unattributed) {
        state.controller?.abort();
        abortedRunning = true;
        if (state.loopPromise) {
          await Promise.race([
            state.loopPromise.catch(() => {}),
            new Promise<void>((resolve) => setTimeout(resolve, 3_000))
          ]);
        }
      }
    }

    if (abortedRunning || removedQueued) {
      this.recordTrace({
        role: "router",
        level: "warn",
        botId: state.botId,
        sessionId: state.sessionId,
        event: "router.stopped",
        summary: req.reason ? `Router 已中止：${req.reason}` : "Router 已中止"
      });
      this.deps.onActivityChange?.();
      return { stopped: true };
    }
    return { stopped: false };
  }

  /** 唤醒因浏览器人工接管挂起的 Worker（扫码登录 / 验证码 / MFA 完成后调用）。 */
  resolveWorkerTakeover(req: SandboxWorkerTakeoverResolveRequest): { resolved: boolean } {
    for (const state of this.workers.values()) {
      if (state.botId !== req.botId || state.ticketId !== req.ticketId) continue;
      const targetKey = req.leaseId?.trim() || [...state.pendingTakeovers.keys()][0] || "";
      const pending = targetKey ? state.pendingTakeovers.get(targetKey) : undefined;
      if (pending) {
        state.pendingTakeovers.delete(pending.leaseId);
        pending.resolve({
          resolution: req.resolution,
          ...(req.note ? { note: req.note } : {})
        });
        this.recordTrace({
          role: "worker",
          level: "info",
          botId: state.botId,
          sessionId: state.sessionId,
          ticketId: state.ticketId,
          assignmentId: state.assignmentId,
          event: "worker.takeover_resolved",
          summary:
            req.resolution === "resumed"
              ? "人类已完成浏览器接管，Worker 继续执行"
              : "人类已放弃浏览器接管"
        });
        this.deps.onActivityChange?.();
        return { resolved: true };
      }
      // 若 resolve 早于 pendingTakeovers 登记前抵达运行中的 Worker，按 leaseId 暂存供立刻消费
      if (state.running && req.leaseId?.trim()) {
        state.earlyTakeoverResolutions.set(req.leaseId.trim(), {
          resolution: req.resolution,
          ...(req.note ? { note: req.note } : {})
        });
        return { resolved: true };
      }
    }
    return { resolved: false };
  }

  /** 停止指定 Worker 和它的后台作业；旧派工的迟到停止指令不会误伤新任务。 */
  async stopWorker(
    req: SandboxWorkerStopRequest
  ): Promise<{ stopped: boolean; reason?: "not_running" | "assignment_mismatch" }> {
    const state = this.workers.get(req.sessionId);
    if (!state) return { stopped: false, reason: "not_running" };
    // 重试场景下若新 Assignment 已启动，禁止迟到的旧 Assignment 停止指令误杀新 Worker (#328)
    if (req.assignmentId && state.assignmentId !== req.assignmentId) {
      return { stopped: false, reason: "assignment_mismatch" };
    }
    this.clearSettleTimer(state);
    state.settling = false;
    this.bgJobs.stopAllJobs(req.sessionId);
    if (state.pendingTakeovers.size > 0) {
      for (const pending of [...state.pendingTakeovers.values()]) {
        state.pendingTakeovers.delete(pending.leaseId);
        pending.resolve({ resolution: "aborted", note: req.reason ?? "任务已停止" });
      }
    }
    state.earlyTakeoverResolutions.clear();
    state.controller?.abort();
    if (!req.keepInbox) {
      this.deps.mailbox.clear(req.sessionId);
    }
    if (state.loopPromise) {
      await Promise.race([
        state.loopPromise.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000))
      ]);
    }
    if (state.browserDriver && state.browserDriver !== this.deps.driver.browser) {
      await state.browserDriver.close().catch(() => {});
      state.browserDriver = undefined;
    }
    this.recordTrace({
      role: "worker",
      level: "warn",
      botId: state.botId,
      sessionId: state.sessionId,
      ticketId: state.ticketId,
      assignmentId: state.assignmentId,
      event: "worker.stopped",
      summary: req.reason ? `执行器已停止：${req.reason}` : "执行器已停止"
    });
    this.deps.onActivityChange?.();
    return { stopped: true };
  }

  /** 停止全部 Router、Worker 和后台作业，最多等待给定时间。 */
  async shutdownAll(timeoutMs = 10_000): Promise<void> {
    for (const r of this.routers.values()) {
      r.controller?.abort();
    }
    for (const w of this.workers.values()) {
      this.clearSettleTimer(w);
      w.settling = false;
      this.bgJobs.stopAllJobs(w.sessionId);
      if (w.pendingTakeovers.size > 0) {
        for (const pending of [...w.pendingTakeovers.values()]) {
          w.pendingTakeovers.delete(pending.leaseId);
          pending.resolve({ resolution: "aborted", note: "沙箱正在停止" });
        }
      }
      w.earlyTakeoverResolutions.clear();
      w.controller?.abort();
      if (w.browserDriver && w.browserDriver !== this.deps.driver.browser) {
        void w.browserDriver.close().catch(() => {});
        w.browserDriver = undefined;
      }
    }
    const loops = [
      ...Array.from(this.routers.values()).map((r) => r.loopPromise),
      ...Array.from(this.workers.values()).map((w) => w.loopPromise)
    ].filter((p): p is Promise<void> => Boolean(p));
    if (loops.length > 0) {
      await Promise.race([
        Promise.allSettled(loops),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
      ]);
    }
  }

  /** 把工单附件写进该任务自己的目录，路径不合法的附件会被跳过。 */
  private async stageWorkerAttachments(
    workDirRelative: string,
    attachments?: SandboxWorkerLaunchRequest["attachments"]
  ): Promise<void> {
    if (!attachments?.length) return;
    for (const att of attachments) {
      if (!att.localPath || att.localPath.includes("\0")) continue;
      const norm = normalizeLibraryFilePath(att.localPath);
      const segments = norm.split("/").filter(Boolean);
      if (segments.length !== 2 || segments[0] !== "attachments") continue;
      const fileName = segments[1]!;
      if (!fileName || fileName === "." || fileName === ".." || fileName.includes("/") || fileName.includes("\\")) {
        continue;
      }
      const targetRel = `${workDirRelative}/attachments/${fileName}`;
      const buf = Buffer.from(att.contentBase64, "base64");
      if (this.deps.driver.fs.writeBinary) {
        await this.deps.driver.fs.writeBinary(targetRel, buf);
      } else {
        await this.deps.driver.fs.write(targetRel, buf.toString("utf8"));
      }
    }
  }

  /** 给 Router 准备会自动续期的短期令牌，新令牌只留在这次会话状态里。 */
  private createRouterTokenResolver(state: RouterSessionState): GatewayTokenResolver {
    const refreshCallback = this.callbackClient.refreshToken?.bind(this.callbackClient);
    return createAutoRefreshingTokenResolver({
      getCurrent: () => ({
        token: state.managedContext?.managed ? state.managedContext.llmToken : undefined,
        tokenExpiresAt: state.managedContext?.managed
          ? state.managedContext.tokenExpiresAt
          : undefined
      }),
      refresh: refreshCallback
        ? async (signal) => {
            if (!state.managedContext?.managed) return null;
            return refreshCallback(state.callback, { role: "router" }, signal ?? undefined);
          }
        : undefined,
      onRefreshed: (next) => {
        if (!state.managedContext?.managed) return;
        state.managedContext = {
          ...state.managedContext,
          llmToken: next.llmToken,
          ...(next.tokenExpiresAt ? { tokenExpiresAt: next.tokenExpiresAt } : {})
        };
      }
    });
  }

  /** 给 Worker 准备按工单续期的短期令牌，避免长任务做到一半鉴权失效。 */
  private createWorkerTokenResolver(state: WorkerSessionState): GatewayTokenResolver {
    const refreshCallback = this.callbackClient.refreshToken?.bind(this.callbackClient);
    return createAutoRefreshingTokenResolver({
      getCurrent: () => ({
        token: state.managedContext?.managed ? state.managedContext.llmToken : undefined,
        tokenExpiresAt: state.managedContext?.managed
          ? state.managedContext.tokenExpiresAt
          : undefined
      }),
      refresh: refreshCallback
        ? async (signal) => {
            if (!state.managedContext?.managed) return null;
            return refreshCallback(
              state.callback,
              {
                role: "worker",
                ticketId: state.ticketId,
                assignmentId: state.assignmentId
              },
              signal ?? undefined
            );
          }
        : undefined,
      onRefreshed: (next) => {
        if (!state.managedContext?.managed) return;
        state.managedContext = {
          ...state.managedContext,
          llmToken: next.llmToken,
          ...(next.tokenExpiresAt ? { tokenExpiresAt: next.tokenExpiresAt } : {})
        };
      }
    });
  }

  /** 这个会话还有待处理的插话或下一回合消息。 */
  private hasQueuedWork(sessionId: string): boolean {
    return (
      this.deps.mailbox.hasPendingStep(sessionId) || this.deps.mailbox.hasPendingTurn(sessionId)
    );
  }

  /** 使用驱动提供的检查点存储，没有时退回进程内存储。 */
  private getCheckpointer(): BaseCheckpointSaver {
    return (
      (this.deps.driver.persistence.checkpointer as BaseCheckpointSaver | undefined) ??
      this.fallbackCheckpointer
    );
  }

  /** 开始消费 Router 收件箱，空闲后自动停，再来新消息时重新拉起。 */
  private startRouterLoop(state: RouterSessionState): void {
    state.running = true;
    this.deps.onActivityChange?.();

    const loop = (async () => {
      await this.callbackClient
        .emitFact(state.callback, { fact: "router.state", state: "thinking" })
        .catch(() => {});

      try {
        while (this.hasQueuedWork(state.sessionId)) {
          const stepItems = this.deps.mailbox.drain(state.sessionId);
          const turnItems = stepItems.length > 0 ? [] : this.deps.mailbox.drainNextTurn(state.sessionId);
          const batch = [...stepItems, ...turnItems];
          if (batch.length === 0) break;

          const injects = state.pendingInjects.splice(0, state.pendingInjects.length);
          const messages: BaseMessage[] = [
            ...injects.map((txt) => new HumanMessage(txt)),
            ...batch.map((item) => new HumanMessage(item.content))
          ];

          const controller = new AbortController();
          state.controller = controller;
          state.activeTurnSteerIds = new Set(batch.map((item) => item.steerId));
          state.activeTurnChatSessionIds = new Set(
            batch
              .map((item) => state.steerChatSessionMap.get(item.steerId))
              .filter((sid): sid is string => Boolean(sid))
          );
          const runId = `sa_rtr_${crypto.randomBytes(6).toString("hex")}`;

          try {
            if (state.managedContext?.managed) {
              await state.tokenResolver({ signal: controller.signal }).catch(() => {});
            }
            const { model, contextWindowTokens } = await this.deps.resolveModelForSession({
              sessionId: state.sessionId,
              modelId: state.modelId,
              reasoningEffort: state.reasoningEffort,
              managedContext: state.managedContext,
              resolveGatewayToken: state.managedContext?.managed ? state.tokenResolver : undefined,
              callSource: "interactive",
              runId
            });

            const routerTools = createRouterTools({
              callback: state.callback,
              client: this.callbackClient,
              signal: controller.signal,
              onToolCall: (trace) => {
                this.recordTrace({
                  role: "router",
                  level: trace.ok ? "info" : "error",
                  botId: state.botId,
                  sessionId: state.sessionId,
                  event: "router.tool_call",
                  summary: trace.ok
                    ? `Router 调用 ${trace.tool} (${trace.durationMs}ms)`
                    : `Router 调用 ${trace.tool} 失败 (${trace.durationMs}ms)`,
                  ...(trace.error ? { detail: trace.error } : {})
                });
              }
            });

            const systemPrompt = buildRouterSystemPrompt({
              botId: state.botId,
              botName: state.callback.botName,
              instructions: state.callback.botInstructions,
              memory: state.callback.botMemory,
              ownerConnections: state.ownerConnections
            });

            const steeringMiddleware = createSteeringMiddleware(
              state.sessionId,
              this.deps.mailbox,
              () => {},
              {
                onConsumed: (items) => {
                  for (const item of items) {
                    state.activeTurnSteerIds.add(item.steerId);
                    const sid = state.steerChatSessionMap.get(item.steerId);
                    if (sid) state.activeTurnChatSessionIds.add(sid);
                  }
                }
              }
            );

            const compactionMiddleware = createAutoCompactionMiddleware({
              model,
              totalTokens: contextWindowTokens,
              autocompactThresholdRatio: 0.8,
              staticOverheadTokens: Math.ceil(systemPrompt.length / 3),
              emit: () => {}
            });

            const agent = createAgent({
              model,
              tools: routerTools,
              systemPrompt,
              checkpointer: this.getCheckpointer(),
              middleware: [
                steeringMiddleware,
                compactionMiddleware,
                anthropicPromptCachingMiddleware({
                  unsupportedModelBehavior: "ignore",
                  minMessagesToCache: 1
                }),
                createAnthropicCacheBreakpointMiddleware()
              ]
            });

            this.recordTrace({
              role: "router",
              level: "info",
              botId: state.botId,
              sessionId: state.sessionId,
              event: "router.turn_start",
              summary: `Router 开始评估（批次 ${batch.length} 条，模型 ${state.modelId ?? "默认"}）`
            });

            await (agent as unknown as BuiltWorkerAgent).invoke(
              { messages },
              {
                configurable: { thread_id: `sa_router_${state.botId}` },
                signal: controller.signal
              }
            );
            this.recordTrace({
              role: "router",
              level: "info",
              botId: state.botId,
              sessionId: state.sessionId,
              event: "router.turn_end",
              summary: "Router 本轮评估完成"
            });
          } catch (err) {
            if (isAbortErr(err)) break;
            const errMsg = sanitizeDiagnosticText(
              err instanceof Error ? err.message : String(err),
              500
            );
            state.lastError = errMsg;
            state.lastErrorAt = new Date().toISOString();
            this.recordTrace({
              role: "router",
              level: "error",
              botId: state.botId,
              sessionId: state.sessionId,
              event: "router.turn_error",
              summary: `Router 评估异常：${errMsg ?? "未知错误"}`,
              ...(err instanceof Error && err.stack ? { detail: err.stack } : {})
            });
            console.error(`[SuperagentHost] Router turn failed (${state.botId}):`, err);
          } finally {
            state.activeTurnSteerIds.clear();
            state.activeTurnChatSessionIds.clear();
            if (state.controller === controller) {
              state.controller = undefined;
            }
          }
        }
      } finally {
        state.running = false;
        state.loopPromise = undefined;
        await this.callbackClient
          .emitFact(state.callback, { fact: "router.state", state: "idle" })
          .catch(() => {});
        this.deps.onActivityChange?.();

        if (this.hasQueuedWork(state.sessionId)) {
          this.startRouterLoop(state);
        }
      }
    })();

    state.loopPromise = loop;
  }

  /** 开始消费 Worker 收件箱，并把完成、失败或等待后台作业的事实回报中控。 */
  private startWorkerLoop(state: WorkerSessionState): void {
    state.running = true;
    state.settling = false;
    this.clearSettleTimer(state);
    this.deps.onActivityChange?.();

    const loop = (async () => {
      let aborted = false;
      try {
        while (this.hasQueuedWork(state.sessionId)) {
          const stepItems = this.deps.mailbox.drain(state.sessionId);
          const turnItems = stepItems.length > 0 ? [] : this.deps.mailbox.drainNextTurn(state.sessionId);
          const batch = [...stepItems, ...turnItems];
          if (batch.length === 0) break;

          const initialInputIds = batch
            .map((item) => item.inputId)
            .filter((id): id is string => Boolean(id));
          if (initialInputIds.length > 0) {
            await this.callbackClient
              .emitFact(state.callback, {
                fact: "inputs.read",
                ticketId: state.ticketId,
                inputIds: initialInputIds
              })
              .catch(() => {});
          }

          const injects = state.pendingInjects.splice(0, state.pendingInjects.length);
          const messages: BaseMessage[] = [
            ...injects.map((txt) => new HumanMessage(txt)),
            ...batch.map((item) => new HumanMessage(item.content))
          ];

          const controller = new AbortController();
          state.controller = controller;
          state.hadReportInTurn = false;
          state.hasExplicitFinalDeliverableInTurn = false;
          const runId = `sa_wrk_${crypto.randomBytes(6).toString("hex")}`;

          let built: BuiltWorkerAgent | undefined;
          try {
            if (state.managedContext?.managed) {
              await state.tokenResolver({ signal: controller.signal }).catch(() => {});
            }
            const systemPrompt = buildWorkerSystemPrompt({
              botId: state.botId,
              botName: state.callback.botName,
              ticketId: state.ticketId,
              shortName: state.shortName,
              title: state.title,
              directory: state.workDirRelative,
              instructions: state.callback.botInstructions,
              memory: state.callback.botMemory
            });

            const steeringMiddleware = createSteeringMiddleware(
              state.sessionId,
              this.deps.mailbox,
              () => {},
              {
                onConsumed: (items) => {
                  const ids = items
                    .map((item) => item.inputId)
                    .filter((id): id is string => Boolean(id));
                  if (ids.length > 0) {
                    const p = this.callbackClient
                      .emitFact(state.callback, {
                        fact: "inputs.read",
                        ticketId: state.ticketId,
                        inputIds: ids
                      })
                      .catch(() => {})
                      .finally(() => {
                        state.pendingFactPromises.delete(p);
                      });
                    state.pendingFactPromises.add(p);
                  }
                }
              }
            );

            const onJobComplete = (completion: BackgroundJobCompletion) => {
              this.handleBackgroundJobCompletion(state, completion);
            };

            const workerTools = createWorkerTools({
              callback: state.callback,
              ticketId: state.ticketId,
              assignmentId: state.assignmentId,
              sessionId: state.sessionId,
              workDirRelative: state.workDirRelative,
              workDirPath: state.workDirPath,
              client: this.callbackClient,
              driver: this.deps.driver,
              prepareShell: this.deps.prepareWorkerShellDriver
                ? () =>
                    this.deps.prepareWorkerShellDriver!({
                      connections: state.connections,
                      managedContext: state.managedContext,
                      resolveGatewayToken: state.managedContext?.managed
                        ? state.tokenResolver
                        : undefined
                    })
                : undefined,
              bgJobs: this.bgJobs,
              runSubagent: async (prompt, subSignal) => {
                if (state.managedContext?.managed) {
                  await state.tokenResolver({ signal: subSignal }).catch(() => {});
                }
                const { model } = await this.deps.resolveModelForSession({
                  sessionId: `${state.sessionId}:sub`,
                  modelId: state.modelId,
                  reasoningEffort: state.reasoningEffort,
                  managedContext: state.managedContext,
                  resolveGatewayToken: state.managedContext?.managed
                    ? state.tokenResolver
                    : undefined,
                  callSource: "interactive",
                  runId: `sa_sub_${crypto.randomBytes(4).toString("hex")}`
                });
                const res = await model.invoke(
                  [new HumanMessage(prompt)],
                  { signal: subSignal }
                );
                return extractTextContent(res.content);
              },
              onJobComplete,
              onBeforeReport: async () => {
                if (state.pendingFactPromises.size > 0) {
                  await Promise.allSettled([...state.pendingFactPromises]);
                }
              },
              hasExplicitFinalDeliverable: () => state.hasExplicitFinalDeliverableInTurn,
              onReportSubmitted: () => {
                state.hadReportInTurn = true;
              },
              signal: controller.signal,
              onToolCall: (trace) => {
                this.recordTrace({
                  role: "worker",
                  level: trace.ok ? "info" : "error",
                  botId: state.botId,
                  sessionId: state.sessionId,
                  ticketId: state.ticketId,
                  assignmentId: state.assignmentId,
                  event: "worker.tool_call",
                  summary:
                    trace.summary ??
                    (trace.ok
                      ? `Worker 调用 ${trace.tool} (${trace.durationMs}ms)`
                      : `Worker 调用 ${trace.tool} 失败 (${trace.durationMs}ms)`),
                  ...(trace.error ? { detail: trace.error } : {})
                });
              }
            });

            const supportsScopedRemotePool = typeof this.deps.driver.browser?.withLeaseScope === "function";
            const workerBrowserDriver =
              state.browserDriver ??
              (supportsScopedRemotePool
                ? this.deps.driver.browser!.withLeaseScope!({
                    scopeKind: "bot",
                    scopeId: state.botId,
                    ticketId: state.ticketId,
                    sessionId: state.sessionId,
                    callbackToken: state.callback.token
                  })
                : this.deps.driver.browser);
            if (workerBrowserDriver && !state.browserDriver) {
              state.browserDriver = workerBrowserDriver;
            }

            built = await this.deps.buildWorkerAgent({
              sessionId: state.sessionId,
              workDirPath: state.workDirPath,
              modelId: state.modelId,
              reasoningEffort: state.reasoningEffort,
              systemPrompt,
              extraTools: workerTools,
              steeringMiddleware,
              managedContext: state.managedContext,
              resolveGatewayToken: state.managedContext?.managed ? state.tokenResolver : undefined,
              connections: state.connections,
              browserDriver: workerBrowserDriver,
              onBrowserTakeover: supportsScopedRemotePool
                ? async (payload) => {
                    const leaseId = payload.leaseId?.trim();
                    if (!leaseId) {
                      throw new Error("浏览器人工接管缺少有效 leaseId，已中止发起接管卡片。");
                    }
                    const early = state.earlyTakeoverResolutions.get(leaseId);
                    if (early) {
                      state.earlyTakeoverResolutions.delete(leaseId);
                      return early;
                    }

                    // 必须在调用 sa_browser_takeover 之前先登记 pendingTakeovers，杜绝卡片刚发出即被 resolve 导致的丢失竞态
                    const parsedDeadlineMs = payload.expiresAt
                      ? Date.parse(payload.expiresAt)
                      : Number.NaN;
                    const timeoutMs = Number.isFinite(parsedDeadlineMs)
                      ? Math.max(5_000, Math.min(3_600_000, parsedDeadlineMs - Date.now()))
                      : 600_000;

                    let cleanupWait = () => {};
                    let rejectWait: (err: Error) => void = () => {};
                    const waitPromise = new Promise<{
                      resolution: "resumed" | "aborted";
                      note?: string;
                    }>((resolve, reject) => {
                      let settled = false;
                      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
                      cleanupWait = () => {
                        controller.signal.removeEventListener("abort", onAbort);
                        if (timeoutHandle) {
                          clearTimeout(timeoutHandle);
                          timeoutHandle = null;
                        }
                        state.pendingTakeovers.delete(leaseId);
                      };
                      const finish = (res: {
                        resolution: "resumed" | "aborted";
                        note?: string;
                      }) => {
                        if (settled) return;
                        settled = true;
                        cleanupWait();
                        resolve(res);
                      };
                      rejectWait = (err: Error) => {
                        if (settled) return;
                        settled = true;
                        cleanupWait();
                        reject(err);
                      };
                      const onAbort = () => {
                        finish({ resolution: "aborted", note: "任务已取消" });
                      };
                      if (controller.signal.aborted) {
                        onAbort();
                        return;
                      }
                      controller.signal.addEventListener("abort", onAbort, { once: true });
                      timeoutHandle = setTimeout(() => {
                        this.recordTrace({
                          role: "worker",
                          level: "warn",
                          botId: state.botId,
                          sessionId: state.sessionId,
                          ticketId: state.ticketId,
                          assignmentId: state.assignmentId,
                          event: "worker.takeover_timeout",
                          summary: "等待人类接管浏览器超时，已自动取消等待"
                        });
                        finish({
                          resolution: "aborted",
                          note: "人工接管已超时，已自动取消等待。"
                        });
                      }, timeoutMs);
                      timeoutHandle.unref?.();
                      state.pendingTakeovers.set(leaseId, {
                        leaseId,
                        resolve: finish,
                        reject: rejectWait
                      });
                    });

                    try {
                      await this.callbackClient.callTool(
                        state.callback,
                        {
                          role: "worker",
                          ticketId: state.ticketId,
                          assignmentId: state.assignmentId,
                          tool: "sa_browser_takeover",
                          args: {
                            leaseId,
                            reason: payload.reason,
                            url: payload.url,
                            channel: payload.channel ?? "vnc",
                            message: payload.message,
                            ...(payload.screenshotBase64
                              ? { screenshotBase64: payload.screenshotBase64 }
                              : {}),
                            ...(payload.expiresAt ? { expiresAt: payload.expiresAt } : {})
                          }
                        },
                        controller.signal
                      );
                    } catch (err) {
                      cleanupWait();
                      waitPromise.catch(() => {});
                      throw err;
                    }

                    this.recordTrace({
                      role: "worker",
                      level: "info",
                      botId: state.botId,
                      sessionId: state.sessionId,
                      ticketId: state.ticketId,
                      assignmentId: state.assignmentId,
                      event: "worker.takeover_waiting",
                      summary: `等待人类接管浏览器（${payload.reason}）：${payload.url}`
                    });

                    return waitPromise;
                  }
                : undefined,
              callSource: "interactive",
              runId,
              onArtifactEmitted: (artifact) => {
                if (artifact.deliveryRole !== "intermediate") {
                  state.hasExplicitFinalDeliverableInTurn = true;
                }
                const p = this.callbackClient
                  .emitFact(state.callback, {
                    fact: "worker.artifact.emitted",
                    ticketId: state.ticketId,
                    artifact
                  })
                  .catch(() => {})
                  .finally(() => {
                    state.pendingFactPromises.delete(p);
                  });
                state.pendingFactPromises.add(p);
              },
              onFileWritten: (info) => {
                const rawNorm = normalizeLibraryFilePath(info.path);
                if (!rawNorm || isExcludedLibraryFilePath(rawNorm)) return;
                const workPrefix = `/work/${state.shortName}`;
                // info.path 始终来自以 workDirPath（/workspace/work/<shortName>）为根的 sessionFs，
                // 因此上报至工作区全局路径时必须始终拼接 workPrefix，避免与真实磁盘路径错位。
                const norm = normalizeLibraryFilePath(
                  `${workPrefix}${rawNorm.startsWith("/") ? rawNorm : `/${rawNorm}`}`
                );
                if (!norm || isExcludedLibraryFilePath(norm)) return;
                if (info.deliveryRole === "final") {
                  state.hasExplicitFinalDeliverableInTurn = true;
                }
                const baseName = norm.split("/").pop() || norm;
                const displayName = info.title?.trim() || baseName;
                const mimeType = inferMimeTypeFromFilename(baseName);
                const p = this.callbackClient
                  .emitFact(state.callback, {
                    fact: "worker.file.produced",
                    ticketId: state.ticketId,
                    file: {
                      fileId: `file_${crypto.randomBytes(8).toString("hex")}`,
                      path: norm,
                      name: displayName,
                      category: classifyLibraryCategoryFromPath(norm, mimeType),
                      mimeType,
                      sizeBytes: info.sizeBytes,
                      deliveryRole: info.deliveryRole,
                      ...(info.deliverableId ? { deliverableId: info.deliverableId } : {}),
                      createdAt: new Date().toISOString()
                    }
                  })
                  .catch(() => {})
                  .finally(() => {
                    state.pendingFactPromises.delete(p);
                  });
                state.pendingFactPromises.add(p);
              }
            });

            this.recordTrace({
              role: "worker",
              level: "info",
              botId: state.botId,
              sessionId: state.sessionId,
              ticketId: state.ticketId,
              assignmentId: state.assignmentId,
              event: "worker.turn_start",
              summary: `Worker 开始执行回合（模型 ${state.modelId ?? "默认"}）`
            });

            const result = await built.invoke(
              { messages },
              {
                configurable: { thread_id: `sa_worker_${state.ticketId}` },
                signal: controller.signal
              }
            );
            state.lastAssistantText = extractLastAiText(result);
            this.recordTrace({
              role: "worker",
              level: "info",
              botId: state.botId,
              sessionId: state.sessionId,
              ticketId: state.ticketId,
              assignmentId: state.assignmentId,
              event: "worker.turn_end",
              summary: state.hadReportInTurn ? "Worker 回合结束（已提交汇报）" : "Worker 回合结束"
            });
          } catch (err) {
            if (isAbortErr(err) || controller.signal.aborted) {
              aborted = true;
              break;
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            const safeErr = sanitizeDiagnosticText(errMsg, 500);
            state.lastError = safeErr;
            state.lastErrorAt = new Date().toISOString();
            this.recordTrace({
              role: "worker",
              level: "error",
              botId: state.botId,
              sessionId: state.sessionId,
              ticketId: state.ticketId,
              assignmentId: state.assignmentId,
              event: "worker.turn_error",
              summary: `Worker 执行失败：${safeErr ?? "未知错误"}`,
              ...(err instanceof Error && err.stack ? { detail: err.stack } : {})
            });
            await this.callbackClient
              .emitFact(state.callback, {
                fact: "turn.failed",
                ticketId: state.ticketId,
                assignmentId: state.assignmentId,
                error: errMsg.slice(0, 1000),
                transient: isTransientModelError(err)
              })
              .catch(() => {});
            aborted = true;
            break;
          } finally {
            await built?.cleanup?.().catch(() => {});
            if (state.controller === controller) {
              state.controller = undefined;
            }
          }
        }
      } finally {
        state.running = false;
        state.loopPromise = undefined;

        if (!aborted) {
          if (this.hasQueuedWork(state.sessionId)) {
            this.startWorkerLoop(state);
          } else if (this.bgJobs.hasRunningJobs(state.sessionId)) {
            if (state.browserDriver && state.browserDriver !== this.deps.driver.browser) {
              await state.browserDriver.close().catch(() => {});
              state.browserDriver = undefined;
            }
            this.enterSettling(state);
          } else {
            if (state.browserDriver && state.browserDriver !== this.deps.driver.browser) {
              await state.browserDriver.close().catch(() => {});
              state.browserDriver = undefined;
            }
            if (state.pendingFactPromises.size > 0) {
              await Promise.allSettled([...state.pendingFactPromises]);
            }
            await this.callbackClient
              .emitFact(state.callback, {
                fact: "turn.ended",
                ticketId: state.ticketId,
                assignmentId: state.assignmentId,
                lastAssistantText: state.lastAssistantText || undefined,
                hadReport: state.hadReportInTurn
              })
              .catch(() => {});
          }
        } else {
          // Worker 异常终止或被取消时，必须同步释放对应浏览器租约防止槽位泄漏
          if (state.pendingTakeovers.size > 0) {
            for (const pending of [...state.pendingTakeovers.values()]) {
              state.pendingTakeovers.delete(pending.leaseId);
              pending.resolve({ resolution: "aborted", note: "Worker 已终止" });
            }
          }
          state.earlyTakeoverResolutions.clear();
          if (state.browserDriver && state.browserDriver !== this.deps.driver.browser) {
            await state.browserDriver.close().catch(() => {});
            state.browserDriver = undefined;
          }
        }
        this.deps.onActivityChange?.();
      }
    })();

    state.loopPromise = loop;
  }

  /** 后台作业结束后把摘要送回原 Worker；作业所属派工已经换掉时直接丢弃。 */
  private handleBackgroundJobCompletion(
    state: WorkerSessionState,
    completion: BackgroundJobCompletion
  ): void {
    const current = this.workers.get(state.sessionId);
    if (!current || current.assignmentId !== state.assignmentId) return;

    this.recordTrace({
      role: "background_job",
      level: completion.job.status === "failed" ? "error" : "info",
      botId: state.botId,
      sessionId: state.sessionId,
      ticketId: state.ticketId,
      assignmentId: state.assignmentId,
      event: "bg_job.completed",
      summary: `后台作业 ${completion.job.jobId}（${completion.job.kind}）${completion.job.status === "completed" ? "完成" : completion.job.status === "failed" ? "失败" : "已停止"}：${completion.job.label}`,
      ...(completion.job.error ? { detail: completion.job.error } : {})
    });

    this.deps.mailbox.enqueue(state.sessionId, {
      steerId: `bg_done_${completion.job.jobId}`,
      content: completion.messageText,
      mode: state.running ? "steer" : "queue",
      source: "superagent",
      rawMessage: true
    });

    if (!state.running) {
      this.clearSettleTimer(state);
      state.settling = false;
      this.startWorkerLoop(state);
    }
  }

  /** 主回合先结束，留一段时间等后台作业；超时仍未结束就统一停掉。 */
  private enterSettling(state: WorkerSessionState): void {
    state.settling = true;
    this.clearSettleTimer(state);
    state.settleTimer = setTimeout(() => {
      state.settleTimer = undefined;
      state.settling = false;
      if (state.browserDriver && state.browserDriver !== this.deps.driver.browser) {
        void state.browserDriver.close().catch(() => {});
        state.browserDriver = undefined;
      }
      const killed = this.bgJobs.stopAllJobs(state.sessionId);
      if (killed > 0) {
        state.pendingInjects.push(
          `后台任务达到 30 分钟等待上限，系统已终止 ${killed} 个仍在运行的后台任务。`
        );
      }
      void this.callbackClient
        .emitFact(state.callback, {
          fact: "turn.ended",
          ticketId: state.ticketId,
          assignmentId: state.assignmentId,
          lastAssistantText: state.lastAssistantText || undefined,
          hadReport: state.hadReportInTurn
        })
        .catch(() => {});
      this.deps.onActivityChange?.();
    }, BACKGROUND_SETTLE_TIMEOUT_MS);
    state.settleTimer.unref?.();
  }

  /** 取消等待后台作业的计时器，避免停止后仍触发收尾。 */
  private clearSettleTimer(state: WorkerSessionState): void {
    if (state.settleTimer) {
      clearTimeout(state.settleTimer);
      state.settleTimer = undefined;
    }
  }
}
