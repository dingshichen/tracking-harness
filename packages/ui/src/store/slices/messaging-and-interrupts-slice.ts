import {
  extractLeadingSlashSkillToken,
  filterFinalArtifacts,
  getEnabledModels,
  type InlineDiffComment,
  type MessageReplyPreview
} from "@tracking-harness/protocol";
import {
  formatCompactTokens
} from "../../utils/context-metrics.js";
import { formatSessionErrorDisplay } from "../../utils/session-error.js";
import type {
  UiChatMessage,
  UiBotRouterActivity,
  HarnessStoreSlice
} from "../types.js";
import {
  isBotOrGroupSession,
  assertControllerForAction,
  resolveActiveSession,
  isAwaitingInterruptStatus
} from "../selectors.js";
import {
  storeRuntime
} from "../runtime-context.js";
import {
  writeSessionDraft,
  resolveCurrentDraftOwnerId,
  ensureActiveSessionId,
  isRevokedCloudSessionError,
  quietlyExitRevokedSession
} from "../helpers/session-cache-and-drafts.js";
import {
  buildMessagesFromEvents
} from "../helpers/history-event-replay.js";
import {
  attachFallbackTodosToMessages
} from "../helpers/message-segment-reducers.js";
import {
  needsLocalDaemonRuntimeContextRefresh,
  submitInterruptAction
} from "../helpers/auth-and-takeover-helpers.js";
import {
  buildSessionPoolUpdatePatch,
  resolveSessionOrigin
} from "../helpers/unified-desktop.js";
import {
  isPlanApprovalInterrupt,
  markPlanRecordDecision,
  resolveDefaultPlanTargetMode
} from "../helpers/plan-records.js";

type MessagingAndInterruptsSliceKeys =
  | "sideChatOpen"
  | "sideChatMessages"
  | "sideChatLoading"
  | "sideChatModelWarning"
  | "messages"
  | "subagentRuns"
  | "backgroundTasks"
  | "planRecords"
  | "pendingAttachments"
  | "pendingComposerInsertion"
  | "compactions"
  | "compactingSessionId"
  | "pinnedContextMessageIdsBySession"
  | "pinnedContextAssetIdsBySession"
  | "pinnedContextToolCallIdsBySession"
  | "excludedContextToolCallIdsBySession"
  | "pendingInterrupt"
  | "interruptSubmitting"
  | "interruptError"
  | "sessionError"
  | "mcpWarnings"
  | "inlineComments"
  | "addPendingAttachment"
  | "removePendingAttachment"
  | "sendMessage"
  | "editAndResendMessage"
  | "regenerateMessage"
  | "forkSession"
  | "rewindSession"
  | "compactSession"
  | "togglePinContextMessage"
  | "togglePinContextAsset"
  | "togglePinContextToolCall"
  | "toggleExcludeContextToolCall"
  | "restoreBeforeCompaction"
  | "clearSessionError"
  | "clearSessionLoadError"
  | "clearMcpWarnings"
  | "steerRun"
  | "abortRun"
  | "submitClarification"
  | "submitApproval"
  | "submitTakeover"
  | "clearSideChat"
  | "sendSideChat"
  | "addInlineComment"
  | "removeInlineComment"
  | "submitInlineComments";

const inFlightInlineCommentSubmits = new Set<string>();

