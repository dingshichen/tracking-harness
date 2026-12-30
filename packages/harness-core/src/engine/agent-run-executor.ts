import { AsyncLocalStorage } from "node:async_hooks";
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  type BaseMessage,
  type ToolMessage
} from "@langchain/core/messages";
import { Command, isInterrupted } from "@langchain/langgraph";
import {
  classifyLibraryCategoryFromPath,
  normalizePermissionMode,
  normalizeTracePolicy,
  resolveEffectiveTraceLevel,
  resolveModelInputModalities,
  type AttachmentRef,
  type IHarnessDriver,
  type InlineDiffComment,
  type PermissionMode,
  type ReasoningEffort,
  type RoutineDefinition,
  type TodoItem
} from "@tracking-harness/protocol";
import type { BackgroundTaskCompletionEvent } from "./background-task-manager.js";
import {
  AUTO_PERMISSION_CLASSIFIER_LC_SOURCE,
  AUTO_PERMISSION_CLASSIFIER_TAG
} from "../middleware/auto-permission-classifier.js";
import { RunExecutionTracer } from "../middleware/execution-tracer.js";
import type { PlanApprovalResumePayload } from "../middleware/plan-mode.js";
import {
  extractTodosFromUpdateValue,
  extractTodosFromWriteTodosToolCompletion,
  normalizeRawTodos,
  reconcileTodosOnRunCompletion,
  serializeTodosSignature
} from "../middleware/todo-sync.js";
import type { ToolApprovalResumePayload } from "../middleware/tool-permissions.js";
import { createChatModel, resolveReportedReasoningEffort } from "../models/provider-factory.js";
import { createId, nowIso } from "../utils/id.js";
import {
  extractGeneratedImagesFromMessage,
  extractReasoningAndTextFromMessage,
  ThinkTagStreamParser,
  ToolCallStreamAssembler
} from "../utils/stream-extractors.js";
import { extractTextContent, TurnUsageTracker } from "../utils/tokens.js";
import type { SessionAgentBuilder } from "./agent-builder.js";
import type { PendingInterruptInfo } from "./engine-types.js";
import {
  classifyToolCategory,
  findLastUserMessageId,
  formatToolMessageResultForEvent,
  reconstructChatHistoryMessagesWithAttachments,
  resolveEffectiveEvents,
  restoreInterruptedTurnState
} from "./event-history.js";
import type { ModelAndCatalogService } from "./model-and-catalog-service.js";
import {
  prepareHumanMessageForTurn,
  resolveExplicitSkillForTurn,
  resolveFsForRoot,
  syncPreSessionUploadsToSessionWorkspace
} from "./prompt-and-turn-input.js";
import type { SessionAndWorkspaceService } from "./session-and-workspace-service.js";
import type { SessionControlAndInterruptManager } from "./session-control-and-interrupts.js";
import type { SessionRuntimeState } from "./session-runtime-state.js";
import type { SettingsAndPolicyService } from "./settings-and-policy-service.js";
import type { UsageAndTraceService } from "./usage-and-trace-service.js";

/** 脱离 LangGraph 工具调用上下文的根异步上下文快照，确保自动唤醒回合作为顶层图执行。 */
const runInRootAsyncContext = AsyncLocalStorage.snapshot();

/** 识别后台任务自动唤醒通知对应的插话条目。 */
const isBackgroundWakeupSteer = (item: { steerId: string }): boolean =>
  item.steerId.startsWith("bg_done_");

/**
 * 负责核心流式图执行主循环（executeAgentGraph）、消息发送、运行中插话、中止、中断恢复、Side Chat 与例行任务触发。
 *
 * @author ding.shichen
 */
export class AgentRunExecutor {
  private readonly driver: IHarnessDriver;
  private readonly runtimeState: SessionRuntimeState;
  private readonly usageAndTraceService: UsageAndTraceService;
  private readonly settingsService: SettingsAndPolicyService;
  private readonly modelService: ModelAndCatalogService;
  private readonly controlManager: SessionControlAndInterruptManager;
  private readonly agentBuilder: SessionAgentBuilder;
  private readonly sessionService: SessionAndWorkspaceService;
  private readonly wakeupTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private static readonly WAKEUP_DEBOUNCE_MS = 250;

  constructor(deps: {
    driver: IHarnessDriver;
    runtimeState: SessionRuntimeState;
    usageAndTraceService: UsageAndTraceService;
    settingsService: SettingsAndPolicyService;
    modelService: ModelAndCatalogService;
    controlManager: SessionControlAndInterruptManager;
    agentBuilder: SessionAgentBuilder;
    sessionService: SessionAndWorkspaceService;
  }) {
    this.driver = deps.driver;
    this.runtimeState = deps.runtimeState;
    this.usageAndTraceService = deps.usageAndTraceService;
    this.settingsService = deps.settingsService;
    this.modelService = deps.modelService;
    this.controlManager = deps.controlManager;
    this.agentBuilder = deps.agentBuilder;
    this.sessionService = deps.sessionService;
  }

  /** 接受用户的一轮输入，领取控制权后异步启动代理图，立刻返回运行编号。 */
  async sendMessage(input: {
    sessionId: string;
    content: string;
    attachments?: AttachmentRef[];
    modelId?: string;
    permissionMode?: PermissionMode;
    reasoningEffort?: ReasoningEffort | null;
    skillId?: string;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ runId: string; accepted: boolean }> {
    const { session, release } = await this.controlManager.acquireSessionForMutation(
      input.sessionId
    );

    this.runtimeState.controlClaimingRuns.add(input.sessionId);
    const controller = new AbortController();
    let handedOffToGraph = false;
    try {
      // 先完成控制权声明，再向 session.list 暴露 running 状态，避免竞态期间返回无 controllerClientId 的 running 会话
      await this.controlManager.assertAndMaybeClaimControl(
        session,
        input.clientId,
        input.deviceLabel,
        { allowAutoClaimWhenIdle: true }
      );
      this.runtimeState.startingRuns.add(input.sessionId);
      this.runtimeState.activeAbortControllers.set(input.sessionId, controller);
      const settings = await this.settingsService.getRawSettings(session.workspaceRoot);
      const explicitSkill = await resolveExplicitSkillForTurn(
        this.driver,
        session.workspaceRoot,
        settings,
        input.content,
        input.skillId
      );
      const modelConfig = this.modelService.resolveModelConfig(
        settings,
        input.modelId || session.modelId,
        Boolean(input.modelId)
      );
      const attachments = input.attachments ?? [];
      await syncPreSessionUploadsToSessionWorkspace(
        this.driver,
        session.workspaceRoot,
        attachments
      );
      const runId = createId("run");
      const messageId = createId("msg_user");
      const humanMessage = await prepareHumanMessageForTurn(
        this.driver,
        modelConfig,
        messageId,
        input.content,
        attachments,
        session.workspaceRoot
      );

      if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(input.sessionId)) {
        await this.finalizeRoutineRun(input.sessionId, "error");
        return { runId, accepted: true };
      }

      if (input.modelId || input.permissionMode || input.reasoningEffort !== undefined) {
        await this.sessionService.updateSessionMode({
          sessionId: input.sessionId,
          modelId: input.modelId,
          permissionMode: input.permissionMode,
          reasoningEffort: input.reasoningEffort
        });
      }

      if (
        session.title === "新对话" ||
        session.title === "New conversation" ||
        session.title === "临时对话"
      ) {
        const compactTitle = (
          input.content.trim() ||
          attachments.map((a) => a.name).join(", ")
        ).slice(0, 48);
        if (compactTitle) {
          await this.driver.persistence.sessions.update(input.sessionId, {
            title: compactTitle,
            updatedAt: nowIso()
          });
        }
      }

      await this.runtimeState.emitEvent(input.sessionId, runId, {
        type: "message.user",
        messageId,
        content: input.content,
        attachments,
        ...(explicitSkill ? { skillId: explicitSkill.id } : {})
      });

      if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(input.sessionId)) {
        await this.finalizeRoutineRun(input.sessionId, "error");
        return { runId, accepted: true };
      }

      // 返回前先切换到 running，避免调用方或监听方观察到过时的 idle 状态
      await this.runtimeState.transitionStatus(input.sessionId, runId, "running");

      if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(input.sessionId)) {
        await this.finalizeRoutineRun(input.sessionId, "error");
        if (!this.runtimeState.deletedSessionIds.has(input.sessionId)) {
          await this.runtimeState.transitionStatus(
            input.sessionId,
            "abort",
            "paused",
            "Aborted by user"
          );
          await this.runtimeState.flushEmits(input.sessionId);
        }
        return { runId, accepted: true };
      }

      // 异步执行本轮处理，使 RPC 立即返回，同时通过 WS/SSE 推送事件
      handedOffToGraph = true;
      void this.executeAgentGraph(
        input.sessionId,
        runId,
        { messages: [humanMessage] },
        {
          userMessageId: messageId,
          userPromptPreview: input.content,
          activeSkillId: explicitSkill?.id,
          abortController: controller
        }
      );

