import type {
  BotTicketCard,
  HarnessEventEnvelope
} from "@tracking-harness/protocol";
import type {
  UiTimelineSegment,
  UiChatMessage,
  SuperagentEventSlice,
  SessionErrorState
} from "../types.js";

/**
 * 比较工单卡片快照的新旧顺序，防止迟到的 RPC 响应倒灌覆盖更晚的 SSE 状态
 * （如重试极快完成时 `completed` 事件先于 `bot.ticket.retry` HTTP 响应抵达前端）。
 * @author ding.shichen
 */
export function shouldApplyIncomingTicketCard(
  current: Pick<BotTicketCard, "updatedAt" | "ended"> | undefined,
  incoming: Pick<BotTicketCard, "updatedAt" | "ended">
): boolean {
  if (!current) return true;
  if (current.ended && !incoming.ended) return false;
  const currMs = Date.parse(current.updatedAt);
  const nextMs = Date.parse(incoming.updatedAt);
  if (Number.isFinite(currMs) && Number.isFinite(nextMs)) {
    if (nextMs !== currMs) return nextMs > currMs;
  } else if (incoming.updatedAt !== current.updatedAt) {
    return incoming.updatedAt > current.updatedAt;
  }
  return true;
}

/**
 * 以单调新旧序将最新工单快照合并入列表并按更新时间倒序排列。
 * @author ding.shichen
 */
export function mergeTicketCardInList(
  list: BotTicketCard[],
  incoming: BotTicketCard
): BotTicketCard[] {
  const current = list.find((t) => t.ticketId === incoming.ticketId);
  if (!shouldApplyIncomingTicketCard(current, incoming)) {
    return list;
  }
  return [
    incoming,
    ...list.filter((t) => t.ticketId !== incoming.ticketId)
  ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Super-agent 事件的单一归约函数（回放与实时路径共享，保证双路径状态完全一致）。
 * @author ding.shichen
 */
export function reduceSuperagentEvent(
  slice: SuperagentEventSlice,
  env: HarnessEventEnvelope
): SuperagentEventSlice {
  const ev = env.event;
  switch (ev.type) {
    case "bot.ticket.updated": {
      const nextTicket = ev.ticket;
      const tickets = mergeTicketCardInList(slice.tickets, nextTicket);
      let pendingAttentions = slice.pendingAttentions;
      if (nextTicket.ended) {
        pendingAttentions = pendingAttentions.filter((a) => a.ticketId !== nextTicket.ticketId);
      } else if (!nextTicket.attention) {
        // 浏览器人工接管挂起期间 sa_tickets.attention 为空，收到普通工单更新不得误删进行中的 browser_takeover 卡片
        pendingAttentions = pendingAttentions.filter(
          (a) => a.ticketId !== nextTicket.ticketId || a.kind === "browser_takeover"
        );
      }
      const routerStates = slice.routerStates.filter(
        (r) => !(r.botId === nextTicket.botId && r.optimistic)
      );
      return { tickets, pendingAttentions, routerStates };
    }
    case "bot.attention.requested": {
      const att = ev.attention;
      const pendingAttentions = [
        ...slice.pendingAttentions.filter(
          (a) => a.id !== att.id && a.ticketId !== att.ticketId
        ),
        att
      ];
      const routerStates = slice.routerStates.filter(
        (r) => !(r.botId === att.botId && r.optimistic)
      );
      return { ...slice, pendingAttentions, routerStates };
    }
    case "bot.attention.resolved": {
      const pendingAttentions = slice.pendingAttentions.filter(
        (a) => a.id !== ev.attentionId && a.ticketId !== ev.ticketId
      );
      return { ...slice, pendingAttentions };
    }
    case "bot.router.state": {
      const others = slice.routerStates.filter((r) => r.botId !== ev.botId);
      const routerStates =
        ev.state === "idle"
          ? others
          : [
              ...others,
              {
                botId: ev.botId,
                botName: ev.botName,
                state: ev.state,
                updatedAt: env.timestamp
              }
            ];
      return { ...slice, routerStates };
    }
    case "message.completed": {
      if (ev.sender?.kind === "bot") {
        const bid = ev.sender.id;
        if (slice.routerStates.some((r) => r.botId === bid && r.optimistic)) {
          return {
            ...slice,
            routerStates: slice.routerStates.filter((r) => !(r.botId === bid && r.optimistic))
          };
        }
      }
      return slice;
    }
    case "bot.notice": {
      if (ev.botId && slice.routerStates.some((r) => r.botId === ev.botId && r.optimistic)) {
        return {
          ...slice,
          routerStates: slice.routerStates.filter((r) => !(r.botId === ev.botId && r.optimistic))
        };
      }
      return slice;
    }
    default:
      return slice;
  }
}

export function canAdoptAssistantPlaceholder(msg: UiChatMessage | undefined): boolean {
  if (!msg || msg.role !== "assistant" || msg.isStreaming === false) {
    return false;
  }
  if (msg.optimistic) {
    return true;
  }
  if (msg.id.startsWith("ast_implicit_") || msg.id.startsWith("ast_")) {
    return !msg.text && !msg.reasoning;
  }
  return false;
}

function ensureReasoningParagraphBreak(left: string, right: string): string {
  if (
    left.endsWith("\n\n") ||
    right.startsWith("\n\n") ||
    (left.endsWith("\n") && right.startsWith("\n"))
  ) {
    return left + right;
  }
  if (left.endsWith("\n") || right.startsWith("\n")) {
    return `${left}\n${right}`;
  }
  return `${left}\n\n${right}`;
}

function isInsideUnclosedFence(text: string): boolean {
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of text.split(/\r?\n/)) {
    const openOrClose = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!openOrClose) continue;
    const marker = openOrClose[1]!;
    const rest = openOrClose[2] ?? "";
    if (!inFence) {
      inFence = true;
      fenceChar = marker[0]!;
      fenceLen = marker.length;
    } else if (marker[0] === fenceChar && marker.length >= fenceLen && !rest.trim()) {
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
    }
  }
  return inFence;
}

