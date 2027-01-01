import type {
  BotTicketCard,
  HarnessEventEnvelope,
  TodoItem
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
  if (!text.includes("```") && !text.includes("~~~")) {
    return false;
  }
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let lineStart = 0;
  const len = text.length;
  while (lineStart <= len) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd < 0) lineEnd = len;
    const effectiveEnd = lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    if (effectiveEnd - lineStart >= 3) {
      let i = lineStart;
      while (i < effectiveEnd) {
        const ch = text.charCodeAt(i);
        if (ch === 32 || ch === 9) {
          i += 1;
        } else {
          break;
        }
      }
      if (i + 2 < effectiveEnd) {
        const markerChar = text[i];
        if (markerChar === "`" || markerChar === "~") {
          let j = i;
          while (j < effectiveEnd && text[j] === markerChar) {
            j += 1;
          }
          const runLen = j - i;
          if (runLen >= 3) {
            if (!inFence) {
              inFence = true;
              fenceChar = markerChar;
              fenceLen = runLen;
            } else if (markerChar === fenceChar && runLen >= fenceLen) {
              let onlyWhitespace = true;
              for (let k = j; k < effectiveEnd; k += 1) {
                const c = text.charCodeAt(k);
                if (c !== 32 && c !== 9) {
                  onlyWhitespace = false;
                  break;
                }
              }
              if (onlyWhitespace) {
                inFence = false;
                fenceChar = "";
                fenceLen = 0;
              }
            }
          }
        }
      }
    }
    if (lineEnd === len) break;
    lineStart = lineEnd + 1;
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

  // O(1) 快速路径：仅当新分片以 `**` 开头时才可能触发相邻加粗标题粘连边界，
  // 避免在 10 万+ 条流式思考分片回放时每步扫描全文导致 O(N²) 卡死
  if (!delta.startsWith("**")) {
    return existing + delta;
  }

  const tail = existing.length > 4 ? existing.slice(-4) : existing;

  // 边界 1：上一段以闭合 `**` 结尾（排除 `/**` glob 与空星号）且新分片直接以开启 `**` 开头
  let needsBreak = false;
  if (/[^\s*/]\*\*$/.test(tail)) {
    if (/^\*\*[^\s*/]/.test(delta)) {
      needsBreak = true;
    } else if (delta === "**") {
      const lastLine = existing.slice(existing.lastIndexOf("\n") + 1);
      if (countLineDoubleStars(lastLine) % 2 === 0) {
        needsBreak = true;
      }
    }
  }

  // 边界 2：句末标点直接紧接独立加粗小节标题（整段仅为 `**标题**` 且在行尾或后接换行）
  if (!needsBreak && /[。！？.!?]$/.test(tail) && /^\*\*[^*\n]+\*\*(?:\r?\n|$)/.test(delta)) {
    needsBreak = true;
  }

  if (!needsBreak) {
    return existing + delta;
  }

  if (isInsideUnclosedFence(existing)) {
    return existing + delta;
  }

  return ensureReasoningParagraphBreak(existing, delta);
}

/**
 * 为新追加的时间线分段分配在当前分段列表中不冲突的唯一 ID：
 * 优先采用 `${prefix}_${preferredKey}`，若已存在则按 `_2`、`_3`... 后缀递增，
 * 避免插入待办清单或跨轮次重用 `segmentIndex` 时产生重复 React Key 与耗时重复挂载。
 *
 * @author ding.shichen
 */
export function allocateUniqueSegmentId(
  segments: readonly UiTimelineSegment[],
  prefix: "seg_act" | "seg_txt" | "seg_todo",
  preferredKey: string | number
): string {
  const baseId = `${prefix}_${preferredKey}`;
  if (!segments.some((seg) => seg.id === baseId)) {
    return baseId;
  }
  let suffix = 2;
  while (segments.some((seg) => seg.id === `${baseId}_${suffix}`)) {
    suffix += 1;
  }
  return `${baseId}_${suffix}`;
}

/**
 * 历史事件批量回放专用的思考分段原地追加函数，避免每条 `reasoning.delta` 重复浅拷贝数组与对象。
 * 仅可在尚未暴露给外部状态树的新建消息对象上调用。
 *
 * @author ding.shichen
 */
