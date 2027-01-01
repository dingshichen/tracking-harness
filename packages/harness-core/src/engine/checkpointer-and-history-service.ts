import fs from "node:fs/promises";
import path from "node:path";
import { RemoveMessage, type BaseMessage, type HumanMessage } from "@langchain/core/messages";
import { REMOVE_ALL_MESSAGES } from "@langchain/langgraph";
import {
  copyCheckpoint,
  emptyCheckpoint,
  uuid6,
  type BaseCheckpointSaver,
  type CheckpointTuple
} from "@langchain/langgraph-checkpoint";
import {
  resolveModelInputModalities,
  type AttachmentRef,
  type ContextSnapshot,
  type HarnessEventEnvelope,
  type HarnessSettings,
  type IHarnessDriver,
  type SessionDetail,
  type SessionSummary
} from "@tracking-harness/protocol";
import { compactConversationMessages } from "../middleware/context-compaction.js";
import { buildContextSnapshot } from "../middleware/context-telemetry.js";
import { createId, nowIso } from "../utils/id.js";
import { estimateMessagesTokens } from "../utils/tokens.js";
import type { SessionAgentBuilder } from "./agent-builder.js";
import type { ResolvedModelExecutionTarget } from "./engine-types.js";
import {
  buildFallbackHumanMessageWithAttachments,
  findLatestCheckpointId,
  findTurnBoundaryEndIndex,
  findTurnEndSeq,
  findTurnUserEventIndex,
  reconstructChatHistoryMessagesWithAttachments,
  resolveEffectiveEvents,
  restoreDiffFilesAfterSeq
} from "./event-history.js";
import type { ModelAndCatalogService } from "./model-and-catalog-service.js";
import {
  prepareHumanMessageForTurn,
  resolveExplicitSkillForEditedTurn,
  resolveExplicitSkillForTurn,
  resolveFsForRoot,
  syncPreSessionUploadsToSessionWorkspace
} from "./prompt-and-turn-input.js";
import type { SessionAndWorkspaceService } from "./session-and-workspace-service.js";
import type { SessionControlAndInterruptManager } from "./session-control-and-interrupts.js";
import type { SessionRuntimeState } from "./session-runtime-state.js";
import type { SettingsAndPolicyService } from "./settings-and-policy-service.js";

/**
 * 分叉无项目会话到新隔离临时目录时，若源/目标目录均为宿主磁盘上的真实目录且路径不同，
 * 则尽力复制已有临时文件以保留分支前工作状态，同时保持后续写入相互隔离。
 *
 * @author ding.shichen
 */
async function copyScratchWorkspaceFilesIfPresent(
  sourceRoot: string,
  targetRoot: string
): Promise<void> {
  try {
    const resolvedSource = path.resolve(sourceRoot);
    const resolvedTarget = path.resolve(targetRoot);
    if (resolvedSource === resolvedTarget) return;
    const [srcStat, dstStat] = await Promise.all([
      fs.stat(resolvedSource),
      fs.stat(resolvedTarget)
    ]);
    if (!srcStat.isDirectory() || !dstStat.isDirectory()) return;
    await fs.cp(resolvedSource, resolvedTarget, {
      recursive: true,
      force: false,
      errorOnExist: false
    });
  } catch {
    // 虚拟/内存文件系统路径或目录尚未创建时忽略宿主拷贝
  }
}

/**
 * 封装 LangGraph 检查点单调推进与回退克隆、手动上下文压缩、编辑重发、重新生成、会话分叉与历史回滚。
 *
 * @author ding.shichen
 */
export class CheckpointerAndHistoryService {
  private readonly driver: IHarnessDriver;
  private readonly runtimeState: SessionRuntimeState;
  private readonly settingsService: SettingsAndPolicyService;
  private readonly modelService: ModelAndCatalogService;
  private readonly controlManager: SessionControlAndInterruptManager;
  private readonly agentBuilder: SessionAgentBuilder;
  private readonly sessionService: SessionAndWorkspaceService;
  private onRunAgentGraph?: (
    sessionId: string,
    runId: string,
    graphInput: unknown,
    options?: {
      userMessageId?: string;
      userPromptPreview?: string;
      activeSkillId?: string;
      abortController?: AbortController;
    }
  ) => Promise<void>;

  constructor(deps: {
    driver: IHarnessDriver;
    runtimeState: SessionRuntimeState;
    settingsService: SettingsAndPolicyService;
    modelService: ModelAndCatalogService;
    controlManager: SessionControlAndInterruptManager;
    agentBuilder: SessionAgentBuilder;
    sessionService: SessionAndWorkspaceService;
  }) {
    this.driver = deps.driver;
    this.runtimeState = deps.runtimeState;
    this.settingsService = deps.settingsService;
    this.modelService = deps.modelService;
    this.controlManager = deps.controlManager;
    this.agentBuilder = deps.agentBuilder;
    this.sessionService = deps.sessionService;
  }

  bindRunGraphHandler(
    handler: (
      sessionId: string,
      runId: string,
      graphInput: unknown,
      options?: {
        userMessageId?: string;
        userPromptPreview?: string;
        activeSkillId?: string;
        abortController?: AbortController;
      }
    ) => Promise<void>
  ): void {
    this.onRunAgentGraph = handler;
  }

  /** 生成比当前检查点更新的编号，避免回退或压缩后被当成更旧的状态。 */
  private async nextMonotonicCheckpointId(
    latestId: string | undefined,
    step: number
  ): Promise<string> {
    let seq = step + 1;
    let candidate = uuid6(seq);
    for (let i = 0; i < 16 && latestId && candidate <= latestId; i += 1) {
      seq += 1;
      candidate = uuid6(seq);
    }
    if (latestId && candidate <= latestId) {
      await new Promise((r) => setTimeout(r, 2));
      candidate = uuid6(seq + 1);
    }
    return candidate;
  }

