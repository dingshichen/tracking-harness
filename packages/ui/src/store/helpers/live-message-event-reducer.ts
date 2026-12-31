import {
  classifyLibraryCategoryFromPath,
  collapseLatestFinalFiles,
  isExcludedLibraryFilePath,
  normalizeClarifyingQuestions,
  normalizeLibraryFilePath,
  resolveConversationSortTimestamp,
  type HarnessEventEnvelope,
  type PermissionMode,
  type SessionControlState,
  type SessionLibraryFileRecord,
  type TurnCheckpoint
} from "@tracking-harness/protocol";
import {
  mergeMessageUsage,
  mergeUsageIntoSessionSummary
} from "../../utils/token-usage.js";
import type {
  SuperagentEventSlice,
  HarnessUiState
} from "../types.js";
import {
  countRunningBackgroundTasks,
  stripRightSplitPanels,
  isBotOrGroupSession,
  isControlCenterVncUrl,
  stripVncTicketParam,
  isSessionActiveOrAwaiting,
  resolveActiveSession
} from "../selectors.js";
import {
  storeRuntime
} from "../runtime-context.js";
import {
  buildSessionPoolUpdatePatch,
  resolveSessionOrigin
} from "./unified-desktop.js";
import {
  shouldApplyIncomingTicketCard,
  mergeTicketCardInList,
  reduceSuperagentEvent,
  canAdoptAssistantPlaceholder,
  appendReasoningToSegments,
  joinReasoningDelta,
  appendToolToSegments,
  appendTextToSegments,
  resetSegmentsOnMessageReset,
  finalizeSegmentsOnComplete,
  settleMessagesOnTerminate,
  findToolCallInCurrentTurn,
  completeMatchingToolCallsInMessages,
  settlePreviousTurnAssistantMessages,
  resolveSessionStatusError
} from "./message-segment-reducers.js";
import {
  findLatestUserIdInMessages,
  attachCheckpointToMessages
} from "./history-event-replay.js";
import { reduceSubagentRunsEvent } from "./subagent-runs.js";
import { reduceBackgroundTasksEvent } from "./background-tasks.js";
import { reducePlanRecordsEvent } from "./plan-records.js";
import { appendActiveEventLog } from "./active-event-log.js";

/**
 * 单条实时 SSE/WS 事件的纯状态归约函数（与历史回放共享 Segment/Superagent 归约语义）。
 * @author ding.shichen
 */
