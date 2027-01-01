import {
  collapseLatestFinalArtifacts,
  collapseLatestFinalFiles,
  filterFinalArtifacts,
  isExcludedLibraryFilePath,
  isFinalArtifact,
  isFinalProducedFile,
  normalizeClarifyingQuestions,
  normalizeLibraryFilePath,
  resolveArtifactDeliverableKey,
  resolveFileDeliverableKey,
  type ArtifactRecord,
  type BotTicketAttention,
  type BotTicketCard,
  type ContextSnapshot,
  type FileDiffRecord,
  type HarnessEventEnvelope,
  type SessionControlState,
  type SessionLibraryFileRecord,
  type SessionStatus,
  type SessionUsageSummary,
  type TodoItem,
  type TurnCheckpoint
} from "@tracking-harness/protocol";
import {
  createEmptySessionUsage,
  mergeMessageUsage,
  mergeUsageIntoSessionSummary
} from "../../utils/token-usage.js";
import type {
  UiChatMessage,
  UiPlanRecord,
  UiSubagentRun,
  UiBotRouterActivity,
  SuperagentEventSlice,
  SessionErrorState,
  McpRuntimeWarningItem,
  PendingInterruptState,
  UiCompactionRecord
} from "../types.js";
import {
  reduceSubagentRunsEvent,
  settleSubagentRunsOnStatus
} from "./subagent-runs.js";
import {
  reduceBackgroundTasksEvent,
  type UiBackgroundTask
} from "./background-tasks.js";
import { reducePlanRecordsEvent } from "./plan-records.js";
import {
  reduceSuperagentEvent,
  canAdoptAssistantPlaceholder,
  appendReasoningToSegmentsInPlace,
  joinReasoningDelta,
  appendToolToSegments,
  appendTextToSegmentsInPlace,
  upsertTodoSegmentInMessages,
  resetSegmentsOnMessageReset,
  finalizeSegmentsOnComplete,
  settleMessagesOnTerminate,
  settlePreviousTurnAssistantMessages,
  resolveSessionStatusError
} from "./message-segment-reducers.js";

export function resolveEffectiveClientEvents(
  events: readonly HarnessEventEnvelope[]
): HarnessEventEnvelope[] {
  let effective: HarnessEventEnvelope[] = [];
  for (const env of events) {
    if (env.event.type === "session.rewound") {
      const toSeq = env.event.toSeq;
      effective = effective.filter((item) => item.seq <= toSeq);
      continue;
    }
    effective.push(env);
  }
  return effective;
}

export function reconstructAuxStateFromEvents(events: readonly HarnessEventEnvelope[]): {
  todos: TodoItem[];
  diffs: FileDiffRecord[];
  artifacts: ArtifactRecord[];
  contextSnapshot: ContextSnapshot | null;
} {
  const effective = resolveEffectiveClientEvents(events);
  let todos: TodoItem[] = [];
  const diffs: FileDiffRecord[] = [];
  const artifacts: ArtifactRecord[] = [];
  let contextSnapshot: ContextSnapshot | null = null;

  for (const env of effective) {
    switch (env.event.type) {
      case "todo.updated":
        todos = env.event.items;
        break;
      case "diff.recorded":
        diffs.push(env.event.diff);
        break;
      case "artifact.emitted":
        artifacts.push(env.event.artifact);
        break;
      case "context.snapshot":
        contextSnapshot = env.event.snapshot;
        break;
    }
  }

  return { todos, diffs, artifacts: filterFinalArtifacts(artifacts), contextSnapshot };
}

export function createAssistantPlaceholderMessage(params: {
  timestamp: string;
  seq: number;
  messageId?: string;
  runId?: string;
  ticketId?: string;
  turnUserMessageId?: string;
  artifacts?: ArtifactRecord[];
  producedFiles?: SessionLibraryFileRecord[];
  diffs?: FileDiffRecord[];
}): UiChatMessage {
  return {
    id: params.messageId ?? `ast_implicit_${params.timestamp}_${params.seq}`,
    role: "assistant",
    text: "",
    toolCalls: [],
    diffs: params.diffs ? [...params.diffs] : [],
    artifacts: params.artifacts ? [...params.artifacts] : [],
    ...(params.producedFiles ? { producedFiles: [...params.producedFiles] } : {}),
    segments: [],
    createdAt: params.timestamp,
    isStreaming: true,
    seq: params.seq,
    turnUserMessageId: params.turnUserMessageId,
    ...(params.ticketId ? { ticketId: params.ticketId } : {}),
    ...(params.runId ? { runId: params.runId } : {})
  };
}