  /** 丢掉截止序号之后的事件，并清掉这份历史已经失效的会话缓存。 */
  private async truncateSessionEventsAfter(
    sessionId: string,
    cutoffSeq: number
  ): Promise<void> {
    this.runtimeState.clearSessionCaches(sessionId);
    if (this.driver.persistence.events.truncateAfter) {
      await this.driver.persistence.events.truncateAfter(sessionId, cutoffSeq);
    }
  }

  /** 优先通过代理图更新消息；模型或图暂时不可用时返回 false，交给检查点兜底。 */
  private async tryApplyMessagesWithGraph(
    sessionId: string,
    settings: HarnessSettings,
    messages: BaseMessage[]
  ): Promise<boolean> {
    const session = await this.driver.persistence.sessions.get(sessionId);
    if (!session) return false;
    let modelTarget: ResolvedModelExecutionTarget;
    try {
      modelTarget = this.modelService.resolveModelExecutionTarget(settings, session.modelId, false);
    } catch {
      return false;
    }
    const { agent, cleanupMcp } = await this.agentBuilder.buildAgentForSession(
      session,
      settings,
      modelTarget,
      { registerActiveAgent: false }
    );
    try {
      await agent.graph.updateState({ configurable: { thread_id: sessionId } }, { messages });
      return true;
    } finally {
      await cleanupMcp();
    }
  }

  /** 图更新失败时，直接写一条只替换消息通道的新检查点。 */
  private async putMessagesCheckpointFallback(
    checkpointer: BaseCheckpointSaver,
    sessionId: string,
    messages: BaseMessage[],
    latestTuple?: CheckpointTuple
  ): Promise<void> {
    const latestStep =
      typeof latestTuple?.metadata?.step === "number" ? latestTuple.metadata.step : 0;
    const baseCp = latestTuple ? copyCheckpoint(latestTuple.checkpoint) : emptyCheckpoint();
    baseCp.id = await this.nextMonotonicCheckpointId(latestTuple?.checkpoint.id, latestStep);
    baseCp.channel_values = {
      ...baseCp.channel_values,
      messages
    };
    const prevVersion = baseCp.channel_versions?.messages;
    const numericPrevVersion =
      typeof prevVersion === "number"
        ? prevVersion
        : typeof prevVersion === "string"
          ? Number.parseInt(prevVersion, 10) || undefined
          : undefined;
    baseCp.channel_versions = {
      ...baseCp.channel_versions,
      messages: checkpointer.getNextVersion(numericPrevVersion)
    };
    await checkpointer.put(
      { configurable: { thread_id: sessionId, checkpoint_ns: "" } },
      baseCp,
      { source: "update", step: latestStep + 1, parents: {} },
      baseCp.channel_versions
    );
  }

  private resolveSessionSupportsVision(
    settings: HarnessSettings,
    modelId?: string
  ): boolean {
    try {
      const cfg = this.modelService.resolveModelConfig(settings, modelId, false);
      return resolveModelInputModalities(cfg).includes("image");
    } catch {
      return false;
    }
  }

  /** 把会话恢复到指定检查点；找不到时用事件重建的消息兜底。 */
  private async restoreCheckpointerState(
    sessionId: string,
    targetCheckpointId: string | undefined,
    fallbackMessages: BaseMessage[],
    settings: HarnessSettings
  ): Promise<void> {
    const checkpointer = this.runtimeState.getActiveCheckpointer();
    const latestTuple = await checkpointer
      .getTuple({ configurable: { thread_id: sessionId, checkpoint_ns: "" } })
      .catch(() => undefined);

    if (targetCheckpointId) {
      const targetTuple = await checkpointer
        .getTuple({
          configurable: {
            thread_id: sessionId,
            checkpoint_ns: "",
            checkpoint_id: targetCheckpointId
          }
        })
        .catch(() => undefined);

      if (targetTuple) {
        const latestStep =
          typeof latestTuple?.metadata?.step === "number" ? latestTuple.metadata.step : 0;
        const cloned = copyCheckpoint(targetTuple.checkpoint);
        cloned.id = await this.nextMonotonicCheckpointId(latestTuple?.checkpoint.id, latestStep);
        await checkpointer.put(
          { configurable: { thread_id: sessionId, checkpoint_ns: "" } },
          cloned,
          {
            ...targetTuple.metadata,
            source: "update",
            step: latestStep + 1,
            parents: {}
          },
          cloned.channel_versions
        );
        return;
      }
    }

    if (fallbackMessages.length === 0) {
      await checkpointer.deleteThread(sessionId).catch(() => {});
      if (latestTuple) {
        const postDelete = await checkpointer
          .getTuple({ configurable: { thread_id: sessionId, checkpoint_ns: "" } })
          .catch(() => undefined);
        if (postDelete) {
          const cleared = await this.tryApplyMessagesWithGraph(sessionId, settings, [
            new RemoveMessage({ id: REMOVE_ALL_MESSAGES })
          ]);
          if (!cleared) {
            await this.putMessagesCheckpointFallback(checkpointer, sessionId, [], postDelete);
          }
        }
      }
      return;
    }

    const updated = await this.tryApplyMessagesWithGraph(sessionId, settings, [
      new RemoveMessage({ id: REMOVE_ALL_MESSAGES }),
      ...fallbackMessages
    ]);
    if (!updated) {
      await this.putMessagesCheckpointFallback(checkpointer, sessionId, fallbackMessages, latestTuple);
    }
  }

  /** 复制检查点元数据并补齐分叉所需的来源、步数和父节点。 */
  private cloneCheckpointMetadata(
    metadata?: CheckpointTuple["metadata"],
    fallbackSource: "input" | "loop" | "update" | "fork" = "fork"
  ) {
    return {
      ...metadata,
      source: metadata?.source ?? fallbackSource,
      step: typeof metadata?.step === "number" ? metadata.step : 0,
      parents: metadata?.parents ?? {}
    };
  }

