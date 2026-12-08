import crypto from "node:crypto";
import path from "node:path";
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { createAgent } from "langchain";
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
  type SuperagentCallbackConfig
} from "@tracking-harness/superagent-core";
import { createAutoCompactionMiddleware } from "../middleware/context-compaction.js";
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

export interface WorkerFileWrittenInfo {
  path: string;
  sizeBytes: number;
  deliveryRole: ArtifactDeliveryRole;
  deliverableId?: string;
  title?: string;
}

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
  callSource: "interactive" | "routine";
  runId: string;
}

export interface BuiltWorkerAgent {
  invoke(input: { messages: BaseMessage[] }, config?: Record<string, unknown>): Promise<unknown>;
  cleanup?: () => Promise<void>;
}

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
  lastAssistantText: string;
  controller?: AbortController;
  loopPromise?: Promise<void>;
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

export class SuperagentAgentHost {
  private readonly routers = new Map<string, RouterSessionState>();
  private readonly workers = new Map<string, WorkerSessionState>();
  private readonly bgJobs = new SuperagentBackgroundJobManager();
  private readonly callbackClient: SuperagentCallbackClient;
  private readonly fallbackCheckpointer = new MemorySaver();

  constructor(private readonly deps: SuperagentAgentHostDeps) {
    this.callbackClient = deps.callbackClient ?? createHttpSuperagentCallbackClient();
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
      lastAssistantText: ""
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

    return { accepted: true, ...(deduplicated ? { deduplicated: true } : {}) };
  }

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
      this.deps.onActivityChange?.();
      return { stopped: true };
    }
    return { stopped: false };
  }

  async stopWorker(req: SandboxWorkerStopRequest): Promise<{ stopped: boolean }> {
    const state = this.workers.get(req.sessionId);
    if (!state) return { stopped: false };
    // 重试场景下若新 Assignment 已启动，禁止迟到的旧 Assignment 停止指令误杀新 Worker (#328)
    if (req.assignmentId && state.assignmentId !== req.assignmentId) {
      return { stopped: false };
    }
    this.clearSettleTimer(state);
    state.settling = false;
    this.bgJobs.stopAllJobs(req.sessionId);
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
    this.deps.onActivityChange?.();
    return { stopped: true };
  }

  async shutdownAll(timeoutMs = 10_000): Promise<void> {
    for (const r of this.routers.values()) {
      r.controller?.abort();
    }
    for (const w of this.workers.values()) {
      this.clearSettleTimer(w);
      w.settling = false;
      this.bgJobs.stopAllJobs(w.sessionId);
      w.controller?.abort();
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

  private hasQueuedWork(sessionId: string): boolean {
    return (
      this.deps.mailbox.hasPendingStep(sessionId) || this.deps.mailbox.hasPendingTurn(sessionId)
    );
  }

  private getCheckpointer(): BaseCheckpointSaver {
    return (
      (this.deps.driver.persistence.checkpointer as BaseCheckpointSaver | undefined) ??
      this.fallbackCheckpointer
    );
  }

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
              signal: controller.signal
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
              middleware: [steeringMiddleware, compactionMiddleware]
            });

            await (agent as unknown as BuiltWorkerAgent).invoke(
              { messages },
              {
                configurable: { thread_id: `sa_router_${state.botId}` },
                signal: controller.signal
              }
            );
          } catch (err) {
            if (isAbortErr(err)) break;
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
                    void this.callbackClient
                      .emitFact(state.callback, {
                        fact: "inputs.read",
                        ticketId: state.ticketId,
                        inputIds: ids
                      })
                      .catch(() => {});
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
              onReportSubmitted: () => {
                state.hadReportInTurn = true;
              },
              signal: controller.signal
            });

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
              callSource: "interactive",
              runId,
              onArtifactEmitted: (artifact) => {
                void this.callbackClient
                  .emitFact(state.callback, {
                    fact: "worker.artifact.emitted",
                    ticketId: state.ticketId,
                    artifact
                  })
                  .catch(() => {});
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
                const baseName = norm.split("/").pop() || norm;
                const displayName = info.title?.trim() || baseName;
                const mimeType = inferMimeTypeFromFilename(baseName);
                void this.callbackClient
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
                  .catch(() => {});
              }
            });

            const result = await built.invoke(
              { messages },
              {
                configurable: { thread_id: `sa_worker_${state.ticketId}` },
                signal: controller.signal
              }
            );
            state.lastAssistantText = extractLastAiText(result);
          } catch (err) {
            if (isAbortErr(err) || controller.signal.aborted) {
              aborted = true;
              break;
            }
            const errMsg = err instanceof Error ? err.message : String(err);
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
            this.enterSettling(state);
          } else {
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
        }
        this.deps.onActivityChange?.();
      }
    })();

    state.loopPromise = loop;
  }

  private handleBackgroundJobCompletion(
    state: WorkerSessionState,
    completion: BackgroundJobCompletion
  ): void {
    const current = this.workers.get(state.sessionId);
    if (!current || current.assignmentId !== state.assignmentId) return;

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

  private enterSettling(state: WorkerSessionState): void {
    state.settling = true;
    this.clearSettleTimer(state);
    state.settleTimer = setTimeout(() => {
      state.settleTimer = undefined;
      state.settling = false;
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

  private clearSettleTimer(state: WorkerSessionState): void {
    if (state.settleTimer) {
      clearTimeout(state.settleTimer);
      state.settleTimer = undefined;
    }
  }
}