export function appendReasoningToSegmentsInPlace(
  segments: UiTimelineSegment[] | undefined,
  delta: string,
  timestamp: string,
  segmentIndex?: number
): UiTimelineSegment[] {
  const list = segments ?? [];
  if (!delta) return list;
  const last = list[list.length - 1];
  if (last && last.kind === "activity") {
    const shouldConsumeBreak = Boolean(
      last.reasoningBreakPending && (/\S/.test(delta) || delta.includes("\n"))
    );
    last.reasoning = joinReasoningDelta(last.reasoning, delta, shouldConsumeBreak);
    if (shouldConsumeBreak) {
      last.reasoningBreakPending = false;
    }
    return list;
  }
  list.push({
    id: allocateUniqueSegmentId(list, "seg_act", segmentIndex ?? list.length),
    kind: "activity",
    reasoning: delta,
    toolCallIds: [],
    startedAt: timestamp
  });
  return list;
}

/**
 * 历史事件批量回放专用的正文分段原地追加函数，避免每条 `token.delta` 重复浅拷贝数组与对象。
 * 仅可在尚未暴露给外部状态树的新建消息对象上调用。
 *
 * @author ding.shichen
 */
export function appendTextToSegmentsInPlace(
  segments: UiTimelineSegment[] | undefined,
  delta: string,
  timestamp: string,
  segmentIndex?: number
): UiTimelineSegment[] {
  const list = segments ?? [];
  if (!delta) return list;
  const last = list[list.length - 1];
  if (last && last.kind === "text") {
    last.text += delta;
    return list;
  }
  if (last && last.kind === "activity" && !last.completedAt) {
    last.completedAt = timestamp;
  }
  const cleanedInitial = list.length > 0 ? delta.replace(/^\n+/, "") : delta;
  if (!cleanedInitial) {
    return list;
  }
  list.push({
    id: allocateUniqueSegmentId(list, "seg_txt", segmentIndex ?? list.length),
    kind: "text",
    text: cleanedInitial
  });
  return list;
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
    id: allocateUniqueSegmentId(next, "seg_act", segmentIndex ?? next.length),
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
    id: allocateUniqueSegmentId(next, "seg_act", segmentIndex ?? next.length),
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
    id: allocateUniqueSegmentId(next, "seg_txt", segmentIndex ?? next.length),
    kind: "text",
    text: cleanedInitial
  });
  return next;
}

function buildBaselineSegmentsForTodoFallback(msg: UiChatMessage): UiTimelineSegment[] {
  if (msg.segments && msg.segments.length > 0) {
    return [...msg.segments];
  }
  const derived: UiTimelineSegment[] = [];
  if ((msg.reasoning && msg.reasoning.length > 0) || msg.toolCalls.length > 0) {
    derived.push({
      id: `${msg.id}_act_0`,
      kind: "activity",
      reasoning: msg.reasoning ?? "",
      toolCallIds: msg.toolCalls.map((tc) => tc.toolCallId),
      startedAt: msg.createdAt,
      ...(msg.isStreaming ? {} : { completedAt: msg.createdAt })
    });
  }
  if (msg.text && msg.text.trim().length > 0) {
    derived.push({
      id: `${msg.id}_txt_0`,
      kind: "text",
      text: msg.text
    });
  }
  return derived;
}

/**
 * 将 `todo.updated` 归约到当前用户回合内的助手消息时间线：
 * - 若当前回合内已存在 `todo` 分段，则保持其首次插入位置不变，仅就地刷新清单条目；
 * - 若当前回合尚未创建 `todo` 分段，则按首次到达时机插入当前助手消息的时间线中（并收口前导活动段）。
 *
 * @author ding.shichen
 */