  /** 把源会话的目标检查点复制到新会话，必要时再补上分叉处的新用户消息。 */
  private async cloneCheckpointerForFork(input: {
    sourceSessionId: string;
    targetSessionId: string;
    targetCheckpointId?: string;
    prevCheckpointId?: string;
    extraUserMessage?: HumanMessage;
    fallbackMessages: BaseMessage[];
    settings: HarnessSettings;
  }): Promise<void> {
    const checkpointer = this.runtimeState.getActiveCheckpointer();

    if (input.targetCheckpointId) {
      const tuple = await checkpointer
        .getTuple({
          configurable: {
            thread_id: input.sourceSessionId,
            checkpoint_ns: "",
            checkpoint_id: input.targetCheckpointId
          }
        })
        .catch(() => undefined);
      if (tuple) {
        const cloned = copyCheckpoint(tuple.checkpoint);
        await checkpointer.put(
          { configurable: { thread_id: input.targetSessionId, checkpoint_ns: "" } },
          cloned,
          this.cloneCheckpointMetadata(tuple.metadata),
          cloned.channel_versions
        );
        return;
      }
    }

    if (input.extraUserMessage && input.prevCheckpointId) {
      const prevTuple = await checkpointer
        .getTuple({
          configurable: {
            thread_id: input.sourceSessionId,
            checkpoint_ns: "",
            checkpoint_id: input.prevCheckpointId
          }
        })
        .catch(() => undefined);
      if (prevTuple) {
        const cloned = copyCheckpoint(prevTuple.checkpoint);
        await checkpointer.put(
          { configurable: { thread_id: input.targetSessionId, checkpoint_ns: "" } },
          cloned,
          this.cloneCheckpointMetadata(prevTuple.metadata),
          cloned.channel_versions
        );
        const appended = await this.tryApplyMessagesWithGraph(
          input.targetSessionId,
          input.settings,
          [input.extraUserMessage]
        );
        if (!appended) {
          const prevMsgs = Array.isArray(cloned.channel_values?.messages)
            ? (cloned.channel_values.messages as BaseMessage[])
            : [];
          await this.putMessagesCheckpointFallback(
            checkpointer,
            input.targetSessionId,
            [...prevMsgs, input.extraUserMessage],
            prevTuple
          );
        }
        return;
      }
    }

    if (input.fallbackMessages.length > 0) {
      const applied = await this.tryApplyMessagesWithGraph(
        input.targetSessionId,
        input.settings,
        input.fallbackMessages
      );
      if (!applied) {
        await this.putMessagesCheckpointFallback(
          checkpointer,
          input.targetSessionId,
          input.fallbackMessages
        );
      }
    }
  }

