import {
  collapseLatestFinalArtifacts,
  collapseLatestFinalFiles,
  extractMentionedNames,
  filterFinalArtifacts,
  isExcludedLibraryFilePath,
  isFinalArtifact,
  isFinalProducedFile,
  MENTION_ALL_NAME,
  normalizeLibraryFilePath,
  resolveArtifactDeliverableKey,
  resolveFileDeliverableKey,
  type ChatNotificationEvent,
  type ChatNotificationKind,
  type HarnessEventEnvelope,
  type SessionLibraryFileRecord
} from "@tracking-harness/protocol";
import { formatCompactTokens } from "../../utils/context-metrics.js";
import { createEmptySessionUsage } from "../../utils/token-usage.js";
import {
  buildChatNotificationPayload,
  buildTaskNotificationPayload,
  dispatchPlatformNotification,
  isWorkbenchWindowFocused,
  shouldDispatchChatNotification,
  type TaskNotificationKind
} from "../../utils/preferences.js";
import type {
  HarnessStoreSlice,
  UiCompactionRecord
} from "../types.js";
import {
  countRunningBackgroundTasks,
  stripRightSplitPanels,
  isBotOrGroupSession,
  isControlCenterVncUrl,
  resolveActiveSession,
  isAwaitingInterruptStatus
} from "../selectors.js";
import {
  FILE_MUTATING_TOOLS,
  storeRuntime,
  scheduleWorkspaceTreeRefresh
} from "../runtime-context.js";
import {
  buildMessagesFromEvents,
  createAssistantPlaceholderMessage,
  findTargetAssistantMessageIndex,
  reconstructAuxStateFromEvents,
  removeArtifactDeliverableFromMessageList,
  removeFileDeliverableFromMessageList,
  findLatestUserIdInMessages
} from "../helpers/history-event-replay.js";
import {
  reduceLiveMessageAndStatusEvent
} from "../helpers/live-message-event-reducer.js";
import {
  appendActiveEventLog,
  collectActiveEvents
} from "../helpers/active-event-log.js";
import {
  upsertTodoSegmentInMessages
} from "../helpers/message-segment-reducers.js";
import {
  resolveTakeoverVncUrlIfNeeded
} from "../helpers/auth-and-takeover-helpers.js";
import {
  buildSessionPoolUpdatePatch,
  isUnifiedDesktopMode,
  resolveSessionOrigin,
  sortSessionsChronologically
} from "../helpers/unified-desktop.js";

type EventStreamSliceKeys =
  | "handleChatNotificationEvent"
  | "applyEventEnvelope";