function countLineDoubleStars(line: string): number {
  let count = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (line[i + tickLen] === "`") tickLen += 1;
      let j = i + tickLen;
      let closed = -1;
      while (j < line.length) {
        if (line[j] === "`") {
          let run = 0;
          while (line[j + run] === "`") run += 1;
          if (run === tickLen) {
            closed = j;
            break;
          }
          j += run;
          continue;
        }
        j += 1;
      }
      i = closed >= 0 ? closed + tickLen : i + tickLen;
      continue;
    }
    if (line.startsWith("**", i)) {
      const isGlob = line[i - 1] === "/" || line[i + 2] === "/";
      if (!isGlob) {
        count += 1;
      }
      i += 2;
      continue;
    }
    i += 1;
  }
  return count;
}

/**
 * 拼接思考文本增量：在跨工具轮次或相邻 Markdown 小节粘连边界（如 `**` 紧接 `**`、句末标点紧接独立加粗标题）
 * 自动补足分段换行，防止多个小节粘成 `****`，同时保持常规流式分片与代码块原样拼接。
 *
 * @author ding.shichen
 */
export function joinReasoningDelta(
  existing: string,
  delta: string,
  forceSectionBreak = false
): string {
  if (!delta) return existing;
  if (!existing) return delta;

  if (forceSectionBreak) {
    if (/\S/.test(delta) || delta.includes("\n")) {
      return ensureReasoningParagraphBreak(existing, delta);
    }
    return existing + delta;
  }

  if (isInsideUnclosedFence(existing)) {
    return existing + delta;
  }

  // 边界 1：上一段以闭合 `**` 结尾（排除 `/**` glob 与空星号）且新分片直接以开启 `**` 开头
  if (/[^\s*/]\*\*$/.test(existing)) {
    if (/^\*\*[^\s*/]/.test(delta)) {
      return ensureReasoningParagraphBreak(existing, delta);
    }
    if (delta === "**") {
      const lastLine = existing.slice(existing.lastIndexOf("\n") + 1);
      if (countLineDoubleStars(lastLine) % 2 === 0) {
        return ensureReasoningParagraphBreak(existing, delta);
      }
    }
  }

  // 边界 2：句末标点直接紧接独立加粗小节标题（整段仅为 `**标题**` 且在行尾或后接换行）
  if (/[。！？.!?]$/.test(existing) && /^\*\*[^*\n]+\*\*(?:\r?\n|$)/.test(delta)) {
    return ensureReasoningParagraphBreak(existing, delta);
  }

  return existing + delta;
}

export function appendReasoningToSegments(
  segments: UiTimelineSegment[] | undefined,
  delta: string,
  timestamp: string,
  segmentIndex?: number
): UiTimelineSegment[] {
  if (!delta) return segments ?? [];
  const next = [...(segments ?? [])];
  const last = next[next.length - 1];
  if (last && last.kind === "activity") {
    const shouldConsumeBreak = Boolean(
      last.reasoningBreakPending && (/\S/.test(delta) || delta.includes("\n"))
    );
    next[next.length - 1] = {
      ...last,
      reasoning: joinReasoningDelta(last.reasoning, delta, shouldConsumeBreak),
      ...(shouldConsumeBreak ? { reasoningBreakPending: false } : {})
    };
    return next;
  }
  next.push({
    id: `seg_act_${segmentIndex ?? next.length}`,
    kind: "activity",
    reasoning: delta,
    toolCallIds: [],
    startedAt: timestamp
  });
  return next;
}