  /** 手动压缩较早对话并写回检查点；纳入会话互斥锁、控制权校验与状态版本复验，有未完成的审批或澄清时拒绝压缩。 */
  async compactSession(input: {
    sessionId: string;
    focus?: string;
    pinnedMessageIds?: string[];
    excludedToolCallIds?: string[];
    pinnedAssets?: string[];
    clientId?: string;
    deviceLabel?: string;
  }): Promise<{
    compacted: boolean;
    beforeTokens: number;
    afterTokens: number;
    summarizedMessages: number;
    preservedMessages: number;
    beforeCheckpointId?: string;
    summaryPreview?: string;
    snapshot: ContextSnapshot;
  }> {
    const { session, release } = await this.controlManager.acquireSessionForMutation(
      input.sessionId,
      {
        busyErrorMessage:
          "Cannot compact session while a turn is in progress. Wait for it to finish or stop it first.",
        awaitingInterruptActionLabel: "压缩上下文"
      }
    );

    // 同步登记会话级压缩互斥锁，确保压缩耗时期间拦截并发 sendMessage / 后台唤醒 / 重复 compact
    this.runtimeState.compactingRuns.add(input.sessionId);
    try {
      await this.controlManager.assertAndMaybeClaimControl(
        session,
        input.clientId,
        input.deviceLabel,
        { allowAutoClaimWhenIdle: true }
      );
      if (this.runtimeState.deletedSessionIds.has(session.id)) {
        throw new Error(`Session not found: ${session.id}`);
      }

      const settings = await this.settingsService.getRawSettings(session.workspaceRoot);
      const modelTarget = this.modelService.resolveModelExecutionTarget(settings, session.modelId);
      const {
        agent,
        model,
        modelConfig,
        telemetryBaseOptions,
        existingEvents,
        cleanupMcp
      } = await this.agentBuilder.buildAgentForSession(session, settings, modelTarget, {
        registerActiveAgent: false
      });

      try {
        await this.runtimeState.flushEmits(session.id);
        const preCompactSession = await this.driver.persistence.sessions.get(session.id);
        if (!preCompactSession || this.runtimeState.deletedSessionIds.has(session.id)) {
          throw new Error(`Session not found: ${session.id}`);
        }
        const beforeLastSeq = preCompactSession.lastSeq;

        const stateSnapshot = await agent.graph
          .getState({ configurable: { thread_id: session.id } })
          .catch(() => null);
        const beforeCheckpointId =
          typeof stateSnapshot?.config?.configurable?.checkpoint_id === "string"
            ? stateSnapshot.config.configurable.checkpoint_id
            : undefined;
        const checkpointMessages = (
          stateSnapshot?.values as { messages?: BaseMessage[] } | undefined
        )?.messages;
        const hasCheckpointMessages =
          Array.isArray(checkpointMessages) && checkpointMessages.length > 0;
        const currentMessages: BaseMessage[] = hasCheckpointMessages
          ? checkpointMessages
          : await reconstructChatHistoryMessagesWithAttachments(existingEvents, {
              driver: this.driver,
              workspaceRoot: session.workspaceRoot,
              supportsVision: resolveModelInputModalities(modelConfig).includes("image")
            });

        const beforeMessageTokens = estimateMessagesTokens(currentMessages);
        const beforeSnapshot = buildContextSnapshot(beforeMessageTokens, telemetryBaseOptions);

        const compaction = await compactConversationMessages({
          messages: currentMessages,
          model,
          focus: input.focus,
          pinnedMessageIds: input.pinnedMessageIds,
          excludedToolCallIds: input.excludedToolCallIds,
          pinnedAssets: input.pinnedAssets,
          trimTokensToSummarize: Math.max(4000, Math.floor(modelConfig.contextWindowTokens * 0.5))
        });

        if (!compaction.compacted) {
          return {
            compacted: false,
            beforeTokens: beforeSnapshot.usedTokens,
            afterTokens: beforeSnapshot.usedTokens,
            summarizedMessages: 0,
            preservedMessages: compaction.preservedMessages,
            snapshot: beforeSnapshot
          };
        }

        // 写回检查点前复核会话是否已删除、进入运行/中断态，或检查点与对话事件版本已推进，防止竞态覆盖新回合
        if (this.runtimeState.deletedSessionIds.has(session.id)) {
          throw new Error(`Session not found: ${session.id}`);
        }
        const latestSession = await this.driver.persistence.sessions.get(session.id);
        if (!latestSession) {
          throw new Error(`Session not found: ${session.id}`);
        }
        if (
          latestSession.status === "running" ||
          latestSession.status === "awaiting_clarification" ||
          latestSession.status === "awaiting_approval" ||
          latestSession.status === "awaiting_takeover" ||
          this.controlManager.getPendingInterrupt(session.id)
        ) {
          throw new Error("会话状态在压缩期间已变更，已放弃写入过期的压缩摘要。");
        }
        const latestStateSnapshot = await agent.graph
          .getState({ configurable: { thread_id: session.id } })
          .catch(() => null);
        const latestCheckpointId =
          typeof latestStateSnapshot?.config?.configurable?.checkpoint_id === "string"
            ? latestStateSnapshot.config.configurable.checkpoint_id
            : undefined;
        const latestCheckpointMessages = (
          latestStateSnapshot?.values as { messages?: BaseMessage[] } | undefined
        )?.messages;
        const latestHasCheckpointMessages =
          Array.isArray(latestCheckpointMessages) && latestCheckpointMessages.length > 0;
        const recentEvents = await this.driver.persistence.events.readAfter(
          session.id,
          beforeLastSeq
        );
        const hasConcurrentHistoryMutation = recentEvents.some(
          (env) =>
            env.event.type === "message.user" ||
            env.event.type === "message.completed" ||
            env.event.type === "checkpoint.recorded" ||
            env.event.type === "session.rewound" ||
            env.event.type === "context.compacted"
        );
        if (
          latestCheckpointId !== beforeCheckpointId ||
          latestHasCheckpointMessages !== hasCheckpointMessages ||
          (hasCheckpointMessages &&
            latestCheckpointMessages!.length !== currentMessages.length) ||
          hasConcurrentHistoryMutation
        ) {
          throw new Error("会话在压缩期间发生了新的对话或状态变更，已放弃写入过期的压缩摘要。");
        }

        const stateUpdateMessages = hasCheckpointMessages
          ? [new RemoveMessage({ id: REMOVE_ALL_MESSAGES }), ...compaction.messages]
          : compaction.messages;
        const updatedConfig = await agent.graph.updateState(
          { configurable: { thread_id: session.id } },
          { messages: stateUpdateMessages }
        );
        const postStateSnapshot = await agent.graph
          .getState({ configurable: { thread_id: session.id } })
          .catch(() => null);
        const newCheckpointId =
          (typeof updatedConfig?.configurable?.checkpoint_id === "string"
            ? updatedConfig.configurable.checkpoint_id
            : undefined) ??
          (typeof postStateSnapshot?.config?.configurable?.checkpoint_id === "string"
            ? postStateSnapshot.config.configurable.checkpoint_id
            : undefined);
        const parentCheckpointId =
          (typeof postStateSnapshot?.parentConfig?.configurable?.checkpoint_id === "string"
            ? postStateSnapshot.parentConfig.configurable.checkpoint_id
            : undefined) ?? beforeCheckpointId;

        const afterMessageTokens = estimateMessagesTokens(compaction.messages);
        const afterSnapshot = buildContextSnapshot(afterMessageTokens, telemetryBaseOptions);
        const runId = createId("compact");

        await this.runtimeState.emitEvent(session.id, runId, {
          type: "context.compacted",
          trigger: "manual",
          focus: input.focus?.trim() || undefined,
          beforeTokens: beforeSnapshot.usedTokens,
          afterTokens: afterSnapshot.usedTokens,
          summarizedCount: compaction.summarizedMessages,
          preservedCount: compaction.preservedMessages,
          summaryPreview: compaction.summaryPreview,
          ...(beforeCheckpointId ? { beforeCheckpointId } : {}),
          ...(compaction.preCompactionItems ? { preCompactionItems: compaction.preCompactionItems } : {})
        });
        await this.runtimeState.emitEvent(session.id, runId, {
          type: "context.snapshot",
          snapshot: afterSnapshot
        });
        if (newCheckpointId) {
          await this.runtimeState.emitEvent(session.id, runId, {
            type: "checkpoint.recorded",
            checkpointId: newCheckpointId,
            ...(parentCheckpointId ? { parentCheckpointId } : {}),
            messageCount: compaction.messages.length
          });
        }
        await this.runtimeState.flushEmits(session.id);

        return {
          compacted: true,
          beforeTokens: beforeSnapshot.usedTokens,
          afterTokens: afterSnapshot.usedTokens,
          summarizedMessages: compaction.summarizedMessages,
          preservedMessages: compaction.preservedMessages,
          ...(beforeCheckpointId ? { beforeCheckpointId } : {}),
          ...(compaction.summaryPreview ? { summaryPreview: compaction.summaryPreview } : {}),
          snapshot: afterSnapshot
        };
      } finally {
        await cleanupMcp();
      }
    } finally {
      this.runtimeState.compactingRuns.delete(input.sessionId);
      release();
      this.runtimeState.notifyIdleWaitersIfIdle();
    }
  }