export function reduceLiveMessageAndStatusEvent(
  s: HarnessUiState,
  env: HarnessEventEnvelope
): Partial<HarnessUiState> {
      const ev = env.event;
      let nextMsgs = [...s.messages];
      const nextSubagentRuns = reduceSubagentRunsEvent(s.subagentRuns, env);
      const nextBackgroundTasks = reduceBackgroundTasksEvent(s.backgroundTasks, env);
      let nextCheckpoints = s.checkpoints;
      let nextStatus = s.activeSessionStatus;
      let nextInterrupt = s.pendingInterrupt;
      let nextInterruptSubmitting = s.interruptSubmitting;
      let nextInterruptError = s.interruptError;
      let nextTakeoverVncBaseUrl = s.takeoverVncBaseUrl;
      let nextTakeoverVncConnecting = s.takeoverVncConnecting;
      let nextTakeoverVncDisconnected = s.takeoverVncDisconnected;
      let nextTakeoverVncError = s.takeoverVncError;
      let nextDesktopVncUrl = s.desktopVncUrl;
      let nextSessionError = s.sessionError;
      let nextMcpWarnings = s.mcpWarnings;
      let nextSettings = s.settings;
      let nextSessionUsage = s.sessionUsage;
      let nextOpenPanels = s.openPanels;
      let nextActiveArtifactId = s.activeArtifactId;
      let nextActivePlanId = s.activePlanId;
      let nextPlanApprovalDraft = s.planApprovalDraft;
      let nextTakeoverSurface = s.takeoverSurface;
      let nextAutoOpened = s.browserAutoOpenedForTakeover;
      let nextSessionControl = s.activeSessionControl;
      let nextTakenOverBy = s.sessionControlTakenOverBy;
      let nextSaSlice: SuperagentEventSlice = {
        tickets: s.sessionTickets,
        pendingAttentions: s.pendingBotAttentions,
        routerStates: s.botRouterStates
      };
      let nextActiveThreadEvents = s.activeThreadEvents;
      let nextActiveThreadTickets = s.activeThreadTickets;
      let nextSelectedTicketDetail = s.selectedTicketDetail;
      let nextPreviewUpdate: string | undefined;
      let nextPermissionModeUpdate: PermissionMode | undefined;
      let nextSessionLibraryFiles = s.sessionLibraryFiles;
      let nextSessionLibrarySessionId = s.sessionLibrarySessionId;
      const activeSessSnapshot = resolveActiveSession(s);
      const isImActiveSession = isBotOrGroupSession(activeSessSnapshot);

      const ensureAst = (msgId: string, ticketId?: string): number => {
        let idx = -1;
        for (let i = nextMsgs.length - 1; i >= 0; i -= 1) {
          if (nextMsgs[i]!.id === msgId) {
            idx = i;
            break;
          }
        }
        if (idx >= 0) {
          if (env.runId && !nextMsgs[idx]!.runId) {
            nextMsgs[idx] = { ...nextMsgs[idx]!, runId: env.runId };
          }
          return idx;
        }
        if (ticketId) {
          for (let i = nextMsgs.length - 1; i >= 0; i -= 1) {
            const candidate = nextMsgs[i]!;
            if (
              candidate.role === "assistant" &&
              candidate.ticketId === ticketId &&
              canAdoptAssistantPlaceholder(candidate)
            ) {
              nextMsgs[i] = {
                ...candidate,
                id: msgId,
                optimistic: false,
                seq: candidate.seq ?? env.seq,
                ...(env.runId ? { runId: candidate.runId ?? env.runId } : {})
              };
              return i;
            }
          }
        }
        const lastIdx = nextMsgs.length - 1;
        if (lastIdx >= 0 && canAdoptAssistantPlaceholder(nextMsgs[lastIdx])) {
          nextMsgs[lastIdx] = {
            ...nextMsgs[lastIdx]!,
            id: msgId,
            optimistic: false,
            seq: nextMsgs[lastIdx]!.seq ?? env.seq,
            ...(env.runId ? { runId: nextMsgs[lastIdx]!.runId ?? env.runId } : {})
          };
          return lastIdx;
        }
        nextMsgs.push({
          id: msgId,
          role: "assistant",
          text: "",
          toolCalls: [],
          diffs: [],
          artifacts: [],
          segments: [],
          createdAt: env.timestamp,
          isStreaming: true,
          seq: env.seq,
          turnUserMessageId: findLatestUserIdInMessages(nextMsgs),
          ...(ticketId ? { ticketId } : {}),
          ...(env.runId ? { runId: env.runId } : {})
        });
        return nextMsgs.length - 1;
      };

      const ensureTrailingAst = (preferredId?: string): number => {
        if (preferredId) {
          return ensureAst(preferredId);
        }
        const lastIdx = nextMsgs.length - 1;
        if (
          lastIdx >= 0 &&
          nextMsgs[lastIdx]!.role === "assistant" &&
          !nextMsgs[lastIdx]!.isNotice
        ) {
          return lastIdx;
        }
        return ensureAst(`ast_${env.runId}`);
      };

      switch (ev.type) {
        case "session.status":
          nextStatus = ev.status;
          if (ev.status === "awaiting_takeover") {
            if (!isImActiveSession && s.activeSessionStatus !== "awaiting_takeover") {
              const wasBrowserVisible =
                nextActiveArtifactId === null && nextOpenPanels.includes("browser");
              nextAutoOpened = nextAutoOpened || !wasBrowserVisible;
              nextActiveArtifactId = null;
              nextOpenPanels = [...stripRightSplitPanels(nextOpenPanels), "browser"];
            }
          } else if (ev.status === "idle") {
            nextInterrupt = null;
            nextInterruptSubmitting = false;
            nextInterruptError = null;
            nextTakenOverBy = null;
            nextTakeoverVncBaseUrl = null;
            nextTakeoverVncConnecting = false;
            nextTakeoverVncDisconnected = false;
            nextTakeoverVncError = null;
            if (isControlCenterVncUrl(nextDesktopVncUrl)) {
              nextDesktopVncUrl = null;
            }
            nextSessionError = null;
            nextMsgs = settleMessagesOnTerminate(nextMsgs, false, env.timestamp);
            if (nextAutoOpened) {
              nextOpenPanels = nextOpenPanels.filter((p) => p !== "browser");
              nextAutoOpened = false;
            }
          } else if (ev.status === "running") {
            nextInterrupt = null;
            nextInterruptSubmitting = false;
            nextInterruptError = null;
            nextTakeoverVncBaseUrl = null;
            nextTakeoverVncConnecting = false;
            nextTakeoverVncDisconnected = false;
            nextTakeoverVncError = null;
            if (isControlCenterVncUrl(nextDesktopVncUrl)) {
              nextDesktopVncUrl = null;
            }
            nextSessionError = null;
            if (nextAutoOpened) {
              nextOpenPanels = nextOpenPanels.filter((p) => p !== "browser");
              nextAutoOpened = false;
            }
          } else if (ev.status === "paused") {
            nextInterrupt = null;
            nextInterruptSubmitting = false;
            nextInterruptError = null;
            nextTakeoverVncBaseUrl = null;
            nextTakeoverVncConnecting = false;
            nextTakeoverVncDisconnected = false;
            nextTakeoverVncError = null;
            if (isControlCenterVncUrl(nextDesktopVncUrl)) {
              nextDesktopVncUrl = null;
            }
            nextMsgs = settleMessagesOnTerminate(nextMsgs, false, env.timestamp);
            if (nextAutoOpened) {
              nextOpenPanels = nextOpenPanels.filter((p) => p !== "browser");
              nextAutoOpened = false;
            }
          } else if (ev.status === "error") {
            nextInterrupt = null;
            nextInterruptSubmitting = false;
            nextInterruptError = null;
            nextTakeoverVncBaseUrl = null;
            nextTakeoverVncConnecting = false;
            nextTakeoverVncDisconnected = false;
            nextTakeoverVncError = null;
            if (isControlCenterVncUrl(nextDesktopVncUrl)) {
              nextDesktopVncUrl = null;
            }
            nextMsgs = settleMessagesOnTerminate(nextMsgs, true, env.timestamp);
            nextSessionError = resolveSessionStatusError(nextSessionError, ev.reason, env.timestamp);
            if (nextAutoOpened) {
              nextOpenPanels = nextOpenPanels.filter((p) => p !== "browser");
              nextAutoOpened = false;
            }
          }
          break;
        case "message.user": {
          nextSessionError = null;
          nextMcpWarnings = [];
          if (storeRuntime.inFlightOptimisticTurn?.targetSessionId === env.sessionId) {
            storeRuntime.inFlightOptimisticTurn = null;
          }
          const existingIdx = nextMsgs.findIndex((m) => m.id === ev.messageId);
          if (existingIdx >= 0) {
            break;
          }
          const isSelfSender =
            !ev.sender || !s.currentUser || ev.sender.id === s.currentUser.id;
          const optIdx = isSelfSender
            ? nextMsgs.findIndex((m) => m.role === "user" && m.optimistic)
            : -1;
          if (optIdx >= 0) {
            const prevOptId = nextMsgs[optIdx]!.id;
            nextMsgs[optIdx] = {
              ...nextMsgs[optIdx]!,
              id: ev.messageId,
              text: ev.content,
              ...(ev.sender ? { sender: ev.sender } : {}),
              ...(ev.threadRootId ? { threadRootId: ev.threadRootId } : {}),
              ...(ev.replyToMessageId ? { replyToMessageId: ev.replyToMessageId } : {}),
              ...(ev.replyMode ? { replyMode: ev.replyMode } : {}),
              ...(ev.replyPreview ? { replyPreview: ev.replyPreview } : {}),
              attachments: ev.attachments ?? nextMsgs[optIdx]!.attachments,
              createdAt: env.timestamp,
              seq: env.seq,
              turnUserMessageId: ev.messageId,
              optimistic: false
            };
            for (let j = optIdx + 1; j < nextMsgs.length; j += 1) {
              if (nextMsgs[j]!.turnUserMessageId === prevOptId) {
                nextMsgs[j] = {
                  ...nextMsgs[j]!,
                  turnUserMessageId: ev.messageId
                };
              }
            }
          } else {
            nextMsgs.push({
              id: ev.messageId,
              role: "user",
              text: ev.content,
              ...(ev.sender ? { sender: ev.sender } : {}),
              ...(ev.threadRootId ? { threadRootId: ev.threadRootId } : {}),
              ...(ev.replyToMessageId ? { replyToMessageId: ev.replyToMessageId } : {}),
              ...(ev.replyMode ? { replyMode: ev.replyMode } : {}),
              ...(ev.replyPreview ? { replyPreview: ev.replyPreview } : {}),
              attachments: ev.attachments,
              toolCalls: [],
              diffs: [],
              artifacts: [],
              createdAt: env.timestamp,
              seq: env.seq,
              turnUserMessageId: ev.messageId
            });
          }
          if (ev.content.trim()) {
            const oneLine = ev.content.replace(/\s+/g, " ").trim().slice(0, 72);
            nextPreviewUpdate = oneLine;
          } else if ((ev.attachments?.length ?? 0) > 0) {
            nextPreviewUpdate = "[附件]";
          }
          if (isImActiveSession && (ev.attachments?.length ?? 0) > 0) {
            const baseFiles =
              nextSessionLibrarySessionId === env.sessionId ? nextSessionLibraryFiles : [];
            const uploadedFiles: SessionLibraryFileRecord[] = [];
            for (const att of ev.attachments ?? []) {
              const normPath = normalizeLibraryFilePath(att.path);
              if (!normPath || isExcludedLibraryFilePath(normPath)) continue;
              uploadedFiles.push({
                fileId: att.id,
                path: normPath,
                name: att.name,
                category: classifyLibraryCategoryFromPath(att.name, att.mimeType),
                ...(att.mimeType ? { mimeType: att.mimeType } : {}),
                ...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
                deliveryRole: "final",
                source: "user_upload",
                createdAt: env.timestamp
              });
            }
            nextSessionLibraryFiles = collapseLatestFinalFiles([...baseFiles, ...uploadedFiles]);
            nextSessionLibrarySessionId = env.sessionId;
          }
          break;
        }
        case "reasoning.delta": {
          const i = ensureAst(ev.messageId);
          const cur = nextMsgs[i]!;
          nextMsgs[i] = {
            ...cur,
            reasoning: joinReasoningDelta(cur.reasoning ?? "", ev.delta),
            segments: appendReasoningToSegments(
              cur.segments,
              ev.delta,
              env.timestamp,
              ev.segmentIndex
            )
          };
          break;
        }
        case "token.delta": {
          const i = ensureAst(ev.messageId);
          const cur = nextMsgs[i]!;
          nextMsgs[i] = {
            ...cur,
            text: cur.text + ev.delta,
            segments: appendTextToSegments(cur.segments, ev.delta, env.timestamp, ev.segmentIndex)
          };
          break;
        }
        case "message.reset": {
          const i = ensureAst(ev.messageId);
          const cur = nextMsgs[i]!;
          nextMsgs[i] = {
            ...cur,
            text: ev.content,
            reasoning: ev.reasoning,
            segments: resetSegmentsOnMessageReset(cur.segments, ev.content, ev.reasoning)
          };
          break;
        }
        case "message.completed": {
          const i = ensureAst(ev.messageId, ev.ticketId);
          const cur = nextMsgs[i]!;
          const mergedUsage = ev.usage
            ? mergeMessageUsage(cur.usage, ev.usage)
            : cur.usage;
          const nextReasoning = ev.reasoning ?? cur.reasoning;
          nextMsgs[i] = {
            ...cur,
            text: ev.content,
            ...(ev.sender ? { sender: ev.sender } : {}),
            ...(ev.attachments ? { attachments: ev.attachments } : {}),
            ...(ev.threadRootId ? { threadRootId: ev.threadRootId } : {}),
            ...(ev.replyToMessageId ? { replyToMessageId: ev.replyToMessageId } : {}),
            ...(ev.ticketId ? { ticketId: ev.ticketId } : {}),
            reasoning: nextReasoning,
            segments: finalizeSegmentsOnComplete(
              cur.segments,
              ev.content,
              nextReasoning,
              cur.createdAt,
              env.timestamp
            ),
            ...(mergedUsage ? { usage: mergedUsage } : {}),
            isStreaming: false,
            optimistic: false
          };
          nextMsgs = settlePreviousTurnAssistantMessages(
            nextMsgs,
            nextMsgs[i]!.id,
            env.timestamp,
            {
              runId: env.runId,
              isImSession: isImActiveSession
            }
          );
          if (ev.content.trim()) {
            const oneLine = ev.content.replace(/\s+/g, " ").trim().slice(0, 72);
            nextPreviewUpdate = ev.sender?.name ? `${ev.sender.name}：${oneLine}` : oneLine;
          }
          nextSaSlice = reduceSuperagentEvent(nextSaSlice, env);
          if (ev.usage) {
            nextSessionUsage = mergeUsageIntoSessionSummary(nextSessionUsage, ev.usage, 1);
          }
          break;
        }
        case "usage.recorded": {
          const targetId = ev.messageId ?? `ast_${env.runId}`;
          const targetIdx = nextMsgs.findIndex((m) => m.id === targetId);
          if (targetIdx >= 0) {
            nextMsgs[targetIdx] = {
              ...nextMsgs[targetIdx]!,
              usage: mergeMessageUsage(nextMsgs[targetIdx]!.usage, ev.usage)
            };
          } else {
            for (let i = nextMsgs.length - 1; i >= 0; i--) {
              if (nextMsgs[i]!.role === "assistant" && !nextMsgs[i]!.isNotice) {
                nextMsgs[i] = {
                  ...nextMsgs[i]!,
                  usage: mergeMessageUsage(nextMsgs[i]!.usage, ev.usage)
                };
                break;
              }
            }
          }
          nextSessionUsage = mergeUsageIntoSessionSummary(nextSessionUsage, ev.usage, 1);
          break;
        }
        case "checkpoint.recorded": {
          const cp: TurnCheckpoint = {
            checkpointId: ev.checkpointId,
            parentCheckpointId: ev.parentCheckpointId,
            userMessageId: ev.userMessageId,
            assistantMessageId: ev.assistantMessageId,
            seq: env.seq,
            messageCount: ev.messageCount,
            timestamp: env.timestamp
          };
          if (!nextCheckpoints.some((item) => item.checkpointId === cp.checkpointId && item.seq === cp.seq)) {
            nextCheckpoints = [...nextCheckpoints, cp];
          }
          nextMsgs = attachCheckpointToMessages(nextMsgs, cp);
          break;
        }
        case "tool.started": {
          // 子代理内部工具调用收敛到 subagentRuns，避免平铺刷屏主对话流
          if (ev.parentToolCallId) break;
          const turnMatch = findToolCallInCurrentTurn(nextMsgs, ev.toolCallId);
          if (turnMatch) {
            const existing = nextMsgs[turnMatch.msgIdx]!;
            const nextToolCalls = [...existing.toolCalls];
            nextToolCalls[turnMatch.tcIdx] = {
              ...nextToolCalls[turnMatch.tcIdx]!,
              args: { ...nextToolCalls[turnMatch.tcIdx]!.args, ...ev.args }
            };
            nextMsgs[turnMatch.msgIdx] = {
              ...existing,
              toolCalls: nextToolCalls,
              segments: appendToolToSegments(
                existing.segments,
                ev.toolCallId,
                env.timestamp,
                ev.segmentIndex
              )
            };
            break;
          }
          const i = ensureTrailingAst(ev.messageId);
          const existing = nextMsgs[i]!;
          nextMsgs[i] = {
            ...existing,
            toolCalls: [
              ...existing.toolCalls,
              {
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
                args: ev.args,
                category: ev.category,
                status: "running",
                ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
              }
            ],
            segments: appendToolToSegments(
              existing.segments,
              ev.toolCallId,
              env.timestamp,
              ev.segmentIndex
            )
          };
          break;
        }
        case "tool.updated": {
          if (ev.parentToolCallId) break;
          let matched = false;
          for (let i = nextMsgs.length - 1; i >= 0; i--) {
            const m = nextMsgs[i]!;
            const tcIdx = m.toolCalls.findIndex((t) => t.toolCallId === ev.toolCallId);
            if (tcIdx >= 0) {
              const updatedCalls = [...m.toolCalls];
              const prevTc = updatedCalls[tcIdx]!;
              updatedCalls[tcIdx] = {
                ...prevTc,
                ...(ev.toolName ? { toolName: ev.toolName } : {}),
                args: { ...prevTc.args, ...ev.args }
              };
              nextMsgs[i] = { ...m, toolCalls: updatedCalls };
              matched = true;
              break;
            }
          }
          if (!matched) {
            const i = ensureTrailingAst(ev.messageId);
            const existing = nextMsgs[i]!;
            nextMsgs[i] = {
              ...existing,
              toolCalls: [
                ...existing.toolCalls,
                {
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName ?? "tool",
                  args: ev.args,
                  category: "system",
                  status: "running",
                  ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
                }
              ],
              segments: appendToolToSegments(
                existing.segments,
                ev.toolCallId,
                env.timestamp,
                ev.segmentIndex
              )
            };
          }
          break;
        }
        case "tool.completed": {
          if (ev.parentToolCallId) break;
          const completed = completeMatchingToolCallsInMessages(nextMsgs, ev);
          nextMsgs = completed.messages;
          if (!completed.matched) {
            const i = ensureTrailingAst(ev.messageId);
            const existing = nextMsgs[i]!;
            nextMsgs[i] = {
              ...existing,
              toolCalls: [
                ...existing.toolCalls,
                {
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName,
                  args: ev.args ?? {},
                  category: "system",
                  result: ev.result,
                  durationMs: ev.durationMs,
                  isError: ev.isError,
                  status: "complete",
                  ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
                }
              ],
              segments: appendToolToSegments(existing.segments, ev.toolCallId, env.timestamp)
            };
          }
          break;
        }
        case "clarification.requested":
          if (ev.interruptId !== s.pendingInterrupt?.interruptId) {
            nextInterruptSubmitting = false;
            nextInterruptError = null;
          }
          nextInterrupt = {
            kind: "clarification",
            interruptId: ev.interruptId,
            title: ev.title,
            description: ev.description,
            questions: normalizeClarifyingQuestions(ev.questions)
          };
          break;
        case "session.permission_mode_changed":
          nextPermissionModeUpdate = ev.permissionMode;
          break;
        case "approval.requested":
          if (ev.interruptId !== s.pendingInterrupt?.interruptId) {
            nextInterruptSubmitting = false;
            nextInterruptError = null;
          }
          if (ev.kind === "plan" || ev.toolName === "exit_plan_mode") {
            if (
              !isImActiveSession &&
              nextOpenPanels.includes("plan") &&
              nextActiveArtifactId === null &&
              s.activeArtifactFile === null
            ) {
              nextActivePlanId = ev.interruptId;
            }
            if (nextPlanApprovalDraft && nextPlanApprovalDraft.interruptId !== ev.interruptId) {
              nextPlanApprovalDraft = null;
            }
          }
          nextInterrupt = {
            kind: "approval",
            interruptId: ev.interruptId,
            toolName: ev.toolName,
            args: ev.args,
            description: ev.description,
            approvalKind: ev.kind ?? "tool",
            ...(ev.riskReason ? { riskReason: ev.riskReason } : {}),
            ...(ev.riskSource ? { riskSource: ev.riskSource } : {}),
            ...(ev.planTitle ? { planTitle: ev.planTitle } : {}),
            ...(ev.planFilePath ? { planFilePath: ev.planFilePath } : {}),
            ...(ev.planContent ? { planContent: ev.planContent } : {}),
            ...(ev.canAllowForSession !== undefined
              ? { canAllowForSession: ev.canAllowForSession }
              : {}),
            ...(ev.suggestSwitchMode ? { suggestSwitchMode: ev.suggestSwitchMode } : {}),
            ...(ev.availableTargetModes ? { availableTargetModes: ev.availableTargetModes } : {})
          };
          break;
        case "takeover.requested":
          if (ev.interruptId !== s.pendingInterrupt?.interruptId) {
            nextInterruptSubmitting = false;
            nextInterruptError = null;
            nextTakeoverVncBaseUrl = isControlCenterVncUrl(ev.vncUrl)
              ? stripVncTicketParam(ev.vncUrl)
              : null;
            nextTakeoverVncConnecting = false;
            nextTakeoverVncDisconnected = false;
            nextTakeoverVncError = null;
            if (!isImActiveSession) {
              const wasBrowserVisible =
                nextActiveArtifactId === null && nextOpenPanels.includes("browser");
              nextAutoOpened = nextAutoOpened || !wasBrowserVisible;
              nextActiveArtifactId = null;
              nextOpenPanels = [...stripRightSplitPanels(nextOpenPanels), "browser"];
              nextTakeoverSurface = ev.target === "desktop" ? "desktop" : "browser";
            }
          }
          nextInterrupt = {
            kind: "takeover",
            interruptId: ev.interruptId,
            reason: ev.reason,
            target: ev.target,
            url: ev.url,
            vncUrl: ev.vncUrl,
            message: ev.message,
            screenshotBase64: ev.screenshotBase64
          };
          break;
        case "takeover.resolved":
          nextInterrupt = null;
          nextInterruptSubmitting = false;
          nextInterruptError = null;
          nextTakeoverVncBaseUrl = null;
          nextTakeoverVncConnecting = false;
          nextTakeoverVncDisconnected = false;
          nextTakeoverVncError = null;
          if (isControlCenterVncUrl(nextDesktopVncUrl)) {
            nextDesktopVncUrl = null;
          }
          if (nextAutoOpened) {
            nextOpenPanels = nextOpenPanels.filter((p) => p !== "browser");
            nextAutoOpened = false;
          }
          break;
        case "control.transferred": {
          const currentControlEpoch = s.activeSessionControl?.controlEpoch ?? 0;
          if (ev.controlEpoch < currentControlEpoch) {
            break;
          }
          const transferredControl: SessionControlState = {
            controllerClientId: ev.controllerClientId,
            ...(ev.controllerDeviceLabel ? { controllerDeviceLabel: ev.controllerDeviceLabel } : {}),
            controlledAt: env.timestamp,
            controlEpoch: ev.controlEpoch,
            allowRemoteControl: ev.allowRemoteControl ?? true
          };
          nextSessionControl = transferredControl;
          if (ev.controllerClientId === s.clientId) {
            nextTakenOverBy = null;
          } else if (
            !env.replay &&
            ev.reason !== "session_started" &&
            (ev.previousControllerClientId === s.clientId ||
              s.activeSessionControl?.controllerClientId === s.clientId)
          ) {
            nextTakenOverBy = {
              clientId: ev.controllerClientId,
              ...(ev.controllerDeviceLabel ? { deviceLabel: ev.controllerDeviceLabel } : {}),
              takenOverAt: env.timestamp
            };
          }
          break;
        }
        case "mcp.warning": {
          nextMcpWarnings = ev.failures.map((f) => ({
            ...f,
            timestamp: env.timestamp
          }));
          if (s.settings) {
            const failureMap = new Map(ev.failures.map((f) => [f.serverId, f]));
            nextSettings = {
              ...s.settings,
              mcpServers: s.settings.mcpServers.map((srv) => {
                const failure = failureMap.get(srv.id);
                if (!failure) return srv;
                return {
                  ...srv,
                  toolCount: 0,
                  lastTestedAt: env.timestamp,
                  lastTestStatus: "error" as const,
                  lastTestError: failure.error
                };
              })
            };
          }
          break;
        }
        case "bot.ticket.updated":
          nextSaSlice = reduceSuperagentEvent(nextSaSlice, env);
          if (
            s.activeThreadRootId &&
            ev.ticket.threadRootId === s.activeThreadRootId
          ) {
            nextActiveThreadTickets = mergeTicketCardInList(nextActiveThreadTickets, ev.ticket);
          }
          if (
            nextSelectedTicketDetail?.ticketId === ev.ticket.ticketId &&
            shouldApplyIncomingTicketCard(nextSelectedTicketDetail, ev.ticket)
          ) {
            nextSelectedTicketDetail = {
              ...nextSelectedTicketDetail,
              ...ev.ticket,
              attention: ev.ticket.ended ? undefined : ev.ticket.attention,
              deliveryError:
                ev.ticket.ended || ev.ticket.state !== "person/delivery"
                  ? undefined
                  : nextSelectedTicketDetail.deliveryError
            };
          }
          break;
        case "bot.attention.requested":
          nextSaSlice = reduceSuperagentEvent(nextSaSlice, env);
          break;
        case "bot.attention.resolved":
          nextSaSlice = reduceSuperagentEvent(nextSaSlice, env);
          if (
            nextSelectedTicketDetail &&
            (nextSelectedTicketDetail.ticketId === ev.ticketId ||
              nextSelectedTicketDetail.attention?.id === ev.attentionId)
          ) {
            nextSelectedTicketDetail = {
              ...nextSelectedTicketDetail,
              attention: undefined
            };
          }
          break;
        case "bot.router.state":
          nextSaSlice = reduceSuperagentEvent(nextSaSlice, env);
          break;
        case "bot.notice":
          nextMsgs.push({
            id: `ntc_${ev.noticeId}_${env.seq}`,
            role: "assistant",
            text: ev.content,
            isNotice: true,
            ...(ev.botName
              ? { sender: { kind: "bot", id: ev.botId || "bot", name: ev.botName } }
              : {}),
            toolCalls: [],
            diffs: [],
            artifacts: [],
            segments: [{ id: `ntc_seg_${env.seq}`, kind: "text", text: ev.content }],
            createdAt: env.timestamp,
            isStreaming: false,
            seq: env.seq
          });
          nextSaSlice = reduceSuperagentEvent(nextSaSlice, env);
          break;
        case "error":
          nextMsgs = settleMessagesOnTerminate(nextMsgs, true);
          nextSessionError = {
            code: ev.code || "ENGINE_EXECUTION_ERROR",
            message: ev.message,
            recoverable: ev.recoverable ?? true,
            timestamp: env.timestamp
          };
          break;
      }

      const nextPlanRecords = reducePlanRecordsEvent(s.planRecords, env, {
        messages: nextMsgs
      });

      // 同步追加打开中的话题面板增量事件
      if (s.activeThreadRootId) {
        const matchesThread =
          (ev.type === "message.user" &&
            (ev.threadRootId === s.activeThreadRootId || ev.messageId === s.activeThreadRootId)) ||
          (ev.type === "message.completed" &&
            (ev.threadRootId === s.activeThreadRootId || ev.messageId === s.activeThreadRootId)) ||
          (ev.type === "bot.attention.requested" &&
            ev.attention.threadRootId === s.activeThreadRootId);
        if (matchesThread && !nextActiveThreadEvents.some((item) => item.seq === env.seq)) {
          nextActiveThreadEvents = [...nextActiveThreadEvents, env];
        }
      }

      let nextDismissedAttentionIds = s.dismissedAttentionIds;
      if (ev.type === "bot.ticket.updated") {
        const prevTicket = s.sessionTickets.find((t) => t.ticketId === ev.ticket.ticketId);
        if (prevTicket && (prevTicket.state !== ev.ticket.state || ev.ticket.ended)) {
          const prefix = `ticket:${ev.ticket.ticketId}:`;
          if (Object.keys(s.dismissedAttentionIds).some((k) => k.startsWith(prefix))) {
            nextDismissedAttentionIds = { ...s.dismissedAttentionIds };
            for (const k of Object.keys(nextDismissedAttentionIds)) {
              if (k.startsWith(prefix)) delete nextDismissedAttentionIds[k];
            }
          }
        }
      }

      const backgroundTasksChanged = nextBackgroundTasks !== s.backgroundTasks;
      const shouldSyncSessionSummaryPool =
        ev.type === "session.status" ||
        ev.type === "session.permission_mode_changed" ||
        ev.type === "control.transferred" ||
        ev.type === "message.user" ||
        backgroundTasksChanged ||
        nextPreviewUpdate !== undefined;
      const needsRunningBgCount =
        shouldSyncSessionSummaryPool ||
        (backgroundTasksChanged && s.activeEphemeralSession?.id === env.sessionId);
      const nextRunningBgCount = needsRunningBgCount
        ? countRunningBackgroundTasks(nextBackgroundTasks)
        : 0;

      return {
        lastSeenSeq: env.seq,
        activeEventAppendLog: appendActiveEventLog(s, env),
        ...(nextCheckpoints !== s.checkpoints ? { checkpoints: nextCheckpoints } : {}),
        messages: nextMsgs,
        ...(nextSubagentRuns !== s.subagentRuns ? { subagentRuns: nextSubagentRuns } : {}),
        ...(backgroundTasksChanged
          ? { backgroundTasks: nextBackgroundTasks }
          : {}),
        ...(nextPlanRecords !== s.planRecords ? { planRecords: nextPlanRecords } : {}),
        ...(nextActivePlanId !== s.activePlanId ? { activePlanId: nextActivePlanId } : {}),
        ...(nextPlanApprovalDraft !== s.planApprovalDraft
          ? { planApprovalDraft: nextPlanApprovalDraft }
          : {}),
        activeSessionStatus: nextStatus,
        ...(s.activeEphemeralSession?.id === env.sessionId &&
        (s.activeEphemeralSession.status !== nextStatus ||
          (backgroundTasksChanged &&
            (s.activeEphemeralSession.runningBackgroundTaskCount ?? 0) !== nextRunningBgCount))
          ? {
              activeEphemeralSession: {
                ...s.activeEphemeralSession,
                status: nextStatus,
                ...(backgroundTasksChanged ? { runningBackgroundTaskCount: nextRunningBgCount } : {})
              }
            }
          : {}),
        pendingInterrupt: nextInterrupt,
        interruptSubmitting: nextInterruptSubmitting,
        interruptError: nextInterruptError,
        takeoverVncBaseUrl: nextTakeoverVncBaseUrl,
        takeoverVncConnecting: nextTakeoverVncConnecting,
        takeoverVncDisconnected: nextTakeoverVncDisconnected,
        takeoverVncError: nextTakeoverVncError,
        desktopVncUrl: nextDesktopVncUrl,
        sessionError: nextSessionError,
        mcpWarnings: nextMcpWarnings,
        ...(nextSettings !== s.settings ? { settings: nextSettings } : {}),
        sessionUsage: nextSessionUsage,
        openPanels: nextOpenPanels,
        activeArtifactId: nextActiveArtifactId,
        takeoverSurface: nextTakeoverSurface,
        browserAutoOpenedForTakeover: nextAutoOpened,
        activeSessionControl: nextSessionControl,
        sessionControlTakenOverBy: nextTakenOverBy,
        sessionTickets: nextSaSlice.tickets,
        pendingBotAttentions: nextSaSlice.pendingAttentions,
        ...(nextDismissedAttentionIds !== s.dismissedAttentionIds
          ? { dismissedAttentionIds: nextDismissedAttentionIds }
          : {}),
        ...(nextSaSlice.routerStates !== s.botRouterStates
          ? { botRouterStates: nextSaSlice.routerStates }
          : {}),
        ...(nextActiveThreadEvents !== s.activeThreadEvents
          ? { activeThreadEvents: nextActiveThreadEvents }
          : {}),
        ...(nextActiveThreadTickets !== s.activeThreadTickets
          ? { activeThreadTickets: nextActiveThreadTickets }
          : {}),
        ...(nextSelectedTicketDetail !== s.selectedTicketDetail
          ? { selectedTicketDetail: nextSelectedTicketDetail }
          : {}),
        ...(nextSessionLibraryFiles !== s.sessionLibraryFiles
          ? {
              sessionLibraryFiles: nextSessionLibraryFiles,
              sessionLibrarySessionId: nextSessionLibrarySessionId
            }
          : {}),
        ...(shouldSyncSessionSummaryPool
          ? {
              ...buildSessionPoolUpdatePatch(
                s,
                resolveSessionOrigin(s, env.sessionId),
                (list) => {
                  let shouldResort = false;
                  const nextList = list.map((item) => {
                    if (item.id !== env.sessionId) return item;
                    const isIm = isBotOrGroupSession(item);
                    const nextUserMsgAt =
                      !isIm &&
                      ev.type === "message.user" &&
                      (!item.lastUserMessageAt ||
                        (Date.parse(env.timestamp) || 0) >
                          (Date.parse(item.lastUserMessageAt) || 0))
                        ? env.timestamp
                        : undefined;
                    if (nextUserMsgAt !== undefined || (isIm && nextPreviewUpdate !== undefined)) {
                      shouldResort = true;
                    }
                    return {
                      ...item,
                      ...(ev.type === "session.status" ? { status: nextStatus } : {}),
                      ...(backgroundTasksChanged
                        ? { runningBackgroundTaskCount: nextRunningBgCount }
                        : {}),
                      ...(nextPermissionModeUpdate
                        ? { permissionMode: nextPermissionModeUpdate }
                        : {}),
                      ...(nextSessionControl ? { control: nextSessionControl } : {}),
                      ...(nextUserMsgAt !== undefined ? { lastUserMessageAt: nextUserMsgAt } : {}),
                      ...(nextPreviewUpdate !== undefined
                        ? { lastMessagePreview: nextPreviewUpdate, updatedAt: env.timestamp }
                        : {})
                    };
                  });
                  return shouldResort
                    ? [...nextList].sort(
                        (a, b) =>
                          resolveConversationSortTimestamp(b) - resolveConversationSortTimestamp(a)
                      )
                    : nextList;
                }
              ),
              activeCloudSessions:
                (ev.type === "session.status" || backgroundTasksChanged) &&
                !isSessionActiveOrAwaiting(nextStatus) &&
                nextRunningBgCount === 0
                  ? s.activeCloudSessions.filter((entry) => entry.session.id !== env.sessionId)
                  : s.activeCloudSessions.map((entry) =>
                      entry.session.id !== env.sessionId
                        ? entry
                        : {
                            ...entry,
                            session: {
                              ...entry.session,
                              ...(ev.type === "session.status" ? { status: nextStatus } : {}),
                              ...(backgroundTasksChanged
                                ? { runningBackgroundTaskCount: nextRunningBgCount }
                                : {}),
                              ...(nextPermissionModeUpdate
                                ? { permissionMode: nextPermissionModeUpdate }
                                : {}),
                              ...(nextSessionControl ? { control: nextSessionControl } : {})
                            }
                          }
                    )
            }
          : {})
      };
}