export function findTargetAssistantMessageIndex(
  messages: readonly UiChatMessage[],
  options?: { ticketId?: string; messageId?: string }
): number {
  if (options?.messageId) {
    const byId = messages.findIndex((m) => m.id === options.messageId);
    if (byId >= 0) return byId;
  }
  if (options?.ticketId) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (m.role === "assistant" && m.ticketId === options.ticketId) return i;
    }
    return -1;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === "user") break;
    if (m.role === "assistant" && !m.isNotice) return i;
  }
  return -1;
}

export function removeArtifactDeliverableFromMessageList(
  messages: readonly UiChatMessage[],
  deliverableKey: string
): UiChatMessage[] {
  let changed = false;
  const next = messages.map((m) => {
    if (m.role !== "assistant" || m.artifacts.length === 0) return m;
    const filtered = m.artifacts.filter(
      (a) => resolveArtifactDeliverableKey(a) !== deliverableKey
    );
    if (filtered.length === m.artifacts.length) return m;
    changed = true;
    return { ...m, artifacts: filtered };
  });
  return changed ? next : [...messages];
}

export function removeFileDeliverableFromMessageList(
  messages: readonly UiChatMessage[],
  deliverableKey: string
): UiChatMessage[] {
  let changed = false;
  const next = messages.map((m) => {
    const prev = m.producedFiles;
    if (m.role !== "assistant" || !prev || prev.length === 0) return m;
    const filtered = prev.filter((f) => resolveFileDeliverableKey(f) !== deliverableKey);
    if (filtered.length === prev.length) return m;
    changed = true;
    return { ...m, producedFiles: filtered };
  });
  return changed ? next : [...messages];
}

export function findLatestUserIdInMessages(messages: readonly UiChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === "user") {
      return messages[i]!.id;
    }
  }
  return undefined;
}

export function attachCheckpointToMessages(
  messages: UiChatMessage[],
  checkpoint: TurnCheckpoint
): UiChatMessage[] {
  let targetIdx = checkpoint.assistantMessageId
    ? messages.findIndex((m) => m.id === checkpoint.assistantMessageId)
    : -1;
  if (targetIdx < 0 && checkpoint.userMessageId) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === "assistant" && messages[i]!.turnUserMessageId === checkpoint.userMessageId) {
        targetIdx = i;
        break;
      }
    }
  }
  if (targetIdx < 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === "assistant") {
        targetIdx = i;
        break;
      }
    }
  }
  if (targetIdx < 0) return messages;
  const next = [...messages];
  next[targetIdx] = { ...next[targetIdx]!, checkpointId: checkpoint.checkpointId };
  return next;
}