export function upsertTodoSegmentInMessages(
  messages: UiChatMessage[],
  items: readonly TodoItem[],
  options: {
    timestamp: string;
    seq: number;
    runId?: string;
    turnUserMessageId?: string;
  }
): UiChatMessage[] {
  const clonedItems = items.map((item) => ({ ...item }));

  // 1. 优先在当前用户回合内查找已有 todo 分段并就地刷新
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === "user") break;
    if (m.role !== "assistant" || m.isNotice || !m.segments) continue;
    const todoSegIdx = m.segments.findIndex((seg) => seg.kind === "todo");
    if (todoSegIdx < 0) continue;

    const next = [...messages];
    const nextSegments =
      clonedItems.length === 0
        ? m.segments.filter((seg) => seg.kind !== "todo")
        : m.segments.map((seg, idx) =>
            idx === todoSegIdx && seg.kind === "todo"
              ? { ...seg, items: clonedItems, updatedAt: options.timestamp }
              : seg
          );
    next[i] = { ...m, segments: nextSegments };
    return next;
  }

  if (clonedItems.length === 0) {
    return messages;
  }

  // 2. 当前回合尚无 todo 分段：优先落入同 runId 或当前回合最新的非通知助手消息
  let targetIdx = -1;
  if (options.runId) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (m.role === "user") break;
      if (m.role === "assistant" && !m.isNotice && m.runId === options.runId) {
        targetIdx = i;
        break;
      }
    }
  }
  if (targetIdx < 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (m.role === "user") break;
      if (m.role === "assistant" && !m.isNotice) {
        targetIdx = i;
        break;
      }
    }
  }

  if (targetIdx >= 0) {
    const target = messages[targetIdx]!;
    const baseSegments = buildBaselineSegmentsForTodoFallback(target);
    const lastSeg = baseSegments[baseSegments.length - 1];
    if (lastSeg && lastSeg.kind === "activity" && !lastSeg.completedAt) {
      baseSegments[baseSegments.length - 1] = {
        ...lastSeg,
        completedAt: options.timestamp
      };
    }
    baseSegments.push({
      id: allocateUniqueSegmentId(baseSegments, "seg_todo", `${options.seq}_${baseSegments.length}`),
      kind: "todo",
      items: clonedItems,
      updatedAt: options.timestamp
    });
    const next = [...messages];
    next[targetIdx] = {
      ...target,
      ...(options.runId && !target.runId ? { runId: options.runId } : {}),
      segments: baseSegments
    };
    return next;
  }

  // 3. 若 todo.updated 先于首条助手消息到达，创建可被后续正式消息收编的流式占位消息
  const placeholder: UiChatMessage = {
    id: `ast_implicit_${options.timestamp}_${options.seq}`,
    role: "assistant",
    text: "",
    toolCalls: [],
    diffs: [],
    artifacts: [],
    segments: [
      {
        id: `seg_todo_${options.seq}_0`,
        kind: "todo",
        items: clonedItems,
        updatedAt: options.timestamp
      }
    ],
    createdAt: options.timestamp,
    isStreaming: true,
    seq: options.seq,
    turnUserMessageId: options.turnUserMessageId,
    ...(options.runId ? { runId: options.runId } : {})
  };
  return [...messages, placeholder];
}

/**
 * 兼容仅在 `detail.todos` 中持有快照、但历史事件流未记录 `todo.updated` 的旧会话数据：
 * 仅当所有消息均未包含 `todo` 分段时，将快照挂载至最后一条非通知助手消息的正文之前。
 *
 * @author ding.shichen
 */
export function attachFallbackTodosToMessages(
  messages: UiChatMessage[],
  todos: readonly TodoItem[] | undefined,
  timestamp?: string
): UiChatMessage[] {
  if (!todos || todos.length === 0) return messages;
  const hasAnyTodoSegment = messages.some(
    (m) => m.role === "assistant" && Boolean(m.segments?.some((seg) => seg.kind === "todo"))
  );
  if (hasAnyTodoSegment) return messages;

  let targetIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === "assistant" && !m.isNotice) {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx < 0) return messages;

  const target = messages[targetIdx]!;
  const baseSegments = buildBaselineSegmentsForTodoFallback(target);
  const todoSeg: UiTimelineSegment = {
    id: `seg_todo_fallback_${target.id}`,
    kind: "todo",
    items: todos.map((item) => ({ ...item })),
    updatedAt: timestamp ?? target.createdAt
  };
  const firstTextIdx = baseSegments.findIndex((seg) => seg.kind === "text");
  if (firstTextIdx >= 0) {
    baseSegments.splice(firstTextIdx, 0, todoSeg);
  } else {
    baseSegments.push(todoSeg);
  }
  const next = [...messages];
  next[targetIdx] = { ...target, segments: baseSegments };
  return next;
}

/**
 * 当主模型流式输出中途失败并触发备用模型回退（`message.reset`）时，将已渲染的时间线分段
 * 同步回滚到重置后的基线文本与思考内容，保留先前已完成的工具调用与待办清单分段。
 *
 * @author ding.shichen
 */