  /**
   * 编辑指定用户消息并回退该回合及之后的历史与检查点，随后重新发送执行。
   * 可选按 diff-tracker 快照还原被回退回合的工作区文件变更。
   *
   * @author ding.shichen
   */
  async editAndResendMessage(input: {
    sessionId: string;
    messageId: string;
    content: string;
    attachments?: AttachmentRef[];
    restoreFiles?: boolean;
    skillId?: string | null;
  }): Promise<{
    runId: string;
    accepted: boolean;
    restoredFiles: string[];
    failedFiles: Array<{ filePath: string; error: string }>;
    detail: SessionDetail;
  }> {
    const { session, release } = await this.controlManager.acquireSessionForMutation(
      input.sessionId
    );
    try {
      await this.runtimeState.flushEmits(input.sessionId);
      const rawEvents = await this.driver.persistence.events.readAfter(input.sessionId, 0);
      const events = resolveEffectiveEvents(rawEvents);

      const targetIdx = events.findIndex(
        (env) => env.event.type === "message.user" && env.event.messageId === input.messageId
      );
      if (targetIdx < 0) {
        throw new Error(`User message not found: ${input.messageId}`);
      }

      const targetEnv = events[targetIdx]!;
      if (targetEnv.event.type !== "message.user") {
        throw new Error(`Message is not a user message: ${input.messageId}`);
      }

      const attachments = input.attachments ?? targetEnv.event.attachments ?? [];
      if (!input.content.trim() && attachments.length === 0) {
        throw new Error("Edited message content cannot be empty.");
      }

      const controller = new AbortController();
      let handedOffToGraph = false;
      this.runtimeState.startingRuns.add(input.sessionId);
      this.runtimeState.activeAbortControllers.set(input.sessionId, controller);
      try {
        const settings = await this.settingsService.getSettings();
        const explicitSkill = await resolveExplicitSkillForEditedTurn({
          driver: this.driver,
          workspaceRoot: session.workspaceRoot,
          isScratchWorkspace: Boolean(session.isScratchWorkspace),
          settings,
          newContent: input.content,
          requestedSkillId: input.skillId,
          originalContent: targetEnv.event.content,
          originalSkillId: targetEnv.event.skillId
        });
        const modelConfig = this.modelService.resolveModelConfig(settings, session.modelId, false);
        await syncPreSessionUploadsToSessionWorkspace(
          this.driver,
          session.workspaceRoot,
          attachments
        );
        const newMessageId = createId("msg_user");
        const runId = createId("run");
        const humanMessage = await prepareHumanMessageForTurn(
          this.driver,
          modelConfig,
          newMessageId,
          input.content,
          attachments,
          session.workspaceRoot
        );

        const cutoffSeq = targetIdx > 0 ? events[targetIdx - 1]!.seq : 0;
        const keptEvents = events.slice(0, targetIdx);
        const targetCheckpointId = findLatestCheckpointId(keptEvents);
        const fallbackMessages = await reconstructChatHistoryMessagesWithAttachments(keptEvents, {
          driver: this.driver,
          workspaceRoot: session.workspaceRoot,
          supportsVision: resolveModelInputModalities(modelConfig).includes("image")
        });

        let restoredFiles: string[] = [];
        let failedFiles: Array<{ filePath: string; error: string }> = [];
        if (input.restoreFiles) {
          const restoreRes = await restoreDiffFilesAfterSeq(
            resolveFsForRoot(this.driver, session.workspaceRoot),
            events,
            cutoffSeq
          );
          restoredFiles = restoreRes.restoredFiles;
          failedFiles = restoreRes.failedFiles;
        }

        await this.restoreCheckpointerState(
          input.sessionId,
          targetCheckpointId,
          fallbackMessages,
          settings
        );
        await this.truncateSessionEventsAfter(input.sessionId, cutoffSeq);

        const oldDefaultTitle = (
          targetEnv.event.content.trim() ||
          (targetEnv.event.attachments ?? []).map((a) => a.name).join(", ")
        ).slice(0, 48);
        if (cutoffSeq === 0 && oldDefaultTitle && session.title === oldDefaultTitle) {
          const nextTitle = (
            input.content.trim() ||
            attachments.map((a) => a.name).join(", ")
          ).slice(0, 48);
          if (nextTitle) {
            await this.driver.persistence.sessions.update(input.sessionId, {
              title: nextTitle,
              updatedAt: nowIso()
            });
          }
        }

        await this.runtimeState.emitEvent(input.sessionId, runId, {
          type: "session.rewound",
          toSeq: cutoffSeq,
          checkpointId: targetCheckpointId,
          restoredFiles
        });
        await this.runtimeState.emitEvent(input.sessionId, runId, {
          type: "message.user",
          messageId: newMessageId,
          content: input.content,
          attachments,
          ...(explicitSkill ? { skillId: explicitSkill.id } : {})
        });
        await this.runtimeState.transitionStatus(input.sessionId, runId, "running");
        await this.runtimeState.flushEmits(input.sessionId);

        if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(input.sessionId)) {
          if (!this.runtimeState.deletedSessionIds.has(input.sessionId)) {
            await this.runtimeState.transitionStatus(
              input.sessionId,
              "abort",
              "paused",
              "Aborted by user"
            );
            await this.runtimeState.flushEmits(input.sessionId);
          }
          const detail = await this.sessionService.getSessionDetail(input.sessionId);
          return { runId, accepted: true, restoredFiles, failedFiles, detail };
        }

        const detail = await this.sessionService.getSessionDetail(input.sessionId);
        handedOffToGraph = true;
        void this.onRunAgentGraph?.(
          input.sessionId,
          runId,
          { messages: [humanMessage] },
          {
            userMessageId: newMessageId,
            userPromptPreview: input.content,
            activeSkillId: explicitSkill?.id,
            abortController: controller
          }
        );

        return { runId, accepted: true, restoredFiles, failedFiles, detail };
      } finally {
        if (
          !handedOffToGraph &&
          this.runtimeState.activeAbortControllers.get(input.sessionId) === controller
        ) {
          this.runtimeState.activeAbortControllers.delete(input.sessionId);
        }
      }
    } finally {
      this.runtimeState.startingRuns.delete(input.sessionId);
      release();
      this.runtimeState.notifyIdleWaitersIfIdle();
    }
  }

  /**
   * 保留目标回合的用户提示词，回退其后全部助手输出与检查点并重新生成回复。
   *
   * @author ding.shichen
   */
  async regenerateMessage(input: {
    sessionId: string;
    messageId: string;
    userMessageId?: string;
    restoreFiles?: boolean;
  }): Promise<{
    runId: string;
    accepted: boolean;
    restoredFiles: string[];
    failedFiles: Array<{ filePath: string; error: string }>;
    detail: SessionDetail;
  }> {
    const { session, release } = await this.controlManager.acquireSessionForMutation(
      input.sessionId
    );
    try {
      await this.runtimeState.flushEmits(input.sessionId);
      const rawEvents = await this.driver.persistence.events.readAfter(input.sessionId, 0);
      const events = resolveEffectiveEvents(rawEvents);

      const userIdx = findTurnUserEventIndex(events, input.messageId, input.userMessageId);
      if (userIdx < 0) {
        throw new Error(`Target turn not found for message: ${input.messageId}`);
      }

      const userEnv = events[userIdx]!;
      if (userEnv.event.type !== "message.user") {
        throw new Error(`Target turn is missing a user message: ${input.messageId}`);
      }

      const controller = new AbortController();
      let handedOffToGraph = false;
      this.runtimeState.startingRuns.add(input.sessionId);
      this.runtimeState.activeAbortControllers.set(input.sessionId, controller);
      try {
        const settings = await this.settingsService.getSettings();
        const activeSkillId =
          userEnv.event.skillId ??
          (
            await resolveExplicitSkillForTurn(
              this.driver,
              session.workspaceRoot,
              settings,
              userEnv.event.content
            )
          )?.id;
        const modelConfig = this.modelService.resolveModelConfig(settings, session.modelId, false);
        const attachments = userEnv.event.attachments ?? [];
        const runId = createId("run");
        const humanMessage = await prepareHumanMessageForTurn(
          this.driver,
          modelConfig,
          userEnv.event.messageId,
          userEnv.event.content,
          attachments,
          session.workspaceRoot
        );

        const keptBeforeUser = events.slice(0, userIdx);
        const prevCheckpointId = findLatestCheckpointId(keptBeforeUser);
        const fallbackMessages = await reconstructChatHistoryMessagesWithAttachments(keptBeforeUser, {
          driver: this.driver,
          workspaceRoot: session.workspaceRoot,
          supportsVision: resolveModelInputModalities(modelConfig).includes("image")
        });
        const cutoffSeq = userEnv.seq;

        let restoredFiles: string[] = [];
        let failedFiles: Array<{ filePath: string; error: string }> = [];
        if (input.restoreFiles) {
          const restoreRes = await restoreDiffFilesAfterSeq(
            resolveFsForRoot(this.driver, session.workspaceRoot),
            events,
            cutoffSeq
          );
          restoredFiles = restoreRes.restoredFiles;
          failedFiles = restoreRes.failedFiles;
        }

        await this.restoreCheckpointerState(
          input.sessionId,
          prevCheckpointId,
          fallbackMessages,
          settings
        );
        await this.truncateSessionEventsAfter(input.sessionId, cutoffSeq);

        await this.runtimeState.emitEvent(input.sessionId, runId, {
          type: "session.rewound",
          toSeq: cutoffSeq,
          checkpointId: prevCheckpointId,
          restoredFiles
        });
        await this.runtimeState.transitionStatus(input.sessionId, runId, "running");
        await this.runtimeState.flushEmits(input.sessionId);

        if (controller.signal.aborted || this.runtimeState.deletedSessionIds.has(input.sessionId)) {
          if (!this.runtimeState.deletedSessionIds.has(input.sessionId)) {
            await this.runtimeState.transitionStatus(
              input.sessionId,
              "abort",
              "paused",
              "Aborted by user"
            );
            await this.runtimeState.flushEmits(input.sessionId);
          }
          const detail = await this.sessionService.getSessionDetail(input.sessionId);
          return { runId, accepted: true, restoredFiles, failedFiles, detail };
        }

        const detail = await this.sessionService.getSessionDetail(input.sessionId);
        handedOffToGraph = true;
        void this.onRunAgentGraph?.(
          input.sessionId,
          runId,
          { messages: [humanMessage] },
          {
            userMessageId: userEnv.event.messageId,
            userPromptPreview: userEnv.event.content,
            activeSkillId,
            abortController: controller
          }
        );

        return { runId, accepted: true, restoredFiles, failedFiles, detail };
      } finally {
        if (
          !handedOffToGraph &&
          this.runtimeState.activeAbortControllers.get(input.sessionId) === controller
        ) {
          this.runtimeState.activeAbortControllers.delete(input.sessionId);
        }
      }
    } finally {
      this.runtimeState.startingRuns.delete(input.sessionId);
      release();
      this.runtimeState.notifyIdleWaitersIfIdle();
    }
  }

  /**
   * 从指定消息或检查点分叉创建独立的新会话，完整复制该节点之前的事件日志与 LangGraph 检查点状态。
   *
   * @author ding.shichen
   */
  async forkSession(input: {
    sessionId: string;
    messageId?: string;
    userMessageId?: string;
    checkpointId?: string;
    title?: string;
  }): Promise<{ session: SessionSummary; detail: SessionDetail }> {
    if (this.runtimeState.isSessionBusy(input.sessionId)) {
      throw new Error("当前回合正在运行中，无法创建分支会话。");
    }
    const sourceSession = await this.driver.persistence.sessions.get(input.sessionId);
    if (!sourceSession) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    if (this.runtimeState.isSessionBusy(input.sessionId) || sourceSession.status === "running") {
      throw new Error("当前回合正在运行中，无法创建分支会话。");
    }

    await this.runtimeState.flushEmits(input.sessionId);
    const rawEvents = await this.driver.persistence.events.readAfter(input.sessionId, 0);
    const events = resolveEffectiveEvents(rawEvents);

    let cutoffSeq = events.length > 0 ? events[events.length - 1]!.seq : 0;
    let targetCheckpointId: string | undefined;
    let prevCheckpointId: string | undefined;
    let extraUserMessage: HumanMessage | undefined;

    const settings = await this.settingsService.getSettings();
    const forkSupportsVision = this.resolveSessionSupportsVision(settings, sourceSession.modelId);

    if (input.checkpointId) {
      const cpIdx = events.findIndex(
        (env) =>
          env.event.type === "checkpoint.recorded" &&
          env.event.checkpointId === input.checkpointId
      );
      if (cpIdx < 0) {
        throw new Error(`Checkpoint not found: ${input.checkpointId}`);
      }
      cutoffSeq = findTurnEndSeq(events, cpIdx);
      targetCheckpointId = input.checkpointId;
    } else if (input.messageId || input.userMessageId) {
      const userAnchorIdx = input.messageId
        ? events.findIndex(
            (env) => env.event.type === "message.user" && env.event.messageId === input.messageId
          )
        : -1;
      if (userAnchorIdx >= 0) {
        const userEnv = events[userAnchorIdx]!;
        cutoffSeq = userEnv.seq;
        prevCheckpointId = findLatestCheckpointId(events.slice(0, userAnchorIdx));
        if (userEnv.event.type === "message.user") {
          extraUserMessage = await buildFallbackHumanMessageWithAttachments(userEnv.event, {
            driver: this.driver,
            workspaceRoot: sourceSession.workspaceRoot,
            supportsVision: forkSupportsVision
          });
        }
      } else {
        const turnUserIdx = findTurnUserEventIndex(
          events,
          input.messageId ?? "",
          input.userMessageId
        );
        if (turnUserIdx < 0) {
          throw new Error(
            `Target message not found for fork: ${input.messageId ?? input.userMessageId}`
          );
        }
        const turnEndIdx = findTurnBoundaryEndIndex(events, turnUserIdx);
        cutoffSeq = events[turnEndIdx]!.seq;
        targetCheckpointId = findLatestCheckpointId(events.slice(turnUserIdx, turnEndIdx + 1));
      }
    } else {
      targetCheckpointId = findLatestCheckpointId(events);
    }

    const copiedEvents = events.filter(
      (env) => env.seq <= cutoffSeq && env.event.type !== "session.rewound"
    );

    const forkedTitle =
      input.title?.trim() ||
      (sourceSession.title.endsWith(" (分支)") || sourceSession.title.endsWith(" (Fork)")
        ? sourceSession.title
        : `${sourceSession.title} (分支)`).slice(0, 64);

    const now = nowIso();
    const newSessionId = createId("sess");
    const isScratchWorkspace = Boolean(sourceSession.isScratchWorkspace);
    let forkedWorkspaceRoot = sourceSession.worktree
      ? sourceSession.worktree.repoRoot
      : sourceSession.workspaceRoot;
    let allocatedScratchDir = false;

    if (isScratchWorkspace && this.driver.env.getSessionScratchDir) {
      forkedWorkspaceRoot = await this.driver.env.getSessionScratchDir(newSessionId);
      allocatedScratchDir = true;
      if (sourceSession.workspaceRoot && forkedWorkspaceRoot !== sourceSession.workspaceRoot) {
        await copyScratchWorkspaceFilesIfPresent(sourceSession.workspaceRoot, forkedWorkspaceRoot);
      }
    }

    const lastCopiedUserEvent = [...copiedEvents]
      .reverse()
      .find((env) => env.event.type === "message.user");
    let newSession: SessionSummary;
    try {
      newSession = await this.driver.persistence.sessions.create({
        id: newSessionId,
        title: forkedTitle,
        status: "idle",
        permissionMode: sourceSession.permissionMode,
        workspaceRoot: forkedWorkspaceRoot,
        ...(sourceSession.projectId ? { projectId: sourceSession.projectId } : {}),
        ...(isScratchWorkspace ? { isScratchWorkspace: true } : {}),
        modelId: sourceSession.modelId,
        ...(sourceSession.reasoningEffort !== undefined
          ? { reasoningEffort: sourceSession.reasoningEffort }
          : {}),
        lastSeq: 0,
        isUnread: false,
        isPinned: false,
        isArchived: false,
        ...(sourceSession.isEphemeral ? { isEphemeral: true } : {}),
        groupId: sourceSession.groupId,
        createdAt: now,
        updatedAt: now,
        ...(lastCopiedUserEvent ? { lastUserMessageAt: lastCopiedUserEvent.timestamp } : {})
      });
    } catch (err) {
      if (allocatedScratchDir) {
        await this.driver.env.deleteSessionScratchDir?.(newSessionId).catch(() => {});
      }
      throw err;
    }

    for (const env of copiedEvents) {
      await this.runtimeState.emitEvent(newSession.id, env.runId, env.event, {
        updateLastUserMessageAt: false
      });
    }
    const lastCopied = copiedEvents[copiedEvents.length - 1]?.event;
    if (
      copiedEvents.length > 0 &&
      !(lastCopied?.type === "session.status" && lastCopied.status === "idle")
    ) {
      await this.runtimeState.emitEvent(newSession.id, createId("fork"), {
        type: "session.status",
        status: "idle",
        reason: "Forked from source session"
      });
    }
    await this.runtimeState.flushEmits(newSession.id);

    const fallbackMessages = await reconstructChatHistoryMessagesWithAttachments(copiedEvents, {
      driver: this.driver,
      workspaceRoot: sourceSession.workspaceRoot,
      supportsVision: forkSupportsVision
    });
    await this.cloneCheckpointerForFork({
      sourceSessionId: input.sessionId,
      targetSessionId: newSession.id,
      targetCheckpointId,
      prevCheckpointId,
      extraUserMessage,
      fallbackMessages,
      settings
    });

    const detail = await this.sessionService.getSessionDetail(newSession.id);
    return { session: detail.session, detail };
  }

  /**
   * 将当前会话回退到指定检查点回合或指定消息之前，并可选按 diff-tracker 快照还原工作区文件变更。
   *
   * @author ding.shichen
   */
  async rewindSession(input: {
    sessionId: string;
    checkpointId?: string;
    beforeMessageId?: string;
    restoreFiles?: boolean;
  }): Promise<{
    rewound: boolean;
    toSeq: number;
    checkpointId?: string;
    restoredFiles: string[];
    failedFiles: Array<{ filePath: string; error: string }>;
    detail: SessionDetail;
  }> {
    if (!input.checkpointId && !input.beforeMessageId) {
      throw new Error("Either checkpointId or beforeMessageId must be provided.");
    }
    const { session, release } = await this.controlManager.acquireSessionForMutation(
      input.sessionId,
      { allowAwaitingInterrupt: true }
    );
    try {
      await this.runtimeState.flushEmits(input.sessionId);
      const rawEvents = await this.driver.persistence.events.readAfter(input.sessionId, 0);
      const events = resolveEffectiveEvents(rawEvents);

      let cutoffSeq = 0;
      let targetCheckpointId: string | undefined;
      let keptEvents: HarnessEventEnvelope[] = [];

      if (input.checkpointId) {
        const cpIdx = events.findIndex(
          (env) =>
            env.event.type === "checkpoint.recorded" &&
            env.event.checkpointId === input.checkpointId
        );
        if (cpIdx < 0) {
          throw new Error(`Checkpoint not found: ${input.checkpointId}`);
        }
        cutoffSeq = findTurnEndSeq(events, cpIdx);
        keptEvents = events.filter((env) => env.seq <= cutoffSeq);
        targetCheckpointId = input.checkpointId;
      } else if (input.beforeMessageId) {
        const msgIdx = events.findIndex(
          (env) =>
            (env.event.type === "message.user" || env.event.type === "message.completed") &&
            env.event.messageId === input.beforeMessageId
        );
        if (msgIdx < 0) {
          throw new Error(`Message not found: ${input.beforeMessageId}`);
        }
        cutoffSeq = msgIdx > 0 ? events[msgIdx - 1]!.seq : 0;
        keptEvents = events.slice(0, msgIdx);
        targetCheckpointId = findLatestCheckpointId(keptEvents);
      }

      let restoredFiles: string[] = [];
      let failedFiles: Array<{ filePath: string; error: string }> = [];
      if (input.restoreFiles) {
        const restoreRes = await restoreDiffFilesAfterSeq(
          resolveFsForRoot(this.driver, session.workspaceRoot),
          events,
          cutoffSeq
        );
        restoredFiles = restoreRes.restoredFiles;
        failedFiles = restoreRes.failedFiles;
      }

      const settings = await this.settingsService.getSettings();
      const fallbackMessages = await reconstructChatHistoryMessagesWithAttachments(keptEvents, {
        driver: this.driver,
        workspaceRoot: session.workspaceRoot,
        supportsVision: this.resolveSessionSupportsVision(settings, session.modelId)
      });
      await this.restoreCheckpointerState(
        input.sessionId,
        targetCheckpointId,
        fallbackMessages,
        settings
      );
      await this.truncateSessionEventsAfter(input.sessionId, cutoffSeq);

      if (cutoffSeq === 0 && events[0]?.event.type === "message.user") {
        const firstEv = events[0].event;
        const firstDerivedTitle = (
          firstEv.content.trim() ||
          (firstEv.attachments ?? []).map((a) => a.name).join(", ")
        ).slice(0, 48);
        if (firstDerivedTitle && session.title === firstDerivedTitle) {
          await this.driver.persistence.sessions.update(input.sessionId, {
            title: "新对话",
            updatedAt: nowIso()
          });
        }
      }

      const runId = createId("rewind");
      await this.runtimeState.emitEvent(input.sessionId, runId, {
        type: "session.rewound",
        toSeq: cutoffSeq,
        checkpointId: targetCheckpointId,
        restoredFiles
      });
      await this.runtimeState.transitionStatus(
        input.sessionId,
        runId,
        "idle",
        "Rewound to checkpoint"
      );
      await this.runtimeState.flushEmits(input.sessionId);

      const detail = await this.sessionService.getSessionDetail(input.sessionId);
      return {
        rewound: true,
        toSeq: cutoffSeq,
        checkpointId: targetCheckpointId,
        restoredFiles,
        failedFiles,
        detail
      };
    } finally {
      release();
    }
  }
}