export function appendToolToSegments(
  segments: UiTimelineSegment[] | undefined,
  toolCallId: string,
  timestamp: string,
  segmentIndex?: number
): UiTimelineSegment[] {
  const next = [...(segments ?? [])];
  if (next.some((seg) => seg.kind === "activity" && seg.toolCallIds.includes(toolCallId))) {
    return next;
  }
  const last = next[next.length - 1];
  if (last && last.kind === "activity") {
    next[next.length - 1] = {
      ...last,
      toolCallIds: [...last.toolCallIds, toolCallId],
      ...(last.reasoning.trim().length > 0 ? { reasoningBreakPending: true } : {})
    };
    return next;
  }
  next.push({
    id: `seg_act_${segmentIndex ?? next.length}`,
    kind: "activity",
    reasoning: "",
    toolCallIds: [toolCallId],
    startedAt: timestamp
  });
  return next;
}

export function appendTextToSegments(
  segments: UiTimelineSegment[] | undefined,
  delta: string,
  timestamp: string,
  segmentIndex?: number
): UiTimelineSegment[] {
  if (!delta) return segments ?? [];
  const next = [...(segments ?? [])];
  const last = next[next.length - 1];
  if (last && last.kind === "text") {
    next[next.length - 1] = {
      ...last,
      text: last.text + delta
    };
    return next;
  }
  if (last && last.kind === "activity" && !last.completedAt) {
    next[next.length - 1] = {
      ...last,
      completedAt: timestamp
    };
  }
  const cleanedInitial = next.length > 0 ? delta.replace(/^\n+/, "") : delta;
  if (!cleanedInitial) {
    return next;
  }
  next.push({
    id: `seg_txt_${segmentIndex ?? next.length}`,
    kind: "text",
    text: cleanedInitial
  });
  return next;
}

export function finalizeSegmentsOnComplete(
  segments: UiTimelineSegment[] | undefined,
  content: string,
  reasoning: string | undefined,
  startedAt: string,
  completedAt: string
): UiTimelineSegment[] {
  let next: UiTimelineSegment[] = (segments ?? []).map((seg) =>
    seg.kind === "activity" && !seg.completedAt ? { ...seg, completedAt } : seg
  );

  if (reasoning && reasoning.trim().length > 0) {
    const existingReasoning = next
      .filter((seg): seg is Extract<UiTimelineSegment, { kind: "activity" }> => seg.kind === "activity")
      .map((seg) => seg.reasoning)
      .join("");
    if (!existingReasoning.trim()) {
      const firstActIdx = next.findIndex((seg) => seg.kind === "activity");
      if (firstActIdx >= 0) {
        const target = next[firstActIdx] as Extract<UiTimelineSegment, { kind: "activity" }>;
        next = [...next];
        next[firstActIdx] = { ...target, reasoning };
      } else {
        next = [
          {
            id: "seg_act_0",
            kind: "activity",
            reasoning,
            toolCallIds: [],
            startedAt,
            completedAt
          },
          ...next
        ];
      }
    }
  }

  if (content && content.trim().length > 0) {
    const textIndices: number[] = [];
    next.forEach((seg, idx) => {
      if (seg.kind === "text") textIndices.push(idx);
    });
    if (textIndices.length === 0) {
      next = [
        ...next,
        {
          id: `seg_txt_${next.length}`,
          kind: "text",
          text: content
        }
      ];
    } else if (textIndices.length === 1) {
      const idx = textIndices[0]!;
      const target = next[idx] as Extract<UiTimelineSegment, { kind: "text" }>;
      if (target.text !== content) {
        next = [...next];
        next[idx] = { ...target, text: content };
      }
    }
  }

  return next;
}

export function settleMessagesOnTerminate(
  msgs: UiChatMessage[],
  markRunningToolsAsError: boolean,
  settledAt = new Date().toISOString()
): UiChatMessage[] {
  let changed = false;
  const next = msgs.map((m) => {
    const hasStreaming = Boolean(m.isStreaming || m.optimistic);
    const hasRunningTool = m.toolCalls.some((tc) => tc.status === "running");
    const hasOpenActivity = Boolean(
      m.segments?.some((seg) => seg.kind === "activity" && !seg.completedAt)
    );
    if (!hasStreaming && !hasRunningTool && !hasOpenActivity) return m;
    changed = true;
    return {
      ...m,
      isStreaming: false,
      optimistic: false,
      ...(m.segments
        ? {
            segments: m.segments.map((seg) =>
              seg.kind === "activity" && !seg.completedAt
                ? { ...seg, completedAt: settledAt }
                : seg
            )
          }
        : {}),
      toolCalls: hasRunningTool
        ? m.toolCalls.map((tc) =>
            tc.status === "running"
              ? {
                  ...tc,
                  status: "complete" as const,
                  ...(markRunningToolsAsError ? { isError: true } : {})
                }
              : tc
          )
        : m.toolCalls
    };
  });
  return changed ? next : msgs;
}