export const createMessagingAndInterruptsSlice: HarnessStoreSlice<MessagingAndInterruptsSliceKeys> = (set, get) => ({
  sideChatOpen: false,

  sideChatMessages: [],

  sideChatLoading: false,

  sideChatModelWarning: false,

  messages: [],

  subagentRuns: [],

  backgroundTasks: [],

  planRecords: [],

  pendingAttachments: [],

  pendingComposerInsertion: null,

  compactions: [],

  compactingSessionId: null,

  pinnedContextMessageIdsBySession: {},

  pinnedContextAssetIdsBySession: {},

  pinnedContextToolCallIdsBySession: {},

  excludedContextToolCallIdsBySession: {},

  pendingInterrupt: null,

  interruptSubmitting: false,

  interruptError: null,

  sessionError: null,

  mcpWarnings: [],

  inlineComments: [],

  addPendingAttachment: (att, targetSessionId) =>
    set((s) => {
      const currentOwnerId = resolveCurrentDraftOwnerId(s);
      if (targetSessionId !== undefined && targetSessionId !== currentOwnerId) {
        if (!targetSessionId || !s.sessions.some((item) => item.id === targetSessionId)) {
          return {};
        }
        const prevDraft = s.sessionDrafts[targetSessionId] ?? {
          inlineComments: [],
          pendingAttachments: []
        };
        return {
          sessionDrafts: writeSessionDraft(s.sessionDrafts, targetSessionId, {
            inlineComments: prevDraft.inlineComments,
            pendingAttachments: [...prevDraft.pendingAttachments, att],
            composerText: prevDraft.composerText,
            replyTarget: prevDraft.replyTarget
          })
        };
      }
      const nextAttachments = [...s.pendingAttachments, att];
      return {
        pendingAttachments: nextAttachments,
        sessionDrafts: writeSessionDraft(s.sessionDrafts, currentOwnerId, {
          inlineComments: s.inlineComments,
          pendingAttachments: nextAttachments,
          composerText: s.composerText,
          replyTarget: s.composerReplyTarget
        })
      };
    }),

  removePendingAttachment: (id) =>
    set((s) => {
      const nextAttachments = s.pendingAttachments.filter((a) => a.id !== id);
      return {
        pendingAttachments: nextAttachments,
        sessionDrafts: writeSessionDraft(s.sessionDrafts, resolveCurrentDraftOwnerId(s), {
          inlineComments: s.inlineComments,
          pendingAttachments: nextAttachments,
          composerText: s.composerText,
          replyTarget: s.composerReplyTarget
        })
      };
    }),

  sendMessage: async (
    content: string,
    options?: {
      skillId?: string;
      replyToMessageId?: string;
      replyMode?: "thread" | "quote";
      replyPreview?: MessageReplyPreview;
    }
  ) => {
    const preState = get();
    if (resolveActiveSession(preState)?.readOnly) {
      return false;
    }
    const offlineLocked =
      preState.executionMode === "cloud" &&
      (preState.cloudSyncStatus === "offline" ||
        (preState.activeSessionId !== null &&
          preState.sessionSyncById[preState.activeSessionId]?.syncStatus === "offline"));
    if (offlineLocked) {
      preState.showToast("当前网络已离线，恢复连接后可继续发送。");
      return false;
    }
    if (preState.activeSessionId && !assertControllerForAction(preState)) {
      return false;
    }
    if (
      preState.activeSessionId &&
      (preState.activeSessionStatus === "running" ||
        isAwaitingInterruptStatus(preState.activeSessionStatus) ||
        preState.pendingInterrupt !== null)
    ) {
      preState.showToast(
        preState.activeSessionStatus === "running"
          ? "当前回合仍在运行，请等待完成或先停止后再试。"
          : "请先处理上方待确认项后再继续。"
      );
      return false;
    }

    const hadNoSession = !get().activeSessionId;
    const wasDormantCloudSpace = Boolean(
      preState.executionMode === "cloud" &&
        preState.activeSessionId &&
        preState.activeSessionSpaceStatus === "stopped"
    );
    const preSessionAttachments = hadNoSession ? get().pendingAttachments : [];
    const initialTitle =
      (content.trim() || preSessionAttachments.map((a) => a.name).join(", ")).slice(0, 48) ||
      undefined;
    let targetSessionId: string | null = get().activeSessionId;

    // 0ms 乐观渲染：点击发送后立即呈现用户消息气泡与单行动态思考栏，消除服务端首包前的空白等待
    const now = new Date().toISOString();
    const optSeq = ++storeRuntime.optimisticMsgSeq;
    const optUserId = `opt_usr_${Date.now()}_${optSeq}`;
    const optAstId = `opt_ast_${Date.now()}_${optSeq}`;
    const currentActiveSessForSend = resolveActiveSession(get());
    const isCloudImSession =
      get().executionMode === "cloud" && isBotOrGroupSession(currentActiveSessForSend);
    const optimisticRouterState: UiBotRouterActivity | null =
      isCloudImSession &&
      currentActiveSessForSend?.kind === "bot_dm" &&
      currentActiveSessForSend.botId
        ? {
            botId: currentActiveSessForSend.botId,
            botName: currentActiveSessForSend.title,
            state: "thinking",
            updatedAt: now,
            optimistic: true
          }
        : null;

    const currentSender = get().currentUser;
    const initialOptimisticAttachments = get().pendingAttachments;
    const optUserMsg: UiChatMessage = {
      id: optUserId,
      role: "user",
      text: content,
      ...(isCloudImSession && currentSender
        ? {
            sender: {
              kind: "user",
              id: currentSender.id,
              name: currentSender.displayName,
              ...(currentSender.avatar ? { avatar: currentSender.avatar } : {})
            }
          }
        : {}),
      ...(options?.replyToMessageId ? { replyToMessageId: options.replyToMessageId } : {}),
      ...(options?.replyToMessageId && options?.replyMode ? { replyMode: options.replyMode } : {}),
      ...(options?.replyToMessageId && options?.replyPreview
        ? { replyPreview: options.replyPreview }
        : {}),
      ...(initialOptimisticAttachments.length > 0
        ? { attachments: initialOptimisticAttachments }
        : {}),
      toolCalls: [],
      diffs: [],
      artifacts: [],
      createdAt: now,
      turnUserMessageId: optUserId,
      optimistic: true
    };
    const optAstMsg: UiChatMessage = {
      id: optAstId,
      role: "assistant",
      text: "",
      toolCalls: [],
      diffs: [],
      artifacts: [],
      segments: [],
      createdAt: now,
      isStreaming: true,
      turnUserMessageId: optUserId,
      optimistic: true
    };
    const optimisticHandle = {
      epoch: storeRuntime.serverEpoch,
      targetSessionId,
      userMsg: optUserMsg,
      astMsg: optAstMsg
    };
    storeRuntime.inFlightOptimisticTurn = isCloudImSession ? null : optimisticHandle;
    set((s) => ({
      messages: [
        ...s.messages.filter(
          (m) =>
            !(
              m.role === "assistant" &&
              m.optimistic &&
              !m.text &&
              !m.reasoning &&
              m.toolCalls.length === 0
            )
        ),
        optUserMsg,
        ...(isCloudImSession ? [] : [optAstMsg])
      ],
      ...(optimisticRouterState
        ? {
            botRouterStates: s.botRouterStates.some(
              (a) => a.botId === optimisticRouterState.botId
            )
              ? s.botRouterStates
              : [...s.botRouterStates, optimisticRouterState]
          }
        : {}),
      sessionError: null,
      mcpWarnings: [],
      suppressViewportAutoScroll: false
    }));

    const clearOptimisticPlaceholders = () => {
      if (storeRuntime.inFlightOptimisticTurn === optimisticHandle) {
        storeRuntime.inFlightOptimisticTurn = null;
      }
      set((s) => {
        const hasOpt = s.messages.some((m) => m.id === optUserId || m.id === optAstId);
        const hasOptRouter = s.botRouterStates.some((a) => a.optimistic);
        if (!hasOpt && !hasOptRouter) return {};
        return {
          ...(hasOpt
            ? { messages: s.messages.filter((m) => m.id !== optUserId && m.id !== optAstId) }
            : {}),
          ...(hasOptRouter
            ? {
                botRouterStates: s.botRouterStates.filter((a) => !a.optimistic)
              }
            : {})
        };
      });
    };

    try {
      if (needsLocalDaemonRuntimeContextRefresh(get())) {
        await get().syncLocalDaemonRuntimeContext();
      }

      const sendEpoch = storeRuntime.serverEpoch;
      const activeSessionId = await ensureActiveSessionId(get, set, { title: initialTitle });
      if (!activeSessionId) {
        clearOptimisticPlaceholders();
        return false;
      }
      targetSessionId = activeSessionId;
      optimisticHandle.targetSessionId = activeSessionId;
      const { client, pendingAttachments } = get();
      const attachmentsToSend =
        get().activeSessionId === activeSessionId
          ? pendingAttachments.length > 0
            ? pendingAttachments
            : preSessionAttachments
          : preSessionAttachments;

      if (get().activeSessionId === activeSessionId) {
        set({ sessionError: null });
      }

      const isImConversation = isCloudImSession || isBotOrGroupSession(currentActiveSessForSend);
      const trimmedExplicitId = options?.skillId?.trim();
      const leadingToken =
        isImConversation || trimmedExplicitId ? null : extractLeadingSlashSkillToken(content);
      const matchedSkillId =
        trimmedExplicitId ||
        (leadingToken &&
        get().skills.some((sk) => sk.id === leadingToken && sk.enabled !== false)
          ? leadingToken
          : undefined);

      await client.call("session.send", {
        sessionId: activeSessionId,
        content,
        attachments: attachmentsToSend,
        ...(matchedSkillId ? { skillId: matchedSkillId } : {}),
        ...(options?.replyToMessageId ? { replyToMessageId: options.replyToMessageId } : {}),
        ...(options?.replyToMessageId && options?.replyMode
          ? { replyMode: options.replyMode }
          : {}),
        ...(options?.replyToMessageId && options?.replyPreview
          ? { replyPreview: options.replyPreview }
          : {})
      });
      if (storeRuntime.inFlightOptimisticTurn === optimisticHandle) {
        storeRuntime.inFlightOptimisticTurn = null;
      }
      if (wasDormantCloudSpace && get().activeSessionId === activeSessionId) {
        set({
          activeSessionSpaceStatus: "running",
          activeSessionSnapshotUnavailable: false,
          wakingSessionSpace: false
        });
        void client
          .call("workspace.env", { sessionId: activeSessionId })
          .then((env) => {
            if (get().activeSessionId === activeSessionId && env) {
              set({ environment: env });
            }
          })
          .catch(() => {});
        if (get().openPanels.includes("files")) {
          void get().refreshWorkspaceTree();
        }
      }

      // 仅在 session.send RPC 成功后精确清除本次发送的附件与草稿文本/引用，避免失败时永久丢失
      const sentIds = new Set(attachmentsToSend.map((a) => a.id));
      set((s) => {
        const currentDraftOwnerId = resolveCurrentDraftOwnerId(s);
        if (currentDraftOwnerId === activeSessionId) {
          const remaining =
            sentIds.size > 0
              ? s.pendingAttachments.filter((a) => !sentIds.has(a.id))
              : s.pendingAttachments;
          const shouldClearText =
            !s.composerText.trim() || s.composerText.trim() === content.trim();
          const nextComposerText = shouldClearText ? "" : s.composerText;
          const nextReplyTarget =
            !options?.replyToMessageId ||
            s.composerReplyTarget?.messageId === options.replyToMessageId
              ? null
              : s.composerReplyTarget;
          return {
            ...(sentIds.size > 0 ? { pendingAttachments: remaining } : {}),
            ...(nextComposerText !== s.composerText ? { composerText: nextComposerText } : {}),
            ...(nextReplyTarget !== s.composerReplyTarget
              ? { composerReplyTarget: nextReplyTarget }
              : {}),
            ...(shouldClearText && s.composerText !== ""
              ? { composerDraftEpoch: s.composerDraftEpoch + 1 }
              : {}),
            sessionDrafts: writeSessionDraft(s.sessionDrafts, activeSessionId, {
              inlineComments: s.inlineComments,
              pendingAttachments: remaining,
              composerText: nextComposerText,
              replyTarget: nextReplyTarget
            })
          };
        }
        const saved = s.sessionDrafts[activeSessionId];
        if (!saved) return {};
        const remaining =
          sentIds.size > 0
            ? saved.pendingAttachments.filter((a) => !sentIds.has(a.id))
            : saved.pendingAttachments;
        return {
          sessionDrafts: writeSessionDraft(s.sessionDrafts, activeSessionId, {
            inlineComments: saved.inlineComments,
            pendingAttachments: remaining,
            composerText: "",
            replyTarget: null
          })
        };
      });

      const currentEphemeral = get().activeEphemeralSession;
      if (currentEphemeral && currentEphemeral.id === activeSessionId) {
        if (
          initialTitle &&
          (!currentEphemeral.title || currentEphemeral.title === "新对话")
        ) {
          set({
            activeEphemeralSession: {
              ...currentEphemeral,
              title: initialTitle,
              updatedAt: new Date().toISOString()
            }
          });
        }
      } else {
        if (!isImConversation && sendEpoch === storeRuntime.serverEpoch) {
          set((s) =>
            buildSessionPoolUpdatePatch(s, resolveSessionOrigin(s, activeSessionId), (list) =>
              list
                .map((item) =>
                  item.id === activeSessionId
                    ? {
                        ...item,
                        ...(item.status === "idle" ? { status: "running" as const } : {}),
                        lastUserMessageAt: now
                      }
                    : item
                )
                .sort(
                  (a, b) =>
                    (Date.parse(b.lastUserMessageAt || b.createdAt || "") || 0) -
                    (Date.parse(a.lastUserMessageAt || a.createdAt || "") || 0)
                )
            )
          );
        }
        try {
          const updatedList = await client.call("session.list");
          if (sendEpoch === storeRuntime.serverEpoch && Array.isArray(updatedList)) {
            const origin = resolveSessionOrigin(get(), activeSessionId);
            set((s) =>
              buildSessionPoolUpdatePatch(s, origin, () =>
                updatedList.filter((item) => !item.isEphemeral)
              )
            );
          }
        } catch {
          // 列表刷新失败不回滚已成功发送的消息
        }
      }
      return true;
    } catch (err) {
      clearOptimisticPlaceholders();
      const reason = err instanceof Error ? err.message : String(err);
      const message = reason.trim() || "发送消息时发生未知错误。";
      const fallbackSessionId = targetSessionId ?? get().activeSessionId;

      // 冷启动先自动建会话时 selectSession 会重置 pendingAttachments；若随后发送失败需回填冷启动前附件
      if (hadNoSession && preSessionAttachments.length > 0 && fallbackSessionId) {
        set((s) => {
          if (s.activeSessionId === fallbackSessionId) {
            const existingIds = new Set(s.pendingAttachments.map((a) => a.id));
            const restored = [
              ...preSessionAttachments.filter((a) => !existingIds.has(a.id)),
              ...s.pendingAttachments
            ];
            return {
              pendingAttachments: restored,
              sessionDrafts: writeSessionDraft(s.sessionDrafts, fallbackSessionId, {
                inlineComments: s.inlineComments,
                pendingAttachments: restored,
                composerText: s.composerText,
                replyTarget: s.composerReplyTarget
              })
            };
          }
          const saved = s.sessionDrafts[fallbackSessionId] ?? {
            inlineComments: [],
            pendingAttachments: []
          };
          const existingIds = new Set(saved.pendingAttachments.map((a) => a.id));
          const restored = [
            ...preSessionAttachments.filter((a) => !existingIds.has(a.id)),
            ...saved.pendingAttachments
          ];
          return {
            sessionDrafts: writeSessionDraft(s.sessionDrafts, fallbackSessionId, {
              inlineComments: saved.inlineComments,
              pendingAttachments: restored,
              composerText: saved.composerText,
              replyTarget: saved.replyTarget
            })
          };
        });
      }

      if (
        get().executionMode === "cloud" &&
        targetSessionId &&
        currentActiveSessForSend?.kind === "bot_dm" &&
        isRevokedCloudSessionError(err, "bot_dm")
      ) {
        await quietlyExitRevokedSession(get, set, targetSessionId);
        return false;
      }

      if (!targetSessionId || get().activeSessionId === targetSessionId) {
        set({
          sessionError: {
            code: "SEND_MESSAGE_ERROR",
            message,
            recoverable: true,
            timestamp: new Date().toISOString()
          }
        });
      } else {
        const display = formatSessionErrorDisplay({
          code: "SEND_MESSAGE_ERROR",
          message
        });
        get().showToast(`发送消息失败：${display.summary}`);
      }
      if (currentActiveSessForSend?.kind === "user_dm") {
        void get().refreshSessions().catch(() => {});
      }
      return false;
    }
  },

  editAndResendMessage: async ({
    messageId,
    content,
    attachments,
    restoreFiles = false,
    skillId
  }) => {
    const preState = get();
    const targetSessionId = preState.activeSessionId;
    if (!targetSessionId) return false;
    if (isBotOrGroupSession(resolveActiveSession(preState))) return false;
    if (
      preState.activeSessionStatus === "running" ||
      isAwaitingInterruptStatus(preState.activeSessionStatus) ||
      preState.pendingInterrupt !== null
    ) {
      preState.showToast("请先等待当前回合结束或处理待确认项。");
      return false;
    }

    try {
      if (needsLocalDaemonRuntimeContextRefresh(get())) {
        await get().syncLocalDaemonRuntimeContext();
      }
      const res = await get().client.call("session.editAndResend", {
        sessionId: targetSessionId,
        messageId,
        content,
        ...(attachments !== undefined ? { attachments } : {}),
        ...(skillId !== undefined ? { skillId } : {}),
        restoreFiles
      });

      const current = get();
      if (
        current.activeSessionId === targetSessionId &&
        current.lastSeenSeq < res.detail.session.lastSeq
      ) {
        const built = buildMessagesFromEvents(res.detail.events, res.detail.session.status);
        const visibleArtifacts = filterFinalArtifacts(res.detail.artifacts);
        set((s) => ({
          activeSessionStatus: res.detail.session.status,
          activeEvents: res.detail.events,
          activeEventAppendLog: null,
          checkpoints: res.detail.checkpoints ?? built.checkpoints,
          messages: attachFallbackTodosToMessages(
            built.messages,
            res.detail.todos,
            res.detail.session.updatedAt
          ),
          subagentRuns: built.subagentRuns,
          backgroundTasks: built.backgroundTasks,
          planRecords: built.planRecords,
          todos: res.detail.todos,
          diffs: res.detail.diffs,
          artifacts: visibleArtifacts,
          contextSnapshot: res.detail.context ?? s.contextSnapshot,
          compactions: built.compactions,
          pendingInterrupt: built.pendingInterrupt,
          sessionError: built.sessionError,
          mcpWarnings: built.mcpWarnings,
          suppressViewportAutoScroll: false,
          lastSeenSeq: Math.max(res.detail.session.lastSeq, built.lastSeq),
          activeArtifactId:
            s.activeArtifactId &&
            visibleArtifacts.some((a) => a.artifactId === s.activeArtifactId)
              ? s.activeArtifactId
              : (visibleArtifacts[visibleArtifacts.length - 1]?.artifactId ?? null),
          activeArtifactFile: null,
          activeDiffId:
            s.activeDiffId && res.detail.diffs.some((d) => d.diffId === s.activeDiffId)
              ? s.activeDiffId
              : null,
          activeSubagentId:
            s.activeSubagentId &&
            built.subagentRuns.some((r) => r.toolCallId === s.activeSubagentId)
              ? s.activeSubagentId
              : null,
          activePlanId:
            s.activePlanId &&
            built.planRecords.some((p) => p.planId === s.activePlanId)
              ? s.activePlanId
              : null,
          planApprovalDraft: null,
          openPanels: s.openPanels.filter((p) => {
            if (
              p === "subagent" &&
              !(s.activeSubagentId && built.subagentRuns.some((r) => r.toolCallId === s.activeSubagentId))
            ) {
              return false;
            }
            if (
              p === "plan" &&
              !(s.activePlanId && built.planRecords.some((pl) => pl.planId === s.activePlanId))
            ) {
              return false;
            }
            return true;
          })
        }));
      }

      if (res.restoredFiles.length > 0) {
        void get().refreshWorkspaceTree();
      }
      if ((res.failedFiles?.length ?? 0) > 0) {
        get().showToast(
          `已重新发送，但有 ${res.failedFiles!.length} 个文件因外部修改冲突未还原`
        );
      }
      try {
        const updatedList = await get().client.call("session.list");
        const origin = resolveSessionOrigin(get(), targetSessionId);
        set((s) =>
          buildSessionPoolUpdatePatch(s, origin, () =>
            updatedList.filter((item) => !item.isEphemeral)
          )
        );
      } catch {
        // 忽略列表刷新异常
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`编辑重发失败：${msg}`);
      return false;
    }
  },

  regenerateMessage: async ({ messageId, userMessageId, restoreFiles = false }) => {
    const preState = get();
    const targetSessionId = preState.activeSessionId;
    if (!targetSessionId) return false;
    if (isBotOrGroupSession(resolveActiveSession(preState))) return false;
    if (
      preState.activeSessionStatus === "running" ||
      isAwaitingInterruptStatus(preState.activeSessionStatus) ||
      preState.pendingInterrupt !== null
    ) {
      preState.showToast("请先等待当前回合结束或处理待确认项。");
      return false;
    }

    try {
      if (needsLocalDaemonRuntimeContextRefresh(get())) {
        await get().syncLocalDaemonRuntimeContext();
      }
      const res = await get().client.call("session.regenerate", {
        sessionId: targetSessionId,
        messageId,
        ...(userMessageId ? { userMessageId } : {}),
        restoreFiles
      });

      const current = get();
      if (
        current.activeSessionId === targetSessionId &&
        current.lastSeenSeq < res.detail.session.lastSeq
      ) {
        const built = buildMessagesFromEvents(res.detail.events, res.detail.session.status);
        const visibleArtifacts = filterFinalArtifacts(res.detail.artifacts);
        set((s) => ({
          activeSessionStatus: res.detail.session.status,
          activeEvents: res.detail.events,
          activeEventAppendLog: null,
          checkpoints: res.detail.checkpoints ?? built.checkpoints,
          messages: attachFallbackTodosToMessages(
            built.messages,
            res.detail.todos,
            res.detail.session.updatedAt
          ),
          subagentRuns: built.subagentRuns,
          backgroundTasks: built.backgroundTasks,
          planRecords: built.planRecords,
          todos: res.detail.todos,
          diffs: res.detail.diffs,
          artifacts: visibleArtifacts,
          contextSnapshot: res.detail.context ?? s.contextSnapshot,
          compactions: built.compactions,
          pendingInterrupt: built.pendingInterrupt,
          sessionError: built.sessionError,
          mcpWarnings: built.mcpWarnings,
          suppressViewportAutoScroll: false,
          lastSeenSeq: Math.max(res.detail.session.lastSeq, built.lastSeq),
          activeArtifactId:
            s.activeArtifactId &&
            visibleArtifacts.some((a) => a.artifactId === s.activeArtifactId)
              ? s.activeArtifactId
              : (visibleArtifacts[visibleArtifacts.length - 1]?.artifactId ?? null),
          activeArtifactFile: null,
          activeDiffId:
            s.activeDiffId && res.detail.diffs.some((d) => d.diffId === s.activeDiffId)
              ? s.activeDiffId
              : null,
          activeSubagentId:
            s.activeSubagentId &&
            built.subagentRuns.some((r) => r.toolCallId === s.activeSubagentId)
              ? s.activeSubagentId
              : null,
          activePlanId:
            s.activePlanId &&
            built.planRecords.some((p) => p.planId === s.activePlanId)
              ? s.activePlanId
              : null,
          planApprovalDraft: null,
          openPanels: s.openPanels.filter((p) => {
            if (
              p === "subagent" &&
              !(s.activeSubagentId && built.subagentRuns.some((r) => r.toolCallId === s.activeSubagentId))
            ) {
              return false;
            }
            if (
              p === "plan" &&
              !(s.activePlanId && built.planRecords.some((pl) => pl.planId === s.activePlanId))
            ) {
              return false;
            }
            return true;
          })
        }));
      }

      if (res.restoredFiles.length > 0) {
        void get().refreshWorkspaceTree();
      }
      if ((res.failedFiles?.length ?? 0) > 0) {
        get().showToast(
          `已开始重新生成，但有 ${res.failedFiles!.length} 个文件因外部修改冲突未还原`
        );
      }
      try {
        const updatedList = await get().client.call("session.list");
        const origin = resolveSessionOrigin(get(), targetSessionId);
        set((s) =>
          buildSessionPoolUpdatePatch(s, origin, () =>
            updatedList.filter((item) => !item.isEphemeral)
          )
        );
      } catch {
        // 忽略列表刷新异常
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`重新生成失败：${msg}`);
      return false;
    }
  },

  forkSession: async ({ messageId, userMessageId, checkpointId, title }) => {
    const preState = get();
    const targetSessionId = preState.activeSessionId;
    if (!targetSessionId) return null;
    if (isBotOrGroupSession(resolveActiveSession(preState))) return null;
    if (preState.activeSessionStatus === "running") {
      preState.showToast("当前回合正在执行，请等待完成后再分叉会话。");
      return null;
    }

    try {
      const res = await get().client.call("session.fork", {
        sessionId: targetSessionId,
        ...(messageId ? { messageId } : {}),
        ...(userMessageId ? { userMessageId } : {}),
        ...(checkpointId ? { checkpointId } : {}),
        ...(title ? { title } : {})
      });
      const origin = resolveSessionOrigin(get(), targetSessionId);
      set((s) =>
        buildSessionPoolUpdatePatch(s, origin, (list) => [
          res.session,
          ...list.filter((item) => item.id !== res.session.id)
        ])
      );
      await get().selectSession(res.session.id, true, undefined, { origin });
      get().showToast(`已分叉到新会话「${res.session.title}」`);
      return res.session;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`分叉会话失败：${msg}`);
      return null;
    }
  },

  rewindSession: async ({ checkpointId, beforeMessageId, restoreFiles = false }) => {
    const preState = get();
    const targetSessionId = preState.activeSessionId;
    if (!targetSessionId) return false;
    if (isBotOrGroupSession(resolveActiveSession(preState))) return false;
    if (preState.activeSessionStatus === "running") {
      preState.showToast("当前回合正在执行，请先停止后再回退检查点。");
      return false;
    }

    try {
      const res = await get().client.call("session.rewind", {
        sessionId: targetSessionId,
        ...(checkpointId ? { checkpointId } : {}),
        ...(beforeMessageId ? { beforeMessageId } : {}),
        restoreFiles
      });

      const current = get();
      if (
        current.activeSessionId === targetSessionId &&
        current.lastSeenSeq < res.detail.session.lastSeq
      ) {
        const built = buildMessagesFromEvents(res.detail.events, res.detail.session.status);
        const visibleArtifacts = filterFinalArtifacts(res.detail.artifacts);
        set((s) => ({
          activeSessionStatus: res.detail.session.status,
          activeEvents: res.detail.events,
          activeEventAppendLog: null,
          checkpoints: res.detail.checkpoints ?? built.checkpoints,
          messages: attachFallbackTodosToMessages(
            built.messages,
            res.detail.todos,
            res.detail.session.updatedAt
          ),
          subagentRuns: built.subagentRuns,
          backgroundTasks: built.backgroundTasks,
          planRecords: built.planRecords,
          todos: res.detail.todos,
          diffs: res.detail.diffs,
          artifacts: visibleArtifacts,
          contextSnapshot: res.detail.context ?? null,
          compactions: built.compactions,
          pendingInterrupt: built.pendingInterrupt,
          sessionError: built.sessionError,
          mcpWarnings: built.mcpWarnings,
          lastSeenSeq: Math.max(res.detail.session.lastSeq, built.lastSeq),
          activeArtifactId:
            s.activeArtifactId &&
            visibleArtifacts.some((a) => a.artifactId === s.activeArtifactId)
              ? s.activeArtifactId
              : (visibleArtifacts[visibleArtifacts.length - 1]?.artifactId ?? null),
          activeArtifactFile: null,
          activeDiffId:
            s.activeDiffId && res.detail.diffs.some((d) => d.diffId === s.activeDiffId)
              ? s.activeDiffId
              : null,
          activeSubagentId:
            s.activeSubagentId &&
            built.subagentRuns.some((r) => r.toolCallId === s.activeSubagentId)
              ? s.activeSubagentId
              : null,
          activePlanId:
            s.activePlanId &&
            built.planRecords.some((p) => p.planId === s.activePlanId)
              ? s.activePlanId
              : null,
          planApprovalDraft: null,
          openPanels: s.openPanels.filter((p) => {
            if (
              p === "subagent" &&
              !(s.activeSubagentId && built.subagentRuns.some((r) => r.toolCallId === s.activeSubagentId))
            ) {
              return false;
            }
            if (
              p === "plan" &&
              !(s.activePlanId && built.planRecords.some((pl) => pl.planId === s.activePlanId))
            ) {
              return false;
            }
            return true;
          })
        }));
      }

      const origin = resolveSessionOrigin(get(), targetSessionId);
      set((s) =>
        buildSessionPoolUpdatePatch(s, origin, (list) =>
          list.map((item) => (item.id === targetSessionId ? res.detail.session : item))
        )
      );

      if (res.restoredFiles.length > 0) {
        void get().refreshWorkspaceTree();
      }
      if (res.failedFiles.length > 0) {
        get().showToast(
          `已回退对话，还原 ${res.restoredFiles.length} 个文件（${res.failedFiles.length} 个失败）`
        );
      } else if (res.restoredFiles.length > 0) {
        get().showToast(`已回退到检查点并还原 ${res.restoredFiles.length} 个文件`);
      } else {
        get().showToast("已回退到目标检查点回合");
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`检查点回退失败：${msg}`);
      return false;
    }
  },

  compactSession: async (focus?: string) => {
    const preState = get();
    const targetSessionId = preState.activeSessionId;
    if (!targetSessionId) {
      preState.showToast("当前暂无可压缩的会话历史。");
      return false;
    }
    if (
      preState.activeSessionStatus === "running" ||
      isAwaitingInterruptStatus(preState.activeSessionStatus) ||
      preState.pendingInterrupt !== null
    ) {
      preState.showToast(
        preState.activeSessionStatus === "running"
          ? "当前回合仍在运行，请等待完成后再压缩上下文。"
          : "请先处理上方待确认项后再压缩上下文。"
      );
      return false;
    }
    if (preState.compactingSessionId === targetSessionId) {
      return false;
    }

    set({ compactingSessionId: targetSessionId });
    try {
      if (needsLocalDaemonRuntimeContextRefresh(get())) {
        await get().syncLocalDaemonRuntimeContext();
      }
      const trimmedFocus = focus?.trim();
      const pinnedMessageIds = preState.pinnedContextMessageIdsBySession[targetSessionId] ?? [];
      const pinnedAssetIds = preState.pinnedContextAssetIdsBySession[targetSessionId] ?? [];
      const pinnedToolIds = preState.pinnedContextToolCallIdsBySession[targetSessionId] ?? [];
      const excludedToolCallIds =
        preState.excludedContextToolCallIdsBySession[targetSessionId] ?? [];
      const allPinnedAssets = [
        ...pinnedAssetIds,
        ...pinnedToolIds.map((id) => `tool:${id}`)
      ];
      const preCompactionCheckpointId =
        preState.checkpoints.length > 0
          ? preState.checkpoints[preState.checkpoints.length - 1]?.checkpointId
          : undefined;
      const res = await get().client.call("session.compact", {
        sessionId: targetSessionId,
        ...(trimmedFocus ? { focus: trimmedFocus } : {}),
        ...(pinnedMessageIds.length > 0 ? { pinnedMessageIds } : {}),
        ...(excludedToolCallIds.length > 0 ? { excludedToolCallIds } : {}),
        ...(allPinnedAssets.length > 0 ? { pinnedAssets: allPinnedAssets } : {})
      });
      if (get().activeSessionId === targetSessionId) {
        set((s) => {
          const fallbackCheckpoint = res.beforeCheckpointId ?? preCompactionCheckpointId;
          const nextCompactions =
            res.compacted && fallbackCheckpoint && s.compactions.length > 0
              ? s.compactions.map((item, idx) =>
                  idx === s.compactions.length - 1 && !item.beforeCheckpointId
                    ? {
                        ...item,
                        beforeCheckpointId: fallbackCheckpoint,
                        ...(res.summaryPreview && !item.summaryPreview
                          ? { summaryPreview: res.summaryPreview }
                          : {})
                      }
                    : item
                )
              : s.compactions;
          return {
            contextSnapshot: res.snapshot ?? s.contextSnapshot,
            compactingSessionId: null,
            compactions: nextCompactions
          };
        });
      } else if (get().compactingSessionId === targetSessionId) {
        set({ compactingSessionId: null });
      }
      if (res.compacted) {
        get().showToast(
          `上下文已压缩：${formatCompactTokens(res.beforeTokens)} → ${formatCompactTokens(res.afterTokens)} Token`
        );
      } else {
        get().showToast("当前会话暂无可压缩的历史消息。");
      }
      return res.compacted;
    } catch (err) {
      if (get().compactingSessionId === targetSessionId) {
        set({ compactingSessionId: null });
      }
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`压缩上下文失败：${msg}`);
      return false;
    }
  },

  togglePinContextMessage: (messageId: string) => {
    const sid = get().activeSessionId ?? "__draft__";
    if (!messageId) return;
    set((s) => {
      const cur = s.pinnedContextMessageIdsBySession[sid] ?? [];
      const next = cur.includes(messageId)
        ? cur.filter((id) => id !== messageId)
        : [...cur, messageId];
      return {
        pinnedContextMessageIdsBySession: {
          ...s.pinnedContextMessageIdsBySession,
          [sid]: next
        }
      };
    });
  },

  togglePinContextAsset: (assetId: string) => {
    const sid = get().activeSessionId ?? "__draft__";
    if (!assetId) return;
    set((s) => {
      const cur = s.pinnedContextAssetIdsBySession[sid] ?? [];
      const next = cur.includes(assetId)
        ? cur.filter((id) => id !== assetId)
        : [...cur, assetId];
      return {
        pinnedContextAssetIdsBySession: {
          ...s.pinnedContextAssetIdsBySession,
          [sid]: next
        }
      };
    });
  },

  togglePinContextToolCall: (toolCallId: string) => {
    const sid = get().activeSessionId ?? "__draft__";
    if (!toolCallId) return;
    set((s) => {
      const curPins = s.pinnedContextToolCallIdsBySession[sid] ?? [];
      const curExcluded = s.excludedContextToolCallIdsBySession[sid] ?? [];
      const willPin = !curPins.includes(toolCallId);
      return {
        pinnedContextToolCallIdsBySession: {
          ...s.pinnedContextToolCallIdsBySession,
          [sid]: willPin ? [...curPins, toolCallId] : curPins.filter((id) => id !== toolCallId)
        },
        ...(willPin && curExcluded.includes(toolCallId)
          ? {
              excludedContextToolCallIdsBySession: {
                ...s.excludedContextToolCallIdsBySession,
                [sid]: curExcluded.filter((id) => id !== toolCallId)
              }
            }
          : {})
      };
    });
  },

  toggleExcludeContextToolCall: (toolCallId: string) => {
    const sid = get().activeSessionId ?? "__draft__";
    if (!toolCallId) return;
    set((s) => {
      const curExcluded = s.excludedContextToolCallIdsBySession[sid] ?? [];
      const curPins = s.pinnedContextToolCallIdsBySession[sid] ?? [];
      const willExclude = !curExcluded.includes(toolCallId);
      return {
        excludedContextToolCallIdsBySession: {
          ...s.excludedContextToolCallIdsBySession,
          [sid]: willExclude
            ? [...curExcluded, toolCallId]
            : curExcluded.filter((id) => id !== toolCallId)
        },
        ...(willExclude && curPins.includes(toolCallId)
          ? {
              pinnedContextToolCallIdsBySession: {
                ...s.pinnedContextToolCallIdsBySession,
                [sid]: curPins.filter((id) => id !== toolCallId)
              }
            }
          : {})
      };
    });
  },

  restoreBeforeCompaction: async (compactionId?: string) => {
    const state = get();
    const target = compactionId
      ? state.compactions.find((c) => c.id === compactionId)
      : state.compactions[state.compactions.length - 1];
    const checkpointId =
      target?.beforeCheckpointId ??
      (state.checkpoints.length >= 2
        ? state.checkpoints[state.checkpoints.length - 2]?.checkpointId
        : state.checkpoints[0]?.checkpointId);
    if (!checkpointId) {
      state.showToast("当前会话暂无可恢复的压缩前检查点");
      return false;
    }
    return state.rewindSession({ checkpointId, restoreFiles: false });
  },

  clearSessionError: () => set({ sessionError: null }),

  clearSessionLoadError: () => set({ sessionLoadError: null }),

  clearMcpWarnings: () => set({ mcpWarnings: [] }),

  steerRun: async (content: string) => {
    const state = get();
    const { client, activeSessionId } = state;
    if (!activeSessionId || !content.trim()) return;
    if (!assertControllerForAction(state)) return;
    await client.call("session.steer", { sessionId: activeSessionId, content });
  },

  abortRun: async (options?: { botId?: string; ticketId?: string; invocationId?: string }) => {
    const state = get();
    const { client, activeSessionId } = state;
    if (!activeSessionId) return;
    if (!assertControllerForAction(state)) return;
    const activeSess = resolveActiveSession(state);
    const isCloudImSession =
      state.executionMode === "cloud" && isBotOrGroupSession(activeSess);
    const params: { sessionId: string; botId?: string; ticketId?: string; invocationId?: string } = {
      sessionId: activeSessionId
    };
    if (options?.botId) {
      params.botId = options.botId;
    }
    if (options?.ticketId) {
      params.ticketId = options.ticketId;
    }
    if (options?.invocationId && options.invocationId !== "__optimistic__") {
      params.invocationId = options.invocationId;
    }
    try {
      const res = await client.call("session.abort", params);
      if (isCloudImSession) {
        if (res?.aborted) {
          const stoppedIds = new Set(res.abortedBotIds ?? (options?.botId ? [options.botId] : []));
          set((s) => ({
            botRouterStates:
              stoppedIds.size > 0
                ? s.botRouterStates.filter((a) => !stoppedIds.has(a.botId))
                : []
          }));
          void get().refreshSessionTickets();
        } else if (res?.reason) {
          get().showToast(res.reason);
        }
      } else if (res?.aborted) {
        set((s) => {
          if (s.activeSessionId !== activeSessionId) return {};
          const wasAwaiting =
            s.pendingInterrupt !== null ||
            s.activeSessionStatus === "awaiting_clarification" ||
            s.activeSessionStatus === "awaiting_approval" ||
            s.activeSessionStatus === "awaiting_takeover";
          if (!wasAwaiting) return {};
          return {
            pendingInterrupt: null,
            interruptSubmitting: false,
            interruptError: null,
            activeSessionStatus: "idle"
          };
        });
      }
    } catch (err) {
      if (isCloudImSession) {
        const msg = err instanceof Error ? err.message : String(err);
        get().showToast(msg || "停止失败，请稍后再试。");
      } else {
        throw err;
      }
    }
  },

  submitClarification: async (answers) => {
    const state = get();
    if (!assertControllerForAction(state)) return;
    await submitInterruptAction(get, set, "clarification", (client, sessionId, interruptId) =>
      client.call("session.resumeClarification", { sessionId, interruptId, answers })
    );
  },

  submitApproval: async (decision, options) => {
    const state = get();
    if (!assertControllerForAction(state)) return;
    const targetPlanInterrupt = isPlanApprovalInterrupt(state.pendingInterrupt)
      ? state.pendingInterrupt
      : null;
    await submitInterruptAction(get, set, "approval", async (client, sessionId, interruptId) => {
      await client.call("session.resumeApproval", {
        sessionId,
        interruptId,
        decision,
        ...(options?.editedArgs ? { editedArgs: options.editedArgs } : {}),
        ...(options?.note?.trim() ? { note: options.note.trim() } : {}),
        ...(options?.rememberForSession ? { rememberForSession: true } : {}),
        ...(options?.switchPermissionMode
          ? { switchPermissionMode: options.switchPermissionMode }
          : {})
      });
      if (targetPlanInterrupt && targetPlanInterrupt.interruptId === interruptId) {
        const resolvedMode =
          decision !== "reject"
            ? (options?.switchPermissionMode ?? resolveDefaultPlanTargetMode(targetPlanInterrupt))
            : undefined;
        set((s) => {
          const nextPlanRecords = markPlanRecordDecision(
            s.planRecords,
            targetPlanInterrupt.interruptId,
            decision,
            {
              switchPermissionMode: resolvedMode,
              fallbackInterrupt: targetPlanInterrupt,
              messages: s.messages
            }
          );
          const isPlanPaneOpen =
            s.activeArtifactId === null &&
            s.activeArtifactFile === null &&
            s.openPanels.includes("plan");
          const shouldExitExpanded =
            decision !== "reject" && s.expandedWorkbenchPane === "plan";
          return {
            planRecords: nextPlanRecords,
            ...(isPlanPaneOpen ? { activePlanId: targetPlanInterrupt.interruptId } : {}),
            ...(s.planApprovalDraft?.interruptId === targetPlanInterrupt.interruptId
              ? { planApprovalDraft: null }
              : {}),
            ...(shouldExitExpanded ? { expandedWorkbenchPane: null } : {})
          };
        });
      }
      if (decision !== "reject" && options?.switchPermissionMode) {
        const nextMode = options.switchPermissionMode;
        set((s) => ({
          ...buildSessionPoolUpdatePatch(s, resolveSessionOrigin(s, sessionId), (list) =>
            list.map((item) =>
              item.id === sessionId ? { ...item, permissionMode: nextMode } : item
            )
          ),
          activeCloudSessions: s.activeCloudSessions.map((entry) =>
            entry.session.id === sessionId
              ? { ...entry, session: { ...entry.session, permissionMode: nextMode } }
              : entry
          )
        }));
      }
    });
  },

  submitTakeover: async (resolution) => {
    const state = get();
    if (!assertControllerForAction(state)) return;
    await submitInterruptAction(get, set, "takeover", (client, sessionId, interruptId) =>
      client.call("session.resumeTakeover", { sessionId, interruptId, resolution })
    );
  },

  clearSideChat: () => {
    storeRuntime.sideChatReqSeq += 1;
    set({
      sideChatMessages: [],
      sideChatLoading: false,
      sideChatModelWarning: false
    });
  },

  sendSideChat: async (prompt: string) => {
    if (!prompt.trim()) return;
    if (getEnabledModels(get().settings).length === 0) {
      set({ sideChatOpen: true, sideChatModelWarning: true });
      return;
    }
    const initialSessionId = get().activeSessionId;
    const initialSelectSeq = storeRuntime.selectSessionSeq;
    const activeSessionId = await ensureActiveSessionId(get, set);
    if (!activeSessionId) return;
    if (initialSessionId && storeRuntime.selectSessionSeq !== initialSelectSeq) return;
    if (needsLocalDaemonRuntimeContextRefresh(get())) {
      await get().syncLocalDaemonRuntimeContext();
    }
    if (get().activeSessionId !== activeSessionId) return;

    const priorMessages = get().sideChatMessages;
    const history: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (let i = 0; i < priorMessages.length; i += 1) {
      const msg = priorMessages[i]!;
      if (msg.role === "user") {
        const next = priorMessages[i + 1];
        if (next && next.role === "assistant") {
          if (next.failed || !next.text.trim()) {
            i += 1;
            continue;
          }
          if (msg.text.trim()) {
            history.push({ role: "user", content: msg.text });
          }
          history.push({ role: "assistant", content: next.text });
          i += 1;
          continue;
        }
        if (msg.text.trim()) {
          history.push({ role: "user", content: msg.text });
        }
      } else if (!msg.failed && msg.text.trim()) {
        history.push({ role: "assistant", content: msg.text });
      }
    }

    const reqSeq = ++storeRuntime.sideChatReqSeq;
    const { client } = get();
    const sideChatId = `side_${Date.now()}_${reqSeq}`;
    set((s) => ({
      sideChatModelWarning: false,
      sideChatLoading: true,
      sideChatMessages: [
        ...s.sideChatMessages,
        { id: `u_${sideChatId}`, role: "user", text: prompt },
        { id: sideChatId, role: "assistant", text: "" }
      ]
    }));
    try {
      const res = await client.call("session.sideChat", {
        sessionId: activeSessionId,
        sideChatId,
        prompt,
        ...(history.length > 0 ? { history } : {})
      });
      set((s) => {
        if (reqSeq !== storeRuntime.sideChatReqSeq || s.activeSessionId !== activeSessionId) {
          return {};
        }
        return {
          sideChatLoading: false,
          sideChatMessages: s.sideChatMessages.map((m) =>
            m.id === sideChatId ? { ...m, text: res?.answer ?? m.text } : m
          )
        };
      });
    } catch (err) {
      set((s) => {
        if (reqSeq !== storeRuntime.sideChatReqSeq || s.activeSessionId !== activeSessionId) {
          return {};
        }
        return {
          sideChatLoading: false,
          sideChatMessages: s.sideChatMessages.map((m) =>
            m.id === sideChatId
              ? {
                  ...m,
                  text: `错误：${err instanceof Error ? err.message : String(err)}`,
                  failed: true
                }
              : m
          )
        };
      });
    }
  },

  addInlineComment: (comment) => {
    const id =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `inline_${Date.now()}_${++storeRuntime.inlineCommentSeq}`;
    set((s) => {
      const nextComments = [...s.inlineComments, { ...comment, id }];
      return {
        inlineComments: nextComments,
        sessionDrafts: writeSessionDraft(s.sessionDrafts, resolveCurrentDraftOwnerId(s), {
          inlineComments: nextComments,
          pendingAttachments: s.pendingAttachments,
          composerText: s.composerText,
          replyTarget: s.composerReplyTarget
        })
      };
    });
    return id;
  },

  removeInlineComment: (id) =>
    set((s) => {
      const nextComments = s.inlineComments.filter((c) => c.id !== id);
      return {
        inlineComments: nextComments,
        sessionDrafts: writeSessionDraft(s.sessionDrafts, resolveCurrentDraftOwnerId(s), {
          inlineComments: nextComments,
          pendingAttachments: s.pendingAttachments,
          composerText: s.composerText,
          replyTarget: s.composerReplyTarget
        })
      };
    }),

  submitInlineComments: async () => {
    const { client, activeSessionId, activeSessionStatus, inlineComments, showToast } = get();
    if (!activeSessionId || inlineComments.length === 0) return;
    if (activeSessionStatus !== "idle") {
      showToast("回合进行中，请在回合结束后再提交批注");
      return;
    }
    const targetSessionId = activeSessionId;
    if (inFlightInlineCommentSubmits.has(targetSessionId)) {
      return;
    }
    inFlightInlineCommentSubmits.add(targetSessionId);
    const submittedCount = inlineComments.length;
    const submittedIds = new Set(inlineComments.map((c) => c.id));
    try {
      await client.call("session.submitDiffComments", {
        sessionId: targetSessionId,
        // 剥离客户端 id，保持线上载荷与协议 InlineDiffComment 形状一致
        comments: inlineComments.map(({ id: _id, ...comment }) => comment)
      });
      set((state) => {
        if (resolveCurrentDraftOwnerId(state) === targetSessionId) {
          const remaining = state.inlineComments.filter((c) => !submittedIds.has(c.id));
          return {
            inlineComments: remaining,
            sessionDrafts: writeSessionDraft(state.sessionDrafts, targetSessionId, {
              inlineComments: remaining,
              pendingAttachments: state.pendingAttachments,
              composerText: state.composerText,
              replyTarget: state.composerReplyTarget
            })
          };
        }
        const savedDraft = state.sessionDrafts[targetSessionId];
        if (!savedDraft) return {};
        const remaining = savedDraft.inlineComments.filter((c) => !submittedIds.has(c.id));
        return {
          sessionDrafts: writeSessionDraft(state.sessionDrafts, targetSessionId, {
            inlineComments: remaining,
            pendingAttachments: savedDraft.pendingAttachments,
            composerText: savedDraft.composerText,
            replyTarget: savedDraft.replyTarget
          })
        };
      });
      showToast(`已提交 ${submittedCount} 条批注`);
    } catch (error) {
      showToast(`批注提交失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      inFlightInlineCommentSubmits.delete(targetSessionId);
    }
  }
});