export const createEventStreamSlice: HarnessStoreSlice<EventStreamSliceKeys> = (set, get) => ({
  handleChatNotificationEvent: (event: ChatNotificationEvent) => {
    const state = get();
    const currentUserId = state.currentUser?.id;
    const isSelfSender = Boolean(
      event.senderKind === "user" && currentUserId && event.senderId === currentUserId
    );
    if (isSelfSender) return;

    const windowFocused = isWorkbenchWindowFocused();
    const isViewingConversation =
      windowFocused &&
      state.executionMode === "cloud" &&
      state.activeSessionId === event.sessionId;

    const existingSession = state.sessions.find((item) => item.id === event.sessionId);
    const unified = isUnifiedDesktopMode(state);
    if (state.executionMode === "cloud" || unified) {
      if (existingSession && !isViewingConversation) {
        set((s) =>
          buildSessionPoolUpdatePatch(s, "cloud", (list) =>
            sortSessionsChronologically(
              list.map((item) =>
                item.id === event.sessionId
                  ? {
                      ...item,
                      isUnread: true,
                      updatedAt: event.timestamp || item.updatedAt
                    }
                  : item
              )
            )
          )
        );
      } else if (existingSession && isViewingConversation) {
        if (existingSession.isUnread) {
          set((s) =>
            buildSessionPoolUpdatePatch(s, "cloud", (list) =>
              list.map((item) =>
                item.id === event.sessionId ? { ...item, isUnread: false } : item
              )
            )
          );
        }
        void state.client
          .call("session.update", { sessionId: event.sessionId, isUnread: false })
          .catch(() => {});
      } else if (!existingSession && (unified ? state.cloudConnected : state.connected)) {
        void (unified ? state.refreshCloudSessions() : state.refreshSessions());
      }
    }

    const effectiveMuted = Boolean(existingSession ? existingSession.isMuted : event.isMuted);
    if (
      !shouldDispatchChatNotification({
        notificationsEnabled: state.notificationsEnabled,
        isMuted: effectiveMuted,
        isSelfSender,
        windowFocused,
        isViewingConversation
      })
    ) {
      return;
    }

    const dedupeKey = event.id || `${event.sessionId}:${event.seq}`;
    if (!storeRuntime.markChatNotificationDispatched(dedupeKey)) {
      return;
    }

    const resolvedTitle = existingSession?.title || event.sessionTitle;
    void dispatchPlatformNotification(
      state.platformBridge,
      buildChatNotificationPayload({
        kind: event.kind,
        sessionId: event.sessionId,
        sessionKind: event.sessionKind,
        sessionTitle: resolvedTitle,
        senderName: event.senderName,
        seq: event.seq
      })
    );
  },

  applyEventEnvelope: (env: HarnessEventEnvelope) => {
    const state = get();
    if (env.sessionId !== state.activeSessionId) return;
    if (env.seq <= state.lastSeenSeq) return;

    const ev = env.event;
    const prevStatus = state.activeSessionStatus;
    const prevInterruptId = state.pendingInterrupt?.interruptId;
    const activeSessionTitle = resolveActiveSession(state)?.title;

    if (ev.type === "session.rewound") {
      set((s) => {
        const allEvents = collectActiveEvents(s);
        const nextActiveEvents =
          allEvents.length > 0
            ? [...allEvents.filter((item) => item.seq <= ev.toSeq), env]
            : [env];
        if (allEvents.length > 0) {
          const built = buildMessagesFromEvents(nextActiveEvents, "idle");
          const aux = reconstructAuxStateFromEvents(nextActiveEvents);
          const nextActiveSubagentId =
            s.activeSubagentId &&
            built.subagentRuns.some((r) => r.toolCallId === s.activeSubagentId)
              ? s.activeSubagentId
              : null;
          const nextActiveBackgroundTaskId =
            s.activeBackgroundTaskId &&
            built.backgroundTasks.some((t) => t.taskId === s.activeBackgroundTaskId)
              ? s.activeBackgroundTaskId
              : null;
          const nextActivePlanId =
            s.activePlanId &&
            built.planRecords.some((p) => p.planId === s.activePlanId)
              ? s.activePlanId
              : null;
          const nextOpenPanelsAfterRewind = s.openPanels.filter((p) => {
            if (p === "subagent" && nextActiveSubagentId === null) return false;
            if (p === "background" && nextActiveBackgroundTaskId === null) return false;
            if (p === "plan" && nextActivePlanId === null) return false;
            return true;
          });
          const nextSelectedTicketDetail =
            s.selectedTicketDetail &&
            built.sessionTickets.some((t) => t.ticketId === s.selectedTicketDetail?.ticketId)
              ? s.selectedTicketDetail
              : null;
          const rewoundRunningBgCount = countRunningBackgroundTasks(built.backgroundTasks);
          return {
            lastSeenSeq: env.seq,
            activeEvents: nextActiveEvents,
            activeEventAppendLog: null,
            checkpoints: built.checkpoints,
            messages: built.messages,
            subagentRuns: built.subagentRuns,
            backgroundTasks: built.backgroundTasks,
            ...buildSessionPoolUpdatePatch(s, resolveSessionOrigin(s, env.sessionId), (list) =>
              list.map((item) =>
                item.id === env.sessionId
                  ? { ...item, status: "idle", runningBackgroundTaskCount: rewoundRunningBgCount }
                  : item
              )
            ),
            planRecords: built.planRecords,
            todos: aux.todos,
            diffs: aux.diffs,
            artifacts: aux.artifacts,
            contextSnapshot: aux.contextSnapshot,
            compactions: built.compactions,
            sessionUsage: built.sessionUsage,
            sessionTickets: built.sessionTickets,
            pendingBotAttentions: built.pendingBotAttentions,
            botRouterStates: built.botRouterStates,
            selectedTicketDetail: nextSelectedTicketDetail,
            pendingInterrupt: null,
            interruptSubmitting: false,
            interruptError: null,
            takeoverVncBaseUrl: null,
            takeoverVncConnecting: false,
            takeoverVncDisconnected: false,
            takeoverVncError: null,
            ...(isControlCenterVncUrl(s.desktopVncUrl) ? { desktopVncUrl: null } : {}),
            sessionError: null,
            mcpWarnings: built.mcpWarnings,
            activeSessionStatus: "idle",
            activeArtifactId:
              s.activeArtifactId &&
              aux.artifacts.some((a) => a.artifactId === s.activeArtifactId)
                ? s.activeArtifactId
                : (aux.artifacts[aux.artifacts.length - 1]?.artifactId ?? null),
            activeArtifactFile: null,
            activeDiffId:
              s.activeDiffId && aux.diffs.some((d) => d.diffId === s.activeDiffId)
                ? s.activeDiffId
                : null,
            activeSubagentId: nextActiveSubagentId,
            activeBackgroundTaskId: nextActiveBackgroundTaskId,
            activePlanId: nextActivePlanId,
            planApprovalDraft: null,
            openPanels: nextOpenPanelsAfterRewind,
            ...((nextActiveSubagentId === null && s.expandedWorkbenchPane === "subagent") ||
            (nextActiveBackgroundTaskId === null && s.expandedWorkbenchPane === "background") ||
            (nextActivePlanId === null && s.expandedWorkbenchPane === "plan")
              ? { expandedWorkbenchPane: null }
              : {})
          };
        }

        const trimmedMessages =
          ev.toSeq === 0
            ? []
            : s.messages.filter((m) => m.seq !== undefined && m.seq <= ev.toSeq);
        const nextFallbackBgTasks = ev.toSeq === 0 ? [] : s.backgroundTasks;
        const nextFallbackRunningBgCount = countRunningBackgroundTasks(nextFallbackBgTasks);
        return {
          lastSeenSeq: env.seq,
          activeEvents: nextActiveEvents,
          activeEventAppendLog: null,
          messages: trimmedMessages,
          subagentRuns: ev.toSeq === 0 ? [] : s.subagentRuns,
          backgroundTasks: nextFallbackBgTasks,
          ...buildSessionPoolUpdatePatch(s, resolveSessionOrigin(s, env.sessionId), (list) =>
            list.map((item) =>
              item.id === env.sessionId
                ? { ...item, status: "idle", runningBackgroundTaskCount: nextFallbackRunningBgCount }
                : item
            )
          ),
          planRecords: ev.toSeq === 0 ? [] : s.planRecords,
          ...(ev.toSeq === 0
            ? {
                activeSubagentId: null,
                activeBackgroundTaskId: null,
                activePlanId: null,
                planApprovalDraft: null,
                selectedTicketDetail: null,
                openPanels: s.openPanels.filter(
                  (p) => p !== "subagent" && p !== "background" && p !== "plan"
                ),
                ...(s.expandedWorkbenchPane === "subagent" ||
                s.expandedWorkbenchPane === "background" ||
                s.expandedWorkbenchPane === "plan"
                  ? { expandedWorkbenchPane: null }
                  : {})
              }
            : {}),
          checkpoints: s.checkpoints.filter((cp) => cp.seq <= ev.toSeq),
          todos: ev.toSeq === 0 ? [] : s.todos,
          diffs: ev.toSeq === 0 ? [] : trimmedMessages.flatMap((m) => m.diffs),
          artifacts: ev.toSeq === 0 ? [] : trimmedMessages.flatMap((m) => m.artifacts),
          contextSnapshot: ev.toSeq === 0 ? null : s.contextSnapshot,
          compactions: ev.toSeq === 0 ? [] : s.compactions,
          sessionUsage: ev.toSeq === 0 ? createEmptySessionUsage() : s.sessionUsage,
          sessionTickets: ev.toSeq === 0 ? [] : s.sessionTickets,
          pendingBotAttentions: ev.toSeq === 0 ? [] : s.pendingBotAttentions,
          botRouterStates: ev.toSeq === 0 ? [] : s.botRouterStates,
          pendingInterrupt: null,
          interruptSubmitting: false,
          interruptError: null,
          takeoverVncBaseUrl: null,
          takeoverVncConnecting: false,
          takeoverVncDisconnected: false,
          takeoverVncError: null,
          ...(isControlCenterVncUrl(s.desktopVncUrl) ? { desktopVncUrl: null } : {}),
          sessionError: null,
          mcpWarnings: [],
          activeSessionStatus: "idle"
        };
      });
      if (ev.restoredFiles.length > 0) {
        scheduleWorkspaceTreeRefresh(get);
      }
      return;
    }

    if (ev.type === "sidechat.delta") {
      set((s) => {
        const nextLog = appendActiveEventLog(s, env);
        if (!s.sideChatMessages.some((m) => m.id === ev.sideChatId)) {
          return { lastSeenSeq: env.seq, activeEventAppendLog: nextLog };
        }
        return {
          lastSeenSeq: env.seq,
          activeEventAppendLog: nextLog,
          sideChatMessages: s.sideChatMessages.map((m) =>
            m.id === ev.sideChatId ? { ...m, text: m.text + ev.delta } : m
          )
        };
      });
      return;
    }

    if (ev.type === "todo.updated") {
      set((s) => ({
        lastSeenSeq: env.seq,
        activeEventAppendLog: appendActiveEventLog(s, env),
        todos: ev.items,
        messages: upsertTodoSegmentInMessages(s.messages, ev.items, {
          timestamp: env.timestamp,
          seq: env.seq,
          runId: env.runId,
          turnUserMessageId: findLatestUserIdInMessages(s.messages)
        })
      }));
      return;
    }

    if (ev.type === "context.snapshot") {
      set((s) => ({
        lastSeenSeq: env.seq,
        activeEventAppendLog: appendActiveEventLog(s, env),
        contextSnapshot: ev.snapshot
      }));
      return;
    }

    if (ev.type === "context.compacted") {
      const record: UiCompactionRecord = {
        id: `${env.sessionId}:${env.seq}`,
        trigger: ev.trigger,
        beforeTokens: ev.beforeTokens,
        afterTokens: ev.afterTokens,
        summarizedCount: ev.summarizedCount,
        focus: ev.focus,
        ...(ev.summaryPreview ? { summaryPreview: ev.summaryPreview } : {}),
        ...(ev.beforeCheckpointId ? { beforeCheckpointId: ev.beforeCheckpointId } : {}),
        ...(ev.preCompactionItems ? { preCompactionItems: ev.preCompactionItems } : {}),
        timestamp: env.timestamp
      };
      set((s) => ({
        lastSeenSeq: env.seq,
        activeEventAppendLog: appendActiveEventLog(s, env),
        compactions: s.compactions.some((item) => item.id === record.id)
          ? s.compactions
          : [...s.compactions, record]
      }));
      if (ev.trigger === "auto") {
        get().showToast(
          `上下文已自动压缩：${formatCompactTokens(ev.beforeTokens)} → ${formatCompactTokens(ev.afterTokens)} Token`
        );
      }
      return;
    }

    if (ev.type === "artifact.emitted") {
      set((s) => {
        const isImActiveSession = isBotOrGroupSession(resolveActiveSession(s));
        const key = resolveArtifactDeliverableKey(ev.artifact);
        if (!isFinalArtifact(ev.artifact)) {
          const messages = removeArtifactDeliverableFromMessageList(s.messages, key);
          const nextArtifacts = s.artifacts.filter(
            (art) => resolveArtifactDeliverableKey(art) !== key
          );
          const activeWasRemoved =
            Boolean(s.activeArtifactId) &&
            !nextArtifacts.some((art) => art.artifactId === s.activeArtifactId);
          return {
            lastSeenSeq: env.seq,
            activeEventAppendLog: appendActiveEventLog(s, env),
            messages,
            artifacts: nextArtifacts,
            ...(activeWasRemoved
              ? {
                  activeArtifactId:
                    nextArtifacts[nextArtifacts.length - 1]?.artifactId ?? null
                }
              : {})
          };
        }

        const messages = [...s.messages];
        const targetIdx = findTargetAssistantMessageIndex(
          messages,
          ev.ticketId ? { ticketId: ev.ticketId } : undefined
        );
        if (targetIdx >= 0) {
          const target = messages[targetIdx]!;
          messages[targetIdx] = {
            ...target,
            artifacts: collapseLatestFinalArtifacts([...target.artifacts, ev.artifact])
          };
        } else {
          messages.push(
            createAssistantPlaceholderMessage({
              timestamp: env.timestamp,
              seq: env.seq,
              runId: env.runId,
              ticketId: ev.ticketId,
              turnUserMessageId: findLatestUserIdInMessages(messages),
              artifacts: [ev.artifact]
            })
          );
        }
        const nextArtifacts = filterFinalArtifacts([
          ...s.artifacts.filter((art) => art.artifactId !== ev.artifact.artifactId),
          ev.artifact
        ]);
        return {
          lastSeenSeq: env.seq,
          activeEventAppendLog: appendActiveEventLog(s, env),
          messages,
          artifacts: nextArtifacts,
          ...(isImActiveSession
            ? {}
            : {
                activeArtifactId: ev.artifact.artifactId,
                activeArtifactFile: null,
                openPanels: stripRightSplitPanels(s.openPanels)
              })
        };
      });
      return;
    }

    if (ev.type === "bot.file.produced" || ev.type === "file.produced") {
      const normPath = normalizeLibraryFilePath(ev.file.path);
      if (normPath && !isExcludedLibraryFilePath(normPath)) {
        const nextFile: SessionLibraryFileRecord = {
          ...ev.file,
          path: normPath,
          source: ev.file.source ?? "bot_produced"
        };
        const fileKey = resolveFileDeliverableKey(nextFile);
        set((s) => {
          const baseFiles =
            s.sessionLibrarySessionId === env.sessionId ? s.sessionLibraryFiles : [];
          if (!isFinalProducedFile(nextFile)) {
            const nextMsgs = removeFileDeliverableFromMessageList(s.messages, fileKey);
            const nextLibraryFiles = baseFiles.filter(
              (item) => resolveFileDeliverableKey(item) !== fileKey
            );
            return {
              lastSeenSeq: env.seq,
              activeEventAppendLog: appendActiveEventLog(s, env),
              ...(nextMsgs !== s.messages ? { messages: nextMsgs } : {}),
              ...(s.sessionLibrarySessionId === env.sessionId &&
              nextLibraryFiles.length !== baseFiles.length
                ? { sessionLibraryFiles: nextLibraryFiles }
                : {})
            };
          }
          const ticketId =
            ev.type === "bot.file.produced" ? (ev.ticketId ?? ev.file.ticketId) : undefined;
          const messageId = ev.type === "file.produced" ? ev.messageId : undefined;
          const nextMsgs = [...s.messages];
          const targetIdx = findTargetAssistantMessageIndex(nextMsgs, {
            ticketId,
            messageId
          });
          if (targetIdx >= 0) {
            const targetMsg = nextMsgs[targetIdx]!;
            const prevProduced = targetMsg.producedFiles ?? [];
            nextMsgs[targetIdx] = {
              ...targetMsg,
              producedFiles: collapseLatestFinalFiles([...prevProduced, nextFile])
            };
          } else {
            nextMsgs.push(
              createAssistantPlaceholderMessage({
                timestamp: env.timestamp,
                seq: env.seq,
                messageId,
                runId: env.runId,
                ticketId,
                turnUserMessageId: findLatestUserIdInMessages(nextMsgs),
                producedFiles: [nextFile]
              })
            );
          }
          const nextLibraryFiles =
            ev.type === "bot.file.produced" || s.sessionLibrarySessionId === env.sessionId
              ? collapseLatestFinalFiles([...baseFiles, nextFile])
              : s.sessionLibraryFiles;
          return {
            lastSeenSeq: env.seq,
            activeEventAppendLog: appendActiveEventLog(s, env),
            messages: nextMsgs,
            ...(ev.type === "bot.file.produced" || s.sessionLibrarySessionId === env.sessionId
              ? {
                  sessionLibraryFiles: nextLibraryFiles,
                  sessionLibrarySessionId: env.sessionId
                }
              : {})
          };
        });
      } else {
        set((s) => ({
          lastSeenSeq: env.seq,
          activeEventAppendLog: appendActiveEventLog(s, env)
        }));
      }
      return;
    }

    if (ev.type === "trace.run.updated") {
      set((s) => {
        const nextRuns = [
          ev.run,
          ...s.traceRuns.filter((r) => r.runId !== ev.run.runId)
        ].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
        return {
          lastSeenSeq: env.seq,
          activeEventAppendLog: appendActiveEventLog(s, env),
          traceRuns: nextRuns,
          selectedTraceRunId: s.selectedTraceRunId ?? ev.run.runId
        };
      });
      return;
    }

    if (ev.type === "trace.span.updated") {
      set((s) => {
        const prevSpans = s.traceSpansByRunId[ev.span.runId] ?? [];
        const nextSpans = [
          ...prevSpans.filter((item) => item.spanId !== ev.span.spanId),
          ev.span
        ].sort((a, b) => a.seq - b.seq);
        return {
          lastSeenSeq: env.seq,
          activeEventAppendLog: appendActiveEventLog(s, env),
          traceSpansByRunId: {
            ...s.traceSpansByRunId,
            [ev.span.runId]: nextSpans
          }
        };
      });
      return;
    }

    if (ev.type === "diff.recorded") {
      set((s) => {
        const nextMsgs = [...s.messages];
        const targetIdx = findTargetAssistantMessageIndex(nextMsgs);
        if (targetIdx >= 0) {
          const target = nextMsgs[targetIdx]!;
          nextMsgs[targetIdx] = {
            ...target,
            diffs: [...target.diffs, ev.diff]
          };
        } else {
          nextMsgs.push(
            createAssistantPlaceholderMessage({
              timestamp: env.timestamp,
              seq: env.seq,
              runId: env.runId,
              turnUserMessageId: findLatestUserIdInMessages(nextMsgs),
              diffs: [ev.diff]
            })
          );
        }
        return {
          lastSeenSeq: env.seq,
          activeEventAppendLog: appendActiveEventLog(s, env),
          diffs: [...s.diffs, ev.diff],
          messages: nextMsgs
        };
      });
      scheduleWorkspaceTreeRefresh(get);
      return;
    }

    set((s) => reduceLiveMessageAndStatusEvent(s, env));

    if (ev.type === "steer.accepted" && !env.replay) {
      get().showToast("补充指令已送达助手");
    }

    if (
      !env.replay &&
      state.executionMode === "cloud" &&
      isBotOrGroupSession(resolveActiveSession(state))
    ) {
      const currentUserId = state.currentUser?.id;
      const isIncomingOtherUserMsg =
        ev.type === "message.user" &&
        ev.sender?.kind === "user" &&
        Boolean(currentUserId) &&
        ev.sender.id !== currentUserId;
      const isIncomingBotReply =
        ev.type === "message.completed" &&
        (ev.sender?.kind === "bot" || !ev.sender);
      const isIncomingBotAttention =
        ev.type === "bot.attention.requested" &&
        (!ev.attention.recipientUserId || ev.attention.recipientUserId === currentUserId);

      if (isIncomingOtherUserMsg || isIncomingBotReply || isIncomingBotAttention) {
        if (isWorkbenchWindowFocused()) {
          set((s) =>
            buildSessionPoolUpdatePatch(s, "cloud", (list) =>
              list.map((item) =>
                item.id === env.sessionId && item.isUnread ? { ...item, isUnread: false } : item
              )
            )
          );
          void state.client
            .call("session.update", { sessionId: env.sessionId, isUnread: false })
            .catch(() => {});
        } else {
          set((s) =>
            buildSessionPoolUpdatePatch(s, "cloud", (list) =>
              list.map((item) =>
                item.id === env.sessionId ? { ...item, isUnread: true } : item
              )
            )
          );
        }
      }
    }

    if (ev.type === "tool.completed" && !ev.isError && FILE_MUTATING_TOOLS.has(ev.toolName)) {
      scheduleWorkspaceTreeRefresh(get);
    }
    if (ev.type === "session.status" && ev.status === "idle") {
      const curState = get();
      const targetSession = resolveActiveSession(curState);
      if (targetSession?.worktree && curState.activeSessionId === env.sessionId) {
        void curState.client
          .call("workspace.env", { sessionId: env.sessionId })
          .then((nextEnv) => {
            if (get().activeSessionId === env.sessionId) {
              set({ environment: nextEnv });
            }
          })
          .catch(() => {});
      }
    }
    if (ev.type === "takeover.requested") {
      const currentInterrupt = get().pendingInterrupt;
      if (currentInterrupt?.kind === "takeover") {
        void resolveTakeoverVncUrlIfNeeded(get, set, currentInterrupt);
      }
    }

    const afterState = get();
    const targetSession =
      afterState.sessions.find((item) => item.id === env.sessionId) ??
      (afterState.activeEphemeralSession?.id === env.sessionId
        ? afterState.activeEphemeralSession
        : undefined);
    const isImSession = isBotOrGroupSession(targetSession);

    if (!env.replay && isImSession && targetSession) {
      const imSessionKind = targetSession.kind as "bot_dm" | "user_dm" | "group";
      const currentUserId = afterState.currentUser?.id;
      const currentUserName = afterState.currentUser?.displayName?.trim().toLowerCase() ?? "";
      const windowFocused = isWorkbenchWindowFocused();
      const isViewingConversation =
        windowFocused && afterState.activeSessionId === env.sessionId;
      const participantNames = (targetSession.participants ?? [])
        .map((p) => p.name)
        .filter(Boolean);

      let chatNotifyKind: ChatNotificationKind | null = null;
      let chatSenderName: string | undefined;
      let isSelfSender = false;

      if (ev.type === "message.user" && ev.sender?.kind === "user") {
        isSelfSender = Boolean(currentUserId && ev.sender.id === currentUserId);
        chatSenderName = ev.sender.name;
        if (imSessionKind === "user_dm") {
          chatNotifyKind = "user_dm_message";
        } else if (imSessionKind === "group") {
          const mentioned = extractMentionedNames(ev.content, participantNames);
          const isMentioned =
            mentioned.has(MENTION_ALL_NAME) ||
            (Boolean(currentUserName) && mentioned.has(currentUserName));
          chatNotifyKind = isMentioned ? "group_mention" : "group_message";
        }
      } else if (ev.type === "message.completed" && ev.sender?.kind === "bot") {
        chatSenderName = ev.sender.name || targetSession.title;
        if (imSessionKind === "group") {
          const mentioned = extractMentionedNames(ev.content, participantNames);
          const isMentioned =
            mentioned.has(MENTION_ALL_NAME) ||
            (Boolean(currentUserName) && mentioned.has(currentUserName));
          chatNotifyKind = isMentioned
            ? "group_mention"
            : ev.ticketId
              ? "bot_result"
              : "bot_reply";
        } else if (imSessionKind === "bot_dm") {
          chatNotifyKind = ev.ticketId ? "bot_result" : "bot_reply";
        }
      } else if (ev.type === "bot.attention.requested") {
        if (!ev.attention.recipientUserId || ev.attention.recipientUserId === currentUserId) {
          chatSenderName = ev.attention.botName || targetSession.title;
          if (imSessionKind === "bot_dm" || imSessionKind === "group") {
            chatNotifyKind = "bot_result";
          }
        }
      }

      if (
        chatNotifyKind &&
        shouldDispatchChatNotification({
          notificationsEnabled: afterState.notificationsEnabled,
          isMuted: Boolean(targetSession.isMuted),
          isSelfSender,
          windowFocused,
          isViewingConversation
        })
      ) {
        const dedupeKey = `${env.sessionId}:${env.seq}`;
        if (storeRuntime.markChatNotificationDispatched(dedupeKey)) {
          void dispatchPlatformNotification(
            afterState.platformBridge,
            buildChatNotificationPayload({
              kind: chatNotifyKind,
              sessionId: env.sessionId,
              sessionKind: imSessionKind,
              sessionTitle:
                imSessionKind === "user_dm"
                  ? chatSenderName || targetSession.title
                  : targetSession.title,
              senderName: chatSenderName,
              seq: env.seq
            })
          );
        }
      }
      return;
    }

    let notifyKind: TaskNotificationKind | null = null;
    let notifyDetail: string | undefined;

    if (ev.type === "session.status") {
      if (ev.status === "awaiting_approval" && prevStatus !== "awaiting_approval") {
        notifyKind = "awaiting_approval";
        notifyDetail = ev.reason;
        storeRuntime.notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_approval`);
      } else if (ev.status === "awaiting_clarification" && prevStatus !== "awaiting_clarification") {
        notifyKind = "awaiting_clarification";
        notifyDetail = ev.reason;
        storeRuntime.notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_clarification`);
      } else if (ev.status === "awaiting_takeover" && prevStatus !== "awaiting_takeover") {
        notifyKind = "awaiting_takeover";
        notifyDetail = ev.reason;
        storeRuntime.notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_takeover`);
      } else if (
        ev.status === "idle" &&
        (prevStatus === "running" || isAwaitingInterruptStatus(prevStatus))
      ) {
        notifyKind = "completed";
        notifyDetail = ev.reason;
        storeRuntime.notifiedInterruptForRun.delete(env.sessionId);
      } else if (ev.status === "error" && prevStatus !== "error") {
        notifyKind = "error";
        notifyDetail = ev.reason || afterState.sessionError?.message;
        storeRuntime.notifiedInterruptForRun.delete(env.sessionId);
      } else if (ev.status === "running" || ev.status === "paused") {
        storeRuntime.notifiedInterruptForRun.delete(env.sessionId);
      }
    } else if (
      ev.type === "approval.requested" &&
      ev.interruptId !== prevInterruptId &&
      storeRuntime.notifiedInterruptForRun.get(env.sessionId) !== `${env.runId}:awaiting_approval`
    ) {
      notifyKind = "awaiting_approval";
      notifyDetail = ev.description || ev.toolName;
      storeRuntime.notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_approval`);
    } else if (
      ev.type === "clarification.requested" &&
      ev.interruptId !== prevInterruptId &&
      storeRuntime.notifiedInterruptForRun.get(env.sessionId) !== `${env.runId}:awaiting_clarification`
    ) {
      notifyKind = "awaiting_clarification";
      notifyDetail = ev.title;
      storeRuntime.notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_clarification`);
    } else if (
      ev.type === "takeover.requested" &&
      ev.interruptId !== prevInterruptId &&
      storeRuntime.notifiedInterruptForRun.get(env.sessionId) !== `${env.runId}:awaiting_takeover`
    ) {
      notifyKind = "awaiting_takeover";
      notifyDetail = ev.message;
      storeRuntime.notifiedInterruptForRun.set(env.sessionId, `${env.runId}:awaiting_takeover`);
    }

    if (notifyKind && afterState.notificationsEnabled && !isWorkbenchWindowFocused()) {
      void dispatchPlatformNotification(
        afterState.platformBridge,
        buildTaskNotificationPayload({
          kind: notifyKind,
          sessionTitle: activeSessionTitle,
          detail: notifyDetail,
          sessionId: env.sessionId
        })
      );
    }
  }
});