/**
 * 在当前用户回合边界内（从末尾逆序至最近一条 `user` 消息为止）按 `toolCallId`
 * 查找已存在的工具调用位置，用于实时流与回放双路径的同回合去重。
 *
 * @author ding.shichen
 */
export function findToolCallInCurrentTurn(
  messages: readonly UiChatMessage[],
  toolCallId: string
): { msgIdx: number; tcIdx: number } | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === "user") break;
    const tcIdx = m.toolCalls.findIndex((t) => t.toolCallId === toolCallId);
    if (tcIdx >= 0) {
      return { msgIdx: i, tcIdx };
    }
  }
  return null;
}

/**
 * 在当前回合更新所有匹配 `toolCallId` 的工具记录（优先限定当前回合；若无命中再回退全历史），
 * 确保即使历史事件日志中存在跨气泡重复的 `tool.started`，也能同步全部收口为完成态。
 *
 * @author ding.shichen
 */
export function completeMatchingToolCallsInMessages(
  messages: UiChatMessage[],
  ev: {
    toolCallId: string;
    args?: Record<string, unknown>;
    result: string;
    durationMs: number;
    isError: boolean;
  }
): { messages: UiChatMessage[]; matched: boolean } {
  const next = [...messages];
  let matched = false;
  const applyPass = (stopAtUser: boolean) => {
    for (let i = next.length - 1; i >= 0; i -= 1) {
      const m = next[i]!;
      if (stopAtUser && m.role === "user") break;
      if (!m.toolCalls.some((t) => t.toolCallId === ev.toolCallId)) continue;
      matched = true;
      next[i] = {
        ...m,
        toolCalls: m.toolCalls.map((tc) =>
          tc.toolCallId === ev.toolCallId
            ? {
                ...tc,
                ...(ev.args ? { args: { ...tc.args, ...ev.args } } : {}),
                result: ev.result,
                durationMs: ev.durationMs,
                isError: ev.isError,
                status: "complete" as const
              }
            : tc
        )
      };
    }
  };
  applyPass(true);
  if (!matched) {
    applyPass(false);
  }
  return { messages: matched ? next : messages, matched };
}

/**
 * 当回合中的 `message.completed` 到达后，收口同回合内先前因历史碎片气泡遗留的 `isStreaming`
 * 与未闭合活动段（跳过仍持有 `running` 工具或其他 Bot 独立消息，避免误伤并发回复）。
 *
 * @author ding.shichen
 */
export function settlePreviousTurnAssistantMessages(
  messages: UiChatMessage[],
  completedMessageId: string,
  settledAt: string,
  options?: { runId?: string; isImSession?: boolean }
): UiChatMessage[] {
  let changed = false;
  const next = [...messages];
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const m = next[i]!;
    if (m.role === "user") break;
    if (m.role !== "assistant" || m.id === completedMessageId) continue;
    if (m.toolCalls.some((tc) => tc.status === "running")) continue;
    if (options?.isImSession && (m.ticketId || (options.runId && m.runId && m.runId !== options.runId))) {
      continue;
    }
    if (!options?.isImSession && m.ticketId && options?.runId && m.runId !== options.runId) {
      continue;
    }
    const hasStreaming = Boolean(m.isStreaming || m.optimistic);
    const hasOpenActivity = Boolean(
      m.segments?.some((seg) => seg.kind === "activity" && !seg.completedAt)
    );
    if (!hasStreaming && !hasOpenActivity) continue;
    changed = true;
    next[i] = {
      ...m,
      isStreaming: false,
      optimistic: false,
      ...(m.segments
        ? {
            segments: m.segments.map((seg) =>
              seg.kind === "activity" && !seg.completedAt
                ? { ...seg, completedAt: settledAt }
                : seg
            )
          }
        : {})
    };
  }
  return changed ? next : messages;
}

/**
 * 根据 session.status === "error" 事件与既有错误状态合成最终会话错误对象；
 * 已有 error 事件明细时保留其错误码，仅在消息为空时用 reason 补全。
 *
 * @author ding.shichen
 */
export function resolveSessionStatusError(
  current: SessionErrorState | null,
  reason: string | undefined,
  timestamp: string
): SessionErrorState {
  const trimmedReason = reason?.trim();
  if (!current) {
    return {
      code: "SESSION_ERROR",
      message: trimmedReason || "会话执行失败。",
      recoverable: true,
      timestamp
    };
  }
  if (!current.message && trimmedReason) {
    return { ...current, message: trimmedReason };
  }
  return current;
}