export function buildMessagesFromEvents(
  events: HarnessEventEnvelope[],
  fallbackStatus?: SessionStatus
): {
  messages: UiChatMessage[];
  subagentRuns: UiSubagentRun[];
  backgroundTasks: UiBackgroundTask[];
  planRecords: UiPlanRecord[];
  checkpoints: TurnCheckpoint[];
  compactions: UiCompactionRecord[];
  pendingInterrupt: PendingInterruptState | null;
  sessionTickets: BotTicketCard[];
  pendingBotAttentions: BotTicketAttention[];
  botRouterStates: UiBotRouterActivity[];
  sessionError: SessionErrorState | null;
  mcpWarnings: McpRuntimeWarningItem[];
  sessionUsage: SessionUsageSummary;
  latestControl: SessionControlState | null;
  lastSeq: number;
} {
  let rawLastSeq = 0;
  for (const env of events) {
    rawLastSeq = Math.max(rawLastSeq, env.seq);
  }
  const effectiveEvents = resolveEffectiveClientEvents(events);
  let messages: UiChatMessage[] = [];
  let subagentRuns: UiSubagentRun[] = [];
  let backgroundTasks: UiBackgroundTask[] = [];
  let planRecords: UiPlanRecord[] = [];
  const checkpoints: TurnCheckpoint[] = [];
  const compactions: UiCompactionRecord[] = [];
  let pendingInterrupt: PendingInterruptState | null = null;
  let saSlice: SuperagentEventSlice = {
    tickets: [],
    pendingAttentions: [],
    routerStates: []
  };
  let sessionError: SessionErrorState | null = null;
  let mcpWarnings: McpRuntimeWarningItem[] = [];
  let sessionUsage = createEmptySessionUsage();
  let latestControl: SessionControlState | null = null;
  let lastSeq = rawLastSeq;

  const assistantIdxById = new Map<string, number>();
  const toolMsgIndicesById = new Map<string, number[]>();
  let latestUserMsgIdx = -1;

  const getLatestUserId = (): string | undefined =>
    latestUserMsgIdx >= 0 ? messages[latestUserMsgIdx]?.id : undefined;

  const resolveMessageIndex = (msg: UiChatMessage): number => {
    const cachedIdx = assistantIdxById.get(msg.id);
    if (cachedIdx !== undefined && messages[cachedIdx] === msg) {
      return cachedIdx;
    }
    const lastIdx = messages.length - 1;
    if (lastIdx >= 0 && messages[lastIdx] === msg) {
      assistantIdxById.set(msg.id, lastIdx);
      return lastIdx;
    }
    const foundIdx = messages.lastIndexOf(msg);
    if (foundIdx >= 0) {
      assistantIdxById.set(msg.id, foundIdx);
    }
    return foundIdx;
  };

  const recordToolMsgIndex = (toolCallId: string, msgIdx: number): void => {
    if (msgIdx < 0) return;
    const indices = toolMsgIndicesById.get(toolCallId);
    if (!indices) {
      toolMsgIndicesById.set(toolCallId, [msgIdx]);
    } else if (!indices.includes(msgIdx)) {
      indices.push(msgIdx);
    }
  };

  const ensureAssistantMsg = (
    messageId: string,
    ts: string,
    seq: number,
    runId?: string,
    ticketId?: string
  ): UiChatMessage => {
    const cachedIdx = assistantIdxById.get(messageId);
    if (cachedIdx !== undefined) {
      const cached = messages[cachedIdx];
      if (cached && cached.id === messageId) {
        if (runId && !cached.runId) cached.runId = runId;
        return cached;
      }
    }
    const foundIdx = messages.findIndex((m) => m.id === messageId);
    if (foundIdx >= 0) {
      const found = messages[foundIdx]!;
      assistantIdxById.set(messageId, foundIdx);
      if (runId && !found.runId) found.runId = runId;
      return found;
    }
    if (ticketId) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const candidate = messages[i]!;
        if (
          candidate.role === "assistant" &&
          candidate.ticketId === ticketId &&
          canAdoptAssistantPlaceholder(candidate)
        ) {
          candidate.id = messageId;
          candidate.optimistic = false;
          if (runId && !candidate.runId) candidate.runId = runId;
          assistantIdxById.set(messageId, i);
          return candidate;
        }
      }
    }
    const last = messages[messages.length - 1];
    if (canAdoptAssistantPlaceholder(last)) {
      last!.id = messageId;
      last!.optimistic = false;
      if (runId && !last!.runId) last!.runId = runId;
      assistantIdxById.set(messageId, messages.length - 1);
      return last!;
    }
    const created: UiChatMessage = {
      id: messageId,
      role: "assistant",
      text: "",
      toolCalls: [],
      diffs: [],
      artifacts: [],
      segments: [],
      createdAt: ts,
      isStreaming: true,
      seq,
      turnUserMessageId: getLatestUserId(),
      ...(ticketId ? { ticketId } : {}),
      ...(runId ? { runId } : {})
    };
    messages.push(created);
    assistantIdxById.set(messageId, messages.length - 1);
    return created;
  };

  const ensureAssistantForProduced = (
    ts: string,
    seq: number,
    runId?: string,
    ticketId?: string
  ): UiChatMessage => {
    if (ticketId) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const candidate = messages[i]!;
        if (candidate.role === "assistant" && candidate.ticketId === ticketId) {
          if (runId && !candidate.runId) candidate.runId = runId;
          return candidate;
        }
      }
      const placeholder = createAssistantPlaceholderMessage({
        timestamp: ts,
        seq,
        runId,
        ticketId,
        turnUserMessageId: getLatestUserId(),
        producedFiles: []
      });
      messages.push(placeholder);
      assistantIdxById.set(placeholder.id, messages.length - 1);
      return placeholder;
    }
    return ensureLatestAssistant(ts, seq, undefined, runId);
  };

  const ensureLatestAssistant = (
    ts: string,
    seq: number,
    preferredId?: string,
    runId?: string
  ): UiChatMessage => {
    if (preferredId) {
      return ensureAssistantMsg(preferredId, ts, seq, runId);
    }
    const last = messages[messages.length - 1];
    if (last && last.role === "assistant" && !last.isNotice) {
      if (runId && !last.runId) last.runId = runId;
      return last;
    }
    const msg = createAssistantPlaceholderMessage({
      timestamp: ts,
      seq,
      runId,
      turnUserMessageId: getLatestUserId()
    });
    messages.push(msg);
    assistantIdxById.set(msg.id, messages.length - 1);
    return msg;
  };

  for (const env of effectiveEvents) {
    lastSeq = Math.max(lastSeq, env.seq);
    const ev = env.event;
    subagentRuns = reduceSubagentRunsEvent(subagentRuns, env);
    backgroundTasks = reduceBackgroundTasksEvent(backgroundTasks, env);

    switch (ev.type) {
      case "message.user":
        sessionError = null;
        mcpWarnings = [];
        messages.push({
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
        latestUserMsgIdx = messages.length - 1;
        break;
      case "reasoning.delta": {
        const msg = ensureAssistantMsg(ev.messageId, env.timestamp, env.seq, env.runId);
        msg.reasoning = joinReasoningDelta(msg.reasoning ?? "", ev.delta);
        msg.segments = appendReasoningToSegmentsInPlace(
          msg.segments,
          ev.delta,
          env.timestamp,
          ev.segmentIndex
        );
        break;
      }
      case "token.delta": {
        const msg = ensureAssistantMsg(ev.messageId, env.timestamp, env.seq, env.runId);
        msg.text += ev.delta;
        msg.segments = appendTextToSegmentsInPlace(
          msg.segments,
          ev.delta,
          env.timestamp,
          ev.segmentIndex
        );
        break;
      }
      case "message.reset": {
        const msg = ensureAssistantMsg(ev.messageId, env.timestamp, env.seq, env.runId);
        msg.text = ev.content;
        msg.reasoning = ev.reasoning;
        msg.segments = resetSegmentsOnMessageReset(msg.segments, ev.content, ev.reasoning);
        break;
      }
      case "message.completed": {
        const msg = ensureAssistantMsg(
          ev.messageId,
          env.timestamp,
          env.seq,
          env.runId,
          ev.ticketId
        );
        msg.text = ev.content;
        if (ev.sender) msg.sender = ev.sender;
        if (ev.attachments) msg.attachments = ev.attachments;
        if (ev.reasoning) msg.reasoning = ev.reasoning;
        if (ev.threadRootId) msg.threadRootId = ev.threadRootId;
        if (ev.replyToMessageId) msg.replyToMessageId = ev.replyToMessageId;
        if (ev.ticketId) msg.ticketId = ev.ticketId;
        msg.segments = finalizeSegmentsOnComplete(
          msg.segments,
          ev.content,
          ev.reasoning ?? msg.reasoning,
          msg.createdAt,
          env.timestamp
        );
        if (ev.usage) {
          msg.usage = mergeMessageUsage(msg.usage, ev.usage);
          sessionUsage = mergeUsageIntoSessionSummary(sessionUsage, ev.usage, 1);
        }
        msg.isStreaming = false;
        msg.optimistic = false;
        messages = settlePreviousTurnAssistantMessages(messages, msg.id, env.timestamp, {
          runId: env.runId,
          isImSession: Boolean(ev.sender?.kind === "bot" || ev.ticketId)
        });
        saSlice = reduceSuperagentEvent(saSlice, env);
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
        checkpoints.push(cp);
        messages = attachCheckpointToMessages(messages, cp);
        break;
      }
      case "usage.recorded": {
        sessionUsage = mergeUsageIntoSessionSummary(sessionUsage, ev.usage, 1);
        const targetId = ev.messageId ?? `ast_${env.runId}`;
        const targetMsg = messages.find((m) => m.id === targetId);
        if (targetMsg) {
          targetMsg.usage = mergeMessageUsage(targetMsg.usage, ev.usage);
        } else {
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            const candidate = messages[i]!;
            if (candidate.role === "assistant" && !candidate.isNotice) {
              candidate.usage = mergeMessageUsage(candidate.usage, ev.usage);
              break;
            }
          }
        }
        break;
      }
      case "tool.started": {
        // 子代理内部工具调用收敛到 subagentRuns，避免平铺刷屏主对话流
        if (ev.parentToolCallId) break;
        const candidateIndices = toolMsgIndicesById.get(ev.toolCallId);
        let dedupedInCurrentTurn = false;
        if (candidateIndices) {
          for (let j = candidateIndices.length - 1; j >= 0; j -= 1) {
            const idx = candidateIndices[j]!;
            if (idx <= latestUserMsgIdx) continue;
            const targetMsg = messages[idx];
            if (!targetMsg) continue;
            const existingTc = targetMsg.toolCalls.find((t) => t.toolCallId === ev.toolCallId);
            if (!existingTc) continue;
            existingTc.args = { ...existingTc.args, ...ev.args };
            targetMsg.segments = appendToolToSegments(
              targetMsg.segments,
              ev.toolCallId,
              env.timestamp,
              ev.segmentIndex
            );
            dedupedInCurrentTurn = true;
            break;
          }
        }
        if (dedupedInCurrentTurn) break;
        const msg = ensureLatestAssistant(env.timestamp, env.seq, ev.messageId, env.runId);
        msg.toolCalls.push({
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          args: ev.args,
          category: ev.category,
          status: "running",
          ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
        });
        recordToolMsgIndex(ev.toolCallId, resolveMessageIndex(msg));
        msg.segments = appendToolToSegments(
          msg.segments,
          ev.toolCallId,
          env.timestamp,
          ev.segmentIndex
        );
        break;
      }
      case "tool.updated": {
        if (ev.parentToolCallId) break;
        let matched = false;
        const candidateIndices = toolMsgIndicesById.get(ev.toolCallId);
        if (candidateIndices) {
          for (let j = candidateIndices.length - 1; j >= 0; j -= 1) {
            const m = messages[candidateIndices[j]!];
            if (!m) continue;
            const tc = m.toolCalls.find((t) => t.toolCallId === ev.toolCallId);
            if (tc) {
              if (ev.toolName) tc.toolName = ev.toolName;
              tc.args = { ...tc.args, ...ev.args };
              matched = true;
              break;
            }
          }
        }
        if (!matched) {
          const msg = ensureLatestAssistant(env.timestamp, env.seq, ev.messageId);
          msg.toolCalls.push({
            toolCallId: ev.toolCallId,
            toolName: ev.toolName ?? "tool",
            args: ev.args,
            category: "system",
            status: "running",
            ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
          });
          recordToolMsgIndex(ev.toolCallId, resolveMessageIndex(msg));
          msg.segments = appendToolToSegments(
            msg.segments,
            ev.toolCallId,
            env.timestamp,
            ev.segmentIndex
          );
        }
        break;
      }
      case "tool.completed": {
        if (ev.parentToolCallId) break;
        // 历史回放期间 messages 尚未发布给 React/Zustand，按 toolCallId 索引就地更新，避免 Θ(N²) 整段数组复制
        let matched = false;
        const candidateIndices = toolMsgIndicesById.get(ev.toolCallId);
        const completeInMessageAt = (idx: number): boolean => {
          const m = messages[idx];
          if (!m) return false;
          let hit = false;
          for (const tc of m.toolCalls) {
            if (tc.toolCallId !== ev.toolCallId) continue;
            hit = true;
            if (ev.args) {
              tc.args = { ...tc.args, ...ev.args };
            }
            tc.result = ev.result;
            tc.durationMs = ev.durationMs;
            tc.isError = ev.isError;
            tc.status = "complete";
          }
          return hit;
        };
        if (candidateIndices && candidateIndices.length > 0) {
          // 优先更新当前用户回合内的所有匹配调用
          for (let j = candidateIndices.length - 1; j >= 0; j -= 1) {
            const idx = candidateIndices[j]!;
            if (idx <= latestUserMsgIdx) continue;
            if (completeInMessageAt(idx)) {
              matched = true;
            }
          }
          // 当前回合未命中时回退跨轮匹配
          if (!matched) {
            for (let j = candidateIndices.length - 1; j >= 0; j -= 1) {
              const idx = candidateIndices[j]!;
              if (idx > latestUserMsgIdx) continue;
              if (completeInMessageAt(idx)) {
                matched = true;
              }
            }
          }
        }
        if (!matched) {
          const msg = ensureLatestAssistant(env.timestamp, env.seq, ev.messageId, env.runId);
          msg.toolCalls.push({
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            args: ev.args ?? {},
            category: "system",
            result: ev.result,
            durationMs: ev.durationMs,
            isError: ev.isError,
            status: "complete",
            ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {})
          });
          recordToolMsgIndex(ev.toolCallId, resolveMessageIndex(msg));
          msg.segments = appendToolToSegments(msg.segments, ev.toolCallId, env.timestamp);
        }
        break;
      }
      case "todo.updated": {
        messages = upsertTodoSegmentInMessages(messages, ev.items, {
          timestamp: env.timestamp,
          seq: env.seq,
          runId: env.runId,
          turnUserMessageId: getLatestUserId()
        });
        break;
      }
      case "diff.recorded": {
        const targetIdx = findTargetAssistantMessageIndex(messages);
        const msg =
          targetIdx >= 0
            ? messages[targetIdx]!
            : ensureLatestAssistant(env.timestamp, env.seq, undefined, env.runId);
        msg.diffs.push(ev.diff);
        break;
      }
      case "artifact.emitted": {
        const key = resolveArtifactDeliverableKey(ev.artifact);
        if (!isFinalArtifact(ev.artifact)) {
          for (const m of messages) {
            if (m.role !== "assistant" || m.artifacts.length === 0) continue;
            const filtered = m.artifacts.filter((a) => resolveArtifactDeliverableKey(a) !== key);
            if (filtered.length !== m.artifacts.length) {
              m.artifacts = filtered;
            }
          }
          break;
        }
        const targetIdx = findTargetAssistantMessageIndex(
          messages,
          ev.ticketId ? { ticketId: ev.ticketId } : undefined
        );
        const msg =
          targetIdx >= 0
            ? messages[targetIdx]!
            : ev.ticketId
              ? ensureAssistantForProduced(env.timestamp, env.seq, env.runId, ev.ticketId)
              : ensureLatestAssistant(env.timestamp, env.seq, undefined, env.runId);
        msg.artifacts = collapseLatestFinalArtifacts([...msg.artifacts, ev.artifact]);
        break;
      }
      case "bot.file.produced":
      case "file.produced": {
        const normPath = normalizeLibraryFilePath(ev.file.path);
        if (!normPath || isExcludedLibraryFilePath(normPath)) break;
        const nextFile: SessionLibraryFileRecord = {
          ...ev.file,
          path: normPath,
          source: ev.file.source ?? "bot_produced"
        };
        const fileKey = resolveFileDeliverableKey(nextFile);
        if (!isFinalProducedFile(nextFile)) {
          for (const m of messages) {
            const prevFiles = m.producedFiles;
            if (m.role !== "assistant" || !prevFiles || prevFiles.length === 0) continue;
            const filtered = prevFiles.filter((f) => resolveFileDeliverableKey(f) !== fileKey);
            if (filtered.length !== prevFiles.length) {
              m.producedFiles = filtered;
            }
          }
          break;
        }
        let msg: UiChatMessage;
        if (ev.type === "bot.file.produced") {
          msg = ensureAssistantForProduced(
            env.timestamp,
            env.seq,
            env.runId,
            ev.ticketId ?? ev.file.ticketId
          );
        } else {
          const targetIdx = findTargetAssistantMessageIndex(messages, {
            messageId: ev.messageId
          });
          msg =
            targetIdx >= 0
              ? messages[targetIdx]!
              : ensureLatestAssistant(env.timestamp, env.seq, ev.messageId, env.runId);
        }
        msg.producedFiles = collapseLatestFinalFiles([...(msg.producedFiles ?? []), nextFile]);
        break;
      }
      case "context.compacted": {
        compactions.push({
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
        });
        break;
      }
      case "clarification.requested":
        pendingInterrupt = {
          kind: "clarification",
          interruptId: ev.interruptId,
          title: ev.title,
          description: ev.description,
          questions: normalizeClarifyingQuestions(ev.questions)
        };
        break;
      case "approval.requested":
        pendingInterrupt = {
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
        pendingInterrupt = {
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
        pendingInterrupt = null;
        break;
      case "control.transferred":
        latestControl = {
          controllerClientId: ev.controllerClientId,
          ...(ev.controllerDeviceLabel ? { controllerDeviceLabel: ev.controllerDeviceLabel } : {}),
          controlledAt: env.timestamp,
          controlEpoch: ev.controlEpoch,
          allowRemoteControl: ev.allowRemoteControl ?? true
        };
        break;
      case "mcp.warning":
        mcpWarnings = ev.failures.map((f) => ({
          ...f,
          timestamp: env.timestamp
        }));
        break;
      case "bot.ticket.updated":
      case "bot.attention.requested":
      case "bot.attention.resolved":
      case "bot.router.state":
        saSlice = reduceSuperagentEvent(saSlice, env);
        break;
      case "bot.notice":
        messages.push({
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
        saSlice = reduceSuperagentEvent(saSlice, env);
        break;
      case "error":
        messages = settleMessagesOnTerminate(messages, true);
        sessionError = {
          code: ev.code || "ENGINE_EXECUTION_ERROR",
          message: ev.message,
          recoverable: ev.recoverable ?? true,
          timestamp: env.timestamp
        };
        break;
      case "session.status":
        if (ev.status === "idle") {
          pendingInterrupt = null;
          sessionError = null;
          messages = settleMessagesOnTerminate(messages, false);
        } else if (ev.status === "running") {
          pendingInterrupt = null;
          sessionError = null;
        } else if (ev.status === "paused") {
          pendingInterrupt = null;
          messages = settleMessagesOnTerminate(messages, false);
        } else if (ev.status === "error") {
          pendingInterrupt = null;
          messages = settleMessagesOnTerminate(messages, true);
          sessionError = resolveSessionStatusError(sessionError, ev.reason, env.timestamp);
        }
        break;
    }
    planRecords = reducePlanRecordsEvent(planRecords, env, { messages });
  }

  if (fallbackStatus === "error") {
    pendingInterrupt = null;
    messages = settleMessagesOnTerminate(messages, true);
    subagentRuns = settleSubagentRunsOnStatus(subagentRuns, "error");
    if (!sessionError) {
      sessionError = {
        code: "SESSION_ERROR",
        message: "上一轮执行以错误结束。",
        recoverable: true
      };
    }
  } else if (fallbackStatus === "idle" || fallbackStatus === "paused") {
    pendingInterrupt = null;
    messages = settleMessagesOnTerminate(messages, false);
    subagentRuns = settleSubagentRunsOnStatus(subagentRuns, fallbackStatus);
  }

  return {
    messages,
    subagentRuns,
    backgroundTasks,
    planRecords,
    checkpoints,
    compactions,
    pendingInterrupt,
    sessionTickets: saSlice.tickets,
    pendingBotAttentions: saSlice.pendingAttentions,
    botRouterStates: saSlice.routerStates,
    sessionError,
    mcpWarnings,
    sessionUsage,
    latestControl,
    lastSeq
  };
}