      return { runId, accepted: true };
    } finally {
      if (
        !handedOffToGraph &&
        this.runtimeState.activeAbortControllers.get(input.sessionId) === controller
      ) {
        this.runtimeState.activeAbortControllers.delete(input.sessionId);
      }
      this.runtimeState.controlClaimingRuns.delete(input.sessionId);
      this.runtimeState.startingRuns.delete(input.sessionId);
      release();
      this.runtimeState.notifyIdleWaitersIfIdle();
    }
  }

  /** 把插话放进当前回合的收件箱，不新开一条用户消息。 */
  async steerTurn(
    sessionId: string,
    content: string,
    options?: { clientId?: string; deviceLabel?: string }
  ): Promise<{ steerId: string; queued: boolean }> {
    if (options?.clientId) {
      const session = await this.driver.persistence.sessions.get(sessionId);
      if (!session) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      await this.controlManager.assertAndMaybeClaimControl(
        session,
        options.clientId,
        options.deviceLabel,
        { allowAutoClaimWhenIdle: false }
      );
    }
    const steerId = createId("steer");
    this.runtimeState.steeringMailbox.enqueue(sessionId, { steerId, content });
    return { steerId, queued: true };
  }

  /** 中止正在跑的回合或等待中的中断（审批 / 澄清 / 接管，含重启后恢复态），收尾追踪并恢复可用状态。 */
  async abortRun(
    sessionId: string,
    options?: { clientId?: string; deviceLabel?: string }
  ): Promise<{ aborted: boolean }> {
    const session = await this.driver.persistence.sessions.get(sessionId);
    if (options?.clientId) {
      if (!session) {
        return { aborted: false };
      }
      await this.controlManager.assertAndMaybeClaimControl(
        session,
        options.clientId,
        options.deviceLabel,
        { allowAutoClaimWhenIdle: false }
      );
    }
    const controller = this.runtimeState.activeAbortControllers.get(sessionId);
    this.clearBackgroundWakeupTimer(sessionId);
    let pendingInterrupt = this.controlManager.getPendingInterrupt(sessionId);
    if (!controller) {
      const statusExpectedKind: PendingInterruptInfo["kind"] | undefined =
        session?.status === "awaiting_approval"
          ? "approval"
          : session?.status === "awaiting_clarification"
            ? "clarification"
            : session?.status === "awaiting_takeover"
              ? "takeover"
              : undefined;

      if (!pendingInterrupt && statusExpectedKind) {
        pendingInterrupt = await this.controlManager
          .ensurePendingInterrupt(sessionId, statusExpectedKind)
          .catch(() => undefined);
      }

      if (!pendingInterrupt && !statusExpectedKind) {
        return { aborted: false };
      }

      const isTakeover =
        pendingInterrupt?.kind === "takeover" || session?.status === "awaiting_takeover";
      const interruptId = pendingInterrupt?.interruptId;
      const activeTracer = this.runtimeState.activeRunTracers.get(sessionId);
      const runId = pendingInterrupt?.traceRunId ?? activeTracer?.runId ?? "abort";

      await this.controlManager.clearPendingInterrupt(sessionId);
      if (isTakeover) {
        if (this.driver.browser?.isTakeoverActive?.()) {
          await this.driver.browser.endTakeover?.("aborted").catch(() => {});
        }
        if (interruptId) {
          await this.runtimeState.emitEvent(sessionId, runId, {
            type: "takeover.resolved",
            interruptId,
            resolution: "aborted",
            note: "Aborted by user"
          });
        }
      }
      if (activeTracer) {
        this.runtimeState.activeRunTracers.delete(sessionId);
        await activeTracer.finish("aborted", { errorMessage: "Aborted by user" }).catch(() => {});
      }
      await this.finalizeRoutineRun(sessionId, "error");
      await this.runtimeState.transitionStatus(sessionId, runId, "idle", "Aborted by user");
      await this.runtimeState.flushEmits(sessionId);
      this.runtimeState.notifyIdleWaitersIfIdle();
      return { aborted: true };
    }
    controller.abort();
    this.runtimeState.activeAbortControllers.delete(sessionId);
    if (pendingInterrupt) {
      await this.controlManager.clearPendingInterrupt(sessionId);
      if (pendingInterrupt.kind === "takeover" && this.driver.browser?.isTakeoverActive?.()) {
        await this.driver.browser.endTakeover?.("aborted").catch(() => {});
      }
    }
    this.runtimeState.notifyIdleWaitersIfIdle();
    const activeTracer = this.runtimeState.activeRunTracers.get(sessionId);
    if (activeTracer) {
      this.runtimeState.activeRunTracers.delete(sessionId);
      await activeTracer.finish("aborted", { errorMessage: "Aborted by user" }).catch(() => {});
    }
    await this.finalizeRoutineRun(sessionId, "error");
    // 若回合仍在启动窗口（例如 session.status: running 事件尚未写完），不在此处阻塞等待 emitQueues，
    // 由启动路径感知 controller.signal.aborted 后立即完成状态收敛，避免与挂起的事件写入互相死锁。
    if (!this.runtimeState.startingRuns.has(sessionId)) {
      await this.runtimeState.transitionStatus(sessionId, "abort", "paused", "Aborted by user");
    }
    return { aborted: true };
  }

  /** 用用户的批准、修改或拒绝恢复被拦住的工具调用，并沿用原来的助手消息。 */
  async resumeApproval(input: {
    sessionId: string;
    interruptId: string;
    decision: "approve" | "edit" | "reject";
    editedArgs?: Record<string, unknown>;
    note?: string;
    rememberForSession?: boolean;
    switchPermissionMode?: PermissionMode;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ resumed: boolean }> {
    const pending = await this.controlManager.ensurePendingInterrupt(
      input.sessionId,
      "approval",
      input.interruptId
    );
    const normalizedSwitchMode =
      input.switchPermissionMode !== undefined
        ? normalizePermissionMode(input.switchPermissionMode)
        : undefined;
    if (normalizedSwitchMode && input.decision !== "reject") {
      this.settingsService.assertPermissionModeAllowed(normalizedSwitchMode);
    }
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (session) {
      await this.controlManager.assertAndMaybeClaimControl(
        session,
        input.clientId,
        input.deviceLabel,
        { allowAutoClaimWhenIdle: false }
      );
    }
    await this.controlManager.clearPendingInterrupt(input.sessionId);
    const existingTracer = this.runtimeState.activeRunTracers.get(input.sessionId);
    existingTracer?.markInterruptResolved();
    const runId = pending.traceRunId ?? existingTracer?.runId ?? createId("run");

    let command: Command;
    if (pending.approvalSource === "custom") {
      const resumePayload: ToolApprovalResumePayload & PlanApprovalResumePayload = {
        decision: input.decision,
        ...(input.editedArgs ? { editedArgs: input.editedArgs } : {}),
        ...(input.note ? { note: input.note } : {}),
        ...(input.rememberForSession ? { rememberForSession: true } : {}),
        ...(normalizedSwitchMode ? { switchPermissionMode: normalizedSwitchMode } : {})
      };
      const ids = pending.interruptIds ?? [pending.interruptId];
      command = new Command({
        resume:
          ids.length > 1
            ? Object.fromEntries(ids.map((id) => [id, resumePayload]))
            : resumePayload
      });
    } else {
      const count = Math.max(1, pending.hitlToolCount ?? 1);
      const decisions = Array.from({ length: count }, (_, idx) =>
        input.decision === "approve"
          ? { type: "approve" }
          : input.decision === "edit"
            ? {
                type: "edit",
                editedAction: {
                  name: pending.hitlToolNames?.[idx] ?? pending.hitlToolNames?.[0] ?? "tool",
                  args: input.editedArgs ?? {}
                }
              }
            : { type: "reject", message: input.note ?? "Rejected by user" }
      );
      command = new Command({ resume: { decisions } });
    }

    const controller = new AbortController();
    let handedOffToGraph = false;
    this.runtimeState.startingRuns.add(input.sessionId);
    this.runtimeState.activeAbortControllers.set(input.sessionId, controller);
    try {
      await this.runtimeState.transitionStatus(
        input.sessionId,
        runId,
        "running",
        "Approval resolved"
      );
      if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(input.sessionId)) {
        await this.finalizeRoutineRun(input.sessionId, "error");
        if (!this.runtimeState.deletedSessionIds.has(input.sessionId)) {
          await this.runtimeState.transitionStatus(
            input.sessionId,
            "abort",
            "paused",
            "Aborted by user"
          );
          await this.runtimeState.flushEmits(input.sessionId);
        }
        return { resumed: true };
      }
      handedOffToGraph = true;
      void this.executeAgentGraph(input.sessionId, runId, command, {
        reuseTracer: true,
        activeSkillId: pending.activeSkillId,
        resumeAssistantMessageId: pending.assistantMessageId,
        priorEmittedAiMessageIds: pending.emittedAiMessageIds,
        abortController: controller
      });
      return { resumed: true };
    } finally {
      if (
        !handedOffToGraph &&
        this.runtimeState.activeAbortControllers.get(input.sessionId) === controller
      ) {
        this.runtimeState.activeAbortControllers.delete(input.sessionId);
      }
      this.runtimeState.startingRuns.delete(input.sessionId);
      this.runtimeState.notifyIdleWaitersIfIdle();
    }
  }

  /** 把澄清卡片的答案交回代理，让被暂停的回合从同一位置继续。 */
  async resumeClarification(input: {
    sessionId: string;
    interruptId: string;
    answers: Record<string, string | string[]>;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ resumed: boolean }> {
    const pending = await this.controlManager.ensurePendingInterrupt(
      input.sessionId,
      "clarification",
      input.interruptId
    );
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (session) {
      await this.controlManager.assertAndMaybeClaimControl(
        session,
        input.clientId,
        input.deviceLabel,
        { allowAutoClaimWhenIdle: false }
      );
    }
    await this.controlManager.clearPendingInterrupt(input.sessionId);
    const existingTracer = this.runtimeState.activeRunTracers.get(input.sessionId);
    existingTracer?.markInterruptResolved();
    const runId = pending.traceRunId ?? existingTracer?.runId ?? createId("run");
    const controller = new AbortController();
    let handedOffToGraph = false;
    this.runtimeState.startingRuns.add(input.sessionId);
    this.runtimeState.activeAbortControllers.set(input.sessionId, controller);
    try {
      await this.runtimeState.transitionStatus(
        input.sessionId,
        runId,
        "running",
        "Clarification answered"
      );
      if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(input.sessionId)) {
        await this.finalizeRoutineRun(input.sessionId, "error");
        if (!this.runtimeState.deletedSessionIds.has(input.sessionId)) {
          await this.runtimeState.transitionStatus(
            input.sessionId,
            "abort",
            "paused",
            "Aborted by user"
          );
          await this.runtimeState.flushEmits(input.sessionId);
        }
        return { resumed: true };
      }
      handedOffToGraph = true;
      void this.executeAgentGraph(
        input.sessionId,
        runId,
        new Command({ resume: input.answers }),
        {
          reuseTracer: true,
          activeSkillId: pending.activeSkillId,
          resumeAssistantMessageId: pending.assistantMessageId,
          priorEmittedAiMessageIds: pending.emittedAiMessageIds,
          abortController: controller
        }
      );
      return { resumed: true };
    } finally {
      if (
        !handedOffToGraph &&
        this.runtimeState.activeAbortControllers.get(input.sessionId) === controller
      ) {
        this.runtimeState.activeAbortControllers.delete(input.sessionId);
      }
      this.runtimeState.startingRuns.delete(input.sessionId);
      this.runtimeState.notifyIdleWaitersIfIdle();
    }
  }

  /** 用户结束浏览器接管后恢复或放弃当前回合。 */
  async resumeTakeover(input: {
    sessionId: string;
    interruptId: string;
    resolution: "resumed" | "aborted";
    note?: string;
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{ resumed: boolean }> {
    const pending = await this.controlManager.ensurePendingInterrupt(
      input.sessionId,
      "takeover",
      input.interruptId
    );
    const session = await this.driver.persistence.sessions.get(input.sessionId);
    if (session) {
      await this.controlManager.assertAndMaybeClaimControl(
        session,
        input.clientId,
        input.deviceLabel,
        {
          allowAutoClaimWhenIdle: false,
          allowAutoClaimWhenAwaitingTakeover: true
        }
      );
    }
    await this.controlManager.clearPendingInterrupt(input.sessionId);
    const existingTracer = this.runtimeState.activeRunTracers.get(input.sessionId);
    existingTracer?.markInterruptResolved();
    const runId = pending.traceRunId ?? existingTracer?.runId ?? createId("run");

    await this.runtimeState.emitEvent(input.sessionId, runId, {
      type: "takeover.resolved",
      interruptId: input.interruptId,
      resolution: input.resolution,
      note: input.note
    });

    const controller = new AbortController();
    let handedOffToGraph = false;
    this.runtimeState.startingRuns.add(input.sessionId);
    this.runtimeState.activeAbortControllers.set(input.sessionId, controller);
    try {
      await this.runtimeState.transitionStatus(
        input.sessionId,
        runId,
        "running",
        "Takeover resolved"
      );
      await this.runtimeState.flushEmits(input.sessionId);
      if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(input.sessionId)) {
        await this.finalizeRoutineRun(input.sessionId, "error");
        if (!this.runtimeState.deletedSessionIds.has(input.sessionId)) {
          await this.runtimeState.transitionStatus(
            input.sessionId,
            "abort",
            "paused",
            "Aborted by user"
          );
          await this.runtimeState.flushEmits(input.sessionId);
        }
        return { resumed: true };
      }
      handedOffToGraph = true;
      void this.executeAgentGraph(
        input.sessionId,
        runId,
        new Command({
          resume: {
            resolution: input.resolution,
            note: input.note
          }
        }),
        {
          reuseTracer: true,
          activeSkillId: pending.activeSkillId,
          resumeAssistantMessageId: pending.assistantMessageId,
          priorEmittedAiMessageIds: pending.emittedAiMessageIds,
          abortController: controller
        }
      ).finally(() => {
        // 兜底：若恢复重跑的浏览器操作不再命中 blocker 而未再次经过 performTakeover，确保关闭残余接管 VNC 并落盘登录态；
        // 若恢复后再次触发了新一轮人工接管中断（如扫码后触发 MFA），严禁误关新接管 VNC！
        const nextPending = this.controlManager.getPendingInterrupt(input.sessionId);
        if (nextPending?.kind !== "takeover" && this.driver.browser?.isTakeoverActive?.()) {
          void this.driver.browser.endTakeover?.(input.resolution).catch(() => {});
        }
      });
      return { resumed: true };
    } finally {
      if (
        !handedOffToGraph &&
        this.runtimeState.activeAbortControllers.get(input.sessionId) === controller
      ) {
        this.runtimeState.activeAbortControllers.delete(input.sessionId);
      }
      this.runtimeState.startingRuns.delete(input.sessionId);
      this.runtimeState.notifyIdleWaitersIfIdle();
    }
  }

  /**
   * 临时 side-thread 问答：继承主线程的只读上下文与当前侧边对话历史，但不写入主线程检查点状态，
   * 且全程计入引擎在途活动，确保平滑排空不会提前判定为空闲。
   *
   * @author ding.shichen
   */
  async runSideChat(input: {
    sessionId: string;
    sideChatId: string;
    prompt: string;
    history?: Array<{ role: "user" | "assistant"; content: string }>;
    signal?: AbortSignal;
  }): Promise<{ sideChatId: string; answer: string }> {
    const runId = createId("side");
    this.runtimeState.activeSideChatRuns.add(runId);
    this.runtimeState.touchActivity();
    try {
      const session = await this.driver.persistence.sessions.get(input.sessionId);
      if (!session) {
        throw new Error(`Session not found: ${input.sessionId}`);
      }
      const settings = await this.settingsService.getRawSettings();
      const target = this.modelService.resolveModelExecutionTarget(settings, session.modelId);
      const sideModelConfig = this.modelService.resolveSessionModelConfig(target.config, session);
      const model = createChatModel(
        sideModelConfig,
        this.modelService.createModelFactoryOptionsForTarget(
          target,
          input.sessionId,
          "interactive",
          Boolean(session.isEphemeral),
          undefined,
          undefined,
          resolveReportedReasoningEffort(sideModelConfig)
        )
      );

      const existingEvents = await this.driver.persistence.events.readAfter(input.sessionId, 0);
      const effectiveTurnEvents = resolveEffectiveEvents(existingEvents).filter(
        (env) =>
          env.event.type === "message.user" ||
          env.event.type === "message.completed" ||
          (env.event.type === "background_task.completed" && !env.event.stoppedByUser)
      );
      const reconstructedHistory = await reconstructChatHistoryMessagesWithAttachments(
        effectiveTurnEvents.slice(-30),
        {
          driver: this.driver,
          workspaceRoot: session.workspaceRoot,
          supportsVision: resolveModelInputModalities(sideModelConfig).includes("image")
        }
      );
      const sideChatHistoryMessages: BaseMessage[] = [];
      for (const turn of (input.history ?? []).slice(-30)) {
        if (!turn.content.trim()) continue;
        sideChatHistoryMessages.push(
          turn.role === "assistant"
            ? new AIMessage(turn.content)
            : new HumanMessage(turn.content)
        );
      }
      const contextMessages: BaseMessage[] = [
        new SystemMessage(
          "You are answering a temporary Side Chat question. Use the main conversation context and any prior Side Chat turns to explain or verify concepts concisely. Do not mutate files or claim edits."
        ),
        ...reconstructedHistory,
        ...sideChatHistoryMessages,
        new HumanMessage(input.prompt)
      ];

      if (input.signal?.aborted) {
        const abortErr = new Error("Side chat request aborted.");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      let fullAnswer = "";
      const usageTracker = new TurnUsageTracker();
      const stream = await model.stream(
        contextMessages,
        input.signal ? { signal: input.signal } : undefined
      );
      for await (const chunk of stream) {
        if (input.signal?.aborted) {
          const abortErr = new Error("Side chat request aborted.");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        usageTracker.recordStreamChunk(chunk, { run_id: runId });
        const piece = extractTextContent(chunk.content);
        if (piece) {
          fullAnswer += piece;
          await this.runtimeState.emitEvent(input.sessionId, runId, {
            type: "sidechat.delta",
            sideChatId: input.sideChatId,
            delta: piece,
            done: false
          });
        }
      }
      const sideCounts = usageTracker.summarize();
      if (sideCounts.totalTokens > 0) {
        const sideUsage = this.usageAndTraceService.buildTurnTokenUsageSummary(sideCounts, target);
        await this.runtimeState.emitEvent(input.sessionId, runId, {
          type: "usage.recorded",
          usage: sideUsage
        });
        await this.usageAndTraceService.recordLocalUsage(sideUsage).catch(() => {});
      }
      await this.runtimeState.emitEvent(input.sessionId, runId, {
        type: "sidechat.delta",
        sideChatId: input.sideChatId,
        delta: "",
        done: true
      });
      await this.runtimeState.flushEmits(input.sessionId);

      return { sideChatId: input.sideChatId, answer: fullAnswer };
    } finally {
      this.runtimeState.activeSideChatRuns.delete(runId);
      this.runtimeState.notifyIdleWaitersIfIdle();
    }
  }

  /** 把行内 Diff 批注整理成一条修订请求，等主回合空闲后再发送。 */
  async submitDiffComments(
    sessionId: string,
    comments: InlineDiffComment[]
  ): Promise<{ runId: string; accepted: boolean }> {
    const session = await this.driver.persistence.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (session.status !== "idle" || this.runtimeState.activeAbortControllers.has(sessionId)) {
      throw new Error("当前回合进行中，请在回合结束后再提交 Diff 批注");
    }

    const formatted = comments
      .map((c, idx) => `${idx + 1}. \`${c.filePath}:${c.line}\` (${c.side}): ${c.comment}`)
      .join("\n");
    return this.sendMessage({
      sessionId,
      content: `Please revise the code changes based on these inline review comments:\n\n${formatted}`
    });
  }

  /** 为定时、Webhook 或手动例行任务新建会话并立刻跑它的提示词。 */
  async triggerRoutine(
    routine: RoutineDefinition,
    trigger: "cron" | "webhook" | "manual" = "manual"
  ): Promise<{ sessionId: string; runId: string }> {
    if (trigger === "cron" && !routine.enabled) {
      throw new Error(`Routine is paused or disabled: ${routine.id}`);
    }
    if (trigger === "webhook") {
      if (!routine.enabled) {
        throw new Error(`Routine is paused or disabled: ${routine.id}`);
      }
      if (!routine.webhookEnabled) {
        throw new Error(`Webhook trigger is disabled for routine: ${routine.id}`);
      }
    }

    const settings = await this.settingsService.getRawSettings();
    const managedCtx = this.settingsService.getManagedContext();
    const allowedModes = managedCtx?.managed ? managedCtx.policy?.allowedPermissionModes : undefined;
    const preferredMode: PermissionMode =
      !allowedModes || allowedModes.includes("auto") ? "auto" : settings.permissionMode;

    const session = await this.sessionService.createSession({
      title: `Routine: ${routine.name}`,
      permissionMode: preferredMode
    });
    this.runtimeState.routineRunIds.add(session.id);

    const routineRunToken = createId("routine_exec");
    this.runtimeState.latestRoutineRunTokens.set(routine.id, routineRunToken);
    this.runtimeState.activeRoutineRuns.set(session.id, {
      routineId: routine.id,
      token: routineRunToken
    });

    const latestRoutine =
      (await this.driver.persistence.routines.get(routine.id).catch(() => null)) ?? routine;
    if (this.runtimeState.latestRoutineRunTokens.get(routine.id) === routineRunToken) {
      await this.driver.persistence.routines.upsert({
        ...latestRoutine,
        lastRunAt: nowIso(),
        lastStatus: "running"
      });
    }

    const preRunId = createId("routine_run");
    await this.runtimeState.emitEvent(session.id, preRunId, {
      type: "routine.triggered",
      routineId: routine.id,
      routineName: routine.name,
      trigger
    });

    try {
      const sendRes = await this.sendMessage({
        sessionId: session.id,
        content: routine.prompt
      });
      return { sessionId: session.id, runId: sendRes.runId };
    } catch (err) {
      await this.finalizeRoutineRun(session.id, "error");
      throw err;
    }
  }

  /**
   * 回写与指定会话绑定的本地例行任务终态；仅当本次运行仍是该例行任务最新一次触发时更新，
   * 避免旧一次运行的延迟收尾覆盖更新一次运行的运行中或终态结果。
   * @author ding.shichen
   */
  private async finalizeRoutineRun(
    sessionId: string,
    outcome: "success" | "error"
  ): Promise<void> {
    const binding = this.runtimeState.activeRoutineRuns.get(sessionId);
    if (!binding) return;
    this.runtimeState.activeRoutineRuns.delete(sessionId);

    if (this.runtimeState.latestRoutineRunTokens.get(binding.routineId) !== binding.token) {
      return;
    }
    const existing = await this.driver.persistence.routines
      .get(binding.routineId)
      .catch(() => null);
    if (!existing) {
      return;
    }
    if (this.runtimeState.latestRoutineRunTokens.get(binding.routineId) !== binding.token) {
      return;
    }
    await this.driver.persistence.routines
      .upsert({
        ...existing,
        lastStatus: outcome
      })
      .catch(() => {});
  }

  /** 清除挂起的后台任务自动唤醒防抖计时器。 */
  clearBackgroundWakeupTimer(sessionId: string): void {
    const timer = this.wakeupTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.wakeupTimers.delete(sessionId);
    }
  }

  /**
   * 处理后台任务结束回调：
   * - 用户手动停止的任务仅记录状态，不触发自动唤醒；
   * - 会话运行中或中断等待中：投递至 stepQueues 在下次模型调用前注入；
   * - 会话处于暂停/错误态：静默暂存，不打断用户暂停意图；
   * - 会话空闲：排入 turnQueues 并经短防抖窗口合并后自动唤醒新回合继续处理。
   *
   * @author ding.shichen
   */
  handleBackgroundTaskCompletion(completion: BackgroundTaskCompletionEvent): void {
    const { sessionId, task, stoppedByUser, notificationText } = completion;
    if (stoppedByUser || this.runtimeState.deletedSessionIds.has(sessionId)) {
      return;
    }

    const steerId = `bg_done_${task.taskId}`;
    const isBusy = this.runtimeState.isSessionBusy(sessionId);
    const hasInterrupt = Boolean(this.controlManager.getPendingInterrupt(sessionId));

    if (isBusy || hasInterrupt) {
      this.runtimeState.steeringMailbox.enqueue(sessionId, {
        steerId,
        content: notificationText,
        mode: "steer",
        source: "superagent",
        rawMessage: true
      });
      return;
    }

    this.runtimeState.steeringMailbox.enqueue(sessionId, {
      steerId,
      content: notificationText,
      mode: "queue",
      source: "superagent",
      rawMessage: true
    });
    this.scheduleBackgroundWakeup(sessionId);
  }

  /** 为空闲会话安排短防抖窗口合并同时结束的多个后台任务通知。 */
  private scheduleBackgroundWakeup(sessionId: string): void {
    if (this.runtimeState.deletedSessionIds.has(sessionId)) return;
    if (this.wakeupTimers.has(sessionId)) return;
    runInRootAsyncContext(() => {
      const timer = setTimeout(() => {
        this.wakeupTimers.delete(sessionId);
        void this.triggerBackgroundWakeupTurn(sessionId);
      }, AgentRunExecutor.WAKEUP_DEBOUNCE_MS);
      timer.unref?.();
      this.wakeupTimers.set(sessionId, timer);
    });
  }

  /** 由后台任务完成事件触发的自动唤醒回合（不写入伪 message.user 事件）。 */
  private async triggerBackgroundWakeupTurn(sessionId: string): Promise<void> {
    if (this.runtimeState.deletedSessionIds.has(sessionId)) return;
    if (this.controlManager.getPendingInterrupt(sessionId)) return;
    if (!this.runtimeState.tryAcquireSessionMutation(sessionId)) {
      return;
    }

    try {
      if (
        this.runtimeState.deletedSessionIds.has(sessionId) ||
        this.controlManager.getPendingInterrupt(sessionId)
      ) {
        return;
      }

      const session = await this.driver.persistence.sessions.get(sessionId);
      if (!session || session.status !== "idle") {
        // 用户主动暂停（paused）或错误态不强行唤醒；将待投递消息转为 step 队列待用户下次对话带入
        const deferred = this.runtimeState.steeringMailbox.drainNextTurn(sessionId);
        for (const item of deferred) {
          this.runtimeState.steeringMailbox.enqueue(sessionId, {
            ...item,
            mode: "steer"
          });
        }
        return;
      }

      const queuedTurn = this.runtimeState.steeringMailbox.drainNextTurn(sessionId);
      // 仅取出后台任务完成通知，普通用户插话留在 step 队列中由 SteeringMiddleware 在模型调用前原子消费一次
      const lingeringStep = this.runtimeState.steeringMailbox.drainMatching(
        sessionId,
        isBackgroundWakeupSteer
      );
      const pending = [...lingeringStep, ...queuedTurn];
      if (pending.length === 0) return;

      const controller = new AbortController();
      let handedOffToGraph = false;
      this.runtimeState.startingRuns.add(sessionId);
      this.runtimeState.activeAbortControllers.set(sessionId, controller);
      try {
        const runId = createId("run_bg");
        const combinedContent = pending.map((item) => item.content).join("\n\n");
        const wakeupMessage = new HumanMessage({
          id: createId("msg_bg_wakeup"),
          content: combinedContent
        });

        await this.runtimeState.transitionStatus(
          sessionId,
          runId,
          "running",
          "Background task completed"
        );

        if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(sessionId)) {
          if (!this.runtimeState.deletedSessionIds.has(sessionId)) {
            await this.runtimeState.transitionStatus(
              sessionId,
              "abort",
              "paused",
              "Aborted by user"
            );
            await this.runtimeState.flushEmits(sessionId);
          }
          return;
        }

        handedOffToGraph = true;
        void this.executeAgentGraph(
          sessionId,
          runId,
          { messages: [wakeupMessage] },
          {
            userPromptPreview: "[后台任务完成通知]",
            isBackgroundWakeup: true,
            abortController: controller
          }
        );
      } catch {
        // 唤醒失败时回退到 idle，避免卡在异常态
        await this.runtimeState.transitionStatus(sessionId, "bg_wakeup_err", "idle").catch(() => {});
      } finally {
        if (
          !handedOffToGraph &&
          this.runtimeState.activeAbortControllers.get(sessionId) === controller
        ) {
          this.runtimeState.activeAbortControllers.delete(sessionId);
        }
        this.runtimeState.startingRuns.delete(sessionId);
        this.runtimeState.notifyIdleWaitersIfIdle();
      }
    } finally {
      this.runtimeState.releaseSessionMutation(sessionId);
    }
  }

  /** 驱动一轮代理图直到完成、中断或失败，并把文本、工具和用量写成事件。 */
  async executeAgentGraph(
    sessionId: string,
    runId: string,
    input: { messages: BaseMessage[] } | Command,
    meta?: {
      userMessageId?: string;
      reuseTracer?: boolean;
      userPromptPreview?: string;
      activeSkillId?: string;
      resumeAssistantMessageId?: string;
      priorEmittedAiMessageIds?: string[];
      isBackgroundWakeup?: boolean;
      abortController?: AbortController;
    }
  ): Promise<void> {
    const controller = meta?.abortController ?? new AbortController();
    if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(sessionId)) {
      if (this.runtimeState.activeAbortControllers.get(sessionId) === controller) {
        this.runtimeState.activeAbortControllers.delete(sessionId);
      }
      await this.finalizeRoutineRun(sessionId, "error");
      this.runtimeState.notifyIdleWaitersIfIdle();
      return;
    }
    this.runtimeState.activeAbortControllers.set(sessionId, controller);
    const session = await this.driver.persistence.sessions.get(sessionId);
    if (!session) {
      if (this.runtimeState.activeAbortControllers.get(sessionId) === controller) {
        this.runtimeState.activeAbortControllers.delete(sessionId);
      }
      this.runtimeState.notifyIdleWaitersIfIdle();
      return;
    }

    let tracer: RunExecutionTracer | undefined;
    let sawInterrupt = false;

    try {
      await this.runtimeState.transitionStatus(sessionId, runId, "running");

      const settings = await this.settingsService.getRawSettings();
      const modelTarget = this.modelService.resolveModelExecutionTarget(settings, session.modelId);

      const existingTracer = meta?.reuseTracer
        ? this.runtimeState.activeRunTracers.get(sessionId)
        : undefined;
      if (existingTracer) {
        tracer = existingTracer;
      } else {
        const policy = normalizeTracePolicy(settings.tracePolicy);
        const resolvedLevel = resolveEffectiveTraceLevel(policy, process.env.HARNESS_TRACE_LEVEL);
        if (resolvedLevel.expired && policy.enabled) {
          void this.settingsService
            .updateSettings({
              tracePolicy: { enabled: false, enabledAt: null }
            })
            .catch(() => {});
        }
        tracer = new RunExecutionTracer({
          runId,
          sessionId,
          traceLevel: resolvedLevel.level,
          maxPayloadChars: policy.maxPayloadChars,
          maxStorageBytes: policy.maxStorageMb * 1024 * 1024,
          echoDetailToStdout: policy.echoDetailToStdout,
          userPromptPreview: meta?.userPromptPreview ?? "",
          modelTarget: {
            provider: modelTarget.config.provider,
            modelId: modelTarget.config.id,
            modelKey: modelTarget.config.model,
            modelLabel: modelTarget.config.label || modelTarget.config.model,
            source: this.usageAndTraceService.resolveTokenUsageSource(modelTarget)
          },
          tracesRepo: this.driver.persistence.traces,
          logger: this.usageAndTraceService.getTraceLogger(),
          emit: (event) => {
            void this.runtimeState.emitEvent(sessionId, runId, event);
          },
          classifyToolCategory
        });
        this.runtimeState.activeRunTracers.set(sessionId, tracer);
        tracer.start();
      }

      const editedToolArgs = new Map<string, Record<string, unknown>>();
      const failedLlmRunIds = new Set<string>();
      let fallbackRetryTriggered = false;
      const fallbackTrackingCallback = BaseCallbackHandler.fromMethods({
        handleLLMError(_err: unknown, llmRunId: string) {
          if (typeof llmRunId === "string" && llmRunId) {
            failedLlmRunIds.add(llmRunId);
          }
        }
      });
      const { agent, existingEvents, cleanupMcp } = await this.agentBuilder.buildAgentForSession(
        session,
        settings,
        modelTarget,
        {
          runId: tracer.runId,
          activeSkillId: meta?.activeSkillId,
          onToolArgsEdited: (toolCallId, args) => editedToolArgs.set(toolCallId, args),
          onModelFallbackRetry: () => {
            fallbackRetryTriggered = true;
          }
        }
      );
      const turnUserMessageId =
        meta?.userMessageId ?? findLastUserMessageId(resolveEffectiveEvents(existingEvents));

      const stream = await agent.stream(input as never, {
        configurable: { thread_id: sessionId },
        streamMode: ["messages", "updates"],
        subgraphs: true,
        callbacks: [tracer.callbackHandler, fallbackTrackingCallback],
        signal: controller.signal
      });

      const effectiveExistingEvents = resolveEffectiveEvents(existingEvents);
      const isResumingTurn = Boolean(meta?.reuseTracer || meta?.resumeAssistantMessageId);
      const restoredTurnState = isResumingTurn
        ? restoreInterruptedTurnState(effectiveExistingEvents, meta?.resumeAssistantMessageId)
        : null;
      const assistantMessageId =
        restoredTurnState?.assistantMessageId ??
        meta?.resumeAssistantMessageId ??
        createId("msg_ast");
      let accumulatedText = restoredTurnState?.accumulatedText ?? "";
      let accumulatedReasoning = restoredTurnState?.accumulatedReasoning ?? "";
      const toolStartTimes = new Map<string, number>();
      const completedToolCallIds = new Set<string>(
        effectiveExistingEvents.flatMap((env) =>
          env.event.type === "tool.completed" ? [env.event.toolCallId] : []
        )
      );
      let latestTodos: TodoItem[] = [];
      for (const env of effectiveExistingEvents) {
        if (env.event.type === "todo.updated") {
          latestTodos = env.event.items;
        }
      }
      let todosTouchedInRun = false;
      let executedToolInRun = false;
      let lastEmittedTodosSignature = serializeTodosSignature(latestTodos);
      const emitTodosIfChanged = async (items: TodoItem[]): Promise<void> => {
        const nextSignature = serializeTodosSignature(items);
        if (nextSignature === lastEmittedTodosSignature) return;
        latestTodos = items;
        lastEmittedTodosSignature = nextSignature;
        await this.runtimeState.emitEvent(sessionId, runId, {
          type: "todo.updated",
          items
        });
      };
      const activeTaskToolCallIds: string[] = [
        ...(restoredTurnState?.activeTaskToolCallIds.filter(
          (id) => !completedToolCallIds.has(id)
        ) ?? [])
      ];
      const subgraphParentToolCallIdByNs = new Map<string, string>();
      const toolAssembler = new ToolCallStreamAssembler();
      if (restoredTurnState) {
        for (const [toolCallId, info] of restoredTurnState.startedTools.entries()) {
          toolAssembler.seedExistingToolCall(toolCallId, info.toolName, info.args);
          toolStartTimes.set(toolCallId, info.startedAtMs);
        }
      }
      const thinkParser = new ThinkTagStreamParser();
      const streamedMessageIds = new Set<string>();
      const emittedImageMessageIds = new Set<string>();
      const subThinkParsersByParent = new Map<string, ThinkTagStreamParser>();
      const subActiveStepKeyByParent = new Map<string, string>();
      const subStepHadStreamByParent = new Map<string, boolean>();
      const streamedSubAiMsgIds = new Set<string>();
      const priorEmittedAiMessageIds = new Set<string>(meta?.priorEmittedAiMessageIds ?? []);
      const currentRunEmittedAiMessageIds = new Set<string>(meta?.priorEmittedAiMessageIds ?? []);
      const isHitlAfterModelNode = (nodeName: unknown): boolean =>
        typeof nodeName === "string" && nodeName.includes("HumanInTheLoopMiddleware");
      const isInternalNonStreamMessage = (metaRec: Record<string, unknown>): boolean => {
        if (
          metaRec.lc_source === AUTO_PERMISSION_CLASSIFIER_LC_SOURCE ||
          metaRec.lc_source === "summarization"
        ) {
          return true;
        }
        const tags = Array.isArray(metaRec.tags) ? metaRec.tags : undefined;
        return Boolean(
          tags?.some(
            (tag) =>
              tag === "langsmith:nostream" ||
              tag === "nostream" ||
              tag === AUTO_PERMISSION_CLASSIFIER_TAG
          )
        );
      };
      const areAllDirectToolCallsAlreadyStarted = (msg: BaseMessage): boolean => {
        const calls = (msg as AIMessage).tool_calls;
        if (!Array.isArray(calls) || calls.length === 0) return false;
        return calls.every((tc) => {
          const id = typeof tc?.id === "string" ? tc.id.trim() : "";
          return Boolean(id) && toolAssembler.hasStarted(id);
        });
      };
      let activeAiStepKey = "";
      let currentStepHadStream = false;
      let currentSegmentIndex = restoredTurnState?.currentSegmentIndex ?? 0;
      let currentSegmentKind: "none" | "activity" | "text" =
        restoredTurnState?.currentSegmentKind ?? "none";
      const usageTracker = new TurnUsageTracker();
      let emittedAssistantMessage = false;

      interface RootAttemptBaseline {
        runId: string;
        textLen: number;
        reasoningLen: number;
        segmentIndex: number;
        segmentKind: "none" | "activity" | "text";
        emittedDelta: boolean;
        streamedMsgIds: Set<string>;
        stepKeys: Set<string>;
        usageStepKeys: Set<string>;
      }
      let activeRootAttempt: RootAttemptBaseline | null = null;

      const resolveSegmentFor = (kind: "activity" | "text"): number => {
        if (currentSegmentKind === "none") {
          currentSegmentKind = kind;
          return currentSegmentIndex;
        }
        if (currentSegmentKind !== kind) {
          currentSegmentIndex += 1;
          currentSegmentKind = kind;
        }
        return currentSegmentIndex;
      };

      const DELTA_COALESCE_INTERVAL_MS = 50;
      const DELTA_COALESCE_MAX_CHARS = 512;
      let pendingRootDelta: {
        kind: "reasoning" | "text";
        segmentIndex: number;
        buffer: string;
      } | null = null;
      let pendingRootDeltaTimer: ReturnType<typeof setTimeout> | null = null;

      const clearPendingRootDeltaTimer = (): void => {
        if (pendingRootDeltaTimer) {
          clearTimeout(pendingRootDeltaTimer);
          pendingRootDeltaTimer = null;
        }
      };

      const flushRootDeltaBuffers = async (): Promise<void> => {
        clearPendingRootDeltaTimer();
        const current = pendingRootDelta;
        if (!current || !current.buffer) {
          pendingRootDelta = null;
          return;
        }
        pendingRootDelta = null;
        if (activeRootAttempt) {
          activeRootAttempt.emittedDelta = true;
        }
        if (current.kind === "reasoning") {
          await this.runtimeState.emitEvent(sessionId, runId, {
            type: "reasoning.delta",
            messageId: assistantMessageId,
            delta: current.buffer,
            segmentIndex: current.segmentIndex
          });
        } else {
          await this.runtimeState.emitEvent(sessionId, runId, {
            type: "token.delta",
            messageId: assistantMessageId,
            delta: current.buffer,
            segmentIndex: current.segmentIndex
          });
        }
      };

      const rollbackFailedRootAttempt = async (): Promise<void> => {
        clearPendingRootDeltaTimer();
        pendingRootDelta = null;
        thinkParser.reset();
        const attempt = activeRootAttempt;
        activeRootAttempt = null;
        fallbackRetryTriggered = false;
        activeAiStepKey = "";
        currentStepHadStream = false;
        if (!attempt) return;

        accumulatedText = accumulatedText.slice(0, attempt.textLen);
        accumulatedReasoning = accumulatedReasoning.slice(0, attempt.reasoningLen);
        currentSegmentIndex = attempt.segmentIndex;
        currentSegmentKind = attempt.segmentKind;

        for (const msgId of attempt.streamedMsgIds) {
          streamedMessageIds.delete(msgId);
        }
        for (const stepKey of attempt.stepKeys) {
          const discardedToolIds = toolAssembler.discardStep(stepKey);
          for (const toolId of discardedToolIds) {
            toolStartTimes.delete(toolId);
            const taskIdx = activeTaskToolCallIds.lastIndexOf(toolId);
            if (taskIdx >= 0) {
              activeTaskToolCallIds.splice(taskIdx, 1);
            }
          }
        }
        for (const usageKey of attempt.usageStepKeys) {
          usageTracker.clearStep(usageKey);
        }

        if (attempt.emittedDelta) {
          await this.runtimeState.emitEvent(sessionId, runId, {
            type: "message.reset",
            messageId: assistantMessageId,
            content: accumulatedText,
            ...(accumulatedReasoning ? { reasoning: accumulatedReasoning } : {}),
            segmentIndex: currentSegmentIndex,
            segmentKind: currentSegmentKind,
            reason: "model_fallback"
          });
        }
      };

      const scheduleRootDeltaFlush = (): void => {
        if (pendingRootDeltaTimer) return;
        pendingRootDeltaTimer = setTimeout(() => {
          pendingRootDeltaTimer = null;
          void flushRootDeltaBuffers();
        }, DELTA_COALESCE_INTERVAL_MS);
        pendingRootDeltaTimer.unref?.();
      };

      const enqueueRootDelta = async (
        kind: "reasoning" | "text",
        segmentIndex: number,
        delta: string
      ): Promise<void> => {
        if (!delta) return;
        // 思考分片遇到 `**` 开头时先刷出已有缓冲，完整保留前端加粗小节换行边界检测
        if (
          pendingRootDelta &&
          (pendingRootDelta.kind !== kind ||
            pendingRootDelta.segmentIndex !== segmentIndex ||
            (kind === "reasoning" && delta.startsWith("**")))
        ) {
          await flushRootDeltaBuffers();
        }
        if (pendingRootDelta) {
          pendingRootDelta.buffer += delta;
        } else {
          pendingRootDelta = { kind, segmentIndex, buffer: delta };
        }
        if (pendingRootDelta.buffer.length >= DELTA_COALESCE_MAX_CHARS) {
          await flushRootDeltaBuffers();
        } else {
          scheduleRootDeltaFlush();
        }
      };

      const emitRootReasoningDelta = async (delta: string): Promise<void> => {
        if (!delta) return;
        const segIdx = resolveSegmentFor("activity");
        accumulatedReasoning += delta;
        await enqueueRootDelta("reasoning", segIdx, delta);
      };

      const emitRootTextDelta = async (delta: string): Promise<void> => {
        if (!delta) return;
        const prevKind = currentSegmentKind;
        const segIdx = resolveSegmentFor("text");
        const needsParagraphBreak =
          prevKind === "activity" &&
          accumulatedText.length > 0 &&
          !accumulatedText.endsWith("\n") &&
          !delta.startsWith("\n");
        const effectiveDelta = needsParagraphBreak ? `\n\n${delta}` : delta;
        accumulatedText += effectiveDelta;
        await enqueueRootDelta("text", segIdx, effectiveDelta);
      };

      const flushRootThinkParser = async (): Promise<void> => {
        const flushed = thinkParser.flush();
        if (flushed.reasoningDelta) {
          await emitRootReasoningDelta(flushed.reasoningDelta);
        }
        if (flushed.textDelta) {
          await emitRootTextDelta(flushed.textDelta);
        }
        await flushRootDeltaBuffers();
      };

      const emitSubagentDelta = async (
        parentToolCallId: string | undefined,
        channel: "reasoning" | "text",
        delta: string,
        stepKey?: string
      ): Promise<void> => {
        if (!parentToolCallId || !delta) return;
        await this.runtimeState.emitEvent(sessionId, runId, {
          type: "subagent.delta",
          parentToolCallId,
          channel,
          delta,
          messageId: assistantMessageId,
          ...(stepKey ? { stepKey } : {})
        });
      };

      const getSubThinkParser = (parentToolCallId: string): ThinkTagStreamParser => {
        let parser = subThinkParsersByParent.get(parentToolCallId);
        if (!parser) {
          parser = new ThinkTagStreamParser();
          subThinkParsersByParent.set(parentToolCallId, parser);
        }
        return parser;
      };

      const flushSubThinkParser = async (parentToolCallId: string | undefined): Promise<void> => {
        if (!parentToolCallId) return;
        const parser = subThinkParsersByParent.get(parentToolCallId);
        if (!parser) return;
        const stepKey = subActiveStepKeyByParent.get(parentToolCallId);
        const flushed = parser.flush();
        if (flushed.reasoningDelta) {
          await emitSubagentDelta(parentToolCallId, "reasoning", flushed.reasoningDelta, stepKey);
        }
        if (flushed.textDelta) {
          await emitSubagentDelta(parentToolCallId, "text", flushed.textDelta, stepKey);
        }
      };

      const emitToolStreamActions = async (
        actions: ReturnType<ToolCallStreamAssembler["ingestStreamChunk"]>,
        parentToolCallId?: string
      ): Promise<void> => {
        if (actions.length > 0 && !parentToolCallId) {
          await flushRootDeltaBuffers();
        }
        for (const action of actions) {
          if (action.kind === "started") {
            const segIdx = resolveSegmentFor("activity");
            if (!toolStartTimes.has(action.toolCallId)) {
              toolStartTimes.set(action.toolCallId, Date.now());
            }
            if (!parentToolCallId && action.toolName === "task") {
              activeTaskToolCallIds.push(action.toolCallId);
            }
            await this.runtimeState.emitEvent(sessionId, runId, {
              type: "tool.started",
              toolCallId: action.toolCallId,
              toolName: action.toolName,
              args: action.args,
              category: classifyToolCategory(action.toolName),
              messageId: assistantMessageId,
              ...(parentToolCallId ? { parentToolCallId } : {}),
              segmentIndex: segIdx
            });
          } else if (action.kind === "updated") {
            await this.runtimeState.emitEvent(sessionId, runId, {
              type: "tool.updated",
              toolCallId: action.toolCallId,
              toolName: action.toolName,
              args: action.args,
              messageId: assistantMessageId,
              ...(parentToolCallId ? { parentToolCallId } : {}),
              ...(currentSegmentKind !== "none" ? { segmentIndex: currentSegmentIndex } : {})
            });
          }
        }
      };

      const emitToolCompletedOnce = async (
        toolMsg: ToolMessage,
        parentToolCallId?: string
      ): Promise<void> => {
        if (!parentToolCallId) {
          await flushRootDeltaBuffers();
        }
        const rawCallId =
          typeof toolMsg.tool_call_id === "string" ? toolMsg.tool_call_id.trim() : "";
        const callId =
          rawCallId ||
          toolAssembler.resolveUnmatchedToolCallId(toolMsg.name ?? "", completedToolCallIds) ||
          createId("tc");
        if (completedToolCallIds.has(callId)) return;
        completedToolCallIds.add(callId);
        const taskIdx = activeTaskToolCallIds.lastIndexOf(callId);
        if (taskIdx >= 0) {
          activeTaskToolCallIds.splice(taskIdx, 1);
        }
        if (!parentToolCallId && toolMsg.name === "task") {
          await flushSubThinkParser(callId);
          subThinkParsersByParent.delete(callId);
          subActiveStepKeyByParent.delete(callId);
          subStepHadStreamByParent.delete(callId);
        }
        const started = toolStartTimes.get(callId) ?? Date.now();
        const editedArgs = editedToolArgs.get(callId);
        if (editedArgs) {
          editedToolArgs.delete(callId);
          await emitToolStreamActions(
            [
              {
                kind: "updated",
                toolCallId: callId,
                toolName: toolMsg.name ?? "tool",
                args: editedArgs
              }
            ],
            parentToolCallId
          );
        }
        const resolvedArgs = editedArgs ?? toolAssembler.getResolvedArgs(callId);
        await this.runtimeState.emitEvent(sessionId, runId, {
          type: "tool.completed",
          toolCallId: callId,
          toolName: toolMsg.name ?? "tool",
          ...(resolvedArgs ? { args: resolvedArgs } : {}),
          result: formatToolMessageResultForEvent(toolMsg.content),
          durationMs: Math.max(1, Date.now() - started),
          isError: toolMsg.status === "error",
          messageId: assistantMessageId,
          ...(parentToolCallId ? { parentToolCallId } : {})
        });
        if (!parentToolCallId && toolMsg.name === "write_todos" && toolMsg.status !== "error") {
          todosTouchedInRun = true;
          const completedTodos = extractTodosFromWriteTodosToolCompletion(toolMsg, resolvedArgs);
          if (completedTodos !== null) {
            await emitTodosIfChanged(completedTodos);
          }
        } else if (!parentToolCallId && toolMsg.status !== "error") {
          executedToolInRun = true;
        }
      };

      try {
        for await (const rawChunk of stream as AsyncIterable<unknown>) {
          if (controller.signal.aborted) break;

          // 开启 subgraphs: true 时产出 [ns, mode, payload]，同时兼容二元组 [mode, payload]
          let ns: string[] = [];
          let mode = "";
          let payload: unknown;
          if (
            Array.isArray(rawChunk) &&
            rawChunk.length === 3 &&
            Array.isArray(rawChunk[0]) &&
            typeof rawChunk[1] === "string"
          ) {
            ns = rawChunk[0] as string[];
            mode = rawChunk[1];
            payload = rawChunk[2];
          } else if (
            Array.isArray(rawChunk) &&
            rawChunk.length === 2 &&
            typeof rawChunk[0] === "string"
          ) {
            mode = rawChunk[0];
            payload = rawChunk[1];
          } else {
            continue;
          }

          const isSubgraph = ns.length > 0;
          const nsRootKey = isSubgraph ? (ns[0] ?? ns.join("|")) : "";
          const resolveSubgraphParentToolCallId = (
            metaRec?: Record<string, unknown>
          ): string | undefined => {
            if (!isSubgraph) return undefined;
            const explicitId =
              typeof metaRec?.lc_subagent_tool_call_id === "string" &&
              metaRec.lc_subagent_tool_call_id.trim().length > 0
                ? metaRec.lc_subagent_tool_call_id.trim()
                : undefined;
            if (explicitId && nsRootKey) {
              subgraphParentToolCallIdByNs.set(nsRootKey, explicitId);
              return explicitId;
            }
            if (nsRootKey) {
              const mapped = subgraphParentToolCallIdByNs.get(nsRootKey);
              if (mapped) return mapped;
            }
            return activeTaskToolCallIds[activeTaskToolCallIds.length - 1];
          };

          if (mode === "messages" && Array.isArray(payload)) {
            const [msgChunk, msgMeta] = payload as [BaseMessage | undefined, unknown];
            if (!msgChunk) continue;

            const metaRec = (
              msgMeta && typeof msgMeta === "object" ? msgMeta : {}
            ) as Record<string, unknown>;
            const activeParentToolCallId = resolveSubgraphParentToolCallId(metaRec);
            const msgType = msgChunk.getType?.() ?? "";

            if (msgType === "ai" || msgType === "AIMessageChunk") {
              if (isInternalNonStreamMessage(metaRec)) {
                continue;
              }
              const isPriorEmittedAi =
                Boolean(msgChunk.id) && priorEmittedAiMessageIds.has(msgChunk.id!);
              if (isHitlAfterModelNode(metaRec.langgraph_node) || isPriorEmittedAi) {
                if (!isSubgraph) {
                  const hitlActions = toolAssembler.ingestStreamChunk(
                    msgChunk,
                    `hitl:${String(metaRec.run_id ?? msgChunk.id ?? "ai")}`
                  );
                  await emitToolStreamActions(hitlActions);
                }
                continue;
              }
              const chunkRunId = typeof metaRec.run_id === "string" ? metaRec.run_id : "";

              if (isSubgraph) {
                usageTracker.recordStreamChunk(msgChunk, msgMeta);
                const subStepKey = `${ns.join("|")}:${String(
                  metaRec.run_id ?? metaRec.langgraph_step ?? msgChunk.id ?? "sub"
                )}`;
                if (activeParentToolCallId) {
                  const prevSubStepKey = subActiveStepKeyByParent.get(activeParentToolCallId);
                  const subParser = getSubThinkParser(activeParentToolCallId);
                  if (prevSubStepKey && prevSubStepKey !== subStepKey) {
                    await flushSubThinkParser(activeParentToolCallId);
                    subParser.reset();
                  }
                  subActiveStepKeyByParent.set(activeParentToolCallId, subStepKey);
                  subStepHadStreamByParent.set(activeParentToolCallId, true);
                  if (msgChunk.id) {
                    streamedSubAiMsgIds.add(msgChunk.id);
                  }
                  const { reasoningDelta, textDelta } = extractReasoningAndTextFromMessage(
                    msgChunk,
                    subParser
                  );
                  if (reasoningDelta) {
                    await emitSubagentDelta(
                      activeParentToolCallId,
                      "reasoning",
                      reasoningDelta,
                      subStepKey
                    );
                  }
                  if (textDelta) {
                    await emitSubagentDelta(activeParentToolCallId, "text", textDelta, subStepKey);
                  }
                }
                const subActions = toolAssembler.ingestStreamChunk(msgChunk, subStepKey);
                await emitToolStreamActions(subActions, activeParentToolCallId);
                continue;
              }

              // 若当前 chunk 属于已失败的模型尝试（主模型中途失败后残留队列分片），回滚其状态并直接丢弃
              if (chunkRunId && failedLlmRunIds.has(chunkRunId)) {
                if (activeRootAttempt?.runId === chunkRunId) {
                  await rollbackFailedRootAttempt();
                }
                continue;
              }

              // 同一步骤内若上一次模型尝试失败并触发备用模型回退（或切换至新 LLM run_id），先撤销旧尝试的半截内容
              if (
                activeRootAttempt &&
                (fallbackRetryTriggered ||
                  (activeRootAttempt.runId && failedLlmRunIds.has(activeRootAttempt.runId)) ||
                  (chunkRunId && activeRootAttempt.runId && activeRootAttempt.runId !== chunkRunId))
              ) {
                await rollbackFailedRootAttempt();
              } else if (!activeRootAttempt && fallbackRetryTriggered) {
                fallbackRetryTriggered = false;
              }

              const stepKey = String(
                metaRec.run_id ?? metaRec.langgraph_step ?? msgChunk.id ?? "root"
              );
              if (!activeRootAttempt) {
                activeRootAttempt = {
                  runId: chunkRunId,
                  textLen: accumulatedText.length,
                  reasoningLen: accumulatedReasoning.length,
                  segmentIndex: currentSegmentIndex,
                  segmentKind: currentSegmentKind,
                  emittedDelta: false,
                  streamedMsgIds: new Set<string>(),
                  stepKeys: new Set<string>(),
                  usageStepKeys: new Set<string>()
                };
              } else if (!activeRootAttempt.runId && chunkRunId) {
                activeRootAttempt.runId = chunkRunId;
              }

              const usageStepKey = usageTracker.recordStreamChunk(msgChunk, msgMeta);
              if (usageStepKey) {
                activeRootAttempt.usageStepKeys.add(usageStepKey);
              }
              activeRootAttempt.stepKeys.add(stepKey);

              if (activeAiStepKey && activeAiStepKey !== stepKey) {
                await flushRootThinkParser();
                thinkParser.reset();
              }
              activeAiStepKey = stepKey;
              currentStepHadStream = true;
              if (msgChunk.id) {
                streamedMessageIds.add(msgChunk.id);
                activeRootAttempt.streamedMsgIds.add(msgChunk.id);
              }

              const { reasoningDelta, textDelta } = extractReasoningAndTextFromMessage(
                msgChunk,
                thinkParser
              );
              if (reasoningDelta) {
                await emitRootReasoningDelta(reasoningDelta);
              }
              if (textDelta) {
                await emitRootTextDelta(textDelta);
              }

              const toolActions = toolAssembler.ingestStreamChunk(msgChunk, stepKey);
              await emitToolStreamActions(toolActions);
            } else if (msgType === "tool" || msgType === "ToolMessageChunk") {
              await emitToolCompletedOnce(msgChunk as ToolMessage, activeParentToolCallId);
            }
          } else if (mode === "updates" && payload && typeof payload === "object") {
            const updatesObj = payload as Record<string, unknown>;

            if (isSubgraph) {
              const activeParentToolCallId = resolveSubgraphParentToolCallId();
              for (const [subNodeName, nodeVal] of Object.entries(updatesObj)) {
                if (
                  nodeVal &&
                  typeof nodeVal === "object" &&
                  "messages" in nodeVal &&
                  Array.isArray((nodeVal as { messages?: unknown[] }).messages)
                ) {
                  const subMsgs = (nodeVal as { messages: BaseMessage[] }).messages;
                  for (const subMsg of subMsgs) {
                    const subType = subMsg?.getType?.() ?? "";
                    if (subType === "ai" || subType === "AIMessage") {
                      const isSubHitlEcho = isHitlAfterModelNode(subNodeName);
                      if (!isSubHitlEcho) {
                        usageTracker.recordUpdateMessage(subMsg);
                      }
                      const prevSubStepKey = activeParentToolCallId
                        ? subActiveStepKeyByParent.get(activeParentToolCallId)
                        : undefined;
                      if (activeParentToolCallId && !isSubHitlEcho) {
                        await flushSubThinkParser(activeParentToolCallId);
                        subThinkParsersByParent.get(activeParentToolCallId)?.reset();
                        const hadStream = Boolean(
                          subStepHadStreamByParent.get(activeParentToolCallId)
                        );
                        const wasStreamed =
                          Boolean(subMsg.id && streamedSubAiMsgIds.has(subMsg.id)) || hadStream;
                        subStepHadStreamByParent.delete(activeParentToolCallId);
                        subActiveStepKeyByParent.delete(activeParentToolCallId);
                        if (subMsg.id) {
                          streamedSubAiMsgIds.add(subMsg.id);
                        }
                        if (!wasStreamed) {
                          const updateStepKey = `${ns.join("|")}:update:${subMsg.id ?? "ai"}`;
                          const fallbackParser = new ThinkTagStreamParser();
                          const extracted = extractReasoningAndTextFromMessage(
                            subMsg,
                            fallbackParser
                          );
                          const tail = fallbackParser.flush();
                          const fullReasoning = extracted.reasoningDelta + tail.reasoningDelta;
                          const fullText = extracted.textDelta + tail.textDelta;
                          if (fullReasoning) {
                            await emitSubagentDelta(
                              activeParentToolCallId,
                              "reasoning",
                              fullReasoning,
                              updateStepKey
                            );
                          }
                          if (fullText) {
                            await emitSubagentDelta(
                              activeParentToolCallId,
                              "text",
                              fullText,
                              updateStepKey
                            );
                          }
                        }
                      }
                      const subActions = toolAssembler.ingestStreamChunk(
                        subMsg,
                        prevSubStepKey || `${ns.join("|")}:update:${subMsg.id ?? "ai"}`
                      );
                      await emitToolStreamActions(subActions, activeParentToolCallId);
                    } else if (subType === "tool") {
                      await emitToolCompletedOnce(subMsg as ToolMessage, activeParentToolCallId);
                    }
                  }
                }
              }
              continue;
            }

            // 检查节点更新中是否包含 todos、完整 AIMessage 工具参数对账、非流式回退或 __interrupt__
            for (const [nodeName, nodeVal] of Object.entries(updatesObj)) {
              if (nodeVal && typeof nodeVal === "object") {
                if (
                  "messages" in nodeVal &&
                  Array.isArray((nodeVal as { messages?: unknown[] }).messages)
                ) {
                  const nodeMsgs = (nodeVal as { messages: BaseMessage[] }).messages;
                  for (const nodeMsg of nodeMsgs) {
                    if (nodeMsg?.getType?.() === "tool") {
                      await emitToolCompletedOnce(nodeMsg as ToolMessage);
                    }
                  }
                  const lastMsg = nodeMsgs[nodeMsgs.length - 1];
                  if (
                    lastMsg &&
                    (lastMsg.getType?.() === "ai" || lastMsg.getType?.() === "AIMessage")
                  ) {
                    // 若备用模型以非流式方式返回完整结果，先撤销主模型失败尝试留下的半截流式内容
                    if (
                      activeRootAttempt &&
                      (fallbackRetryTriggered ||
                        (activeRootAttempt.runId && failedLlmRunIds.has(activeRootAttempt.runId)))
                    ) {
                      await rollbackFailedRootAttempt();
                    }
                    await flushRootThinkParser();
                    thinkParser.reset();
                    const prevRootStepKey = activeAiStepKey;
                    activeAiStepKey = "";
                    activeRootAttempt = null;
                    fallbackRetryTriggered = false;

                    const isHitlEcho =
                      isHitlAfterModelNode(nodeName) ||
                      Boolean(lastMsg.id && priorEmittedAiMessageIds.has(lastMsg.id)) ||
                      (isResumingTurn &&
                        !currentStepHadStream &&
                        !(lastMsg.id && streamedMessageIds.has(lastMsg.id)) &&
                        areAllDirectToolCallsAlreadyStarted(lastMsg));

                    if (!isHitlEcho) {
                      usageTracker.recordUpdateMessage(lastMsg);
                    }

                    const wasStreamed =
                      isHitlEcho ||
                      Boolean(lastMsg.id && streamedMessageIds.has(lastMsg.id)) ||
                      currentStepHadStream;
                    currentStepHadStream = false;

                    if (lastMsg.id) {
                      currentRunEmittedAiMessageIds.add(lastMsg.id);
                    }

                    if (!wasStreamed) {
                      const fallbackParser = new ThinkTagStreamParser();
                      const extracted = extractReasoningAndTextFromMessage(lastMsg, fallbackParser);
                      const tail = fallbackParser.flush();
                      const fullReasoning = extracted.reasoningDelta + tail.reasoningDelta;
                      const fullText = extracted.textDelta + tail.textDelta;
                      if (fullReasoning) {
                        await emitRootReasoningDelta(fullReasoning);
                      }
                      if (fullText) {
                        await emitRootTextDelta(fullText);
                      }
                    }

                    const reconcileActions = toolAssembler.ingestStreamChunk(
                      lastMsg,
                      prevRootStepKey || `update:${lastMsg.id ?? "ai"}`
                    );
                    await emitToolStreamActions(reconcileActions);

                    const imgMsgKey = lastMsg.id || `step:${assistantMessageId}:${currentRunEmittedAiMessageIds.size}`;
                    if (!isHitlEcho && !emittedImageMessageIds.has(imgMsgKey)) {
                      const generatedImages = extractGeneratedImagesFromMessage(lastMsg);
                      if (generatedImages.length > 0) {
                        emittedImageMessageIds.add(imgMsgKey);
                        const sessionFs = resolveFsForRoot(this.driver, session.workspaceRoot);
                        for (const img of generatedImages) {
                          const lowerMime = img.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
                          const ext =
                            lowerMime === "image/jpeg" || lowerMime === "image/jpg"
                              ? "jpg"
                              : lowerMime === "image/webp"
                                ? "webp"
                                : lowerMime === "image/gif"
                                  ? "gif"
                                  : "png";
                          const fileName = `img_${createId("gen")}.${ext}`;
                          const filePath = `/generated/${fileName}`;
                          const bytes = Buffer.from(img.data, "base64");
                          try {
                            if (sessionFs.writeBinary) {
                              await sessionFs.writeBinary(filePath, bytes);
                            } else {
                              await sessionFs.write(filePath, `[base64:${img.mimeType}]\n${img.data}`);
                            }
                            await this.runtimeState.emitEvent(sessionId, runId, {
                              type: "file.produced",
                              messageId: assistantMessageId,
                              file: {
                                fileId: createId("file"),
                                path: filePath,
                                name: fileName,
                                category: classifyLibraryCategoryFromPath(filePath, img.mimeType),
                                mimeType: img.mimeType,
                                sizeBytes: bytes.byteLength,
                                deliveryRole: "final",
                                source: "bot_produced",
                                createdAt: nowIso()
                              }
                            });
                          } catch {
                            // 忽略单张图片落盘失败以免中断文本回合
                          }
                        }
                      }
                    }
                  }
                }
                const updatedTodos = extractTodosFromUpdateValue(nodeVal);
                if (updatedTodos !== null) {
                  todosTouchedInRun = true;
                  await emitTodosIfChanged(updatedTodos);
                }
              }
            }

            if (isInterrupted(updatesObj)) {
              await flushRootThinkParser();
              sawInterrupt = true;
              if (this.runtimeState.activeAbortControllers.get(sessionId) === controller) {
                this.runtimeState.activeAbortControllers.delete(sessionId);
              }
              await this.controlManager.handleLangGraphInterrupt(
                sessionId,
                runId,
                updatesObj.__interrupt__,
                {
                  activeSkillId: meta?.activeSkillId,
                  assistantMessageId,
                  emittedAiMessageIds: Array.from(
                    new Set([...currentRunEmittedAiMessageIds, ...streamedMessageIds])
                  )
                }
              );
            }
          }
        }
        await flushRootThinkParser();
      } finally {
        clearPendingRootDeltaTimer();
        await flushRootDeltaBuffers().catch(() => {});
        await cleanupMcp();
      }

      if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(sessionId)) {
        if (tracer && this.runtimeState.activeRunTracers.get(sessionId) === tracer) {
          this.runtimeState.activeRunTracers.delete(sessionId);
          await tracer.finish("aborted", { errorMessage: "Aborted" }).catch(() => {});
        }
        await this.finalizeRoutineRun(sessionId, "error");
        return;
      }

      const rawUsage = usageTracker.summarize();
      const turnUsage =
        rawUsage.totalTokens > 0
          ? this.usageAndTraceService.buildTurnTokenUsageSummary(rawUsage, modelTarget)
          : undefined;
      if (turnUsage) {
        await this.usageAndTraceService.recordLocalUsage(turnUsage).catch(() => {});
      }

      // 触发结构化中断挂起等待用户决策时，工具与当前助手消息均未完结，不得提前发射 message.completed
      if (!sawInterrupt && (accumulatedText.trim() || accumulatedReasoning.trim())) {
        emittedAssistantMessage = true;
        await this.runtimeState.emitEvent(sessionId, runId, {
          type: "message.completed",
          messageId: assistantMessageId,
          content: accumulatedText,
          reasoning: accumulatedReasoning || undefined,
          ...(turnUsage ? { usage: turnUsage } : {})
        });
      } else if (turnUsage) {
        await this.runtimeState.emitEvent(sessionId, runId, {
          type: "usage.recorded",
          messageId: assistantMessageId,
          usage: turnUsage
        });
      }

      if (!sawInterrupt && !controller.signal.aborted) {
        let stateSnapshot = await agent.graph
          .getState({ configurable: { thread_id: sessionId } })
          .catch(() => null);
        const snapshotTodos = normalizeRawTodos(
          (stateSnapshot?.values as { todos?: unknown } | undefined)?.todos
        );
        if (snapshotTodos !== null && (snapshotTodos.length > 0 || latestTodos.length > 0)) {
          await emitTodosIfChanged(snapshotTodos);
        }
        if (emittedAssistantMessage && (todosTouchedInRun || executedToolInRun)) {
          const reconciledTodos = reconcileTodosOnRunCompletion(latestTodos);
          if (reconciledTodos) {
            await emitTodosIfChanged(reconciledTodos);
            const updatedConfig = await agent.graph
              .updateState(
                { configurable: { thread_id: sessionId } },
                {
                  todos: reconciledTodos.map((item) => ({
                    content: item.content,
                    status: item.status === "cancelled" ? "completed" : item.status
                  }))
                }
              )
              .catch(() => null);
            if (updatedConfig) {
              const refreshedSnapshot = await agent.graph
                .getState({ configurable: { thread_id: sessionId } })
                .catch(() => null);
              if (refreshedSnapshot) {
                stateSnapshot = refreshedSnapshot;
              }
            }
          }
        }
        const checkpointId =
          typeof stateSnapshot?.config?.configurable?.checkpoint_id === "string"
            ? stateSnapshot.config.configurable.checkpoint_id
            : undefined;
        if (checkpointId) {
          const parentCheckpointId =
            typeof stateSnapshot?.parentConfig?.configurable?.checkpoint_id === "string"
              ? stateSnapshot.parentConfig.configurable.checkpoint_id
              : undefined;
          const stateMessages = (stateSnapshot?.values as { messages?: unknown[] } | undefined)
            ?.messages;
          await this.runtimeState.emitEvent(sessionId, runId, {
            type: "checkpoint.recorded",
            checkpointId,
            parentCheckpointId,
            userMessageId: turnUserMessageId,
            assistantMessageId: emittedAssistantMessage ? assistantMessageId : undefined,
            messageCount: Array.isArray(stateMessages) ? stateMessages.length : undefined
          });
        }

        if (tracer && this.runtimeState.activeRunTracers.get(sessionId) === tracer) {
          this.runtimeState.activeRunTracers.delete(sessionId);
          await tracer.finish("completed", { fallbackUsage: turnUsage }).catch(() => {});
        }
        await this.runtimeState.flushEmits(sessionId);
        if (checkpointId && this.driver.persistence.pruneSessionCheckpoints) {
          await this.driver.persistence
            .pruneSessionCheckpoints(sessionId, { keepCheckpointIds: [checkpointId] })
            .catch(() => {});
        }
        if (this.runtimeState.activeAbortControllers.get(sessionId) === controller) {
          this.runtimeState.activeAbortControllers.delete(sessionId);
        }
        await this.finalizeRoutineRun(sessionId, "success");
        await this.runtimeState.transitionStatus(sessionId, runId, "idle");

        // 竞态兜底：若回合收尾瞬间恰好有后台任务结束并写入信箱，立即安排唤醒回合，防止通知被遗漏
        if (
          !this.runtimeState.deletedSessionIds.has(sessionId) &&
          (this.runtimeState.steeringMailbox.hasPendingTurn(sessionId) ||
            this.runtimeState.steeringMailbox.hasPendingStepMatching(
              sessionId,
              isBackgroundWakeupSteer
            ))
        ) {
          this.scheduleBackgroundWakeup(sessionId);
        }
      } else if (sawInterrupt) {
        if (
          tracer &&
          this.runtimeState.activeRunTracers.get(sessionId) === tracer &&
          this.controlManager.getPendingInterrupt(sessionId)
        ) {
          await tracer.finish("interrupted").catch(() => {});
        }
        await this.runtimeState.flushEmits(sessionId);
      }
    } catch (err) {
      if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(sessionId)) {
        if (tracer && this.runtimeState.activeRunTracers.get(sessionId) === tracer) {
          this.runtimeState.activeRunTracers.delete(sessionId);
          await tracer.finish("aborted", { errorMessage: "Aborted" }).catch(() => {});
        }
        await this.finalizeRoutineRun(sessionId, "error");
        return;
      }
      this.controlManager.deletePendingInterrupt(sessionId);
      const message = err instanceof Error ? err.message : String(err);
      if (tracer && this.runtimeState.activeRunTracers.get(sessionId) === tracer) {
        this.runtimeState.activeRunTracers.delete(sessionId);
        await tracer.finish("error", { errorMessage: message }).catch(() => {});
      }
      const isQuota =
        /QUOTA_EXCEEDED|quota exceeded|insufficient_quota|402 Payment Required/i.test(message);
      await this.runtimeState.emitEvent(sessionId, runId, {
        type: "error",
        code: isQuota ? "QUOTA_EXCEEDED" : "ENGINE_EXECUTION_ERROR",
        message,
        recoverable: true
      });
      await this.finalizeRoutineRun(sessionId, "error");
      await this.runtimeState.transitionStatus(sessionId, runId, "error", message);
    } finally {
      if (this.runtimeState.activeAbortControllers.get(sessionId) === controller) {
        this.runtimeState.activeAbortControllers.delete(sessionId);
      }
      if (this.runtimeState.deletedSessionIds.has(sessionId)) {
        this.runtimeState.activeRunTracers.delete(sessionId);
        await this.runtimeState.deleteCheckpointerThread(sessionId).catch(() => {});
      }
      this.runtimeState.notifyIdleWaitersIfIdle();
    }
  }
}