export function resetSegmentsOnMessageReset(
  segments: UiTimelineSegment[] | undefined,
  content: string,
  reasoning: string | undefined
): UiTimelineSegment[] {
  const list = segments ?? [];
  if (list.length === 0) return [];

  const targetText = content ?? "";
  const targetReasoning = reasoning ?? "";

  const hasStructuralSegments = list.some(
    (seg) => seg.kind === "todo" || (seg.kind === "activity" && seg.toolCallIds.length > 0)
  );
  if (!hasStructuralSegments && !targetText && !targetReasoning) {
    return [];
  }

  let next: UiTimelineSegment[] = list.map((seg) =>
    seg.kind === "activity"
      ? { ...seg, toolCallIds: [...seg.toolCallIds] }
      : seg.kind === "todo"
        ? { ...seg, items: seg.items.map((item) => ({ ...item })) }
        : { ...seg }
  );

  // 1. 从末尾裁剪超出基线长度的正文分段
  let totalTextLen = 0;
  for (const seg of next) {
    if (seg.kind === "text") totalTextLen += seg.text.length;
  }
  let excessText = Math.max(0, totalTextLen - targetText.length);
  for (let i = next.length - 1; i >= 0 && excessText > 0; i -= 1) {
    const seg = next[i]!;
    if (seg.kind !== "text") continue;
    if (seg.text.length <= excessText) {
      excessText -= seg.text.length;
      next.splice(i, 1);
    } else {
      seg.text = seg.text.slice(0, seg.text.length - excessText);
      excessText = 0;
    }
  }
  if (!targetText) {
    next = next.filter((seg) => seg.kind !== "text");
  } else {
    const remainingTextIndices: number[] = [];
    next.forEach((seg, idx) => {
      if (seg.kind === "text") remainingTextIndices.push(idx);
    });
    if (remainingTextIndices.length === 1) {
      const idx = remainingTextIndices[0]!;
      const seg = next[idx] as Extract<UiTimelineSegment, { kind: "text" }>;
      seg.text = targetText;
    }
  }

  // 2. 从末尾裁剪超出基线长度的思考分段（无工具调用的空 activity 分段直接移除）
  let totalReasoningLen = 0;
  for (const seg of next) {
    if (seg.kind === "activity") totalReasoningLen += seg.reasoning.length;
  }
  let excessReasoning = Math.max(0, totalReasoningLen - targetReasoning.length);
  for (let i = next.length - 1; i >= 0 && excessReasoning > 0; i -= 1) {
    const seg = next[i]!;
    if (seg.kind !== "activity") continue;
    if (seg.reasoning.length <= excessReasoning) {
      excessReasoning -= seg.reasoning.length;
      seg.reasoning = "";
    } else {
      seg.reasoning = seg.reasoning.slice(0, seg.reasoning.length - excessReasoning);
      excessReasoning = 0;
    }
    if (!seg.reasoning && seg.toolCallIds.length === 0) {
      next.splice(i, 1);
    }
  }
  if (!targetReasoning) {
    next = next.filter(
      (seg) => seg.kind !== "activity" || seg.toolCallIds.length > 0
    );
    for (const seg of next) {
      if (seg.kind === "activity") {
        seg.reasoning = "";
      }
    }
  }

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
            id: allocateUniqueSegmentId(next, "seg_act", 0),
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
          id: allocateUniqueSegmentId(next, "seg_txt", next.length),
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
  let next: UiChatMessage[] | null = null;
  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i]!;
    const hasStreaming = Boolean(m.isStreaming || m.optimistic);
    const hasRunningTool = m.toolCalls.some((tc) => tc.status === "running");
    const hasOpenActivity = Boolean(
      m.segments?.some((seg) => seg.kind === "activity" && !seg.completedAt)
    );
    if (!hasStreaming && !hasRunningTool && !hasOpenActivity) continue;
    if (!next) next = [...msgs];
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
  }
  return next ?? msgs;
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
  let next: UiChatMessage[] | null = null;
  let matched = false;
  const applyPass = (stopAtUser: boolean) => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = (next ?? messages)[i]!;
      if (stopAtUser && m.role === "user") break;
      if (!m.toolCalls.some((t) => t.toolCallId === ev.toolCallId)) continue;
      matched = true;
      if (!next) next = [...messages];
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
  return { messages: next ?? messages, matched };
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
  let next: UiChatMessage[] | null = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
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
    if (!next) next = [...messages];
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
  return next ?? messages;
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
